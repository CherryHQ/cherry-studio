import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { type DynamicToolUIPart, isToolUIPart } from 'ai'
import { eq } from 'drizzle-orm'
import { expect, it, vi } from 'vitest'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import {
  agentSessionMessagePartTable,
  agentSessionMessageTable,
  agentSessionToolOutputTable
} from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { setMessageProvenanceTx } from '@data/services/importedSessionHistory'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode'
import type { RuntimeMessageProjection } from '@main/ai/runtime/types'
import { PersistenceListener } from '@main/ai/streamManager/listeners/PersistenceListener'
import { asMessagePartId, MessagePartBody } from '@main/utils/MessagePartBody'
import type { CherryUIMessage } from '@shared/data/types/message'

import { AgentSessionMessageBackend } from '../persistence/AgentSessionMessageBackend'
import { RootMessageProjection } from '../RootMessageProjection'
import { ThreadProjection } from '../ThreadProjection'

const dbh = setupTestDatabase()
function fixture() {
  const workspaceId = randomUUID()
  const sessionId = randomUUID()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: workspaceId, name: 'Work', type: 'user', path: `/test/${workspaceId}`, orderKey: 'a0' })
    .run()
  dbh.db.insert(agentSessionTable).values({ id: sessionId, workspaceId, name: 'Root', orderKey: 'a0' }).run()
  const context = prepareClaudeBranch(sessionId, '/test/claude')
  const projection = new RootMessageProjection(context.id, { lastPos: 0 })
  const reply = () =>
    messages.saveMessage({ sessionId, message: { role: 'assistant', status: 'pending', data: { parts: [] } } }).id
  const update = (
    messages: CherryUIMessage[],
    extra: Partial<RuntimeMessageProjection> = {}
  ): RuntimeMessageProjection => ({
    contextId: context.id,
    messages,
    live: messages.map((message) => message.id),
    replaces: {},
    removed: [],
    ...extra
  })
  const save = (id: string) => saveProjection(sessionId, id, projection)
  const reopen = () => new RootMessageProjection(context.id, { lastPos: messages.lastTimelinePosition(sessionId) })
  return { sessionId, context, projection, reply, update, save, reopen }
}
function saveProjection(sessionId: string, messageId: string, projection: RootMessageProjection) {
  return messages.replaceMessageParts(
    sessionId,
    messageId,
    projection.partBody(messageId) ?? projection.parts(messageId),
    projection.checkpoint()
  )
}
const text = (id: string, value: string): CherryUIMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text: value, state: 'done' }]
})

it('opens a fresh reply without reading settled parts and restores only the reply a correction addresses', () => {
  const f = fixture()
  const old = f.reply()
  const other = f.reply()
  const history = [text('a', 'First part'), text('b', 'Second part'), text('c', 'Other reply')]
  f.projection.accept(f.update(history.slice(0, 2)), old)
  f.projection.accept(f.update(history.slice(2)), other)
  const original = f.projection.replyEntries(old)!
  messages.replaceMessageParts(
    f.sessionId,
    old,
    MessagePartBody.fromEntries(
      original.map(({ partId, payload }, i) => [asMessagePartId(partId), { payload, pos: i + 1 }])
    ),
    f.projection.checkpoint()
  )
  f.save(other)
  using reads = vi.spyOn(messages, 'getStoredMessagePartFacts')
  using bodies = vi.spyOn(messages, 'getStoredMessageParts')
  using exists = vi.spyOn(messages, 'hasSessionMessage')

  const projection = f.reopen()
  const fresh = f.reply()
  expect(
    projection.control(old, {
      type: 'data-agent-task-event',
      transient: true,
      data: { event: 'notification', taskId: 'background', status: 'in_progress' }
    })
  ).toBe(false)
  const changed = projection.accept(f.update([...history, text('d', 'New reply')], { live: ['d'] }), fresh)
  expect([...changed.keys()]).toEqual([fresh])
  expect(projection.parts(fresh)).toEqual(text('d', 'New reply').parts)
  expect(projection.checkpoint().root.sources).toEqual({
    a: { messageId: old, partIds: [original[0].partId] },
    b: { messageId: old, partIds: [original[1].partId] },
    c: { messageId: other, partIds: [f.projection.replyEntries(other)![0].partId] },
    d: { messageId: fresh, partIds: [projection.replyEntries(fresh)![0].partId] }
  })
  expect([reads.mock.calls, bodies.mock.calls, exists.mock.calls]).toEqual([[], [], []])

  const corrected = projection.accept(f.update([text('b', 'Corrected')], { live: [], refresh: ['b'] }))
  expect(corrected.get(old)).toEqual([
    { partId: original[0].partId, pos: 1, payload: history[0].parts[0] },
    { partId: original[1].partId, pos: 2, payload: text('b', 'Corrected').parts[0] }
  ])
  expect(reads.mock.calls.map(([, id]) => id)).toEqual([old])
  expect(bodies.mock.calls.every(([, id]) => id === old)).toBe(true)
})

it.each(['same reasoning', 'explicit timing', 'changed text', 'changed state', 'changed metadata'] as const)(
  'refreshes stored reasoning with %s at the same part address',
  (scenario) => {
    const f = fixture()
    const id = f.reply()
    const reasoning = {
      type: 'reasoning' as const,
      text: 'Consider the options',
      state: 'done' as const,
      providerMetadata: { cherry: { note: 'retain this', startedAt: 1000, thinkingMs: 25 } }
    }
    const source: CherryUIMessage = { id: 'reasoning-source', role: 'assistant', parts: [reasoning] }
    f.projection.accept(f.update([source]), id)
    f.save(id)
    const [original] = messages.getStoredMessageParts(f.sessionId, id)
    const incoming = {
      ...reasoning,
      text: scenario === 'changed text' ? 'Reconsider the options' : reasoning.text,
      state: scenario === 'changed state' ? ('streaming' as const) : reasoning.state,
      providerMetadata: {
        cherry: {
          note: scenario === 'changed metadata' ? 'new metadata' : 'retain this',
          ...(scenario === 'explicit timing' && { startedAt: 2000 })
        }
      }
    }
    const next = f.reopen()
    const updated = { ...source, parts: [incoming, ...text('', 'Answer').parts] }
    next.accept(f.update([updated], { live: [], refresh: [source.id] }))
    saveProjection(f.sessionId, id, next)

    const parts = messages.getStoredMessageParts(f.sessionId, id)
    expect(parts.map(({ payload }) => payload)).toEqual([
      scenario === 'same reasoning' ? reasoning : incoming,
      updated.parts[1]
    ])
    expect(parts[0].partId).toBe(original.partId)
  }
)

it('restores the stable part address without loading the archived tool result into the live reply', () => {
  const f = fixture()
  const replyId = f.reply()
  const output = 'archive output '.repeat(8192)
  f.projection.accept(
    f.update([
      {
        id: 'native-source',
        role: 'assistant',
        parts: [
          { type: 'dynamic-tool', toolName: 'read', toolCallId: 'call', state: 'output-available', input: {}, output }
        ]
      }
    ]),
    replyId
  )
  const [{ partId }] = f.projection.replyEntries(replyId)!
  messages.replaceMessageParts(
    f.sessionId,
    replyId,
    MessagePartBody.fromEntries([[asMessagePartId(partId), { payload: f.projection.parts(replyId)![0], pos: 7 }]]),
    f.projection.checkpoint()
  )

  const reopened = f.reopen()
  f.projection.committedReply(replyId)
  const stored = [
    {
      partId,
      payload: { output: { $deferredToolResult: { messageId: replyId, toolCallId: 'call', partId } } }
    }
  ]
  expect(f.projection.replyEntries(replyId)).toMatchObject(stored)
  expect(reopened.replyEntries(replyId)).toMatchObject([{ ...stored[0], pos: 7 }])
  expect(messages.getSessionToolOutput(f.sessionId, replyId, 'call')).toEqual({ found: true, output })
})

it('keeps identified data part IDs when their source reorders or replaces them', () => {
  const f = fixture()
  const replyId = f.reply()
  const part = (id: string): CherryUIMessage['parts'][number] => ({
    type: 'data-error',
    id,
    data: { name: 'Error', message: id, stack: null }
  })
  const project = (ids: string[]) =>
    f.projection.accept(f.update([{ id: 'native', role: 'assistant', parts: ids.map(part) }]), replyId)
  project(['first', 'second'])
  const ids = () => f.projection.replyEntries(replyId)!.map(({ partId }) => partId)
  const [first, second] = ids()
  project(['second', 'first'])
  expect(ids()).toEqual([first, second])
  project(['second', 'new'])
  const [retained, replacement] = ids()
  expect(retained).toBe(second)
  expect(replacement).not.toBe(first)
})

it.each(['connected', 'reconnected'])(
  'keeps a deleted reply out of %s projection replay and the next reply',
  (mode) => {
    const f = fixture()
    const deleted = f.reply()
    f.projection.accept(f.update([text('old', 'Deleted answer'), text('old:2', 'Deleted continuation')]), deleted)
    f.save(deleted)
    const retained = f.reply()
    f.projection.accept(f.update([text('retained', 'Retained answer')]), retained)
    f.save(retained)
    const stale = f.projection.checkpoint()

    messages.deleteSessionMessage(f.sessionId, deleted)
    const saved = contexts.context(f.context.id).projectionState!.root!
    expect(Object.keys(saved.sources)).toEqual(['retained'])
    expect(saved.removed).toEqual(expect.arrayContaining(['old', 'old:2']))
    messages.replaceMessageParts(f.sessionId, retained, text('', 'Retained answer').parts, stale)
    expect(Object.keys(contexts.context(f.context.id).projectionState!.root!.sources)).toEqual(['retained'])

    const projection = mode === 'connected' ? f.projection : f.reopen()
    const next = f.reply()
    const changed = projection.accept(
      f.update([text('old', 'Late replay'), text('canonical', 'Late replacement'), text('next', 'New answer')], {
        replaces: { 'old:2': 'canonical' }
      }),
      next
    )
    expect([...changed.keys()]).toEqual([next])
    expect(changed.get(next)?.map(({ payload }) => payload)).toEqual(text('', 'New answer').parts)
    saveProjection(f.sessionId, next, projection)
    const restored = f.reopen()
    expect(restored.parts(next)).toEqual(text('', 'New answer').parts)
    expect(restored.parts(retained)).toEqual(text('', 'Retained answer').parts)
    expect(restored.parts(deleted)).toBeUndefined()
    expect(messages.hasSessionMessage(f.sessionId, deleted)).toBe(false)
  }
)

it('recovers an existing dangling checkpoint without assigning its sources to the next reply', () => {
  const f = fixture()
  const deleted = f.reply()
  f.projection.accept(f.update([text('old', 'Deleted answer')]), deleted)
  f.save(deleted)
  const projectionState = contexts.context(f.context.id).projectionState
  messages.deleteSessionMessage(f.sessionId, deleted)
  // Reproduce the checkpoint left by the old deletion path.
  dbh.db
    .update(agentSessionContextTable)
    .set({ projectionState })
    .where(eq(agentSessionContextTable.id, f.context.id))
    .run()

  const projection = f.reopen()
  const next = f.reply()
  projection.accept(f.update([text('old', 'Replay'), text('next', 'New answer')]), next)
  saveProjection(f.sessionId, next, projection)
  expect(f.reopen().parts(next)).toEqual(text('', 'New answer').parts)
  expect(contexts.context(f.context.id).projectionState!.root!.removed).toContain('old')
})

it('rolls back root ownership and tombstones with a failed message deletion transaction', () => {
  const f = fixture()
  const id = f.reply()
  f.projection.accept(f.update([text('native', 'Answer')]), id)
  f.save(id)
  const before = contexts.context(f.context.id).projectionState
  expect(() =>
    application.get('DbService').withWriteTx((tx) => {
      messages.deleteSessionMessageTx(tx, f.sessionId, id)
      throw new Error('Rollback deletion')
    })
  ).toThrow('Rollback deletion')
  expect(messages.getSessionMessage(f.sessionId, id).data.parts).toEqual(text('', 'Answer').parts)
  expect(contexts.context(f.context.id).projectionState).toEqual(before)
})

