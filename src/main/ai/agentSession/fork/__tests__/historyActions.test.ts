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
  ).toEqual({ fork: 'not_turn_boundary', edit: null })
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

it('refuses legacy, malformed and foreign-runtime checkpoints consistently in listing and execution', async () => {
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
  expect(actions(legacy.id)?.fork).toBe('legacy_history')
  expect(actions(malformed.id)?.fork).toBe('unsupported_checkpoint')
  expect(actions(foreign.id)?.fork).toBe('unsupported_checkpoint')
  expect(actions(legacyEdit.id)?.edit).toBe('checkpoint_unsupported')
  expect(actions(malformedEdit.id)?.edit).toBe('checkpoint_unsupported')
  expect(actions(foreignEdit.id)?.edit).toBe('checkpoint_unsupported')
  for (const reply of [legacy, malformed, foreign]) {
    await expect(new AgentSessionForkOperations().fork(sessionId, reply.id)).rejects.toMatchObject({
      reason: actions(reply.id)?.fork
    })
  }
  for (const input of [legacyEdit, malformedEdit, foreignEdit]) {
    await expect(runtime.getEditTarget(sessionId, input.id)).rejects.toMatchObject({ reason: 'checkpoint_unsupported' })
    const target = { messageId: input.id, version: messages.readEditSnapshotTx(dbh.db, sessionId, input.id).version }
    await expect(
      new AgentSessionForkOperations().edit(
        sessionId,
        target,
        async () => {},
        () => {}
      )
    ).rejects.toMatchObject({
      reason: 'checkpoint_unsupported'
    })
  }
  expect(rows.filter((row) => row.role === 'assistant').every((row) => row.status === 'success')).toBe(true)
  expect(messages.listSessionMessages(sessionId).items).toEqual(rows)
})

it('keeps unsupported harness history readable and rejects execution, including the first input', async () => {
  dbh.db.update(agentTable).set({ type: 'claude-code' }).where(eq(agentTable.id, agentId)).run()
  const first = user('Durable input')
  const completed = answer()
  const rows = messages.listSessionMessages(sessionId).items
  const actions = readHistoryActions(
    sessionId,
    rows.map((row) => row.id)
  )
  expect(actions.get(first.id)?.edit).toBe('checkpoint_unsupported')
  expect(actions.get(completed.id)?.fork).toBe('unsupported_checkpoint')
  expect(rows).toHaveLength(2)
  await expect(runtime.getEditTarget(sessionId, first.id)).rejects.toMatchObject({ reason: 'checkpoint_unsupported' })
  await expect(new AgentSessionForkOperations().fork(sessionId, completed.id)).rejects.toMatchObject({
    reason: 'unsupported_checkpoint'
  })
  const target = { messageId: first.id, version: messages.readEditSnapshotTx(dbh.db, sessionId, first.id).version }
  await expect(
    new AgentSessionForkOperations().edit(
      sessionId,
      target,
      async () => {},
      () => {}
    )
  ).rejects.toMatchObject({ reason: 'checkpoint_unsupported' })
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
  expect(readHistoryActions(sessionId, [input.id]).get(input.id)?.edit).toBe('checkpoint_unsupported')
  await expect(runtime.getEditTarget(sessionId, input.id)).rejects.toMatchObject({ reason: 'checkpoint_unsupported' })
  const target = { messageId: input.id, version: messages.readEditSnapshotTx(dbh.db, sessionId, input.id).version }
  await expect(
    new AgentSessionForkOperations().edit(
      sessionId,
      target,
      async () => {},
      () => {}
    )
  ).rejects.toMatchObject({ reason: 'checkpoint_unsupported' })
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
  expect(actions.get(completed.id)?.fork).toBeNull()
  expect(actions.get(malformed.id)?.fork).toBe('unsupported_checkpoint')
  expect(actions.get(legacy.id)?.fork).toBe('legacy_history')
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

it('rejects editing an input that joined the Run represented by its parent checkpoint', async () => {
  user('Initial')
  const run = answer(durableCheckpoint('2', randomUUID()))
  const steer = user('Steer inside that Run')
  messages.linkReply(sessionId, [steer.id], run.id)
  expect(readHistoryActions(sessionId, [steer.id]).get(steer.id)?.edit).toBe('checkpoint_unsupported')
  await expect(runtime.getEditTarget(sessionId, steer.id)).rejects.toMatchObject({ reason: 'checkpoint_unsupported' })
})

it('allows editing an ordinary input after a steered Run but refuses editing its steer', async () => {
  user('Initial')
  const run = answer(durableCheckpoint('3'))
  const steer = user('Steered input')
  messages.linkReply(sessionId, [steer.id], run.id)
  const next = user('Ordinary input')
  answer(durableCheckpoint('4'))
  const actions = readHistoryActions(sessionId, [steer.id, next.id])
  expect(actions.get(steer.id)?.edit).toBe('checkpoint_unsupported')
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
