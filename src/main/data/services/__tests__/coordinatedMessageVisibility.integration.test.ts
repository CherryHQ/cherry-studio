import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import type { FileUIPart, UIMessageChunk } from 'ai'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentSessionMessageHandlers } from '@data/api/handlers/agentSessionMessages'
import { artifactHandlers } from '@data/api/handlers/artifacts'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as messageRows } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { artifactTable } from '@data/db/schemas/artifact'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable as fileRefs } from '@data/db/schemas/fileRelations'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import { artifactService } from '@data/services/ArtifactService'
import { incidentErrors, readIncidentMessage } from '@main/ai/agents/doctor/doctorIncident'
import { DOCTOR_TOOLS } from '@main/ai/agents/doctor/doctorTools'
import { readAllConversationMessages, readConversation } from '@main/ai/messages/readConversation'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AiStreamManager, type StreamListener } from '@main/ai/streamManager'
import { ConversationNotificationService } from '@main/services/ConversationNotificationService'
import { collectChatRecords } from '@main/services/diagnostics/chatRecordCollector'
import { SessionJournal } from '@main/services/remoteAccess/agentJournal'
import {
  getSession,
  listMessages,
  listModels,
  listParts,
  listWorkspaces,
  revisionOf
} from '@main/services/remoteAccess/agentQueries'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { AgentSessionMessagesListQuery } from '@shared/data/api/schemas/agentSessionMessages'
import type { CherryMessagePart } from '@shared/data/types/message'

const marker = {
  handoff: 'coordinatedhandoff',
  internal: 'privateexecution',
  tool: 'privatetoolparameters',
  sender: 'privatesenderrouting',
  output: 'privateartifact'
}

const artifacts = [{ path: '/workspace/customer-secret.md', title: marker.output, size: 42 }]
const report: CherryMessagePart = {
  type: 'dynamic-tool',
  toolName: 'report_artifacts',
  toolCallId: 'secret-tool',
  state: 'output-available',
  input: { artifacts: [{ path: artifacts[0].path, description: marker.output }] },
  output: { text: marker.tool }
}

