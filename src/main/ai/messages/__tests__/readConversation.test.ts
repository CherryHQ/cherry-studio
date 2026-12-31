import { setupTestDatabase } from '@test-helpers/db'
import { MockMainFileManagerExport } from '@test-mocks/main/FileManager'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { temporaryChatService } from '@data/services/TemporaryChatService'

import { findPersistedToolOutput } from '../persistedToolOutput'
import { readConversation } from '../readConversation'

const fileManager = MockMainFileManagerExport.fileManager as unknown as {
  read: ReturnType<typeof vi.fn>
}

function persistedToolData(fileEntryId: string) {
  return {
    parts: [
      {
        type: 'tool-run_cmd',
        toolCallId: 'call-1',
        state: 'output-available',
        input: {},
        output: {
          $persistedToolOutput: {
            fileEntryId,
            vfsFilename: 'vfs_0123456789abcdef.txt',
            head: 'head excerpt',
            tail: 'tail excerpt',
            totalChars: 200_000,
            totalLines: 5_000,
            shape: 'text'
          }
        }
      }
    ]
  } as never
}

type AgentReadResult = Extract<ReturnType<typeof readConversation>, { source: 'agent'; messages: unknown[] }>

function agentPageOf(result: ReturnType<typeof readConversation>): AgentReadResult {
  if (result.source !== 'agent' || !('messages' in result)) throw new Error('Expected an Agent conversation page')
  return result
}

