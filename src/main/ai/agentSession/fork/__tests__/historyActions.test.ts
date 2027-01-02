import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { allocateDurableBackendTx } from '@main/ai/runtime/piDurable/durableContext'
import { DurableForkCheckpointSchema } from '@main/ai/runtime/piDurable/forkCheckpoint'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { createContextHandoffPart } from '@shared/data/types/uiParts'

import { AgentSessionRuntimeService } from '../../AgentSessionRuntimeService'
import { AgentSessionForkOperations } from '../AgentSessionForkOperations'
import { readHistoryActions } from '../readHistoryActions'

const dbh = setupTestDatabase()
const BACKEND_ID = randomUUID()
let sessionId: string
let agentId: string
let contextId: string | undefined
let runtime: AgentSessionRuntimeService
let previous: ReturnType<typeof runtimeDriverRegistry.getAgentSessionDriver>

function durableCheckpoint(entryId: string, backendId = BACKEND_ID) {
  return { runtime: 'pi-durable' as const, backendId, conversationId: '1', entryId }
}

beforeEach(() => {
  sessionId = randomUUID()
  agentId = randomUUID()
  contextId = undefined
  BaseService.resetInstances()
  runtime = new AgentSessionRuntimeService()
  previous = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    validateSession() {},
    isForkCheckpoint: (value) => DurableForkCheckpointSchema.safeParse(value).success,
    async connect() {
      throw new Error('Reading history must not connect a runtime')
    },
    async fork() {
      throw new Error('Ineligible history must not prepare native resources')
    }
  })
  const workspaceId = randomUUID()
  dbh.db
    .insert(agentTable)
    .values({ id: agentId, type: 'pi-durable', name: 'History', instructions: '', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: workspaceId, name: 'History', type: 'user', path: '/test', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: sessionId, agentId, workspaceId, name: 'History', orderKey: 'a0' })
    .run()
})

afterEach(() => {
  BaseService.resetInstances()
  runtimeDriverRegistry.clearForTest()
  if (previous) runtimeDriverRegistry.register(previous)
})

function user(text: string) {
  return messages.saveMessage({ sessionId, message: { role: 'user', data: { parts: [{ type: 'text', text }] } } })
}

function ensureContext() {
  return (contextId ??= contexts.reserveBranchTx(dbh.db, {
    sessionId,
    runtimeKind: 'pi-durable',
    nativeThreadId: 'native',
    durableStoreId: allocateDurableBackendTx(dbh.db).id,
    status: 'active'
  }).id)
}

function answer(checkpoint?: unknown) {
  return messages.saveMessage({
    sessionId,
    ...(checkpoint === undefined ? {} : { contextId: ensureContext(), runtimeAnchor: { checkpoint } }),
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Answer' }] } }
  })
}

it('offers native-backed boundaries and lets edit preparation use a predecessor outside the requested page', async () => {
  const first = user('First')
  const completed = answer(durableCheckpoint('1'))
  const next = user('Next')
  const page = messages.listSessionMessages(sessionId, { messageId: next.id, limit: 1 })
  expect(page.items.map((row) => row.id)).toEqual([next.id])
  expect(
    readHistoryActions(
      sessionId,
      page.items.map((row) => row.id)
    ).get(next.id)
  ).toEqual({ fork: null, edit: null })
  const rows = messages.listSessionMessages(sessionId).items
  const actions = readHistoryActions(
    sessionId,
    rows.map((row) => row.id)
  )
  expect(actions.get(first.id)?.edit).toBeNull()
  expect(actions.get(completed.id)?.fork).toBeNull()
  expect(rows.every((row) => !('historyActions' in row))).toBe(true)
  expect(rows.find((row) => row.id === completed.id)?.data).not.toHaveProperty('runtimeAnchor')
  await expect(runtime.getEditTarget(sessionId, first.id)).resolves.toMatchObject({
    messageId: first.id,
    parts: [{ type: 'text', text: 'First' }]
  })
  await expect(runtime.getEditTarget(sessionId, next.id)).resolves.toMatchObject({
    messageId: next.id,
    parts: [{ type: 'text', text: 'Next' }]
  })
})

