import {
  type AgentSessionMessageFixture,
  insertAgentSessionMessages,
  linkSessionMessageChain,
  setupTestDatabase
} from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable as sessions } from '@data/db/schemas/agentSession'
import {
  agentSessionMessagePartTable as messageParts,
  agentSessionMessageTable as messages,
  agentSessionToolOutputTable as toolOutputs
} from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { AgentSessionMessageTreeSeeder } from '@data/db/seeding/seeders/AgentSessionMessageTreeSeeder'
import { agentSessionMessageService as service } from '@data/services/AgentSessionMessageService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode'
import { LocalInvariantError } from '@main/utils/LocalInvariantError'
import { asMessagePartId, MessagePartBody } from '@main/utils/MessagePartBody'
import { isDeferredToolOutput } from '@shared/ai/transport'
import { ErrorCode } from '@shared/data/api/errors'
import type { CherryMessagePart } from '@shared/data/types/message'

// Catch lost branches, orphaned descendants, and output retargeted by a later UI selection.
describe('Agent message tree', () => {
  const dbh = setupTestDatabase()
  const sessionId = 'session'

  beforeEach(() => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'work', name: 'Work', path: '/work', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db.insert(sessions).values({ id: sessionId, name: 'Archive', workspaceId: 'work', orderKey: 'a0' }).run()
  })

  function append(text: string, parentId?: string) {
    return service.saveMessage({
      sessionId,
      parentId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
    })
  }

  function visibleIds() {
    return service
      .listSessionMessages(sessionId)
      .items.toReversed()
      .map((row) => row.id)
  }

  function seedTurns(replies: CherryMessagePart[][]) {
    const rows: AgentSessionMessageFixture[] = []
    for (const parts of replies) {
      const createdAt = 100 + rows.length * 10
      rows.push(
        {
          id: crypto.randomUUID(),
          sessionId,
          role: 'user',
          status: 'success',
          createdAt,
          data: { parts: [{ type: 'text', text: 'Continue' }] }
        },
        {
          id: crypto.randomUUID(),
          sessionId,
          role: 'assistant',
          status: 'success',
          createdAt: createdAt + 10,
          data: { parts }
        }
      )
    }
    insertAgentSessionMessages(dbh.db, rows)
    const ids = rows.map((row) => row.id!)
    linkSessionMessageChain(dbh.db, sessionId, ids)
    return ids
  }

  function tool(toolName: string, toolCallId: string, input: Record<string, unknown>, output: unknown) {
    return { type: 'dynamic-tool' as const, toolName, toolCallId, state: 'output-available' as const, input, output }
  }

  function createTask(subject: string) {
    return tool('TaskCreate', 'create-12', { subject }, `Task #12 created successfully: ${subject}`)
  }

  const completeTask = tool(
    'TaskUpdate',
    'complete-12',
    { taskId: '12', status: 'completed' },
    'Updated task #12 status'
  )

  function plans(message: ReturnType<typeof service.getSessionMessage>) {
    return message.data.parts?.filter((part) => part.type === 'data-agent-plan')
  }

  it('retains the original task title across 50 and 100 message reads and deferred detail', () => {
    const title = 'MCV Original Task Title'
    const ids = seedTurns([
      [createTask(title)],
      ...Array.from({ length: 26 }, (): CherryMessagePart[] => [{ type: 'text', text: 'Working' }]),
      [completeTask]
    ])
    const messageId = ids.at(-1)!
    const expected = [
      {
        type: 'data-agent-plan',
        id: 'task-plan',
        data: { entries: [{ id: '12', content: title, status: 'completed' }] }
      }
    ]
    for (const deferToolOutputs of [true, false]) {
      const full = service.listSessionMessages(sessionId, { limit: 100, deferToolOutputs })
      expect(full.items).toHaveLength(56)
      expect(full.nextCursor).toBeUndefined()
      expect(full.items[0].id).toBe(messageId)
      expect(plans(full.items[0])).toEqual(expected)

      const page = service.listSessionMessages(sessionId, { limit: 50, deferToolOutputs })
      expect(page.items).toHaveLength(50)
      expect(page.nextCursor).toBeTruthy()
      expect(page.items[0].id).toBe(messageId)
      expect(plans(page.items[0])).toEqual(expected)
    }
    const reload = service.listSessionMessages(sessionId, { limit: 50, deferToolOutputs: true })
    expect(plans(reload.items[0])).toEqual(expected)
    expect(plans(service.getSessionMessage(sessionId, messageId, { deferToolOutputs: true }))).toEqual(expected)
    const anchored = service.listSessionMessages(sessionId, { messageId, limit: 1, deferToolOutputs: true })
    expect(anchored.items.map((item) => item.id)).toEqual([messageId])
    expect(plans(anchored.items[0])).toEqual(expected)
    expect(plans(service.getSessionMessage(sessionId, messageId))).toEqual([])
  })

  it('replays prior imported tasks in source order when timestamps and IDs put the rename first', () => {
    const rename = tool(
      'TaskUpdate',
      'rename',
      { taskId: '12', subject: 'Renamed', status: 'in_progress' },
      { success: true }
    )
    const parts = [createTask('Initial'), rename, completeTask]
    dbh.db.transaction((tx) => {
      service.importMessagesTx(
        tx,
        sessionId,
        parts.map((part, sourceOrder) => ({
          id: ['z-create', 'a-rename', 'complete'][sourceOrder],
          role: 'assistant',
          status: 'success',
          data: { parts: [part] },
          createdAt: 300 - sourceOrder * 100,
          updatedAt: 300 - sourceOrder * 100,
          provenance: { source: 'claude-code', sourceOrder }
        }))
      )
    })
    for (const deferToolOutputs of [true, false]) {
      const page = service.listSessionMessages(sessionId, { limit: 1, deferToolOutputs })
      expect(page.items.map((item) => item.id)).toEqual(['complete'])
      expect(plans(page.items[0])).toEqual(completedPlan('Renamed'))
    }
  })

  it('replays canonical tasks and renames without leaking completion into the older cursor page', () => {
    seedTurns([
      [
        {
          ...tool(
            'task_create',
            'create-11',
            { subject: 'Sibling Task' },
            { task: { id: '11', subject: 'Sibling Task' } }
          ),
          callProviderMetadata: {
            cherry: { canonicalTool: { kind: 'task_control', action: 'create', rawName: 'task_create' } }
          }
        },
        createTask('Initial Title')
      ],
      [
        tool(
          'TaskUpdate',
          'rename',
          { taskId: '12', subject: 'Renamed Task Title', status: 'in_progress' },
          'Updated task #12 subject'
        )
      ],
      [completeTask]
    ])
    const sibling = { id: '11', content: 'Sibling Task', status: 'pending' }
    const renamed = { id: '12', content: 'Renamed Task Title', status: 'completed' }
    const page = service.listSessionMessages(sessionId, { limit: 2, deferToolOutputs: true })
    const full = service.listSessionMessages(sessionId, { limit: 100, deferToolOutputs: true })
    expect(plans(page.items[0])).toEqual(plans(full.items[0]))
    expect(plans(page.items[0])).toEqual([
      { type: 'data-agent-plan', id: 'task-plan', data: { entries: [sibling, renamed] } }
    ])
    const older = service.listSessionMessages(sessionId, { limit: 2, cursor: page.nextCursor, deferToolOutputs: true })
    expect(plans(older.items[0])).toEqual([
      { type: 'data-agent-plan', id: 'task-plan', data: { entries: [sibling, { ...renamed, status: 'in_progress' }] } }
    ])
  })

  it('isolates the active branch task title without decoding unrelated lookahead tools', () => {
    const [shared] = seedTurns([
      [createTask('Active Branch Title')],
      [tool('probe', 'unrelated-lookahead', {}, 'ignored')],
      [completeTask]
    ])
    insertAgentSessionMessages(dbh.db, {
      sessionId,
      parentId: shared,
      role: 'assistant',
      status: 'success',
      createdAt: 115,
      data: { parts: [createTask('Sibling Branch Title')] }
    })
    const decode = messageParts.payload.mapFromDriverValue.bind(messageParts.payload)
    const guard = vi.spyOn(messageParts.payload, 'mapFromDriverValue').mockImplementation((raw) => {
      if (typeof raw === 'string' && raw.includes('unrelated-lookahead'))
        throw new Error('Decoded unrelated lookahead tool')
      return decode(raw)
    })
    try {
      const page = service.listSessionMessages(sessionId, { limit: 2, deferToolOutputs: true })
      expect(plans(page.items[0])).toEqual([
        {
          type: 'data-agent-plan',
          id: 'task-plan',
          data: { entries: [{ id: '12', content: 'Active Branch Title', status: 'completed' }] }
        }
      ])
    } finally {
      guard.mockRestore()
    }
  })

  function saveTaskHistory(first: CherryMessagePart[], last: CherryMessagePart[]) {
    let createdAt = 100
    function save(role: 'user' | 'assistant', parts: CherryMessagePart[]) {
      const id = crypto.randomUUID()
      service.saveMessage({ sessionId, message: { id, role, status: 'success', data: { parts } } })
      dbh.db.update(messages).set({ createdAt: createdAt++ }).where(eq(messages.id, id)).run()
      return id
    }
    const prompt: CherryMessagePart[] = [{ type: 'text', text: 'Continue' }]
    save('user', prompt)
    const firstId = save('assistant', first)
    save('user', prompt)
    save('assistant', [{ type: 'text', text: 'Working' }])
    save('user', prompt)
    return { firstId, lastId: save('assistant', last) }
  }

  function expectDeferred(part: CherryMessagePart | undefined) {
    expect(part && 'output' in part && isDeferredToolOutput(part.output)).toBe(true)
  }

  function completedPlan(content: string) {
    return [
      { type: 'data-agent-plan', id: 'task-plan', data: { entries: [{ id: '12', content, status: 'completed' }] } }
    ]
  }

  function largeCreation(subject: string) {
    return { ...createTask(subject), output: { task: { id: '12', subject, description: 'y'.repeat(40 * 1024) } } }
  }

  it.each(['no output', 'success', 'archived', 'invalid status', 'input-available'])(
    'preserves TodoWrite across history reads after a no-op TaskUpdate (%s)',
    (mode) => {
      const todo = { content: 'Review deployment checklist', status: 'in_progress' }
      const input = { taskId: '91', ...(mode === 'invalid status' && { status: 'bogus' }) }
      const receipt =
        mode === 'archived' ? { success: true, updatedFields: [], padding: 'x'.repeat(40 * 1024) } : { success: true }
      const update: CherryMessagePart =
        mode === 'input-available'
          ? { type: 'dynamic-tool', toolName: 'TaskUpdate', toolCallId: 'update', state: 'input-available', input }
          : tool('TaskUpdate', 'update', input, mode === 'no output' ? undefined : receipt)
      const { lastId } = saveTaskHistory([tool('TodoWrite', 'write', { todos: [todo] }, 'ok')], [update])
      for (const deferToolOutputs of [false, true]) {
        const { items } = service.listSessionMessages(sessionId, { deferToolOutputs })
        expect(items[0].id).toBe(lastId)
        if (deferToolOutputs && mode === 'archived') expectDeferred(items[0].data.parts?.[0])
        expect(items.flatMap(plans)).toMatchObject([{ data: { entries: [todo] } }])
        const page = service.listSessionMessages(sessionId, { limit: 2, deferToolOutputs })
        expect(page.items[0].id).toBe(lastId)
        expect(plans(page.items[0])).toEqual([])
      }
      expect(plans(service.getSessionMessage(sessionId, lastId, { deferToolOutputs: true }))).toEqual([])
    }
  )

  it.each(['metadata', 'output'])('projects the original creation across pages with archived %s', (trigger) => {
    const title = 'MCV Original Task Title'
    const creation =
      trigger === 'metadata'
        ? { ...createTask(title), resultProviderMetadata: { claude: { blob: 'x'.repeat(40 * 1024) } } }
        : largeCreation(title)
    const { firstId, lastId } = saveTaskHistory([creation], [completeTask])
    const stored = dbh.db.select().from(messageParts).where(eq(messageParts.messageId, firstId)).get()!
    expectDeferred(stored.payload)
    const archive = dbh.db.select().from(toolOutputs).where(eq(toolOutputs.messageId, firstId)).get()
    expect(archive).toMatchObject({
      partId: stored.id,
      toolCallId: creation.toolCallId,
      output:
        'resultProviderMetadata' in creation
          ? { output: creation.output, resultProviderMetadata: creation.resultProviderMetadata }
          : creation.output
    })
    if (trigger === 'metadata') expect(stored.payload).toMatchObject({ output: { archivedProviderMetadata: true } })

    const expected = completedPlan(title)
    for (const deferToolOutputs of [true, false]) {
      for (const limit of [2, 100]) {
        const page = service.listSessionMessages(sessionId, { limit, deferToolOutputs })
        expect(plans(page.items[0])).toEqual(expected)
        if (deferToolOutputs && limit === 100)
          expectDeferred(page.items.find((item) => item.id === firstId)?.data.parts?.[0])
      }
    }
    expect(plans(service.getSessionMessage(sessionId, lastId, { deferToolOutputs: true }))).toEqual(expected)
    const detail = service.getSessionMessage(sessionId, firstId, { deferToolOutputs: true })
    expectDeferred(detail.data.parts?.[0])
    expect(plans(detail)).toEqual([
      { type: 'data-agent-plan', id: 'task-plan', data: { entries: [{ id: '12', content: title, status: 'pending' }] } }
    ])
  })

  it('drops an update-only plan across pages when a later message creates two tasks', () => {
    const { lastId } = saveTaskHistory(
      [tool('TaskUpdate', 'u7', { taskId: '7', status: 'in_progress' }, 'Updated task #7 status')],
      [
        createTask('New Plan Step 1'),
        tool(
          'TaskCreate',
          'create-13',
          { subject: 'New Plan Step 2' },
          'Task #13 created successfully: New Plan Step 2'
        )
      ]
    )
    const expected = [
      {
        type: 'data-agent-plan',
        id: 'task-plan',
        data: {
          entries: [
            { id: '12', content: 'New Plan Step 1', status: 'pending' },
            { id: '13', content: 'New Plan Step 2', status: 'pending' }
          ]
        }
      }
    ]
    for (const deferToolOutputs of [true, false]) {
      for (const limit of [2, 100]) {
        expect(plans(service.listSessionMessages(sessionId, { limit, deferToolOutputs }).items[0])).toEqual(expected)
      }
    }
    expect(plans(service.getSessionMessage(sessionId, lastId, { deferToolOutputs: true }))).toEqual(expected)
  })

  it('reads only the matching task archive, preferring exact identity then legacy fallback', () => {
    const title = 'Scoped Title'
    const { firstId, lastId } = saveTaskHistory(
      [
        tool('Read', 'read', {}, { content: 'UNRELATED_ARCHIVED_SENTINEL' + 'x'.repeat(40 * 1024) }),
        largeCreation(title)
      ],
      [completeTask]
    )
    const archives = dbh.db.select().from(toolOutputs).where(eq(toolOutputs.messageId, firstId)).all()
    expect(archives.map((row) => row.toolCallId).sort()).toEqual(['create-12', 'read'])
    const task = archives.find((row) => row.toolCallId === 'create-12')!
    dbh.db
      .insert(toolOutputs)
      .values({ ...task, partId: '', output: { task: { id: '12', subject: 'Wrong legacy title' } } })
      .run()
    const decode = toolOutputs.output.mapFromDriverValue.bind(toolOutputs.output)
    const guard = vi.spyOn(toolOutputs.output, 'mapFromDriverValue').mockImplementation((raw) => {
      if (typeof raw === 'string' && raw.includes('UNRELATED_ARCHIVED_SENTINEL'))
        throw new Error('Decoded unrelated Read archive')
      return decode(raw)
    })
    function checkReads(content: string) {
      const expected = completedPlan(content)
      for (const options of [
        { limit: 2, deferToolOutputs: false },
        { limit: 2, deferToolOutputs: true },
        { limit: 100, deferToolOutputs: true }
      ]) {
        expect(plans(service.listSessionMessages(sessionId, options).items[0])).toEqual(expected)
      }
      expect(plans(service.getSessionMessage(sessionId, lastId, { deferToolOutputs: true }))).toEqual(expected)
    }
    try {
      checkReads(title)
      dbh.db.delete(toolOutputs).where(eq(toolOutputs.partId, '')).run()
      dbh.db.update(toolOutputs).set({ partId: '' }).where(eq(toolOutputs.partId, task.partId)).run()
      checkReads(title)
      dbh.db.update(toolOutputs).set({ partId: 'other-part' }).where(eq(toolOutputs.partId, '')).run()
      checkReads('12')
    } finally {
      guard.mockRestore()
    }
  })

  it('reads deferred tool outputs for each page without hydrating the lookahead message', () => {
    const ids = Array.from({ length: 52 }, () => crypto.randomUUID())
    const output = { content: 'x'.repeat(128 * 1024) }
    for (let i = 0; i < 52; i++) {
      service.saveMessage({
        sessionId,
        message: {
          id: ids[i],
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              {
                type: 'dynamic-tool',
                toolName: 'probe',
                toolCallId: `call-${i}`,
                state: 'output-available',
                input: {},
                output
              }
            ]
          }
        }
      })
      dbh.db
        .update(messages)
        .set({ createdAt: i + 100 })
        .where(eq(messages.id, ids[i]))
        .run()
    }
    const decode = messageParts.payload.mapFromDriverValue.bind(messages.data)
    const guard = vi.spyOn(messageParts.payload, 'mapFromDriverValue').mockImplementation((raw) => {
      if (typeof raw === 'string' && raw.includes('"call-1"')) throw new Error('Lookahead payload must not be hydrated')
      return decode(raw)
    })
    let page: ReturnType<typeof service.listSessionMessages>
    try {
      page = service.listSessionMessages(sessionId, { deferToolOutputs: true })
    } finally {
      guard.mockRestore()
    }
    expect(page.items).toHaveLength(50)
    expect(page.items.map((item) => item.id)).toEqual(Array.from({ length: 50 }, (_, i) => ids[51 - i]))
    expect(page.items[0].data.parts![0]).toMatchObject({
      output: {
        $deferredToolResult: { topicId: `agent-session:${sessionId}`, messageId: ids[51], toolCallId: 'call-51' }
      }
    })
    const older = service.listSessionMessages(sessionId, { cursor: page.nextCursor, deferToolOutputs: true })
    expect(older.items.map((item) => item.id)).toEqual([ids[1], ids[0]])
    expect(older.nextCursor).toBeUndefined()
    const raw = service.listSessionMessages(sessionId, { limit: 1 })
    expect(raw.items[0].data.parts![0]).toMatchObject({ output })
    expect(service.getSessionMessage(sessionId, ids[51]).data.parts![0]).toMatchObject({ output })
  })

  it('keeps small tool outputs and user parts verbatim when deferral is requested', () => {
    const data = {
      parts: [
        {
          type: 'dynamic-tool' as const,
          toolName: 'probe',
          toolCallId: 'small',
          state: 'output-available' as const,
          input: {},
          output: { value: 1 }
        }
      ]
    }
    const partIds = [crypto.randomUUID()]
    const answer = service.saveMessage({ sessionId, partIds, message: { role: 'assistant', data } })
    const user = service.saveMessage({
      sessionId,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'user text' }] } }
    })
    const page = service.listSessionMessages(sessionId, { deferToolOutputs: true })
    expect(page.items[0].data).toEqual(user.data)
    expect(page.items[1].data.parts).toEqual(data.parts)
    expect(page.items[1].partIds).toEqual(partIds)
    expect(service.getSessionMessage(sessionId, answer.id, { deferToolOutputs: true }).partIds).toEqual(partIds)
  })

  it('keeps both sibling paths and routes late output to the captured parent without changing selection', () => {
    const prefix = append('Common prefix')
    const original = append('Original')
    const oldReply = append('Old reply')
    dbh.db.update(sessions).set({ activeNodeId: prefix.id }).where(eq(sessions.id, sessionId)).run()
    const edited = append('Edited', prefix.id)
    const captured = append('New reply')
    service.selectBranch(sessionId, original.id)
    expect(visibleIds()).toEqual([prefix.id, original.id, oldReply.id])
    const late = append('Late output', captured.id)
    expect(visibleIds()).toEqual([prefix.id, original.id, oldReply.id])
    service.selectBranch(sessionId, edited.id)
    expect(visibleIds()).toEqual([prefix.id, edited.id, captured.id, late.id])
    expect(service.listSessionMessages(sessionId).items.find((row) => row.id === edited.id)?.siblings).toEqual([
      original.id,
      edited.id
    ])
  })

  it('rejects a foreign parent and keeps descendants reachable when a display message is deleted', () => {
    dbh.db.insert(sessions).values({ id: 'other', name: 'Other', workspaceId: 'work', orderKey: 'a1' }).run()
    const foreign = service.captureHead('other')
    expect(() => append('Wrong owner', foreign)).toThrow()
    const first = append('First')
    const second = append('Second')
    const third = append('Third')
    service.deleteSessionMessage(sessionId, second.id)
    expect(visibleIds()).toEqual([first.id, third.id])
    expect(() => service.deleteSessionMessage(sessionId, service.captureHead('other'))).toThrow()
  })

  it('replaces the edited subtree without retaining another version or deleting an existing sibling', () => {
    const prefix = append('Shared prefix')
    const original = append('Original question')
    const answer = append('Original answer')
    const later = append('Later question')
    const sibling = append('Existing sibling', prefix.id)
    service.selectBranch(sessionId, original.id)
    const target = {
      messageId: original.id,
      plan: service.readEditSnapshotTx(dbh.db, sessionId, original.id).plan
    }
    const replacement = dbh.db.transaction((tx) => {
      service.replaceEditBranchTx(tx, sessionId, target.plan)
      return service.saveMessagesTx(tx, {
        sessionId,
        messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Replacement' }] } }]
      })[0]
    })
    expect(visibleIds()).toEqual([prefix.id, replacement.id])
    for (const removed of [original, answer, later])
      expect(() => service.getSessionMessage(sessionId, removed.id)).toThrow()
    expect(service.listSessionMessages(sessionId).items[0].siblings).toEqual([sibling.id, replacement.id])
    service.selectBranch(sessionId, sibling.id)
    expect(visibleIds()).toEqual([prefix.id, sibling.id])
  })

  it('rejects a captured edit plan after history changes without deleting any rows', () => {
    const original = append('Original')
    const plan = service.readEditSnapshotTx(dbh.db, sessionId, original.id).plan
    const later = append('Later')
    expect(() => dbh.db.transaction((tx) => service.replaceEditBranchTx(tx, sessionId, plan))).toThrow(
      'history_changed'
    )
    expect(visibleIds()).toEqual([original.id, later.id])
  })

  it('rejects an edit while an outgoing delivery still needs its original reply anchor', () => {
    dbh.db.insert(agentTable).values({ id: 'agent', type: 'pi', name: 'Agent', instructions: '', orderKey: 'a0' }).run()
    dbh.db.update(sessions).set({ agentId: 'agent' }).where(eq(sessions.id, sessionId)).run()
    dbh.db
      .insert(sessions)
      .values({ id: 'receiver', agentId: 'agent', name: 'Receiver', workspaceId: 'work', orderKey: 'a1' })
      .run()
    const original = append('Original input')
    const request = service.acceptSessionDelivery({
      senderAgentId: 'agent',
      senderSessionId: sessionId,
      senderMessageId: original.id,
      receiverSessionId: 'receiver',
      content: 'Work',
      replyPolicy: 'completion'
    })
    expect(() => service.readEditSnapshotTx(dbh.db, sessionId, original.id)).toThrow(
      expect.objectContaining({ reason: 'busy' })
    )
    expect(visibleIds()).toEqual([original.id])
    service.transitionSessionDelivery('receiver', request.id, 'consumed', { expected: ['accepted'] })
    expect(service.readEditSnapshotTx(dbh.db, sessionId, original.id).user.id).toBe(original.id)
  })

  it('paginates an off-branch search anchor without falling into the selected branch', () => {
    const prefix = append('Shared')
    const original = append('Original')
    const reply = append('Original reply')
    dbh.db.update(sessions).set({ activeNodeId: prefix.id }).where(eq(sessions.id, sessionId)).run()
    const alternate = append('Alternate', prefix.id)
    const first = service.listSessionMessages(sessionId, { messageId: reply.id, limit: 1 })
    const second = service.listSessionMessages(sessionId, {
      messageId: reply.id,
      limit: 1,
      cursor: first.nextCursor
    })
    const third = service.listSessionMessages(sessionId, {
      messageId: reply.id,
      limit: 1,
      cursor: second.nextCursor
    })
    expect([...first.items, ...second.items, ...third.items].map((message) => message.id)).toEqual([
      reply.id,
      original.id,
      prefix.id
    ])
    expect(visibleIds()).toEqual([prefix.id, alternate.id])
  })

  it('returns a delayed delivery to the sending branch even when the sender browses another branch', () => {
    dbh.db.insert(agentTable).values({ id: 'agent', type: 'pi', name: 'Agent', instructions: '', orderKey: 'a0' }).run()
    dbh.db.update(sessions).set({ agentId: 'agent' }).where(eq(sessions.id, sessionId)).run()
    dbh.db
      .insert(sessions)
      .values({ id: 'receiver', agentId: 'agent', name: 'Receiver', workspaceId: 'work', orderKey: 'a1' })
      .run()
    const prefix = append('Shared')
    const senderHead = append('Original branch')
    const request = service.acceptSessionDelivery({
      senderAgentId: 'agent',
      senderSessionId: sessionId,
      senderMessageId: senderHead.id,
      receiverSessionId: 'receiver',
      content: 'Work',
      replyPolicy: 'completion'
    })
    expect(request.data).not.toHaveProperty('deliveryReplyAnchor')
    expect(() =>
      service.updateSessionMessage('receiver', request.id, {
        data: { parts: [{ type: 'text', text: 'Work updated' }] }
      })
    ).toThrow(expect.objectContaining({ code: 'RESOURCE_LOCKED' }))
    dbh.db.update(sessions).set({ activeNodeId: prefix.id }).where(eq(sessions.id, sessionId)).run()
    const alternate = append('Alternate branch', prefix.id)
    const response = service.saveMessage({
      sessionId: 'receiver',
      message: {
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Completed result' }] }
      }
    })
    service.transitionSessionDelivery('receiver', request.id, 'delivering', {
      expected: ['accepted'],
      turnRef: response.id
    })
    expect(() => service.deleteSessionMessage(sessionId, senderHead.id)).toThrow(
      expect.objectContaining({
        code: ErrorCode.RESOURCE_LOCKED,
        status: 423,
        details: { resource: 'Message', id: senderHead.id, lockedBy: 'native input binding' }
      })
    )
    expect(service.getSessionMessage(sessionId, senderHead.id).id).toBe(senderHead.id)
    expect(service.getSessionMessage('receiver', request.id).id).toBe(request.id)
    const result = service.finalizeSessionDelivery({
      requestSessionId: 'receiver',
      requestMessageId: request.id,
      assistantMessageId: response.id,
      outcome: 'success'
    })!
    expect(visibleIds()).toEqual([prefix.id, alternate.id])
    service.selectBranch(sessionId, senderHead.id)
    expect(visibleIds()).toEqual([prefix.id, senderHead.id, result.id])
    expect(result.data.parts).toEqual([{ type: 'text', text: 'Completed result' }])
  })

  it('selects the newest immediate child at each fork, rather than the newest leaf in the subtree', () => {
    const rootId = service.captureHead(sessionId)
    insertAgentSessionMessages(dbh.db, [
      {
        id: 'older',
        sessionId,
        parentId: rootId,
        role: 'user',
        status: 'success',
        data: { parts: [] },
        createdAt: 1
      },
      {
        id: 'newer-a',
        sessionId,
        parentId: rootId,
        role: 'user',
        status: 'success',
        data: { parts: [] },
        createdAt: 2
      },
      {
        id: 'newer-b',
        sessionId,
        parentId: rootId,
        role: 'user',
        status: 'success',
        data: { parts: [] },
        createdAt: 2
      },
      {
        id: 'old-branch-late-reply',
        sessionId,
        parentId: 'older',
        role: 'assistant',
        status: 'success',
        data: { parts: [] },
        createdAt: 100
      },
      {
        id: 'chosen-reply',
        sessionId,
        parentId: 'newer-b',
        role: 'assistant',
        status: 'success',
        data: { parts: [] },
        createdAt: 3
      }
    ])
    expect(service.branchTip(sessionId, rootId)).toBe('chosen-reply')
    expect(service.branchTip(sessionId, 'older')).toBe('old-branch-late-reply')
    expect(service.branchTip(sessionId, 'newer-a')).toBe('newer-a')
    service.selectBranch(sessionId, rootId)
    expect(visibleIds()).toEqual(['newer-b', 'chosen-reply'])
    expect(service.listSessionMessages(sessionId).items.find((row) => row.id === 'newer-b')?.siblings).toEqual([
      'older',
      'newer-a',
      'newer-b'
    ])
  })

  it.each([
    { head: null, replies: false },
    { head: null, replies: true },
    { head: 'right-reply', replies: true }
  ])('preserves existing branches during startup seeding (head: $head, replies: $replies)', ({ head, replies }) => {
    const rootId = service.captureHead(sessionId)
    insertAgentSessionMessages(
      dbh.db,
      [
        {
          id: 'left',
          parentId: rootId,
          sessionId,
          role: 'user',
          status: 'success',
          data: { parts: [] },
          createdAt: 1
        },
        {
          id: 'right',
          parentId: rootId,
          sessionId,
          role: 'user',
          status: 'success',
          data: { parts: [] },
          createdAt: 2
        },
        {
          id: 'left-reply',
          parentId: 'left',
          sessionId,
          role: 'assistant',
          status: 'success',
          data: { parts: [] },
          createdAt: 3
        },
        {
          id: 'right-reply',
          parentId: 'right',
          sessionId,
          role: 'assistant',
          status: 'success',
          data: { parts: [] },
          createdAt: 4
        }
      ].filter((row) => replies || row.role === 'user')
    )
    dbh.db.update(sessions).set({ activeNodeId: head, updatedAt: 123 }).where(eq(sessions.id, sessionId)).run()
    const rows = dbh.db.select().from(messages).all()
    const session = dbh.db.select().from(sessions).where(eq(sessions.id, sessionId)).get()
    new AgentSessionMessageTreeSeeder().run(dbh.db)
    new AgentSessionMessageTreeSeeder().run(dbh.db)
    expect(dbh.db.select().from(messages).all()).toEqual(rows)
    expect(dbh.db.select().from(sessions).where(eq(sessions.id, sessionId)).get()).toEqual(session)
  })

  it('names the session, message, and duplicate partId as a local error when part IDs collide', () => {
    const messageId = crypto.randomUUID()
    const duplicatePartId = 'dup-part-id'
    let caught: unknown
    try {
      service.saveMessage({
        sessionId,
        partIds: [duplicatePartId, duplicatePartId],
        message: {
          id: messageId,
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              { type: 'text', text: 'first' },
              { type: 'text', text: 'second' }
            ]
          }
        }
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LocalInvariantError)
    const err = caught as LocalInvariantError
    expect(err.message).toContain('Message part IDs must be unique')
    expect(err.message).toContain(sessionId)
    expect(err.message).toContain(messageId)
    expect(err.message).toContain(duplicatePartId)
    expect(err.errorSource).toBe('local')
  })

  it('does not duplicate a stored data part ID when replaceMessageParts updates that part ID in place', () => {
    const context = prepareClaudeBranch(sessionId, '/work')
    const partId = asMessagePartId(crypto.randomUUID())
    const saved = service.saveMessage({
      sessionId,
      partIds: [partId],
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'data-error',
              id: 'old-id',
              data: { name: 'Error', message: 'old', stack: null }
            }
          ]
        }
      }
    })
    const updated = service.replaceMessageParts(
      sessionId,
      saved.id,
      MessagePartBody.fromEntries([
        [
          partId,
          {
            payload: { type: 'data-error', id: 'new-id', data: { name: 'Error', message: 'new', stack: null } },
            pos: null
          }
        ]
      ]),
      { contextId: context.id, root: { version: 3, sources: {}, removed: [] } }
    )
    expect(updated.data.parts).toHaveLength(1)
    expect(service.getSessionMessage(sessionId, saved.id, { deferToolOutputs: true }).partIds).toEqual([partId])
  })

  it('preserves exact descending order when an ancestor beyond the page window has a newer createdAt', () => {
    const ids = Array.from({ length: 6 }, (_, i) => `018f6ed6-73b8-7f40-8d0d-00000000000${i + 1}`)
    // ids[0] is the oldest ancestor in parent order, but carries the newest timestamp (clock skew).
    const createdAts = [900, 200, 300, 400, 500, 600]
    insertAgentSessionMessages(
      dbh.db,
      ids.map((id, index) => ({
        id,
        sessionId,
        role: index % 2 === 0 ? 'user' : 'assistant',
        status: 'success',
        createdAt: createdAts[index],
        data: { parts: [{ type: 'text', text: `msg-${index}` }] }
      }))
    )
    linkSessionMessageChain(dbh.db, sessionId, ids)

    const p1 = service.listSessionMessages(sessionId, { limit: 2 })
    expect(p1.items.map((row) => row.id)).toEqual([ids[0], ids[5]])
    const p2 = service.listSessionMessages(sessionId, { limit: 2, cursor: p1.nextCursor })
    expect(p2.items.map((row) => row.id)).toEqual([ids[4], ids[3]])
    const p3 = service.listSessionMessages(sessionId, { limit: 2, cursor: p2.nextCursor })
    expect(p3.items.map((row) => row.id)).toEqual([ids[2], ids[1]])
    expect(p3.nextCursor).toBeUndefined()
  })

  it('includes an out-of-order row above the cursor whose createdAt is older than the cursor', () => {
    const ids = Array.from({ length: 5 }, (_, i) => `018f6ed6-73b8-7f40-8d0d-00000000010${i + 1}`)
    // ids[4] (head) has createdAt=150, older than ids[3] (createdAt=400).
    const createdAts = [100, 200, 300, 400, 150]
    insertAgentSessionMessages(
      dbh.db,
      ids.map((id, index) => ({
        id,
        sessionId,
        role: index % 2 === 0 ? 'user' : 'assistant',
        status: 'success',
        createdAt: createdAts[index],
        data: { parts: [{ type: 'text', text: `msg-${index}` }] }
      }))
    )
    linkSessionMessageChain(dbh.db, sessionId, ids)

    const p1 = service.listSessionMessages(sessionId, { limit: 2 })
    expect(p1.items.map((row) => row.id)).toEqual([ids[3], ids[2]])
    const p2 = service.listSessionMessages(sessionId, { limit: 3, cursor: p1.nextCursor })
    expect(p2.items.map((row) => row.id)).toEqual([ids[1], ids[4], ids[0]])
    expect(p2.nextCursor).toBeUndefined()
  })

  it('excludes off-branch messages across pagination and invalidates branch ancestry on selectBranch', () => {
    const shared = Array.from({ length: 4 }, (_, i) => append(`shared-${i}`))
    const oldBranch = [append('old-1', shared.at(-1)!.id)]
    oldBranch.push(append('old-2', oldBranch[0].id))
    const newBranch = [append('new-1', shared.at(-1)!.id)]
    newBranch.push(append('new-2', newBranch[0].id))
    newBranch.push(append('new-3', newBranch[1].id))

    // Active newest branch: walk + index verification must exclude oldBranch.
    service.selectBranch(sessionId, newBranch.at(-1)!.id)
    const newestAll: string[] = []
    let cursor: string | undefined
    do {
      const page = service.listSessionMessages(sessionId, { limit: 2, cursor })
      newestAll.push(...page.items.map((row) => row.id))
      cursor = page.nextCursor
    } while (cursor)
    expect(newestAll.toReversed()).toEqual([...shared, ...newBranch].map((row) => row.id))

    // Switch back to the older branch; a cursor from the tip of newBranch must not bleed newBranch rows.
    const staleCursor = service.listSessionMessages(sessionId, { limit: 1 }).nextCursor
    service.selectBranch(sessionId, oldBranch.at(-1)!.id)
    const olderAll: string[] = []
    cursor = undefined
    do {
      const page = service.listSessionMessages(sessionId, { limit: 2, cursor })
      olderAll.push(...page.items.map((row) => row.id))
      cursor = page.nextCursor
    } while (cursor)
    expect(olderAll.toReversed()).toEqual([...shared, ...oldBranch].map((row) => row.id))

    const withStaleCursor = service.listSessionMessages(sessionId, { limit: 1, cursor: staleCursor })
    expect(withStaleCursor.items.every((row) => !newBranch.some((b) => b.id === row.id))).toBe(true)
  })

  it('uses the partial pos index when checking timeline pos range isolation', () => {
    const plan = dbh.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT id FROM agent_session_message
         WHERE session_id = ? AND pos IS NOT NULL AND pos >= ? AND pos < ?
         LIMIT 51`
      )
      .all(sessionId, 10, 100) as Array<{ detail: string }>
    expect(plan.some(({ detail }) => detail.includes('USING INDEX agent_session_message_session_pos_idx'))).toBe(true)
    expect(plan.some(({ detail }) => /\bSCAN\b/.test(detail))).toBe(false)
  })
})