it.each(['success', 'paused'] as const)(
  'preserves source ownership through %s normalization and reopen',
  async (status) => {
    const f = fixture()
    const id = f.reply()
    const tool = {
      type: 'dynamic-tool' as const,
      toolCallId: 'call',
      toolName: 'Read',
      state: 'input-available' as const,
      input: {}
    }
    f.projection.accept(
      f.update([
        { id: 'a', role: 'assistant', parts: [{ type: 'reasoning', text: '', state: 'done' }, tool] },
        text('b', 'Answer from B')
      ]),
      id
    )
    const listener = new PersistenceListener({
      topicId: `agent-session:${f.sessionId}`,
      prepareMessage: (message, status) => f.projection.prepare(message, status),
      backend: new AgentSessionMessageBackend({
        sessionId: f.sessionId,
        assistantMessageId: id,
        projection: () => f.projection.checkpoint(),
        partBody: (messageId) => f.projection.partBody(messageId)
      }),
      onPersistFailed: () => {}
    })
    f.projection.control(id, { type: 'data-compaction-anchor', data: { phase: 'agent-session', status: 'done' } })
    const finalMessage: CherryUIMessage = {
      id,
      role: 'assistant',
      parts: [
        ...f.projection.parts(id)!,
        { type: 'data-compaction-anchor', data: { phase: 'agent-session', status: 'done' } }
      ]
    }
    if (status === 'success') await listener.onDone({ status, finalMessage })
    else await listener.onPaused({ status, finalMessage })
    const restored = f.reopen()
    restored.accept(f.update([text('a', 'Refreshed A')], { live: [], refresh: ['a'] }))
    messages.replaceMessageParts(f.sessionId, id, restored.partBody(id) ?? restored.parts(id), restored.checkpoint())
    expect(f.reopen().parts(id)).toEqual([
      ...text('', 'Answer from B').parts,
      { type: 'data-compaction-anchor', data: { phase: 'agent-session', status: 'done' } },
      ...text('', 'Refreshed A').parts
    ])
    restored.accept(f.update([], { removed: ['a'] }))
    expect(restored.parts(id)).toEqual([
      ...text('', 'Answer from B').parts,
      { type: 'data-compaction-anchor', data: { phase: 'agent-session', status: 'done' } }
    ])
  }
)

it('keeps a compaction boundary between an existing block and a newly admitted block through save and reopen', () => {
  const f = fixture()
  const reply = f.reply()
  const first = { type: 'text', text: 'A', state: 'streaming' } as const
  const marker = {
    type: 'data-compaction-anchor',
    id: 'boundary',
    data: { phase: 'agent-session', status: 'done' }
  } as const
  f.projection.accept(f.update([{ id: 'native', role: 'assistant', parts: [first] }]), reply)
  f.projection.control(reply, marker)
  const [a, c] = f.projection.replyEntries(reply)!
  const ref = {
    session: { backendId: runtimeId<'backend'>('test'), id: runtimeId<'thread'>('root') },
    id: runtimeId<'item'>('native')
  }
  f.projection.changePart({ type: 'message.text-append', ref, part: 0, text: '1' })
  const [b] = f.projection.changePart({ type: 'message.text-open', ref, part: 1, kind: 'text' })
  f.projection.changePart({ type: 'message.text-append', ref, part: 1, text: 'B' })
  const entries = f.projection.replyEntries(reply)!
  expect(entries.map(({ partId }) => partId)).toEqual([a.partId, c.partId, b.patch.partId])
  expect(b.patch).toMatchObject({ type: 'part-open', messageId: reply, pos: entries[2].pos })
  expect(entries.map(({ pos }) => pos)).toEqual([1, 2, 3])
  messages.replaceMessageParts(f.sessionId, reply, f.projection.partBody(reply), f.projection.checkpoint())
  const reopened = f.reopen()
  expect(reopened.replyEntries(reply)).toEqual(entries)
  reopened.changePart({
    type: 'message.parts',
    ref,
    changes: [{ type: 'correct', part: 1, kind: 'text', text: 'B2', state: 'done' }]
  })
  expect(reopened.parts(reply)).toMatchObject([{ text: 'A1' }, marker, { text: 'B2' }])
})

it('recovers interleaved native parts by ID and admits a newly discovered source after live work', () => {
  const f = fixture()
  const sessionId = f.sessionId
  const user = messages.saveMessage({
    sessionId,
    message: { role: 'user', status: 'success', data: { parts: text('', 'go').parts } }
  })
  messages.bindInputContextTx(dbh.db, sessionId, user.id, f.context.id)
  const runId = f.reply()
  messages.linkReply(sessionId, [user.id], runId)
  const marker = {
    type: 'data-compaction-anchor',
    id: 'boundary',
    data: { phase: 'agent-session', status: 'done' }
  } as const
  f.projection.accept(f.update([text('native', 'A')]), runId)
  f.projection.control(runId, marker)
  const native = { ...text('native', ''), parts: [...text('', 'A').parts, ...text('', 'B').parts] }
  f.projection.accept(f.update([native]), runId)
  f.save(runId)
  const before = f.projection.replyEntries(runId)!
  const timeline = { lastPos: 8 }
  expect(
    messages.settleRecoveredReply(
      { sessionId, runId, contextId: f.context.id, inputIds: [user.id], placedInputIds: [user.id], timeline },
      'success',
      [text('previously-unseen', 'D'), { ...native, parts: [...text('', 'A2').parts, ...text('', 'B2').parts] }]
    )
  ).toBe(true)
  const after = f.reopen().replyEntries(runId)!
  expect(after.map(({ payload }) => payload)).toEqual([
    ...text('', 'A2').parts,
    marker,
    ...text('', 'B2').parts,
    ...text('', 'D').parts
  ])
  expect(after.slice(0, 3).map(({ partId, pos }) => [partId, pos])).toEqual(
    before.map(({ partId, pos }) => [partId, pos])
  )
  expect([after[3].pos, timeline.lastPos]).toEqual([9, 9])
})

it('updates only the owning reply across interleaved sources, replacements, removal and host display', () => {
  const f = fixture()
  const checkpointMsg = f.reply()
  const forkCheckpoint = {
    checkpoint: { runtime: 'claude-code' as const, runtimeSessionId: 'original', messageUuid: checkpointMsg },
    excludedMessageIds: []
  }
  application
    .get('DbService')
    .withWriteTx((tx) => contexts.saveCheckpointTx(tx, f.context.id, checkpointMsg, forkCheckpoint))
  const first = f.reply()
  const second = f.reply()
  f.projection.accept(f.update([text('a', 'A')]), first)
  f.projection.accept(f.update([text('b', 'B')]), second)
  f.projection.accept(f.update([text('c', 'C')]), first)
  const changed = f.projection.accept(f.update([text('canonical', 'A2')], { replaces: { a: 'canonical' } }), second)
  expect([...changed.keys()]).toEqual([first])
  expect(changed.get(first)?.map(({ payload }) => payload)).toEqual([...text('', 'A2').parts, ...text('', 'C').parts])
  f.projection.control(first, { type: 'data-compaction-anchor', data: { phase: 'agent-session', status: 'done' } })
  expect(f.projection.accept(f.update([], { removed: ['canonical'] }), second).has(second)).toBe(false)
  f.projection.accept(f.update([text('d', 'D')]), first)
  f.save(first)
  f.save(second)
  const restored = f.reopen()
  expect(restored.parts(first)).toEqual([
    ...text('', 'C').parts,
    { type: 'data-compaction-anchor', data: { phase: 'agent-session', status: 'done' } },
    ...text('', 'D').parts
  ])
  expect(restored.parts(second)).toEqual(text('', 'B').parts)
  expect(Object.keys(restored.checkpoint().root.sources)).toEqual(['b', 'c', 'd'])
  expect(contexts.readCheckpointTx(dbh.db, f.context.id, checkpointMsg)).toEqual(forkCheckpoint)
})

it('keeps root history when incremental thread reconciliation drops compacted sources', () => {
  const f = fixture()
  const id = f.reply()
  const thread = { backendId: runtimeId<'backend'>('pi'), id: runtimeId<'thread'>('root') }
  const updates: RuntimeMessageProjection[] = []
  const view = new ThreadProjection(thread, f.context.id, (update) => {
    updates.push(update)
    f.projection.accept(update, id)
  })
  view.accept({
    events: [{ type: 'message.reconcile', message: { ...text('old', 'Retained'), metadata: undefined } }],
    live: ['old'],
    aliases: {}
  })
  view.accept({
    events: [
      {
        type: 'snapshot',
        messages: [],
        inputs: [],
        activity: { state: 'idle' }
      }
    ],
    live: [],
    aliases: {}
  })
  expect(f.projection.parts(id)).toEqual(text('', 'Retained').parts)
  expect(updates.at(-1)?.removed).toEqual([])
  view.accept({
    events: [{ type: 'message.reconcile', message: { ...text('new', 'Live'), metadata: undefined } }],
    live: ['new'],
    aliases: {}
  })
  expect(updates.at(-1)?.messages.map((message) => message.id)).toEqual(['new'])
  expect(f.projection.parts(id)).toEqual([...text('', 'Retained').parts, ...text('', 'Live').parts])
  view.accept({
    events: [
      {
        type: 'snapshot',
        messages: [
          { ...text('new', 'Live'), metadata: undefined },
          { ...text('canonical', 'Committed'), metadata: undefined }
        ],
        inputs: [],
        activity: { state: 'idle' }
      }
    ],
    live: ['new', 'canonical'],
    aliases: { canonical: 'old' }
  })
  expect(updates.at(-1)?.messages.map((message) => message.id)).toEqual(['canonical'])
  expect(f.projection.parts(id)).toEqual([...text('', 'Committed').parts, ...text('', 'Live').parts])
  view.accept({
    events: [{ type: 'message.remove', ref: { session: thread, id: runtimeId('canonical') } }],
    live: [],
    aliases: {}
  })
  expect(f.projection.parts(id)).toEqual(text('', 'Live').parts)
})

it('refreshes display metadata only for known owners without admitting historical sources', () => {
  const f = fixture()
  const first = f.reply()
  const second = f.reply()
  f.projection.accept(f.update([text('known', 'Original')]), first)
  const update = f.update([text('known', 'Filtered'), text('historical', 'Must not be admitted')], {
    live: [],
    refresh: ['known', 'historical']
  })
  const changed = f.projection.accept(update, second)
  expect([...changed.keys()]).toEqual([first])
  expect(changed.get(first)?.map(({ payload }) => payload)).toEqual(text('', 'Filtered').parts)
  expect(f.projection.parts(second)).toBeUndefined()
})

// A child may finish after its parent: persist the task status without copying the child report.
it('updates a settled parent task and keeps the status after replay and reopen', () => {
  const f = fixture()
  const id = f.reply()
  const source: CherryUIMessage = {
    id: 'native-tool',
    role: 'assistant',
    parts: [{ type: 'dynamic-tool', toolName: 'Agent', toolCallId: 'spawn', state: 'input-available', input: {} }]
  }
  f.projection.accept(f.update([source]), id)
  f.projection.taskEvent({ event: 'started', taskId: 'child', toolUseId: 'spawn', status: 'in_progress' })
  const stale = { id, role: 'assistant' as const, parts: f.projection.parts(id)! }
  f.projection.control(id, { type: 'data-compaction-anchor', data: { phase: 'agent-session', status: 'done' } })
  f.save(id)
  const terminal = {
    event: 'notification' as const,
    taskId: 'child',
    toolUseId: 'spawn',
    status: 'completed' as const,
    summary: 'Full child report belongs to its own projection'
  }
  expect(f.projection.taskEvent(terminal)).toBe(id)
  f.projection.accept(f.update([source], { live: [] }))
  new AgentSessionMessageBackend({
    sessionId: f.sessionId,
    assistantMessageId: id,
    projection: () => f.projection.checkpoint(),
    partBody: (messageId) => f.projection.partBody(messageId)
  }).persistAssistant({
    finalMessage: f.projection.prepare(stale, 'success'),
    status: 'success'
  })
  f.projection.taskEvent({ ...terminal, usage: { totalTokens: 100 } })
  f.save(id)
  const restored = f.reopen()
  const taskParts = restored.parts(id)!.filter((part) => part.type === 'data-agent-task-event')
  expect(taskParts).toHaveLength(1)
  expect(taskParts[0].data).toMatchObject({ status: 'completed', taskId: 'child', toolUseId: 'spawn' })
  expect(JSON.stringify(restored.parts(id))).not.toContain(terminal.summary)
  expect(restored.parts(id)).toContainEqual({
    type: 'data-compaction-anchor',
    data: { phase: 'agent-session', status: 'done' }
  })
})

