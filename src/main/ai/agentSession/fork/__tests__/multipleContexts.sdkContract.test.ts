import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createSession, type ConversationId } from '@earendil-works/pi-durable'
import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { openDurableStorage, prepareDurableRoot } from '@main/ai/agentSession/durableNativeContext'
import { RuntimeForkAnchorSchema, type RuntimeForkInput } from '@main/ai/runtime/fork'
import { prepareDurableBranch, reserveDurableBranchTx } from '@main/ai/runtime/piDurable/durableContext'
import { DurableForkCheckpointSchema } from '@main/ai/runtime/piDurable/forkCheckpoint'
import { PiDurableRuntimeDriver } from '@main/ai/runtime/piDurable/PiDurableRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'

import { AgentSessionForkOperations } from '../AgentSessionForkOperations'
import { readForkResources } from '../resources'

const dbh = setupTestDatabase()
let directory: string
let stores: string
let sessionId: string
let boundary: ReturnType<typeof messages.saveMessage>
let oldNative: { backendId: string; conversationId: string; contextId: string }
let currentNative: { backendId: string; conversationId: string; contextId: string }
let beforeFork: (input: RuntimeForkInput) => void | Promise<void>
const previous = runtimeDriverRegistry.getAgentSessionDriver('pi-durable')

async function appendEntry(backendId: string, conversationId: string, kind: 'pi.user' | 'pi.assistant', text: string) {
  const session = createSession(await openDurableStorage(contexts.backend(backendId)))
  try {
    const entry = await session.commit(
      (tx) =>
        tx.appendEntry(Number(conversationId) as ConversationId, {
          kind,
          model:
            kind === 'pi.user'
              ? [{ role: 'user', content: text, timestamp: Date.now() }]
              : [
                  {
                    role: 'assistant',
                    content: [{ type: 'text', text }],
                    api: 'openai-completions',
                    provider: 'fixture',
                    model: 'fixture',
                    usage: {
                      input: 0,
                      output: 0,
                      cacheRead: 0,
                      cacheWrite: 0,
                      totalTokens: 0,
                      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
                    },
                    stopReason: 'stop',
                    timestamp: Date.now()
                  }
                ]
        }),
      BACKGROUND_CONTEXT
    )
    return String(entry.id)
  } finally {
    await session.close(BACKGROUND_CONTEXT)
  }
}

async function readNativeText(backendId: string, conversationId: string): Promise<string> {
  const storage = await openDurableStorage(contexts.backend(backendId), 'ro')
  try {
    const page = await storage.scanEntries(
      { conversationId: Number(conversationId) as ConversationId, order: 'ascending' },
      100,
      undefined,
      BACKGROUND_CONTEXT
    )
    return JSON.stringify(page.items)
  } finally {
    await storage.close(BACKGROUND_CONTEXT)
  }
}

async function createBoundNative(targetSessionId: string, anchorMessageId?: string) {
  const context = anchorMessageId
    ? application.get('DbService').withWriteTx((tx) => {
        const backend = contexts.ensureBackendTx(
          tx,
          { version: 1, kind: 'pi-durable', fileName: `${randomUUID()}.sqlite` },
          'creating'
        )
        return contexts.reserveBranchTx(tx, {
          sessionId: targetSessionId,
          backendId: backend.id,
          anchorMessageId
        })
      })
    : prepareDurableBranch(targetSessionId)
  const root = await prepareDurableRoot(context.id)
  if ('status' in root) throw new Error(root.reason)
  const session = createSession(root.storage)
  const conversation = await session.commit(
    (tx) => tx.createConversation({ ownership: { kind: 'ownerless' } }),
    BACKGROUND_CONTEXT
  )
  await session.close(BACKGROUND_CONTEXT)
  const conversationId = String(conversation.id)
  contexts.bindContext(context.id, conversationId)
  return { backendId: context.backendId, conversationId, contextId: context.id }
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'fork-contexts-'))
  stores = path.join(directory, 'stores')
  await mkdir(stores)
  beforeFork = () => {}
  const original = application.getPath.bind(application)
  vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
    if (key === 'feature.agents.durable.stores') return filename ? path.join(stores, filename) : stores
    if (key === 'feature.agents.forks') return path.join(directory, 'forks', filename ?? '')
    return original(key, filename)
  })
  const agentId = randomUUID()
  const workspaceId = randomUUID()
  sessionId = randomUUID()
  dbh.db
    .insert(agentTable)
    .values({ id: agentId, type: 'pi-durable', name: 'Durable', instructions: '', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: workspaceId, type: 'user', name: 'Work', path: directory, orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: sessionId, agentId, workspaceId, name: 'Contexts', orderKey: 'a0' })
    .run()
  const driver = new PiDurableRuntimeDriver()
  runtimeDriverRegistry.register({
    type: 'pi-durable',
    validateSession() {},
    isForkCheckpoint: (value, binding) => driver.isForkCheckpoint(value, binding),
    async connect() {
      throw new Error('History operations must not run a model')
    },
    async fork(input) {
      await beforeFork(input)
      return driver.fork(input)
    }
  })

  oldNative = await createBoundNative(sessionId)
  const initial = await input('OLD_CONTEXT_ONLY', oldNative)
  messages.setEditRuntimeTx(dbh.db, sessionId, initial.id, oldNative.conversationId)
  await answer('First answer', oldNative)
  await input('Old second question', oldNative)
  await answer('Old second answer', oldNative)

  const next = messages.saveMessage({
    sessionId,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'CURRENT_CONTEXT_ONLY' }] } }
  })
  currentNative = await createBoundNative(sessionId, next.id)
  await appendEntry(currentNative.backendId, currentNative.conversationId, 'pi.user', 'CURRENT_CONTEXT_ONLY')
  await answer('Current answer', currentNative)
  await input('Selected question', currentNative)
  boundary = await answer('Selected answer', currentNative)
})