describe('readConversation', () => {
  const dbh = setupTestDatabase()
  let temporaryTopicId: string | undefined

  beforeEach(() => {
    temporaryTopicId = undefined
    fileManager.read = vi.fn()
  })

  afterEach(() => {
    if (temporaryTopicId && temporaryChatService.hasTopic(temporaryTopicId))
      temporaryChatService.deleteTopic(temporaryTopicId)
  })

  it('reads Agent Session pages, exact messages, and temporary conversations by session_id', () => {
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-read-test',
        type: 'claude-code',
        name: 'Reader',
        instructions: '',
        orderKey: 'read-agent'
      })
      .run()
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/cherry-read-conversation')
    const session = agentSessionService.create({
      agentId: 'agent-read-test',
      name: 'Agent history',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const [firstMessage, secondMessage] = dbh.db.transaction((tx) =>
      agentSessionMessageService.saveMessagesTx(tx, {
        sessionId: session.id,
        messages: [
          {
            id: '00000000-0000-7000-8000-000000000001',
            role: 'user',
            data: { parts: [{ type: 'text', text: 'first agent message' }] },
            status: 'success'
          },
          {
            id: '00000000-0000-7000-8000-000000000002',
            role: 'assistant',
            data: { parts: [{ type: 'text', text: 'second agent message' }] },
            status: 'success'
          }
        ]
      })
    )
    const page = agentPageOf(readConversation({ sessionId: session.id, limit: 1 }))
    expect(page.sessionName).toBe('Agent history')
    expect(page.messages).toHaveLength(1)
    expect(page.nextCursor).toBeDefined()
    expect(page.messages[0].id).toBe(secondMessage.id)

    const olderPage = agentPageOf(readConversation({ sessionId: session.id, cursor: page.nextCursor, limit: 1 }))
    expect(olderPage.messages.map((item) => item.id)).toEqual([firstMessage.id])

    const agentResult = readConversation({ sessionId: session.id, messageId: firstMessage.id })
    expect(agentResult).toMatchObject({
      source: 'agent',
      sessionName: 'Agent history',
      message: { id: firstMessage.id, sessionId: session.id }
    })

    const temporary = temporaryChatService.createTopic({ name: 'temporary' })
    temporaryTopicId = temporary.id
    const temporaryMessage = temporaryChatService.appendMessage(temporary.id, {
      role: 'user',
      data: { parts: [{ type: 'text', text: 'temporary message' }] },
      status: 'success'
    })
    const temporaryResult = readConversation({ sessionId: temporary.id })
    expect(temporaryResult).toMatchObject({
      source: 'temporary',
      messages: [{ id: temporaryMessage.id, role: 'user' }]
    })

    expect(() => readConversation({ sessionId: 'temporary-that-was-never-created' })).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' })
    )

    const deletedTemporary = temporaryChatService.createTopic({ name: 'deleted temporary' })
    temporaryChatService.deleteTopic(deletedTemporary.id)
    expect(() => readConversation({ sessionId: deletedTemporary.id })).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' })
    )
  })

  // AC14: catches the reader hiding background sessions, which leaves a failed scheduled run unreadable.
  it('reads a retained scheduled run session', () => {
    dbh.db
      .insert(agentTable)
      .values({ id: 'agent-run-reader', type: 'claude-code', name: 'Runner', instructions: '', orderKey: 'run-agent' })
      .run()
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/cherry-read-run-session')
    const task = jobScheduleService.create({
      type: 'agent.task',
      name: 'nightly',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {
        agentId: 'agent-run-reader',
        prompt: 'Do it',
        timeoutMinutes: 2,
        workspace: { type: 'system' }
      },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    const runSession = agentSessionService.create(
      { agentId: 'agent-run-reader', name: 'Run', workspace: { type: 'user', workspaceId: workspace.id } },
      'background',
      task.id
    )
    const [message] = dbh.db.transaction((tx) =>
      agentSessionMessageService.saveMessagesTx(tx, {
        sessionId: runSession.id,
        messages: [
          {
            id: crypto.randomUUID(),
            role: 'assistant',
            data: { parts: [{ type: 'text', text: 'run failed halfway' }] },
            status: 'error'
          }
        ]
      })
    )

    expect(readConversation({ sessionId: runSession.id })).toMatchObject({
      source: 'agent',
      sessionName: 'Run',
      messages: [{ id: message.id, sessionId: runSession.id }]
    })
  })

  it('rejects missing, ambiguous, cross-session, and source-incompatible reads', () => {
    expect(() => readConversation({ sessionId: 'missing-session' })).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' })
    )

    const temporary = temporaryChatService.createTopic({ name: 'ambiguous conversation' })
    temporaryTopicId = temporary.id
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-ambiguous',
        type: 'claude-code',
        name: 'Ambiguous Agent',
        instructions: '',
        orderKey: 'ambiguous-agent'
      })
      .run()
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/cherry-ambiguous-conversation')
    dbh.db.transaction((tx) => {
      agentSessionService.createTx(tx, temporary.id, {
        agentId: 'agent-ambiguous',
        name: 'Ambiguous session',
        workspace: { type: 'user', workspaceId: workspace.id }
      })
    })

    expect(() => readConversation({ sessionId: temporary.id })).toThrowError(
      expect.objectContaining({ code: 'AMBIGUOUS' })
    )

    const validSession = agentSessionService.create({
      agentId: 'agent-ambiguous',
      name: 'Valid session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const otherSession = agentSessionService.create({
      agentId: 'agent-ambiguous',
      name: 'Other session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const [otherMessage] = dbh.db.transaction((tx) =>
      agentSessionMessageService.saveMessagesTx(tx, {
        sessionId: otherSession.id,
        messages: [
          {
            id: crypto.randomUUID(),
            role: 'user',
            data: { parts: [{ type: 'text', text: 'belongs elsewhere' }] },
            status: 'success'
          }
        ]
      })
    )

    expect(() => readConversation({ sessionId: validSession.id, messageId: 'missing', limit: 1 })).toThrowError(
      expect.objectContaining({ code: 'INVALID_PARAMS' })
    )
    expect(() => readConversation({ sessionId: validSession.id, messageId: otherMessage.id })).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' })
    )

    const tempOnly = temporaryChatService.createTopic({ name: 'temp params check' })
    try {
      expect(() => readConversation({ sessionId: tempOnly.id, limit: 1 })).toThrowError(
        expect.objectContaining({ code: 'INVALID_PARAMS' })
      )
      expect(() => readConversation({ sessionId: tempOnly.id, messageId: 'm1' })).toThrowError(
        expect.objectContaining({ code: 'INVALID_PARAMS' })
      )
    } finally {
      temporaryChatService.deleteTopic(tempOnly.id)
    }
  })

  it('restores a persisted Agent Session tool result and degrades to its excerpt when the blob is gone', async () => {
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-prefixed-read',
        type: 'claude-code',
        name: 'Prefixed Reader',
        instructions: '',
        orderKey: 'prefixed-read'
      })
      .run()
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/cherry-prefixed-read')
    const session = agentSessionService.create({
      agentId: 'agent-prefixed-read',
      name: 'Prefixed history',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    const fileId = '019606a0-0000-7000-8000-00000000f103'
    const now = Date.now()
    dbh.db
      .insert(fileEntryTable)
      .values({
        id: fileId,
        origin: 'internal',
        name: 'vfs_0123456789abcdef',
        ext: 'txt',
        size: 12,
        cleanupPolicy: 'delete_when_unreferenced',
        createdAt: now,
        updatedAt: now
      })
      .run()
    const [message, missingBlobMessage] = dbh.db.transaction((tx) =>
      agentSessionMessageService.saveMessagesTx(tx, {
        sessionId: session.id,
        messages: [
          { id: crypto.randomUUID(), role: 'assistant', data: persistedToolData(fileId), status: 'success' },
          {
            id: crypto.randomUUID(),
            role: 'assistant',
            data: persistedToolData('019606a0-0000-7000-8000-00000000f104'),
            status: 'success'
          }
        ]
      })
    )
    fileManager.read.mockResolvedValue({ content: 'full persisted output' })

    await expect(findPersistedToolOutput(`agent-session:${session.id}`, message.id, 'call-1')).resolves.toEqual({
      found: true,
      output: 'full persisted output'
    })
    await expect(
      findPersistedToolOutput(`agent-session:${session.id}`, missingBlobMessage.id, 'call-1')
    ).resolves.toMatchObject({
      found: true,
      output: expect.stringContaining('persisted output no longer available')
    })
  })
})