it.each([
  ['completed', true],
  ['stopped', true],
  ['error', true],
  ['completed', false]
] as const)(
  'retires a %s task approval (native part: %s) across snapshots, persistence and reopen without deciding siblings',
  (status, nativePart) => {
    const f = fixture()
    const id = f.reply()
    const source: CherryUIMessage = {
      id: 'native-bash',
      role: 'assistant',
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'Bash',
          toolCallId: 'A',
          state: 'approval-requested',
          input: { command: 'sleep 10' },
          approval: { id: 'approve-A' }
        }
      ]
    }
    f.projection.accept(f.update([nativePart ? source : text(source.id, 'Running')]), id)
    for (const toolCallId of ['A', 'B']) {
      f.projection.control(id, {
        type: 'tool-input-available',
        toolCallId,
        toolName: 'Bash',
        input: { command: 'sleep 10' }
      })
      f.projection.control(id, { type: 'tool-approval-request', toolCallId, approvalId: `approve-${toolCallId}` })
    }
    expect(f.projection.parts(id)).toContainEqual(
      expect.objectContaining({ toolCallId: 'B', state: 'approval-requested' })
    )
    f.projection.taskEvent({ event: 'notification', taskId: 'bg', toolUseId: 'A', status })
    expect(f.projection.retireToolApproval('A')).toBe(true)
    expect(f.projection.retireToolApproval('A')).toBe(false)
    const check = (projection: RootMessageProjection) => {
      const parts = projection.parts(id)!
      expect(parts).toContainEqual({
        type: 'dynamic-tool',
        toolName: 'Bash',
        toolCallId: 'A',
        state: 'input-available',
        input: { command: 'sleep 10' }
      })
      expect(parts).toContainEqual(
        expect.objectContaining({ toolCallId: 'B', state: 'approval-requested', approval: { id: 'approve-B' } })
      )
      expect(parts).toContainEqual(
        expect.objectContaining({ type: 'data-agent-task-event', data: expect.objectContaining({ status }) })
      )
    }
    check(f.projection)
    f.projection.accept(f.update([source]), id)
    check(f.projection)
    const prepared = f.projection.prepare({ id, role: 'assistant', parts: f.projection.parts(id)! }, 'success')
    messages.replaceMessageParts(
      f.sessionId,
      id,
      f.projection.partBody(id) ?? prepared.parts,
      f.projection.checkpoint()
    )
    const restored = f.reopen()
    check(restored)
    restored.accept(f.update([source]), id)
    check(restored)
    const output: CherryUIMessage = {
      ...source,
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'Bash',
          toolCallId: 'A',
          state: 'output-available',
          input: {},
          output: 'done'
        }
      ]
    }
    restored.accept(f.update([output]), id)
    expect(restored.parts(id)).toContainEqual(output.parts[0])
  }
)

it('revives a real approval request after retirement, including ordered persisted parts', () => {
  const f = fixture()
  const id = f.reply()
  f.projection.accept(f.update([text('native', 'Running')]), id)
  f.projection.control(id, { type: 'tool-input-available', toolCallId: 'A', toolName: 'Bash', input: {} })
  f.projection.control(id, { type: 'tool-approval-request', toolCallId: 'A', approvalId: 'old' })
  const event = { event: 'notification' as const, taskId: 'bg', toolUseId: 'A', status: 'completed' as const }
  f.projection.taskEvent(event)
  f.projection.retireToolApproval('A')
  f.projection.control(id, { type: 'tool-approval-request', toolCallId: 'A', approvalId: 'new' })
  expect(f.projection.parts(id)).toContainEqual(
    expect.objectContaining({ state: 'approval-requested', approval: { id: 'new' } })
  )
  const task = f.projection.parts(id)!.find((part) => part.type === 'data-agent-task-event')!
  const request = f.projection.parts(id)!.find((part) => 'toolCallId' in part)!
  const checkpoint = f.projection.checkpoint()
  for (const [parts, state] of [
    [[task, request], 'approval-requested'],
    [[request, task], 'input-available']
  ] as const) {
    messages.replaceMessageParts(f.sessionId, id, [...parts], {
      ...checkpoint,
      root: { ...checkpoint.root, sources: { native: { messageId: id, offset: 0, count: 2 } } }
    })
    expect(f.reopen().parts(id)).toContainEqual(expect.objectContaining({ toolCallId: 'A', state }))
  }
})

it('retires a persisted synthetic approval without a native tool and accepts its later output once', () => {
  const f = fixture()
  const id = f.reply()
  f.projection.accept(f.update([text('native', 'Running')]), id)
  f.projection.control(id, { type: 'tool-input-available', toolCallId: 'A', toolName: 'Bash', input: {} })
  f.projection.control(id, { type: 'tool-approval-request', toolCallId: 'A', approvalId: 'approval' })
  const prepared = f.projection.prepare({ id, role: 'assistant', parts: f.projection.parts(id)! }, 'success')
  messages.replaceMessageParts(f.sessionId, id, f.projection.partBody(id) ?? prepared.parts, f.projection.checkpoint())
  const restored = f.reopen()
  expect(restored.toolCallMessageId('A')).toBe(id)
  restored.retireToolApproval('A')
  restored.taskEvent({ event: 'notification', taskId: 'bg', toolUseId: 'A', status: 'completed' })
  const tools = restored.parts(id)!.filter((part) => 'toolCallId' in part)
  expect(tools).toHaveLength(1)
  expect(tools[0]).toMatchObject({ state: 'input-available' })
  expect((tools[0] as any).approval).toBeUndefined()
  messages.replaceMessageParts(f.sessionId, id, restored.partBody(id) ?? restored.parts(id), restored.checkpoint())
  const reopened = f.reopen()
  expect(reopened.parts(id)).toEqual(restored.parts(id))
  reopened.accept(
    f.update([
      {
        id: 'native',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'Bash',
            toolCallId: 'A',
            state: 'output-available',
            input: {},
            output: 'done'
          }
        ]
      }
    ]),
    id
  )
  const outputs = reopened.parts(id)!.filter((part) => 'toolCallId' in part)
  expect(outputs).toHaveLength(1)
  expect(outputs[0]).toMatchObject({ state: 'output-available', output: 'done' })
})

it('resolves a control-only autonomous call to its old reply instead of the newest reply', () => {
  const f = fixture()
  const old = f.reply()
  f.projection.accept(f.update([text('old', 'Old')]), old)
  f.projection.control(old, { type: 'tool-input-available', toolCallId: 'A', toolName: 'Bash', input: {} })
  f.projection.control(old, { type: 'tool-approval-request', toolCallId: 'A', approvalId: 'approval' })
  const latest = f.reply()
  f.projection.accept(f.update([text('new', 'New')]), latest)
  expect(f.projection.lastMessageId).toBe(latest)
  expect(f.projection.taskEvent({ event: 'notification', taskId: 'bg', toolUseId: 'A', status: 'completed' })).toBe(old)
})

it('routes a late tool event only to a reply owned by the reopened context', () => {
  const f = fixture()
  const tool = (toolCallId: string): CherryUIMessage['parts'][number] => ({
    type: 'dynamic-tool',
    toolCallId,
    toolName: 'Bash',
    state: 'input-available',
    input: {}
  })
  const elsewhere = f.reply()
  messages.replaceMessageParts(f.sessionId, elsewhere, [tool('shared'), tool('unowned')])
  const owner = f.reply()
  f.projection.accept(f.update([{ id: 'native', role: 'assistant', parts: [tool('shared')] }]), owner)
  f.save(owner)
  const projection = f.reopen()
  const done = { event: 'notification', taskId: 'task', status: 'completed' } as const
  using reads = vi.spyOn(messages, 'getStoredMessagePartFacts')
  expect(projection.taskEvent({ ...done, toolUseId: 'unowned' })).toBeUndefined()
  expect(projection.taskEvent({ ...done, toolUseId: 'shared' })).toBe(owner)
  expect(projection.parts(owner)).toContainEqual(expect.objectContaining({ type: 'data-agent-task-event' }))
  expect(reads.mock.calls.map(([, id]) => id)).toEqual([owner])
})

it('keeps the latest approval when its archived reply is first read after the decision', () => {
  const f = fixture()
  const owner = f.reply()
  f.projection.accept(
    f.update([
      {
        id: 'native',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 'call',
            toolName: 'Bash',
            state: 'approval-responded',
            input: {},
            approval: { id: 'old', approved: true }
          }
        ]
      }
    ]),
    owner
  )
  f.save(owner)
  const reopened = f.reopen()
  using reads = vi.spyOn(messages, 'getStoredMessagePartFacts')
  reopened.resolveToolApproval('call', 'latest', false)
  expect(reads.mock.calls).toEqual([])
  expect(reopened.parts(owner)).toMatchObject([{ state: 'output-denied', approval: { id: 'latest', approved: false } }])
})

it('retires an approval when the task finishes after the parent was persisted', () => {
  const f = fixture()
  const id = f.reply()
  const source: CherryUIMessage = {
    id: 'native',
    role: 'assistant',
    parts: [{ type: 'dynamic-tool', toolName: 'Bash', toolCallId: 'A', state: 'input-available', input: {} }]
  }
  f.projection.accept(f.update([source]), id)
  f.projection.control(id, { type: 'tool-approval-request', toolCallId: 'A', approvalId: 'approval' })
  const prepared = f.projection.prepare({ id, role: 'assistant', parts: f.projection.parts(id)! }, 'success')
  messages.replaceMessageParts(f.sessionId, id, f.projection.partBody(id) ?? prepared.parts, f.projection.checkpoint())
  const restored = f.reopen()
  restored.taskEvent({ event: 'notification', taskId: 'bg', toolUseId: 'A', status: 'completed' })
  restored.retireToolApproval('A')
  expect(restored.parts(id)).toContainEqual(
    expect.objectContaining({ toolCallId: 'A', state: 'input-available', approval: undefined })
  )
  messages.replaceMessageParts(f.sessionId, id, restored.parts(id), restored.checkpoint())
  expect(f.reopen().parts(id)).toContainEqual(expect.objectContaining({ toolCallId: 'A', state: 'input-available' }))
})

it('finalizes a retired input on interruption without an approval decision', () => {
  const f = fixture()
  const id = f.reply()
  f.projection.accept(f.update([text('native', 'Running')]), id)
  f.projection.control(id, { type: 'tool-input-available', toolCallId: 'A', toolName: 'Bash', input: {} })
  f.projection.control(id, { type: 'tool-approval-request', toolCallId: 'A', approvalId: 'approval' })
  f.projection.taskEvent({ event: 'notification', taskId: 'bg', toolUseId: 'A', status: 'stopped' })
  expect(f.projection.retireToolApproval('A')).toBe(true)
  const prepared = f.projection.prepare({ id, role: 'assistant', parts: f.projection.parts(id)! }, 'paused')
  messages.replaceMessageParts(f.sessionId, id, f.projection.partBody(id) ?? prepared.parts, f.projection.checkpoint())
  const parts = f.reopen().parts(id)!
  expect(parts).toContainEqual(expect.objectContaining({ toolCallId: 'A', state: 'output-error', input: {} }))
  const tool = parts.find((part) => 'toolCallId' in part && part.toolCallId === 'A')!
  expect((tool as any).approval).toBeUndefined()
  expect((tool as any).approved).toBeUndefined()
  expect(parts.filter((part) => isToolUIPart(part) && part.state === 'approval-requested')).toEqual([])
  expect(parts.filter((part) => 'approval' in part)).toEqual([])
})

it.each([true, false])('projects a late native tool output according to the host approval (%s)', (approved) => {
  const f = fixture()
  const id = f.reply()
  const tool = { type: 'dynamic-tool', toolName: 'read', toolCallId: 'A', input: {} } as const
  f.projection.accept(
    f.update([{ id: 'native', role: 'assistant', parts: [{ ...tool, state: 'input-available' }] }]),
    id
  )
  f.projection.resolveToolApproval('A', 'decision', approved)
  const [change] = f.projection.changePart({
    type: 'message.tool-output',
    part: 0,
    ref: { session: { backendId: runtimeId('test'), id: runtimeId('thread') }, id: runtimeId('native') },
    tool: { ...tool, state: 'output-available', output: 'sensitive result' }
  })
  if (approved)
    expect(change?.patch).toMatchObject({
      part: { state: 'output-available', approval: { id: 'decision', approved: true } }
    })
  else {
    expect(change).toBeUndefined()
    expect(f.projection.parts(id)).toMatchObject([{ state: 'output-denied', output: undefined }])
  }
})