it('offers rebuild fork and edit at legacy, malformed and foreign-runtime checkpoints', async () => {
  user('First')
  const legacy = answer()
  const legacyEdit = user('Legacy edit')
  const malformed = answer({ runtime: 'pi-durable', backendId: BACKEND_ID, conversationId: '1' })
  const malformedEdit = user('Malformed edit')
  const foreign = answer({
    runtime: 'claude-code',
    runtimeSessionId: randomUUID(),
    messageUuid: randomUUID(),
    configDir: '/test'
  })
  const foreignEdit = user('Foreign edit')
  const rows = messages.listSessionMessages(sessionId).items
  const availability = readHistoryActions(
    sessionId,
    rows.map((row) => row.id)
  )
  const actions = (id: string) => availability.get(id)
  expect(actions(legacy.id)?.fork).toBeNull()
  expect(actions(malformed.id)?.fork).toBeNull()
  expect(actions(foreign.id)?.fork).toBeNull()
  expect(actions(legacyEdit.id)?.fork).toBeNull()
  expect(actions(malformedEdit.id)?.fork).toBeNull()
  expect(actions(foreignEdit.id)?.fork).toBeNull()
  expect(actions(legacyEdit.id)?.edit).toBeNull()
  expect(actions(malformedEdit.id)?.edit).toBeNull()
  expect(actions(foreignEdit.id)?.edit).toBeNull()
  for (const input of [legacyEdit, malformedEdit, foreignEdit]) {
    await expect(runtime.getEditTarget(sessionId, input.id)).resolves.toMatchObject({ messageId: input.id })
  }
  expect(rows.filter((row) => row.role === 'assistant').every((row) => row.status === 'success')).toBe(true)
  expect(messages.listSessionMessages(sessionId).items).toEqual(rows)
})

it('keeps unsupported harness history readable and forkable/editable through rebuild', async () => {
  dbh.db.update(agentTable).set({ type: 'claude-code' }).where(eq(agentTable.id, agentId)).run()
  const first = user('Durable input')
  const completed = answer()
  const rows = messages.listSessionMessages(sessionId).items
  const actions = readHistoryActions(
    sessionId,
    rows.map((row) => row.id)
  )
  expect(actions.get(first.id)?.edit).toBeNull()
  expect(actions.get(first.id)?.fork).toBeNull()
  expect(actions.get(completed.id)?.fork).toBeNull()
  expect(rows).toHaveLength(2)
  await expect(runtime.getEditTarget(sessionId, first.id)).resolves.toMatchObject({ messageId: first.id })
  expect(messages.listSessionMessages(sessionId).items.map((row) => row.id)).toEqual(rows.map((row) => row.id))
})

it('refuses a missing edit parent without treating the input as a first message', async () => {
  const input = user('Disconnected input')
  // Deliberately corrupt the fixture to exercise the read-side refusal below the storage constraint.
  dbh.sqlite.pragma('foreign_keys = OFF')
  try {
    dbh.db
      .update(agentSessionMessageTable)
      .set({ parentId: randomUUID() })
      .where(eq(agentSessionMessageTable.id, input.id))
      .run()
  } finally {
    dbh.sqlite.pragma('foreign_keys = ON')
  }
  expect(readHistoryActions(sessionId, [input.id]).get(input.id)?.edit).toBe('invalid_target')
  await expect(runtime.getEditTarget(sessionId, input.id)).rejects.toMatchObject({ reason: 'invalid_target' })
  const target = { messageId: input.id, version: messages.readEditSnapshotTx(dbh.db, sessionId, input.id).version }
  await expect(
    new AgentSessionForkOperations().edit(
      sessionId,
      target,
      async () => {},
      () => {}
    )
  ).rejects.toMatchObject({ reason: 'invalid_target' })
})

it('rejects delivery edits and keeps boundary reads scoped to the requested session and IDs', async () => {
  const first = user('Human input')
  const delivered = user('Delivered input')
  dbh.db
    .update(agentSessionMessageTable)
    .set({
      delivery: {
        version: 1,
        sender: { agentId, sessionId: 'sender-session' },
        receiver: { agentId, sessionId },
        replyPolicy: 'completion',
        sourceMessageId: null,
        outcome: null,
        error: null,
        statusAt: new Date().toISOString()
      },
      deliveryStatus: 'consumed'
    })
    .where(eq(agentSessionMessageTable.id, delivered.id))
    .run()
  expect(readHistoryActions(sessionId, [delivered.id]).get(delivered.id)?.edit).toBe('invalid_target')
  expect(readHistoryActions(sessionId, [delivered.id]).get(delivered.id)?.fork).toBe('not_turn_boundary')
  await expect(runtime.getEditTarget(sessionId, delivered.id)).rejects.toMatchObject({ reason: 'invalid_target' })
  const other = randomUUID()
  const session = dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).get()!
  dbh.db
    .insert(agentSessionTable)
    .values({ id: other, agentId, workspaceId: session.workspaceId, name: 'Other', orderKey: 'a1' })
    .run()
  const foreign = messages.saveMessage({ sessionId: other, message: { role: 'user', data: { parts: [] } } })
  const actions = readHistoryActions(sessionId, [first.id, foreign.id])
  expect([...actions.keys()]).toEqual([first.id])
  expect(readHistoryActions(sessionId, []).size).toBe(0)
})

