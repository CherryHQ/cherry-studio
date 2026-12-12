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

import { prepareClaudeBranch, reserveClaudeBranchTx } from '../claudeContext'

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

it('rewinds Claude in the same conversation and keeps the native boundary until a new turn completes', () => {
  const configDir = '/test/claude'
  const context = prepareClaudeBranch(sessionId, configDir)
  const nativeId = context.nativeThreadId!
  const add = (role: 'user' | 'assistant', text: string) =>
    messages.saveMessage({ sessionId, message: { role, status: 'success', data: { parts: [{ type: 'text', text }] } } })
  const first = add('user', 'first')
  const reply = add('assistant', 'retained')
  const target = add('user', 'removed')
  const last = add('assistant', 'removed response')
  const anchor = randomUUID()
  application
    .get('DbService')
    .withWriteTx((tx) =>
      messages.stampMessageContextTx(tx, sessionId, [first.id, reply.id, target.id, last.id], context.id)
    )
  const rewind = (head: string, preview = false) =>
    messages.rewindClaudeConversation(sessionId, target.id, head, context.id, nativeId, configDir, anchor, preview)
  expect(() => rewind(reply.id)).toThrow()
  rewind(last.id, true)
  expect(messages.captureHead(sessionId)).toBe(last.id)
  rewind(last.id)
  expect(messages.captureHead(sessionId)).toBe(reply.id)
  expect(
    dbh.db
      .select()
      .from(agentSessionTable)
      .all()
      .map((row) => row.id)
  ).toEqual([sessionId])
  expect(prepareClaudeBranch(sessionId, configDir).runtimeMeta?.resumeSessionAt).toBe(anchor)
  contexts.finishClaudeRewind(context.id, randomUUID())
  expect(contexts.context(context.id).runtimeMeta?.resumeSessionAt).toBe(anchor)
  contexts.finishClaudeRewind(context.id, anchor)
  expect(contexts.context(context.id).runtimeMeta?.resumeSessionAt).toBeUndefined()
  messages.rewindClaudeConversation(sessionId, first.id, reply.id, context.id, nativeId, configDir, null)
  expect(prepareClaudeBranch(sessionId, configDir).nativeThreadId).not.toBe(nativeId)
  expect(
    dbh.db
      .select()
      .from(agentSessionTable)
      .all()
      .map((row) => row.id)
  ).toEqual([sessionId])
})
