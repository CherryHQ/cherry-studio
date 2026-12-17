import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { beforeEach, describe, expect, it } from 'vitest'

import { application } from '@application'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx, getAgentSessionHead } from '@data/services/agentSessionMessageTree'
import {
  requireManagedScheduleContextTx,
  reserveManagedScheduleContextTx,
  retireManagedScheduleContextsTx
} from '@data/services/managedScheduleContext'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'

describe('private scheduled work in a user conversation', () => {
  const dbh = setupTestDatabase()
  const sessionId = 'original'
  const scope = { taskId: 'monitor', planRevision: 1, scopeKey: 'grant-one' }
  beforeEach(() => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'workspace', name: 'Work', path: '/test', type: 'user', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: sessionId, workspaceId: 'workspace', name: 'Session', orderKey: 'a0' })
      .run()
    ensureAgentSessionRootTx(dbh.db, sessionId)
  })
  function reserve(request = scope) {
    return application.get('DbService').withWriteTx((tx) => {
      const branch = reserveManagedScheduleContextTx(tx, sessionId, request)
      const [input, reply] = messages.saveMessagesTx(tx, {
        sessionId,
        ...branch,
        managedScheduleRunId: randomUUID(),
        messages: [
          {
            id: randomUUID(),
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'secretmonitor' }] }
          },
          { id: randomUUID(), role: 'assistant', status: 'pending', data: { parts: [] } }
        ]
      })
      messages.linkReplyTx(tx, sessionId, [input.id], reply.id)
      return { ...branch, inputId: input.id, replyId: reply.id }
    })
  }
  function settle({ replyId, contextId }: ReturnType<typeof reserve>) {
    messages.saveMessage({
      sessionId,
      contextId,
      message: {
        id: replyId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'secretsummary' }] }
      }
    })
  }
  it('preserves the public branch, protects both rows and never replays a private reply as reference history', async () => {
    const root = getAgentSessionHead(dbh.db, sessionId)!
    const first = messages.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'publicquestion' }] } }
    })
    const before = dbh.db.select().from(agentSessionTable).get()
    const run = reserve()
    settle(run)
    expect(dbh.db.select().from(agentSessionTable).get()).toEqual(before)
    expect(messages.branchTip(sessionId, root)).toBe(first.id)
    expect(() => messages.selectBranch(sessionId, run.inputId)).toThrow()
    expect(messages.readForkPrefixTx(dbh.db, sessionId, run.replyId)).toBeUndefined()
    expect(() => messages.deleteSessionMessage(sessionId, run.replyId)).toThrow()
    for (const visibility of ['desktop', 'external'] as const) {
      for (const id of [run.inputId, run.replyId])
        expect(() => messages.getSessionMessage(sessionId, id, { visibility })).toThrow()
      const list = messages.listSessionMessages(sessionId, { visibility })
      expect(list.items.map((row) => row.id)).toEqual([first.id])
      expect(JSON.stringify(list)).not.toContain(run.inputId)
    }
    expect(messages.searchRanked({ q: 'publicquestion' })).toHaveLength(1)
    expect(messages.searchRanked({ q: 'secretsummary' })).toEqual([])
    expect(messages.searchRanked({ q: 'secretmonitor' })).toEqual([])
    expect(() =>
      messages.saveMessage({
        sessionId,
        parentId: run.replyId,
        message: { role: 'user', status: 'success', data: { parts: [] } }
      })
    ).toThrow()
    expect(await readSessionHistory(sessionId, run.replyId, undefined, true)).toBeUndefined()
    expect(JSON.stringify(await readSessionHistory(sessionId, first.id, undefined, true))).toContain('publicquestion')
    expect(messages.getSessionMessage(sessionId, run.replyId).data.parts).toEqual([
      { type: 'text', text: 'secretsummary' }
    ])
    const next = messages.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'ordinary' }] } }
    })
    expect(messages.branchTip(sessionId, root)).toBe(next.id)
  })
  it('keeps an empty public root independent of native submission and scoped recovery', () => {
    const root = getAgentSessionHead(dbh.db, sessionId)!
    const run = reserve()
    const recover = () => requireManagedScheduleContextTx(dbh.db, sessionId, scope, run.inputId, run.replyId)
    expect(recover().id).toBe(run.contextId)
    expect(messages.inputBinding(sessionId, run.inputId)).toBeUndefined()
    expect(messages.replyTo(sessionId, run.inputId)?.id).toBe(run.replyId)
    contexts.bindContext(run.contextId, '1')
    expect(messages.hasRuntimeResumeToken(sessionId, '1')).toBe(false)
    expect(contexts.resolveBranchContextTx(dbh.db, sessionId, root).branchContext).toBeUndefined()
    const ordinary = contexts.reserveBranchTx(dbh.db, {
      sessionId,
      runtimeKind: 'pi-durable',
      durableStoreId: contexts.createDurableStoreTx(dbh.db, 'other.sqlite', 'creating').id
    })
    expect(contexts.resolveBranchContextTx(dbh.db, sessionId, run.replyId).branchContext).toBeUndefined()
    expect(contexts.resolveBranchContextTx(dbh.db, sessionId, root).branchContext?.row.id).toBe(ordinary.id)
    expect(() => messages.bindInputContextTx(dbh.db, sessionId, run.inputId, ordinary.id)).toThrow()
    messages.bindInputContextTx(dbh.db, sessionId, run.inputId, run.contextId)
    expect(messages.inputBinding(sessionId, run.inputId)?.contextId).toBe(run.contextId)
    expect(recover().id).toBe(run.contextId)
    expect(() => reserve()).toThrow()
    settle(run)
    expect(reserve()).toMatchObject({ contextId: run.contextId, parentId: run.replyId })
    expect(recover).toThrow()
    expect(getAgentSessionHead(dbh.db, sessionId)).toBe(root)
  })
  it('does not reclaim a reserved private root when repairing an unrelated public reply', () => {
    const ordinary = messages.saveMessage({
      sessionId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const run = reserve()
    messages.resolveCrashOrphanedMessages([{ id: ordinary.id, data: ordinary.data }], [sessionId])
    expect(requireManagedScheduleContextTx(dbh.db, sessionId, scope, run.inputId, run.replyId).id).toBe(run.contextId)
    expect(messages.getSessionMessage(sessionId, ordinary.id).status).toBe('error')
  })

  it('rejects changed grants and retired roots without poisoning future revisions', () => {
    const run = reserve()
    settle(run)
    const changed = { ...scope, scopeKey: 'grant-two' }
    expect(() => reserve(changed)).toThrow()
    expect(() => requireManagedScheduleContextTx(dbh.db, sessionId, changed, run.inputId, run.replyId)).toThrow()
    retireManagedScheduleContextsTx(dbh.db, sessionId, scope.taskId)
    expect(() => reserve()).toThrow()
    expect(() => requireManagedScheduleContextTx(dbh.db, sessionId, scope, run.inputId, run.replyId)).toThrow()
    expect(() => messages.bindInputContextTx(dbh.db, sessionId, run.inputId, run.contextId)).toThrow()
    const next = reserve({ ...changed, planRevision: 2 })
    expect(next.contextId).not.toBe(run.contextId)
    expect(next.parentId).toBe(getAgentSessionHead(dbh.db, sessionId))
  })
})
