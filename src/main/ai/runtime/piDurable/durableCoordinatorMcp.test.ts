import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { CodemodeSandbox } from '@earendil-works/pi-codemode'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { createToolSearchExtension } from '@earendil-works/pi-durable/tool-search'
import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { piMcpApproval } from '@test-helpers/piMcpApproval'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionContextTable as contexts } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as inputs } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable as workspaces } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable as refs } from '@data/db/schemas/fileRelations'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { readAssignmentTx } from '@data/services/assistantAssignments'
import { readDeclaration } from '@data/services/assistantDeclarations'
import {
  artifactMessageTx,
  hasMaterialFileRefTx,
  recordCoordinatorArtifactsTx
} from '@data/services/assistantMaterials'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { reconcileAssignments } from '@main/ai/agentSession/coordinatorAssignmentRecovery'
import { coordinateProject } from '@main/ai/agentSession/coordinatorAssignments'
import { declareCoordinatorArtifacts, declareCoordinatorView } from '@main/ai/agentSession/coordinatorDeliverables'
import { dispatchWork } from '@main/ai/agentSession/coordinatorDispatch'
import { listParentAssignments, replyToParent } from '@main/ai/agentSession/coordinatorReply'
import { createAssistantFileAttachmentHandle } from '@main/ai/messages/assistantFileAttachments'
import { buildAgentMcpServers } from '@main/ai/runtime/agentMcpServers'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { BaseService } from '@main/core/lifecycle'
import { FileManager } from '@main/services/file/FileManager'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { withCherryMeta } from '@shared/data/types/uiParts'

import { createDurableMcp } from './durableMcp'
import { PiMessageMetadata } from './PiMessageMetadata'

vi.mock('@main/ai/messages/attachmentWorker?nodeWorker', async () => {
  const { Worker } = await import('node:worker_threads')
  return {
    default: (options: ConstructorParameters<typeof Worker>[1]) =>
      new Worker('./src/main/ai/messages/attachmentWorker.ts', {
        ...options,
        execArgv: ['--require', 'tsx/cjs'],
        env: { ...process.env, TSX_TSCONFIG_PATH: 'tsconfig.node.json' }
      })
  }
})

