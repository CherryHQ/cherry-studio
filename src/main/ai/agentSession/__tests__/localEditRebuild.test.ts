import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, expect, it } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'

import { reserveLocalBranchTx } from '../localContext'
import { readSessionHistory } from '../sessionHistory'
import { planSessionTransitionTx } from '../threadOwnership'

const dbh = setupTestDatabase()
let sessionId: string
let agentId: string
let workspaceId: string

beforeEach(() => {
  workspaceId = randomUUID()
  sessionId = randomUUID()
  agentId = randomUUID()
  dbh.db
    .insert(agentTable)
    .values({ id: agentId, type: 'local', name: 'Local', instructions: '', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: workspaceId, name: 'Work', type: 'user', path: '/test', orderKey: 'a0' })
    .run()
  dbh.db.insert(agentSessionTable).values({ id: sessionId, agentId, workspaceId, name: 'Root', orderKey: 'a0' }).run()
  const runtime = agentProviderService.createRuntimeTx(dbh.db, {
    name: 'Codex',
    settings: {
      enabled: true,
      presetId: 'codex',
      executableOverride: process.execPath,
      args: ['fixture']
    }
  })
  agentProviderService.setAgentBindingTx(dbh.db, agentId, {
    runtimeId: runtime.id,
    enabled: true
  })
})

it('reserves a pending local edit context with reference history for the retained prefix', async () => {
  const user = messages.saveMessage({
    sessionId,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Turn 1' }] } }
  })
  const reply = messages.saveMessage({
    sessionId,
    parentId: user.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Reply 1' }] } }
  })
  const old = contexts.reserveBranchTx(dbh.db, {
    sessionId,
    runtimeKind: 'local',
    localProviderId: agentProviderService.getBinding(agentId)!.providerId,
    nativeThreadId: 'native-old',
    status: 'active'
  })
  messages.stampMessageContextTx(dbh.db, sessionId, [user.id, reply.id], old.id)

  const edited = messages.saveMessage({
    sessionId,
    parentId: reply.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edited turn' }] } }
  })
  const reserved = application.get('DbService').withWriteTx((tx) => {
    const value = reserveLocalBranchTx(tx, sessionId, agentId, edited.id)!
    messages.stampMessageContextTx(tx, sessionId, [edited.id], value.id)
    return value
  })
  expect(reserved).toMatchObject({
    runtimeKind: 'local',
    status: 'pending',
    handoffCutoffMessageId: edited.id,
    handoffStatus: 'pending'
  })
  expect(
    dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.id, reserved.id)).get()
  ).toMatchObject({ localProviderId: expect.any(String) })
  const reference = await readSessionHistory(sessionId, edited.id, reserved.id)
  expect(reference?.[0]).toMatchObject({ type: 'text' })
  const text = reference?.[0]?.type === 'text' ? reference[0].text : ''
  expect(text).toContain('Turn 1')
  expect(text).toContain('Reply 1')
  expect(text).not.toContain('Edited turn')
})

it('plans a fresh local context for a pending edit reservation instead of resuming an older provider thread', async () => {
  const currentProviderId = agentProviderService.getBinding(agentId)!.providerId
  const otherProviderId = randomUUID()
  dbh.db
    .insert(agentProviderTable)
    .values({ id: otherProviderId, presetId: 'cursor', createdAt: Date.now(), updatedAt: Date.now() })
    .run()
  const codexContext = contexts.reserveBranchTx(dbh.db, {
    sessionId,
    runtimeKind: 'local',
    localProviderId: currentProviderId,
    nativeThreadId: 'codex-old',
    status: 'active'
  })
  const cursorContext = contexts.reserveBranchTx(dbh.db, {
    sessionId,
    runtimeKind: 'local',
    localProviderId: otherProviderId,
    nativeThreadId: 'cursor-old',
    status: 'active',
    projectionState: { nativePrefixDiverged: true }
  })
  const u1 = messages.saveMessage({
    sessionId,
    contextId: codexContext.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Codex question' }] } }
  })
  const a1 = messages.saveMessage({
    sessionId,
    parentId: u1.id,
    contextId: codexContext.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Codex answer' }] } }
  })
  const u2 = messages.saveMessage({
    sessionId,
    parentId: a1.id,
    contextId: cursorContext.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Cursor question' }] } }
  })
  const a2 = messages.saveMessage({
    sessionId,
    parentId: u2.id,
    contextId: cursorContext.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Cursor answer' }] } }
  })
  const edited = messages.saveMessage({
    sessionId,
    parentId: a2.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Edited cursor question' }] } }
  })
  const pending = messages.saveMessage({
    sessionId,
    parentId: edited.id,
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const reserved = application.get('DbService').withWriteTx((tx) => {
    const value = reserveLocalBranchTx(tx, sessionId, agentId, edited.id)!
    messages.stampMessageContextTx(tx, sessionId, [edited.id], value.id)
    return value
  })
  const plan = planSessionTransitionTx(
    dbh.db,
    sessionId,
    { kind: 'local', localProviderId: currentProviderId },
    pending.id
  )
  expect(plan.plan).toMatchObject({
    kind: 'create_fresh',
    handoffCutoffMessageId: a2.id
  })
  expect(plan.latestContext?.row.id).toBe(reserved.id)
  const reference = await readSessionHistory(sessionId, edited.id, plan.latestContext!.row.id)
  const text = reference?.[0]?.type === 'text' ? reference[0].text : ''
  expect(text).toContain('Cursor answer')
  expect(text).not.toContain('Edited cursor question')
})