afterEach(async () => {
  dbh.sqlite.exec('DROP TRIGGER IF EXISTS reject_cloned_context')
  runtimeDriverRegistry.clearForTest()
  if (previous) runtimeDriverRegistry.register(previous)
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

async function input(
  text: string,
  native: { backendId: string; conversationId: string; contextId: string },
  target = sessionId
) {
  await appendEntry(native.backendId, native.conversationId, 'pi.user', text)
  return messages.saveMessage({
    sessionId: target,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
  })
}

async function answer(
  text: string,
  native: { backendId: string; conversationId: string; contextId: string },
  target = sessionId
) {
  const entryId = await appendEntry(native.backendId, native.conversationId, 'pi.assistant', text)
  return messages.saveMessage({
    sessionId: target,
    runtimeResumeToken: native.conversationId,
    nativeContextId: native.contextId,
    runtimeAnchor: {
      checkpoint: {
        runtime: 'pi-durable',
        backendId: native.backendId,
        conversationId: native.conversationId,
        entryId
      }
    },
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text }] } }
  })
}

function checkpoint(target: string, messageId: string) {
  const row = messages.readForkPrefixTx(dbh.db, target, messageId)!.at(-1)!
  return DurableForkCheckpointSchema.parse(RuntimeForkAnchorSchema.parse(row.data.runtimeAnchor).checkpoint)
}

it('keeps both histories independent after source removal and can fork either copied segment', async () => {
  const child = await new AgentSessionForkOperations().fork(sessionId, boundary.id)
  const rows = messages.listSessionMessages(child).items.toReversed()
  expect(rows.map((row) => row.data.parts?.[0])).toEqual(
    messages
      .listSessionMessages(sessionId)
      .items.toReversed()
      .map((row) => row.data.parts?.[0])
  )
  const firstCopy = rows[1]
  const lastCopy = rows.at(-1)!
  const old = checkpoint(child, firstCopy.id)
  const current = checkpoint(child, lastCopy.id)
  expect(old.conversationId).not.toBe(oldNative.conversationId)
  expect(current.conversationId).not.toBe(currentNative.conversationId)
  expect(old.backendId).not.toBe(current.backendId)
  const bindings = dbh.db
    .select()
    .from(agentSessionContextTable)
    .where(eq(agentSessionContextTable.sessionId, child))
    .all()
  expect(new Set(bindings.map((row) => `${row.backendId}:${row.nativeThreadId}`))).toEqual(
    new Set([`${old.backendId}:${old.conversationId}`, `${current.backendId}:${current.conversationId}`])
  )
  expect(bindings.every((row) => row.bindingState === 'bound')).toBe(true)
  expect(messages.getNativeSessionId(child)).toBe(current.conversationId)
  expect(
    contexts.branchTx(
      dbh.db,
      child,
      rows.find((row) => row.data.parts?.some((part) => part.type === 'text' && part.text === 'CURRENT_CONTEXT_ONLY'))!
        .id
    )?.nativeThreadId
  ).toBe(current.conversationId)
  const nativeText = await readNativeText(current.backendId, current.conversationId)
  expect(nativeText).toContain('CURRENT_CONTEXT_ONLY')
  expect(nativeText).not.toContain('OLD_CONTEXT_ONLY')
  dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).run()
  const olderFork = await new AgentSessionForkOperations().fork(child, firstCopy.id)
  const laterFork = await new AgentSessionForkOperations().fork(child, lastCopy.id)
  expect(messages.listSessionMessages(olderFork).items).toHaveLength(2)
  expect(messages.listSessionMessages(laterFork).items).toHaveLength(8)
  expect(checkpoint(olderFork, messages.listSessionMessages(olderFork).items[0].id).conversationId).not.toBe(
    old.conversationId
  )
  expect(checkpoint(laterFork, messages.listSessionMessages(laterFork).items[0].id).conversationId).not.toBe(
    current.conversationId
  )
  expect(
    messages
      .listSessionMessages(child)
      .items.toReversed()
      .map((row) => row.id)
  ).toEqual(rows.map((row) => row.id))
})