// Durable edits need either a fresh first-input context or a valid predecessor checkpoint.
it('enables Durable edits at first inputs and committed predecessor boundaries', async () => {
  dbh.db.update(agentTable).set({ type: 'pi-durable' }).where(eq(agentTable.id, agentId)).run()
  runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
  const first = user('First Durable input')
  const completed = answer({ runtime: 'pi-durable', backendId: randomUUID(), conversationId: '1', entryId: '2' })
  const later = user('Later Durable input')
  const malformed = answer({ runtime: 'pi-durable', backendId: randomUUID(), conversationId: '1', entryId: '0' })
  const legacy = answer()
  const actions = readHistoryActions(sessionId, [first.id, completed.id, later.id, malformed.id, legacy.id])
  expect(actions.get(first.id)?.fork).toBeNull()
  expect(actions.get(completed.id)?.fork).toBeNull()
  expect(actions.get(later.id)?.fork).toBeNull()
  expect(actions.get(malformed.id)?.fork).toBeNull()
  expect(actions.get(legacy.id)?.fork).toBeNull()
  expect(actions.get(first.id)?.edit).toBeNull()
  expect(actions.get(later.id)?.edit).toBeNull()
  expect((await runtime.getEditTarget(sessionId, first.id)).parts).toEqual(first.data.parts)
  expect((await runtime.getEditTarget(sessionId, later.id)).parts).toEqual(later.data.parts)
})

it('prepares an edit without explicitly detached native attachments while preserving stored input', async () => {
  dbh.db.update(agentTable).set({ type: 'pi-durable' }).where(eq(agentTable.id, agentId)).run()
  runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
  const first = messages.saveMessage({
    sessionId,
    message: {
      role: 'user',
      status: 'success',
      data: {
        parts: [
          { type: 'text', text: 'First' },
          {
            type: 'file',
            mediaType: 'text/plain',
            url: 'file:///deleted.txt',
            providerMetadata: { cherry: { fileEntryId: 'deleted-file' } }
          }
        ]
      }
    }
  })
  dbh.db
    .update(agentSessionMessageTable)
    .set({ inputContextId: ensureContext() })
    .where(eq(agentSessionMessageTable.id, first.id))
    .run()
  messages.detachFileEntryParts(sessionId, first.id, 'deleted-file')
  // Edit preparation reads the retained raw input through the detached-file projection; clear the binding so it is editable.
  dbh.db
    .update(agentSessionMessageTable)
    .set({ inputContextId: null })
    .where(eq(agentSessionMessageTable.id, first.id))
    .run()
  expect((await runtime.getEditTarget(sessionId, first.id)).parts).toEqual([{ type: 'text', text: 'First' }])
  expect(messages.getStoredMessageParts(sessionId, first.id).map(({ payload }) => payload)).toEqual(first.data.parts)
})

it('returns an edit target when a handoff message carries synthetic context-handoff metadata', async () => {
  dbh.db.update(agentTable).set({ type: 'pi-durable' }).where(eq(agentTable.id, agentId)).run()
  runtimeDriverRegistry.register(new PiDurableRuntimeDriver())
  const first = user('Initial')
  const completed = answer({ runtime: 'pi-durable', backendId: randomUUID(), conversationId: '1', entryId: '2' })
  const handoff = messages.saveMessage({
    sessionId,
    parentId: completed.id,
    message: {
      role: 'user',
      data: {
        parts: [
          createContextHandoffPart({
            mode: 'full',
            fromAgent: { name: 'History' },
            toAgent: { id: agentId, name: 'History' }
          }),
          { type: 'text', text: 'After handoff' }
        ]
      }
    }
  })
  expect(readHistoryActions(sessionId, [handoff.id]).get(handoff.id)?.edit).toBeNull()
  await expect(runtime.getEditTarget(sessionId, first.id)).resolves.toMatchObject({ messageId: first.id })
  await expect(runtime.getEditTarget(sessionId, handoff.id)).resolves.toMatchObject({
    messageId: handoff.id,
    parts: handoff.data.parts
  })
})

