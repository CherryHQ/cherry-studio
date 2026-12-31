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

import { prepareDurableBranch } from '../../piDurable/durableContext'
import {
  prepareClaudeBranch,
  rebuildClaudeBranch,
  reserveClaudeBranchTx,
  resolveClaudeBranchNativeIdentity,
  resolveClaudeBranchResumeToken
} from '../claudeContext'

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

it('uses a fresh Claude identity when the latest native token belongs to a foreign branch', () => {
  const initial = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Remember mango' }] } }
  })
  const foreign = prepareDurableBranch(sessionId, initial.id)
  const foreignNativeId = randomUUID()
  contexts.activateContext(foreign.id, foreignNativeId, { supersedeSession: false })
  application.get('DbService').withWriteTx((tx) => {
    messages.bindInputContextTx(tx, sessionId, initial.id, foreign.id)
  })
  const current = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Continue' }] } }
  })

  const resume = resolveClaudeBranchResumeToken(sessionId, '/test/claude', foreignNativeId, current.id)
  const context = prepareClaudeBranch(sessionId, '/test/claude', resume, current.id)

  expect(resume).toBeUndefined()
  expect(context.id).not.toBe(foreign.id)
  expect(context.runtimeKind).toBe('claude-code')
  expect(context.nativeThreadId).not.toBe(foreignNativeId)
  expect(context.handoffStatus).toBe('pending')
  expect(context.handoffCutoffMessageId).toBe(current.id)
  expect(resolveClaudeBranchNativeIdentity(sessionId, '/test/claude', foreignNativeId, current.id)).toBeUndefined()
})

it('accepts a native identity only for the matching Claude branch reservation', () => {
  prepareClaudeBranch(sessionId, '/test/claude')
  const edited = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Edited request' }] } }
  })
  const pendingReply = messages.saveMessage({
    sessionId,
    parentId: edited.id,
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const nativeId = randomUUID()
  application.get('DbService').withWriteTx((tx) => {
    const reserved = reserveClaudeBranchTx(tx, sessionId, edited.id, nativeId)
    messages.stampMessageContextTx(tx, sessionId, [edited.id], reserved.id)
  })

  expect(resolveClaudeBranchResumeToken(sessionId, '/test/claude', nativeId, pendingReply.id)).toBeUndefined()
  const identity = resolveClaudeBranchNativeIdentity(sessionId, '/test/claude', nativeId, pendingReply.id)
  expect(identity).toBe(nativeId)
  expect(prepareClaudeBranch(sessionId, '/test/claude', identity, pendingReply.id, true)).toMatchObject({
    nativeThreadId: nativeId,
    status: 'pending'
  })
  expect(resolveClaudeBranchNativeIdentity(sessionId, '/test/other-claude', nativeId, pendingReply.id)).toBeUndefined()
  expect(resolveClaudeBranchNativeIdentity(sessionId, '/test/claude', randomUUID(), pendingReply.id)).toBeUndefined()
})

it('resolves a resume token only from the active destination Claude branch', () => {
  const context = prepareClaudeBranch(sessionId, '/test/claude')
  contexts.activateContext(context.id, context.nativeThreadId!, { supersedeSession: false })

  expect(resolveClaudeBranchResumeToken(sessionId, '/test/claude')).toBe(context.nativeThreadId)
  expect(resolveClaudeBranchResumeToken(sessionId, '/test/other-claude')).toBeUndefined()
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

  expect(resolveClaudeBranchResumeToken(sessionId, '/test/claude', 'cc-old', pendingReply.id)).toBe(forkedId)
  expect(resolveClaudeBranchNativeIdentity(sessionId, '/test/claude', forkedId, pendingReply.id)).toBe(forkedId)
  expect(resolveClaudeBranchNativeIdentity(sessionId, '/test/claude', 'cc-old', pendingReply.id)).toBeUndefined()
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