it('edits the later context without sending earlier checkpoints to its adapter or rewriting the earlier context', async () => {
  const child = await new AgentSessionForkOperations().fork(sessionId, boundary.id)
  const rows = messages.listSessionMessages(child).items.toReversed()
  const old = checkpoint(child, rows[1].id)
  const user = rows.find((row) =>
    row.data.parts?.some((part) => part.type === 'text' && part.text === 'Selected question')
  )!
  const target = { messageId: user.id, version: messages.readEditSnapshotTx(dbh.db, child, user.id).version }
  const { replacement, contextId } = await new AgentSessionForkOperations().edit(
    child,
    target,
    async () => {},
    (tx, nativeId, nextContextId) => {
      const [saved] = messages.saveMessagesTx(tx, {
        sessionId: child,
        messages: [{ role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edited question' }] } }]
      })
      const branch = reserveDurableBranchTx(tx, child, saved.id, nativeId, nextContextId)
      messages.setEditRuntimeTx(tx, child, saved.id, nativeId)
      return { replacement: saved.id, contextId: branch.id }
    }
  )
  expect(checkpoint(child, rows[1].id)).toEqual(old)
  const editedNative = messages.getNativeSessionId(child)!
  const editedBackendId = contexts.context(contextId).backendId
  const text = await readNativeText(editedBackendId, editedNative)
  expect(text).not.toContain('OLD_CONTEXT_ONLY')
  expect(text).not.toContain('Selected answer')
  await appendEntry(editedBackendId, editedNative, 'pi.user', 'Edited question')
  const editedReply = await answer(
    'Edited answer',
    { backendId: editedBackendId, conversationId: editedNative, contextId },
    child
  )
  const next = await new AgentSessionForkOperations().fork(child, editedReply.id)
  expect(messages.listSessionMessages(next).items).toHaveLength(8)
  expect(messages.getNativeSessionId(child, replacement)).toBe(editedNative)
})

it.each(['preparation', 'bindings changed', 'publication'] as const)(
  'publishes nothing and removes all prepared artifacts on %s failure',
  async (failure) => {
    if (failure === 'publication')
      dbh.sqlite.exec(
        `CREATE TRIGGER reject_cloned_context BEFORE INSERT ON agent_session_context WHEN NEW.session_id != '${sessionId}' BEGIN SELECT RAISE(ABORT, 'context publish failed'); END`
      )
    let count = 0
    beforeFork = () => {
      if (++count !== 2) return
      if (failure === 'preparation') throw new Error('second context failed')
      if (failure === 'publication') return
      dbh.db
        .update(agentSessionContextTable)
        .set({ checkpointMapping: { fork: {} } })
        .where(eq(agentSessionContextTable.sessionId, sessionId))
        .run()
    }
    await expect(new AgentSessionForkOperations().fork(sessionId, boundary.id)).rejects.toMatchObject(
      failure === 'preparation'
        ? { message: 'second context failed' }
        : failure === 'publication'
          ? { message: 'context publish failed' }
          : { reason: 'source_changed' }
    )
    expect(
      dbh.db
        .select()
        .from(agentSessionTable)
        .all()
        .map((row) => row.id)
    ).toEqual([sessionId])
    const resources = await readForkResources()
    for (const resource of resources) {
      expect(resource.nativeDisposition).toBe('retained')
      expect(resource.published).toEqual([])
      await expect(access(resource.artifactDirectory)).rejects.toMatchObject({ code: 'ENOENT' })
    }
  }
)

it('edits an earlier copied segment after source removal', async () => {
  const child = await new AgentSessionForkOperations().fork(sessionId, boundary.id)
  dbh.db.delete(agentSessionTable).where(eq(agentSessionTable.id, sessionId)).run()
  const rows = messages.listSessionMessages(child).items
  const user = rows.find((row) =>
    row.data.parts?.some((part) => part.type === 'text' && part.text === 'Old second question')
  )!
  const target = { messageId: user.id, version: messages.readEditSnapshotTx(dbh.db, child, user.id).version }
  const contextId = await new AgentSessionForkOperations().edit(
    child,
    target,
    async () => {},
    (tx, nativeId, nextContextId) => {
      const [saved] = messages.saveMessagesTx(tx, {
        sessionId: child,
        messages: [
          { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Old segment replacement' }] } }
        ]
      })
      const branch = reserveDurableBranchTx(tx, child, saved.id, nativeId, nextContextId)
      messages.setEditRuntimeTx(tx, child, saved.id, nativeId)
      return branch.id
    }
  )
  const id = messages.getNativeSessionId(child)!
  const backendId = contexts.context(contextId).backendId
  const text = await readNativeText(backendId, id)
  expect(text).toContain('OLD_CONTEXT_ONLY')
  expect(text).not.toContain('CURRENT_CONTEXT_ONLY')
  expect(text).not.toContain('Old second answer')
  expect(messages.listSessionMessages(child).items.map((row) => row.role)).toEqual(['user', 'assistant', 'user'])
})