it('rejects editing an input that joined the Run represented by its parent checkpoint', async () => {
  const initial = user('Initial')
  const run = answer(durableCheckpoint('2', randomUUID()))
  const steer = user('Steer inside that Run')
  messages.linkReply(sessionId, [initial.id, steer.id], run.id)
  expect(readHistoryActions(sessionId, [steer.id]).get(steer.id)?.edit).toBe('invalid_target')
  expect(readHistoryActions(sessionId, [steer.id]).get(steer.id)?.fork).toBe('not_turn_boundary')
  await expect(runtime.getEditTarget(sessionId, steer.id)).rejects.toMatchObject({ reason: 'invalid_target' })
})

it('allows editing an ordinary input after a steered Run but refuses editing its steer', async () => {
  const initial = user('Initial')
  const run = answer(durableCheckpoint('3'))
  const steer = user('Steered input')
  messages.linkReply(sessionId, [initial.id, steer.id], run.id)
  const next = user('Ordinary input')
  answer(durableCheckpoint('4'))
  const actions = readHistoryActions(sessionId, [steer.id, next.id])
  expect(actions.get(steer.id)?.edit).toBe('invalid_target')
  expect(actions.get(next.id)?.edit).toBeNull()
  await expect(runtime.getEditTarget(sessionId, next.id)).resolves.toMatchObject({ messageId: next.id })
})

it('preserves fork actions for addressed rows when a sibling branch becomes active', () => {
  const first = user('Shared')
  const left = answer(durableCheckpoint('5'))
  const before = readHistoryActions(sessionId, [left.id]).get(left.id)
  const sibling = messages.saveMessage({
    sessionId,
    parentId: first.id,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Sibling' }] } }
  })
  const right = messages.saveMessage({
    sessionId,
    parentId: sibling.id,
    contextId: ensureContext(),
    runtimeAnchor: { checkpoint: durableCheckpoint('6') },
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Right' }] } }
  })
  messages.selectBranch(sessionId, right.id)
  expect(messages.getSessionMessage(sessionId, left.id).id).toBe(left.id)
  const page = messages.listSessionMessages(sessionId, { messageId: left.id, deferToolOutputs: true })
  expect(page.items.some((row) => row.id === left.id)).toBe(true)
  expect(readHistoryActions(sessionId, [left.id]).get(left.id)).toEqual(before)
  expect(before?.fork).toBeNull()
})

it('resolves a page of inactive-branch actions with a bounded number of database reads', () => {
  const shared = user('Shared')
  const selected = Array.from({ length: 50 }, (_, index) => {
    user(`Left ${index}`)
    return answer(durableCheckpoint(String(index + 1))).id
  })
  const right = messages.saveMessage({
    sessionId,
    parentId: shared.id,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Right' }] } }
  })
  messages.selectBranch(sessionId, right.id)
  const reads = vi.spyOn(dbh.sqlite, 'prepare')
  try {
    readHistoryActions(sessionId, selected.slice(0, 1))
    const singleRowReads = reads.mock.calls.filter(([sql]) => /^select|^with/i.test(sql.trim())).length
    reads.mockClear()
    const actions = readHistoryActions(sessionId, selected)
    expect(actions.size).toBe(50)
    expect([...actions.values()].every((action) => action.fork === null)).toBe(true)
    expect(reads.mock.calls.filter(([sql]) => /^select|^with/i.test(sql.trim())).length).toBeLessThanOrEqual(
      singleRowReads + 2
    )
  } finally {
    reads.mockRestore()
  }
})

it('offers rebuild fork on failed and paused replies but not pending replies', () => {
  const input = user('Question')
  const reply = (status: 'error' | 'paused' | 'pending', text: string) =>
    messages.saveMessage({
      sessionId,
      parentId: input.id,
      message: { role: 'assistant', status, data: { parts: [{ type: 'text', text }] } }
    })
  const failed = reply('error', 'Failed')
  const paused = reply('paused', 'Paused')
  const pending = reply('pending', 'Pending')
  const actions = readHistoryActions(sessionId, [input.id, failed.id, paused.id, pending.id])
  expect(actions.get(input.id)?.fork).toBeNull()
  expect(actions.get(failed.id)?.fork).toBeNull()
  expect(actions.get(paused.id)?.fork).toBeNull()
  expect(actions.get(pending.id)?.fork).toBe('not_turn_boundary')
})

