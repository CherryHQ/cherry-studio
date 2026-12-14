import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AbsoluteFilePath } from '@shared/types/file'

import { type ChatRecordCandidate, collectChatRecords, stageChatRecords } from '../chatRecordCollector'

vi.mock('@data/services/AgentSessionMessageService', () => ({
  agentSessionMessageService: { getSessionMessage: vi.fn(), listLiveCreatedInRangeMetadataPage: vi.fn() }
}))
vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: { getById: vi.fn() }
}))

const agentSession = {
  id: 'session-1',
  agentId: 'agent-1',
  name: 'Agent session',
  isNameManuallyEdited: false,
  workspaceId: 'workspace-1',
  workspace: { id: 'workspace-1', type: 'managed', path: '/workspace' },
  orderKey: 'a0',
  lastActivityAt: '2026-08-25T00:02:00.000Z',
  createdAt: '2026-08-24T00:00:00.000Z',
  updatedAt: '2026-08-25T00:02:00.000Z'
}

const agentMessages = [
  {
    id: 'agent-message-new',
    sessionId: agentSession.id,
    role: 'user',
    data: {
      parts: [
        { type: 'text', text: '你好🙂' },
        { type: 'file', fileEntryId: 'attachment-id' }
      ]
    },
    searchableText: '你好🙂',
    status: 'success',
    modelId: null,
    messageSnapshot: null,
    stats: null,
    runtimeResumeToken: null,
    delivery: null,
    createdAt: '2026-08-25T00:02:00.000Z',
    updatedAt: '2026-08-25T00:02:00.000Z'
  },
  {
    id: 'agent-message-old',
    sessionId: agentSession.id,
    role: 'assistant',
    data: { parts: [{ type: 'text', text: 'agent reply' }] },
    searchableText: 'agent reply',
    status: 'success',
    modelId: 'provider::model',
    messageSnapshot: null,
    stats: null,
    runtimeResumeToken: 'runtime-resume-token',
    delivery: { status: 'accepted', turnRef: 'turn-1' },
    createdAt: '2026-08-25T00:00:00.000Z',
    updatedAt: '2026-08-25T00:00:00.000Z'
  }
]

const agentMessageMetadata = agentMessages.map((message) => ({
  createdAt: message.createdAt,
  entityJsonBytes: Buffer.byteLength(JSON.stringify(message), 'utf8'),
  id: message.id,
  sessionId: message.sessionId
}))

function jsonlBytes(...entities: unknown[]): number {
  return entities.reduce<number>((bytes, entity) => bytes + Buffer.byteLength(`${JSON.stringify(entity)}\n`, 'utf8'), 0)
}

