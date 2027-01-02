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

it('reconnects fresh after a stale-resume reset without falling back to the ancestor', () => {
  const rootContext = contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude').id,
    prepareClaudeBranch(sessionId, '/test/claude').nativeThreadId!,
    { supersedeSession: false }
  ).activated
  const parent = messages.saveMessage({
    sessionId,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const staleChild = messages.saveMessage({
    sessionId,
    parentId: parent.id,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const sibling = messages.saveMessage({
    sessionId,
    parentId: parent.id,
    message: { role: 'assistant', data: { parts: [] } }
  })
  // Simulate the failed conversation owning `stale-id` at the failed head.
  const staleCtx = contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude', 'stale-id', staleChild.id).id,
    'stale-id',
    { supersedeSession: false }
  ).activated

  messages.clearRuntimeResumeTokens(sessionId, 'stale-id')
  messages.markStaleResumeResetBoundary(sessionId, staleChild.id)

  // Failed branch goes fresh instead of falling back to the healthy ancestor.
  expect(messages.getLastRuntimeResumeToken(sessionId, staleChild.id)).toBeNull()

  // The hidden root binding no longer blocks fresh allocation: the reset
  // boundary truncates ancestor fallback so the failed head reserves fresh.
  const reconnected = prepareClaudeBranch(sessionId, '/test/claude', undefined, staleChild.id)
  expect(reconnected.id).not.toBe(rootContext.id)
  expect(reconnected.id).not.toBe(staleCtx.id)
  expect(reconnected.nativeThreadId).toBeTruthy()
  expect(reconnected.nativeThreadId).not.toBe(rootContext.nativeThreadId)
  expect(reconnected.handoffCutoffMessageId).toBe(staleChild.id)
  expect(reconnected.status).toBe('pending')

  // Reconnect is idempotent — the fresh head-anchored binding is reused.
  expect(prepareClaudeBranch(sessionId, '/test/claude', undefined, staleChild.id).id).toBe(reconnected.id)

  // Healthy sibling paths exclude the boundary row and keep the root binding.
  expect(prepareClaudeBranch(sessionId, '/test/claude', undefined, sibling.id).id).toBe(rootContext.id)
  expect(messages.getLastRuntimeResumeToken(sessionId, sibling.id)).toBe(rootContext.nativeThreadId)
  // root (active) + stale (reclaimable) + reconnected (pending).
  expect(sessionContexts()).toHaveLength(3)
})

it('preserves the recovered context when /clear runs on a descendant after stale recovery', () => {
  contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude').id,
    prepareClaudeBranch(sessionId, '/test/claude').nativeThreadId!,
    { supersedeSession: false }
  )
  const parent = messages.saveMessage({
    sessionId,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const staleChild = messages.saveMessage({
    sessionId,
    parentId: parent.id,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const staleCtx = contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude', 'stale-id', staleChild.id).id,
    'stale-id',
    { supersedeSession: false }
  ).activated
  messages.clearRuntimeResumeTokens(sessionId, 'stale-id')
  expect(contexts.context(staleCtx.id).status).toBe('reclaimable')
  messages.markStaleResumeResetBoundary(sessionId, staleChild.id)

  const reconnected = prepareClaudeBranch(sessionId, '/test/claude', undefined, staleChild.id)
  // Simulate successful recovery: the fresh binding is now active.
  const recoveredNative = contexts.activateContext(reconnected.id, reconnected.nativeThreadId!, {
    supersedeSession: false
  }).activated.nativeThreadId!

  // Same-anchor reconnect is truly idempotent — no churn of the native identity.
  const sameAnchor = prepareClaudeBranch(sessionId, '/test/claude', undefined, staleChild.id)
  expect(sameAnchor.id).toBe(reconnected.id)
  expect(sameAnchor.nativeThreadId).toBe(recoveredNative)

  const descendant = messages.saveMessage({
    sessionId,
    parentId: staleChild.id,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'follow-up' }] } }
  })

  // Normal next turn reuses the recovered binding.
  const resumed = prepareClaudeBranch(sessionId, '/test/claude', undefined, descendant.id)
  expect(resumed.id).toBe(reconnected.id)
  expect(resumed.nativeThreadId).toBe(recoveredNative)

  // `/clear` with a new native on the descendant must fork a separate context
  // instead of rewriting the healthy recovered one in place.
  const clearedNative = randomUUID()
  const cleared = prepareClaudeBranch(sessionId, '/test/claude', clearedNative, descendant.id)
  expect(cleared.id).not.toBe(reconnected.id)
  expect(cleared.nativeThreadId).toBe(clearedNative)
  expect(cleared.runtimeMeta).toEqual(reconnected.runtimeMeta)

  // Healthy recovered binding is untouched.
  expect(contexts.context(reconnected.id).nativeThreadId).toBe(recoveredNative)
  expect(contexts.context(reconnected.id).status).toBe('active')

  // Fork is idempotent for the same new native.
  expect(prepareClaudeBranch(sessionId, '/test/claude', clearedNative, descendant.id).id).toBe(cleared.id)
  // root + stale (reclaimable) + reconnected + cleared.
  expect(sessionContexts()).toHaveLength(4)
})