it('resolves windowed history past a withdrawn paused follow-up for the next edit', () => {
  const first = user('First')
  const firstReply = answer(durableCheckpoint('1'))
  const paused = messages.saveMessage({
    sessionId,
    parentId: firstReply.id,
    message: { role: 'user', status: 'paused', data: { parts: [{ type: 'text', text: 'Withdrawn follow-up' }] } }
  })
  const next = messages.saveMessage({
    sessionId,
    parentId: paused.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Next question' }] } }
  })
  const nextReply = messages.saveMessage({
    sessionId,
    parentId: next.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Next answer' }] } }
  })
  messages.linkReply(sessionId, [next.id], nextReply.id)
  const full = messages.readRunHistoryTx(dbh.db, sessionId)
  const [boundary] = messages.readHistoryBoundariesTx(dbh.db, sessionId, [next.id])
  expect(boundary).toEqual(full.inspect(next.id))
  expect(boundary?.edit).toMatchObject({ kind: 'ready', boundary: { id: firstReply.id } })
  expect(readHistoryActions(sessionId, [next.id]).get(next.id)?.edit).toBeNull()
  expect(nextReply.id).toBeTruthy()
  expect(first.id).toBeTruthy()
})

it('rejects fork and edit at a withdrawn paused user input', () => {
  const input = messages.saveMessage({
    sessionId,
    message: { role: 'user', status: 'paused', data: { parts: [{ type: 'text', text: 'Withdrawn' }] } }
  })
  const actions = readHistoryActions(sessionId, [input.id]).get(input.id)
  expect(actions?.fork).toBe('not_turn_boundary')
  expect(actions?.edit).toBe('invalid_target')
})

it('strips UI-only fork metadata from editable drafts', async () => {
  const input = messages.saveMessage({
    sessionId,
    message: {
      role: 'user',
      status: 'success',
      data: {
        parts: [
          { type: 'text', text: 'Fork target' },
          { type: 'data-agent-session-fork', data: { sourceSessionId: sessionId } }
        ]
      }
    }
  })
  const draft = await runtime.getEditTarget(sessionId, input.id)
  expect(draft.parts).toEqual([{ type: 'text', text: 'Fork target' }])
})

it('matches full run history across paginated pos-ordered pages and falls back on out-of-order pos', () => {
  const turns: Array<{ u: string; a: string }> = []
  for (let i = 0; i < 6; i += 1) {
    const u = user(`Turn ${i}`)
    const a = answer(durableCheckpoint(String(i + 1)))
    messages.linkReply(sessionId, [u.id], a.id)
    dbh.db
      .update(agentSessionMessageTable)
      .set({ pos: (i + 1) * 2 })
      .where(eq(agentSessionMessageTable.id, u.id))
      .run()
    turns.push({ u: u.id, a: a.id })
  }

  // Page through 4 rows at a time and verify every row matches full readRunHistoryTx.
  const full = messages.readRunHistoryTx(dbh.db, sessionId)
  let cursor: string | undefined
  const seen: string[] = []
  do {
    const page = messages.listSessionMessages(sessionId, { limit: 4, cursor, deferToolOutputs: true })
    const ids = page.items.map((row) => row.id)
    const actions = readHistoryActions(sessionId, ids)
    for (const id of ids) {
      seen.push(id)
      const expected = full.inspect(id)!
      expect(actions.get(id)).toEqual({
        fork: null,
        edit: expected.role === 'user' ? null : 'invalid_target'
      })
    }
    cursor = page.nextCursor
  } while (cursor)
  expect(seen).toHaveLength(12)

  // Now place turn 0's pos between turn 4 (10) and turn 5 (12); turn 5's predecessor becomes turn 0's reply,
  // so windowed pos verification must detect the out-of-window row and fall back to full history.
  dbh.db.update(agentSessionMessageTable).set({ pos: 11 }).where(eq(agentSessionMessageTable.id, turns[0].u)).run()
  const fullReordered = messages.readRunHistoryTx(dbh.db, sessionId)
  const newestPage = messages.listSessionMessages(sessionId, { limit: 4, deferToolOutputs: true })
  const newestIds = newestPage.items.map((row) => row.id)
  const reorderedBoundaries = messages.readHistoryBoundariesTx(dbh.db, sessionId, newestIds)
  for (const boundary of reorderedBoundaries) {
    expect(boundary).toEqual(fullReordered.inspect(boundary.id))
  }
  const turn5Edit = reorderedBoundaries.find((b) => b.id === turns[5].u)?.edit
  expect(turn5Edit).toMatchObject({ kind: 'ready', boundary: { id: turns[0].a } })
})