describe('personal assistant publication boundaries', () => {
  const dbh = setupTestDatabase()

  beforeEach(() => {
    dbh.db
      .insert(agentTable)
      .values([
        {
          id: 'assistant-agent',
          type: 'claude-code',
          name: marker.sender,
          instructions: '',
          orderKey: 'a0',
          configuration: { builtin_role: BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT }
        },
        { id: 'shared-agent', type: 'claude-code', name: 'Regular agent', instructions: '', orderKey: 'a1' }
      ])
      .run()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Workspace', path: '/workspace', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values([
        {
          id: 'coordinator',
          agentId: 'assistant-agent',
          purpose: 'coordinator',
          name: marker.sender,
          workspaceId: 'workspace',
          orderKey: 'a0'
        },
        {
          id: 'worker',
          agentId: 'shared-agent',
          purpose: 'worker',
          name: 'Internal work',
          workspaceId: 'workspace',
          orderKey: 'a1'
        },
        {
          id: 'ordinary',
          agentId: 'shared-agent',
          purpose: 'ordinary',
          name: 'Existing chat',
          workspaceId: 'workspace',
          orderKey: 'a2'
        }
      ])
      .run()
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
  })

  function saveText(sessionId: string, text: string) {
    return messages.saveMessage({ sessionId, message: { role: 'user', data: { parts: [{ type: 'text', text }] } } })
  }

  function startWork(sessionId = 'ordinary', files: FileUIPart[] = []) {
    const request = messages.acceptCoordinatorDeliveryTx(dbh.db, {
      senderAgentId: 'assistant-agent',
      senderSessionId: 'coordinator',
      senderMessageId: saveText('coordinator', marker.sender).id,
      receiverSessionId: sessionId,
      receiverPurpose: sessionId === 'ordinary' ? 'ordinary' : 'worker',
      parts: [{ type: 'text', text: marker.handoff }, ...files]
    })
    const result = application.get('DbService').withWriteTx((tx) => {
      const result = messages.saveMessagesTx(tx, {
        sessionId,
        parentId: request.id,
        messages: [{ id: randomUUID(), role: 'assistant', status: 'pending', data: { parts: [] } }]
      })[0]
      const claim = messages.claimSessionDeliveryTx(tx, sessionId, request.id, result.id)
      if (!claim) throw new Error('Fixture could not claim the work')
      return result
    })
    return { request, result }
  }

  function finishWork({ request, result }: ReturnType<typeof startWork>) {
    const saved = messages.saveMessage({
      sessionId: result.sessionId,
      message: {
        id: result.id,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: marker.internal }, report] }
      }
    })
    expect(
      messages.finalizeSessionDelivery({
        requestSessionId: request.sessionId,
        requestMessageId: request.id,
        assistantMessageId: result.id,
        outcome: 'success'
      })?.delivery?.coordinated
    ).toBe(true)
    return saved
  }

  it('keeps the authorized handoff body only in the receiving desktop conversation', async () => {
    const first = saveText('ordinary', 'Regular before')
    const work = startWork()
    const result = finishWork(work)
    const next = saveText('ordinary', 'Regular after')
    const listHandler = agentSessionMessageHandlers['/agent-sessions/:sessionId/messages'].GET
    const params = { sessionId: 'ordinary' }
    const listPage = async (query: AgentSessionMessagesListQuery) => {
      const response = await listHandler({ params, query })
      return 'data' in response ? response.data : response
    }
    const firstPage = await listPage({ limit: 1 })
    const secondPage = await listPage({ limit: 1, cursor: firstPage.nextCursor })
    expect(firstPage.items.map(({ id }) => id)).toEqual([next.id])
    expect(secondPage.items.map(({ id }) => id)).toEqual([work.request.id])
    expect(secondPage.items[0]).toMatchObject({
      delivery: null,
      data: { parts: [{ type: 'text', text: marker.handoff }] }
    })
    expect(JSON.stringify(secondPage)).not.toContain(marker.sender)
    const getHandler = agentSessionMessageHandlers['/agent-sessions/:sessionId/messages/:messageId'].GET
    await expect(getHandler({ params: { ...params, messageId: result.id } })).rejects.toMatchObject({
      code: 'NOT_FOUND'
    })
    expect(messages.getSessionMessage('ordinary', work.request.id).delivery?.sender.sessionId).toBe('coordinator')
    const exportPage = await listPage({ view: 'export' })
    expect(exportPage.items.map(({ id }) => id)).toEqual([next.id, first.id])

    const exported = readAllConversationMessages(params)
    expect(exported.messages.map(({ id }) => id)).toEqual([first.id, next.id])
    const remote = listMessages('ordinary', revisionOf(getSession('ordinary').updatedAt))
    expect(remote.items.map(({ messageId }) => messageId)).toEqual([next.id, first.id])
    expect(remote.userTurnCount).toBe(2)
    await expect(listParts('ordinary', result.id, revisionOf(result.updatedAt))).rejects.toMatchObject({
      data: { reason: 'NOT_FOUND' }
    })
    expect(() => readConversation({ ...params, messageId: result.id })).toThrow()
  })

  it.each(['select', 'delete'] as const)(
    'rejects a private reply as a desktop %s target without changing history',
    async (action) => {
      const sessionId = 'ordinary'
      const first = saveText(sessionId, 'Before')
      const work = startWork()
      const hidden = finishWork(work)
      const detail = agentSessionMessageHandlers['/agent-sessions/:sessionId/messages/:messageId']
      const select = (messageId: string) =>
        agentSessionMessageHandlers['/agent-sessions/:sessionId/branch'].PUT({
          params: { sessionId },
          body: { messageId }
        })
      const params = { sessionId, messageId: hidden.id }
      const unavailable = { code: 'NOT_FOUND' }
      await expect(detail.GET({ params })).rejects.toMatchObject(unavailable)
      await expect(detail.PATCH({ params, body: { data: { parts: [] } } })).rejects.toMatchObject(unavailable)
      const alternate = messages.saveMessage({
        sessionId,
        parentId: first.id,
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'Another branch' }] } }
      })
      await select(alternate.id)
      await expect(action === 'select' ? select(hidden.id) : detail.DELETE({ params })).rejects.toMatchObject(
        unavailable
      )
      expect(getAgentSessionHead(dbh.db, sessionId)).toBe(alternate.id)
      expect(messages.getSessionMessage(sessionId, hidden.id).data.parts).toMatchObject([
        { text: marker.internal },
        report
      ])

      await select(work.request.id)
      expect(getAgentSessionHead(dbh.db, sessionId)).toBe(hidden.id)
      await expect(detail.GET({ params })).rejects.toMatchObject(unavailable)
    }
  )

  function attachment(id: string): FileUIPart {
    dbh.db.insert(fileEntryTable).values({ id, origin: 'internal', name: 'quote', ext: 'csv', size: 10 }).run()
    return {
      type: 'file',
      filename: 'quote.csv',
      mediaType: 'text/csv',
      url: 'file:///' + id,
      providerMetadata: { cherry: { fileEntryId: id } }
    }
  }

  it('allows desktop history to remove handoff files without adding or changing them', async () => {
    const sessionId = 'ordinary'
    const selected = attachment('selected')
    const other = attachment('other')
    const work = startWork(sessionId, [selected])
    finishWork(work)
    const detail = agentSessionMessageHandlers['/agent-sessions/:sessionId/messages/:messageId']
    const params = { sessionId, messageId: work.request.id }
    const patch = (parts: CherryMessagePart[]) => detail.PATCH({ params, body: { data: { parts } } })
    const text = { type: 'text' as const, text: marker.handoff }
    const refs = () =>
      dbh.db.select({ id: fileRefs.fileEntryId }).from(fileRefs).where(eq(fileRefs.sourceId, params.messageId)).all()
    const locked = { code: 'RESOURCE_LOCKED' }
    await expect(patch([{ type: 'text', text: 'Changed' }, selected])).rejects.toMatchObject(locked)
    await expect(patch([text, selected, other])).rejects.toMatchObject(locked)
    await expect(patch([text, { ...selected, providerMetadata: other.providerMetadata }])).rejects.toMatchObject(locked)
    await expect(patch([text, { ...selected, url: other.url }])).rejects.toMatchObject(locked)
    await expect(
      patch([
        text,
        { ...selected, providerMetadata: { cherry: { fileEntryId: 'selected', workingFileEntryId: 'other' } } }
      ])
    ).rejects.toMatchObject(locked)
    expect(refs()).toEqual([{ id: 'selected' }])
    await expect(patch([text, selected])).resolves.toMatchObject({ data: { parts: [text, selected] } })
    await patch([text])
    expect(refs()).toEqual([])
    await expect(patch([text, selected])).rejects.toMatchObject(locked)
    await expect(detail.GET({ params })).resolves.toMatchObject({ data: { parts: [text] } })

    const own = saveText(sessionId, 'Ordinary')
    await expect(
      detail.PATCH({ params: { sessionId, messageId: own.id }, body: { data: { parts: [other] } } })
    ).resolves.toMatchObject({ data: { parts: [other] } })
  })

  it('does not recreate a removed handoff attachment reference from stale desktop history', async () => {
    const selected = attachment('selected')
    const work = startWork('ordinary', [selected])
    finishWork(work)
    const detail = agentSessionMessageHandlers['/agent-sessions/:sessionId/messages/:messageId']
    const params = { sessionId: 'ordinary', messageId: work.request.id }
    const response = await detail.GET({ params })
    const { data } = 'id' in response ? response : response.data
    dbh.db.delete(fileRefs).where(eq(fileRefs.sourceId, params.messageId)).run()
    await expect(detail.PATCH({ params, body: { data } })).rejects.toMatchObject({ code: 'RESOURCE_LOCKED' })
    expect(dbh.db.select().from(fileRefs).where(eq(fileRefs.sourceId, params.messageId)).all()).toEqual([])
  })

  it('preserves the private execution boundary after the reader removes the original handoff', async () => {
    const ordinary = saveText('ordinary', 'Read this public message')
    const work = startWork()
    const result = finishWork(work)
    await agentSessionMessageHandlers['/agent-sessions/:sessionId/messages/:messageId'].DELETE({
      params: { sessionId: 'ordinary', messageId: work.request.id }
    })
    expect(messages.getSessionMessage('ordinary', result.id).data.parts).toMatchObject([
      { text: marker.internal },
      { toolCallId: 'secret-tool' }
    ])
    const remote = listMessages('ordinary', revisionOf(getSession('ordinary').updatedAt))
    expect(remote.items.map(({ messageId }) => messageId)).toEqual([ordinary.id])
    expect(messages.search({ q: marker.internal }).items).toEqual([])
  })

  it('preserves inherited reply privacy when reparenting ordinary siblings', async () => {
    const sessionId = 'ordinary'
    const work = startWork()
    const result = finishWork(work)
    dbh.db
      .update(messageRows)
      .set({ data: sql`json_remove(${messageRows.data}, '$.coordinatedWork')` })
      .where(eq(messageRows.id, result.id))
      .run()
    const sibling = messages.saveMessage({
      sessionId,
      parentId: work.request.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'Public follow-up' }] } }
    })
    const detail = agentSessionMessageHandlers['/agent-sessions/:sessionId/messages/:messageId']
    const read = (messageId: string) => detail.GET({ params: { sessionId, messageId } })
    await expect(read(result.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await detail.DELETE({ params: { sessionId, messageId: work.request.id } })
    await expect(read(result.id)).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(read(sibling.id)).resolves.toMatchObject({ id: sibling.id })
  })

  it('retains the private boundary after crash reconciliation replaces the reserved assistant data', () => {
    const ordinary = saveText('ordinary', 'Ordinary conversation')
    const { request, result } = startWork()
    messages.resolveCrashOrphanedMessages([
      { id: result.id, data: { parts: [{ type: 'text', text: marker.internal }, report] } }
    ])
    messages.finalizeSessionDelivery({
      requestSessionId: request.sessionId,
      requestMessageId: request.id,
      assistantMessageId: result.id,
      outcome: 'failed'
    })
    messages.deleteSessionMessage('ordinary', request.id)

    expect(messages.getSessionMessage('ordinary', result.id)).toMatchObject({
      status: 'error',
      data: {
        parts: [
          { type: 'text', text: marker.internal },
          report,
          { type: 'data-error', data: { i18nKey: 'turn.orphaned_by_restart', errorSource: 'local' } }
        ]
      }
    })
    expect(
      listMessages('ordinary', revisionOf(getSession('ordinary').updatedAt)).items.map(({ messageId }) => messageId)
    ).toEqual([ordinary.id])
  })

  function bindDoctorFailure(sessionId: string) {
    const failure = messages.saveMessage({
      sessionId,
      message: {
        role: 'assistant',
        status: 'error',
        data: {
          parts: [
            {
              type: 'data-error',
              data: {
                message: 'Ordinary provider failure',
                statusCode: 400,
                responseBody: marker.tool,
                requestBodyValues: { opaqueProviderField: marker.tool }
              }
            }
          ]
        }
      }
    })
    MockApplicationUtils.setService('DoctorAgentService', {
      incidentForSession: () => ({ topicId: buildAgentSessionTopicId(sessionId), messageId: failure.id })
    })
    return failure
  }

  async function doctorSession(action: string): Promise<Record<string, unknown>> {
    const tool = DOCTOR_TOOLS.find(({ name }) => name === 'session')!
    const response = await tool.handler({ action }, { sessionId: 'doctor-analysis' })
    const body = response.content[0]
    if (body?.type !== 'text') throw new Error('Expected Doctor session evidence')
    return JSON.parse(body.text)
  }

  it('keeps a normal failure and its public question while excluding private Doctor history', async () => {
    const before = saveText('ordinary', 'Original public question')
    finishWork(startWork())
    const question = saveText('ordinary', 'Ordinary follow-up question')
    const failure = bindDoctorFailure('ordinary')
    expect(await doctorSession('messages')).toMatchObject({
      messages: [{ id: before.id }, { id: question.id }, { id: failure.id, status: 'error' }]
    })
    expect(JSON.stringify(await doctorSession('messages'))).not.toContain(marker.tool)
    const incident = readIncidentMessage({ topicId: buildAgentSessionTopicId('ordinary'), messageId: failure.id })
    expect(incident?.status).toBe('error')
    expect(incidentErrors(incident!)).toEqual([])
  })

  it.each(['logs', 'transcript', 'overview', 'request'] as const)(
    'withholds mixed-session private evidence from Doctor %s',
    async (action) => {
      finishWork(startWork())
      saveText('ordinary', 'Visible follow-up')
      const failure = bindDoctorFailure('ordinary')
      const logs = mkdtempSync(path.join(tmpdir(), 'doctor-boundary-'))
      vi.spyOn(application, 'getPath').mockReturnValue(logs)
      const at = new Date(failure.createdAt)
      const day = [at.getFullYear(), at.getMonth() + 1, at.getDate()]
        .map((value) => String(value).padStart(2, '0'))
        .join('-')
      writeFileSync(path.join(logs, `app.${day}.log`), JSON.stringify({ sessionId: 'ordinary', message: marker.tool }))
      const transcript = vi.fn().mockResolvedValue([
        { kind: 'api_error_message', text: marker.internal },
        { kind: 'tool_error', content: marker.tool }
      ])
      vi.spyOn(runtimeDriverRegistry, 'getAgentSessionDriver').mockReturnValue({
        type: 'claude-code',
        connect: vi.fn(),
        validateSession: vi.fn(),
        readTranscriptEvidence: transcript
      })
      vi.spyOn(messages, 'getNativeSessionId').mockReturnValue('native-thread')
      try {
        const evidence = JSON.stringify(await doctorSession(action))
        expect(evidence).not.toContain(marker.internal)
        expect(evidence).not.toContain(marker.tool)
        expect(transcript).not.toHaveBeenCalled()
      } finally {
        rmSync(logs, { recursive: true, force: true })
      }
    }
  )

  it('does not reopen raw logs from the file tool during a mixed-session consultation', async () => {
    finishWork(startWork())
    bindDoctorFailure('ordinary')
    const root = mkdtempSync(path.join(tmpdir(), 'pa-incident-log-'))
    vi.spyOn(application, 'getPath').mockReturnValue(root)
    const file = path.join(root, 'app.log')
    writeFileSync(file, marker.tool)
    try {
      const tool = DOCTOR_TOOLS.find((t) => t.name === 'read_file')!
      const result = await tool.handler({ path: file }, { sessionId: 'doctor-analysis' })
      expect(JSON.stringify(result)).not.toContain(marker.tool)
      expect(result.isError).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('retains the Doctor raw-evidence boundary after the private messages are deleted', async () => {
    const work = startWork()
    const result = finishWork(work)
    dbh.db
      .insert(assistantWorkTable)
      .values({
        deliveryId: work.request.id,
        workRef: 'tracked-work',
        revision: 1,
        ownerSessionId: 'coordinator',
        sourceId: 'origin',
        item: 1,
        fingerprint: 'fingerprint',
        title: 'Private work',
        sessionId: 'ordinary',
        agentId: 'shared-agent',
        workspaceId: 'workspace'
      })
      .run()
    messages.deleteSessionMessage('ordinary', result.id)
    messages.deleteSessionMessage('ordinary', work.request.id)
    const failure = bindDoctorFailure('ordinary')
    expect(await doctorSession('overview')).toMatchObject({
      message: { id: failure.id, status: 'error', parts: [] },
      errors: []
    })
    expect(await doctorSession('logs')).toHaveProperty('unavailable')
  })

  it('treats direct Doctor access to a managed failure as unavailable', async () => {
    bindDoctorFailure('coordinator')
    expect(await doctorSession('overview')).toEqual({ missing: true })
    expect(await doctorSession('messages')).toEqual({ messages: [], missing: true })
    expect(await doctorSession('request')).toEqual({ missing: true })
    expect(await doctorSession('logs')).toHaveProperty('unavailable')
    expect(await doctorSession('transcript')).toHaveProperty('unavailable')
  })

  it('keeps diagnostic chat archives within the same public history boundary', async () => {
    const ordinary = saveText('ordinary', 'Diagnostic control message')
    saveText('worker', marker.internal)
    finishWork(startWork())
    const messageIds: string[] = []
    const range = { fromMs: Date.now() - 600_000, toMs: Date.now() + 600_000 }
    for await (const { messageId } of collectChatRecords(range).candidates) messageIds.push(messageId)
    expect(messageIds).toEqual([ordinary.id])
  })

  it('does not expose a protected agent through exact remote lookups', async () => {
    expect(() => listWorkspaces('assistant-agent')).toThrow('Agent not found')
    await expect(listModels({ agentId: 'assistant-agent' })).rejects.toMatchObject({ data: { reason: 'NOT_FOUND' } })
    expect(listWorkspaces('shared-agent').items).toMatchObject([{ workspaceId: 'workspace' }])
  })

  it('keeps private replies out of ranked results when one conversation saturates the first page', () => {
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'busy',
        agentId: 'shared-agent',
        purpose: 'ordinary',
        name: 'Busy chat',
        workspaceId: 'workspace',
        orderKey: 'a3'
      })
      .run()
    for (let i = 0; i < 60; i++) saveText('busy', marker.internal)
    finishWork(startWork())
    expect(messages.searchRanked({ q: marker.internal, limit: 2 }).map((hit) => hit.sessionId)).toEqual(['busy'])
  })

  it('excludes explicit handoffs and internal execution from both search implementations', () => {
    saveText('ordinary', 'ordinarysearchcontrol')
    finishWork(startWork())
    for (const q of [marker.handoff, marker.internal, 'pr']) {
      expect(messages.search({ q }).items).toEqual([])
      expect(messages.searchRanked({ q })).toEqual([])
    }
    expect(messages.search({ q: 'ordinarysearchcontrol' }).items).toHaveLength(1)
    expect(messages.searchRanked({ q: 'ordinarysearchcontrol' })).toHaveLength(1)
  })

  it('preserves private child archive visibility for descendants found after work settles', () => {
    const root = dbh.db
      .insert(agentSessionContextTable)
      .values({ sessionId: 'ordinary', runtimeKind: 'claude-code', nativeThreadId: 'root', status: 'active' })
      .returning()
      .get()
    const work = startWork()
    const child = contexts.child(root.id, 'private-child', 'private-child-call', 'Private child')
    expect(contexts.childArchive('ordinary', 'private-child-call')).toBeUndefined()

    finishWork(work)
    const lateChild = contexts.child(child.id, 'late-child', 'late-child-call', 'Private descendant')
    expect(contexts.context(lateChild.id).parentContextId).toBe(child.id)
    expect(contexts.childArchive('ordinary', 'late-child-call')).toBeUndefined()

    const ordinary = contexts.child(root.id, 'ordinary-child', 'ordinary-child-call', 'Ordinary child')
    expect(contexts.childArchive('ordinary', 'ordinary-child-call')?.sessionId).toBe(ordinary.sessionId)
  })

  it('excludes worker items and coordinated reports from ordinary Outputs, including backfill', async () => {
    application.get('DbService').withWriteTx((tx) => {
      tx.insert(artifactTable)
        .values({ agentId: 'shared-agent', sessionId: 'worker', path: 'worker-secret.md', title: marker.output })
        .run()
    })
    const work = startWork()
    artifactService.recordAgentArtifacts('shared-agent', 'ordinary', artifacts)
    finishWork(work)
    expect(artifactService.readPastAgentReports()).toEqual([])
    artifactService.recordAgentArtifacts('shared-agent', 'ordinary', [
      { path: '/workspace/published.md', title: 'Public result', size: 4 }
    ])
    const response = await artifactHandlers['/agents/:agentId/artifacts'].GET({ params: { agentId: 'shared-agent' } })
    const outputs = 'data' in response ? response.data : response
    expect(outputs.items.map(({ title }) => title)).toEqual(['Public result'])
    expect(outputs.counts).toEqual({ all: 1, page: 1, media: 0, file: 0 })
  })

  it('keeps an internal stream available to its owner and out of attached projections and a remote journal', async () => {
    const work = startWork()
    const manager = new AiStreamManager()
    let controller!: ReadableStreamDefaultController<UIMessageChunk>
    MockApplicationUtils.setService('AiStreamManager', manager)
    MockApplicationUtils.setService('AiService', {
      streamText: () => ({
        kind: 'chunks',
        stream: new ReadableStream<UIMessageChunk>({
          start: (value) => {
            controller = value
          }
        })
      })
    })
    const journal = new SessionJournal('ordinary')
    const topicId = buildAgentSessionTopicId('ordinary')
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as Electron.WebContents
    const updates: unknown[] = []
    await manager.attachProjection(sender, topicId, 'ordinary-window', (update) => updates.push(update))
    let sawText!: () => void
    const readByOwner = new Promise<void>((resolve) => {
      sawText = resolve
    })
    const owner = {
      id: 'work-owner',
      onChunk: (chunk: UIMessageChunk) => {
        if (chunk.type === 'text-delta') sawText()
      },
      isAlive: () => true
    } as StreamListener
    try {
      manager.send({
        topicId,
        isPersistentConversation: true,
        privateConversationTurn: true,
        models: [
          {
            modelId: 'provider::model',
            request: {
              conversation: { id: topicId, topicId },
              trigger: 'submit-message',
              assistantId: 'shared-agent',
              uniqueModelId: 'provider::model',
              messages: [
                { id: work.request.id, role: 'user', parts: [] },
                { id: work.result.id, role: 'assistant', parts: [] }
              ],
              messageId: work.result.id
            }
          }
        ],
        listeners: [owner]
      })
      await vi.waitFor(() => expect(controller).toBeDefined())
      journal.poll()
      controller.enqueue({ type: 'text-start', id: 'text' })
      controller.enqueue({ type: 'text-delta', id: 'text', delta: marker.internal })
      controller.enqueue({ type: 'text-end', id: 'text' })
      await readByOwner
      const snapshot = await manager.attachProjection(sender, topicId, 'late-window', (update) => updates.push(update))
      expect(snapshot?.messages).toEqual([])
      expect(JSON.stringify(updates)).not.toContain(work.result.id)
      expect(JSON.stringify(journal.capture().pages)).not.toContain(marker.internal)
      expect(journal.activeExecutionId).toBeUndefined()
    } finally {
      controller?.close()
      await manager._doStop()
      journal.dispose()
    }
  })

  it('publishes ordinary notification text but drops managed execution and approval events', async () => {
    const listeners = new Map<string, (event: any) => void>()
    const capture = (name: string) => (listener: (event: any) => void) => {
      listeners.set(name, listener)
      return { dispose: () => listeners.delete(name) }
    }
    const publish = vi.fn().mockResolvedValue(undefined)
    const publishTaskResult = vi.fn().mockResolvedValue(undefined)
    const deliverConversationNotification = vi.fn()
    const originalGet = application.getContainer().get.bind(application.getContainer())
    vi.spyOn(application, 'get').mockImplementation(((name: string) => {
      if (name === 'AiStreamManager')
        return {
          onConversationCompleted: capture('completion'),
          onConversationUnsuccessful: capture('failure'),
          onApprovalRequested: capture('approval')
        }
      if (name === 'AgentSessionRuntimeService') return { onApprovalRequested: capture('runtime-approval') }
      if (name === 'NotificationService') return { publish, publishTaskResult, deliverConversationNotification }
      return originalGet(name as never)
    }) as typeof application.get)
    const service = new ConversationNotificationService()
    await service._doInit()
    try {
      const emit = (name: string, sessionId: string, extra = {}) =>
        listeners.get(name)!({
          topicId: buildAgentSessionTopicId(sessionId),
          turnId: 'turn',
          responseText: marker.internal,
          ...extra
        })
      const work = startWork()
      for (const sessionId of ['coordinator', 'worker', 'ordinary']) {
        emit('completion', sessionId)
        emit('failure', sessionId)
        emit('approval', sessionId)
        emit('runtime-approval', sessionId)
      }
      const result = finishWork(work)
      emit('failure', 'ordinary', { messageId: result.id })
      expect(publish).not.toHaveBeenCalled()
      expect(publishTaskResult).not.toHaveBeenCalled()
      expect(deliverConversationNotification).not.toHaveBeenCalled()
      emit('completion', 'ordinary', { responseText: 'Ordinary completed reply.' })
      expect(publish).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: 'Existing chat\nOrdinary completed reply.' }),
        { source: 'assistant', completion: true }
      )
    } finally {
      await service._doStop()
    }
  })
})
