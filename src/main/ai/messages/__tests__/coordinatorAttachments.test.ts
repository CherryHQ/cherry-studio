import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { McpServer } from '@modelcontextprotocol/server'
import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { publishToUser } from '@test-helpers/db/coordinatorPublication'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { createTestFileServer } from '@test-helpers/mcp/assistantFiles'
import { connectMcpTestClient } from '@test-helpers/mcp/client'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainDbServiceUtils } from '@test-mocks/main/DbService'
import Database from 'better-sqlite3'
import { and, count, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { coordinatorResultFilePartsTx } from '@data/services/assistantMaterials'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { readWorkProcess } from '@data/services/assistantWorkProcess'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { coordinateProject } from '@main/ai/agentSession/coordinatorAssignments'
import { declareCoordinatorArtifacts } from '@main/ai/agentSession/coordinatorDeliverables'
import {
  cancelWork,
  describeDispatchWork,
  dispatchWork,
  listWorkTargets
} from '@main/ai/agentSession/coordinatorDispatch'
import { claimMissingResponses } from '@main/ai/agentSession/coordinatorPublication'
import { replyToParent } from '@main/ai/agentSession/coordinatorReply'
import { createTrustedTurn, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import { registerDocumentTools } from '@main/ai/mcp/servers/cherryDocumentTools'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { buildAgentUserContent } from '@main/ai/runtime/agentUserContent'
import { runWithCoordinatorToolScope } from '@main/ai/runtime/piDurable/durableCoordinatorToolScope'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { agentChatContextProvider } from '@main/ai/streamManager/context/AgentChatContextProvider'
import { BaseService } from '@main/core/lifecycle'
import { FileManager } from '@main/services/file/FileManager'
import { MAX_FILE_SIZE_BYTES } from '@main/utils/downloadAsBase64'
import * as fileUtils from '@main/utils/file'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import type { CherryMessagePart, FileUIPart, TextUIPart } from '@shared/data/types/message'
import { readCherryMeta, withCherryMeta } from '@shared/data/types/uiParts'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { toFileUrl } from '@shared/utils/file'

import { listAgentSessionAttachments } from '../agentSessionAttachments'
import { createAssistantFileAttachmentHandle } from '../assistantFileAttachments'
import {
  bindMaterialsTx,
  coordinatorMaterialPayload,
  prepareMaterials,
  readLiveCoordinatorMaterial,
  registerCoordinatorArtifacts,
  type PreparedMaterials
} from '../coordinatorAttachments'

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

describe('coordinator attachment delivery', () => {
  const db = setupTestDatabase()
  let host: ReturnType<typeof seedCoordinatorTurn>
  let files: FileManager
  let root: string
  let source: string
  let target: string
  let targetId: string

  beforeEach(async () => {
    BaseService.resetInstances()
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'coordinator-materials-')))
    source = path.join(root, 'source')
    target = path.join(root, 'target')
    const storage = path.join(root, 'managed')
    await Promise.all([mkdir(source), mkdir(target), mkdir(storage)])
    vi.mocked(application.getPath).mockImplementation((_key, filename) =>
      filename ? path.join(storage, filename) : storage
    )
    files = new FileManager()
    MockApplicationUtils.setService('FileManager', files)
    host = seedCoordinatorTurn(db.db)
    const { workspaceId } = db.db
      .select({ workspaceId: agentSessionTable.workspaceId })
      .from(agentSessionTable)
      .where(eq(agentSessionTable.id, host.sessionId))
      .get()!
    db.db.update(agentWorkspaceTable).set({ path: source }).where(eq(agentWorkspaceTable.id, workspaceId)).run()
    db.db
      .insert(agentTable)
      .values({
        id: 'worker-agent',
        type: 'pi-durable',
        configuration: { builtin_role: 'assistant' },
        name: 'Analyst',
        instructions: '',
        orderKey: 'a2'
      })
      .run()
    db.db.insert(agentWorkspaceTable).values({ id: 'target', name: 'Target', path: target, orderKey: 'b2' }).run()
    targetId = sessions.create({
      agentId: 'worker-agent',
      name: 'Analyst',
      workspace: { type: 'user', workspaceId: 'target' }
    }).id
  })

  afterEach(async () => {
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
    await rm(root, { recursive: true, force: true })
  })

  function setSource(turn: TrustedTurn, parts: CherryMessagePart[], fileIds: string[] = []) {
    replaceAgentSessionMessagePartsTx(db.db, {
      sessionId: turn.sessionId,
      messageId: turn.sourceRef,
      parts,
      timestampMs: Date.now()
    })
    for (const fileEntryId of fileIds)
      db.db
        .insert(agentSessionMessageFileRefTable)
        .values({
          fileEntryId,
          sourceId: turn.sourceRef,
          role: 'attachment'
        })
        .run()
  }

  async function managed(name: string, content: string): Promise<FileUIPart> {
    const file = await files.createInternalEntry({
      source: 'bytes',
      data: Buffer.from(content),
      name,
      ext: 'csv',
      cleanupPolicy: 'delete_when_unreferenced'
    })
    return withCherryMeta(
      {
        type: 'file',
        url: files.getUrl(file.id),
        mediaType: 'text/csv',
        filename: name + '.csv'
      },
      { fileEntryId: file.id, originalPath: AbsoluteFilePathSchema.parse(path.join(target, 'private-input.csv')) }
    )
  }

  function direct(filePath: string, token: string): FileUIPart {
    return withCherryMeta(
      {
        type: 'file',
        url: toFileUrl(AbsoluteFilePathSchema.parse(filePath)),
        mediaType: 'text/csv',
        filename: path.basename(filePath)
      },
      { originalPath: AbsoluteFilePathSchema.parse(filePath), fileTokenSourceId: token }
    )
  }

  function textWithFile(text: string, token: string): TextUIPart {
    return withCherryMeta(
      { type: 'text', text },
      {
        composer: {
          version: 1,
          tokens: [{ id: 'file:' + token, kind: 'file', label: 'quote.csv', index: 0, textOffset: 0 }]
        }
      }
    )
  }

  function reassignTargetWorkspace() {
    db.db
      .update(agentSessionTable)
      .set({ workspaceId: sessions.getById(host.sessionId).workspaceId })
      .where(eq(agentSessionTable.id, targetId))
      .run()
  }

  function accept(turn: TrustedTurn, prepared: PreparedMaterials) {
    return db.db.transaction((tx) => {
      const delivery = messages.acceptCoordinatorDeliveryTx(tx, {
        senderAgentId: turn.agentId,
        senderSessionId: turn.sessionId,
        senderMessageId: turn.turnRef,
        receiverSessionId: targetId,
        receiverPurpose: 'ordinary',
        ...coordinatorMaterialPayload(prepared)
      })
      assistantWorkService.recordTx(tx, {
        deliveryId: delivery.id,
        workRef: delivery.id,
        revision: 1,
        ownerSessionId: turn.sessionId,
        sourceId: turn.sourceRef,
        fingerprint: 'same-work',
        title: 'Review quotation',
        sessionId: targetId,
        agentId: 'worker-agent',
        workspaceId: 'target'
      })
      bindMaterialsTx(tx, delivery.id, prepared)
      return delivery
    })
  }

  it('never re-authorizes copied work files when a fork clears the delivery envelope', async () => {
    const turn = host.next('fork', 'Read the restricted file')
    const hidden = await managed('restricted', 'private bytes')
    setSource(
      turn,
      [{ type: 'text', text: 'Read the restricted file' }, hidden],
      [readCherryMeta(hidden)!.fileEntryId!]
    )
    const request = accept(turn, await prepareMaterials(turn, { message: 'Review the file.', attachments: ['f1'] }))
    reassignTargetWorkspace()
    const fork = sessions.create({
      agentId: 'worker-agent',
      name: 'Ordinary fork',
      workspace: { type: 'user', workspaceId: 'target' }
    })
    const ordinary = await managed('ordinary', 'ordinary bytes')
    insertAgentSessionMessages(db.db, [
      {
        sessionId: fork.id,
        id: 'copied-input',
        role: 'user',
        status: 'success',
        data: { coordinatedWork: true, parts: request.data.parts }
      },
      {
        sessionId: fork.id,
        id: 'normal-input',
        parentId: 'copied-input',
        role: 'user',
        status: 'success',
        data: { parts: [ordinary] }
      }
    ])
    db.db.update(agentSessionTable).set({ activeNodeId: 'normal-input' }).where(eq(agentSessionTable.id, fork.id)).run()
    expect(messages.getSessionMessage(fork.id, 'copied-input').data.parts?.some((p) => p.type === 'file')).toBe(true)
    expect(messages.listSessionMessages(fork.id, { visibility: 'desktop' }).items.map((message) => message.id)).toEqual(
      ['normal-input']
    )
    expect(listAgentSessionAttachments(fork.id).map((a) => a.displayName)).toEqual(['ordinary.csv'])
  })

  it('invalidates the approval when the working directory changes during file preparation', async () => {
    const origin = host.next('dir-check', 'Compare prices')
    const file = await managed('prices', 'current')
    setSource(origin, [{ type: 'text', text: 'Compare prices' }, file], [readCherryMeta(file)!.fileEntryId!])
    const args = { message: 'Compare prices', workspace_id: 'target', attachments: ['f1'] }
    const approved = describeDispatchWork(origin, args)
    const pending = dispatchWork(origin, args, undefined, approved.identity)
    renameSync(target, target + '-moved')
    mkdirSync(target)
    await expect(pending).rejects.toThrow()
    expect(describeDispatchWork(origin, args).identity).not.toBe(approved.identity)
    expect(db.db.select().from(assistantWorkTable).all()).toEqual([])
  })

  it('rechecks the selected driver and current file tools when claiming an attached delivery', async () => {
    const model = seedCoordinatorTargetModel(db.db)
    db.db.update(agentTable).set({ model }).where(eq(agentTable.id, 'worker-agent')).run()
    db.db.update(agentSessionTable).set({ model }).where(eq(agentSessionTable.id, targetId)).run()
    const origin = host.next('review')
    const file = await managed('quote', 'work-453')
    setSource(origin, [file], [readCherryMeta(file)!.fileEntryId!])
    const args = { target_session_id: targetId, message: 'Review', attachments: ['f1'] }
    const driver = new PiDurableRuntimeDriver()
    const unsupported = {
      type: driver.type,
      validateSession: async () => {},
      connect: async () => {
        throw new Error('unexpected connection')
      }
    }
    const unavailable = 'cannot read the selected attachments'
    runtimeDriverRegistry.register(unsupported)
    await expect(dispatchWork(origin, args)).rejects.toThrow(unavailable)
    expect(host.kick).not.toHaveBeenCalled()
    runtimeDriverRegistry.register(driver)
    const accepted = await dispatchWork(origin, args)
    expect(accepted.sessionId).toBe(targetId)
    const delivery = messages.getSessionMessage(targetId, accepted.deliveryId)
    const validated = await agentChatContextProvider.validateDispatch({
      trigger: 'submit-message',
      topicId: buildAgentSessionTopicId(targetId),
      userMessageParts: delivery.data.parts ?? [],
      headless: true,
      agentDeliveryMessage: delivery
    })
    const persist = () => db.db.transaction((tx) => agentChatContextProvider.persistDispatchTx(tx, validated))
    runtimeDriverRegistry.register(unsupported)
    expect(persist).toThrow(unavailable)
    runtimeDriverRegistry.register(driver)
    db.db
      .update(agentTable)
      .set({ disabledTools: ['mcp__files__*'] })
      .where(eq(agentTable.id, 'worker-agent'))
      .run()
    expect(persist).toThrow(unavailable)
    db.db
      .update(agentTable)
      .set({ disabledTools: ['mcp__files__to_markdown'] })
      .where(eq(agentTable.id, 'worker-agent'))
      .run()
    expect(persist().userMessage.id).toBe(accepted.deliveryId)
  })

  it('needs a mounted and enabled reader before accepting an attached file for a custom Pi agent', async () => {
    const turn = host.next('custom', 'Compare prices')
    const file = await managed('prices', 'current')
    setSource(turn, [{ type: 'text', text: 'Compare prices' }, file], [readCherryMeta(file)!.fileEntryId!])
    db.db
      .insert(agentTable)
      .values({
        id: 'pi-without-files',
        model: seedCoordinatorTargetModel(db.db),
        name: 'Text only',
        type: 'pi-durable',
        instructions: '',
        disabledTools: ['mcp__cherry_tools__to_markdown'],
        orderKey: 'a6'
      })
      .run()
    const args = {
      title: 'Prices',
      message: 'Compare prices',
      attachments: ['f1'],
      target_agent_id: 'pi-without-files'
    }
    await expect(dispatchWork(turn, args)).rejects.toThrow('cannot read the selected attachments')
    expect(host.kick).not.toHaveBeenCalled()
    expect(db.db.select().from(assistantWorkTable).all()).toHaveLength(0)
    db.db.update(agentTable).set({ disabledTools: [] }).where(eq(agentTable.id, 'pi-without-files')).run()
    const usable = await dispatchWork(turn, args)
    expect(host.kick.mock.calls).toEqual([[usable.sessionId]])
    expect(sessions.getById(usable.sessionId).agentId).toBe('pi-without-files')
  })

  it('reopens exact coordinator uploads on the current branch without granting save or dispatch', async () => {
    const { sessionId } = host
    const upload = async (name: string, value: string) => {
      const file = await managed('statement', value)
      const id = readCherryMeta(file)!.fileEntryId!
      const turn = host.next(name)
      setSource(turn, [file], [id])
      publications.recordInputTx(db.db, sessionId, turn.sourceRef)
      return { turn, id, file, handle: createAssistantFileAttachmentHandle(id) }
    }
    const north = await upload('north', 'north,4387')
    const south = await upload('south', 'south,8256')
    const query = host.next('query', 'Check the first statement.')
    publications.recordInputTx(db.db, sessionId, query.sourceRef)
    db.db
      .update(agentSessionTable)
      .set({ activeNodeId: query.turnRef })
      .where(eq(agentSessionTable.id, sessionId))
      .run()
    const context = { sessionId, coordinator: true, workspacePath: source, workspaceType: 'system' as const }
    const client = await connectMcpTestClient(() => {
      const server = createTestFileServer(context)
      registerDocumentTools(server, { ...context, agentDataPath: path.join(root, 'agent') })
      return server
    })
    const call = (name: string, args: Record<string, unknown>) =>
      runWithCoordinatorToolScope({ sessionId, inputRefs: [query.sourceRef], isCurrent: () => true }, () =>
        client.callTool({ name, arguments: args })
      )
    const read = (filename: string) => call('read_file', { filename })
    const convert = (path: string) => call('to_markdown', { path })
    try {
      const reopened = new Database(db.sqlite.name, { readonly: true })
      try {
        MockMainDbServiceUtils.setDb(drizzle({ client: reopened, casing: 'snake_case' }))
        BaseService.resetInstances()
        files = new FileManager()
        MockApplicationUtils.setService('FileManager', files)
        expect((await read(north.handle)).content).toEqual([{ type: 'text', text: 'north,4387' }])
        expect((await read(south.handle)).content).toEqual([{ type: 'text', text: 'south,8256' }])
      } finally {
        MockMainDbServiceUtils.setDb(db.db)
        reopened.close()
      }
      expect((await read('statement.csv')).isError).toBe(true)
      setSource(query, [north.file])
      expect((await read(north.handle)).isError).toBe(true)
      setSource(query, [{ type: 'text', text: 'Check the first statement.' }])
      expect((await read(north.handle)).content).toEqual([{ type: 'text', text: 'north,4387' }])
      expect((await convert(files.getPhysicalPath(north.id))).isError).toBe(true)
      expect((await client.callTool({ name: 'read_file', arguments: { filename: north.handle } })).isError).toBe(true)
      expect((await call('save_attachment', { filename: north.handle, output_path: 'copy.csv' })).isError).toBe(true)
      await expect(prepareMaterials(query, { message: 'Review.', attachments: [north.handle] })).rejects.toThrow()
      db.db
        .update(agentSessionMessageTable)
        .set({ parentId: north.turn.turnRef })
        .where(eq(agentSessionMessageTable.id, query.sourceRef))
        .run()
      expect((await read(south.handle)).isError).toBe(true)
      expect((await convert(south.handle)).isError).toBe(true)
      expect((await read(north.handle)).content).toEqual([{ type: 'text', text: 'north,4387' }])
      const getById = files.getById.bind(files)
      const revoke = vi.spyOn(files, 'getById').mockImplementationOnce(async (id) => {
        const entry = await getById(id)
        db.db
          .delete(agentSessionMessageFileRefTable)
          .where(eq(agentSessionMessageFileRefTable.fileEntryId, north.id))
          .run()
        return entry
      })
      try {
        expect((await read(north.handle)).isError).toBe(true)
      } finally {
        revoke.mockRestore()
      }
      expect((await read(north.handle)).isError).toBe(true)
      expect((await convert(north.handle)).isError).toBe(true)
    } finally {
      await client.close()
    }
  })

  it('reads and saves current coordinator uploads and rejects unadmitted or revoked references', async () => {
    const previous = await managed('quote', 'old data')
    const first = await managed('quote', 'first,10')
    const second = await managed('quote', 'second,20')
    const [previousId, firstId, secondId] = [previous, first, second].map((part) => readCherryMeta(part)!.fileEntryId!)
    setSource(host.next('earlier'), [previous], [previousId])
    const turn = host.next('current')
    publications.recordInputTx(db.db, turn.sessionId, turn.sourceRef)
    db.db
      .update(agentSessionTable)
      .set({ activeNodeId: turn.turnRef })
      .where(eq(agentSessionTable.id, turn.sessionId))
      .run()
    setSource(turn, [{ type: 'text', text: 'Read the second quote.' }, first, second], [firstId, secondId])
    const prompt = buildAgentUserContent(messages.getSessionMessage(turn.sessionId, turn.sourceRef), undefined, true)
    expect(prompt).not.toContain(files.getPhysicalPath(secondId))
    expect(prompt).toContain('read_file')
    expect(prompt.match(/file_[a-f0-9]{16}/g)).toEqual([firstId, secondId].map(createAssistantFileAttachmentHandle))
    const client = await connectMcpTestClient(() =>
      createTestFileServer({
        sessionId: turn.sessionId,
        workspacePath: source,
        workspaceType: 'system',
        coordinator: true
      })
    )
    const read = (filename: string) => client.callTool({ name: 'read_file', arguments: { filename } })
    const byHandle = (id: string) => read(createAssistantFileAttachmentHandle(id))
    const save = (id: string) =>
      client.callTool({
        name: 'save_attachment',
        arguments: { filename: createAssistantFileAttachmentHandle(id), output_path: 'quote.csv' }
      })
    const scoped = (id: string, call = byHandle) =>
      runWithCoordinatorToolScope(
        {
          sessionId: turn.sessionId,
          inputRefs: [turn.sourceRef],
          isCurrent: () => true
        },
        () => call(id)
      )
    try {
      expect((await save(previousId)).isError).toBe(true)
      expect((await scoped(previousId, save)).isError).toBe(true)
      expect((await byHandle(secondId)).isError).toBe(true)
      expect((await scoped(previousId)).isError).toBe(true)
      const ambiguous = await scoped('quote.csv', read)
      expect(ambiguous.isError).toBe(true)
      expect(JSON.stringify(ambiguous)).not.toMatch(/first,10|second,20|old data|file_[a-f0-9]{16}/)
      expect((await scoped(secondId)).content).toEqual([{ type: 'text', text: 'second,20' }])
      db.db
        .delete(agentSessionMessageFileRefTable)
        .where(eq(agentSessionMessageFileRefTable.fileEntryId, secondId))
        .run()
      expect((await scoped(secondId)).isError).toBe(true)
      expect((await scoped(secondId, save)).isError).toBe(true)
      const revoked = await scoped('quote.csv', read)
      expect(revoked.isError).toBe(true)
      expect(JSON.stringify(revoked)).not.toMatch(/file_[a-f0-9]{16}/)
      expect((await scoped(firstId, save)).isError).toBeFalsy()
      expect(await readFile(path.join(source, 'quote.csv'), 'utf8')).toBe('first,10')
      expect((await scoped(firstId)).content).toEqual([{ type: 'text', text: 'first,10' }])
      const physical = files.getPhysicalPath(firstId)
      await rm(physical)
      await symlink(files.getPhysicalPath(previousId), physical)
      expect((await scoped(firstId)).isError).toBe(true)
    } finally {
      await client.close()
    }
  })

  it.each(['first', 'last'])('keeps same-name inputs ambiguous when the revoked upload is %s', async (order) => {
    const a = await managed('quote', 'revoked quote')
    const b = await managed('quote', 'valid quote')
    const aId = readCherryMeta(a)!.fileEntryId!
    const bId = readCherryMeta(b)!.fileEntryId!
    const first = host.next('first')
    setSource(first, [a], [aId])
    const second = host.next('second')
    setSource(second, [b], [bId])
    messages.linkReply(host.sessionId, [first.sourceRef], second.turnRef)
    db.db.delete(agentSessionMessageFileRefTable).where(eq(agentSessionMessageFileRefTable.fileEntryId, aId)).run()
    const inputRefs = [first.sourceRef, second.sourceRef]
    if (order === 'last') inputRefs.reverse()
    const client = await connectMcpTestClient(() =>
      createTestFileServer({
        sessionId: host.sessionId,
        workspacePath: source,
        workspaceType: 'system',
        coordinator: true
      })
    )
    const read = (filename: string) =>
      runWithCoordinatorToolScope({ sessionId: host.sessionId, inputRefs, isCurrent: () => true }, () =>
        client.callTool({ name: 'read_file', arguments: { filename } })
      )
    try {
      const hint = await read('quote.csv')
      expect(JSON.stringify(hint)).not.toMatch(/file_[a-f0-9]{16}|valid quote|revoked quote/)
      expect(hint.isError).toBe(true)
      expect((await read(createAssistantFileAttachmentHandle(bId))).content).toEqual([
        { type: 'text', text: 'valid quote' }
      ])
    } finally {
      await client.close()
    }
  })

  it('retains only the selected managed upload and sends the worker instructions', async () => {
    const unrelated = await managed('quote', 'wrong bytes')
    const selected = await managed('quote', 'right bytes')
    const selectedId = readCherryMeta(selected)!.fileEntryId!
    const old = host.next('earlier')
    setSource(
      old,
      [{ type: 'text', text: 'historical private marker' }, unrelated],
      [readCherryMeta(unrelated)!.fileEntryId!]
    )
    const turn = host.next('current')
    setSource(turn, [{ type: 'text', text: 'Compare five units. Other-work private marker.' }, selected], [selectedId])

    const delivery = accept(
      turn,
      await prepareMaterials(turn, { attachments: ['f1'], message: 'Compare the five unit prices.' })
    )
    const targetText = buildAgentUserContent(delivery)
    const targetFile = delivery.data.parts!.find((part): part is FileUIPart => part.type === 'file')!
    expect(targetText).toContain('Compare the five unit prices.')
    expect(targetText).not.toContain('private marker')
    expect(readCherryMeta(targetFile)).toEqual({ fileEntryId: selectedId })
    expect(await readFile(fileURLToPath(targetFile.url))).toEqual(Buffer.from('right bytes'))
    expect(
      db.db
        .select({ id: agentSessionMessageFileRefTable.fileEntryId })
        .from(agentSessionMessageFileRefTable)
        .where(eq(agentSessionMessageFileRefTable.sourceId, delivery.id))
        .all()
    ).toEqual([{ id: selectedId }])
    await expect(
      prepareMaterials(turn, { message: 'Compare prices.', attachments: [readCherryMeta(unrelated)!.fileEntryId!] })
    ).rejects.toThrow()
  })

  it('snapshots direct workspace bytes as managed internal entries at handoff and leaves target retention after source removal', async () => {
    const original = path.join(source, 'quote.csv')
    await Promise.all([writeFile(original, 'before'), writeFile(path.join(target, 'quote.csv'), 'wrong workspace')])
    const turn = host.next('live-file')
    setSource(turn, [textWithFile('Read the quotation', 'quote'), direct(original, 'quote')])
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Review the file.', attachments: ['f1'] }))
    claim(delivery.id)
    const deliveredFile = delivery.data.parts!.find((part): part is FileUIPart => part.type === 'file')!
    const entryId = readCherryMeta(deliveredFile)!.fileEntryId!
    expect((await files.getById(entryId)).origin).toBe('internal')
    await writeFile(original, 'after')
    setSource(turn, [{ type: 'text', text: 'Attachment removed' }])
    expect(listAgentSessionAttachments(targetId).map((item) => item.fileEntryId)).toEqual([entryId])
    expect(await files.read(entryId, { encoding: 'text' })).toMatchObject({ content: 'before' })
    expect(
      db.db
        .select()
        .from(agentSessionMessageFileRefTable)
        .where(
          and(
            eq(agentSessionMessageFileRefTable.sourceId, delivery.id),
            eq(agentSessionMessageFileRefTable.fileEntryId, entryId)
          )
        )
        .get()
    ).toBeDefined()
  })

  it('stores prepared direct workspace attachments as immutable internal entries with no external path', async () => {
    const otherDir = path.join(source, 'other')
    await mkdir(otherDir)
    const selected = path.join(source, 'quote.csv')
    const omitted = path.join(otherDir, 'quote.csv')
    await Promise.all([writeFile(selected, 'selected bytes'), writeFile(omitted, 'omitted bytes')])
    const turn = host.next('direct-rebound')
    setSource(turn, [
      textWithFile('Compare the first quotation', 'selected'),
      textWithFile('Another quotation for a different work item', 'omitted'),
      direct(selected, 'selected'),
      direct(omitted, 'omitted')
    ])
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Review the file.', attachments: ['f1'] }))
    claim(delivery.id)
    const file = delivery.data.parts?.find((part): part is FileUIPart => part.type === 'file')
    const id = file && readCherryMeta(file)?.fileEntryId
    expect(id).toBeDefined()
    const entry = await files.getById(id!)
    expect(entry.origin).toBe('internal')
    expect(await files.read(id!, { encoding: 'text' })).toMatchObject({ content: 'selected bytes' })
    expect(listAgentSessionAttachments(targetId)).toMatchObject([{ fileEntryId: id, displayName: 'quote.csv' }])
  })

  it('rejects a symlink escaping the source workspace even with an active source part', async () => {
    const other = path.join(target, 'quote.csv')
    const alias = path.join(source, 'quote.csv')
    await writeFile(other, 'other workspace')
    await symlink(other, alias)
    const turn = host.next('escaped')
    setSource(turn, [textWithFile('Read this file', 'alias'), direct(alias, 'alias')])
    await expect(prepareMaterials(turn, { message: 'Review the file.', attachments: ['f1'] })).rejects.toThrow()
  })

  it('rolls back the delivery when a selected managed ref disappears after preparation', async () => {
    const selected = await managed('template', 'selected template')
    const selectedId = readCherryMeta(selected)!.fileEntryId!
    const turn = host.next('removed')
    setSource(turn, [{ type: 'text', text: 'Read this file' }, selected], [selectedId])
    const prepared = await prepareMaterials(turn, { message: 'Review the file.', attachments: ['f1'] })
    db.db
      .delete(agentSessionMessageFileRefTable)
      .where(eq(agentSessionMessageFileRefTable.sourceId, turn.sourceRef))
      .run()
    const deliveryCount = () =>
      db.db
        .select({ count: count() })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.sessionId, targetId))
        .get()!.count
    const before = deliveryCount()
    expect(() => accept(turn, prepared)).toThrow()
    expect(deliveryCount()).toBe(before)
  })
  function removeAttachmentRef(sourceId: string, fileEntryId: string) {
    const refs = agentSessionMessageFileRefTable
    const removed = db.db
      .delete(refs)
      .where(and(eq(refs.sourceId, sourceId), eq(refs.fileEntryId, fileEntryId)))
      .run()
    expect(removed.changes).toBe(1)
  }

  function claim(deliveryId: string, parts: CherryMessagePart[] = []) {
    const turnRef = randomUUID()
    insertAgentSessionMessages(db.db, {
      id: turnRef,
      sessionId: targetId,
      parentId: deliveryId,
      role: 'assistant',
      status: 'success',
      data: { parts }
    })
    messages.linkReply(targetId, [deliveryId], turnRef)
    expect(messages.claimSessionDeliveryTx(db.db, targetId, deliveryId, turnRef)).not.toBeNull()
    host.setWorkerTurn(turnRef)
    return turnRef
  }

  it('passes exact selected bytes through the production document tool and rejects them after a workspace change', async () => {
    const text = 'name,total\nselected quote,453\n'
    const selected = await managed('quote', text)
    const selectedId = readCherryMeta(selected)!.fileEntryId!
    const turn = host.next('document-tool')
    setSource(turn, [{ type: 'text', text: 'Convert quotation' }, selected], [selectedId])
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Review the file.', attachments: ['f1'] }))
    claim(delivery.id)
    const agentDataPath = path.join(root, 'agent')
    await mkdir(agentDataPath)
    const client = await connectMcpTestClient(() => {
      const server = new McpServer({ name: 'documents', version: '1.0.0' })
      registerDocumentTools(server, { sessionId: targetId, workspacePath: target, agentDataPath })
      return server
    })
    try {
      const physical = files.getPhysicalPath(selectedId)
      const handle = createAssistantFileAttachmentHandle(selectedId)
      const impostor = 'file_0000000000000000'
      await writeFile(path.join(target, impostor), 'A same-named workspace file is not an attachment handle')
      const call = (path: string) => client.callTool({ name: 'to_markdown', arguments: { path } })
      expect((await call(physical)).isError).toBeFalsy()
      expect((await call(impostor)).isError).toBe(true)
      removeAttachmentRef(turn.sourceRef, selectedId)
      const converted = await call(handle)
      expect(converted.isError).toBeFalsy()
      const content = converted.content
      if (!Array.isArray(content) || content[0]?.type !== 'text') throw Error('Missing converted Markdown path')
      const output = JSON.parse(content[0].text)
      expect(await readFile(output.path, 'utf-8')).toContain('selected quote')
      expect(await readFile(output.path, 'utf-8')).toContain('453')
    } finally {
      await client.close()
    }
  })

  it.each(['managed', 'workspace'] as const)(
    'applies the %s handoff rules through the project and returns only the child result',
    async (kind) => {
      pa.enableProject({ workspaceId: 'target' })
      const wording = 'Check the figures.'
      const global = host.next('project-files', wording)
      const sourcePath = path.join(source, 'figures.csv')
      const resultPath = path.join(target, 'verified.csv')
      await writeFile(sourcePath, 'current numbers')
      const selected = kind === 'managed' ? await managed('figures', 'uploaded numbers') : direct(sourcePath, 'numbers')
      const second = await managed('figures', 'wrong input')
      const originalId = readCherryMeta(selected)?.fileEntryId
      setSource(
        global,
        [textWithFile(wording, 'numbers'), second, selected],
        [readCherryMeta(second)!.fileEntryId!, ...(originalId ? [originalId] : [])]
      )
      publications.recordInputTx(db.db, global.sessionId, global.sourceRef)
      const request = { project: 'target', message: wording, acceptance: wording }
      const ref = originalId ? createAssistantFileAttachmentHandle(originalId) : 'f2'
      const prompt = buildAgentUserContent(
        messages.getSessionMessage(global.sessionId, global.sourceRef),
        undefined,
        true
      )
      expect(prompt).toContain(`${ref} "figures.csv"`)
      expect(prompt).not.toContain(sourcePath)
      const tool = createCoordinatorTools().find(({ name }) => name === 'coordinate_project')!
      const projectItem = {
        workspace_id: request.project,
        message: wording,
        title: wording,
        acceptance: wording,
        attachments: [ref]
      }
      const signal = new AbortController().signal
      const accepted = await tool.execute(global, projectItem, signal)
      expect(accepted.isError).toBeFalsy()
      const batch = await tool.execute(global, { items: [projectItem] }, signal)
      expect(JSON.parse(batch.output).items).toEqual([JSON.parse(accepted.output)])
      const assignment = await coordinateProject(global, { ...request, attachments: ['f2'] })
      expect(assignment.deliveryId).toBe(JSON.parse(accepted.output).delivery_id)
      const owner = seedCoordinatorTurn(db.db, 'target')
      const start = owner.receive(assignment.deliveryId)
      const forwarded = messages.getSessionMessage(start.sessionId, assignment.deliveryId)
      const forwardedPart = forwarded.data.parts!.find((part) => part.type === 'file')!
      const handle = createAssistantFileAttachmentHandle(readCherryMeta(forwardedPart)!.fileEntryId!)
      if (originalId) expect(handle).toBe(ref)
      expect(listWorkTargets(start).visible.materials).toEqual([`${handle} "figures.csv"`])
      expect(buildAgentUserContent(forwarded, undefined, true)).toContain(`${handle} "figures.csv"`)
      const omitted = createAssistantFileAttachmentHandle(readCherryMeta(second)!.fileEntryId!)
      for (const invalid of ['f2', omitted]) {
        await expect(dispatchWork(start, { message: wording, attachments: [invalid] })).rejects.toThrow()
      }
      if (originalId) removeAttachmentRef(global.sourceRef, originalId)
      const child = await dispatchWork(start, { message: wording, attachments: [handle] })
      expect(await dispatchWork(start, { message: wording, attachments: ['f1'] })).toEqual(child)
      targetId = child.sessionId
      const turnRef = claim(child.deliveryId, [{ type: 'text', text: 'Verified.' }])
      owner.setWorkerTurn(turnRef)
      const { id } = messages.getSessionMessage(targetId, child.deliveryId)
      const scope = { sessionId: targetId, deliveryId: id, isCurrent: () => true }
      const workerClient = await connectMcpTestClient(() =>
        createTestFileServer({ sessionId: targetId, workspacePath: target, workspaceType: 'user' })
      )
      try {
        await writeFile(sourcePath, 'changed numbers')
        expect((await workerClient.callTool({ name: 'read_file', arguments: { filename: handle } })).content).toEqual([
          { type: 'text', text: originalId ? 'uploaded numbers' : 'current numbers' }
        ])
        if (originalId) {
          removeAttachmentRef(assignment.deliveryId, originalId)
          expect((await workerClient.callTool({ name: 'read_file', arguments: { filename: handle } })).content).toEqual(
            [{ type: 'text', text: 'uploaded numbers' }]
          )
        } else {
          setSource(global, [{ type: 'text', text: 'Attachment removed' }])
          expect((await workerClient.callTool({ name: 'read_file', arguments: { filename: handle } })).content).toEqual(
            [{ type: 'text', text: 'current numbers' }]
          )
        }
      } finally {
        await workerClient.close()
      }
      await writeFile(resultPath, 'only the verified bytes')
      const artifacts = await registerCoordinatorArtifacts(
        { sessionId: targetId, agentId: 'worker-agent' },
        { artifacts: [{ path: resultPath }] },
        new AbortController().signal,
        scope
      )
      const childReceipt = messages.finalizeSessionDelivery({
        requestSessionId: targetId,
        requestMessageId: id,
        assistantMessageId: turnRef,
        outcome: 'success'
      })!
      db.db
        .update(agentSessionMessageTable)
        .set({ status: 'success' })
        .where(eq(agentSessionMessageTable.id, start.turnRef))
        .run()
      messages.finalizeSessionDelivery({
        requestSessionId: start.sessionId,
        requestMessageId: assignment.deliveryId,
        assistantMessageId: start.turnRef,
        outcome: 'success'
      })
      const resumed = owner.receive(childReceipt.id)
      const [file] = listWorkTargets(resumed).visible.work[0].results!
      const result = { message: 'Verified.', final: true, outcome: 'success' as const }
      await expect(
        replyToParent(resumed, {
          ...result,
          attachments: [{ delivery_id: assignment.deliveryId, file_entry_id: file.file_entry_id }]
        })
      ).rejects.toThrow()
      const final = await replyToParent(resumed, { ...result, attachments: [file] })
      const upper = host.receive(final.deliveryId)
      const [item] = listWorkTargets(upper).visible.work
      expect(item.results).toMatchObject([{ name: 'verified.csv' }])
      await publishToUser(upper, {
        message: 'Here are the figures.',
        work_id: item.work_id,
        expected_revision: item.revision,
        attachments: [item.results![0]]
      })
      const last = publications.conversation().entries.at(-1)!
      expect(last.attachments.map((item) => item.fileEntryId)).toEqual(artifacts)
      await writeFile(resultPath, 'a later version')
      expect(await readFile(files.getPhysicalPath(last.attachments[0].fileEntryId), 'utf8')).toBe(
        'only the verified bytes'
      )
    }
  )

  it('reuses a forwarded upload when a project revises an unfinished assignment through the same worker', async () => {
    pa.enableProject({ workspaceId: 'target' })
    const wording = 'Check the figures. Recheck the totals.'
    const contents = 'name,total\nselected figures,453\n'
    const selected = await managed('figures', contents)
    const fileId = readCherryMeta(selected)!.fileEntryId!
    const global = host.next('project-revise-upload', wording)
    setSource(global, [{ type: 'text', text: wording }, selected], [fileId])
    const assignment = await coordinateProject(global, {
      project: 'target',
      message: wording,
      acceptance: wording,
      attachments: ['f1']
    })
    const owner = seedCoordinatorTurn(db.db, 'target')
    const start = owner.receive(assignment.deliveryId)
    const original = await dispatchWork(start, { message: 'Check the figures.', attachments: ['f1'] })
    targetId = original.sessionId
    expect(pa.getPurpose(targetId)).toBe('worker')
    db.db
      .update(agentSessionMessageTable)
      .set({ status: 'success' })
      .where(eq(agentSessionMessageTable.id, start.turnRef))
      .run()
    messages.finalizeSessionDelivery({
      requestSessionId: start.sessionId,
      requestMessageId: assignment.deliveryId,
      assistantMessageId: start.turnRef,
      outcome: 'success'
    })
    expect(messages.getSessionMessage(start.sessionId, assignment.deliveryId).delivery?.status).toBe('consumed')

    const originalTurn = claim(original.deliveryId, [{ type: 'text', text: 'Checked the figures.' }])
    owner.setWorkerTurn(originalTurn)
    const client = await connectMcpTestClient(() =>
      createTestFileServer({ sessionId: targetId, workspacePath: target, workspaceType: 'user' })
    )
    const handle = createAssistantFileAttachmentHandle(fileId)
    const copy = (deliveryId: string, output_path: string) =>
      runWithCoordinatorToolScope({ sessionId: targetId, deliveryId, isCurrent: () => true }, () =>
        client.callTool({ name: 'save_attachment', arguments: { filename: handle, output_path } })
      )
    try {
      expect((await copy(original.deliveryId, 'project-first.csv')).isError).toBeFalsy()
      expect(await readFile(path.join(target, 'project-first.csv'), 'utf8')).toBe(contents)
      const result = messages.finalizeSessionDelivery({
        requestSessionId: targetId,
        requestMessageId: original.deliveryId,
        assistantMessageId: originalTurn,
        outcome: 'success'
      })!
      expect(result.delivery?.outcome).toBe('success')
      const feedback = owner.receive(result.id)
      const revision = await dispatchWork(feedback, {
        message: 'Recheck the totals.',
        workRef: original.workRef,
        expectedRevision: original.revision
      })
      expect(revision).toMatchObject({ workRef: original.workRef, sessionId: targetId, revision: 2 })
      const revisedTurn = claim(revision.deliveryId)
      owner.setWorkerTurn(revisedTurn)
      expect((await copy(revision.deliveryId, 'project-revised.csv')).isError).toBeFalsy()
      expect(await readFile(path.join(target, 'project-revised.csv'), 'utf8')).toBe(contents)

      setSource(global, [{ type: 'text', text: 'Attachment removed' }])
      expect(await readFile(files.getPhysicalPath(fileId), 'utf8')).toBe(contents)
      removeAttachmentRef(assignment.deliveryId, fileId)
      const read = await client.callTool({ name: 'read_file', arguments: { filename: handle } })
      expect(read.content).toEqual([{ type: 'text', text: contents }])
      expect((await copy(revision.deliveryId, 'project-still-available.csv')).isError).toBeFalsy()
      expect(await readFile(path.join(target, 'project-still-available.csv'), 'utf8')).toBe(contents)
    } finally {
      await client.close()
    }
  })

  async function completeWithFile(origin: TrustedTurn, name: string) {
    const receipt = await dispatchWork(origin, {
      message: 'Combine these reports.',
      workspace_id: 'target',
      title: name
    })
    targetId = receipt.sessionId
    const turnRef = claim(receipt.deliveryId, [{ type: 'text', text: 'Report ready.' }])
    const file = path.join(target, name)
    await writeFile(file, name)
    const registered = await registerCoordinatorArtifacts(
      { sessionId: targetId, agentId: 'worker-agent' },
      { artifacts: [{ path: file }] },
      new AbortController().signal,
      { deliveryId: receipt.deliveryId, isCurrent: () => true }
    )
    const result = messages.finalizeSessionDelivery({
      requestSessionId: targetId,
      requestMessageId: receipt.deliveryId,
      assistantMessageId: turnRef,
      outcome: 'success'
    })!
    return { receipt, id: registered![0], result }
  }

  it('keeps a coordinator file linked to the work separate from the worker result', async () => {
    const origin = host.next('original', 'Prepare the report.')
    publications.recordInputTx(db.db, origin.sessionId, origin.sourceRef)
    const { receipt: work, result } = await completeWithFile(origin, 'report.csv')
    await writeFile(path.join(source, 'notes.txt'), 'Introductory notes')
    const input = { work_id: work.workRef, expected_revision: work.revision, artifacts: [{ path: 'notes.txt' }] }
    const output = await declareCoordinatorArtifacts(origin, input, new AbortController().signal)
    replaceAgentSessionMessagePartsTx(db.db, {
      sessionId: origin.sessionId,
      messageId: origin.turnRef,
      timestampMs: Date.now(),
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'mcp__files__report_artifacts',
          toolCallId: 'own',
          state: 'output-available',
          input,
          output
        }
      ]
    })
    expect(publications.conversation().entries.at(-1)?.attachments).toMatchObject([{ name: 'notes.txt' }])
    const delivered = () => readWorkProcess(work.workRef, { expectedRevision: work.revision }).delivered
    expect.soft(delivered()).toBe(false)
    await publishToUser(host.receive(result.id), { message: 'Report ready.' })
    expect(delivered()).toBe(true)
  })

  it('counts only the registered result sent on a later user input', async () => {
    const origin = host.next('original', 'Prepare the report.')
    publications.recordInputTx(db.db, origin.sessionId, origin.sourceRef)
    const { receipt: work, id, result } = await completeWithFile(origin, 'report.csv')
    const sibling = await completeWithFile(origin, 'translation.csv')
    const turn = host.receive(result.id)
    const followUp = host.next('follow-up', 'Send me the report.')
    messages.finalizeSessionDelivery({
      requestSessionId: turn.sessionId,
      requestMessageId: result.id,
      assistantMessageId: turn.turnRef,
      outcome: 'success'
    })
    publications.recordInputTx(db.db, followUp.sessionId, followUp.sourceRef)
    const delivered = () => readWorkProcess(work.workRef, { expectedRevision: work.revision }).delivered
    expect(delivered()).toBe(false)
    expect(publications.work(work.workRef).blocker).toBe('needs_review')
    await expect(
      publishToUser(followUp, {
        message: 'Other files',
        work_id: work.workRef,
        expected_revision: work.revision,
        attachments: [
          { delivery_id: work.deliveryId, file_entry_id: id },
          { delivery_id: sibling.receipt.deliveryId, file_entry_id: sibling.id }
        ]
      })
    ).rejects.toThrow()
    await publishToUser(followUp, {
      message: 'Report attached.',
      work_id: work.workRef,
      expected_revision: work.revision,
      attachments: [{ delivery_id: work.deliveryId, file_entry_id: id }]
    })
    expect(publications.conversation().entries.at(-1)?.attachments).toMatchObject([{ fileEntryId: id }])
    expect(delivered()).toBe(true)
    expect(publications.work(work.workRef).blocker).toBeUndefined()
    expect(readWorkProcess(sibling.receipt.workRef, { expectedRevision: sibling.receipt.revision }).delivered).toBe(
      false
    )
  })

  it('keeps an earlier single file out of a later summary and still allows the new result', async () => {
    const origin = host.next('reports', 'Report and translation')
    publications.recordInputTx(db.db, origin.sessionId, origin.sourceRef)
    const a = await completeWithFile(origin, 'report.csv')
    const b = await completeWithFile(origin, 'translation.csv')
    const report = { delivery_id: a.receipt.deliveryId, file_entry_id: a.id }
    const translation = { delivery_id: b.receipt.deliveryId, file_entry_id: b.id }
    const first = host.receive(a.result.id)
    await publishToUser(first, { message: 'Report', attachments: [report] })
    const second = host.receive(b.result.id)
    await expect(publishToUser(second, { message: 'Both', attachments: [translation, report] })).rejects.toThrow()
    await publishToUser(second, { message: 'Translation', attachments: [translation] })
    expect(
      publications.conversation().entries.flatMap((entry) => entry.attachments.map((file) => file.fileEntryId))
    ).toEqual([a.id, b.id])
  })

  it('publishes only selected files from the same request while another item is pending', async () => {
    const other = host.next('different', 'Combine these reports.')
    await completeWithFile(other, 'private.csv')
    const origin = host.next('joint-files', 'Combine these reports.')
    publications.recordInputTx(db.db, origin.sessionId, origin.sourceRef)
    const a = await completeWithFile(origin, 'alpha.csv')
    const b = await completeWithFile(origin, 'beta.csv')
    const pending = await dispatchWork(origin, { message: 'Postscript', title: 'Postscript' })
    const event = host.receive(b.result.id)
    const listed = listWorkTargets(event).visible.work
    const find = (name: string) => listed.find((row) => row.results?.some((result) => result.name === name))!
    const artifact = (name: string) => find(name).results![0]
    const message = {
      work_id: find('beta.csv').work_id,
      expected_revision: find('beta.csv').revision,
      message: 'Both reports',
      attachments: [artifact('alpha.csv'), artifact('beta.csv')]
    }
    await expect(
      publishToUser(event, { ...message, attachments: [...message.attachments, artifact('private.csv')] })
    ).rejects.toThrow()
    await expect(
      publishToUser(event, { ...message, attachments: [{ delivery_id: b.receipt.deliveryId, file_entry_id: a.id }] })
    ).rejects.toThrow()
    await expect(
      publishToUser(event, { message: 'Missing current result', attachments: [artifact('alpha.csv')] })
    ).rejects.toThrow()
    await publishToUser(event, { message: 'Reports are ready.' })
    const sent = await publishToUser(event, message)
    expect(readWorkProcess(a.receipt.workRef, { expectedRevision: a.receipt.revision }).delivered).toBe(true)
    expect(readWorkProcess(b.receipt.workRef, { expectedRevision: b.receipt.revision }).delivered).toBe(true)
    expect(readWorkProcess(pending.workRef, { expectedRevision: pending.revision }).delivered).toBe(false)
    expect(await publishToUser(event, message)).toEqual(sent)
    await expect(
      publishToUser(event, { ...message, attachments: [...message.attachments].reverse() })
    ).rejects.toThrow()
    const visible = () =>
      publications
        .conversation()
        .entries.find((row) => row.id === sent.messageId)!
        .attachments.map((file) => file.fileEntryId)
    expect(visible()).toEqual([a.id, b.id])
    const later = host.receive(a.result.id)
    await expect(publishToUser(later, { kind: 'notice', message: 'Another announcement' })).rejects.toThrow()
    const update = host.next('edit-one', 'Revise the first report.')
    await dispatchWork(update, { message: 'Revise the first report.', workRef: a.receipt.workRef, expectedRevision: 1 })
    expect(visible()).toEqual([b.id])
  })

  it('revokes project files while a cancelled child cannot be interrupted', async () => {
    pa.enableProject({ workspaceId: 'target' })
    const wording = 'Check the figures.'
    const global = host.next('project-cancelled', wording)
    const selected = await managed('figures', 'uploaded numbers')
    const id = readCherryMeta(selected)!.fileEntryId!
    setSource(global, [{ type: 'text', text: wording }, selected], [id])
    const a = await coordinateProject(global, {
      project: 'target',
      message: wording,
      acceptance: wording,
      attachments: ['f1']
    })
    const owner = seedCoordinatorTurn(db.db, 'target')
    const start = owner.receive(a.deliveryId)
    const child = await dispatchWork(start, { message: wording, attachments: ['f1'] })
    targetId = child.sessionId
    const turnRef = claim(child.deliveryId)
    owner.setWorkerTurn(turnRef)
    const scope = { sessionId: targetId, deliveryId: child.deliveryId, isCurrent: () => true }
    const read = () =>
      runWithCoordinatorToolScope(scope, () => readLiveCoordinatorMaterial(targetId, files.getPhysicalPath(id)))
    expect(await read()).toBeDefined()
    vi.spyOn(application.get('AgentSessionRuntimeService'), 'interruptDelivery').mockResolvedValue(false)
    await cancelWork(global, a.deliveryId)
    expect(await read()).toBeUndefined()
  })

  it('keeps a work acknowledgement and progress separate from the final response', async () => {
    const turn = host.next('acknowledged', 'Produce a summary')
    publications.recordInputTx(db.db, turn.sessionId, turn.sourceRef)
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Produce a summary' }))
    const [card] = listWorkTargets(turn).visible.work
    await publishToUser(turn, {
      message: 'I have started the summary.',
      work_id: card.work_id,
      expected_revision: card.revision
    })
    const turnRef = claim(delivery.id, [{ type: 'text', text: 'Total is 453.' }])
    const receipt = messages.finalizeSessionDelivery({
      requestSessionId: targetId,
      requestMessageId: delivery.id,
      assistantMessageId: turnRef,
      outcome: 'success'
    })!
    await publishToUser(turn, {
      message: 'Checking the result.',
      kind: 'progress',
      work_id: card.work_id,
      expected_revision: card.revision
    })
    const completion = host.receive(receipt.id)
    expect(claimMissingResponses([completion])).toEqual([])
    const result = await publishToUser(completion, { message: 'Total is 453.' })
    expect(publications.conversation().entries.at(-1)).toMatchObject({ id: result.messageId, text: 'Total is 453.' })
  })

  it('publishes a registered result once across the request and receipt and reopens the fixed bytes', async () => {
    const unrelated = await managed('forged', 'private outside source')
    const turn = host.next('artifact-output', 'Produce a summary')
    publications.recordInputTx(db.db, turn.sessionId, turn.sourceRef)
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Produce a summary' }))
    const turnRef = claim(delivery.id, [
      { type: 'text', text: 'Private worker history' },
      { type: 'step-start' },
      { type: 'text', text: 'Total is 453.' },
      unrelated
    ])
    const outfile = path.join(target, 'summary.csv')
    const escaped = path.join(target, 'elsewhere.csv')
    await Promise.all([
      writeFile(outfile, 'published version'),
      symlink(files.getPhysicalPath(readCherryMeta(unrelated)!.fileEntryId!), escaped)
    ])

    const context = { sessionId: targetId, agentId: 'worker-agent' }
    const signal = new AbortController().signal
    const scope = { deliveryId: delivery.id, isCurrent: () => true }
    await expect(registerCoordinatorArtifacts(context, { artifacts: [{ path: outfile }] }, signal)).rejects.toThrow()
    await expect(
      registerCoordinatorArtifacts(context, { artifacts: [{ path: escaped }] }, signal, scope)
    ).rejects.toThrow()
    const registered = await registerCoordinatorArtifacts(
      context,
      {
        artifacts: [{ path: outfile, description: 'Untrusted model description' }]
      },
      signal,
      scope
    )
    expect(messages.getSessionMessage(targetId, delivery.id).data).not.toHaveProperty('coordinatorArtifacts')
    const receipt = messages.finalizeSessionDelivery({
      requestSessionId: targetId,
      requestMessageId: delivery.id,
      assistantMessageId: turnRef,
      outcome: 'success'
    })!
    const receiptParts = receipt.data.parts!.filter((part): part is FileUIPart => part.type === 'file')
    if (!registered?.length) throw new Error('No retained output')
    expect(receiptParts.map((part) => readCherryMeta(part)?.fileEntryId)).toEqual(registered)
    expect(receipt.data.parts).toContainEqual({ type: 'text', text: 'Total is 453.' })
    expect(JSON.stringify(receipt.data.parts)).not.toContain('Private worker history')
    expect(JSON.stringify(receipt.data.parts)).not.toContain('Untrusted model description')
    const retained = messages.getSessionMessage(targetId, delivery.id)
    const forged = { ...retained.data, coordinatorArtifacts: [{ fileEntryId: readCherryMeta(unrelated)!.fileEntryId }] }
    messages.updateSessionMessage(targetId, delivery.id, { data: forged })
    expect(messages.getSessionMessage(targetId, delivery.id).data).not.toHaveProperty('coordinatorArtifacts')
    const [original] = listWorkTargets(turn).visible.work
    const first = await publishToUser(turn, {
      message: 'Total is 453.',
      work_id: original.work_id,
      expected_revision: original.revision,
      attachments: [original.results![0]]
    })
    expect(publications.conversation().entries.at(-1)).toMatchObject({
      id: first.messageId,
      attachments: [{ fileEntryId: registered[0] }]
    })
    const receiptTurn = host.receive(receipt.id)
    host.setWorkerTurn(receiptTurn.turnRef)
    const [card] = listWorkTargets(receiptTurn).visible.work
    expect(card.results).toMatchObject([{ name: 'summary.csv' }])
    const [result] = card.results!
    expect(result).toMatchObject({ delivery_id: delivery.id, file_entry_id: registered[0] })
    const response = {
      message: 'Total is 453.',
      work_id: card.work_id,
      expected_revision: card.revision,
      attachments: [result]
    }
    await expect(
      publishToUser(receiptTurn, {
        ...response,
        attachments: [{ delivery_id: delivery.id, file_entry_id: readCherryMeta(unrelated)!.fileEntryId! }]
      })
    ).rejects.toThrow()
    expect(claimMissingResponses([receiptTurn])).toEqual([])
    expect(await publishToUser(receiptTurn, response)).toEqual(first)
    await expect(publishToUser(receiptTurn, { ...response, message: 'Changed result' })).rejects.toThrow()
    await expect(publishToUser(receiptTurn, { message: 'Duplicate result' })).rejects.toThrow()
    const readReceipt = () =>
      runWithCoordinatorToolScope(
        {
          sessionId: turn.sessionId,
          deliveryId: receipt.id,
          isCurrent: () => true
        },
        () => readLiveCoordinatorMaterial(turn.sessionId, fileURLToPath(receiptParts[0].url))
      )
    expect((await readReceipt())?.data).toBe(Buffer.from('published version').toString('base64'))
    await rm(outfile)

    const reopened = new Database(db.sqlite.name, { readonly: true })
    try {
      const restored = drizzle({ client: reopened, casing: 'snake_case' })
      MockMainDbServiceUtils.setDb(restored)
      BaseService.resetInstances()
      files = new FileManager()
      MockApplicationUtils.setService('FileManager', files)
      const entries = publications.conversation().entries
      expect(entries).toHaveLength(2)
      expect(entries[1]).toMatchObject({
        id: first.messageId,
        text: response.message,
        attachments: [{ name: 'summary.csv', fileEntryId: registered[0] }]
      })
      const parts = coordinatorResultFilePartsTx(restored, delivery.id)
      expect(parts.map((part) => readCherryMeta(part)?.fileEntryId)).toEqual(registered)
      expect(await readFile(fileURLToPath(parts[0].url))).toEqual(Buffer.from('published version'))
    } finally {
      MockMainDbServiceUtils.setDb(db.db)
      reopened.close()
    }
    const resend = host.next('resend-output', 'Send that file again.')
    messages.finalizeSessionDelivery({
      requestSessionId: turn.sessionId,
      requestMessageId: receipt.id,
      assistantMessageId: receiptTurn.turnRef,
      outcome: 'success'
    })
    expect(messages.getSessionMessage(turn.sessionId, receipt.id).delivery?.status).toBe('consumed')
    expect(publications.work(delivery.id)).not.toHaveProperty('blocker')
    publications.recordInputTx(db.db, resend.sessionId, resend.sourceRef)
    const [latest] = listWorkTargets(resend).visible.work
    const copy = await publishToUser(resend, {
      message: response.message,
      work_id: latest.work_id,
      expected_revision: latest.revision,
      attachments: [latest.results![0]]
    })
    expect(copy.messageId).not.toBe(first.messageId)
    expect(publications.conversation().entries.at(-1)?.attachments).toMatchObject([{ fileEntryId: registered[0] }])
    reassignTargetWorkspace()
    expect(publications.conversation().entries[1].attachments).toEqual([])
    await expect(readReceipt()).resolves.toBeUndefined()
  })
  it('keeps failed worker provider messages and partial text out of the coordinator receipt', async () => {
    const turn = host.next('failed-worker', 'Collect sales totals')
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Collect sales totals' }))
    const turnRef = claim(delivery.id, [
      { type: 'text', text: 'This incomplete analysis contains private data' },
      { type: 'data-error', data: { message: 'provider failed with private path', stack: 'private stack' } }
    ])
    const result = messages.finalizeSessionDelivery({
      requestSessionId: targetId,
      requestMessageId: delivery.id,
      assistantMessageId: turnRef,
      outcome: 'failed'
    })
    expect(result?.delivery).toMatchObject({
      outcome: 'failed',
      error: { code: 'TARGET_EXECUTION_FAILED', message: 'Coordinated work could not be completed.' }
    })
    expect(JSON.stringify(result)).not.toContain('private')
  })

  it('reuses only previously selected attachments for revisions in the same PA worker', async () => {
    const contents = 'name,total\nselected quote,453\n'
    const omitted = await managed('quote', 'private other quote')
    const selected = await managed('quote', contents)
    const omittedId = readCherryMeta(omitted)!.fileEntryId!
    const selectedId = readCherryMeta(selected)!.fileEntryId!
    const first = host.next('worker-first', 'Use the selected quote.')
    setSource(first, [{ type: 'text', text: 'Use the selected quote.' }, omitted, selected], [omittedId, selectedId])

    const original = await dispatchWork(first, {
      message: 'Use the selected quote.',
      workspace_id: 'target',
      attachments: ['f2']
    })
    targetId = original.sessionId
    expect(pa.getPurpose(targetId)).toBe('worker')
    const originalTurnRef = claim(original.deliveryId, [{ type: 'text', text: 'Checked the quotation.' }])
    const agentDataPath = path.join(root, 'agent')
    await mkdir(agentDataPath)
    const client = await connectMcpTestClient(() => {
      const server = createTestFileServer({
        sessionId: targetId,
        workspacePath: target,
        workspaceType: 'user'
      })
      registerDocumentTools(server, { sessionId: targetId, workspacePath: target, agentDataPath })
      return server
    })
    const scoped = (deliveryId: string, name: string, args: Record<string, unknown>) =>
      runWithCoordinatorToolScope({ sessionId: targetId, deliveryId, isCurrent: () => true }, () =>
        client.callTool({ name, arguments: args })
      )
    const selectedHandle = createAssistantFileAttachmentHandle(selectedId)
    const omittedHandle = createAssistantFileAttachmentHandle(omittedId)
    const read = (deliveryId: string, filename: string) => scoped(deliveryId, 'read_file', { filename })
    const copy = (deliveryId: string, filename: string, output_path: string) =>
      scoped(deliveryId, 'save_attachment', { filename, output_path })
    const markdown = async (deliveryId: string, path: string) => {
      const converted = await scoped(deliveryId, 'to_markdown', { path })
      expect(converted.isError).toBeFalsy()
      const content = converted.content
      if (!Array.isArray(content) || content[0]?.type !== 'text') throw Error('Missing converted Markdown path')
      return readFile(JSON.parse(content[0].text).path, 'utf-8')
    }
    try {
      const hint = await read(original.deliveryId, 'quote.csv')
      const feedback = JSON.stringify(hint.content)
      expect(feedback.match(/file_[a-f0-9]{16}/g)).toEqual([selectedHandle])
      for (const secret of [selectedId, omittedId, root, 'selected quote', 'private other quote']) {
        expect(feedback).not.toContain(secret)
      }
      expect((await read(original.deliveryId, selectedHandle)).content).toEqual([{ type: 'text', text: contents }])
      const omittedRead = JSON.stringify((await read(original.deliveryId, omittedHandle)).content)
      expect(omittedRead).toContain('No attached file named')
      expect(omittedRead).not.toContain('private other quote')
      expect((await copy(original.deliveryId, selectedHandle, 'first.csv')).isError).toBeFalsy()
      expect(await readFile(path.join(target, 'first.csv'), 'utf8')).toBe(contents)
      expect(
        messages.finalizeSessionDelivery({
          requestSessionId: targetId,
          requestMessageId: original.deliveryId,
          assistantMessageId: originalTurnRef,
          outcome: 'success'
        })
      ).toMatchObject({ delivery: { outcome: 'success' } })

      const second = host.next('worker-revise', 'Check the same quotation again.')
      const revision = await dispatchWork(second, {
        message: 'Check the same quotation again.',
        workRef: original.workRef,
        expectedRevision: original.revision
      })
      expect(revision).toMatchObject({ workRef: original.workRef, sessionId: targetId, revision: 2 })
      claim(revision.deliveryId)
      expect(JSON.stringify(await read(revision.deliveryId, 'quote.csv'))).toContain(selectedHandle)
      expect((await read(revision.deliveryId, selectedHandle)).content).toEqual([{ type: 'text', text: contents }])
      expect((await copy(revision.deliveryId, selectedHandle, 'revised.csv')).isError).toBeFalsy()
      expect(await readFile(path.join(target, 'revised.csv'), 'utf8')).toBe(contents)
      expect(await markdown(revision.deliveryId, selectedHandle)).toContain('selected quote')
      expect(await markdown(revision.deliveryId, files.getPhysicalPath(selectedId))).toContain('453')
      expect(await markdown(revision.deliveryId, 'first.csv')).toContain('selected quote')
      await writeFile(path.join(target, 'quote.csv'), 'existing workspace file')
      expect((await copy(revision.deliveryId, selectedHandle, 'quote.csv')).isError).toBe(true)
      expect(await readFile(path.join(target, 'quote.csv'), 'utf8')).toBe('existing workspace file')

      expect((await copy(revision.deliveryId, omittedHandle, 'wrong.csv')).isError).toBe(true)
      await expect(readFile(path.join(target, 'wrong.csv'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await scoped(revision.deliveryId, 'to_markdown', { path: omittedHandle })).isError).toBe(true)

      removeAttachmentRef(first.sourceRef, selectedId)
      expect((await read(revision.deliveryId, selectedHandle)).content).toEqual([{ type: 'text', text: contents }])
      expect(await markdown(revision.deliveryId, selectedHandle)).toContain('selected quote')
      expect((await copy(revision.deliveryId, selectedHandle, 'after-upstream-rm.csv')).isError).toBeFalsy()
      expect(await readFile(path.join(target, 'after-upstream-rm.csv'), 'utf8')).toBe(contents)
    } finally {
      await client.close()
    }
  })

  it('treats handed-off attachments on an ordinary session as native branch attachments across revisions', async () => {
    const model = seedCoordinatorTargetModel(db.db)
    db.db.update(agentTable).set({ model }).where(eq(agentTable.id, 'worker-agent')).run()
    const privateFile = await managed('quote', 'ordinary')
    const selected = await managed('quote', 'name,total\nfirst,453\n')
    const newer = await managed('quote', 'revised,675')
    const selectedId = readCherryMeta(selected)!.fileEntryId!
    const handle = createAssistantFileAttachmentHandle(selectedId)
    const newerId = readCherryMeta(newer)!.fileEntryId!
    const privateId = readCherryMeta(privateFile)!.fileEntryId!
    messages.saveMessage({
      sessionId: targetId,
      message: { role: 'user', status: 'success', data: { parts: [privateFile] } }
    })
    const first = host.next('ordinary-first')
    setSource(first, [selected], [selectedId])
    const original = await dispatchWork(first, {
      target_session_id: targetId,
      message: 'Check totals',
      attachments: ['f1']
    })
    const turn = claim(original.deliveryId, [{ type: 'text', text: 'Checked.' }])
    messages.finalizeSessionDelivery({
      requestSessionId: targetId,
      requestMessageId: original.deliveryId,
      assistantMessageId: turn,
      outcome: 'success'
    })
    expect(listAgentSessionAttachments(targetId).map((file) => file.fileEntryId)).toEqual([privateId, selectedId])
    const second = host.next('ordinary-next')
    setSource(second, [newer], [newerId])
    const revision = await dispatchWork(second, {
      message: 'Compare the two quotes',
      workRef: original.workRef,
      expectedRevision: 1,
      attachments: ['f1']
    })
    expect(revision).toMatchObject({ sessionId: targetId, revision: 2 })
    claim(revision.deliveryId)
    const agentDataPath = path.join(root, 'agent')
    await mkdir(agentDataPath)
    const client = await connectMcpTestClient(() => {
      const server = createTestFileServer({ sessionId: targetId, workspacePath: target, workspaceType: 'user' })
      registerDocumentTools(server, { sessionId: targetId, workspacePath: target, agentDataPath })
      return server
    })
    const call = (name: string, args: Record<string, string>) => client.callTool({ name, arguments: args })
    const read = (filename: string) => call('read_file', { filename })
    try {
      expect((await read(handle)).content).toEqual([{ type: 'text', text: 'name,total\nfirst,453\n' }])
      expect((await read(createAssistantFileAttachmentHandle(newerId))).content).toEqual([
        { type: 'text', text: 'revised,675' }
      ])
      expect((await read(createAssistantFileAttachmentHandle(privateId))).content).toEqual([
        { type: 'text', text: 'ordinary' }
      ])
      expect((await call('to_markdown', { path: handle })).isError).toBeFalsy()
      expect((await call('to_markdown', { path: files.getPhysicalPath(selectedId) })).isError).toBeFalsy()
      expect((await call('save_attachment', { filename: handle, output_path: 'old.csv' })).isError).toBeFalsy()
      expect(await readFile(path.join(target, 'old.csv'), 'utf8')).toBe('name,total\nfirst,453\n')
      removeAttachmentRef(first.sourceRef, selectedId)
      expect((await read(handle)).content).toEqual([{ type: 'text', text: 'name,total\nfirst,453\n' }])
    } finally {
      await client.close()
    }
  })

  it('reads and saves handed-off attachments natively without exposing unselected coordinator files or storage paths', async () => {
    const omitted = await managed('quote', 'Unselected coordinator file')
    const selected = await managed('quote', 'This work')
    const omittedId = readCherryMeta(omitted)!.fileEntryId!
    const selectedId = readCherryMeta(selected)!.fileEntryId!
    const turn = host.next('file-tool')
    setSource(turn, [{ type: 'text', text: 'Use selected quote' }, omitted, selected], [omittedId, selectedId])
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Review the file.', attachments: ['f2'] }))
    claim(delivery.id)
    const client = await connectMcpTestClient(() =>
      createTestFileServer({ sessionId: targetId, workspacePath: target, workspaceType: 'user' })
    )
    const copy = (id: string, output_path: string) =>
      client.callTool({
        name: 'save_attachment',
        arguments: { filename: createAssistantFileAttachmentHandle(id), output_path }
      })
    try {
      const handle = createAssistantFileAttachmentHandle(selectedId)
      const read = (filename: string) => client.callTool({ name: 'read_file', arguments: { filename } })
      const reader = vi.spyOn(files, 'read').mockRejectedValueOnce(new Error(files.getPhysicalPath(selectedId)))
      try {
        const failed = await read(handle)
        expect(failed.content).toEqual([{ type: 'text', text: expect.stringContaining(handle) }])
        expect(JSON.stringify(failed)).not.toContain(root)
        expect(JSON.stringify(failed)).not.toContain(selectedId)
      } finally {
        reader.mockRestore()
      }
      expect((await copy(omittedId, 'wrong.csv')).isError).toBe(true)
      expect((await copy(selectedId, 'selected.csv')).isError).toBeFalsy()
      expect(await readFile(path.join(target, 'selected.csv'), 'utf-8')).toBe('This work')
      const hint = JSON.stringify((await read('quote.csv')).content)
      expect(hint.match(/file_[a-f0-9]{16}/g)).toEqual([handle])
    } finally {
      await client.close()
    }
  })

  it('uses positions for ambiguous handles and restricts a batch to the selected input of a shared turn', async () => {
    const repeated = await managed('weekly', 'repeated')
    const other = await managed('weekly', 'different input')
    const [id, otherId] = [repeated, other].map((part) => readCherryMeta(part)!.fileEntryId!)
    const first = host.next('repeated')
    setSource(first, [repeated, repeated], [id])
    const next = host.next('other')
    setSource(next, [other], [otherId])
    messages.linkReply(host.sessionId, [first.sourceRef], next.turnRef)
    const origin = createTrustedTurn({
      ...next,
      sourceRef: first.sourceRef,
      sourceRefs: [first.sourceRef, next.sourceRef],
      headless: false,
      permission: {}
    })!
    const labels = ['f1 "weekly.csv"', 'f2 "weekly.csv"']
    expect(listWorkTargets(origin).visible.materials).toEqual(labels)
    const prompt = buildAgentUserContent(
      messages.getSessionMessage(origin.sessionId, origin.sourceRef),
      undefined,
      true
    )
    for (const label of labels) expect(prompt).toContain(label)
    expect(prompt).not.toContain(createAssistantFileAttachmentHandle(id))
    const tool = createCoordinatorTools().find(({ name }) => name === 'dispatch_work')!
    const items = [createAssistantFileAttachmentHandle(id), createAssistantFileAttachmentHandle(otherId), 'f2'].map(
      (ref) => ({ title: 'Check', message: 'Check quote', attachments: [ref] })
    )
    const result = await tool.execute(origin, { input_id: first.sourceRef, items }, new AbortController().signal)
    expect(JSON.parse(result.output).items).toEqual([
      { title: 'Check', accepted: false, error: expect.any(String) },
      { title: 'Check', accepted: false, error: expect.any(String) },
      expect.objectContaining({ accepted: true, item: 1 })
    ])
    expect(db.db.select().from(assistantWorkTable).all()).toMatchObject([{ sourceId: first.sourceRef, item: 1 }])
  })

  it('dispatches and replays only the selected same-name source through the coordinator tools', async () => {
    const first = await managed('weekly', 'private first')
    const second = await managed('weekly', 'chosen second')
    const firstId = readCherryMeta(first)!.fileEntryId!
    const secondId = readCherryMeta(second)!.fileEntryId!
    const turn = host.next('scoped-dispatch')
    setSource(
      turn,
      [{ type: 'text', text: 'Write the report. Other-work private marker.' }, first, second],
      [firstId, secondId]
    )
    const tools = createCoordinatorTools()
    const list = tools.find(({ name }) => name === 'list_work')!
    const dispatch = tools.find(({ name }) => name === 'dispatch_work')!
    const signal = new AbortController().signal
    const visible = await list.execute(turn, {}, signal)
    const handles = [firstId, secondId].map(createAssistantFileAttachmentHandle)
    expect(JSON.parse(visible.output).materials).toEqual(handles.map((handle) => `${handle} "weekly.csv"`))
    const args = {
      title: 'Weekly',
      message: 'Prepare a weekly report.',
      attachments: [handles[1]]
    }
    publications.recordInputTx(db.db, turn.sessionId, turn.sourceRef)
    expect(dispatch.describeApproval!(turn, args)).toEqual(
      dispatch.describeApproval!(turn, { ...args, attachments: ['f2'] })
    )
    const display = (label: string) => dispatch.describeApproval!(turn, { ...args, attachments: [label] }).preview
    expect(display('f1')).toMatchObject({ attachments: [{ name: 'weekly.csv', position: 1 }] })
    expect(display('f2')).toMatchObject({
      instructions: [args.message],
      attachments: [{ name: 'weekly.csv', position: 2 }]
    })
    expect(publications.conversation().entries[0].attachments).toMatchObject([
      { position: 1, fileEntryId: firstId },
      { position: 2, fileEntryId: secondId }
    ])
    const accepted = await dispatch.execute(turn, args, signal)
    expect(accepted.isError).toBeFalsy()
    expect(await dispatch.execute(turn, { ...args, attachments: ['f2'] }, signal)).toEqual(accepted)
    const batch = await dispatch.execute(turn, { items: [args] }, signal)
    expect(JSON.parse(batch.output).items).toEqual([JSON.parse(accepted.output)])
    const replay = await dispatchWork(turn, args, signal)
    const changed = { ...args, attachments: ['f1'] }
    const approved = dispatch.describeApproval!(turn, args)
    expect(await dispatch.execute(turn, changed, signal, approved.identity)).toMatchObject({ isError: true })
    await expect(dispatchWork(turn, changed, signal, approved.identity)).rejects.toThrow()
    expect(db.db.select().from(assistantWorkTable).all()).toHaveLength(1)
    expect(host.kick.mock.calls).toEqual([[replay.sessionId]])

    const delivery = messages.getSessionMessage(replay.sessionId, replay.deliveryId)
    const parts = delivery.data.parts ?? []
    expect(parts[0]).toEqual({ type: 'text', text: args.message })
    expect(publications.work(replay.workRef).title).toBe(args.title)
    expect(sessions.getById(replay.sessionId).name).toBe(args.message)
    expect(JSON.stringify(parts)).not.toContain('private marker')
    const attached = parts.filter((part): part is FileUIPart => part.type === 'file')
    expect(attached.map((part) => readCherryMeta(part)?.fileEntryId)).toEqual([secondId])
    expect(await readFile(fileURLToPath(attached[0].url), 'utf-8')).toBe('chosen second')

    const another = await dispatch.execute(turn, changed, signal)
    expect(JSON.parse(another.output)).toMatchObject({ accepted: true, item: 2 })
    const { session_id: sessionId, delivery_id: deliveryId } = JSON.parse(another.output)
    const files = messages.getSessionMessage(sessionId, deliveryId).data.parts?.filter((part) => part.type === 'file')
    expect(files?.map((part) => readCherryMeta(part)?.fileEntryId)).toEqual([firstId])
    expect(await dispatch.execute(turn, changed, signal)).toEqual(another)
    expect(host.kick.mock.calls).toEqual([[replay.sessionId], [sessionId]])

    db.db
      .insert(agentTable)
      .values({
        id: 'unsupported-agent',
        model: seedCoordinatorTargetModel(db.db),
        type: 'claude-code',
        name: 'Unsupported executor',
        configuration: {},
        instructions: '',
        orderKey: 'a3'
      })
      .run()
    runtimeDriverRegistry.register({
      type: 'claude-code',
      validateSession: async () => {},
      connect: async () => {
        throw new Error('unexpected runtime connection')
      }
    })
    const targets = JSON.parse((await list.execute(turn, {}, signal)).output).agents
    const selected = targets.find(({ name }: { name: string }) => name === 'Unsupported executor')
    expect(selected?.agent_id).toBe('unsupported-agent')
    const unavailable = await dispatch.execute(turn, { ...args, agent_id: selected.agent_id }, signal)
    expect(unavailable.isError).toBe(true)
    expect(unavailable.output).toContain('cannot read the selected attachments')
    expect(db.db.select().from(assistantWorkTable).all()).toHaveLength(2)
  })

  it.each([false, true])('stops a revoked multi-file report and preserves concurrent refs (%s)', async (shared) => {
    const turn = host.next('revoked-report', 'Publish the report')
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Publish the report' }))
    claim(delivery.id)
    const first = path.join(target, 'first.csv')
    const second = path.join(target, 'second.csv')
    await Promise.all([writeFile(first, 'published bytes'), writeFile(second, 'private bytes')])
    const storage = path.join(root, 'managed')
    const beforeEntries = db.db.select({ id: fileEntryTable.id }).from(fileEntryTable).all()
    const beforeFiles = await readdir(storage)

    const open = vi.spyOn(fileUtils, 'openReadableFileSnapshot')
    const create = files.createInternalEntry.bind(files)
    let createdPath = ''
    vi.spyOn(files, 'createInternalEntry').mockImplementationOnce(async (params) => {
      const entry = await create(params)
      createdPath = files.getPhysicalPath(entry.id)
      if (shared) {
        messages.saveMessage({
          sessionId: targetId,
          message: {
            role: 'user',
            status: 'success',
            data: {
              parts: [
                withCherryMeta(
                  { type: 'file', mediaType: 'text/csv', url: files.getUrl(entry.id) },
                  { fileEntryId: entry.id }
                )
              ]
            }
          }
        })
      }
      reassignTargetWorkspace()
      return entry
    })
    try {
      await expect(
        registerCoordinatorArtifacts(
          { sessionId: targetId, agentId: 'worker-agent' },
          { artifacts: [{ path: first }, { path: second }] },
          new AbortController().signal,
          { deliveryId: delivery.id, isCurrent: () => true }
        )
      ).rejects.toThrow()
      expect(open.mock.calls).toEqual([[first]])
      expect(createdPath).not.toBe('')
      const entries = db.db.select({ id: fileEntryTable.id }).from(fileEntryTable).all()
      if (shared) {
        expect(entries).toHaveLength(beforeEntries.length + 1)
        await expect(readFile(createdPath, 'utf-8')).resolves.toBe('published bytes')
      } else {
        expect(entries).toEqual(beforeEntries)
        expect(await readdir(storage)).toEqual(beforeFiles)
      }
      expect(await readFile(first, 'utf-8')).toBe('published bytes')
      expect(await readFile(second, 'utf-8')).toBe('private bytes')
    } finally {
      open.mockRestore()
    }
  })

  it('refuses a substituted managed upload symlink in the file and document tools', async () => {
    const attached = await managed('substituted', 'approved bytes')
    const id = readCherryMeta(attached)!.fileEntryId!
    const turn = host.next('substituted-upload')
    setSource(turn, [{ type: 'text', text: 'Inspect these bytes' }, attached], [id])
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Review the file.', attachments: ['f1'] }))
    claim(delivery.id)
    const unauthorized = path.join(root, 'private.csv')
    await writeFile(unauthorized, 'private unrelated bytes')
    const physical = files.getPhysicalPath(id)
    await rm(physical)
    await symlink(unauthorized, physical)

    const client = await connectMcpTestClient(() => {
      const server = createTestFileServer({
        sessionId: turn.sessionId,
        workspacePath: source,
        workspaceType: 'system',
        coordinator: true
      })
      registerDocumentTools(server, {
        sessionId: turn.sessionId,
        workspacePath: source,
        agentDataPath: path.join(root, 'agent'),
        coordinator: true
      })
      return server
    })
    const scoped = (tool: string, args: Record<string, unknown>) =>
      runWithCoordinatorToolScope(
        { sessionId: turn.sessionId, inputRefs: [turn.sourceRef], isCurrent: () => true },
        () => client.callTool({ name: tool, arguments: args })
      )
    const handle = createAssistantFileAttachmentHandle(id)
    try {
      const copy = await scoped('save_attachment', { filename: handle, output_path: 'copied.csv' })
      expect(copy.isError).toBe(true)
      await expect(readFile(path.join(source, 'copied.csv'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await scoped('read_file', { filename: handle })).isError).toBe(true)
      expect((await scoped('to_markdown', { path: handle })).isError).toBe(true)
      expect(await readFile(unauthorized, 'utf-8')).toBe('private unrelated bytes')
    } finally {
      await client.close()
    }
  })

  it('rejects an oversized direct workspace file at handoff before creating any managed entry', async () => {
    const original = path.join(source, 'oversized.csv')
    await writeFile(original, 'large material')
    await truncate(original, MAX_FILE_SIZE_BYTES + 1)
    const turn = host.next('oversized-source')
    setSource(turn, [textWithFile('Inspect this file', 'oversized'), direct(original, 'oversized')])
    await expect(prepareMaterials(turn, { message: 'Review the file.', attachments: ['f1'] })).rejects.toThrow()
  })

  it('keeps missing receipt paths private, refuses substituted receipt symlinks, and lets the coordinator read its own branch upload on a receipt turn', async () => {
    const uploaded = await managed('origin-quote', 'origin upload bytes')
    const uploadedId = readCherryMeta(uploaded)!.fileEntryId!
    const turn = host.next('substituted-receipt', 'Publish a summary')
    setSource(turn, [{ type: 'text', text: 'Publish a summary' }, uploaded], [uploadedId])
    publications.recordInputTx(db.db, turn.sessionId, turn.sourceRef)
    const delivery = accept(turn, await prepareMaterials(turn, { message: 'Publish a summary' }))
    const turnRef = claim(delivery.id)
    const original = path.join(target, 'summary.csv')
    await writeFile(original, 'published bytes')
    const [id] = (await registerCoordinatorArtifacts(
      { sessionId: targetId, agentId: 'worker-agent' },
      { artifacts: [{ path: original }] },
      new AbortController().signal,
      { deliveryId: delivery.id, isCurrent: () => true }
    ))!
    const receipt = messages.finalizeSessionDelivery({
      requestSessionId: targetId,
      requestMessageId: delivery.id,
      assistantMessageId: turnRef,
      outcome: 'success'
    })!
    const reading = host.receive(receipt.id)
    host.setWorkerTurn(reading.turnRef)
    const physical = files.getPhysicalPath(id)
    await rm(physical)

    const client = await connectMcpTestClient(() => {
      const server = createTestFileServer({
        sessionId: turn.sessionId,
        workspacePath: source,
        workspaceType: 'system',
        coordinator: true
      })
      registerDocumentTools(server, {
        sessionId: turn.sessionId,
        workspacePath: source,
        agentDataPath: path.join(root, 'agent'),
        coordinator: true
      })
      return server
    })
    const scoped = (tool: string, args: Record<string, unknown>) =>
      runWithCoordinatorToolScope({ sessionId: turn.sessionId, deliveryId: receipt.id, isCurrent: () => true }, () =>
        client.callTool({ name: tool, arguments: args })
      )
    const handle = createAssistantFileAttachmentHandle(id)
    const uploadedHandle = createAssistantFileAttachmentHandle(uploadedId)
    try {
      const missing = await scoped('to_markdown', { path: physical })
      expect(missing).toMatchObject({ isError: true, content: [{ text: 'Attachment is unavailable' }] })
      expect(JSON.stringify(missing)).not.toContain(id)
      expect(JSON.stringify(missing)).not.toContain(physical)
      await symlink(original, physical)
      expect((await scoped('save_attachment', { filename: handle, output_path: 'copied.csv' })).isError).toBe(true)
      await expect(readFile(path.join(source, 'copied.csv'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await scoped('read_file', { filename: handle })).isError).toBe(true)
      expect((await scoped('to_markdown', { path: handle })).isError).toBe(true)
      // Coordinator can still read the user's original uploaded attachment by exact handle during a receipt turn.
      expect((await scoped('read_file', { filename: uploadedHandle })).content).toEqual([
        { type: 'text', text: 'origin upload bytes' }
      ])
    } finally {
      await client.close()
    }
  })

  it('requires explicit attachments selection (or []) on dispatch_work when the current input has uploads without creating wasted work cards', async () => {
    const fileA = await managed('quotes-v1', 'A,990')
    const fileB = await managed('checkout-v2', 'B,1000')
    const idA = readCherryMeta(fileA)!.fileEntryId!
    const idB = readCherryMeta(fileB)!.fileEntryId!
    const handleA = createAssistantFileAttachmentHandle(idA)
    const handleB = createAssistantFileAttachmentHandle(idB)
    const turn = host.next('batch-guard', 'Check both CSV files independently')
    setSource(turn, [{ type: 'text', text: 'Check both CSV files independently' }, fileA, fileB], [idA, idB])
    const dispatchTool = createCoordinatorTools().find(({ name }) => name === 'dispatch_work')!
    const itemRequired = (dispatchTool.parameters.properties as { items?: { items?: { required?: string[] } } })?.items
      ?.items?.required
    expect(itemRequired).toContain('attachments')

    const signal = new AbortController().signal
    // Omitting attachments across all items on a request with uploads fails before creating any work rows.
    const omitted = await dispatchTool.execute(
      turn,
      {
        items: [
          { title: 'Check A', message: 'Check quotes-v1' },
          { title: 'Check B', message: 'Check checkout-v2' }
        ]
      },
      signal
    )
    expect(omitted.isError).toBe(true)
    expect(omitted.output).toContain(handleA)
    expect(omitted.output).toContain(handleB)
    expect(db.db.select().from(assistantWorkTable).all()).toEqual([])

    // Explicit empty array [] opts out of attachments cleanly without error.
    const explicitEmpty = await dispatchTool.execute(
      turn,
      { title: 'No files needed', message: 'Summarize rules', attachments: [] },
      signal
    )
    expect(explicitEmpty.isError).toBeFalsy()

    // Mixed batch (one item with handle, one without) succeeds with strict per-worker isolation.
    const mixed = await dispatchTool.execute(
      turn,
      {
        items: [
          { title: 'Only A', message: 'Check A only', attachments: [handleA] },
          { title: 'No attachment worker', message: 'Compute summary', attachments: [] }
        ]
      },
      signal
    )
    expect(mixed.isError).toBeFalsy()
    const parsed = JSON.parse(mixed.output) as { items: Array<{ session_id: string }> }
    expect(listAgentSessionAttachments(parsed.items[0].session_id).map((a) => a.fileEntryId)).toEqual([idA])
    expect(listAgentSessionAttachments(parsed.items[1].session_id)).toEqual([])
  })

  it('wires delegated attachment checks through production registerRuntimeDrivers for Pi, LazyClaudeCode, and Local CLI drivers', async () => {
    const { registerRuntimeDrivers } = await import('@main/ai/runtime/registerDrivers')
    const prevPi = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')
    const prevClaude = runtimeDriverRegistry.getAgentSessionDriver('claude-code')
    const prevLocal = runtimeDriverRegistry.getAgentSessionDriver('local')
    try {
      registerRuntimeDrivers()
      const piDriver = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')
      const claudeDriver = runtimeDriverRegistry.getAgentSessionDriver('claude-code')
      const localDriver = runtimeDriverRegistry.getAgentSessionDriver('local')
      expect(typeof piDriver?.canReadDelegatedAttachments).toBe('function')
      expect(typeof claudeDriver?.canReadDelegatedAttachments).toBe('function')
      expect(typeof localDriver?.canReadDelegatedAttachments).toBe('function')

      const file = await managed('shared', 'hello,world')
      const turn = host.next('prod-drivers', 'Process attached CSV')
      setSource(turn, [{ type: 'text', text: 'Process attached CSV' }, file], [readCherryMeta(file)!.fileEntryId!])

      const claudeModel = seedCoordinatorTargetModel(db.db)
      db.db
        .insert(agentTable)
        .values([
          {
            id: 'prod-claude-enabled',
            model: claudeModel,
            name: 'Claude Enabled',
            type: 'claude-code',
            instructions: '',
            disabledTools: [],
            orderKey: 'b1'
          },
          {
            id: 'prod-claude-disabled',
            model: claudeModel,
            name: 'Claude Disabled Files',
            type: 'claude-code',
            instructions: '',
            disabledTools: ['mcp__files__*'],
            orderKey: 'b2'
          }
        ])
        .run()

      const { createAgent } = await import('@main/ai/agents/createAgent')
      const { agentService } = await import('@data/services/AgentService')
      const codexAgent = await createAgent({
        type: 'local',
        name: 'Codex Enabled',
        model: null,
        localRuntime: { presetId: 'codex', enabled: true, args: [], env: {} }
      })

      // LazyClaudeCodeRuntimeDriver accepts enabled Claude Code and rejects disabled FILES without loading the SDK.
      const claudeAccepted = await dispatchWork(turn, {
        title: 'Claude check',
        message: 'Read shared file',
        attachments: ['f1'],
        target_agent_id: 'prod-claude-enabled'
      })
      expect(sessions.getById(claudeAccepted.sessionId).agentId).toBe('prod-claude-enabled')
      await expect(
        dispatchWork(turn, {
          title: 'Claude disabled check',
          message: 'Read shared file',
          attachments: ['f1'],
          target_agent_id: 'prod-claude-disabled'
        })
      ).rejects.toThrow('cannot read the selected attachments')

      // LocalRuntimeDriver accepts enabled local CLI harnesses (Codex/Cursor/ACP) and rejects disabled ones.
      const localAccepted = await dispatchWork(turn, {
        title: 'Codex check',
        message: 'Read shared file',
        attachments: ['f1'],
        target_agent_id: codexAgent.id
      })
      expect(sessions.getById(localAccepted.sessionId).agentId).toBe(codexAgent.id)
      agentService.updateAgent(codexAgent.id, { localRuntime: { enabled: false } })
      const { assertMaterialReader } = await import('@main/ai/agentSession/coordinatorMaterialAccess')
      expect(() => assertMaterialReader(localAccepted.sessionId, codexAgent.id)).toThrow(
        'cannot read the selected attachments'
      )
    } finally {
      if (prevPi) runtimeDriverRegistry.register(prevPi)
      if (prevClaude) runtimeDriverRegistry.register(prevClaude)
      if (prevLocal) runtimeDriverRegistry.register(prevLocal)
    }
  })
})