it.each([true, false])('keeps a real approval decision (%s) ahead of retirement', (approved) => {
  const f = fixture()
  const id = f.reply()
  f.projection.accept(f.update([text('native', 'Running')]), id)
  f.projection.control(id, { type: 'tool-input-available', toolCallId: 'A', toolName: 'Bash', input: {} })
  f.projection.control(id, { type: 'tool-approval-request', toolCallId: 'A', approvalId: 'approval' })
  f.projection.resolveToolApproval('A', 'approval', approved)
  expect(f.projection.retireToolApproval('A')).toBe(false)
  expect(f.projection.parts(id)).toContainEqual(
    expect.objectContaining({
      toolCallId: 'A',
      state: approved ? 'approval-responded' : 'output-denied',
      approval: { id: 'approval', approved }
    })
  )
})

// Canonicalizing a pre-steer source must not move it to the new product reply.
it('keeps source ownership across steer, canonical replacement and replay', () => {
  const f = fixture()
  const first = f.reply()
  const second = f.reply()
  f.projection.accept(f.update([text('live:1', 'Before')]), first)
  f.projection.accept(
    f.update([text('native:1', 'Before'), text('native:2', 'After')], { replaces: { 'live:1': 'native:1' } }),
    second
  )
  expect(f.projection.parts(first)).toEqual(text('', 'Before').parts)
  expect(f.projection.parts(second)).toEqual(text('', 'After').parts)
  f.save(first)
  f.save(second)
  const restored = f.reopen()
  expect(
    restored.accept(f.update([text('native:1', 'Before'), text('native:2', 'After')], { live: [] }), second).size
  ).toBe(0)
  expect(restored.parts(first)).toEqual(text('', 'Before').parts)
  expect(restored.parts(second)).toEqual(text('', 'After').parts)
})

// Compaction narrows model context; only explicit retraction can hide saved content, even on reopen.
it('retains absent archive content but persists explicit removal', () => {
  const f = fixture()
  const id = f.reply()
  f.projection.accept(f.update([text('native:1', 'Withdrawn'), text('native:2', 'Retained')]), id)
  f.projection.accept(f.update([text('native:2', 'Retained')], { live: [] }), id)
  expect(f.projection.parts(id)).toHaveLength(2)
  f.projection.accept(f.update([text('native:2', 'Retained')], { live: [], removed: ['native:1'] }))
  f.save(id)
  const restored = f.reopen()
  restored.accept(f.update([text('native:1', 'Withdrawn')]), id)
  expect(restored.parts(id)).toEqual(text('', 'Retained').parts)
})

// A terminal AI SDK snapshot captured before a retraction must not restore the discarded body.
it('persists the latest replacement and checkpoint atomically at turn completion', () => {
  const f = fixture()
  const id = f.reply()
  const backend = new AgentSessionMessageBackend({
    sessionId: f.sessionId,
    assistantMessageId: id,
    projection: () => f.projection.checkpoint(),
    partBody: (messageId) => f.projection.partBody(messageId)
  })
  f.projection.accept(f.update([text('native:1', 'Old')]), id)
  f.projection.accept(f.update([text('native:2', 'New')], { removed: ['native:1'] }), id)
  backend.persistAssistant({
    finalMessage: { id, role: 'assistant', parts: f.projection.parts(id)! },
    status: 'success'
  })
  expect(messages.getSessionMessage(f.sessionId, id).data.parts).toEqual(text('', 'New').parts)
  expect(f.reopen().parts(id)).toEqual(text('', 'New').parts)
})

// A stale writer must not publish a checkpoint that references rolled-back message contents.
it('rolls back the message write when the checkpoint belongs to another session', () => {
  const f = fixture()
  const id = f.reply()
  const another = fixture()
  expect(() =>
    messages.replaceMessageParts(f.sessionId, id, text('', 'Invalid').parts, another.projection.checkpoint())
  ).toThrow()
  expect(messages.getSessionMessage(f.sessionId, id).data.parts).toEqual([])
})

// Whole native messages replace only legacy sources with a proven common product owner.
it('migrates saved block ownership without duplicating content or changing the product reply', () => {
  const f = fixture()
  const id = f.reply()
  f.projection.accept(f.update([text('uuid:0', 'Before'), text('uuid:1', 'After')]), id)
  f.save(id)
  const saved = f.projection.checkpoint()
  const baseline = f.projection.replyEntries(id)!
  contexts.saveRootProjectionTx(dbh.db, f.sessionId, {
    ...saved,
    root: {
      removed: [],
      sources: { 'uuid:0': { messageId: id, offset: 0, count: 1 }, 'uuid:1': { messageId: id, offset: 1, count: 1 } }
    }
  })
  const restored = f.reopen()
  const partsBefore = restored.replyEntries(id)!
  const message = { ...text('uuid', 'Before'), parts: [...text('', 'Before').parts, ...text('', 'After').parts] }
  const update = f.update([message], {
    live: [],
    legacy: { 'uuid:0': { messageId: 'uuid' }, 'uuid:1': { messageId: 'uuid' } }
  })
  const changed = restored.accept(update)
  expect([...changed.keys()]).toEqual([id])
  expect(partsBefore).toEqual(baseline)
  expect(changed.get(id)).toEqual(partsBefore)
  expect(restored.parts(id)).toEqual(message.parts)
  expect(Object.keys(restored.checkpoint().root.sources)).toEqual(['uuid'])
  expect(restored.checkpoint().root.version).toBe(3)
  expect(restored.accept(update).size).toBe(0)
})

// Child approvals have no native root part; their task attribution must survive projection.
it('preserves the source metadata of an unprojected child approval', () => {
  const f = fixture()
  const id = f.reply()
  f.projection.accept(f.update([text('root-answer', 'Delegating work')]), id)
  const metadata = {
    cherry: {
      transport: 'pi-agent',
      parentToolCallId: 'spawn',
      commandPolicy: { cwd: '/work', revision: '1', reason: 'Risky command', rules: [] }
    }
  }
  f.projection.control(id, {
    type: 'tool-input-available',
    toolCallId: 'child-shell',
    toolName: 'bash',
    input: { command: 'pwd' },
    providerExecuted: true,
    providerMetadata: metadata
  })
  f.projection.control(id, { type: 'tool-approval-request', toolCallId: 'child-shell', approvalId: 'approval-child' })
  expect(f.projection.parts(id)).toContainEqual(
    expect.objectContaining({ toolCallId: 'child-shell', callProviderMetadata: metadata })
  )
  f.save(id)
  expect(f.reopen().parts(id)).toContainEqual(
    expect.objectContaining({ toolCallId: 'child-shell', callProviderMetadata: metadata })
  )
})

// The approval request can arrive before its tool source; keep enough input to render the card.
it('builds an approval card from the approval input when no tool source was projected', () => {
  const f = fixture()
  const id = f.reply()
  const questions = [
    {
      question: 'Which database?',
      header: 'Database',
      options: [{ label: 'SQLite' }, { label: 'Postgres' }],
      multiSelect: false
    }
  ]
  f.projection.control(id, {
    type: 'tool-input-available',
    toolCallId: 'ask-1',
    toolName: 'AskUserQuestion',
    input: { questions },
    providerExecuted: true,
    dynamic: true
  })
  f.projection.control(id, { type: 'tool-approval-request', approvalId: 'approval-1', toolCallId: 'ask-1' })

  expect(f.projection.parts(id)).toEqual([
    expect.objectContaining({
      type: 'dynamic-tool',
      toolName: 'AskUserQuestion',
      toolCallId: 'ask-1',
      state: 'approval-requested',
      input: { questions },
      approval: { id: 'approval-1' }
    })
  ])
})

it('updates a live compaction marker in place and saves its stable identity only on completion', () => {
  const f = fixture()
  const id = f.reply()
  const started = f.projection.control(id, {
    type: 'data-compaction-anchor',
    id: 'fold',
    data: { phase: 'agent-session', status: 'compacting' }
  })
  if (!started || started === 'reconcile') throw new Error('Missing marker insertion')
  expect(started.completed).toBeUndefined()
  const initial = f.projection.replyEntries(id)![0]
  const completed = f.projection.control(id, {
    type: 'data-compaction-anchor',
    id: 'fold',
    data: { phase: 'agent-session', status: 'done' }
  })
  if (!completed || completed === 'reconcile') throw new Error('Missing marker completion')
  expect(completed.patch).toMatchObject({ type: 'part-put', partId: initial.partId })
  expect(completed.completed).toMatchObject({ partId: initial.partId, pos: initial.pos })
  expect(f.projection.replyEntries(id)).toHaveLength(1)
  f.save(id)
  expect(messages.getStoredMessagePartFacts(f.sessionId, id).map((part) => part.partId)).toEqual([initial.partId])
})

it('keeps part IDs unique when a retried or multi-step turn reuses toolCallId values', () => {
  const f = fixture()
  const firstReply = f.reply()
  const tool = (toolCallId: string, output: string): CherryUIMessage['parts'][number] => ({
    type: 'dynamic-tool',
    toolName: 'read',
    toolCallId,
    state: 'output-available',
    input: {},
    output
  })

  // Multi-step / retried turn: two native sources in the same reply reuse the same toolCallId,
  // and a single native source also contains two parts with the same toolCallId.
  f.projection.accept(
    f.update([
      { id: 'step-1', role: 'assistant', parts: [tool('call_0', 'attempt-1'), tool('call_0', 'attempt-1b')] },
      { id: 'step-2', role: 'assistant', parts: [tool('call_0', 'attempt-2')] }
    ]),
    firstReply
  )

  // Live streaming step on a new source reusing the same toolCallId in the same reply.
  f.projection.accept(f.update([{ id: 'step-3', role: 'assistant', parts: [] }]), firstReply)
  f.projection.changePart({
    type: 'message.tool-output',
    part: 0,
    ref: { session: { backendId: runtimeId('test'), id: runtimeId('thread') }, id: runtimeId('step-3') },
    tool: {
      type: 'dynamic-tool',
      toolName: 'read',
      toolCallId: 'call_0',
      state: 'output-available',
      input: {},
      output: 'attempt-3'
    }
  })

  const firstPlacement = f.projection.partPlacement(firstReply)!
  expect(new Set(firstPlacement.partIds).size).toBe(firstPlacement.partIds.length)
  expect(firstPlacement.partIds).toHaveLength(4)
  f.save(firstReply)

  // A subsequent turn reusing the same provider-generated toolCallId must not reuse the previous turn's partId.
  const secondReply = f.reply()
  f.projection.accept(f.update([{ id: 'turn-2', role: 'assistant', parts: [tool('call_0', 'turn-2')] }]), secondReply)
  const secondPlacement = f.projection.partPlacement(secondReply)!
  expect(secondPlacement.partIds).toHaveLength(1)
  expect(firstPlacement.partIds).not.toContain(secondPlacement.partIds[0])
  f.save(secondReply)
})

it('keeps part IDs unique when a native source contains duplicate identified data parts', () => {
  const f = fixture()
  const replyId = f.reply()
  const errorPart = (message: string): CherryUIMessage['parts'][number] => ({
    type: 'data-error',
    id: 'same-id',
    data: { name: 'Error', message, stack: null }
  })

  f.projection.accept(
    f.update([{ id: 'native', role: 'assistant', parts: [errorPart('first'), errorPart('second')] }]),
    replyId
  )

  const placement = f.projection.partPlacement(replyId)!
  expect(placement.partIds).toHaveLength(2)
  expect(new Set(placement.partIds).size).toBe(2)
  f.save(replyId)

  // Re-accepting the same duplicate-id pair preserves unique part IDs.
  f.projection.accept(
    f.update([{ id: 'native', role: 'assistant', parts: [errorPart('first-updated'), errorPart('second-updated')] }]),
    replyId
  )
  const updated = f.projection.partPlacement(replyId)!
  expect(updated.partIds).toHaveLength(2)
  expect(new Set(updated.partIds).size).toBe(2)
  f.save(replyId)
})

it('repairs overlapping or duplicate part IDs when restoring a checkpointed session', () => {
  const f = fixture()
  const replyId = f.reply()
  f.projection.accept(f.update([text('src-1', 'First'), text('src-2', 'Second')]), replyId)
  f.save(replyId)
  const [firstPartId, secondPartId] = f.projection.partPlacement(replyId)!.partIds
  const saved = f.projection.checkpoint()

  // Simulate a corrupted checkpoint where two sources claim the same partId and one lists a duplicate.
  contexts.saveRootProjectionTx(dbh.db, f.sessionId, {
    ...saved,
    root: {
      version: 3,
      removed: [],
      sources: {
        'src-1': { messageId: replyId, partIds: [firstPartId, firstPartId] },
        'src-2': { messageId: replyId, partIds: [firstPartId, secondPartId] }
      }
    }
  })

  const restored = f.reopen()
  const restoredPlacement = restored.partPlacement(replyId)!
  expect(restoredPlacement.partIds).toEqual([firstPartId, secondPartId])
  expect(new Set(restoredPlacement.partIds).size).toBe(2)
  saveProjection(f.sessionId, replyId, restored)
})