it('preserves the recovered context when /clear uses a stale branchHead after recovery', () => {
  contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude').id,
    prepareClaudeBranch(sessionId, '/test/claude').nativeThreadId!,
    { supersedeSession: false }
  )
  const parent = messages.saveMessage({
    sessionId,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const staleChild = messages.saveMessage({
    sessionId,
    parentId: parent.id,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const staleCtx = contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude', 'stale-id', staleChild.id).id,
    'stale-id',
    { supersedeSession: false }
  ).activated
  messages.clearRuntimeResumeTokens(sessionId, 'stale-id')
  expect(contexts.context(staleCtx.id).status).toBe('reclaimable')
  messages.markStaleResumeResetBoundary(sessionId, staleChild.id)

  const reconnected = prepareClaudeBranch(sessionId, '/test/claude', undefined, staleChild.id)
  const recoveredNative = contexts.activateContext(reconnected.id, reconnected.nativeThreadId!, {
    supersedeSession: false
  }).activated.nativeThreadId!

  // Follow-up advances the product head past the reset anchor.
  messages.saveMessage({
    sessionId,
    parentId: staleChild.id,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'follow-up' }] } }
  })

  // Persistent connections pass the stale `branchHead` on native `/clear`
  // rotation while the product head is already the descendant. The healthy
  // recovered context must be preserved and the new identity forked instead
  // of rewriting in place.
  const clearedNative = randomUUID()
  const cleared = prepareClaudeBranch(sessionId, '/test/claude', clearedNative, staleChild.id)
  expect(cleared.id).not.toBe(reconnected.id)
  expect(cleared.nativeThreadId).toBe(clearedNative)
  expect(contexts.context(reconnected.id).nativeThreadId).toBe(recoveredNative)
  expect(sessionContexts()).toHaveLength(4)
})

it('forks a separate context when same-anchor /clear supplies a new native', () => {
  contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude').id,
    prepareClaudeBranch(sessionId, '/test/claude').nativeThreadId!,
    { supersedeSession: false }
  )
  const parent = messages.saveMessage({
    sessionId,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const staleChild = messages.saveMessage({
    sessionId,
    parentId: parent.id,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const staleCtx = contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude', 'stale-id', staleChild.id).id,
    'stale-id',
    { supersedeSession: false }
  ).activated
  messages.clearRuntimeResumeTokens(sessionId, 'stale-id')
  expect(contexts.context(staleCtx.id).status).toBe('reclaimable')
  messages.markStaleResumeResetBoundary(sessionId, staleChild.id)

  const reconnected = prepareClaudeBranch(sessionId, '/test/claude', undefined, staleChild.id)
  const recoveredNative = contexts.activateContext(reconnected.id, reconnected.nativeThreadId!, {
    supersedeSession: false
  }).activated.nativeThreadId!

  // No unique-anchor constraint remains in the thread-ownership model, so a
  // same-anchor `/clear` with a new native forks instead of throwing. The
  // healthy binding is preserved.
  const forked = prepareClaudeBranch(sessionId, '/test/claude', randomUUID(), staleChild.id)
  expect(forked.id).not.toBe(reconnected.id)
  expect(contexts.context(reconnected.id).nativeThreadId).toBe(recoveredNative)
  expect(contexts.context(reconnected.id).handoffCutoffMessageId).toBe(staleChild.id)
})

it('allocates fresh instead of reusing a reclaimed edit fork identity', () => {
  contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude').id,
    prepareClaudeBranch(sessionId, '/test/claude').nativeThreadId!,
    { supersedeSession: false }
  )
  const edited = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Edited request' }] } }
  })
  const deadId = randomUUID()
  const fork = application.get('DbService').withWriteTx((tx) => {
    const reserved = reserveClaudeBranchTx(tx, sessionId, edited.id, deadId)
    messages.stampMessageContextTx(tx, sessionId, [edited.id], reserved.id)
    return reserved
  })

  messages.clearNativeSessionIds(sessionId, deadId)
  messages.markStaleResumeResetBoundary(sessionId, edited.id)

  const rotated = prepareClaudeBranch(sessionId, '/test/claude', undefined, edited.id)
  expect(rotated.id).not.toBe(fork.id)
  expect(rotated.nativeThreadId).toBeTruthy()
  expect(rotated.nativeThreadId).not.toBe(deadId)
  expect(rotated.status).toBe('pending')
})

