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
  expect(context.projectionState?.referenceHistory).toBe(true)
  expect(resolveClaudeBranchNativeIdentity(sessionId, '/test/claude', foreignNativeId, current.id)).toBeUndefined()
})

it('accepts a native identity only for the matching Claude branch reservation', () => {
  prepareClaudeBranch(sessionId, '/test/claude')
  const edited = messages.saveMessage({
    sessionId,
    message: { role: 'user', data: { parts: [{ type: 'text', text: 'Edited request' }] } }
  })
  const nativeId = randomUUID()
  application.get('DbService').withWriteTx((tx) => {
    const reserved = reserveClaudeBranchTx(tx, sessionId, edited.id, nativeId)
    messages.stampMessageContextTx(tx, sessionId, [edited.id], reserved.id)
  })

  expect(resolveClaudeBranchNativeIdentity(sessionId, '/test/claude', nativeId, edited.id)).toBe(nativeId)
  expect(resolveClaudeBranchNativeIdentity(sessionId, '/test/other-claude', nativeId, edited.id)).toBeUndefined()
  expect(resolveClaudeBranchNativeIdentity(sessionId, '/test/claude', randomUUID(), edited.id)).toBeUndefined()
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