it('hands off a persisted extra approval tool part to a live changePart without duplicating its partId', () => {
  const f = fixture()
  const replyId = f.reply()
  f.projection.accept(f.update([text('native', 'Running')]), replyId)
  f.projection.control(replyId, { type: 'tool-input-available', toolCallId: 'A', toolName: 'Bash', input: {} })
  f.projection.control(replyId, { type: 'tool-approval-request', toolCallId: 'A', approvalId: 'approval' })
  const prepared = f.projection.prepare(
    { id: replyId, role: 'assistant', parts: f.projection.parts(replyId)! },
    'paused'
  )
  messages.replaceMessageParts(
    f.sessionId,
    replyId,
    f.projection.partBody(replyId) ?? prepared.parts,
    f.projection.checkpoint()
  )

  const restored = f.reopen()
  restored.changePart({
    type: 'message.tool-output',
    part: 1,
    ref: { session: { backendId: runtimeId('test'), id: runtimeId('thread') }, id: runtimeId('native') },
    tool: {
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'A',
      state: 'output-available',
      input: {},
      output: 'ok'
    }
  })

  const placement = restored.partPlacement(replyId)!
  expect(new Set(placement.partIds).size).toBe(placement.partIds.length)
  saveProjection(f.sessionId, replyId, restored)
})

it('keeps part IDs unique across multiple legacy source merges sharing toolCallId in the same reply', () => {
  const f = fixture()
  const replyId = f.reply()
  const tool = (output: string): CherryUIMessage['parts'][number] => ({
    type: 'dynamic-tool',
    toolName: 'read',
    toolCallId: 'call_0',
    state: 'output-available',
    input: {},
    output
  })
  f.projection.accept(
    f.update([
      { id: 'old-1a', role: 'assistant', parts: [tool('one')] },
      { id: 'old-1b', role: 'assistant', parts: [text('x', 'x').parts[0]] },
      { id: 'old-2a', role: 'assistant', parts: [tool('two')] },
      { id: 'old-2b', role: 'assistant', parts: [text('y', 'y').parts[0]] }
    ]),
    replyId
  )
  f.save(replyId)

  const restored = f.reopen()
  const changed = restored.accept(
    f.update(
      [
        { id: 'merged-1', role: 'assistant', parts: [tool('one'), text('x', 'x').parts[0]] },
        { id: 'merged-2', role: 'assistant', parts: [tool('two'), text('y', 'y').parts[0]] }
      ],
      {
        live: [],
        legacy: {
          'old-1a': { messageId: 'merged-1' },
          'old-1b': { messageId: 'merged-1' },
          'old-2a': { messageId: 'merged-2' },
          'old-2b': { messageId: 'merged-2' }
        }
      }
    )
  )

  const entries = changed.get(replyId)!
  expect(entries).toHaveLength(4)
  expect(new Set(entries.map((entry) => entry.partId)).size).toBe(4)
  saveProjection(f.sessionId, replyId, restored)
})

it('isolates pending tool identity and approval decisions when later turns reuse toolCallId', () => {
  const f = fixture()
  const firstReply = f.reply()
  f.projection.accept(f.update([text('turn-1', 'Turn 1')]), firstReply)
  f.projection.control(firstReply, { type: 'tool-input-available', toolCallId: 'call_0', toolName: 'Bash', input: {} })
  f.projection.control(firstReply, { type: 'tool-approval-request', toolCallId: 'call_0', approvalId: 'approval-1' })
  f.projection.resolveToolApproval('call_0', 'approval-1', false)
  const firstPartIds = f.projection.partPlacement(firstReply)!.partIds
  expect(firstPartIds).toHaveLength(2)

  // Second reply reuses the exact same short toolCallId `call_0`.
  const secondReply = f.reply()
  f.projection.accept(
    f.update([
      {
        id: 'turn-2',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'Bash',
            toolCallId: 'call_0',
            state: 'output-available',
            input: {},
            output: 'ok'
          }
        ]
      }
    ]),
    secondReply
  )

  // First reply must still own its distinct partIds without borrowing secondReply's partId,
  // and secondReply's tool output must not be falsely marked output-denied by firstReply's rejection.
  const firstAfter = f.projection.partPlacement(firstReply)!.partIds
  const secondAfter = f.projection.partPlacement(secondReply)!.partIds
  expect(firstAfter).toEqual(firstPartIds)
  expect(firstAfter).not.toContain(secondAfter[0])
  expect(f.projection.parts(secondReply)).toMatchObject([{ state: 'output-available', output: 'ok' }])
})

it('preserves unanswered approval cards across snapshot handoff, live-edit handoff, and native source retraction', () => {
  const f = fixture()
  const inputTool = (
    toolCallId: string,
    input: Record<string, unknown> = {}
  ): Extract<CherryUIMessage['parts'][number], { type: 'dynamic-tool' }> => ({
    type: 'dynamic-tool',
    toolName: 'Bash',
    toolCallId,
    state: 'input-available',
    input
  })

  // 1. Approval-before-native surviving snapshot handoff + follow-up input-available snapshot.
  const snapReply = f.reply()
  f.projection.control(snapReply, {
    type: 'tool-input-available',
    toolCallId: 'snap-call',
    toolName: 'Bash',
    input: {}
  })
  f.projection.control(snapReply, { type: 'tool-approval-request', toolCallId: 'snap-call', approvalId: 'app-snap' })
  const snapSlotBefore = f.projection.partPlacement(snapReply)!.partIds
  f.projection.accept(
    f.update([{ id: 'snap-src', role: 'assistant', parts: [inputTool('snap-call', { cmd: 'pwd' })] }]),
    snapReply
  )
  expect(f.projection.partPlacement(snapReply)!.partIds).toEqual(snapSlotBefore)
  expect(f.projection.parts(snapReply)).toMatchObject([
    { toolCallId: 'snap-call', state: 'approval-requested', approval: { id: 'app-snap' } }
  ])
  f.projection.accept(
    f.update([
      { id: 'snap-src', role: 'assistant', parts: [inputTool('snap-call', { cmd: 'ls' }), text('t', 'Wait').parts[0]] }
    ]),
    snapReply
  )
  expect(f.projection.parts(snapReply)).toMatchObject([
    { toolCallId: 'snap-call', state: 'approval-requested', approval: { id: 'app-snap' } },
    { type: 'text', text: 'Wait' }
  ])
  f.projection.resolveToolApproval('snap-call', 'app-snap', true)
  expect(f.projection.parts(snapReply)?.[0]).toMatchObject({
    state: 'approval-responded',
    approval: { id: 'app-snap', approved: true }
  })

  // 2. Approval-before-native surviving live-edit handoff + follow-up live edit.
  const liveReply = f.reply()
  f.projection.accept(f.update([text('live-src', 'Step')]), liveReply)
  f.projection.control(liveReply, {
    type: 'tool-input-available',
    toolCallId: 'live-call',
    toolName: 'Bash',
    input: {}
  })
  f.projection.control(liveReply, { type: 'tool-approval-request', toolCallId: 'live-call', approvalId: 'app-live' })
  const liveRef = {
    session: { backendId: runtimeId<'backend'>('test'), id: runtimeId<'thread'>('thread') },
    id: runtimeId<'item'>('live-src')
  }
  const firstEdit = f.projection.changePart({
    type: 'message.parts',
    ref: liveRef,
    changes: [{ type: 'put', part: 1, value: inputTool('live-call', { cmd: 'whoami' }) }]
  })
  expect(firstEdit[0]?.patch).toMatchObject({
    part: { toolCallId: 'live-call', state: 'approval-requested', approval: { id: 'app-live' } }
  })
  const secondEdit = f.projection.changePart({
    type: 'message.parts',
    ref: liveRef,
    changes: [{ type: 'put', part: 1, value: inputTool('live-call', { cmd: 'id' }) }]
  })
  expect(secondEdit[0]?.patch).toMatchObject({
    part: { toolCallId: 'live-call', state: 'approval-requested', approval: { id: 'app-live' } }
  })

  // 3. Native source retraction keeps unanswered approval card visible until settled.
  const retractReply = f.reply()
  f.projection.accept(
    f.update([{ id: 'retract-src', role: 'assistant', parts: [inputTool('ret-call')] }]),
    retractReply
  )
  f.projection.control(retractReply, {
    type: 'tool-approval-request',
    toolCallId: 'ret-call',
    approvalId: 'app-retract'
  })
  f.projection.accept(f.update([], { removed: ['retract-src'] }), retractReply)
  expect(f.projection.parts(retractReply)).toMatchObject([
    { toolCallId: 'ret-call', state: 'approval-requested', approval: { id: 'app-retract' } }
  ])
  f.projection.resolveToolApproval('ret-call', 'app-retract', true)
  expect(f.projection.parts(retractReply)).toMatchObject([
    { toolCallId: 'ret-call', state: 'approval-responded', approval: { id: 'app-retract', approved: true } }
  ])
})

it('archives and reopens two oversized tool outputs sharing the same toolCallId by partId', () => {
  const f = fixture()
  const replyId = f.reply()
  const outputA = { content: 'A'.repeat(40_000) }
  const outputB = { content: 'B'.repeat(40_000) }
  const completedTool = (output: { content: string }): CherryUIMessage['parts'][number] => ({
    type: 'dynamic-tool',
    toolName: 'Read',
    toolCallId: 'dup-call',
    state: 'output-available',
    input: {},
    output
  })

  f.projection.accept(
    f.update([{ id: 'src-dup', role: 'assistant', parts: [completedTool(outputA), completedTool(outputB)] }]),
    replyId
  )
  f.save(replyId)

  const stored = messages.getStoredMessageParts(f.sessionId, replyId)
  expect(stored).toHaveLength(2)
  expect(stored[0].partId).not.toBe(stored[1].partId)
  expect(messages.getSessionToolOutput(f.sessionId, replyId, 'dup-call', stored[0].partId)).toEqual({
    found: true,
    output: outputA
  })
  expect(messages.getSessionToolOutput(f.sessionId, replyId, 'dup-call', stored[1].partId)).toEqual({
    found: true,
    output: outputB
  })
  expect(
    messages.getSessionToolOutputRange(f.sessionId, replyId, 'dup-call', 0, stored[0].partId)?.bytes.toString()
  ).toContain('A'.repeat(100))
  expect(
    messages.getSessionToolOutputRange(f.sessionId, replyId, 'dup-call', 0, stored[1].partId)?.bytes.toString()
  ).toContain('B'.repeat(100))
  expect(messages.getSessionMessage(f.sessionId, replyId).data.parts).toEqual([
    completedTool(outputA),
    completedTool(outputB)
  ])
  expect(messages.listSessionMessages(f.sessionId).items.find((item) => item.id === replyId)?.data.parts).toEqual([
    completedTool(outputA),
    completedTool(outputB)
  ])
})

