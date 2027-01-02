import { seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'

import { agentSessionTable } from '@data/db/schemas/agentSession'
import {
  agentSessionMessagePartTable,
  agentSessionMessageTable,
  agentSessionToolOutputTable
} from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { listAgentSessionAttachments } from '@main/ai/messages/agentSessionAttachments'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { CursorPaginationResponse } from '@shared/data/api/types'
import type { CherryMessagePart } from '@shared/data/types/message'

import { agentSessionMessageHandlers } from '../agentSessionMessages'

describe('agentSessionMessageHandlers list with real storage', () => {
  const dbh = setupTestDatabase()
  const sessionId = 'session-1'
  const historicalHeads = new Map<string, string>()

  beforeEach(() => {
    historicalHeads.clear()
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace-1', name: 'Workspace', path: '/workspace', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, workspaceId: 'workspace-1', name: 'Session', orderKey: 'a0' })
      .run()
  })

  function insert(id: string, role: 'assistant' | 'user', parts: CherryMessagePart[], createdAt: number) {
    dbh.db
      .insert(agentSessionMessageTable)
      .values({
        id,
        sessionId,
        parentId: historicalHeads.get(sessionId) ?? seedSessionRoot(dbh.db, sessionId),
        role,
        data: {},
        status: 'success',
        createdAt,
        updatedAt: createdAt
      })
      .run()
    dbh.db
      .insert(agentSessionMessagePartTable)
      .values(parts.map((payload, seq) => ({ messageId: id, sessionId, seq, payload, type: payload.type })))
      .run()
    historicalHeads.set(sessionId, id)
    dbh.db.update(agentSessionTable).set({ activeNodeId: id }).where(eq(agentSessionTable.id, sessionId)).run()
  }

  function storedParts(id: string) {
    return dbh.db
      .select()
      .from(agentSessionMessagePartTable)
      .where(eq(agentSessionMessagePartTable.messageId, id))
      .orderBy(agentSessionMessagePartTable.seq)
      .all()
      .map((row) => row.payload)
  }

  async function list(query?: {
    deferToolOutputs?: boolean
    limit?: number
    cursor?: string
  }): Promise<CursorPaginationResponse<AgentSessionMessageEntity>> {
    const result = await agentSessionMessageHandlers['/agent-sessions/:sessionId/messages'].GET({
      params: { sessionId },
      query
    })
    if (!('items' in result)) throw new Error('Expected a direct message page')
    return result
  }

  const attachment: CherryMessagePart = {
    type: 'file',
    filename: 'notes.txt',
    mediaType: 'text/plain',
    url: 'file:///notes.txt',
    providerMetadata: { cherry: { fileEntryId: 'notes' } }
  }

  it.each([false, true])('walks every budget-limited page with deferToolOutputs=%s', async (deferToolOutputs) => {
    const ids: string[] = []
    const output = 'x'.repeat((deferToolOutputs ? 30 : 200) * 1024)
    for (let i = 0; i < (deferToolOutputs ? 6 : 100); i++) {
      if (!deferToolOutputs) {
        insert('u' + i, 'user', i ? [{ type: 'text', text: 'read' }] : [attachment], 2 * i + 1)
        ids.push('u' + i)
      }
      const id = 'a' + i
      const parts = Array.from(
        { length: deferToolOutputs ? 100 : 1 },
        (_, j): CherryMessagePart => ({
          type: 'dynamic-tool',
          toolName: 'Read',
          toolCallId: 'call' + j,
          state: 'output-available',
          input: {},
          output: deferToolOutputs
            ? output
            : { $deferredToolResult: { topicId: 'agent-session:' + sessionId, messageId: id, toolCallId: 'call0' } }
        })
      )
      insert(id, 'assistant', parts, 2 * i + 2)
      if (!deferToolOutputs)
        dbh.db
          .insert(agentSessionToolOutputTable)
          .values({ sessionId, messageId: id, toolCallId: 'call0', output })
          .run()
      ids.push(id)
    }
    const seen: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const page = await list({ limit: deferToolOutputs ? 50 : 200, deferToolOutputs, cursor })
      expect(page.items.length).toBeGreaterThan(0)
      let bytes = 0
      for (const item of page.items) {
        seen.push(item.id)
        bytes += Buffer.byteLength(JSON.stringify(item))
        if (item.role === 'assistant') {
          expect(item.data.parts).toHaveLength(deferToolOutputs ? 100 : 1)
          for (const part of item.data.parts ?? []) expect('output' in part && part.output === output).toBe(true)
        }
      }
      expect(bytes).toBeLessThanOrEqual(16 * 1024 * 1024)
      expect(seen.length).toBeLessThanOrEqual(ids.length)
      cursor = page.nextCursor
      pages++
    } while (cursor)
    expect(pages).toBeGreaterThan(1)
    expect(seen).toEqual(ids.reverse())
  })

  it('finds an older attachment across inline tool output pages', () => {
    insert('file', 'user', [attachment], 1)
    for (let i = 0; i < 6; i++)
      insert(
        'a' + i,
        'assistant',
        Array.from({ length: 100 }, (_, j) => ({
          type: 'dynamic-tool',
          toolName: 'Read',
          toolCallId: 'call' + j,
          state: 'output-available',
          input: {},
          output: 'x'.repeat(30 * 1024)
        })),
        i + 2
      )
    const ref = { topicId: 'agent-session:' + sessionId, messageId: 'archive', toolCallId: 'read' }
    insert(
      'archive',
      'assistant',
      [
        {
          type: 'dynamic-tool',
          toolName: 'Read',
          toolCallId: 'read',
          state: 'output-available',
          input: {},
          output: { $deferredToolResult: ref }
        }
      ],
      8
    )
    dbh.db
      .insert(agentSessionToolOutputTable)
      .values({ messageId: ref.messageId, toolCallId: ref.toolCallId, sessionId, output: 'x'.repeat(17 * 1024 * 1024) })
      .run()
    expect(listAgentSessionAttachments(sessionId)).toMatchObject([{ fileEntryId: 'notes', displayName: 'notes.txt' }])
  })

  it('replaces an oversized assistant tool output with a reference, leaving the stored data alone', async () => {
    const output = { content: 'x'.repeat(64 * 1024) }
    const parts: CherryMessagePart[] = [
      { type: 'text', text: 'answer' },
      {
        type: 'dynamic-tool',
        toolName: 'probe',
        toolCallId: 'tool-call-1',
        state: 'output-available',
        input: {},
        output
      }
    ]
    const userParts: CherryMessagePart[] = [
      {
        type: 'dynamic-tool',
        toolName: 'probe',
        toolCallId: 'user-tool',
        state: 'output-available',
        input: {},
        output
      }
    ]
    insert('user-message', 'user', userParts, 100)
    insert('assistant-message', 'assistant', parts, 200)
    const result = await list({ deferToolOutputs: true })
    expect(result.items.map((m) => m.id)).toEqual(['assistant-message', 'user-message'])
    expect(result.items[0].data.parts).toEqual([
      { type: 'text', text: 'answer' },
      {
        type: 'dynamic-tool',
        toolName: 'probe',
        toolCallId: 'tool-call-1',
        state: 'output-available',
        input: {},
        output: {
          $deferredToolResult: {
            topicId: 'agent-session:session-1',
            messageId: 'assistant-message',
            partId: result.items[0].partIds![1],
            toolCallId: 'tool-call-1'
          }
        }
      }
    ])
    expect(result.items[1].data.parts).toEqual(userParts)
    expect(storedParts('assistant-message')).toEqual(parts)
    expect(result.nextCursor).toBeUndefined()
  })

  it('leaves a small tool output inline so no round trip is needed to render it', async () => {
    const parts: CherryMessagePart[] = [
      {
        type: 'dynamic-tool',
        toolName: 'probe',
        toolCallId: 'tool-call-1',
        state: 'output-available',
        input: {},
        output: { a: 1 }
      }
    ]
    insert('assistant-message', 'assistant', parts, 200)
    const result = await list({ deferToolOutputs: true })
    expect(result.items).toMatchObject([
      { id: 'assistant-message', sessionId, role: 'assistant', status: 'success', data: { parts } }
    ])
    expect(result.nextCursor).toBeUndefined()
  })

  it.each([undefined, false])(
    'returns stored tool outputs verbatim with deferToolOutputs=%s',
    async (deferToolOutputs) => {
      const parts: CherryMessagePart[] = [
        {
          type: 'dynamic-tool',
          toolName: 'probe',
          toolCallId: 'tool-call-1',
          state: 'output-available',
          input: {},
          output: { content: 'x'.repeat(64 * 1024) }
        }
      ]
      insert('assistant-message', 'assistant', parts, 200)
      const result = await list(deferToolOutputs === undefined ? undefined : { deferToolOutputs })
      expect(result.items).toMatchObject([{ id: 'assistant-message', data: { parts } }])
      expect(result.nextCursor).toBeUndefined()
      expect(storedParts('assistant-message')).toEqual(parts)
    }
  )

  it('keeps the same nextCursor for projected and default reads', async () => {
    for (let i = 0; i < 4; i++)
      insert(
        `message-${i}`,
        'assistant',
        [
          {
            type: 'dynamic-tool',
            toolName: 'probe',
            toolCallId: `call-${i}`,
            state: 'output-available',
            input: {},
            output: 'x'.repeat(64 * 1024)
          }
        ],
        100
      )
    const original = await list({ limit: 2 })
    const projected = await list({ limit: 2, deferToolOutputs: true })
    expect(projected.items.map((m) => m.id)).toEqual(original.items.map((m) => m.id))
    expect(projected.nextCursor).toBe('100:message-2')
    expect(projected.nextCursor).toBe(original.nextCursor)
    expect(
      (await list({ limit: 2, cursor: projected.nextCursor, deferToolOutputs: true })).items.map((m) => m.id)
    ).toEqual(['message-1', 'message-0'])
  })

  it.each(['background', 'archived'])('does not expose messages from a %s session', async (scope) => {
    insert('private-message', 'assistant', [{ type: 'text', text: 'private' }], 100)
    dbh.db
      .update(agentSessionTable)
      .set(scope === 'background' ? { type: 'background' } : { deletedAt: 100 })
      .where(eq(agentSessionTable.id, sessionId))
      .run()
    for (const deferToolOutputs of [undefined, false, true]) {
      await expect(list({ deferToolOutputs })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    }
    expect(storedParts('private-message')).toEqual([{ type: 'text', text: 'private' }])
  })
})
