// Registers the task read model that session deletion publishes to.
import '@data/services/AgentTaskService'
import { setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { notifyDataApiDataChange } from '@data/dataApiDataChange'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable } from '@data/db/schemas/job'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { createScheduledRunReportPart } from '@shared/data/types/uiParts'

vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

const scheduledRun = { taskId: 'task-1', runId: 'run-1', firedAt: '2026-12-14T08:00:00.000Z' }
const assistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d090'

describe('AgentSessionMessageService scheduled run reports', () => {
  const dbh = setupTestDatabase()

  beforeEach(async () => {
    await dbh.db.insert(agentTable).values({
      id: 'agent-a',
      type: 'claude-code',
      name: 'Agent A',
      instructions: 'test',
      orderKey: 'a'
    })
    await dbh.db.insert(agentWorkspaceTable).values([
      { id: 'ws-run', name: 'Run', path: '/tmp/ws-run', type: 'user', orderKey: 'w0' },
      { id: 'ws-bound', name: 'Bound', path: '/tmp/ws-bound', type: 'user', orderKey: 'w1' }
    ])
    await dbh.db.insert(jobScheduleTable).values({
      id: 'task-1',
      type: 'agent.task',
      name: 'Digest',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    })
    await dbh.db.insert(agentSessionTable).values([
      {
        id: 'run-session',
        agentId: 'agent-a',
        name: 'Digest',
        type: 'background',
        taskId: 'task-1',
        workspaceId: 'ws-run',
        orderKey: 's0'
      },
      {
        id: 'bound',
        agentId: 'agent-a',
        name: 'Bound',
        workspaceId: 'ws-bound',
        orderKey: 's1'
      }
    ])
    await dbh.db
      .insert(agentTaskConversationTable)
      .values({ taskId: 'task-1', sessionId: 'bound', isBound: true, createdAt: 1, updatedAt: 1 })
    await dbh.db.insert(agentTaskRunTable).values({
      id: 'run-1',
      taskId: 'task-1',
      agentId: 'agent-a',
      jobId: 'run-1',
      trigger: 'schedule',
      status: 'running',
      scheduledAt: Date.parse(scheduledRun.firedAt)
    })
  })

  const auditRow = () => dbh.db.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.id, 'run-1')).get()
  const links = () =>
    dbh.db
      .select({
        taskId: agentTaskConversationTable.taskId,
        sessionId: agentTaskConversationTable.sessionId,
        isBound: agentTaskConversationTable.isBound,
        hasDelivered: agentTaskConversationTable.hasDelivered
      })
      .from(agentTaskConversationTable)
      .all()

  function acceptReport() {
    return agentSessionMessageService.acceptSessionDelivery({
      senderAgentId: 'agent-a',
      senderSessionId: 'run-session',
      receiverSessionId: 'bound',
      parts: [createScheduledRunReportPart({ ...scheduledRun, report: 'PR #12 needs your review.' })],
      replyPolicy: 'none',
      scheduledRun
    })
  }

  // AC4: the report is a durable delivery stored as a typed part and linked to the run audit atomically.
  it('marks a report delivery with its run, persists data-scheduled-run-report, and links the audit in one write', () => {
    vi.mocked(notifyDataApiDataChange).mockClear()
    const report = acceptReport()

    expect(report.delivery).toMatchObject({ scheduledRun, replyPolicy: 'none', status: 'accepted' })
    expect(report.data.parts).toEqual([
      {
        type: 'data-scheduled-run-report',
        data: { ...scheduledRun, report: 'PR #12 needs your review.' }
      }
    ])
    expect(auditRow()).toMatchObject({ report: 'pending', reportSessionId: 'bound', reportMessageId: report.id })
    expect(links()).toContainEqual({ taskId: 'task-1', sessionId: 'bound', isBound: true, hasDelivered: true })
    expect(notifyDataApiDataChange).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          endpoint: '/agents/:agentId/tasks/:taskId/logs',
          kind: 'projection',
          routeParams: { taskId: 'task-1' },
          entityIds: ['run-1']
        })
      ])
    )
  })

  it('rejects unsupported part types on delivery acceptance', () => {
    expect(() =>
      agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'run-session',
        receiverSessionId: 'bound',
        parts: [{ type: 'data-clear', data: {} }] as never
      })
    ).toThrow(
      expect.objectContaining({
        message: 'Request validation failed',
        details: { fieldErrors: { parts: ['unsupported delivery part type: data-clear'] } }
      })
    )
  })

  it('is idempotent when replaying acceptSessionDelivery for the same runId', () => {
    const first = acceptReport()
    vi.mocked(notifyDataApiDataChange).mockClear()

    const replay = acceptReport()

    expect(replay.id).toBe(first.id)
    expect(agentSessionMessageService.listSessionMessages('bound').items.map((m) => m.id)).toEqual([first.id])
    expect(notifyDataApiDataChange).not.toHaveBeenCalled()
  })

  // Catches a report reaching a conversation that moved to another Agent or was unbound while the run was running.
  it.each([
    [
      'moved to another Agent',
      async () => {
        await dbh.db
          .insert(agentTable)
          .values({ id: 'agent-b', type: 'claude-code', name: 'B', instructions: 't', orderKey: 'b' })
        await dbh.db.update(agentSessionTable).set({ agentId: 'agent-b' }).where(eq(agentSessionTable.id, 'bound'))
      }
    ],
    [
      'no longer bound',
      async () => {
        dbh.db.transaction((tx) => agentTaskConversationService.unbindTaskTx(tx, 'task-1'))
      }
    ]
  ] as const)('rejects a report for a conversation %s', async (_case, change) => {
    await change()

    expect(acceptReport).toThrow('no longer bound')
    expect(agentSessionMessageService.listSessionMessages('bound').items).toEqual([])
    expect(auditRow()).toMatchObject({ report: 'none', reportSessionId: null })
  })

  // Catches a second task's binding taking the conversation away from the first.
  it('accepts a report for a conversation another task also binds', async () => {
    await dbh.db.insert(jobScheduleTable).values({
      id: 'task-2',
      type: 'agent.task',
      name: 'Other',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    })
    await dbh.db
      .insert(agentTaskConversationTable)
      .values({ taskId: 'task-2', sessionId: 'bound', isBound: true, createdAt: 1, updatedAt: 1 })

    const report = acceptReport()

    expect(auditRow()).toMatchObject({ report: 'pending', reportSessionId: 'bound', reportMessageId: report.id })
    expect(links()).toContainEqual({ taskId: 'task-1', sessionId: 'bound', isBound: true, hasDelivered: true })
  })

  // AC7: one ordinary conversation of the Agent, in the run's workspace, whose first message is the report.
  it('creates one ordinary conversation in the run workspace for a new-session report and replays idempotently', () => {
    const input = {
      senderAgentId: 'agent-a',
      senderSessionId: 'run-session',
      sessionName: 'Digest · 2026-12-14 16:00',
      workspace: { type: 'shared' as const, workspaceId: 'ws-run' },
      parts: [createScheduledRunReportPart({ ...scheduledRun, report: 'PR #12 needs your review.' })],
      replyPolicy: 'none' as const,
      scheduledRun
    }
    const created = agentSessionMessageService.createSessionWithDelivery(input)

    const session = dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, created.session.id)).get()
    expect(session).toMatchObject({ type: 'conversation', taskId: null, agentId: 'agent-a', workspaceId: 'ws-run' })
    expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(2)
    expect(agentSessionMessageService.listSessionMessages(created.session.id).items.map((m) => m.id)).toEqual([
      created.message.id
    ])
    expect(created.message.delivery).toMatchObject({ scheduledRun, replyPolicy: 'none' })
    expect(created.message.data.parts).toEqual([
      {
        type: 'data-scheduled-run-report',
        data: { ...scheduledRun, report: 'PR #12 needs your review.' }
      }
    ])
    expect(auditRow()).toMatchObject({
      report: 'pending',
      reportSessionId: created.session.id,
      reportMessageId: created.message.id
    })
    expect(links()).toContainEqual({
      taskId: 'task-1',
      sessionId: created.session.id,
      isBound: false,
      hasDelivered: true
    })

    vi.mocked(notifyDataApiDataChange).mockClear()
    const replayed = agentSessionMessageService.createSessionWithDelivery(input)
    expect(replayed.session.id).toBe(created.session.id)
    expect(replayed.message.id).toBe(created.message.id)
    expect(dbh.db.select().from(agentSessionTable).all()).toHaveLength(3)
    expect(notifyDataApiDataChange).not.toHaveBeenCalled()
  })

  // Catches the conversation link's foreign key failing a report whose task was deleted while it ran.
  it('delivers a new-session report whose task was deleted without linking it', () => {
    dbh.db.delete(jobScheduleTable).where(eq(jobScheduleTable.id, 'task-1')).run()

    const created = agentSessionMessageService.createSessionWithDelivery({
      senderAgentId: 'agent-a',
      senderSessionId: 'run-session',
      sessionName: 'Digest',
      workspace: { type: 'shared', workspaceId: 'ws-run' },
      parts: [createScheduledRunReportPart({ ...scheduledRun, report: 'PR #12 needs your review.' })],
      replyPolicy: 'none',
      scheduledRun
    })

    expect(created.message.delivery).toMatchObject({ scheduledRun })
    expect(links()).toEqual([])
  })

  function relay(status: 'success' | 'error') {
    const report = acceptReport()
    agentSessionMessageService.saveMessage({
      sessionId: 'bound',
      message: { id: assistantId, role: 'assistant', status, data: { parts: [{ type: 'text', text: 'Relayed' }] } }
    })
    agentSessionMessageService.transitionSessionDelivery('bound', report.id, 'delivering', {
      expected: ['accepted'],
      turnRef: assistantId
    })
    return report
  }

  // A stopped relay leaves the report in the conversation, so only a failed turn records a failure.
  it.each([
    ['a relay turn that succeeds', 'success', 'relayed'],
    ['a relay turn that fails', 'failed', 'relay-failed'],
    ['a stopped relay turn', 'interrupted', 'relayed']
  ] as const)('settles the report state with %s and publishes run invalidation', (_case, outcome, expected) => {
    const report = relay(outcome === 'success' ? 'success' : 'error')
    vi.mocked(notifyDataApiDataChange).mockClear()

    agentSessionMessageService.finalizeSessionDelivery({
      requestSessionId: 'bound',
      requestMessageId: report.id,
      assistantMessageId: assistantId,
      outcome
    })

    expect(auditRow()?.report).toBe(expected)
    expect(notifyDataApiDataChange).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          endpoint: '/agents/:agentId/tasks/:taskId/logs',
          kind: 'projection',
          routeParams: { taskId: 'task-1' },
          entityIds: ['run-1']
        })
      ])
    )
  })

  // AC13: deleting the run session right after acceptance must not take the report or its relay with it.
  it('relays an accepted report after its run session is deleted', () => {
    dbh.db.update(agentTaskRunTable).set({ runSessionId: 'run-session' }).where(eq(agentTaskRunTable.id, 'run-1')).run()
    const report = acceptReport()

    agentSessionService.deleteByIdsWithImpact(['run-session'], { permanent: true, targetState: 'active' })

    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'run-session')).get()).toBeUndefined()
    expect(agentSessionMessageService.getSessionMessage('bound', report.id).delivery).toMatchObject({
      scheduledRun,
      status: 'accepted'
    })
    expect(auditRow()).toMatchObject({ runSessionId: null, reportSessionId: 'bound', reportMessageId: report.id })
    agentSessionMessageService.saveMessage({
      sessionId: 'bound',
      message: {
        id: assistantId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Relayed' }] }
      }
    })
    agentSessionMessageService.transitionSessionDelivery('bound', report.id, 'delivering', {
      expected: ['accepted'],
      turnRef: assistantId
    })
    agentSessionMessageService.finalizeSessionDelivery({
      requestSessionId: 'bound',
      requestMessageId: report.id,
      assistantMessageId: assistantId,
      outcome: 'success'
    })
    expect(auditRow()?.report).toBe('relayed')
  })

  it('records a report whose relay could not start as failed and publishes run invalidation', () => {
    const report = acceptReport()
    vi.mocked(notifyDataApiDataChange).mockClear()

    agentSessionMessageService.failSessionDelivery(report, { code: 'TARGET_UNAVAILABLE', message: 'No model' })

    expect(auditRow()?.report).toBe('relay-failed')
    expect(notifyDataApiDataChange).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          endpoint: '/agents/:agentId/tasks/:taskId/logs',
          kind: 'projection',
          routeParams: { taskId: 'task-1' },
          entityIds: ['run-1']
        })
      ])
    )
  })

  it.each([
    ['conversation', 'prepareSessionDeletionTx'],
    ['Agent', 'prepareRetainedSessionAgentDeletionTx']
  ] as const)('records a report whose %s is deleted before its relay as failed', (_case, prepare) => {
    acceptReport()

    application.get('DbService').withWriteTx((tx) => agentSessionMessageService[prepare](tx, ['bound']))

    expect(auditRow()?.report).toBe('relay-failed')
  })

  // Reports show only as markers by default, so search must not surface their text, forked copies included.
  it('keeps reports and their forked copies out of message search', () => {
    acceptReport()
    agentSessionMessageService.saveMessage({
      sessionId: 'bound',
      message: {
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d091',
        role: 'user',
        status: 'success',
        data: { parts: [createScheduledRunReportPart({ ...scheduledRun, report: 'PR #12 needs your review.' })] }
      }
    })
    agentSessionMessageService.saveMessage({
      sessionId: 'bound',
      message: {
        id: assistantId,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Your review is due on PR #12.' }] }
      }
    })

    expect(agentSessionMessageService.search({ q: 'review' }).items.map((item) => item.messageId)).toEqual([
      assistantId
    ])
  })

  it('leaves the audit of an ordinary delivery alone', () => {
    agentSessionMessageService.acceptSessionDelivery({
      senderAgentId: 'agent-a',
      senderSessionId: 'run-session',
      receiverSessionId: 'bound',
      content: 'Not a report'
    })

    expect(auditRow()).toMatchObject({ report: 'none', reportSessionId: null, reportMessageId: null })
  })
})