it('restores checkpoints with coexisting legacy/canonical sources or overlapping sources without corrupting save or part:1 edits', () => {
  // 1. Legacy + canonical sources both present in the restored ledger before mergeSources.
  const f1 = fixture()
  const reply1 = f1.reply()
  f1.projection.accept(f1.update([text('old-src', 'Legacy'), text('canon-src', 'Canonical')]), reply1)
  f1.save(reply1)

  const restored1 = f1.reopen()
  const merged = restored1.accept(
    f1.update([{ id: 'canon-src', role: 'assistant', parts: [text('canon-src', 'Merged canonical').parts[0]] }], {
      live: [],
      legacy: { 'old-src': { messageId: 'canon-src' } }
    }),
    reply1
  )
  const mergedEntries = merged.get(reply1)!
  expect(mergedEntries).toHaveLength(1)
  expect(new Set(mergedEntries.map((entry) => entry.partId)).size).toBe(1)
  saveProjection(f1.sessionId, reply1, restored1)
  expect(messages.getSessionMessage(f1.sessionId, reply1).data.parts).toEqual(text('', 'Merged canonical').parts)

  // 2. Overlapping checkpoint sources preserve native index 1 of the second source for post-restore live edits.
  const f2 = fixture()
  const reply2 = f2.reply()
  f2.projection.accept(
    f2.update([
      { id: 'src-a', role: 'assistant', parts: [text('p0', 'A0').parts[0], text('p1', 'Overlap').parts[0]] },
      { id: 'src-b', role: 'assistant', parts: [text('p2', 'B1').parts[0]] }
    ]),
    reply2
  )
  f2.save(reply2)
  const [p0Id, p1Id, p2Id] = f2.projection.partPlacement(reply2)!.partIds
  const saved2 = f2.projection.checkpoint()
  contexts.saveRootProjectionTx(dbh.db, f2.sessionId, {
    ...saved2,
    root: {
      version: 3,
      removed: [],
      sources: {
        'src-a': { messageId: reply2, partIds: [p0Id, p1Id] },
        'src-b': { messageId: reply2, partIds: [p1Id, p2Id] }
      }
    }
  })

  const restored2 = f2.reopen()
  const edited = restored2.changePart({
    type: 'message.parts',
    ref: {
      session: { backendId: runtimeId<'backend'>('test'), id: runtimeId<'thread'>('thread') },
      id: runtimeId<'item'>('src-b')
    },
    changes: [{ type: 'correct', part: 1, kind: 'text', text: 'Updated B1', state: 'done' }]
  })
  expect(edited[0]?.patch).toMatchObject({
    type: 'part-correct',
    partId: p2Id,
    part: { type: 'text', text: 'Updated B1' }
  })
  saveProjection(f2.sessionId, reply2, restored2)
  expect(messages.getSessionMessage(f2.sessionId, reply2).data.parts).toEqual([
    { type: 'text', text: 'A0', state: 'done' },
    { type: 'text', text: 'Overlap', state: 'done' },
    { type: 'text', text: 'Updated B1', state: 'done' }
  ])
})

it.each([
  { path: 'reopen', trigger: 'metadata', taskId: '1' },
  { path: 'reopen', trigger: 'output', taskId: '7' },
  { path: 'committed reply', trigger: 'output', taskId: '7' },
  { path: 'same reply', trigger: 'metadata', taskId: '1' }
])('retains an offloaded TaskCreate title after $path ($trigger)', ({ path, trigger, taskId }) => {
  const f = fixture()
  const reply1 = f.reply()
  const large = 'x'.repeat(40 * 1024)
  const subject = 'Build shared projector'
  f.projection.accept(
    f.update([
      {
        id: 'native-create',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'Read',
            toolCallId: 'read',
            state: 'output-available',
            input: {},
            output: 'UNRELATED_LIVE_SENTINEL' + large
          },
          {
            type: 'dynamic-tool',
            toolName: 'TaskCreate',
            toolCallId: 'create',
            state: 'output-available',
            input: { subject },
            output: { task: { id: taskId, subject }, ...(trigger === 'output' && { details: large }) },
            ...(trigger === 'metadata' && { resultProviderMetadata: { provider: { details: large } } })
          }
        ]
      }
    ]),
    reply1
  )

  if (path === 'same reply') {
    const completed = f.projection.completions(f.projection.replyEntries(reply1)!)
    expect(messages.saveCompletedMessageParts(f.sessionId, reply1, completed)).toBe(true)
    f.projection.committed(reply1, completed.parts)
  } else {
    f.save(reply1)
    f.projection.committedReply(reply1)
  }

  const column = agentSessionToolOutputTable.output
  const decode = column.mapFromDriverValue.bind(column)
  const guard = vi.spyOn(column, 'mapFromDriverValue').mockImplementation((raw) => {
    if (typeof raw === 'string' && raw.includes('UNRELATED_LIVE_SENTINEL')) throw new Error('Decoded unrelated Read')
    return decode(raw)
  })
  try {
    const projection = path === 'reopen' ? f.reopen() : f.projection
    const target = path === 'same reply' ? reply1 : f.reply()
    projection.accept(
      f.update([
        {
          id: 'native-update',
          role: 'assistant',
          parts: [
            {
              type: 'dynamic-tool',
              toolName: 'TaskUpdate',
              toolCallId: 'update',
              state: 'output-available',
              input: { taskId, status: 'completed' },
              output: { success: true }
            }
          ]
        }
      ]),
      target
    )
    expect(projection.parts(target)).toContainEqual({
      type: 'data-agent-plan',
      id: 'task-plan',
      data: { entries: [{ id: taskId, content: subject, status: 'completed' }] }
    })
    for (const entries of [messages.getStoredMessageParts(f.sessionId, reply1), projection.replyEntries(reply1)!]) {
      for (const toolCallId of ['read', 'create']) {
        const entry = entries.find(({ payload }) => isToolUIPart(payload) && payload.toolCallId === toolCallId)
        expect(entry?.payload).toMatchObject({
          output: {
            $deferredToolResult: { toolCallId, partId: entry?.partId },
            ...(toolCallId === 'create' && trigger === 'metadata' && { archivedProviderMetadata: true })
          }
        })
      }
    }
  } finally {
    guard.mockRestore()
  }
})

it('synthesizes data-agent-plan for live todo_write and cross-turn TaskUpdate after reopen, and fills legacy history on read', () => {
  const f = fixture()
  const reply1 = f.reply()
  f.projection.accept(
    f.update([
      {
        id: 'turn-1',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 'create-1',
            toolName: 'TaskCreate',
            state: 'output-available',
            input: { subject: 'Build shared projector', activeForm: 'Building shared projector' },
            output: { task: { id: '1', subject: 'Build shared projector' } }
          } as unknown as CherryUIMessage['parts'][number]
        ]
      }
    ]),
    reply1
  )
  expect(f.projection.parts(reply1)).toContainEqual({
    type: 'data-agent-plan',
    id: 'task-plan',
    data: {
      entries: [
        {
          id: '1',
          content: 'Build shared projector',
          status: 'pending',
          activeForm: 'Building shared projector'
        }
      ]
    }
  })
  f.save(reply1)

  const reopened = f.reopen()
  const reply2 = f.reply()
  reopened.accept(
    f.update([
      {
        id: 'turn-2',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 'update-1',
            toolName: 'TaskUpdate',
            state: 'output-available',
            input: { taskId: '1', status: 'completed' },
            output: { success: true }
          } as unknown as CherryUIMessage['parts'][number]
        ]
      }
    ]),
    reply2
  )
  expect(reopened.parts(reply2)).toContainEqual({
    type: 'data-agent-plan',
    id: 'task-plan',
    data: {
      entries: [
        {
          id: '1',
          content: 'Build shared projector',
          status: 'completed',
          activeForm: 'Building shared projector'
        }
      ]
    }
  })
  saveProjection(f.sessionId, reply2, reopened)

  const liveTodoReply = f.reply()
  reopened.accept(
    f.update([
      {
        id: 'turn-3',
        role: 'assistant',
        parts: []
      }
    ]),
    liveTodoReply
  )
  const livePatches = reopened.changePart({
    type: 'message.parts',
    ref: {
      session: { backendId: runtimeId<'backend'>('test'), id: runtimeId<'thread'>('thread') },
      id: runtimeId<'item'>('turn-3')
    },
    changes: [
      {
        type: 'put',
        part: 0,
        value: {
          type: 'dynamic-tool',
          toolCallId: 'todo-live',
          toolName: 'todo_write',
          state: 'input-available',
          input: { todos: [{ content: 'Live step', status: 'in_progress' }] },
          callProviderMetadata: {
            cherry: {
              transport: 'acp',
              canonicalTool: {
                kind: 'todo_write',
                rawName: 'todo_write',
                todos: [{ content: 'Live step', status: 'in_progress', activeForm: 'Running live step' }]
              }
            }
          }
        }
      }
    ]
  })
  expect(livePatches.map((entry) => entry.patch)).toContainEqual(
    expect.objectContaining({
      type: 'part-add',
      part: {
        type: 'data-agent-plan',
        id: 'task-plan',
        data: {
          entries: [
            {
              id: 'todo:0:Live step',
              content: 'Live step',
              status: 'in_progress',
              activeForm: 'Running live step'
            }
          ]
        }
      }
    })
  )

  const legacyReply = messages.saveMessage({
    sessionId: f.sessionId,
    message: {
      role: 'assistant',
      status: 'success',
      data: {
        parts: [
          {
            type: 'dynamic-tool',
            toolCallId: 'legacy-todo',
            toolName: 'TodoWrite',
            state: 'output-available',
            input: { todos: [{ content: 'Legacy step', status: 'completed' }] }
          } as unknown as CherryUIMessage['parts'][number]
        ]
      }
    }
  }).id
  const history = messages.listSessionMessages(f.sessionId, { deferToolOutputs: true })
  const restoredLegacy = history.items.find((item) => item.id === legacyReply)
  expect(restoredLegacy?.data.parts).toContainEqual({
    type: 'data-agent-plan',
    id: 'task-plan',
    data: {
      entries: [{ id: 'todo:0:Legacy step', content: 'Legacy step', status: 'completed' }]
    }
  })
})

const workBuddyText = 'Task ID: 7\nSubject: MCV Inspection Detail\nStatus: completed\nDescription: Inspect'
it.each([
  ['Claude', { task: { id: '7', subject: 'MCV Inspection Detail', status: 'completed', description: 'Inspect' } }],
  ['WorkBuddy typed', { type: 'text', text: workBuddyText }],
  ['WorkBuddy envelope', { output: workBuddyText }]
] as const)(
  'adds %s TaskGet plans only on repeated history reads and preserves stored part IDs and payloads',
  (_, output) => {
    const f = fixture()
    const id = f.reply()
    const query: CherryUIMessage['parts'][number] = {
      type: 'dynamic-tool',
      toolName: 'TaskGet',
      toolCallId: 'get-7',
      state: 'output-available',
      input: { taskId: '7' },
      output
    }
    const parts = [query, ...text('', 'Query completed.').parts]
    f.projection.accept(f.update([{ id: 'source', role: 'assistant', parts }]), id)
    expect(f.projection.parts(id)).toMatchObject(parts)
    f.save(id)
    const stored = () => messages.getStoredMessageParts(f.sessionId, id)
    const serialized = () =>
      JSON.stringify(
        dbh.sqlite
          .prepare('SELECT id, seq, pos, payload FROM agent_session_message_part WHERE message_id = ? ORDER BY seq')
          .all(id)
      )
    const original = serialized()
    const before = stored()
    expect(before.map((row) => row.payload)).toMatchObject(parts)
    const read = () =>
      messages.listSessionMessages(f.sessionId, { deferToolOutputs: true }).items.find((item) => item.id === id)?.data
        .parts
    const first = read()
    expect(first).toMatchObject([
      ...parts,
      {
        type: 'data-agent-plan',
        id: 'task-plan',
        data: { entries: [{ id: '7', content: 'MCV Inspection Detail', status: 'completed' }] }
      }
    ])
    expect(read()).toEqual(first)
    expect(messages.getSessionMessage(f.sessionId, id, { deferToolOutputs: true }).data.parts).toEqual(first)
    expect(serialized()).toBe(original)
    expect(JSON.stringify(stored())).toBe(JSON.stringify(before))
  }
)

type HistoryPart = CherryUIMessage['parts'][number]
const nativePlan: HistoryPart = {
  type: 'data-agent-plan',
  id: 'acp',
  data: { entries: [{ id: '11', content: 'Active', status: 'pending' }] }
}
const createTask = (id: string): HistoryPart => ({
  type: 'dynamic-tool',
  toolName: 'TaskCreate',
  toolCallId: 'create-' + id,
  state: 'output-available',
  input: { subject: 'Task ' + id },
  output: { task: { id } }
})
const lookup: HistoryPart = {
  type: 'dynamic-tool',
  toolName: 'TaskGet',
  toolCallId: 'get',
  state: 'output-available',
  input: { taskId: '7' },
  output: { task: { id: '7', subject: 'Inspect', status: 'completed' } }
}
function lookupHistory(owners: HistoryPart[][], sibling = false) {
  const { sessionId } = fixture()
  const save = (parts: HistoryPart[], parentId?: string) =>
    messages.saveMessage({ sessionId, parentId, message: { role: 'assistant', status: 'success', data: { parts } } }).id
  const prefix = save(text('', 'Start').parts)
  for (const parts of owners) save(parts)
  const id = save([lookup], sibling ? prefix : undefined)
  if (sibling) messages.selectBranch(sessionId, id)
  const deferred = { deferToolOutputs: true }
  const full = messages.listSessionMessages(sessionId, deferred).items.find((item) => item.id === id)!.data.parts
  const page = messages.listSessionMessages(sessionId, { ...deferred, limit: 1 })
  expect(page.items.map((item) => item.id)).toEqual([id])
  expect(page.nextCursor).toBeDefined()
  const older = messages.listSessionMessages(sessionId, { ...deferred, cursor: page.nextCursor })
  const refresh = messages.getSessionMessage(sessionId, id, deferred).data.parts
  return { full, page: page.items[0].data.parts, refresh, older: older.items.flatMap((item) => item.data.parts ?? []) }
}

