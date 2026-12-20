import { insertAgentSessionMessages, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable } from '@data/db/schemas/job'
import { assistantPublicationTable } from '@data/db/schemas/personalAssistant'
import { type AgentTaskRunOutcome, agentTaskRunService as runs } from '@data/services/AgentTaskRunService'
import { isCircuitBreakerPaused } from '@data/services/AgentTaskService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { jobScheduleService as schedules } from '@data/services/JobScheduleService'
import { onCoordinatorEvent } from '@main/ai/agentSession/coordinatorEvents'
import { claimMissingResponses, publishToUser } from '@main/ai/agentSession/coordinatorPublication'
import { coordinatorInputRef, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'
import type { CherryMessagePart } from '@shared/data/types/message'

import { completePaObservationTx, priorPaObservationTx } from '../paScheduleObservation'
import { verifyPaPlanTx } from '../paSchedulePolicy'
import { flushScheduledPublications, settleReadyPaReminder, settleRunTx } from '../paScheduleSettlement'

vi.mock('../paSchedulePolicy', () => ({ verifyPaPlanTx: vi.fn() }))
vi.mock('../paScheduleObservation', () => ({
  completePaObservationTx: vi.fn(),
  priorPaObservationTx: vi.fn(() => null)
}))

const NOW = Date.parse('2026-12-18T01:00:00Z')
type Result = 'completed' | 'failed' | 'cancelled'

describe('managed schedule settlement', () => {
  const dbh = setupTestDatabase()
  let origin: TrustedTurn
  let plan: PaPlan
  let taskId: string
  let sequence = 0

  beforeEach(() => {
    sequence = 0
    vi.mocked(verifyPaPlanTx).mockReturnValue(true)
    vi.mocked(completePaObservationTx).mockReturnValue(null)
    const owner = seedCoordinatorTurn(dbh.db)
    origin = owner.next('origin', 'Tell me when the report changes')
    plan = {
      revision: 1,
      operationKey: 'save',
      intentDigest: 'digest',
      originSessionId: owner.sessionId,
      originSourceRef: 'origin',
      targetAuthoritySessionId: owner.sessionId,
      owner: 'global',
      ownerSessionId: owner.sessionId,
      reportSessionId: owner.sessionId,
      execution: 'coordinate',
      targetSessionId: owner.sessionId,
      targetAgentId: owner.agentId,
      awareness: 'lookup',
      delivery: 'conditional',
      condition: 'Only when there is a new issue',
      instruction: 'Read the latest source',
      sources: [],
      timezone: 'Asia/Shanghai',
      observeOnCreate: false
    }
    const task = schedules.create({
      type: 'agent.task',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      metadata: { paPlan: plan },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    taskId = task.id
    schedules.setNextRun(taskId, NOW + 60_000)
    vi.spyOn(publications, 'notify').mockImplementation(() => {})
  })

  afterEach(() => {
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
  })

  function updatePlan(patch: Partial<PaPlan>) {
    plan = { ...plan, ...patch }
    schedules.update(taskId, { metadata: { paPlan: plan } })
  }

  function seedRun(
    status: Result,
    options: {
      parts?: CherryMessagePart[]
      actual?: boolean
      initialization?: boolean
    } = {}
  ) {
    const id = 'run-' + ++sequence
    const assistantMessageId = id + '-reply'
    const userMessageId = id + '-input'
    const sessionId = plan.reportSessionId
    insertAgentSessionMessages(dbh.db, [
      { id: userMessageId, sessionId, parentId: 'origin-reply', role: 'user', status: 'success', data: { parts: [] } },
      {
        id: assistantMessageId,
        sessionId,
        parentId: userMessageId,
        role: 'assistant',
        status: status === 'completed' ? 'success' : status === 'failed' ? 'error' : 'paused',
        data: { parts: options.parts ?? [] }
      }
    ])
    application.get('DbService').withWriteTx((tx) => {
      runs.recordManagedQueuedTx(
        tx,
        {
          jobId: id,
          taskId,
          agentId: plan.targetAgentId!,
          trigger: 'schedule',
          scheduledAt: NOW + sequence,
          createdAt: NOW + sequence
        },
        {
          revision: plan.revision,
          targetSessionId: sessionId,
          ...(options.initialization && { operation: { kind: 'initialize' as const, id } })
        }
      )
      runs.acceptManagedHandoffTx(tx, id, NOW + sequence)
      const queued = runs.getManagedRunTx(tx, id)!
      expect(runs.claimManagedRunTx(tx, queued, { userMessageId, assistantMessageId }, NOW + sequence)).toBe(true)
      if (options.actual !== false) runs.markManagedExecutionStartedTx(tx, id, NOW + sequence)
    })
    return { id, assistantMessageId }
  }

  function settle(id: string, status: Result, ref?: string): boolean {
    const outcome: AgentTaskRunOutcome = {
      status,
      reason: null,
      reasonCode: null,
      summary: null,
      startedAt: null,
      finishedAt: NOW + sequence,
      runSessionId: null,
      contextSource: null,
      contextReason: null
    }
    return application.get('DbService').withWriteTx((tx) => settleRunTx(tx, id, outcome, ref))
  }

  function record(id: string) {
    return runs.getManagedRunTx(dbh.db, id)
  }

  function notices() {
    return dbh.db
      .select()
      .from(assistantPublicationTable)
      .all()
      .filter(({ intent }) => intent.startsWith('schedule:'))
  }

  it('preserves one verified conditional notice through pause, SQLite rollback and an unknown UI acknowledgement', () => {
    const callId = 'delivery-call'
    const text = 'One new high-risk issue.'
    const run = seedRun('completed', {
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'schedule_request_delivery',
          toolCallId: callId,
          state: 'output-available',
          input: { message: text },
          output: { queued: true }
        }
      ]
    })
    application.get('DbService').withWriteTx((tx) =>
      runs.requestManagedDeliveryTx(tx, record(run.id)!, {
        kind: 'requested',
        text,
        attachments: [],
        callId
      })
    )
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    schedules.setEnabled(taskId, false)
    expect(settle(run.id, 'completed', run.assistantMessageId)).toBe(true)
    expect(settle(run.id, 'completed', run.assistantMessageId)).toBe(false)
    expect(record(run.id)?.report).toBe('pending')
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    expect(notices()).toEqual([])
    schedules.setEnabled(taskId, true)

    dbh.sqlite.exec(`CREATE TEMP TRIGGER fail_notice BEFORE INSERT ON assistant_publication
      WHEN NEW.intent LIKE 'schedule:%' BEGIN SELECT RAISE(ABORT,'publication fixture fault'); END;`)
    try {
      expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
      expect(record(run.id)).toMatchObject({ report: 'pending', requestedDelivery: { text } })
      expect(notices()).toEqual([])
    } finally {
      dbh.sqlite.exec('DROP TRIGGER fail_notice')
    }

    vi.mocked(publications.notify).mockImplementationOnce(() => {
      throw new Error('UI acknowledgement lost')
    })
    expect(() => flushScheduledPublications(plan.reportSessionId)).toThrow('UI acknowledgement lost')
    expect(record(run.id)).toMatchObject({ report: 'relayed', localPublicationId: notices()[0].id })
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    expect(notices()).toMatchObject([{ text }])
  })

  it.each(['no-change', 'unable'] as const)('respects report-after-each-run despite a saved %s decision', (kind) => {
    updatePlan({ delivery: 'always', condition: undefined })
    const text = kind === 'no-change' ? 'No new issues.' : 'The report source was unavailable.'
    const run = seedRun('completed', {
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'schedule_request_delivery',
          toolCallId: 'decision',
          state: 'output-available',
          input: { outcome: kind },
          output: { queued: true }
        },
        { type: 'text', text }
      ]
    })
    expect(runs.requestManagedDeliveryTx(dbh.db, record(run.id)!, { kind, callId: 'decision' })).toBe(true)
    expect(settle(run.id, 'completed')).toBe(true)
    expect(record(run.id)).toMatchObject({ report: 'pending', requestedDelivery: { kind: 'automatic', text } })
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(true)
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    expect(notices()).toMatchObject([{ text }])
  })

  it('does not publish a pre-tool draft as the final text of an always plan', () => {
    updatePlan({ delivery: 'always', condition: undefined })
    const run = seedRun('completed', {
      parts: [
        { type: 'text', text: 'Private notes before the check' },
        {
          type: 'dynamic-tool',
          toolName: 'schedule_request_delivery',
          toolCallId: 'check',
          state: 'output-error',
          input: { outcome: 'unable' },
          errorText: 'Rejected'
        }
      ]
    })
    expect(settle(run.id, 'completed')).toBe(true)
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    expect(notices()).toEqual([])
  })

  it('does not publish silent output or a conditional request without the matching approved tool result', () => {
    const conditional = seedRun('completed', { parts: [{ type: 'text', text: 'Internal result' }] })
    application.get('DbService').withWriteTx((tx) =>
      runs.requestManagedDeliveryTx(tx, record(conditional.id)!, {
        kind: 'requested',
        text: 'Unknown tool call',
        attachments: [],
        callId: 'missing'
      })
    )
    expect(settle(conditional.id, 'completed', 'different-reply')).toBe(false)
    expect(settle(conditional.id, 'completed', conditional.assistantMessageId)).toBe(true)
    expect(record(conditional.id)).toMatchObject({ report: 'none', reasonCode: 'delivery-unconfirmed' })
    updatePlan({ delivery: 'silent' })
    const silent = seedRun('completed', { parts: [{ type: 'text', text: 'Private final text' }] })
    expect(settle(silent.id, 'completed')).toBe(true)
    expect(record(silent.id)?.report).toBe('none')
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    expect(notices()).toEqual([])
  })

  it('counts only actual failures, resets on successful empty work, and preserves the cursor on the third failure', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW)
    const first = seedRun('failed')
    expect(settle(first.id, 'failed')).toBe(true)
    expect(settle(first.id, 'failed')).toBe(false)
    const unstarted = seedRun('failed', { actual: false })
    settle(unstarted.id, 'failed')
    expect(record(unstarted.id)?.status).toBe('skipped')
    const cancelled = seedRun('cancelled')
    settle(cancelled.id, 'cancelled')
    expect(schedules.getById(taskId)?.metadata.paExecutionFailures).toEqual({ revision: 1, count: 1 })
    const empty = seedRun('completed')
    settle(empty.id, 'completed')
    expect(schedules.getById(taskId)?.metadata.paExecutionFailures).toEqual({ revision: 1, count: 0 })
    for (let attempt = 1; attempt <= 3; attempt++) {
      settle(seedRun('failed').id, 'failed')
      expect(schedules.getById(taskId)?.enabled).toBe(attempt < 3)
    }
    expect(isCircuitBreakerPaused(schedules.getById(taskId)?.metadata)).toBe(true)
    expect(dbh.db.select().from(jobScheduleTable).where(eq(jobScheduleTable.id, taskId)).get()?.nextRun).toBe(
      NOW + 60_000
    )
  })

  it('closes earlier overdue occurrences before the circuit breaker pauses the plan', () => {
    vi.spyOn(Date, 'now').mockReturnValue(NOW + 60_001)
    for (let attempt = 1; attempt <= 3; attempt++) settle(seedRun('failed').id, 'failed')
    expect(schedules.getById(taskId)).toMatchObject({ enabled: false, nextRun: new Date(NOW + 120_000).toISOString() })
    expect(dbh.db.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.status, 'missed')).all()).toMatchObject([
      { scheduledAt: NOW + 60_000, reasonCode: null, missedCount: 1 }
    ])
  })

  it.each(['missing current read', 'missing baseline', 'complete evidence'] as const)(
    'settles a no-change assertion with %s',
    (evidence) => {
      updatePlan({ observeOnCreate: true })
      const run = seedRun('completed', {
        parts: [
          {
            type: 'dynamic-tool',
            toolName: 'schedule_request_delivery',
            toolCallId: 'decision',
            state: 'output-available',
            input: { outcome: 'no-change' },
            output: { queued: true }
          }
        ]
      })
      if (evidence !== 'missing current read')
        vi.mocked(completePaObservationTx).mockReturnValueOnce({ observedAt: NOW, resultRef: run.assistantMessageId })
      vi.mocked(priorPaObservationTx).mockReturnValue(
        evidence === 'missing baseline' ? null : { runId: 'baseline', observedAt: NOW - 1000, resultRef: 'original' }
      )
      expect(runs.requestManagedDeliveryTx(dbh.db, record(run.id)!, { kind: 'no-change', callId: 'decision' })).toBe(
        true
      )
      expect(settle(run.id, 'completed')).toBe(true)
      expect(record(run.id)).toMatchObject({
        report: 'none',
        reasonCode: evidence === 'complete evidence' ? 'condition-no-change' : 'condition-unavailable'
      })
      expect(notices()).toEqual([])
    }
  )

  it('never treats a requested change alert without a baseline as a confirmed finding', () => {
    updatePlan({ observeOnCreate: true })
    const run = seedRun('completed', {
      parts: [
        {
          type: 'dynamic-tool',
          toolName: 'schedule_request_delivery',
          toolCallId: 'changed',
          state: 'output-available',
          input: { message: 'New risk', outcome: 'notify' },
          output: { queued: true }
        }
      ]
    })
    vi.mocked(completePaObservationTx).mockReturnValueOnce({ observedAt: NOW, resultRef: run.assistantMessageId })
    vi.mocked(priorPaObservationTx).mockReturnValueOnce(null)
    expect(
      runs.requestManagedDeliveryTx(dbh.db, record(run.id)!, {
        kind: 'requested',
        text: 'New risk',
        attachments: [],
        callId: 'changed'
      })
    ).toBe(true)
    expect(settle(run.id, 'completed')).toBe(true)
    expect(record(run.id)).toMatchObject({ report: 'none', reasonCode: 'condition-unavailable' })
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    expect(notices()).toEqual([])
  })

  it('confirms observation evidence only with the exact successful native reply', () => {
    updatePlan({ observeOnCreate: true })
    const initial = seedRun('completed', { initialization: true })
    const provisional = { observedAt: NOW, observationRef: 'retained evidence' }
    dbh.db.update(agentTaskRunTable).set(provisional).where(eq(agentTaskRunTable.id, initial.id)).run()
    vi.mocked(completePaObservationTx).mockReturnValue({ observedAt: NOW, resultRef: initial.assistantMessageId })
    expect(settle(initial.id, 'completed')).toBe(true)
    expect(record(initial.id)).toMatchObject({ ...provisional, report: 'none', resultRef: initial.assistantMessageId })
    const failed = seedRun('failed')
    dbh.db.update(agentTaskRunTable).set(provisional).where(eq(agentTaskRunTable.id, failed.id)).run()
    expect(settle(failed.id, 'failed')).toBe(true)
    expect(record(failed.id)).toMatchObject({ observationRef: null, observedAt: null })
    expect(completePaObservationTx).toHaveBeenCalledTimes(1)
  })

  it('publishes a pure reminder once without answering its still active user request', async ({ onTestFinished }) => {
    const events = vi.fn()
    const observer = onCoordinatorEvent(events)
    onTestFinished(() => observer.dispose())
    publications.recordInputTx(dbh.db, origin.sessionId, origin.sourceRef)
    updatePlan({
      execution: 'remind',
      delivery: 'always',
      targetSessionId: undefined,
      targetAgentId: undefined,
      awareness: 'wake',
      instruction: 'Check the calendar.'
    })
    application.get('DbService').withWriteTx((tx) => {
      runs.recordManagedQueuedTx(
        tx,
        {
          jobId: 'reminder',
          taskId,
          agentId: 'coordinator',
          trigger: 'schedule',
          scheduledAt: NOW,
          createdAt: NOW
        },
        { revision: plan.revision, targetSessionId: plan.reportSessionId }
      )
      runs.acceptManagedHandoffTx(tx, 'reminder', NOW)
    })
    expect(settleReadyPaReminder(plan.reportSessionId)).toBe(true)
    expect(settleReadyPaReminder(plan.reportSessionId)).toBe(false)
    expect(events.mock.calls.flat()).toEqual([{ kind: 'schedule', sessionId: plan.reportSessionId, ref: 'reminder' }])
    expect(record('reminder')).toMatchObject({ assistantMessageId: null, executionStartedAt: null, report: 'pending' })
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(true)
    expect(flushScheduledPublications(plan.reportSessionId)).toBe(false)
    expect(notices()).toMatchObject([{ text: plan.instruction }])
    expect(publications.conversation().entries).toMatchObject([
      { kind: 'input', state: 'processing' },
      { kind: 'notice', text: plan.instruction }
    ])
    expect(claimMissingResponses([origin])).toEqual([coordinatorInputRef(origin.sessionId, origin.sourceRef)])
    expect(claimMissingResponses([origin])).toEqual([])
    await publishToUser(origin, { kind: 'notice', message: 'The reminder has been set.' })
    expect(publications.conversation().entries[0]).not.toHaveProperty('state')
  })
})