describe('chat record collection', () => {
  let tempRoot: AbsoluteFilePath

  async function collectCandidates(collection: ReturnType<typeof collectChatRecords>) {
    const candidates: ChatRecordCandidate[] = []
    for await (const candidate of collection.candidates) candidates.push(candidate)
    return candidates
  }

  beforeEach(async () => {
    tempRoot = (await mkdtemp(path.join(tmpdir(), 'diagnostic-chat-records-'))) as AbsoluteFilePath
    vi.mocked(agentSessionMessageService.listLiveCreatedInRangeMetadataPage).mockReturnValue({
      items: agentMessageMetadata,
      nextCursor: undefined
    })
    vi.mocked(agentSessionMessageService.getSessionMessage).mockImplementation(
      (_sessionId, id) => agentMessages.find((message) => message.id === id) as never
    )
    vi.mocked(agentSessionService.getById).mockReturnValue(agentSession as never)
  })

  afterEach(async () => {
    await rm(tempRoot, { recursive: true, force: true })
    vi.clearAllMocks()
  })

  it('collects metadata without message bodies and hydrates only while staging UTF-8 JSONL', async () => {
    const collection = collectChatRecords({ fromMs: 1_000, toMs: 2_000 })
    const candidates = await collectCandidates(collection)
    const expectedBytes = jsonlBytes(agentSession, ...agentMessages)

    expect(candidates).toHaveLength(2)
    expect(candidates[0]).toMatchObject({
      messageRecord: {
        archiveName: 'chats/agent-session-messages.jsonl',
        key: 'agent-session-message:agent-message-new'
      },
      source: 'agent-session'
    })
    expect(agentSessionMessageService.getSessionMessage).not.toHaveBeenCalled()

    const result = await stageChatRecords(candidates, tempRoot, 1024 * 1024)
    const staged = result.sources

    expect(staged).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          archiveName: 'chats/agent-sessions.jsonl',
          kind: 'chatRecords',
          malformedLineCount: 0
        }),
        expect.objectContaining({
          archiveName: 'chats/agent-session-messages.jsonl',
          kind: 'chatRecords',
          malformedLineCount: 0
        })
      ])
    )
    expect(staged).toHaveLength(2)
    expect(result.included).toEqual({ bytes: expectedBytes, messageCount: 2, recordCount: 3 })
    expect(result.observedByteDelta).toBe(0)
    expect(result.warnings).toEqual(new Set())
    expect(agentSessionMessageService.getSessionMessage).toHaveBeenCalledTimes(2)
    expect(await readdir(path.join(tempRoot, 'chats'))).toEqual([
      'agent-session-messages.jsonl',
      'agent-sessions.jsonl'
    ])

    const stagedSessionLines = (await readFile(path.join(tempRoot, 'chats/agent-sessions.jsonl'), 'utf8'))
      .trim()
      .split('\n')
    const stagedMessageLines = (await readFile(path.join(tempRoot, 'chats/agent-session-messages.jsonl'), 'utf8'))
      .trim()
      .split('\n')
    expect(stagedSessionLines.map((line) => JSON.parse(line))).toEqual([agentSession])
    expect(stagedMessageLines.map((line) => JSON.parse(line))).toEqual(agentMessages)
    expect(staged.map((source) => source.bytes)).toEqual(
      await Promise.all(staged.map(async (source) => (await readFile(source.path)).length))
    )
  })

  it('loads later pages on demand while keeping newest-first order', async () => {
    vi.mocked(agentSessionMessageService.listLiveCreatedInRangeMetadataPage)
      .mockReturnValueOnce({ items: [agentMessageMetadata[0]], nextCursor: 'agent-next' })
      .mockReturnValueOnce({ items: [agentMessageMetadata[1]], nextCursor: undefined })

    const iterator = collectChatRecords({ fromMs: 1_000, toMs: 2_000 }).candidates[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toMatchObject({
      value: { id: 'agent-session-message:agent-message-new' }
    })
    expect(agentSessionMessageService.listLiveCreatedInRangeMetadataPage).toHaveBeenCalledTimes(1)
    await expect(iterator.next()).resolves.toMatchObject({
      value: { id: 'agent-session-message:agent-message-old' }
    })
    expect(agentSessionMessageService.listLiveCreatedInRangeMetadataPage).toHaveBeenNthCalledWith(2, {
      fromMs: 1_000,
      toMs: 2_000,
      cursor: 'agent-next',
      limit: expect.any(Number)
    })
  })

  it('records source_unreadable when the agent session message source cannot be read', async () => {
    vi.mocked(agentSessionMessageService.listLiveCreatedInRangeMetadataPage).mockImplementation(() => {
      throw new Error('agent session messages unavailable')
    })

    const collection = collectChatRecords({ fromMs: 1_000, toMs: 2_000 })
    const candidates = await collectCandidates(collection)

    expect(collection.warnings).toEqual(new Set(['source_unreadable']))
    expect(candidates).toEqual([])
  })

  it('accepts both prefixed agent-session topics and bare session ids when filtering', async () => {
    await collectCandidates(collectChatRecords({ fromMs: 1_000, toMs: 2_000 }, 'agent-session:session-1'))
    expect(agentSessionMessageService.listLiveCreatedInRangeMetadataPage).toHaveBeenLastCalledWith({
      fromMs: 1_000,
      toMs: 2_000,
      sessionId: 'session-1',
      cursor: undefined,
      limit: expect.any(Number)
    })

    await collectCandidates(collectChatRecords({ fromMs: 1_000, toMs: 2_000 }, 'session-2'))
    expect(agentSessionMessageService.listLiveCreatedInRangeMetadataPage).toHaveBeenLastCalledWith({
      fromMs: 1_000,
      toMs: 2_000,
      sessionId: 'session-2',
      cursor: undefined,
      limit: expect.any(Number)
    })
  })

  it('continues collecting agent session candidates after a session is deleted', async () => {
    const readableSession = { ...agentSession, id: 'session-readable' }
    const messages = [
      { ...agentMessages[0], id: 'agent-message-missing-session', sessionId: 'session-missing' },
      { ...agentMessages[1], id: 'agent-message-readable-session', sessionId: readableSession.id }
    ]
    vi.mocked(agentSessionMessageService.listLiveCreatedInRangeMetadataPage).mockReturnValue({
      items: messages.map((message) => ({
        createdAt: message.createdAt,
        entityJsonBytes: Buffer.byteLength(JSON.stringify(message), 'utf8'),
        id: message.id,
        sessionId: message.sessionId
      })),
      nextCursor: undefined
    })
    vi.mocked(agentSessionService.getById).mockImplementation((id) => {
      if (id === 'session-missing') throw DataApiErrorFactory.notFound('AgentSession', id)
      return readableSession as never
    })

    const collection = collectChatRecords({ fromMs: 1_000, toMs: 2_000 })
    const candidates = await collectCandidates(collection)

    expect(candidates.map((candidate) => candidate.id)).toEqual([
      'agent-session-message:agent-message-readable-session'
    ])
    expect(collection.warnings).toEqual(new Set(['source_changed']))
  })

  it('rechecks actual bytes and omits a changed candidate that exceeds the staging budget', async () => {
    vi.mocked(agentSessionMessageService.listLiveCreatedInRangeMetadataPage).mockReturnValue({
      items: [{ ...agentMessageMetadata[0], entityJsonBytes: 1 }],
      nextCursor: undefined
    })

    const candidates = await collectCandidates(collectChatRecords({ fromMs: 1_000, toMs: 2_000 }))
    vi.mocked(agentSessionService.getById).mockClear()
    vi.mocked(agentSessionService.getById).mockImplementation(() => {
      throw new Error('oversize message must be rejected before context hydration')
    })
    const projectedBytes = candidates[0].contextRecord.bytes + candidates[0].messageRecord.bytes
    const result = await stageChatRecords(candidates, tempRoot, projectedBytes)
    const actualMessageBytes = Buffer.byteLength(`${JSON.stringify(agentMessages[0])}\n`, 'utf8')

    expect(result.sources).toEqual([])
    expect(result.included).toEqual({ bytes: 0, messageCount: 0, recordCount: 0 })
    expect(result.observedByteDelta).toBe(actualMessageBytes - candidates[0].messageRecord.bytes)
    expect(result.warnings).toEqual(new Set(['size_limit_reached', 'source_changed']))
    expect(agentSessionService.getById).not.toHaveBeenCalled()
  })

  it('includes a shared context when an earlier candidate was skipped after hydration', async () => {
    const changedNewMessage = {
      ...agentMessages[0],
      data: { parts: [{ type: 'text', text: 'x'.repeat(1024) }] }
    }
    vi.mocked(agentSessionMessageService.getSessionMessage).mockImplementation(
      (_sessionId, id) => (id === changedNewMessage.id ? changedNewMessage : agentMessages[1]) as never
    )

    const candidates = await collectCandidates(collectChatRecords({ fromMs: 1_000, toMs: 2_000 }))
    const expectedMessageLine = `${JSON.stringify(agentMessages[1])}\n`
    const expectedSessionLine = `${JSON.stringify(agentSession)}\n`
    const result = await stageChatRecords(
      candidates,
      tempRoot,
      Buffer.byteLength(expectedMessageLine + expectedSessionLine, 'utf8')
    )

    expect(await readFile(path.join(tempRoot, 'chats/agent-session-messages.jsonl'), 'utf8')).toBe(expectedMessageLine)
    expect(await readFile(path.join(tempRoot, 'chats/agent-sessions.jsonl'), 'utf8')).toBe(expectedSessionLine)
    expect(result.included).toEqual({
      bytes: Buffer.byteLength(expectedMessageLine + expectedSessionLine, 'utf8'),
      messageCount: 1,
      recordCount: 2
    })
    expect(result.warnings).toEqual(new Set(['size_limit_reached', 'source_changed']))
  })
})