it.each<[string, HistoryPart[]]>([
  ['native', [nativePlan]],
  ['empty native', [{ type: 'data-agent-plan', id: 'acp', data: { entries: [] } }]],
  [
    'TodoWrite',
    [
      {
        type: 'dynamic-tool',
        toolName: 'TodoWrite',
        toolCallId: 'todo',
        state: 'output-available',
        input: { todos: [{ content: 'Active', status: 'pending' }] },
        output: 'ok'
      }
    ]
  ],
  ['stored snapshot', [{ ...nativePlan, id: 'task-plan' }]],
  ['scoped create', [createTask('11')]]
])('protects an older %s owner on a separate cursor page and single-row refresh', (_, parts) => {
  const result = lookupHistory([parts])
  expect(result.older).toContainEqual(
    parts[0].type === 'data-agent-plan'
      ? parts[0]
      : expect.objectContaining({ type: 'data-agent-plan', id: 'task-plan' })
  )
  expect.soft(result.full).toMatchObject([lookup])
  expect.soft(result.page).toEqual(result.full)
  expect.soft(result.refresh).toEqual(result.full)
})

it('retains other scoped tasks on the lookup page and single-row refresh', () => {
  const result = lookupHistory([[createTask('7'), createTask('11')]])
  expect(result.full).toMatchObject([
    lookup,
    {
      data: {
        entries: [
          { id: '7', content: 'Inspect', status: 'completed' },
          { id: '11', content: 'Task 11', status: 'pending' }
        ]
      }
    }
  ])
  expect.soft(result.page).toEqual(result.full)
  expect.soft(result.refresh).toEqual(result.full)
})

it.each(['removed', 'inactive sibling'])('ignores the %s native plan during lookup replay', (mode) => {
  const result =
    mode === 'removed'
      ? lookupHistory([[nativePlan], [{ type: 'data-agent-plan', id: 'acp', data: { removed: true } }]])
      : lookupHistory([[nativePlan]], true)
  expect(result.full).toMatchObject([lookup, { data: { entries: [{ id: '7', status: 'completed' }] } }])
  expect(result.page).toEqual(result.full)
  expect(result.refresh).toEqual(result.full)
})

const deferred = { deferToolOutputs: true }
const taskEntry = (id: string, status = 'pending') => ({ id, content: 'Task ' + id, status })
const taskGet = (id: string): HistoryPart => ({
  type: 'dynamic-tool',
  toolName: 'TaskGet',
  toolCallId: 'get-' + id,
  state: 'output-available',
  input: { taskId: id },
  output: { task: { id, subject: 'Task ' + id, status: 'completed' } }
})
const taskList = (status: 'pending' | 'completed', ...ids: string[]): HistoryPart => ({
  type: 'dynamic-tool',
  toolName: 'TaskList',
  toolCallId: 'list',
  state: 'output-available',
  input: {},
  output: {
    tasks: ids.map((id) => ({ id, subject: 'Task ' + id, status }))
  }
})
function historyPage(groups: HistoryPart[][]) {
  const { sessionId } = fixture()
  const ids = groups.map(
    (parts) =>
      messages.saveMessage({ sessionId, message: { role: 'assistant', status: 'success', data: { parts } } }).id
  )
  const stored = () =>
    dbh.sqlite
      .prepare('SELECT * FROM agent_session_message_part WHERE session_id = ? ORDER BY message_id, seq')
      .all(sessionId)
  const before = stored()
  const read = (limit: number) => messages.listSessionMessages(sessionId, { ...deferred, limit }).items.toReversed()
  const refresh = () => messages.getSessionMessage(sessionId, ids.at(-1)!, deferred).data.parts
  function check(limit: number) {
    const page = read(limit)
    expect(page.map((item) => item.id)).toEqual(ids.slice(-limit))
    expect(read(limit)).toEqual(page)
    if (limit === 1) expect(refresh()).toEqual(page[0].data.parts)
    expect(stored()).toEqual(before)
    return page.map(({ data }) => data.parts?.find((part) => part.type === 'data-agent-plan')?.data.entries)
  }
  function checkCursorPages() {
    let page = messages.listSessionMessages(sessionId, { ...deferred, limit: 1 })
    const plans = ids.toReversed().map((id, index) => {
      if (index > 0) {
        expect(page.nextCursor).toBeDefined()
        page = messages.listSessionMessages(sessionId, { ...deferred, limit: 1, cursor: page.nextCursor })
      }
      expect(page.items.map((item) => item.id)).toEqual([id])
      return page.items[0].data.parts?.find((part) => part.type === 'data-agent-plan')?.data.entries
    })
    expect(stored()).toEqual(before)
    return plans
  }
  return { sessionId, ids, read, refresh, check, checkCursorPages }
}

it('keeps TaskList after an unrelated lookup on a one-message page and singleton refresh', () => {
  const history = historyPage([[createTask('1')], [taskGet('2'), taskList('completed', '2')]])
  expect(history.check(1)).toEqual([[taskEntry('2', 'completed')]])
})

it('keeps a separate list reply on either side of an unrelated lookup', () => {
  const prior = [createTask('1')]
  const completed = [taskEntry('2', 'completed')]
  expect(historyPage([prior, [taskGet('2')], [taskList('completed', '2')]]).check(2)).toEqual([undefined, completed])
  expect(historyPage([prior, [taskList('completed', '2')], [taskGet('3')]]).check(2)).toEqual([completed, undefined])
})

it.each([
  { ids: ['1', '2'], lookupId: '1' },
  { ids: ['2'], lookupId: '2' }
])('keeps list and lookup plans stable across pages and refresh for task $lookupId', ({ ids, lookupId }) => {
  const history = historyPage([[createTask('1')], [taskList('pending', ...ids)], [taskGet(lookupId)]])
  const expected = [
    [taskEntry('1')],
    ids.map((id) => taskEntry(id)),
    ids.map((id) => taskEntry(id, id === lookupId ? 'completed' : 'pending'))
  ]
  for (const limit of [3, 2, 1]) expect.soft(history.check(limit)).toEqual(expected.slice(-limit))
  expect(history.checkCursorPages()).toEqual(expected.toReversed())
})

it('excludes deleted tasks from later lookups and starts fresh after a lookup', () => {
  const prior = [createTask('7'), createTask('11')]
  const deletion: HistoryPart = {
    type: 'dynamic-tool',
    toolCallId: 'delete-7',
    toolName: 'TaskUpdate',
    state: 'output-available',
    input: { taskId: '7', status: 'deleted' },
    output: { success: true }
  }
  const history = historyPage([prior, [deletion], [taskGet('7')], [taskGet('11')]])
  const expected = [[taskEntry('7'), taskEntry('11')], [taskEntry('11')], undefined, [taskEntry('11', 'completed')]]
  for (const limit of [4, 3, 2, 1]) expect(history.check(limit)).toEqual(expected.slice(-limit))
  expect(historyPage([prior, [taskGet('7')], [createTask('12')]]).check(2)).toEqual([
    [taskEntry('7', 'completed'), taskEntry('11')],
    [taskEntry('12')]
  ])
})

it('ignores scoped tasks on an inactive sibling branch', () => {
  const result = lookupHistory([[createTask('1')]], true)
  expect(result.full).toMatchObject([lookup, { data: { entries: [{ id: '7', status: 'completed' }] } }])
  expect(result.page).toEqual(result.full)
  expect(result.refresh).toEqual(result.full)
})

it.each([
  ['dynamic-tool', 'ACP: TaskCreate\t'],
  ['dynamic-tool', 'ACP: \n\tTaskCreate\u00A0'],
  ['dynamic-tool', 'ACP: \u2028TaskCreate\uFEFF'],
  ['tool-ACP: TaskCreate\t', undefined]
] as const)('replays whitespace-trimmed legacy creation from %s / %s', (type, toolName) => {
  const owner = { ...createTask('11'), type, toolName } as HistoryPart
  const history = historyPage([[owner], [taskGet('7')]])
  const full = history.read(2)
  expect(full[0].data.parts?.at(-1)).toMatchObject({ data: { entries: [taskEntry('11')] } })
  expect(full[1].data.parts).toHaveLength(1)
  expect(history.read(1)[0].data.parts).toEqual(full[1].data.parts)
  expect(history.check(1)).toEqual([undefined])
})

it('skips unrelated tool payloads on page and singleton reads while replaying canonical lookup siblings', () => {
  const unrelated = ['Bash', 'Read', 'ACP: Bash\t', 'ACP: Read\u00A0'].map(
    (toolName, index): HistoryPart => ({
      type: 'dynamic-tool',
      toolName,
      toolCallId: 'unrelated-' + index,
      state: 'output-available',
      input: {},
      output: 'ignored'
    })
  )
  const alias: HistoryPart = {
    type: 'dynamic-tool',
    toolName: 'lookup',
    toolCallId: 'alias',
    state: 'output-available',
    input: {},
    output: { task: { id: '11', subject: 'Task 11', status: 'pending' } },
    callProviderMetadata: { cherry: { transport: 'acp', canonicalTool: { kind: 'task_control', action: 'get' } } }
  }
  const history = historyPage([[alias], ...unrelated.map((part) => [part]), [taskGet('7')]])
  const decode = vi.spyOn(agentSessionMessagePartTable.payload, 'mapFromDriverValue')
  try {
    for (const read of [() => history.read(1)[0].data.parts, history.refresh]) {
      decode.mockClear()
      expect(read()?.at(-1)).toMatchObject({ data: { entries: [taskEntry('11'), taskEntry('7', 'completed')] } })
      const calls = decode.mock.results.flatMap(({ value }) =>
        value && 'toolCallId' in value ? [value.toolCallId] : []
      )
      expect(calls).toContain('alias')
      expect(calls.filter((id) => id.startsWith('unrelated-'))).toEqual([])
    }
  } finally {
    decode.mockRestore()
  }
})

it('keeps an older canonical todo owner beyond 200 matching parts', () => {
  const owner: HistoryPart = {
    type: 'dynamic-tool',
    toolName: 'task_boundary',
    toolCallId: 'owner',
    state: 'output-available',
    input: {},
    output: 'ok',
    callProviderMetadata: {
      cherry: {
        transport: 'acp',
        canonicalTool: {
          kind: 'todo_write',
          rawName: 'task_boundary',
          todos: [{ content: 'Active', status: 'pending' }]
        }
      }
    }
  }
  expect(historyPage([[owner], pendingLists(201), [taskGet('7')]]).check(1)).toEqual([undefined])
})

function pendingLists(count: number) {
  return Array.from(
    { length: count },
    (_, index): HistoryPart => ({
      type: 'dynamic-tool',
      toolName: 'TaskList',
      toolCallId: 'pending-' + index,
      state: 'input-available',
      input: {}
    })
  )
}

it('keeps one imported creation reply intact across parts 200 and 201 in source order', () => {
  const update: HistoryPart = {
    type: 'dynamic-tool',
    toolName: 'TaskUpdate',
    toolCallId: 'update-11',
    state: 'output-available',
    input: { taskId: '11', status: 'in_progress' },
    output: { success: true }
  }
  const history = historyPage([
    [nativePlan],
    pendingLists(198),
    [createTask('7'), createTask('11')],
    [update],
    [taskGet('7')]
  ])
  history.ids.forEach((id, sourceOrder) => {
    dbh.db
      .update(agentSessionMessageTable)
      .set({ createdAt: 10000 - sourceOrder })
      .where(eq(agentSessionMessageTable.id, id))
      .run()
    setMessageProvenanceTx(dbh.db, history.sessionId, id, { source: 'workbuddy', sourceOrder })
  })
  expect(history.check(1)).toEqual([[taskEntry('7', 'completed'), taskEntry('11', 'in_progress')]])
})

it('keeps a creation and its stored snapshot together across the batch boundary', () => {
  const saved: HistoryPart = {
    type: 'data-agent-plan',
    id: 'task-plan',
    data: {
      entries: [{ id: '7', content: 'Task 7', status: 'pending' }]
    }
  }

  const history = historyPage([[nativePlan], pendingLists(198), [createTask('7'), saved], [taskGet('7')]])

  expect(history.check(1)).toEqual([[taskEntry('7', 'completed')]])
})