it('treats an unplaced-candidate user input at the top of an older page as placed when its child on the newer page completed', () => {
  const ctxId = ensureContext()
  const first = user('First')
  const firstReply = answer(durableCheckpoint('1'))
  const legacyUser = user('Legacy input at page boundary')
  dbh.db
    .update(agentSessionMessageTable)
    .set({ inputContextId: ctxId })
    .where(eq(agentSessionMessageTable.id, legacyUser.id))
    .run()
  // Completed assistant child with NO replyId claiming it -> legacyUser is in legacyInputs (placed, not unplaced).
  const legacyReply = answer(durableCheckpoint('2'))
  const latestUser = user('Latest')
  const latestReply = answer(durableCheckpoint('3'))

  const page1 = messages.listSessionMessages(sessionId, { limit: 3, deferToolOutputs: true })
  expect(page1.items.map((row) => row.id)).toEqual([latestReply.id, latestUser.id, legacyReply.id])
  const page2 = messages.listSessionMessages(sessionId, { limit: 3, cursor: page1.nextCursor, deferToolOutputs: true })
  expect(page2.items.map((row) => row.id)).toEqual([legacyUser.id, firstReply.id, first.id])

  const full = messages.readRunHistoryTx(dbh.db, sessionId)
  const boundaries = messages.readHistoryBoundariesTx(
    dbh.db,
    sessionId,
    page2.items.map((row) => row.id)
  )
  for (const boundary of boundaries) {
    expect(boundary).toEqual(full.inspect(boundary.id))
  }
  expect(readHistoryActions(sessionId, [legacyUser.id]).get(legacyUser.id)?.edit).toBeNull()
})

it('returns authoritative replacementScope for failed reply and /clear boundary and rejects stale edit version', async () => {
  user('First')
  answer(durableCheckpoint('1'))
  const second = user('Second')
  expect((await runtime.getEditTarget(sessionId, second.id)).replacementScope).toEqual({ kind: 'none' })

  const failed = messages.saveMessage({
    sessionId,
    parentId: second.id,
    message: { role: 'assistant', status: 'error', data: { parts: [{ type: 'text', text: 'Failed' }] } }
  })
  messages.linkReply(sessionId, [second.id], failed.id)

  const beforeClear = await runtime.getEditTarget(sessionId, second.id)
  expect(beforeClear.replacementScope).toEqual({ kind: 'failed_reply', messageId: failed.id })

  const { anchor: clearId } = messages.persistContextBoundary(sessionId, failed.id, () => null)
  const afterClear = await runtime.getEditTarget(sessionId, second.id)
  expect(afterClear.replacementScope).toEqual({ kind: 'other' })
  expect(afterClear.version).not.toBe(beforeClear.version)

  await expect(
    new AgentSessionForkOperations().edit(
      sessionId,
      { messageId: second.id, version: beforeClear.version },
      async () => {},
      () => {}
    )
  ).rejects.toMatchObject({ reason: 'history_changed' })
  expect(messages.listSessionMessages(sessionId).items.some((row) => row.id === clearId)).toBe(true)
})

it('returns replacementScope other when an autonomous reply or inactive sibling branch exists', async () => {
  user('First')
  answer(durableCheckpoint('1'))
  const second = user('Second')
  const failed = messages.saveMessage({
    sessionId,
    parentId: second.id,
    message: { role: 'assistant', status: 'error', data: { parts: [{ type: 'text', text: 'Failed' }] } }
  })
  messages.linkReply(sessionId, [second.id], failed.id)
  expect((await runtime.getEditTarget(sessionId, second.id)).replacementScope).toEqual({
    kind: 'failed_reply',
    messageId: failed.id
  })

  const sibling = messages.saveMessage({
    sessionId,
    parentId: second.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Sibling' }] } }
  })
  messages.selectBranch(sessionId, failed.id)
  expect((await runtime.getEditTarget(sessionId, second.id)).replacementScope).toEqual({ kind: 'other' })

  const autonomous = messages.saveMessage({
    sessionId,
    parentId: failed.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Auto' }] } }
  })
  expect(sibling.id).not.toBe(autonomous.id)
  expect((await runtime.getEditTarget(sessionId, second.id)).replacementScope).toEqual({ kind: 'other' })
})