describe('Coordinator declarations', () => {
  const db = setupTestDatabase()
  const signal = new AbortController().signal
  let root: string
  let workspace: string
  let files: FileManager
  let host: ReturnType<typeof seedCoordinatorTurn>

  beforeEach(async () => {
    BaseService.resetInstances()
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'pa-declare-')))
    workspace = path.join(root, 'workspace')
    const storage = path.join(root, 'storage')
    await Promise.all([mkdir(workspace), mkdir(storage)])
    const manifest = path.join(root, 'manifest.json')
    await writeFile(
      manifest,
      JSON.stringify({
        schemaVersion: 1,
        package: { version: '2.0.0-dev' },
        routes: { all: ['/settings/provider', '/settings'] }
      })
    )
    vi.mocked(application.getPath).mockImplementation((key, filename) =>
      key === 'feature.agents.assistant.manifest.file' ? manifest : filename ? path.join(storage, filename) : storage
    )
    files = new FileManager()
    MockApplicationUtils.setService('FileManager', files)
    host = seedCoordinatorTurn(db.db)
    const { workspaceId } = agentSessionService.getById(host.sessionId)
    db.db.update(workspaces).set({ path: workspace }).where(eq(workspaces.id, workspaceId)).run()
  })

  afterEach(async () => {
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
    await rm(root, { recursive: true, force: true })
  })

  function request() {
    const origin = host.next('request')
    publications.recordInputTx(db.db, host.sessionId, origin.sourceRef)
    return origin
  }

  const report = 'mcp__files__report_artifacts'
  const navigate = 'mcp__app__navigate'

  async function nativeCalls(origin: ReturnType<typeof request>, calls: ReturnType<typeof fauxToolCall>[]) {
    const { sessionId, agentId, contextId, sourceRef } = origin
    const storage = new MemoryStorage()
    let nativeRoot: string | undefined
    const servers = buildAgentMcpServers(
      agentSessionService.getById(sessionId),
      agentService.getAgent(agentId)!,
      new Set(['app', 'files']),
      undefined,
      null,
      workspace,
      [],
      { sourceChannel: null, channels: [], allowAnyOwnedChannel: false }
    )
    const policy = {
      getInteractionState: () =>
        application.get('AgentSessionRuntimeService').getInteractionState(sessionId, contextId),
      getPermissionMode: () => 'default' as const,
      isDisabled: () => false
    }
    const bridge = await createDurableMcp(servers, {
      coordinator: {
        coordinatorRoot: true,
        root: {
          sessionId,
          agentId,
          contextId,
          getNativeRootThreadId: () => nativeRoot,
          readSubmission: (id, context) => storage.submission(id, context)
        },
        policy
      }
    })
    const registry = createRegistry()
    registry.install(createToolSearchExtension())
    registry.install(bridge.extension)
    registry.install(
      piMcpApproval({
        ...policy,
        sessionId,
        workspacePath: workspace,
        agentDataPath: workspace,
        additionalReadOnlyRoots: [],
        mcp: bridge.metadata,
        mountedServers: new Set(Object.keys(servers))
      })
    )
    const provider = fauxProvider({ tokensPerSecond: 1000000 })
    provider.setResponses([
      fauxAssistantMessage(
        [report, navigate].map((query) => fauxToolCall('tool_search', { query, limit: 1 })),
        { stopReason: 'toolUse' }
      ),
      fauxAssistantMessage(calls, { stopReason: 'toolUse' }),
      fauxAssistantMessage('done')
    ])
    const models = createModels()
    models.setProvider(provider.provider)
    const native = await Harness.open(storage, { registry, models }, ctx)
    try {
      const conversation = await native.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
        ctx
      )
      nativeRoot = String(conversation.id)
      db.db.update(contexts).set({ nativeThreadId: nativeRoot }).where(eq(contexts.id, contextId)).run()
      const submission = await conversation.submit({ type: 'input', content: 'deliver', requestId: sourceRef }, ctx)
      native.resume()
      await submission.wait(ctx)
      const entries = await conversation.entries({ order: 'ascending' }, 100, undefined, ctx)
      const results = entries.items
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === 'toolResult')
      return (id: string) => results.find((message) => message.toolCallId === id)
    } finally {
      await native.close(ctx)
      await bridge.close()
    }
  }

  it('returns authorized files and navigation only for a placed, live native input', async () => {
    const origin = request()
    const { sessionId, sourceRef, turnRef } = origin
    await writeFile(path.join(workspace, 'result.csv'), 'snapshot')
    const artifacts = [{ path: 'result.csv' }]
    const result = await nativeCalls(origin, [
      fauxToolCall(report, { artifacts }, { id: 'files' }),
      fauxToolCall(report, { artifacts, input_id: 'foreign' }, { id: 'foreign' }),
      fauxToolCall(navigate, { path: '/settings/provider', input_id: sourceRef }, { id: 'link' }),
      fauxToolCall(navigate, { path: '/settings' }, { id: 'blocked' }),
      fauxToolCall(navigate, { path: '/app/code' }, { id: 'missing' })
    ])
    const declaration = (id: string) => {
      const message = result(id)
      expect(message).toMatchObject({ isError: false })
      const value = readDeclaration(message)
      if (!value) throw Error('Missing declaration')
      return value
    }
    const output = declaration('files')
    expect(result('files')?.content).toEqual([
      { type: 'text', text: JSON.stringify({ message_id: output.id, delivered: 1 }) }
    ])
    expect(output).toMatchObject({
      sourceId: sourceRef,
      kind: 'answer',
      files: [{ fileEntryId: expect.any(String) }]
    })
    const file = output.files![0].fileEntryId
    expect(hasMaterialFileRefTx(db.db, sourceRef, file)).toBe(true)
    await writeFile(path.join(workspace, 'result.csv'), 'edited')
    expect(await files.read(file, { encoding: 'text' })).toMatchObject({ content: 'snapshot' })
    const link = declaration('link')
    expect(link).toMatchObject({ sourceId: sourceRef, kind: 'answer' })
    expect(result('foreign')?.isError).toBe(true)
    expect(result('blocked')?.isError).toBe(true)
    expect(result('missing')?.isError).toBe(true)
    expect(db.db.select().from(fileEntryTable).all()).toHaveLength(1)
    replaceAgentSessionMessagePartsTx(db.db, {
      sessionId,
      messageId: turnRef,
      timestampMs: Date.now(),
      parts: [
        {
          type: 'dynamic-tool',
          state: 'output-available',
          toolName: report,
          toolCallId: 'files',
          input: { artifacts },
          output: result('files')
        },
        {
          type: 'dynamic-tool',
          state: 'output-available',
          toolName: navigate,
          toolCallId: 'link',
          input: { path: '/settings/provider', input_id: sourceRef },
          output: result('link')
        }
      ]
    })
    // The faster link may finish first. The public conversation must follow the order of the calls.
    expect(publications.conversation().entries).toMatchObject([
      { kind: 'input' },
      { id: output.id, attachments: [{ fileEntryId: file, name: 'result.csv' }] },
      { id: link.id, navigation: { path: '/settings/provider' } }
    ])
    db.db.delete(refs).where(eq(refs.fileEntryId, file)).run()
    expect(publications.conversation().entries.flatMap((entry) => entry.attachments)).toEqual([])
  })

  it('keeps 600 authorized project results through Pi text limits and deferred message storage', async () => {
    const global = request()
    const project = path.join(root, 'project')
    await mkdir(project)
    db.db.insert(workspaces).values({ id: 'project', name: 'Project', path: project, orderKey: 'b2' }).run()
    pa.enableProject({ workspaceId: 'project' })
    const work = await coordinateProject(global, {
      project: 'project',
      message: 'Return the results.',
      acceptance: 'All files.'
    })
    const owner = seedCoordinatorTurn(db.db, 'project')
    const start = owner.receive(work.deliveryId)
    const artifacts = db.db.transaction((tx) => {
      const rows = tx
        .insert(fileEntryTable)
        .values(
          Array.from({ length: 600 }, (_, i) => ({
            origin: 'internal' as const,
            name: 'report-' + i,
            ext: 'csv',
            size: 5
          }))
        )
        .returning({ id: fileEntryTable.id })
        .all()
      recordCoordinatorArtifactsTx(
        tx,
        artifactMessageTx(tx, start.sessionId, start.turnRef),
        rows.map(({ id }) => ({
          path: work.deliveryId + '/' + id,
          fileEntryId: id,
          url: 'cherry-file://' + id,
          mediaType: 'text/csv'
        }))
      )
      return rows.map(({ id }) => ({ delivery_id: work.deliveryId, file_entry_id: id }))
    })
    const final = await replyToParent(start, {
      message: 'All files.',
      final: true,
      outcome: 'success',
      attachments: artifacts
    })
    const receipt = host.receive(final.deliveryId)
    const input = { artifacts, summary: 'The complete result.' }
    const result = (await nativeCalls(receipt, [fauxToolCall(report, input, { id: 'many' })]))('many')
    expect(result).toMatchObject({ isError: false })
    const declaration = readDeclaration(result)
    expect(declaration?.files).toHaveLength(artifacts.length)
    expect(Buffer.byteLength(JSON.stringify(result!.content))).toBeLessThan(512)
    const part = new PiMessageMetadata().decorateTool({
      type: 'dynamic-tool',
      state: 'output-available',
      toolName: report,
      toolCallId: 'many',
      input,
      output: result
    })
    expect(readDeclaration(part.output)?.files).toHaveLength(artifacts.length)
    const id = crypto.randomUUID()
    expect(
      messages.saveCompletedMessageParts(receipt.sessionId, receipt.turnRef, {
        order: [id],
        parts: new Map([[id, part]])
      })
    ).toBe(true)
    const shown = publications.conversation().entries.find((item) => item.id === declaration!.id)
    expect(shown?.attachments.map((file) => file.fileEntryId)).toEqual(artifacts.map((file) => file.file_entry_id))
    expect(shown?.text).toBe(input.summary)
  })

  it('discards the entire batch after an escaping symlink or a revoked source', async () => {
    const origin = request()
    const valid = { path: 'result.txt' }
    await writeFile(path.join(workspace, valid.path), 'result')
    await symlink(path.join(root, 'manifest.json'), path.join(workspace, 'outside'))
    await expect(
      declareCoordinatorArtifacts(origin, { artifacts: [valid, { path: 'outside' }] }, signal)
    ).rejects.toThrow()
    const create = files.createInternalEntry.bind(files)
    vi.spyOn(files, 'createInternalEntry').mockImplementationOnce(async (args) => {
      const entry = await create(args)
      host.next('new-turn')
      return entry
    })
    await expect(declareCoordinatorArtifacts(origin, { artifacts: [valid] }, signal)).rejects.toThrow()
    expect(db.db.select().from(fileEntryTable).all()).toEqual([])
  })

  it('requires an explicit project reply and verifies the returned file against its assignment and revision', async () => {
    const global = request()
    const project = path.join(root, 'project')
    await mkdir(project)
    db.db.insert(workspaces).values({ id: 'project', name: 'Project', path: project, orderKey: 'b2' }).run()
    pa.enableProject({ workspaceId: 'project' })
    const work = await coordinateProject(global, {
      project: 'project',
      message: 'Prepare a file.',
      acceptance: 'Send the file.'
    })
    const owner = seedCoordinatorTurn(db.db, 'project')
    const start = owner.receive(work.deliveryId)
    await writeFile(path.join(project, 'file.txt'), 'first')
    const args = { artifacts: [{ path: 'file.txt' }] }
    const staged = await declareCoordinatorArtifacts(start, args, signal)
    await writeFile(path.join(project, 'file.txt'), 'second')
    await declareCoordinatorArtifacts(start, args, signal)
    expect(staged).not.toHaveProperty('pa')
    expect(() => declareCoordinatorView(start, 'UI')).toThrow()
    db.db.update(inputs).set({ status: 'success' }).where(eq(inputs.id, start.turnRef)).run()
    messages.finalizeSessionDelivery({
      requestSessionId: start.sessionId,
      requestMessageId: start.sourceRef,
      assistantMessageId: start.turnRef,
      outcome: 'success'
    })
    await reconcileAssignments()
    const review = owner.receive(readAssignmentTx(db.db, work.deliveryId)!.reviewDeliveryId!)
    const [assignment] = listParentAssignments(review)
    if (!('results' in assignment)) throw Error('No selectable project files')
    const candidates = assignment.results
    expect(candidates).toHaveLength(2)
    const [file] = staged.attachments!
    const final = await replyToParent(review, {
      message: 'Done.',
      final: true,
      outcome: 'success',
      attachments: [file]
    })
    const receipt = host.receive(final.deliveryId)
    const result = { work_id: work.workRef, expected_revision: work.revision, artifacts: [file] }
    await expect(
      declareCoordinatorArtifacts(receipt, { ...result, expected_revision: work.revision + 1 }, signal)
    ).rejects.toThrow()
    await expect(
      declareCoordinatorArtifacts(
        receipt,
        { ...result, artifacts: [{ ...file, file_entry_id: candidates[1].file_entry_id }] },
        signal
      )
    ).rejects.toThrow()
    const declared = await declareCoordinatorArtifacts(receipt, result, signal)
    expect(declared.pa).toMatchObject({
      sourceId: receipt.sourceRef,
      workRef: work.workRef,
      revision: work.revision,
      files: [{ deliveryId: work.deliveryId, fileEntryId: file.file_entry_id }]
    })
    expect(await files.read(file.file_entry_id, { encoding: 'text' })).toMatchObject({ content: 'first' })
    replaceAgentSessionMessagePartsTx(db.db, {
      sessionId: receipt.sessionId,
      messageId: receipt.turnRef,
      timestampMs: Date.now(),
      parts: [
        {
          type: 'dynamic-tool',
          state: 'output-available',
          toolName: 'mcp__cherry_tools__report_artifacts',
          toolCallId: 'selected',
          input: result,
          output: declared
        }
      ]
    })
    const replay = await declareCoordinatorArtifacts(receipt, { artifacts: [file] }, signal)
    expect(replay.pa?.id).toBe(declared.pa!.id)
  })

  it('allows a worker session to read handed-off attachments via native codemode (read_file and to_markdown)', async () => {
    runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
    const model = seedCoordinatorTargetModel(db.db)
    db.db
      .insert(agentTable)
      .values({
        id: 'worker-assistant',
        type: 'pi-durable',
        name: 'Cherry Assistant',
        instructions: '',
        model,
        configuration: { builtin_role: BUILTIN_AGENT_ROLE.ASSISTANT },
        orderKey: 'b1'
      })
      .run()
    const origin = request()
    const uploaded = await files.createInternalEntry({
      source: 'bytes',
      data: Buffer.from('item,shipping,total\nB,120,1000\n', 'utf8'),
      name: 'checkout-v2',
      ext: 'csv',
      cleanupPolicy: 'manual'
    })
    replaceAgentSessionMessagePartsTx(db.db, {
      sessionId: origin.sessionId,
      messageId: origin.sourceRef,
      timestampMs: Date.now(),
      parts: [
        { type: 'text', text: 'Verify checkout-v2.csv' },
        withCherryMeta(
          { type: 'file', url: files.getUrl(uploaded.id), mediaType: 'text/csv', filename: 'checkout-v2.csv' },
          { fileEntryId: uploaded.id }
        )
      ]
    })
    db.db.insert(refs).values({ sourceId: origin.sourceRef, fileEntryId: uploaded.id, role: 'attachment' }).run()
    const handle = createAssistantFileAttachmentHandle(uploaded.id)
    const work = await dispatchWork(origin, {
      title: 'Check checkout-v2',
      message: 'Read checkout-v2.csv',
      attachments: [handle]
    })
    const workerSession = agentSessionService.getById(work.sessionId)
    const workerAgent = agentService.getAgent(workerSession.agentId!)!
    const workerDir = path.join(root, 'worker-workspace')
    await mkdir(workerDir, { recursive: true })
    if (workerSession.workspaceId) {
      db.db.update(workspaces).set({ path: workerDir }).where(eq(workspaces.id, workerSession.workspaceId)).run()
    }

    const replyId = crypto.randomUUID()
    messages.saveMessage({
      sessionId: work.sessionId,
      parentId: work.deliveryId,
      message: { id: replyId, role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    messages.linkReply(work.sessionId, [work.deliveryId], replyId)
    expect(messages.claimSessionDeliveryTx(db.db, work.sessionId, work.deliveryId, replyId)).not.toBeNull()

    const storage = new MemoryStorage()
    let nativeRoot: string | undefined
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getInteractionState: () => ({ currentTurn: 'headless' as const }),
      getLiveAssistantMessageId: (id: string) => (id === work.sessionId ? replyId : undefined)
    })
    const servers = buildAgentMcpServers(
      agentSessionService.getById(work.sessionId),
      workerAgent,
      new Set(['files']),
      undefined,
      null,
      workerDir,
      [],
      { sourceChannel: null, channels: [], allowAnyOwnedChannel: false }
    )
    const policy = {
      getInteractionState: () => ({ currentTurn: 'headless' as const, userResponse: 'unavailable' as const }),
      getPermissionMode: () => 'auto' as const,
      isDisabled: () => false
    }
    const bridge = await createDurableMcp(servers, {
      coordinator: {
        coordinatorRoot: false,
        root: {
          sessionId: work.sessionId,
          agentId: workerAgent.id,
          contextId: crypto.randomUUID(),
          getNativeRootThreadId: () => nativeRoot,
          readSubmission: (id, context) => storage.submission(id, context)
        },
        policy
      }
    })
    const registry = createRegistry()
    registry.install(createCodemodeExtension({ sandbox: new CodemodeSandbox(), models: false }))
    registry.install(createToolSearchExtension())
    registry.install(bridge.extension)
    registry.install(
      piMcpApproval({
        ...policy,
        sessionId: work.sessionId,
        workspacePath: workerDir,
        agentDataPath: workerDir,
        additionalReadOnlyRoots: [],
        mcp: bridge.metadata,
        mountedServers: new Set(Object.keys(servers)),
        isBuiltinMcpTool: (name) => bridge.metadata.get(name)?.serverName === 'files'
      })
    )
    const provider = fauxProvider({ tokensPerSecond: 1000000 })
    const script = [
      `const raw = await tools.mcp__files__read_file({ filename: ${JSON.stringify(handle)} })`,
      `const md = await tools.mcp__files__to_markdown({ path: ${JSON.stringify(handle)} })`,
      `console.log(JSON.stringify({ raw, md }))`
    ].join('\n')
    provider.setResponses([
      fauxAssistantMessage([fauxToolCall('codemode', { code: script })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('Verified.')
    ])
    const models = createModels()
    models.setProvider(provider.provider)
    const native = await Harness.open(storage, { registry, models }, ctx)
    try {
      const conversation = await native.createConversation(
        { ownership: { kind: 'ownerless' }, agent: { model: { provider: 'faux', modelId: 'faux-1' } } },
        ctx
      )
      nativeRoot = String(conversation.id)
      const submission = await conversation.submit({ type: 'input', content: 'run', requestId: work.deliveryId }, ctx)
      native.resume()
      await submission.wait(ctx)
      const entries = await conversation.entries({ order: 'ascending' }, 100, undefined, ctx)
      const results = entries.items
        .flatMap((entry) => entry.model ?? [])
        .filter((message) => message.role === 'toolResult')
      const codemodeResult = results.find((message) => message.toolName === 'codemode')
      const text = codemodeResult?.content.map((part) => (part.type === 'text' ? part.text : '')).join('\n') ?? ''
      expect(codemodeResult?.isError, text).toBe(false)
      expect(text).toContain('B,120,1000')
      expect(text).toContain('.md')
    } finally {
      await native.close(ctx)
      await bridge.close()
    }
  })
})

describe('formatCoordinatorDelegationOutput', () => {
  it('embeds turn-yield guidance inside valid JSON for accepted delegations and partial batches without altering pure errors', async () => {
    const { formatCoordinatorDelegationOutput } = await import('./durableCoordinatorTools')
    const acceptedPayload = {
      items: [{ item: 1, accepted: true, work_id: 'w1', revision: 1, session_id: 's1', delivery_id: 'd1' }]
    }
    const formattedAccepted = formatCoordinatorDelegationOutput(JSON.stringify(acceptedPayload), false)
    const parsedAccepted = JSON.parse(formattedAccepted)
    expect(parsedAccepted).toMatchObject(acceptedPayload)
    expect(parsedAccepted.guidance).toContain('end this turn')
    expect(parsedAccepted.guidance).toContain('Do not wait, run shell sleep, poll list_work')

    const partialPayload = {
      items: [
        { item: 1, accepted: true, work_id: 'w1', revision: 1, session_id: 's1', delivery_id: 'd1' },
        { title: 'Second', accepted: false, error: 'Missing attachment' }
      ]
    }
    const formattedPartial = formatCoordinatorDelegationOutput(JSON.stringify(partialPayload), true)
    const parsedPartial = JSON.parse(formattedPartial)
    expect(parsedPartial).toMatchObject(partialPayload)
    expect(parsedPartial.guidance).toContain('Handle only items with accepted: false')

    const rejected = JSON.stringify({ error: 'Unavailable' })
    expect(formatCoordinatorDelegationOutput(rejected, true)).toBe(rejected)
    expect(formatCoordinatorDelegationOutput('plain error', true)).toBe('plain error')
  })
})