it.each(['full history', 'one-message page', 'singleton refresh'])(
  'restores TaskGet in the TaskCreate rollback slot after save and reopen on %s',
  (mode) => {
    const f = fixture()
    const first = f.reply()
    f.projection.accept(
      f.update([{ id: 'previous', role: 'assistant', parts: [createTask('7'), createTask('11')] }]),
      first
    )
    f.save(first)
    const second = f.reply()
    const pending: DynamicToolUIPart = {
      type: 'dynamic-tool',
      toolName: 'TaskCreate',
      toolCallId: 'failed',
      input: { subject: 'Wrong' },
      state: 'input-available'
    }
    f.projection.accept(f.update([{ id: 'current', role: 'assistant', parts: [taskGet('7'), pending] }]), second)
    f.projection.changePart({
      type: 'message.tool-output',
      part: 1,
      ref: { session: { backendId: runtimeId('test'), id: runtimeId('thread') }, id: runtimeId('current') },
      tool: { ...pending, state: 'output-error', errorText: 'Cannot create' }
    })
    f.save(second)

    const stored = () => messages.getStoredMessageParts(f.sessionId, second)
    const before = stored()
    const rollback = { type: 'data-agent-plan', id: 'task-plan', data: {} }
    expect(f.reopen().parts(second)).toContainEqual(rollback)
    const item =
      mode === 'singleton refresh'
        ? messages.getSessionMessage(f.sessionId, second, deferred)
        : messages.listSessionMessages(f.sessionId, { ...deferred, limit: mode === 'full history' ? 2 : 1 }).items[0]
    expect(item.id).toBe(second)
    expect(item.data.parts?.filter((part) => part.type === 'data-agent-plan')).toEqual([
      { ...rollback, data: { entries: [taskEntry('7', 'completed'), taskEntry('11')] } }
    ])
    expect(item.partIds).toEqual(before.map((part) => part.partId))
    expect(item.partPositions).toEqual(before.map((part) => part.pos ?? null))
    expect(stored()).toEqual(before)
  }
)

it.each(['live', 'interrupted'])('rolls back an optimistic TodoWrite on %s failure through save and reopen', (mode) => {
  const f = fixture()
  const first = f.reply()
  const tool = (content: string) => ({
    type: 'dynamic-tool' as const,
    toolName: 'TodoWrite',
    toolCallId: content,
    input: { todos: [{ content, status: 'pending' }] }
  })
  f.projection.accept(
    f.update([
      { id: 'previous', role: 'assistant', parts: [{ ...tool('Step 1'), state: 'output-available', output: 'ok' }] }
    ]),
    first
  )
  f.save(first)
  const second = f.reply()
  const pending = { ...tool('Step 2'), state: 'input-available' as const }
  f.projection.accept(f.update([{ id: 'current', role: 'assistant', parts: [pending] }]), second)
  const slot = f.projection.replyEntries(second)!.find((entry) => entry.payload.type === 'data-agent-plan')!
  expect(slot.payload).toMatchObject({ data: { entries: [{ content: 'Step 2' }] } })
  const rollback = { type: 'data-agent-plan', id: 'task-plan', data: {} }
  if (mode === 'live') {
    const changes = f.projection.changePart({
      type: 'message.tool-output',
      part: 0,
      ref: { session: { backendId: runtimeId('test'), id: runtimeId('thread') }, id: runtimeId('current') },
      tool: { ...pending, state: 'output-error', errorText: 'Cannot save' }
    })
    expect(changes.map((change) => change.patch)).toContainEqual(
      expect.objectContaining({ type: 'part-put', partId: slot.partId, part: rollback })
    )
  } else {
    const prepared = f.projection.prepare(
      { id: second, role: 'assistant', parts: f.projection.parts(second)! },
      'error'
    )
    expect(prepared.parts).toContainEqual(expect.objectContaining({ state: 'output-error' }))
    expect(prepared.parts).toContainEqual(rollback)
  }
  f.save(second)
  const reopened = f.reopen()
  expect(reopened.parts(first)).toContainEqual(
    expect.objectContaining({
      type: 'data-agent-plan',
      data: { entries: [expect.objectContaining({ content: 'Step 1' })] }
    })
  )
  expect(reopened.parts(second)?.filter((part) => part.type === 'data-agent-plan')).toEqual([rollback])
  expect(reopened.parts(second)).toContainEqual(
    expect.objectContaining({
      type: 'dynamic-tool',
      toolName: 'TodoWrite',
      toolCallId: 'Step 2',
      state: 'output-error',
      errorText: mode === 'live' ? 'Cannot save' : 'Stream errored before tool completed'
    })
  )
})

const listEntries = [
  { id: '1', content: 'Build plan', status: 'pending' },
  { id: '2', content: 'Verify plan', status: 'pending' }
]
const listPlan = { type: 'data-agent-plan', id: 'task-plan', data: { entries: listEntries } }
const readTool = {
  type: 'dynamic-tool',
  toolName: 'Read',
  toolCallId: 'read',
  state: 'input-available',
  input: {}
} as const
const wrongTodo = {
  type: 'dynamic-tool',
  toolName: 'TodoWrite',
  toolCallId: 'wrong',
  state: 'input-available',
  input: { todos: [{ content: 'Wrong', status: 'pending' }] }
} as const

function deferredListFixture() {
  const f = fixture()
  const reply = f.reply()
  const ref = {
    session: { backendId: runtimeId<'backend'>('test'), id: runtimeId<'thread'>('thread') },
    id: runtimeId<'item'>('turn')
  }
  f.projection.accept(
    f.update([
      {
        id: 'turn',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'TaskList',
            toolCallId: 'list',
            state: 'output-available',
            input: {},
            output: {
              tasks: [
                { id: '1', subject: 'Build plan', description: 'x'.repeat(34 * 1024) },
                { id: '2', subject: 'Verify plan' }
              ]
            }
          },
          readTool
        ]
      }
    ]),
    reply
  )
  expect(f.projection.parts(reply)).toContainEqual(listPlan)
  const completed = f.projection.completions(f.projection.replyEntries(reply)!)
  expect(messages.saveCompletedMessageParts(f.sessionId, reply, completed)).toBeTruthy()
  f.projection.committed(reply, completed.parts)
  const expectDeferred = () => {
    expect(
      f.projection.replyEntries(reply)?.find(({ payload }) => isToolUIPart(payload) && payload.toolCallId === 'list')
        ?.payload
    ).toMatchObject({ output: { $deferredToolResult: { messageId: reply, toolCallId: 'list' } } })
  }
  expectDeferred()
  const finishRead = () =>
    f.projection.changePart({
      type: 'message.tool-output',
      ref,
      part: 1,
      tool: { ...readTool, state: 'output-available', output: 'ok' }
    })
  const putTodo = (value: DynamicToolUIPart, part = 2) =>
    f.projection.changePart({
      type: 'message.parts',
      ref,
      changes: [{ type: 'put', part, value }]
    })
  const failTodo = () =>
    f.projection.changePart({
      type: 'message.tool-output',
      ref,
      part: 2,
      tool: { ...wrongTodo, state: 'output-error', errorText: 'Cannot save' }
    })
  return { ...f, replyId: reply, finishRead, putTodo, failTodo, expectDeferred }
}

it('preserves a deferred TaskList without a plan patch when Read completes', () => {
  const f = deferredListFixture()
  expect(f.finishRead().map(({ patch }) => patch)).not.toContainEqual(
    expect.objectContaining({ type: 'part-put', part: expect.objectContaining({ type: 'data-agent-plan' }) })
  )
  expect(f.projection.parts(f.replyId)).toContainEqual(listPlan)
  f.save(f.replyId)
  expect(f.reopen().parts(f.replyId)).toContainEqual(listPlan)
})

it.each(['paused', 'error'] as const)('preserves a deferred TaskList when Read ends with %s', (status) => {
  const f = deferredListFixture()
  const prepared = f.projection.prepare(
    { id: f.replyId, role: 'assistant', parts: f.projection.parts(f.replyId)! },
    status
  )
  expect(prepared.parts).toContainEqual(listPlan)
  f.expectDeferred()
  f.save(f.replyId)
  expect(f.reopen().parts(f.replyId)).toContainEqual(listPlan)
})

it('replays deferred task titles and siblings for a later reply after reopen', () => {
  const f = deferredListFixture()
  f.save(f.replyId)
  const reopened = f.reopen()
  const reply2 = f.reply()
  reopened.accept(
    f.update([
      {
        id: 'next',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'TaskUpdate',
            toolCallId: 'update',
            state: 'output-available',
            input: { taskId: '1', status: 'completed' },
            output: { success: true }
          }
        ]
      }
    ]),
    reply2
  )
  expect(reopened.parts(reply2)).toContainEqual({
    ...listPlan,
    data: { entries: [{ ...listEntries[0], status: 'completed' }, listEntries[1]] }
  })
})

it('rolls back a failed optimistic TodoWrite to a deferred TaskList', () => {
  const f = deferredListFixture()
  f.putTodo(wrongTodo)
  expect(f.projection.parts(f.replyId)).toContainEqual(
    expect.objectContaining({
      type: 'data-agent-plan',
      data: { entries: [expect.objectContaining({ content: 'Wrong' })] }
    })
  )
  f.failTodo()
  expect(f.projection.parts(f.replyId)).toContainEqual(listPlan)
})

it('retains the plan until a terminal TodoWrite replaces an unavailable TaskList', () => {
  const f = deferredListFixture()
  const lookup = vi.spyOn(messages, 'getSessionToolOutput').mockReturnValue({ found: false })
  try {
    f.finishRead()
    expect.soft(f.projection.parts(f.replyId)).toContainEqual(listPlan)
    f.putTodo(wrongTodo)
    expect.soft(f.projection.parts(f.replyId)).toContainEqual(listPlan)
    f.failTodo()
    expect.soft(f.projection.parts(f.replyId)).toContainEqual(listPlan)
    f.save(f.replyId)
    expect.soft(f.reopen().parts(f.replyId)).toContainEqual(listPlan)
    f.putTodo(
      {
        ...wrongTodo,
        toolCallId: 'new',
        state: 'output-available',
        input: { todos: [{ content: 'New step', status: 'pending' }] },
        output: 'ok'
      },
      3
    )
    expect(f.projection.parts(f.replyId)).toContainEqual(
      expect.objectContaining({
        type: 'data-agent-plan',
        data: { entries: [expect.objectContaining({ content: 'New step' })] }
      })
    )
  } finally {
    lookup.mockRestore()
  }
})

it('keeps an archived task title when an offloaded failed TaskList replays', () => {
  const f = fixture()
  const archived = f.reply()
  const taskControl = (action: 'create' | 'list' | 'update') => ({
    cherry: { transport: 'acp', canonicalTool: { kind: 'task_control', action } }
  })
  f.projection.accept(
    f.update([
      {
        id: 'turn',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'TaskCreate',
            toolCallId: 'create',
            state: 'output-available',
            input: { subject: 'Keep this title' },
            output: { task: { id: '7', subject: 'Keep this title' } },
            callProviderMetadata: taskControl('create')
          },
          {
            type: 'dynamic-tool',
            toolName: 'TaskList',
            toolCallId: 'list',
            state: 'output-available',
            input: {},
            output: { isError: true, tasks: [], detail: 'x'.repeat(40000) },
            callProviderMetadata: taskControl('list')
          }
        ]
      }
    ]),
    archived
  )
  messages.saveMessage(
    {
      sessionId: f.sessionId,
      partBody: f.projection.partBody(archived)!,
      message: { id: archived, role: 'assistant', status: 'success', data: {} }
    },
    { projection: f.projection.checkpoint() }
  )
  expect(messages.getStoredMessageParts(f.sessionId, archived)).toContainEqual(
    expect.objectContaining({
      payload: expect.objectContaining({
        toolCallId: 'list',
        output: expect.objectContaining({ $deferredToolResult: expect.anything() })
      })
    })
  )

  const reopened = f.reopen()
  const reply = f.reply()
  reopened.accept(
    f.update([
      {
        id: 'next',
        role: 'assistant',
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'TaskUpdate',
            toolCallId: 'update',
            state: 'output-available',
            input: { taskId: '7', status: 'completed' },
            output: { success: true },
            callProviderMetadata: taskControl('update')
          }
        ]
      }
    ]),
    reply
  )
  expect(reopened.parts(reply)).toContainEqual({
    type: 'data-agent-plan',
    id: 'task-plan',
    data: { entries: [{ id: '7', content: 'Keep this title', status: 'completed' }] }
  })
})