it('reserves an edit fork below a reset boundary with a fresh cutoff', () => {
  contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude').id,
    prepareClaudeBranch(sessionId, '/test/claude').nativeThreadId!,
    { supersedeSession: false }
  )
  const parent = messages.saveMessage({
    sessionId,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const staleChild = messages.saveMessage({
    sessionId,
    parentId: parent.id,
    message: { role: 'assistant', data: { parts: [] } }
  })
  const staleCtx = contexts.activateContext(
    prepareClaudeBranch(sessionId, '/test/claude', 'stale-id', staleChild.id).id,
    'stale-id',
    { supersedeSession: false }
  ).activated
  messages.clearRuntimeResumeTokens(sessionId, 'stale-id')
  expect(contexts.context(staleCtx.id).status).toBe('reclaimable')
  messages.markStaleResumeResetBoundary(sessionId, staleChild.id)
  // Recover first so a healthy binding exists at the reset anchor.
  const recovered = prepareClaudeBranch(sessionId, '/test/claude', undefined, staleChild.id)
  expect(recovered.handoffCutoffMessageId).toBe(staleChild.id)
  const edited = messages.saveMessage({
    sessionId,
    parentId: staleChild.id,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Edited below reset' }] } }
  })
  const nativeId = randomUUID()
  const reserved = application
    .get('DbService')
    .withWriteTx((tx) => reserveClaudeBranchTx(tx, sessionId, edited.id, nativeId))
  expect(reserved.handoffCutoffMessageId).toBe(edited.id)
  expect(reserved.nativeThreadId).toBe(nativeId)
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

it('retains prior Claude configDir contexts across configDir switches and supersedes only matching configDir roots', () => {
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
  expect(settled?.superseded).toEqual([])
  expect(contexts.context(original.id).status).toBe('active')
  expect(contexts.isNativeThreadClaimed('claude-code', 'cc-original')).toBe(true)

  // Switching back on an empty segment reuses original; activating a fresh matching configDir supersedes only it.
  expect(prepareClaudeBranch(sessionId, '/test/claude').id).toBe(original.id)
  const replacement = prepareClaudeBranch(sessionId, '/test/claude', 'cc-replacement')
  expect(replacement.id).not.toBe(original.id)
  const replaced = contexts.confirmNativeAdmission(replacement.id)
  expect(replaced?.superseded.map((row) => row.id)).toEqual([original.id])
  expect(contexts.context(original.id).status).toBe('reclaimable')
  expect(contexts.context(switched.id).status).toBe('active')
  expect(contexts.isNativeThreadClaimed('claude-code', 'cc-original')).toBe(false)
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

it('uses the resolved target configDir for a rebuilt edit instead of a retained source context configDir', () => {
  const source = contexts.reserveBranchTx(dbh.db, {
    sessionId,
    runtimeKind: 'claude-code',
    runtimeMeta: { configDir: '/api-key-config' },
    nativeThreadId: 'api-thread',
    status: 'active'
  })
  const edited = messages.saveMessage({
    sessionId,
    contextId: source.id,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Edited after provider switch' }] } }
  })
  const nativeId = randomUUID()
  const reserved = application.get('DbService').withWriteTx((tx) => {
    const value = reserveClaudeBranchTx(tx, sessionId, edited.id, nativeId, source.id, '/Users/test/.claude')
    messages.stampMessageContextTx(tx, sessionId, [edited.id], value.id)
    return value
  })
  expect(reserved.runtimeMeta).toEqual({ configDir: '/Users/test/.claude' })
})

it('reserves a rebuild edit context in the caller-resolved configDir when no Claude branch exists', () => {
  const edited = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Edited with external CLI' }] } }
  })
  const nativeId = randomUUID()
  const reserved = application.get('DbService').withWriteTx((tx) => {
    const value = reserveClaudeBranchTx(tx, sessionId, edited.id, nativeId, undefined, '/Users/test/.claude')
    messages.stampMessageContextTx(tx, sessionId, [edited.id], value.id)
    return value
  })
  expect(reserved.runtimeMeta).toEqual({ configDir: '/Users/test/.claude' })
})

it('reserves a rebuild edit context from the default config dir when no Claude branch exists', () => {
  const edited = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Edited without prior Claude history' }] } }
  })
  const nativeId = randomUUID()
  const reserved = application.get('DbService').withWriteTx((tx) => {
    const value = reserveClaudeBranchTx(tx, sessionId, edited.id, nativeId)
    messages.stampMessageContextTx(tx, sessionId, [edited.id], value.id)
    return value
  })
  expect(reserved).toMatchObject({
    status: 'pending',
    nativeThreadId: nativeId,
    handoffCutoffMessageId: edited.id,
    handoffStatus: 'pending'
  })
  expect(reserved.runtimeMeta?.configDir).toBe(application.getPath('feature.agents.claude.root'))
  expect(messages.getSessionMessage(sessionId, edited.id).data).toBeTruthy()
})
