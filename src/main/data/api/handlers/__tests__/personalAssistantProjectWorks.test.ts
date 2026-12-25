import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { publishToUser } from '@test-helpers/db/coordinatorPublication'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { personalAssistantHandlers as api } from '@data/api/handlers/personalAssistant'
import { agentTable } from '@data/db/schemas/agent'
import { agentDurableStoreTable } from '@data/db/schemas/agentDurableStore'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService as workspaces } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { AgentLifecycleService } from '@main/ai/agents/AgentLifecycleService'
import { coordinateProject } from '@main/ai/agentSession/coordinatorAssignments'
import { cancelWork, dispatchWork, listWorkTargets, type WorkReceipt } from '@main/ai/agentSession/coordinatorDispatch'
import { assertSessionAccess, ordinarySessionAccess } from '@main/ai/agentSession/paAccess'
import { parseToolResultImageUrl, readToolResultImage } from '@main/ai/messages/toolResultImageResources'
import { readToolResult } from '@main/ai/messages/toolResultRead'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { BaseService } from '@main/core/lifecycle'
import { isDeferredToolOutput } from '@shared/ai/transport'
import { ErrorCode } from '@shared/data/api/errors'
import type { WorkSelection } from '@shared/data/api/schemas/personalAssistant'
import { type HandlerResult, isCustomStatusResult } from '@shared/data/api/types'
import type { CherryMessagePart } from '@shared/data/types/message'

function payload<T>(result: HandlerResult<T>): T {
  return isCustomStatusResult<T>(result) ? result.data : result
}

