import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, it } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'

import { prepareClaudeBranch, rebuildClaudeBranch, reserveClaudeBranchTx } from '../claudeContext'

const dbh = setupTestDatabase()
let sessionId: string
const sessionContexts = () =>
  dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, sessionId)).all()
beforeEach(() => {
  const workspaceId = randomUUID()
  sessionId = randomUUID()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: workspaceId, name: 'Work', type: 'user', path: '/test', orderKey: 'a0' })
    .run()
  dbh.db.insert(agentSessionTable).values({ id: sessionId, workspaceId, name: 'Root', orderKey: 'a0' }).run()
})

it('reuses a reserved Claude identity only within its captured configDir', () => {
  const context = prepareClaudeBranch(sessionId, '/test/claude')
  expect(context.status).toBe('pending')
  expect(context.nativeThreadId).toBeTruthy()
  expect(prepareClaudeBranch(sessionId, '/test/claude').id).toBe(context.id)
  const switched = prepareClaudeBranch(sessionId, '/test/another-config')
  expect(switched.id).not.toBe(context.id)
  expect(switched.runtimeMeta).toEqual({ configDir: '/test/another-config' })
  expect(switched.status).toBe('pending')
  expect(sessionContexts().map((row) => row.id)).toEqual([context.id, switched.id])
})

it('rolls back an edit binding with its message metadata and then captures the selected branch', () => {
  const original = prepareClaudeBranch(sessionId, '/test/claude')
  const edited = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Edited request' }] } }
  })
  const nativeId = randomUUID()
  expect(() =>
    application.get('DbService').withWriteTx((tx) => {
      const reserved = reserveClaudeBranchTx(tx, sessionId, edited.id, nativeId)
      messages.stampMessageContextTx(tx, sessionId, [edited.id], reserved.id)
      throw new Error('Edit was cancelled')
    })
  ).toThrow('cancelled')
  expect(sessionContexts().map((row) => row.id)).toEqual([original.id])
  expect(
    dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, edited.id)).get()?.contextId
  ).toBeNull()

  const branch = application.get('DbService').withWriteTx((tx) => {
    const reserved = reserveClaudeBranchTx(tx, sessionId, edited.id, nativeId)
    messages.stampMessageContextTx(tx, sessionId, [edited.id], reserved.id)
    return reserved
  })
  expect(prepareClaudeBranch(sessionId, '/test/claude')).toMatchObject({
    id: branch.id,
    runtimeMeta: original.runtimeMeta,
    nativeThreadId: nativeId,
    status: 'pending'
  })
  expect(contexts.context(original.id).nativeThreadId).toBe(original.nativeThreadId)
})

// The first reply owns the native binding and is removed atomically when the user resends an edit.
it('reuses the original configDir after replacing the first reply', () => {
  const original = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'First request' }] } }
  })
  const reply = messages.saveMessage({
    sessionId,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'First answer' }] } }
  })
  const root = prepareClaudeBranch(sessionId, '/test/claude', undefined, reply.id)
  const nativeId = randomUUID()

  const edited = application.get('DbService').withWriteTx((tx) => {
    const target = messages.readEditSnapshotTx(tx, sessionId, original.id)
    const sourceConfigDir =
      contexts.resolveBranchContextTx(tx, sessionId, reply.id).branchContext?.row?.runtimeMeta?.configDir ?? undefined
    messages.replaceEditBranchTx(tx, sessionId, target.plan)
    const edited = messages.saveMessage(
      { sessionId, message: { role: 'user', data: { parts: [{ type: 'text', text: 'Edited request' }] } } },
      { db: tx }
    )
    reserveClaudeBranchTx(tx, sessionId, edited.id, nativeId, sourceConfigDir)
    return edited
  })

  expect(prepareClaudeBranch(sessionId, '/test/claude', nativeId, edited.id)).toMatchObject({
    runtimeMeta: root.runtimeMeta,
    nativeThreadId: nativeId,
    handoffCutoffMessageId: edited.id
  })
})

it('supersedes an incompatible active Claude configDir context even on an empty segment', () => {
  const original = contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude', 'cc-original').id,
    'cc-original',
    { supersedeSession: false }
  ).activated
  expect(contexts.context(original.id)).toMatchObject({ status: 'active', handoffStatus: 'none' })
  expect(contexts.isNativeThreadClaimed('claude-code', 'cc-original')).toBe(true)

  const switched = prepareClaudeBranch(sessionId, '/test/another-config')
  expect(switched.id).not.toBe(original.id)
  expect(switched.handoffStatus).toBe('none')

  const settled = contexts.confirmNativeAdmission(switched.id)
  expect(settled?.activated).toMatchObject({ id: switched.id, status: 'active' })
  expect(settled?.superseded.map((row) => row.id)).toContain(original.id)
  expect(contexts.context(original.id).status).toBe('reclaimable')
  expect(contexts.isNativeThreadClaimed('claude-code', 'cc-original')).toBe(false)
})

it('opens a fresh Claude context instead of resuming the old transcript after a workspace switch', async () => {
  const { agentSessionService } = await import('@data/services/AgentSessionService')
  const first = prepareClaudeBranch(sessionId, '/test/claude')
  const user = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Work in project A' }] } }
  })
  expect(user.id).toBeTruthy()
  contexts.bindContext(first.id, first.nativeThreadId!)
  const otherWorkspaceId = randomUUID()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: otherWorkspaceId, name: 'Other', type: 'user', path: '/unrelated-project', orderKey: 'a1' })
    .run()

  agentSessionService.setWorkspace(sessionId, { type: 'user', workspaceId: otherWorkspaceId })

  expect(contexts.context(first.id).status).toBe('reclaimable')
  const next = prepareClaudeBranch(sessionId, '/test/claude')
  expect(next.id).not.toBe(first.id)
  expect(next.nativeThreadId).not.toBe(first.nativeThreadId)
  expect(next.status).toBe('pending')
})