describe('Projects read models and work continuation', () => {
  const dbh = setupTestDatabase()
  let directory: string
  const instruction = 'Write a report.'
  const list = (workspaceId: string) => api['/pa/works'].GET({ query: { workspaceId } }).then(payload)
  const detail = (id: string, workspaceId?: string) =>
    api['/pa/works/:id'].GET({ params: { id }, query: workspaceId ? { workspaceId } : undefined }).then(payload)
  const process = ({ workRef: id, revision: expectedRevision }: WorkReceipt, workspaceId?: string) =>
    api['/pa/works/:id/process'].GET({ params: { id }, query: { workspaceId, expectedRevision } }).then(payload)
  const conversation = (coordinatorWorkspaceId?: string) =>
    api['/pa/conversation']
      .GET({ query: coordinatorWorkspaceId ? { coordinatorWorkspaceId } : undefined })
      .then(payload)
  const destination = (sessionId: string) => api['/pa/entry/:sessionId'].GET({ params: { sessionId } }).then(payload)
  const notFound = { code: ErrorCode.NOT_FOUND }

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'pa-project-works-'))
    const original = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.agents.builtin' ? resolve('resources/builtin-agents', file ?? '') : original(key, file)
    )
  })

  afterEach(async () => {
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    await rm(directory, { force: true, recursive: true })
  })

  async function project(name: string) {
    const path = join(directory, name)
    await mkdir(path)
    const workspaceId = workspaces.findOrCreateByPath(path).id
    pa.enableProject({ workspaceId })
    return workspaceId
  }

  function setupRecovery() {
    BaseService.resetInstances()
    MockApplicationUtils.setService('AiStreamManager', { isWriteQuiesced: false })
    const lifecycle = new AgentLifecycleService()
    MockApplicationUtils.setService('AgentLifecycleService', lifecycle)
    return lifecycle
  }

  it.each(['global', 'project'])(
    'restores only the original archived %s coordinator through the lifecycle service',
    async (scope) => {
      const workspaceId = scope === 'project' ? await project('Release') : undefined
      const query = workspaceId ? { workspaceId } : {}
      const check = () => api['/pa/scopes/binding-status'].GET({ query }).then(payload)
      expect(await check()).toEqual({ status: 'unbound' })
      const original = workspaceId ? pa.ensureProjectCoordinator(workspaceId) : pa.ensureGlobal()
      const lifecycle = setupRecovery()
      const prior = messages.saveMessage({
        sessionId: original.mainSessionId,
        message: {
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Keep the original brief.' }] }
        }
      })
      const archived = eq(agentSessionTable.id, original.mainSessionId)
      dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(archived).run()
      expect(await check()).toEqual({ status: 'needs_repair', canRestore: true })
      await expect(lifecycle.restoreSession(original.mainSessionId)).rejects.toMatchObject(notFound)
      await expect(lifecycle.restoreCoordinatorSession(workspaceId)).resolves.toEqual(original)
      expect(await check()).toEqual({ status: 'bound', binding: original })
      expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(1)
      expect(
        dbh.db
          .select()
          .from(agentSessionMessageTable)
          .all()
          .filter((m) => m.role === 'user')
          .map((m) => m.id)
      ).toEqual([prior.id])
      expect(messages.getSessionMessage(original.mainSessionId, prior.id).data.parts).toEqual([
        { type: 'text', text: 'Keep the original brief.' }
      ])
    }
  )

  it('rechecks ownership after workspace recovery and refuses to restore a different identity', async () => {
    const original = pa.ensureGlobal()
    const archived = eq(agentSessionTable.id, original.mainSessionId)
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(archived).run()
    const lifecycle = setupRecovery()
    const storage = application.get('AgentWorkspaceStorageService')
    vi.spyOn(storage, 'restoreWorkspaces').mockImplementationOnce(async (_workspaces, activate) => {
      dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, original.agentId)).run()
      return activate()
    })
    await expect(lifecycle.restoreCoordinatorSession()).rejects.toMatchObject({ code: ErrorCode.CONFLICT })
    expect(await api['/pa/scopes/binding-status'].GET({}).then(payload)).toEqual({
      status: 'needs_repair',
      canRestore: false
    })
    expect(dbh.db.select().from(agentSessionTable).where(archived).get()?.deletedAt).toEqual(expect.any(Number))
  })

  it('does not offer recovery for a global coordinator moved into a project directory', async () => {
    const original = pa.ensureGlobal()
    const workspaceId = await project('Other')
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now(), workspaceId })
      .where(eq(agentSessionTable.id, original.mainSessionId))
      .run()
    expect(await api['/pa/scopes/binding-status'].GET({}).then(payload)).toEqual({
      status: 'needs_repair',
      canRestore: false
    })
  })

  it('rejects a different archive of the same session after workspace I/O', async () => {
    const original = pa.ensureGlobal()
    const archived = eq(agentSessionTable.id, original.mainSessionId)
    dbh.db.update(agentSessionTable).set({ deletedAt: 10 }).where(archived).run()
    const lifecycle = setupRecovery()
    const storage = application.get('AgentWorkspaceStorageService')
    vi.spyOn(storage, 'restoreWorkspaces').mockImplementationOnce(async (_workspaces, activate) => {
      dbh.db.update(agentSessionTable).set({ deletedAt: 20 }).where(archived).run()
      return activate()
    })
    await expect(lifecycle.restoreCoordinatorSession()).rejects.toMatchObject({ code: ErrorCode.CONFLICT })
    expect(dbh.db.select().from(agentSessionTable).where(archived).get()?.deletedAt).toBe(20)
  })

  function request(
    host: ReturnType<typeof seedCoordinatorTurn>,
    sourceId: string,
    text = instruction,
    selection?: WorkSelection
  ) {
    return host.next(sourceId, text, (sessionId, sourceRef) =>
      publications.recordInputTx(dbh.db, sessionId, sourceRef, selection)
    )
  }

  function tool(toolCallId: string, output = 'done'): CherryMessagePart {
    return {
      type: 'dynamic-tool',
      toolName: 'read_file',
      toolCallId,
      input: { path: toolCallId },
      state: 'output-available',
      output
    }
  }

  function finish(work: WorkReceipt, parts: CherryMessagePart[] = []) {
    const reply = messages.saveMessage({
      sessionId: work.sessionId,
      parentId: work.deliveryId,
      message: {
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Worker draft' }, ...parts] }
      }
    })
    messages.linkReply(work.sessionId, [work.deliveryId], reply.id)
    pa.assertWorkDeliveryTx(dbh.db, work.sessionId, work.deliveryId)
    messages.claimSessionDeliveryTx(dbh.db, work.sessionId, work.deliveryId, reply.id)
    const receipt = messages.finalizeSessionDelivery({
      requestSessionId: work.sessionId,
      requestMessageId: work.deliveryId,
      assistantMessageId: reply.id,
      outcome: 'success'
    })!
    return { reply, receipt }
  }

  it('keeps a status answer separate from delivery even after the worker finishes', async () => {
    const host = seedCoordinatorTurn(dbh.db)
    const work = await dispatchWork(request(host, 'initial'), { message: instruction, title: 'A' })
    const selection = { workRef: work.workRef, expectedRevision: work.revision }
    expect((await process(work)).delivered).toBe(false)

    const question = request(host, 'question', 'What is the status of A?', selection)
    await publishToUser(question, {
      kind: 'answer',
      message: 'A is still queued.',
      work_id: work.workRef,
      expected_revision: work.revision
    })
    expect((await conversation()).entries.at(-1)).toMatchObject({ kind: 'answer', text: 'A is still queued.' })
    expect((await detail(work.workRef)).status).toBe('accepted')
    expect((await process(work)).delivered).toBe(false)

    const { receipt } = finish(work)
    expect((await process(work)).delivered).toBe(false)
    await publishToUser(host.receive(receipt.id), { message: 'Report ready.' })
    expect((await process(work)).delivered).toBe(true)
  })

  it('isolates the selected revision in a reused worker and keeps large results scoped to their part', async () => {
    const host = seedCoordinatorTurn(dbh.db)
    const first = await dispatchWork(request(host, 'first'), { message: instruction })
    const previous = finish(first, [tool('old-private-tool')])
    await publishToUser(host.receive(previous.receipt.id), { message: 'First report' })
    expect((await process(first)).delivered).toBe(true)

    const selection = { workRef: first.workRef, expectedRevision: first.revision }
    const second = await dispatchWork(request(host, 'revision', instruction, selection), {
      message: instruction,
      ...selection
    })
    expect(second.sessionId).toBe(first.sessionId)
    await expect(process(first)).rejects.toMatchObject(notFound)
    await expect(process(second)).resolves.toMatchObject({
      delivered: false,
      runs: [{ status: 'accepted', messages: [] }]
    })
    const large = 'x'.repeat(40000)
    const { reply } = finish(second, [
      { type: 'reasoning', text: 'Private reasoning' },
      tool('current'),
      {
        type: 'data-agent-plan',
        id: 'plan',
        data: { entries: [{ id: '1', content: 'Read file', status: 'completed' }] }
      },
      {
        type: 'data-agent-task-event',
        data: { event: 'notification', taskId: 'child', status: 'completed', toolUseId: 'current' }
      },
      tool('large', large),
      {
        type: 'dynamic-tool',
        toolName: 'read_file',
        toolCallId: 'error',
        input: {},
        state: 'output-error',
        errorText: large
      }
    ])
    const result = await process(second)
    expect(result.delivered).toBe(false)
    expect(result.runs).toHaveLength(1)
    const [run] = result.runs
    expect(run).toMatchObject({
      workRef: second.workRef,
      revision: 2,
      status: 'completed',
      messages: [{ id: reply.id, role: 'assistant' }]
    })
    const [{ parts, partIds }] = run.messages
    expect(parts.map((p) => p.type)).toEqual([
      'dynamic-tool',
      'data-agent-plan',
      'data-agent-task-event',
      'dynamic-tool',
      'dynamic-tool'
    ])
    expect(parts[0]).toMatchObject(tool('current'))
    const stored = messages.getStoredMessageParts(second.sessionId, reply.id)
    expect(partIds).toEqual(stored.slice(2).map((p) => p.partId))
    const ref = (index: number, toolCallId: string) => ({
      $deferredToolResult: { topicId: run.topicId, messageId: reply.id, partId: partIds![index], toolCallId }
    })
    expect(parts[3]).toMatchObject({ output: ref(3, 'large') })
    expect(parts[4]).toMatchObject({ resultProviderMetadata: { cherry: { deferredToolOutput: ref(4, 'error') } } })
    expect(JSON.stringify(result)).not.toContain(second.sessionId)
    expect(JSON.stringify(result)).not.toContain(large)
    const full = { ...ref(3, 'large').$deferredToolResult, purpose: 'full' as const }
    await expect(readToolResult(full)).resolves.toEqual({ status: 'ready', purpose: 'full', output: large })
    await expect(readToolResult({ ...full, messageId: previous.reply.id })).resolves.toEqual({ status: 'unavailable' })
    messages.linkReply(first.sessionId, [first.deliveryId], reply.id)
    await expect(process(second)).rejects.toMatchObject(notFound)
    messages.linkReply(first.sessionId, [first.deliveryId], previous.reply.id)
    const revise = { workRef: second.workRef, expectedRevision: second.revision }
    await dispatchWork(request(host, 'third', instruction, revise), { message: instruction, ...revise })
    await expect(readToolResult(full)).resolves.toEqual({ status: 'unavailable' })
  })

  it('reads only the image attached to the current work revision through its preview URL', async () => {
    const host = seedCoordinatorTurn(dbh.db)
    const work = await dispatchWork(request(host, 'image'), { message: instruction })
    const image = { type: 'image', data: Buffer.from('png').toString('base64'), mimeType: 'image/png' }
    finish(work, [
      { ...tool('image'), output: { content: [image, { type: 'text', text: 'x'.repeat(40000) }] } } as CherryMessagePart
    ])
    const [part] = (await process(work)).runs[0].messages[0].parts
    if (part.type !== 'dynamic-tool' || !isDeferredToolOutput(part.output)) throw Error('Expected a deferred image')
    const preview = await readToolResult({ ...part.output.$deferredToolResult, purpose: 'preview' })
    expect(preview).toMatchObject({ status: 'ready', purpose: 'preview' })
    if (preview.status !== 'ready' || preview.purpose !== 'preview') throw Error('No preview')
    const uri = (preview.output as { content: { uri: string }[] }).content[0].uri
    const ref = parseToolResultImageUrl(new URL(uri))!
    await expect(readToolResultImage(ref, 0)).resolves.toMatchObject({ data: Buffer.from('png') })
    const selection = { workRef: work.workRef, expectedRevision: work.revision }
    await dispatchWork(request(host, 'new-source', instruction, selection), { message: instruction, ...selection })
    await expect(readToolResultImage(ref, 0)).resolves.toBeUndefined()
  })

  it('opens only the child spawned by this worker revision and scopes deferred reads to its archive', async () => {
    const host = seedCoordinatorTurn(dbh.db)
    const first = await dispatchWork(request(host, 'first'), { message: instruction })
    const store = dbh.db
      .insert(agentDurableStoreTable)
      .values({ fileName: 'worker.sqlite', state: 'bound' })
      .returning()
      .get()
    const root = contexts.reserveBranchTx(dbh.db, {
      sessionId: first.sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: store.id,
      nativeThreadId: 'worker',
      status: 'active'
    })
    const spawn = (id: string): CherryMessagePart => ({
      type: 'dynamic-tool',
      toolName: 'Agent',
      toolCallId: id,
      input: { description: 'Research' },
      state: 'output-available',
      output: 'done'
    })
    finish(first, [spawn('previous')])
    contexts.child(root.id, 'old-thread', 'previous', 'Previous agent')
    const selection = { workRef: first.workRef, expectedRevision: first.revision }
    const work = await dispatchWork(request(host, 'revision', instruction, selection), {
      message: instruction,
      ...selection
    })
    const { reply } = finish(work, [spawn('current')])
    messages.stampMessageContextTx(dbh.db, work.sessionId, [reply.id], root.id)
    const child = contexts.child(root.id, 'new-thread', 'current', 'Current agent')
    const large = 'result'.repeat(7000)
    const saved = messages.saveMessage({
      sessionId: child.sessionId,
      contextId: child.id,
      message: {
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Private transcript' }, tool('child-tool', large)] }
      }
    })
    const read = (spawnId: string) =>
      api['/pa/works/:id/process']
        .GET({
          params: { id: work.workRef },
          query: { expectedRevision: work.revision, workerRef: work.workRef, childPath: [spawnId] }
        })
        .then(payload)
    await expect(read('previous')).rejects.toMatchObject(notFound)
    const result = await read('current')
    expect(result.runs).toMatchObject([
      { workRef: work.workRef, messages: [{ id: saved.id, parts: [{ toolCallId: 'child-tool' }] }] }
    ])
    expect(JSON.stringify(result)).not.toContain('Private transcript')
    expect(JSON.stringify(result)).not.toContain(child.sessionId)
    const [run] = result.runs
    const [part] = run.messages[0].parts
    if (part.type !== 'dynamic-tool' || !isDeferredToolOutput(part.output))
      throw Error('Expected a deferred tool result')
    const full = { ...part.output.$deferredToolResult, purpose: 'full' as const }
    expect(full.topicId).toBe(run.topicId)
    await expect(readToolResult(full)).resolves.toEqual({ status: 'ready', purpose: 'full', output: large })
    const parent = await process(work)
    await expect(readToolResult({ ...full, topicId: parent.runs[0].topicId })).resolves.toEqual({
      status: 'unavailable'
    })
    const anotherRoot = contexts.reserveBranchTx(dbh.db, {
      sessionId: work.sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: store.id,
      nativeThreadId: 'another-root',
      status: 'active'
    })
    dbh.db
      .update(agentSessionMessageTable)
      .set({ contextId: anotherRoot.id })
      .where(eq(agentSessionMessageTable.id, reply.id))
      .run()
    await expect(read('current')).rejects.toMatchObject(notFound)
    await expect(readToolResult(full)).resolves.toEqual({ status: 'unavailable' })
  })

  it('shows the live reply only while the project worker owns that turn and retains committed tools on cancellation', async () => {
    const workspaceId = await project('A')
    const host = seedCoordinatorTurn(dbh.db, workspaceId)
    const work = await dispatchWork(request(host, 'live'), { message: instruction })
    const { sessionId, deliveryId } = work
    const { id } = messages.saveMessage({
      sessionId,
      parentId: deliveryId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    messages.linkReply(sessionId, [deliveryId], id)
    messages.claimSessionDeliveryTx(dbh.db, sessionId, deliveryId, id)
    messages.saveCompletedMessageParts(sessionId, id, {
      order: ['committed'],
      parts: new Map([['committed', tool('saved')]])
    })
    const live = vi.fn(() => ({
      id,
      role: 'assistant' as const,
      partIds: ['text', 'active'],
      parts: [{ type: 'text' as const, text: 'private' }, tool('running')]
    }))
    MockApplicationUtils.setService('AgentSessionRuntimeService', { readWorkActivity: live })
    const read = async () => (await process(work, workspaceId)).runs[0]
    expect(await read()).toMatchObject({
      status: 'running',
      messages: [{ partIds: ['active'], parts: [tool('running')] }]
    })
    expect(live).toHaveBeenCalledWith(sessionId, id)
    messages.failSessionDelivery(messages.getSessionMessage(sessionId, deliveryId), {
      code: 'CANCELLED',
      message: 'Cancelled'
    })
    expect(await read()).toMatchObject({
      status: 'cancelled',
      messages: [{ partIds: ['committed'], parts: [tool('saved')] }]
    })
    expect(live).toHaveBeenCalledTimes(1)
  })

  it('counts just the results explicitly included in a multi-work summary', async () => {
    const host = seedCoordinatorTurn(dbh.db)
    const origin = request(host, 'joint')
    const first = await dispatchWork(origin, { message: instruction })
    const second = await dispatchWork(origin, { message: 'Translate' })
    const later = await dispatchWork(origin, { message: 'Check totals' })
    const { receipt } = finish(first)
    finish(second)
    const turn = host.receive(receipt.id)
    await publishToUser(turn, { kind: 'progress', message: 'Almost ready' })
    expect((await process(first)).delivered).toBe(false)
    await publishToUser(turn, {
      message: 'Both results are ready',
      covered_delivery_ids: [first.deliveryId, second.deliveryId]
    })
    expect((await process(first)).delivered).toBe(true)
    expect((await process(second)).delivered).toBe(true)
    expect((await process(later)).delivered).toBe(false)
  })

  it('reads only verified children for the current handoff and never publishes the coordinator turn', async () => {
    const workspaceId = await project('A')
    const global = seedCoordinatorTurn(dbh.db)
    const host = seedCoordinatorTurn(dbh.db, workspaceId)
    const local = await dispatchWork(request(host, 'unrelated'), { message: instruction })
    finish(local, [tool('unrelated')])
    const parent = await coordinateProject(request(global, 'handoff'), {
      project: workspaceId,
      acceptance: instruction,
      message: instruction
    })
    const turn = host.receive(parent.deliveryId)
    const child = await dispatchWork(turn, { message: instruction })
    const { reply } = finish(child, [tool('visible')])
    messages.saveCompletedMessageParts(host.sessionId, turn.turnRef, {
      order: ['mixed'],
      parts: new Map([['mixed', tool('mixed-project-tool')]])
    })
    const result = await process(parent)
    expect(result.runs).toMatchObject([
      { workRef: child.workRef, messages: [{ id: reply.id, parts: [tool('visible')] }] }
    ])
    await expect(process(child)).rejects.toMatchObject(notFound)
    await expect(process(child, workspaceId)).resolves.toMatchObject({
      delivered: false,
      runs: result.runs.map(({ workRef }) => ({ workRef }))
    })
    await expect(process(parent, await project('B'))).rejects.toMatchObject(notFound)
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, child.sessionId))
      .run()
    await expect(process(parent)).resolves.toMatchObject({ runs: [] })
  })

  it('changes only the selected private worker, rejects an old window and restores the current agent default', async () => {
    const workspaceId = await project('A')
    const host = seedCoordinatorTurn(dbh.db, workspaceId)
    const origin = request(host, 'work-model')
    const work = await dispatchWork(origin, { message: instruction })
    const sibling = await dispatchWork(origin, { message: instruction, title: 'Second review' })
    const agentId = agentSessionService.getById(work.sessionId).agentId!
    dbh.db
      .insert(userProviderTable)
      .values({ providerId: 'p', name: 'Provider', isEnabled: true, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(userModelTable)
      .values(
        ['a', 'b'].map((modelId, i) => ({
          id: 'p::' + modelId,
          providerId: 'p',
          modelId,
          name: modelId,
          capabilities: [],
          supportsStreaming: true,
          orderKey: 'a' + i
        }))
      )
      .run()
    const endpoint = api['/pa/works/:id/model']
    const params = { id: work.workRef }
    const query = { workspaceId, expectedRevision: 1 }
    const read = () => endpoint.GET({ params, query }).then(payload)
    const initial = await read()
    expect(initial).toMatchObject({ model: null, canReset: false, source: 'worker' })
    expect(initial).not.toHaveProperty('sessionId')
    const change = (model: 'p::a' | 'p::b' | null, expectedVersion = initial.version!) =>
      endpoint.PUT({ params, body: { ...query, expectedVersion, model } })
    await change('p::a')
    expect(agentSessionService.getById(work.sessionId).model).toBe('p::a')
    expect(agentSessionService.getById(sibling.sessionId).model).toBeNull()
    await expect(change('p::b')).rejects.toMatchObject({ code: ErrorCode.CONCURRENT_MODIFICATION })
    await expect(change(null, (await read()).version)).rejects.toMatchObject(notFound)
    dbh.db.update(agentTable).set({ model: 'p::b' }).where(eq(agentTable.id, agentId)).run()
    await change(null, (await read()).version)
    expect(agentSessionService.getById(work.sessionId).model).toBeNull()
    expect(await read()).toMatchObject({ model: 'p::b', overridden: false })
    const active = await read()
    pa.updateProject(workspaceId, { state: 'archived', expectedRevision: 1 })
    await expect(change('p::a', active.version)).rejects.toThrow()
    expect(agentSessionService.getById(work.sessionId).model).toBeNull()
  })

  it('has distinct public history and keeps unopened, forged and damaged bindings unavailable', async () => {
    const a = await project('A')
    const b = await project('B')
    await expect(conversation(a)).rejects.toMatchObject(notFound)
    expect(pa.resolveProject(a).binding).toBe('unbound')
    const global = seedCoordinatorTurn(dbh.db)
    const aHost = seedCoordinatorTurn(dbh.db, a)
    const bHost = seedCoordinatorTurn(dbh.db, b)
    for (const [host, label] of [
      [global, 'global'],
      [aHost, 'A'],
      [bHost, 'B']
    ] as const) {
      const turn = request(host, 'input-' + label, label + ' input')
      await publishToUser(turn, { message: label + ' answer' })
    }
    expect(() => aHost.next('unadmitted-project-input')).toThrow('Missing trusted coordinator fixture')
    expect(await conversation(a)).not.toHaveProperty('schedulingEnabled')
    MockApplicationUtils.setService('AgentJobsService', { listPaPlans: () => [] })
    await expect(conversation()).resolves.toMatchObject({ schedulingEnabled: true })
    await expect(conversation(a)).resolves.toMatchObject({ schedulingEnabled: true })
    const texts = async (id?: string) => (await conversation(id)).entries.map(({ text }) => text)
    await expect(texts()).resolves.toEqual(['global input', 'global answer'])
    await expect(texts(a)).resolves.toEqual(['A input', 'A answer'])
    await expect(texts(b)).resolves.toEqual(['B input', 'B answer'])
    expect(() => assertSessionAccess(aHost.sessionId, ordinarySessionAccess)).toThrow()
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, aHost.sessionId))
      .run()
    await expect(conversation(a)).rejects.toMatchObject(notFound)
    await expect(texts(b)).resolves.toEqual(['B input', 'B answer'])
  })

  it('revises the exact project work and returns its completion to the project conversation', async () => {
    const a = await project('A')
    const b = await project('B')
    const global = seedCoordinatorTurn(dbh.db)
    const aHost = seedCoordinatorTurn(dbh.db, a)
    const other = await dispatchWork(request(global, 'global-work'), {
      title: 'Report',
      message: instruction,
      workspace_id: a
    })
    const aTurn = request(aHost, 'local-work')
    const local = await dispatchWork(aTurn, { title: 'Report', message: instruction })
    const { reply, receipt } = finish(local)
    const completion = aHost.receive(receipt.id)
    await publishToUser(completion, { message: 'A report is ready' })
    await expect(destination(other.sessionId)).resolves.toEqual({ kind: 'work-card', workRef: other.workRef })
    await expect(destination(local.sessionId)).resolves.toEqual({
      kind: 'work-card',
      workRef: local.workRef,
      workspaceId: a
    })
    await expect(detail(other.workRef, a)).resolves.toMatchObject({ workspaceId: a, continuation: {} })
    await expect(detail(local.workRef, a)).resolves.toMatchObject({
      workspaceId: a,
      continuation: { coordinatorWorkspaceId: a },
      status: 'completed'
    })
    await expect(detail(local.workRef)).rejects.toMatchObject(notFound)
    await expect(detail(local.workRef, b)).rejects.toMatchObject(notFound)
    expect((await list(a)).map(({ workRef }) => workRef).sort()).toEqual([other.workRef, local.workRef].sort())
    await expect(list(b)).resolves.toEqual([])
    expect((await conversation(a)).work.map(({ workRef }) => workRef)).toEqual([local.workRef])
    expect((await conversation(a)).entries.map(({ text }) => text)).toEqual([instruction, 'A report is ready'])
    expect((await conversation()).entries.map(({ text }) => text)).toEqual([instruction])

    expect(() => request(aHost, 'forged-owner', instruction, { workRef: other.workRef, expectedRevision: 1 })).toThrow(
      expect.objectContaining(notFound)
    )
    const selected = { workRef: local.workRef, expectedRevision: 1 }
    const updated = await dispatchWork(request(aHost, 'revise-local', instruction, selected), {
      title: 'Report',
      message: instruction,
      ...selected
    })
    expect(updated).toMatchObject({ workRef: local.workRef, sessionId: local.sessionId, revision: 2 })
    const anchor = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, updated.deliveryId))
      .get()
    expect(anchor?.parentId).toBe(reply.id)
    expect(() => request(aHost, 'stale-revision', instruction, selected)).toThrow(expect.objectContaining(notFound))
    await expect(detail(other.workRef, a)).resolves.toMatchObject({ revision: 1 })
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, local.sessionId))
      .run()
    await expect(detail(local.workRef, a)).rejects.toMatchObject(notFound)
    expect((await list(a)).map(({ workRef }) => workRef)).toEqual([other.workRef])
  })

  it.each(['paused', 'archived'] as const)(
    'settles only a claimed direct receipt while the project is %s',
    async (state) => {
      const a = await project('A')
      seedCoordinatorTurn(dbh.db)
      const host = seedCoordinatorTurn(dbh.db, a)
      const turn = request(host, 'direct')
      const ready = await dispatchWork(turn, { message: instruction })
      const queued = await dispatchWork(turn, { message: instruction, title: 'Queued follow-up' })
      const { receipt } = finish(ready)
      const locked = { code: ErrorCode.RESOURCE_LOCKED }
      pa.updateProject(a, { state, expectedRevision: 1 })
      expect(() => pa.assertCoordinatorClaimTx(dbh.db, host.sessionId, receipt.id)).toThrow(
        expect.objectContaining(locked)
      )
      pa.updateProject(a, { state: 'active', expectedRevision: 2 })
      pa.assertCoordinatorClaimTx(dbh.db, host.sessionId, receipt.id)
      const completion = host.receive(receipt.id)
      pa.updateProject(a, { state, expectedRevision: 3 })
      expect(() => pa.assertWorkDeliveryTx(dbh.db, queued.sessionId, queued.deliveryId)).toThrow(
        expect.objectContaining(locked)
      )
      await expect(dispatchWork(completion, { message: instruction })).rejects.toMatchObject(locked)
      await expect(cancelWork(completion, queued.deliveryId)).rejects.toMatchObject(locked)
      await expect(publishToUser(completion, { message: 'In progress.', kind: 'progress' })).rejects.toMatchObject(
        notFound
      )
      const result = { message: 'Report delivered.' }
      const first = await publishToUser(completion, result)
      expect((await conversation(a)).entries.at(-1)?.id).toEqual(first.messageId)
      dbh.db
        .update(agentSessionMessageTable)
        .set({ status: 'success' })
        .where(eq(agentSessionMessageTable.id, completion.turnRef))
        .run()
      messages.finalizeSessionDelivery({
        requestSessionId: host.sessionId,
        requestMessageId: receipt.id,
        assistantMessageId: completion.turnRef,
        outcome: 'success'
      })
      pa.updateProject(a, { state: 'active', expectedRevision: 4 })
      pa.assertWorkDeliveryTx(dbh.db, queued.sessionId, queued.deliveryId)
      expect((await conversation(a)).entries.map(({ text }) => text)).toEqual([instruction, result.message])
      expect((await conversation()).entries).toEqual([])
      expect(await detail(ready.workRef, a)).not.toHaveProperty('blocker')
      await expect(publishToUser(completion, result)).rejects.toMatchObject(notFound)
    }
  )

  it('keeps project inputs and authorized work available when the independent global binding breaks', async () => {
    const a = await project('A')
    const global = seedCoordinatorTurn(dbh.db)
    const host = seedCoordinatorTurn(dbh.db, a)
    const other = await dispatchWork(request(global, 'global-work'), { message: instruction, workspace_id: a })
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, global.sessionId))
      .run()
    const turn = request(host, 'project-work')
    const local = await dispatchWork(turn, { message: instruction })
    await expect.soft(list(a)).resolves.toMatchObject([{ workRef: local.workRef }])
    await expect(detail(other.workRef, a)).rejects.toMatchObject(notFound)
    const targets = listWorkTargets(turn)
    expect(targets.visible.work).toHaveLength(1)
    expect(targets.work(targets.visible.work[0].work_id)?.workRef).toBe(local.workRef)
    expect(targets.visible.previousWork ?? []).toEqual([])
    await publishToUser(turn, { message: 'Working on it.' })
    expect((await conversation(a)).entries.map(({ text }) => text)).toEqual([instruction, 'Working on it.'])
    expect(() => pa.ensureGlobal()).toThrow()
  })

  it('redirects a project worker to its current card without requiring a global coordinator', async () => {
    const a = await project('A')
    const host = seedCoordinatorTurn(dbh.db, a)
    const local = await dispatchWork(request(host, 'project-work'), { message: instruction })
    await expect(destination(local.sessionId)).resolves.toEqual({
      kind: 'work-card',
      workspaceId: a,
      workRef: local.workRef
    })
    await expect(destination(host.sessionId)).resolves.toEqual({ kind: 'unavailable' })
    expect(pa.getGlobalBinding()).toBeUndefined()
    const { receipt } = finish(local)
    const completion = host.receive(receipt.id)
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, local.sessionId))
      .run()
    await expect(destination(local.sessionId)).resolves.toEqual({ kind: 'unavailable' })
    await expect(publishToUser(completion, { message: 'Revoked report' })).rejects.toMatchObject(notFound)
    expect((await conversation(a)).entries.map(({ text }) => text)).toEqual([instruction])
  })

  it('keeps assignment children read-only and hides their completions from the project conversation', async () => {
    const a = await project('A')
    const global = seedCoordinatorTurn(dbh.db)
    const aHost = seedCoordinatorTurn(dbh.db, a)
    const origin = request(global, 'delegation')
    const parent = await coordinateProject(origin, { project: a, acceptance: instruction, message: instruction })
    const start = aHost.receive(parent.deliveryId)
    const child = await dispatchWork(start, { message: instruction })
    const { receipt } = finish(child)
    const delegatedCompletion = aHost.receive(receipt.id)
    await expect(publishToUser(delegatedCompletion, { message: 'Delegated private result' })).rejects.toMatchObject(
      notFound
    )
    await expect(destination(child.sessionId)).resolves.toEqual({ kind: 'unavailable' })
    expect(await detail(child.workRef, a)).not.toHaveProperty('continuation')
    await expect(detail(child.workRef)).rejects.toMatchObject(notFound)
    expect(await conversation(a)).toEqual({ entries: [], work: [] })
    expect(dbh.db.select().from(assistantWorkTable).all()).toHaveLength(2)
  })
})