it('selects the newly forked Claude context when an edit-and-resend turn has a pending assistant placeholder (#28533)', () => {
  const original = contexts.activateContext(prepareClaudeBranch(sessionId, '/test/claude', 'cc-old').id, 'cc-old', {
    supersedeSession: false
  }).activated
  const u1 = messages.saveMessage({
    sessionId,
    contextId: original.id,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Turn 1' }] } }
  })
  const a1 = messages.saveMessage({
    sessionId,
    parentId: u1.id,
    contextId: original.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Reply 1' }] } }
  })
  const forkedId = randomUUID()
  const { pendingReply, forkedBranch } = application.get('DbService').withWriteTx((tx) => {
    const edited = messages.saveMessage(
      {
        sessionId,
        parentId: a1.id,
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'Turn 2 edited' }] } }
      },
      { db: tx }
    )
    const pendingReply = messages.saveMessage(
      {
        sessionId,
        parentId: edited.id,
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      },
      { db: tx }
    )
    const reserved = reserveClaudeBranchTx(tx, sessionId, edited.id, forkedId)
    messages.stampMessageContextTx(tx, sessionId, [edited.id], reserved.id)
    const forkedBranch = contexts.activateContextTx(tx, reserved.id, forkedId, {
      supersedeSession: false
    }).activated
    return { pendingReply, forkedBranch }
  })

  expect(prepareClaudeBranch(sessionId, '/test/claude', forkedId, pendingReply.id, true)).toMatchObject({
    id: forkedBranch.id,
    nativeThreadId: forkedId,
    status: 'active'
  })
})

it('rebuilds a missing Claude edit branch against pre-edit settled history instead of falling back to the prior active thread', () => {
  const original = contexts.activateContext(prepareClaudeBranch(sessionId, '/test/claude', 'cc-old').id, 'cc-old', {
    supersedeSession: false
  }).activated
  const u1 = messages.saveMessage({
    sessionId,
    contextId: original.id,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Turn 1' }] } }
  })
  const a1 = messages.saveMessage({
    sessionId,
    parentId: u1.id,
    contextId: original.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Reply 1' }] } }
  })
  const forkedId = randomUUID()
  const { pendingReply, forkedBranch } = application.get('DbService').withWriteTx((tx) => {
    const edited = messages.saveMessage(
      {
        sessionId,
        parentId: a1.id,
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'Turn 2 edited' }] } }
      },
      { db: tx }
    )
    const pendingReply = messages.saveMessage(
      {
        sessionId,
        parentId: edited.id,
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      },
      { db: tx }
    )
    const reserved = reserveClaudeBranchTx(tx, sessionId, edited.id, forkedId)
    messages.stampMessageContextTx(tx, sessionId, [edited.id], reserved.id)
    const forkedBranch = contexts.activateContextTx(tx, reserved.id, forkedId, {
      supersedeSession: false
    }).activated
    return { pendingReply, forkedBranch }
  })

  const rebuilt = rebuildClaudeBranch(forkedBranch, pendingReply.id)
  expect(contexts.context(forkedBranch.id).status).toBe('reclaimable')
  expect(rebuilt.handoffCutoffMessageId).toBe(a1.id)
  expect(rebuilt.handoffStatus).toBe('pending')
  expect(prepareClaudeBranch(sessionId, '/test/claude', undefined, pendingReply.id, true)).toMatchObject({
    id: rebuilt.id,
    nativeThreadId: rebuilt.nativeThreadId,
    status: 'pending'
  })

  // Turn 1 edit + missing file rebuild must not produce a handoff cutoff.
  const sTurn1 = randomUUID()
  const workspaceId = dbh.db
    .select({ workspaceId: agentSessionTable.workspaceId })
    .from(agentSessionTable)
    .where(eq(agentSessionTable.id, sessionId))
    .get()!.workspaceId
  dbh.db.insert(agentSessionTable).values({ id: sTurn1, workspaceId, name: 'Turn 1', orderKey: 'a1' }).run()
  const turn1 = application.get('DbService').withWriteTx((tx) => {
    const edited = messages.saveMessage(
      {
        sessionId: sTurn1,
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'Turn 1 edited' }] } }
      },
      { db: tx }
    )
    const pending = messages.saveMessage(
      {
        sessionId: sTurn1,
        parentId: edited.id,
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      },
      { db: tx }
    )
    const reserved = reserveClaudeBranchTx(tx, sTurn1, edited.id, randomUUID(), '/test/claude')
    messages.stampMessageContextTx(tx, sTurn1, [edited.id], reserved.id)
    return { pending, reserved }
  })
  const rebuiltTurn1 = rebuildClaudeBranch(turn1.reserved, turn1.pending.id)
  expect(rebuiltTurn1.handoffCutoffMessageId).toBeNull()
  expect(rebuiltTurn1.handoffStatus).toBe('none')
  expect(prepareClaudeBranch(sTurn1, '/test/claude', undefined, turn1.pending.id, true).id).toBe(rebuiltTurn1.id)
})
