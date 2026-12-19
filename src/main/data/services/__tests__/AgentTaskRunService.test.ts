import { resolve } from 'node:path'

import { seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { eq } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'

import { applyMigrations } from '@data/db/applyMigrations'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { notificationRecordTable } from '@data/db/schemas/notificationRecord'
import {
  RETAINED_RUN_SESSION_MS,
  agentTaskRunFactsFromJob,
  agentTaskRunOutcomeFromJob,
  agentTaskRunService,
  runSessionClearsAt
} from '@data/services/AgentTaskRunService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { NOTIFICATION_RETENTION_MS, notificationRecordService } from '@data/services/NotificationRecordService'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'

describe('AgentTaskRunService', () => {
  const dbh = setupTestDatabase()

  function seedTask(name = 'task'): string {
    return jobScheduleService.create({
      type: 'agent.task',
      name,
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: { agentId: 'agent-1', prompt: 'Do it', timeoutMinutes: 2, workspace: { type: 'system' } },
      catchUpPolicy: { kind: 'skip-missed' }
    }).id
  }

  function seedJob(id: string, taskId: string, values: Partial<typeof jobTable.$inferInsert> = {}): JobSnapshot {
    dbh.db
      .insert(jobTable)
      .values({
        id,
        type: 'agent.task',
        scheduleId: taskId,
        queue: 'agent:agent-1',
        status: 'pending',
        scheduledAt: 1000,
        input: { agentId: 'agent-1', prompt: 'Do it', timeoutMinutes: 2, reuseRevision: 0 },
        createdAt: 1000,
        ...values
      })
      .run()
    return jobService.getById(id)!
  }

  function seedSession(id: string, type: 'conversation' | 'background' = 'conversation'): void {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: `ws-${id}`, name: 'ws', type: 'system', path: `/tmp/${id}`, orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id, type, workspaceId: `ws-${id}`, name: 'run', orderKey: 'a0' })
      .run()
  }

  function records(taskId: string) {
    return dbh.db.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.taskId, taskId)).all()
  }

  // Catches duplicate records per job and a late start write reopening a settled run.
  it('keeps one record per job through enqueue, start and settlement', () => {
    const taskId = seedTask()
    const queued = seedJob('job-1', taskId)
    const facts = agentTaskRunFactsFromJob(queued)!
    dbh.db.transaction((tx) => {
      agentTaskRunService.recordQueuedTx(tx, facts)
      agentTaskRunService.recordQueuedTx(tx, facts)
      agentTaskRunService.recordStartedTx(tx, facts, 2000)
    })
    expect(records(taskId)).toMatchObject([{ jobId: 'job-1', status: 'running', startedAt: 2000, trigger: 'schedule' }])

    dbh.db
      .update(jobTable)
      .set({
        status: 'completed',
        startedAt: 2000,
        finishedAt: 3000,
        output: { kind: 'executed', result: 'Checked 3 PRs.', summary: 'Checked 3 PRs.' }
      })
      .where(eq(jobTable.id, 'job-1'))
      .run()
    dbh.db.transaction((tx) => {
      agentTaskRunService.recordOutcomeTx(tx, facts, agentTaskRunOutcomeFromJob(jobService.getById('job-1')!))
      agentTaskRunService.recordStartedTx(tx, facts, 4000)
    })
    expect(records(taskId)).toMatchObject([
      { status: 'completed', startedAt: 2000, finishedAt: 3000, summary: 'Checked 3 PRs.' }
    ])
  })

  // AC6: only a completed run with a valid result has a summary; skipped output carries none, and
  // output from before result schemas keeps the reply excerpt it showed.
  it('stores a summary only for a completed run that returned one', () => {
    const taskId = seedTask()
    const outcome = (values: Partial<typeof jobTable.$inferInsert>) =>
      agentTaskRunOutcomeFromJob(seedJob(`job-${Math.random()}`, taskId, values))

    expect(outcome({ status: 'completed', output: { kind: 'executed', result: 'Hello', summary: null } }).summary).toBe(
      null
    )
    expect(outcome({ status: 'completed', output: { kind: 'executed', result: 'legacy reply' } }).summary).toBe(
      'legacy reply'
    )
    expect(
      outcome({ status: 'completed', output: { kind: 'skipped', result: 'Skipped', summary: 'x' } }).summary
    ).toBeNull()
    expect(outcome({ status: 'failed', output: { summary: 'x' } }).summary).toBeNull()
  })

  // Catches an outcome mapping that loses why a run did not complete.
  it('maps skipped, interrupted, timed-out and cancelled jobs to their audit status and reason', () => {
    const taskId = seedTask()
    const outcome = (values: Partial<typeof jobTable.$inferInsert>) =>
      agentTaskRunOutcomeFromJob(seedJob(`job-${Math.random()}`, taskId, values))

    expect(
      outcome({
        status: 'completed',
        output: { kind: 'skipped', result: 'Skipped (disabled)', reasonCode: 'owner-disabled' }
      })
    ).toMatchObject({ status: 'skipped', reasonCode: 'owner-disabled', reason: 'Skipped (disabled)' })
    // AC8: older readers see a coalesced run as skipped; the audit keeps it apart and never started.
    expect(
      outcome({
        status: 'completed',
        startedAt: 3000,
        output: { kind: 'skipped', result: 'Skipped (another run is running)', reasonCode: 'run-in-progress' }
      })
    ).toMatchObject({ status: 'coalesced', reasonCode: 'run-in-progress', startedAt: null })
    // AC3: the run's context survives a lost start write through job metadata.
    expect(
      outcome({
        status: 'completed',
        metadata: { sessionId: 'run', contextSource: 'fresh', contextReason: 'no-forkable-reply' },
        output: { kind: 'executed', result: 'Done', summary: null }
      })
    ).toMatchObject({ contextSource: 'fresh', contextReason: 'no-forkable-reply' })
    expect(outcome({ metadata: { contextSource: 'copied' } })).toMatchObject({ contextSource: null })
    expect(
      outcome({
        status: 'failed',
        metadata: { taskResultStatus: 'interrupted' },
        error: { code: 'HANDLER_THREW', message: 'Task interrupted', retryable: false }
      })
    ).toMatchObject({ status: 'interrupted', reason: 'Task interrupted' })
    expect(
      outcome({
        status: 'failed',
        metadata: { taskResultStatus: 'cancelled' },
        error: { code: 'HANDLER_THREW', message: 'Task interrupted', retryable: false }
      })
    ).toMatchObject({ status: 'cancelled' })
    expect(
      outcome({
        status: 'failed',
        metadata: { taskFailureReason: 'timeout' },
        error: { code: 'HANDLER_THREW', message: 'Task timed out after 2 minute(s)', retryable: false }
      })
    ).toMatchObject({ status: 'failed', reasonCode: 'timeout' })
    expect(
      outcome({ status: 'cancelled', cancelRequested: true, cancelRequestedAt: 5000, finishedAt: 9000 })
    ).toMatchObject({ status: 'cancelled', finishedAt: 5000 })
    expect(outcome({ status: 'cancelled', finishedAt: 9000 })).toMatchObject({ status: 'interrupted' })
    // Runs from before session metadata linked their session only from the output.
    expect(outcome({ output: { kind: 'executed', sessionId: 'old-session' } }).runSessionId).toBe('old-session')
    expect(
      outcome({ metadata: { sessionId: 'replacement' }, output: { kind: 'executed', sessionId: 'old-session' } })
        .runSessionId
    ).toBe('replacement')
  })

  // Catches a run session left unlinked until settlement, and a conversation a run used getting the result schema.
  it('links a running run to its session and recognizes only background run sessions', () => {
    const taskId = seedTask()
    seedSession('run-session', 'background')
    seedSession('conversation')
    seedSession('heartbeat-session', 'background')
    for (const id of ['job-1', 'job-2']) {
      const facts = agentTaskRunFactsFromJob(seedJob(id, taskId))!
      dbh.db.transaction((tx) => agentTaskRunService.recordStartedTx(tx, facts, 2000))
    }

    dbh.db.transaction((tx) => {
      agentTaskRunService.recordRunSessionTx(tx, 'job-1', 'run-session', { source: 'fresh', reason: 'fork-failed' })
      agentTaskRunService.recordRunSessionTx(tx, 'job-2', 'conversation', null)
    })

    expect(
      records(taskId).map(({ runSessionId, contextSource, contextReason }) => ({
        runSessionId,
        contextSource,
        contextReason
      }))
    ).toEqual([
      { runSessionId: 'run-session', contextSource: 'fresh', contextReason: 'fork-failed' },
      { runSessionId: 'conversation', contextSource: null, contextReason: null }
    ])
    expect(agentTaskRunService.isRunSession('run-session')).toBe(true)
    expect(agentTaskRunService.isRunSession('conversation')).toBe(false)
    expect(agentTaskRunService.isRunSession('heartbeat-session')).toBe(false)
  })

  // Catches a crash replay that relinks its run and loses the first attempt's session to every sweep.
  it('returns the run session a replayed run replaces', () => {
    const taskId = seedTask()
    seedSession('first-attempt', 'background')
    seedSession('second-attempt', 'background')
    const facts = agentTaskRunFactsFromJob(seedJob('job-1', taskId))!
    dbh.db.transaction((tx) => agentTaskRunService.recordStartedTx(tx, facts, 2000))
    const link = (sessionId: string) =>
      dbh.db.transaction((tx) => agentTaskRunService.recordRunSessionTx(tx, 'job-1', sessionId, null))

    expect(link('first-attempt')).toBeNull()
    expect(link('first-attempt')).toBeNull()
    expect(link('second-attempt')).toBe('first-attempt')
    expect(records(taskId)[0].runSessionId).toBe('second-attempt')
  })

  // AC8: catches overlapping runs of one task both starting, and a stale record blocking every later run.
  it('coalesces a start while another run of the task is running', () => {
    const taskId = seedTask()
    const otherTask = seedTask('other')
    const start = (jobId: string, task: string, status: 'running' | 'completed' = 'running') =>
      dbh.db.transaction((tx) =>
        agentTaskRunService.recordStartedTx(tx, agentTaskRunFactsFromJob(seedJob(jobId, task, { status }))!, 2000)
      )

    expect(start('job-1', taskId)).toBe('started')
    expect(start('job-other', otherTask)).toBe('started')
    expect(start('job-2', taskId)).toBe('coalesced')
    // A restarted job finds its own record running and still starts.
    expect(
      dbh.db.transaction((tx) =>
        agentTaskRunService.recordStartedTx(tx, agentTaskRunFactsFromJob(jobService.getById('job-1')!)!, 3000)
      )
    ).toBe('started')
    expect(records(taskId).map(({ id, status, reasonCode }) => ({ id, status, reasonCode }))).toEqual([
      { id: 'job-1', status: 'running', reasonCode: null },
      { id: 'job-2', status: 'coalesced', reasonCode: 'run-in-progress' }
    ])

    // A record whose settle write was lost stays running, but its job has ended.
    dbh.db.update(jobTable).set({ status: 'completed' }).where(eq(jobTable.id, 'job-1')).run()
    expect(start('job-3', taskId)).toBe('started')
  })

  // Catches a dangling session id failing the write through the run session FK.
  it('keeps the run session only while the session exists', () => {
    const taskId = seedTask()
    seedSession('live-session')
    for (const [jobId, sessionId] of [
      ['job-live', 'live-session'],
      ['job-gone', 'deleted-session']
    ]) {
      const job = seedJob(jobId, taskId, { status: 'failed', metadata: { sessionId }, finishedAt: 2000 })
      dbh.db.transaction((tx) =>
        agentTaskRunService.recordOutcomeTx(tx, agentTaskRunFactsFromJob(job)!, agentTaskRunOutcomeFromJob(job))
      )
    }
    const byJob = new Map(records(taskId).map((record) => [record.jobId, record.runSessionId]))
    expect(byJob).toEqual(
      new Map([
        ['job-live', 'live-session'],
        ['job-gone', null]
      ])
    )
  })

  // Catches lost terminal writes that would leave a run shown as running forever.
  it('reconciles records with surviving job rows at startup', () => {
    const taskId = seedTask()
    seedJob('job-untracked', taskId, {
      status: 'completed',
      startedAt: 1500,
      finishedAt: 2000,
      output: null,
      createdAt: 900
    })
    // One running run per task: a second running run of a task would be coalesced.
    const settled = seedJob('job-settled-late', taskId, { status: 'running', startedAt: 1500 })
    const gone = seedJob('job-gone', seedTask('gone'), { status: 'running', startedAt: 1500 })
    seedJob('job-still-running', seedTask('running'), { status: 'running', startedAt: 1500 })
    // Stopped just before quitting: job recovery cancels it later without settling the run.
    const stopped = seedJob('job-stop-requested', seedTask('stopped'), {
      status: 'running',
      startedAt: 1500,
      cancelRequested: true,
      cancelRequestedAt: 1800
    })
    dbh.db.transaction((tx) => {
      agentTaskRunService.recordStartedTx(tx, agentTaskRunFactsFromJob(settled)!, 1500)
      agentTaskRunService.recordStartedTx(tx, agentTaskRunFactsFromJob(gone)!, 1500)
      agentTaskRunService.recordStartedTx(tx, agentTaskRunFactsFromJob(jobService.getById('job-still-running')!)!, 1500)
      agentTaskRunService.recordStartedTx(tx, agentTaskRunFactsFromJob(stopped)!, 1500)
    })
    dbh.db
      .update(jobTable)
      .set({ status: 'failed', finishedAt: 2500, error: { code: 'X', message: 'boom', retryable: false } })
      .where(eq(jobTable.id, 'job-settled-late'))
      .run()
    dbh.db.delete(jobTable).where(eq(jobTable.id, 'job-gone')).run()

    const changed = dbh.db.transaction((tx) => agentTaskRunService.reconcileWithJobsTx(tx))

    expect(changed).toBe(4)
    const byJob = new Map(
      dbh.db
        .select()
        .from(agentTaskRunTable)
        .all()
        .map((record) => [record.jobId, record])
    )
    expect(byJob.get('job-stop-requested')).toMatchObject({ status: 'cancelled', finishedAt: 1800 })
    expect(byJob.get('job-untracked')).toMatchObject({ status: 'completed', finishedAt: 2000, createdAt: 900 })
    expect(byJob.get('job-settled-late')).toMatchObject({ status: 'failed', reason: 'boom' })
    expect(byJob.get('job-gone')).toMatchObject({ status: 'interrupted', reasonCode: 'job-lost' })
    expect(byJob.get('job-still-running')).toMatchObject({ status: 'running' })
    expect(dbh.db.transaction((tx) => agentTaskRunService.reconcileWithJobsTx(tx))).toBe(0)
  })

  // Catches a reconciliation that binds one parameter per retained job, which fails past SQLite's variable limit.
  it('reconciles more retained jobs than one statement can bind', () => {
    const taskId = seedTask()
    const ids = Array.from({ length: 33_000 }, (_, index) => `job-${index}`)
    dbh.db.transaction((tx) => {
      for (let start = 0; start < ids.length; start += 500) {
        const chunk = ids.slice(start, start + 500)
        tx.insert(jobTable)
          .values(
            chunk.map((id) => ({
              id,
              type: 'agent.task',
              scheduleId: taskId,
              queue: 'agent:agent-1',
              status: 'completed' as const,
              scheduledAt: 1000,
              input: { agentId: 'agent-1', prompt: 'Do it', timeoutMinutes: 2, reuseRevision: 0 },
              createdAt: 1000
            }))
          )
          .run()
        tx.insert(agentTaskRunTable)
          .values(
            chunk.map((id) => ({
              id,
              taskId,
              agentId: 'agent-1',
              jobId: id,
              trigger: 'schedule' as const,
              status: 'completed' as const,
              scheduledAt: 1000
            }))
          )
          .run()
      }
    })
    seedJob('job-untracked', taskId, { status: 'completed', startedAt: 1500, finishedAt: 2000 })

    expect(dbh.db.transaction((tx) => agentTaskRunService.reconcileWithJobsTx(tx))).toBe(1)
  })

  // Catches a miss detection that runs work or drops the missed count, and audit rows outliving their task.
  it('records one missed row per detection and drops records with their task', () => {
    const taskId = seedTask()
    dbh.db.transaction((tx) =>
      agentTaskRunService.recordMissedTx(tx, {
        taskId,
        agentId: 'agent-1',
        missedCount: 168,
        lastFireAt: 1000,
        detectedAt: 9000
      })
    )
    expect(records(taskId)).toMatchObject([
      { jobId: null, trigger: 'missed', status: 'missed', missedCount: 168, lastFireAt: 1000, scheduledAt: 9000 }
    ])
    expect(dbh.db.select().from(jobTable).all()).toEqual([])

    dbh.db.delete(jobScheduleTable).where(eq(jobScheduleTable.id, taskId)).run()
    expect(records(taskId)).toEqual([])
  })

  it('derives the trigger of manual and catch-up jobs', () => {
    const taskId = seedTask()
    const missedRetry = seedJob('job-manual', taskId, { idempotencyKey: `agent-task-missed:${taskId}:1` })
    const catchUp = seedJob('job-catch-up', taskId, { status: 'delayed' })
    expect(agentTaskRunFactsFromJob(missedRetry)?.trigger).toBe('manual')
    expect(agentTaskRunFactsFromJob(catchUp)?.trigger).toBe('catch-up')
    expect(agentTaskRunFactsFromJob({ ...catchUp, scheduleId: null })).toBeNull()
  })

  describe('retention', () => {
    const DAY = 86_400_000
    const now = 1000 * DAY

    function seedRun(id: string, taskId: string, values: Partial<typeof agentTaskRunTable.$inferInsert> = {}): void {
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id,
          taskId,
          agentId: 'agent-1',
          trigger: 'schedule',
          status: 'completed',
          scheduledAt: now - DAY,
          finishedAt: now - DAY,
          ...values
        })
        .run()
    }

    function reportMessage(): string {
      seedSession('report')
      return seedSessionRoot(dbh.db, 'report')
    }

    type RunValues = Partial<typeof agentTaskRunTable.$inferInsert>
    // Catches deleting the only copy of a report that never reached a conversation, and deleting a conversation.
    it.each<[string, boolean, RunValues | (() => RunValues)]>([
      ['a completed run without a report', true, {}],
      ['a completed run whose report was accepted', true, { report: 'pending' }],
      ['a completed run whose report was relayed', true, { report: 'relayed' }],
      [
        'a completed run whose accepted report failed to relay',
        true,
        () => ({ report: 'relay-failed', reportMessageId: reportMessage() })
      ],
      ['a completed run whose report was never accepted', false, { report: 'undelivered' }],
      ['a failed run', false, { status: 'failed' }],
      ['a run in a conversation', false, { runSessionId: 'conversation' }]
    ])('releases the session of %s right away: %s', (_label, releasable, values) => {
      const taskId = seedTask()
      seedSession('run', 'background')
      seedSession('conversation')
      seedRun('run-1', taskId, { runSessionId: 'run', ...(typeof values === 'function' ? values() : values) })
      expect(agentTaskRunService.getReleasableRunSession('run-1')).toEqual(
        releasable ? { runId: 'run-1', taskId, sessionId: 'run' } : null
      )
    })

    // Catches retention deleting a session too early, never, or while its run is still going.
    it('lists releasable run sessions and those of other settled runs past the retention window', () => {
      const taskId = seedTask()
      const cases: Array<[string, Partial<typeof agentTaskRunTable.$inferInsert>]> = [
        ['completed', {}],
        ['failed-old', { status: 'failed', finishedAt: now - 8 * DAY }],
        ['failed-new', { status: 'failed', finishedAt: now - 6 * DAY }],
        ['interrupted-old', { status: 'interrupted', finishedAt: null, scheduledAt: now - 8 * DAY }],
        ['running-old', { status: 'running', finishedAt: null, scheduledAt: now - 8 * DAY }],
        ['trashed-old', { status: 'failed', finishedAt: now - 8 * DAY }]
      ]
      for (const [id, values] of cases) {
        seedSession(id, 'background')
        seedRun(`run-${id}`, taskId, { runSessionId: id, ...values })
      }
      dbh.db.update(agentSessionTable).set({ deletedAt: now }).where(eq(agentSessionTable.id, 'trashed-old')).run()

      const retainedBefore = now - 7 * DAY
      expect(agentTaskRunService.listExpiredRunSessions(retainedBefore, { limit: 10 })).toEqual([
        { runId: 'run-completed', taskId, sessionId: 'completed' },
        { runId: 'run-failed-old', taskId, sessionId: 'failed-old' },
        { runId: 'run-interrupted-old', taskId, sessionId: 'interrupted-old' }
      ])
      expect(
        agentTaskRunService.listExpiredRunSessions(retainedBefore, { limit: 1, afterRunId: 'run-completed' })
      ).toEqual([{ runId: 'run-failed-old', taskId, sessionId: 'failed-old' }])
    })

    // Catches the audit purge dropping recent records, orphaning a run session no sweep would find again,
    // or keeping forever a record of a run from before run sessions.
    it('purges records planned before the cutoff once their run session is gone', () => {
      const taskId = seedTask()
      seedSession('kept', 'background')
      seedSession('legacy-conversation')
      seedRun('old', taskId, { scheduledAt: now - 181 * DAY })
      seedRun('old-with-session', taskId, { scheduledAt: now - 181 * DAY, runSessionId: 'kept' })
      seedRun('old-in-conversation', taskId, { scheduledAt: now - 181 * DAY, runSessionId: 'legacy-conversation' })
      seedRun('recent', taskId, { scheduledAt: now - 179 * DAY })

      expect(
        dbh.db
          .transaction((tx) => agentTaskRunService.purgeExpiredTx(tx, now - 180 * DAY, 10))
          .map((run) => run.id)
          .sort()
      ).toEqual(['old', 'old-in-conversation'])
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'legacy-conversation')).get()
      ).toBeDefined()
      expect(
        records(taskId)
          .map((run) => run.id)
          .sort()
      ).toEqual(['old-with-session', 'recent'])
    })

    // Catches an undelivered report whose inline audit write failed being released when settled outcome keeps report='none'.
    it('records undelivered from job output during outcome upsert without clobbering relayed state', () => {
      const taskId = seedTask()
      seedSession('run', 'background')
      const job = seedJob('job-undelivered', taskId, {
        status: 'completed',
        startedAt: 1100,
        finishedAt: 1500,
        output: { kind: 'executed', result: 'Summary', summary: 'Summary', reportUndelivered: true },
        metadata: { sessionId: 'run' }
      })
      const facts = agentTaskRunFactsFromJob(job)!
      const outcome = agentTaskRunOutcomeFromJob(job)

      dbh.db.transaction((tx) => agentTaskRunService.recordOutcomeTx(tx, facts, outcome))
      expect(records(taskId)[0]).toMatchObject({ status: 'completed', report: 'undelivered', runSessionId: 'run' })
      expect(agentTaskRunService.getReleasableRunSession('job-undelivered')).toBeNull()

      dbh.db.transaction((tx) => agentTaskRunService.recordReportOutcomeTx(tx, 'job-undelivered', 'relayed'))
      dbh.db.transaction((tx) => agentTaskRunService.recordOutcomeTx(tx, facts, outcome))
      expect(records(taskId)[0].report).toBe('relayed')
    })

    // Catches unlinked background task sessions (such as failed crash-replay discards) leaking past retention, or stealing live/conversation sessions.
    it('lists only live unlinked background task sessions older than the grace cutoff', () => {
      const taskId = seedTask()
      const cutoff = now - 60 * 60 * 1000
      const specs = [
        { id: 'orphan-a', type: 'background' as const, taskId, createdAt: cutoff - 10_000, deletedAt: null },
        { id: 'orphan-b', type: 'background' as const, taskId, createdAt: cutoff - 5_000, deletedAt: null },
        { id: 'orphan-fresh', type: 'background' as const, taskId, createdAt: cutoff + 5_000, deletedAt: null },
        { id: 'orphan-trashed', type: 'background' as const, taskId, createdAt: cutoff - 10_000, deletedAt: now },
        { id: 'linked-bg', type: 'background' as const, taskId, createdAt: cutoff - 10_000, deletedAt: null },
        { id: 'conv-linked', type: 'conversation' as const, taskId: null, createdAt: cutoff - 10_000, deletedAt: null },
        { id: 'no-task-bg', type: 'background' as const, taskId: null, createdAt: cutoff - 10_000, deletedAt: null }
      ]
      for (const spec of specs) {
        seedSession(spec.id, spec.type)
        dbh.db
          .update(agentSessionTable)
          .set({ taskId: spec.taskId, createdAt: spec.createdAt, deletedAt: spec.deletedAt })
          .where(eq(agentSessionTable.id, spec.id))
          .run()
      }
      dbh.db
        .insert(agentTaskConversationTable)
        .values({ taskId, sessionId: 'conv-linked', isBound: true, createdAt: now, updatedAt: now })
        .run()
      seedRun('run-linked', taskId, { runSessionId: 'linked-bg' })

      expect(agentTaskRunService.listOrphanedRunSessions(cutoff, { limit: 10 })).toEqual(['orphan-a', 'orphan-b'])
      expect(agentTaskRunService.listOrphanedRunSessions(cutoff, { afterSessionId: 'orphan-a', limit: 1 })).toEqual([
        'orphan-b'
      ])
    })
  })

  // AC14: catches another Agent's runs in the page, a status filter ignored, or a page skipping runs that fired together.
  it("pages one Agent's runs of a task, newest first, by status", () => {
    const taskId = seedTask()
    const seed = (id: string, values: Partial<typeof agentTaskRunTable.$inferInsert>) =>
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id,
          taskId,
          agentId: 'agent-1',
          trigger: 'schedule',
          status: 'completed',
          scheduledAt: 1000,
          ...values
        })
        .run()
    seed('a', { scheduledAt: 3000 })
    seed('b', { scheduledAt: 2000, status: 'failed', reason: 'boom' })
    seed('c', { scheduledAt: 2000, status: 'missed', trigger: 'missed', missedCount: 3 })
    seed('d', { scheduledAt: 1000 })
    seed('other-agent', { scheduledAt: 4000, agentId: 'agent-2' })

    const ids = (page: { runs: Array<{ id: string }> }) => page.runs.map((run) => run.id)
    const first = agentTaskRunService.listAgentRuns('agent-1', taskId, { limit: 2 })
    expect(ids(first)).toEqual(['a', 'c'])
    const second = agentTaskRunService.listAgentRuns('agent-1', taskId, { limit: 2, cursor: first.nextCursor! })
    expect(ids(second)).toEqual(['b', 'd'])
    expect(second.nextCursor).toBeNull()
    expect(
      ids(agentTaskRunService.listAgentRuns('agent-1', taskId, { limit: 10, statuses: ['failed', 'missed'] }))
    ).toEqual(['c', 'b'])
    expect(ids(agentTaskRunService.listAgentRuns('agent-2', taskId, { limit: 10 }))).toEqual(['other-agent'])
    expect(() => agentTaskRunService.listAgentRuns('agent-1', taskId, { limit: 2, cursor: 'nonsense' })).toThrow(
      'Invalid run cursor'
    )
  })

  it('pages delayed runs by actual start and unstarted runs by planned time', () => {
    const taskId = seedTask()
    const day = Date.UTC(2026, 11, 16)
    const base = { taskId, agentId: 'agent-1', trigger: 'schedule', status: 'completed' } as const
    const regular = Array.from({ length: 51 }, (_, i) => ({
      ...base,
      id: `regular-${i}`,
      scheduledAt: day + i,
      startedAt: day + i
    }))
    dbh.db
      .insert(agentTaskRunTable)
      .values([
        ...regular,
        { ...base, id: 'delayed', scheduledAt: Date.UTC(2026, 11, 14), startedAt: day + 50 },
        { ...base, id: 'queued', status: 'queued', scheduledAt: day + 51 },
        { ...base, id: 'missed', status: 'missed', trigger: 'missed', scheduledAt: day },
        {
          ...base,
          id: 'coalesced',
          taskId: seedTask('Other'),
          status: 'coalesced',
          scheduledAt: Date.UTC(2026, 11, 15)
        }
      ])
      .run()

    const ids = (options: Parameters<typeof agentTaskRunService.listAll>[0]) =>
      agentTaskRunService.listAll(options).runs.map((run) => run.id)
    const first = ids({ limit: 50 })
    expect(first.slice(0, 4)).toEqual(['queued', 'regular-50', 'delayed', 'regular-49'])
    const next = ids({ limit: 50, offset: 50 })
    expect(next).toEqual(['regular-2', 'regular-1', 'regular-0', 'missed', 'coalesced'])
    expect(ids({ limit: 100 })).toEqual([...first, ...next])
    expect(ids({ taskId, limit: 2, filter: 'completed', includeRunId: 'regular-0' })).toEqual([
      'regular-50',
      'delayed',
      'regular-0'
    ])
    expect(ids({ taskId, limit: 50, filter: 'problems', includeRunId: 'delayed' })).toEqual(['missed'])
  })

  // Catches the page's filters drifting from the report state and problem statuses they promise.
  it('lists runs of every task newest first, filtered by report or problem', () => {
    const first = seedTask('Inbox check')
    const second = seedTask('Reading pick')
    const seed = (id: string, taskId: string, values: Partial<typeof agentTaskRunTable.$inferInsert>) =>
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id,
          taskId,
          agentId: 'agent-1',
          trigger: 'schedule',
          status: 'completed',
          scheduledAt: 1000,
          ...values
        })
        .run()
    seed('reported', first, { scheduledAt: 5000, report: 'relayed' })
    seed('silent', second, { scheduledAt: 4000 })
    seed('failed', first, { scheduledAt: 3000, status: 'failed' })
    seed('missed', second, { scheduledAt: 2000, status: 'missed', trigger: 'missed', missedCount: 1 })
    seed('undelivered', second, { scheduledAt: 1000, report: 'undelivered' })

    const list = (filter?: 'completed' | 'problems') => agentTaskRunService.listAll({ filter, limit: 10 })
    expect(list().runs.map((run) => [run.id, run.taskName])).toEqual([
      ['reported', 'Inbox check'],
      ['silent', 'Reading pick'],
      ['failed', 'Inbox check'],
      ['missed', 'Reading pick'],
      ['undelivered', 'Reading pick']
    ])
    // A completed run is a success whether or not it sent a message.
    expect(list('completed').runs.map((run) => run.id)).toEqual(['reported', 'silent', 'undelivered'])
    expect(list('problems').runs.map((run) => run.id)).toEqual(['failed', 'missed'])
    expect(agentTaskRunService.listAll({ limit: 2, offset: 2 })).toMatchObject({
      total: 5,
      runs: [{ id: 'failed' }, { id: 'missed' }]
    })
    expect(agentTaskRunService.listAll({ taskId: second, limit: 10 }).runs.map((run) => run.id)).toEqual([
      'silent',
      'missed',
      'undelivered'
    ])
  })

  // The page's unread badge: a delivered report stays unread until its notification or conversation is read.
  it('flags delivered reports as unread until the report conversation is opened', () => {
    const taskId = seedTask('Inbox check')
    seedSession('conv-a')
    seedSession('conv-b')
    seedSession('run-session', 'background')
    const seed = (id: string, values: Partial<typeof agentTaskRunTable.$inferInsert>) => {
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id,
          taskId,
          agentId: 'agent-1',
          trigger: 'schedule',
          status: 'completed',
          scheduledAt: 1000,
          ...values
        })
        .run()
      notificationRecordService.create({
        eventKey: `task-result:${id}`,
        category: 'system',
        kind: 'task-result',
        title: 'Inbox check',
        message: 'done',
        createdAt: Date.now(),
        target: { kind: 'scheduled-task', taskId, runId: id }
      })
    }
    seed('in-a', { scheduledAt: 4000, report: 'relayed', reportSessionId: 'conv-a' })
    seed('in-b', { scheduledAt: 3000, report: 'relayed', reportSessionId: 'conv-b' })
    seed('quiet', { scheduledAt: 2000 })
    seed('live', { scheduledAt: 1000, startedAt: 1500, status: 'running', runSessionId: 'run-session' })
    const unread = () =>
      agentTaskRunService
        .listAll({ limit: 10 })
        .runs.filter((run) => run.unread)
        .map((run) => run.id)

    expect(unread()).toEqual(['in-a', 'in-b'])
    expect(agentTaskRunService.attention()).toEqual({
      unread: [{ taskId, count: 2 }],
      running: [{ taskId, startedAt: new Date(1500).toISOString() }]
    })

    notificationRecordService.markConversationRead({ conversationType: 'agent', conversationId: 'conv-a' })
    expect(unread()).toEqual(['in-b'])
    notificationRecordService.markConversationRead({ conversationType: 'assistant', conversationId: 'conv-b' })
    expect(unread()).toEqual(['in-b'])

    // Catches an expired notification, which nothing can mark read, keeping its report unread until the sweep.
    dbh.db
      .update(notificationRecordTable)
      .set({ createdAt: Date.now() - NOTIFICATION_RETENTION_MS - 1 })
      .where(eq(notificationRecordTable.eventKey, 'task-result:in-b'))
      .run()
    expect(unread()).toEqual([])
    expect(agentTaskRunService.attention().unread).toEqual([])
  })

  // Catches a notification deep link past the first page omitting the target run or dropping its unread state.
  it('includes a requested older run on page 1 without duplicating page-1 runs', () => {
    const taskId = seedTask('Inbox check')
    const otherTaskId = seedTask('Other task')
    for (const [id, scheduledAt] of [
      ['r1', 1000],
      ['r2', 2000],
      ['r3', 3000],
      ['r4', 4000]
    ] as const) {
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id,
          taskId,
          agentId: 'agent-1',
          trigger: 'schedule',
          status: 'completed',
          scheduledAt,
          ...(id === 'r1' ? { report: 'relayed' as const } : {})
        })
        .run()
    }
    dbh.db
      .insert(agentTaskRunTable)
      .values({
        id: 'other-run',
        taskId: otherTaskId,
        agentId: 'agent-1',
        trigger: 'schedule',
        status: 'completed',
        scheduledAt: 500
      })
      .run()
    notificationRecordService.create({
      eventKey: 'task-result:r1',
      category: 'system',
      kind: 'task-result',
      title: 'Inbox check',
      message: 'done',
      createdAt: Date.now(),
      target: { kind: 'scheduled-task', taskId, runId: 'r1' }
    })

    const withOld = agentTaskRunService.listAll({ taskId, limit: 2, includeRunId: 'r1' })
    expect(withOld.runs.map((run) => [run.id, run.unread])).toEqual([
      ['r4', false],
      ['r3', false],
      ['r1', true]
    ])
    expect(agentTaskRunService.listAll({ taskId, limit: 2, includeRunId: 'r4' }).runs.map((run) => run.id)).toEqual([
      'r4',
      'r3'
    ])
    expect(
      agentTaskRunService.listAll({ taskId, limit: 2, includeRunId: 'other-run' }).runs.map((run) => run.id)
    ).toEqual(['r4', 'r3'])
  })

  // Catches attention() falling back to scanning every audit row with a correlated subquery against notifications.
  it('plans attention unread lookup from notification_record index to agent_task_run primary key', () => {
    const prepareSpy = vi.spyOn(dbh.sqlite, 'prepare')
    agentTaskRunService.attention()
    const unreadSql = prepareSpy.mock.calls
      .map(([query]) => query)
      .find((query) => query.includes('notification_record'))
    prepareSpy.mockRestore()
    expect(unreadSql).toBeDefined()

    const details = dbh.sqlite
      .prepare(`EXPLAIN QUERY PLAN ${unreadSql}`)
      .all(...new Array(unreadSql!.match(/\?/g)?.length ?? 0).fill(0))
      .map((row) => String((row as { detail: string }).detail))
    expect(details.some((d) => /SCAN .*agent_task_run/.test(d))).toBe(false)
    expect(details.some((d) => /CORRELATED/i.test(d))).toBe(false)
    expect(details.some((d) => /notification_record_(?:unread_kind_time|unread_time|time)_idx/.test(d))).toBe(true)
    expect(
      details.some((d) => /SEARCH .*agent_task_run USING.*PRIMARY KEY|sqlite_autoindex_agent_task_run/.test(d))
    ).toBe(true)
  })

  // Catches a queued retry masking an active running run when attention().running is ordered by scheduledAt alone.
  it('orders active running runs ahead of newer queued runs in attention()', () => {
    const taskId = seedTask('Concurrent task')
    dbh.db
      .insert(agentTaskRunTable)
      .values([
        {
          id: 'active-run',
          taskId,
          agentId: 'agent-1',
          trigger: 'schedule',
          status: 'running',
          scheduledAt: 1000,
          startedAt: 1100
        },
        {
          id: 'queued-newer',
          taskId,
          agentId: 'agent-1',
          trigger: 'schedule',
          status: 'queued',
          scheduledAt: 2000,
          startedAt: null
        }
      ])
      .run()

    expect(agentTaskRunService.attention().running).toEqual([
      { taskId, startedAt: new Date(1100).toISOString() },
      { taskId, startedAt: null }
    ])
  })

  // A count bound to loaded pages changed with paging; the window must count every settled run it covers.
  // A missed record covers several fires, and the run list shows that number, so the count must match it.
  it('counts the settled runs fired since a time by outcome, with interrupted runs as failed', () => {
    const taskId = seedTask()
    const otherId = seedTask('other')
    const since = 10_000
    const runs: Array<[string, string, typeof agentTaskRunTable.$inferInsert.status, number, number?]> = [
      ['done-1', taskId, 'completed', since],
      ['done-2', taskId, 'completed', since + 1],
      ['failed', taskId, 'failed', since + 2],
      ['interrupted', taskId, 'interrupted', since + 3],
      // The task fires every minute: 8 misses noticed 10 minutes into the window all fall inside it.
      ['missed-overnight', taskId, 'missed', since + 10 * 60_000, 8],
      ['missed-legacy', taskId, 'missed', since + 4],
      ['running', taskId, 'running', since + 5],
      ['cancelled', taskId, 'cancelled', since + 6],
      ['too-old', taskId, 'completed', since - 1],
      ['other-task', otherId, 'failed', since + 7]
    ]
    dbh.db
      .insert(agentTaskRunTable)
      .values(
        runs.map(([id, task, status, scheduledAt, missedCount]) => ({
          id,
          taskId: task,
          agentId: 'agent-1',
          trigger: 'schedule' as const,
          status,
          scheduledAt,
          missedCount
        }))
      )
      .run()

    expect(agentTaskRunService.countOutcomesSince(taskId, since)).toEqual({ completed: 2, failed: 2, missed: 9 })
  })

  it.each([
    [28, 0],
    [25, 1],
    [null, 0]
  ] as const)('counts ten-day misses from the first due time (%s days since last run)', (days, expected) => {
    const day = 86_400_000
    const now = Date.now()
    const taskId = seedTask()
    jobScheduleService.update(taskId, { trigger: { kind: 'interval', ms: 10 * day } })
    const createdAt = now - (days === null ? 28 : 35) * day
    dbh.db.update(jobScheduleTable).set({ createdAt }).where(eq(jobScheduleTable.id, taskId)).run()
    dbh.db.transaction((tx) =>
      agentTaskRunService.recordMissedTx(tx, {
        taskId,
        agentId: 'agent-1',
        missedCount: 2,
        lastFireAt: days === null ? null : now - days * day,
        firstMissedAt: (days === null ? createdAt : now - days * day) + 10 * day,
        missedTrigger: { kind: 'interval', ms: 10 * day },
        detectedAt: now
      })
    )

    expect(agentTaskRunService.countOutcomesSince(taskId, now - 7 * day).missed).toBe(expected)
  })

  it.each([
    ['restart', 29, null, 14, 2, 1],
    ['manual run', 18, 8, 10, 1, 0]
  ] as const)('uses the automatic due time after a %s', (_cause, detected, last, first, missedCount, expected) => {
    const day = 86_400_000
    const taskId = seedTask()
    jobScheduleService.update(taskId, { trigger: { kind: 'interval', ms: 10 * day } })
    dbh.db.update(jobScheduleTable).set({ createdAt: 0 }).where(eq(jobScheduleTable.id, taskId)).run()
    dbh.db.transaction((tx) =>
      agentTaskRunService.recordMissedTx(tx, {
        taskId,
        agentId: 'agent-1',
        missedCount,
        lastFireAt: last === null ? null : last * day,
        firstMissedAt: first * day,
        missedTrigger: { kind: 'interval', ms: 10 * day },
        detectedAt: detected * day
      })
    )

    expect(agentTaskRunService.countOutcomesSince(taskId, (detected - 7) * day).missed).toBe(expected)
  })

  it('keeps the original interval boundaries across trigger edits', () => {
    const day = 86_400_000
    const taskId = seedTask()
    const trigger = { kind: 'interval', ms: 10 * day } as const
    jobScheduleService.update(taskId, { trigger })
    dbh.db.transaction((tx) =>
      agentTaskRunService.recordMissedTx(tx, {
        taskId,
        agentId: 'agent-1',
        missedCount: 2,
        lastFireAt: 0,
        firstMissedAt: 10 * day,
        missedTrigger: trigger,
        detectedAt: 25.5 * day
      })
    )
    for (const edited of [
      { kind: 'interval', ms: 8 * day },
      { kind: 'interval', ms: 12 * day },
      { kind: 'once', at: 30 * day },
      { kind: 'cron', expr: '0 9 * * *', timezone: 'UTC' }
    ] as const) {
      jobScheduleService.update(taskId, { trigger: edited })
      expect(agentTaskRunService.countOutcomesSince(taskId, 18.5 * day).missed).toBe(1)
      expect(agentTaskRunService.countOutcomesSince(taskId, 20 * day).missed).toBe(1)
      expect(agentTaskRunService.countOutcomesSince(taskId, 21 * day).missed).toBe(0)
    }
  })

  it('counts the original daily cron fires after switching to an interval', () => {
    const taskId = seedTask()
    const day = 86_400_000
    const trigger = { kind: 'cron', expr: '0 9 * * *', timezone: 'UTC' } as const
    jobScheduleService.update(taskId, { trigger })
    const first = Date.UTC(2026, 11, 1, 9)
    dbh.db.transaction((tx) =>
      agentTaskRunService.recordMissedTx(tx, {
        taskId,
        agentId: 'agent-1',
        missedCount: 10,
        lastFireAt: null,
        firstMissedAt: first,
        missedTrigger: trigger,
        detectedAt: first + 9.5 * day
      })
    )
    jobScheduleService.update(taskId, { trigger: { kind: 'interval', ms: 8 * day } })
    expect(agentTaskRunService.countOutcomesSince(taskId, first + 2.5 * day).missed).toBe(7)
  })

  // Catches a long offline stretch, noticed inside the window, counting fires that were due before it.
  it.each([
    ['interval', { kind: 'interval', ms: 24 * 60 * 60_000 }],
    ['cron', { kind: 'cron', expr: '0 9 * * *', timezone: 'UTC' }]
  ] as const)('counts only the missed %s fires that fall in the window', (_kind, trigger) => {
    const taskId = jobScheduleService.create({
      type: 'agent.task',
      name: 'daily',
      trigger,
      jobInputTemplate: { agentId: 'agent-1', prompt: 'Do it' },
      catchUpPolicy: { kind: 'skip-missed' }
    }).id
    const since = Date.UTC(2026, 11, 1)
    // 30 days offline, noticed on the window's 7th day at 23:00.
    dbh.db
      .insert(agentTaskRunTable)
      .values({
        taskId,
        agentId: 'agent-1',
        trigger: 'missed',
        status: 'missed',
        missedCount: 30,
        scheduledAt: since + 7 * 24 * 60 * 60_000 - 60 * 60_000
      })
      .run()

    expect(agentTaskRunService.countOutcomesSince(taskId, since).missed).toBe(7)
  })

  it('reports clearsAt only for runs whose sessions are retained rather than released immediately', () => {
    const scheduledAt = 1_000
    const finishedAt = 5_000
    expect(runSessionClearsAt({ status: 'running', report: 'none', finishedAt: null, scheduledAt })).toBeNull()
    expect(runSessionClearsAt({ status: 'completed', report: 'none', finishedAt, scheduledAt })).toBeNull()
    expect(runSessionClearsAt({ status: 'completed', report: 'relayed', finishedAt, scheduledAt })).toBeNull()
    expect(runSessionClearsAt({ status: 'completed', report: 'undelivered', finishedAt, scheduledAt })).toBe(
      finishedAt + RETAINED_RUN_SESSION_MS
    )
    expect(runSessionClearsAt({ status: 'failed', report: 'none', finishedAt, scheduledAt })).toBe(
      finishedAt + RETAINED_RUN_SESSION_MS
    )
  })
})

describe('missed run migration', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0064_unknown_yellow_claw' })

  it.each([
    [28, 2, 0, 21],
    [19, 1, null, 12.5],
    [19, 1, 0, 12.5]
  ] as const)(
    'preserves legacy misses detected on day %i (count %i, last fire %s)',
    (detected, missedCount, lastFireAt, since) => {
      const day = 86_400_000
      const { id } = jobScheduleService.create({
        type: 'agent.task',
        name: 'legacy',
        trigger: { kind: 'interval', ms: 10 * day },
        jobInputTemplate: { agentId: 'agent-1' },
        catchUpPolicy: { kind: 'skip-missed' }
      })
      // A restart on day 4 can move the next fire to day 14 without changing either timestamp.
      dbh.db.update(jobScheduleTable).set({ createdAt: 0 }).where(eq(jobScheduleTable.id, id)).run()
      const scheduledAt = detected * day
      dbh.sqlite
        .prepare(`INSERT INTO agent_task_run
      (id, task_id, agent_id, trigger, status, missed_count, last_fire_at, scheduled_at, created_at, updated_at)
      VALUES ('legacy', ?, 'agent-1', 'missed', 'missed', ?, ?, ?, ?, ?)`)
        .run(id, missedCount, lastFireAt, scheduledAt, scheduledAt, scheduledAt)

      applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))

      expect(dbh.db.select().from(agentTaskRunTable).get()).toMatchObject({
        missedCount,
        lastFireAt,
        scheduledAt,
        firstMissedAt: null,
        missedTrigger: null
      })
      expect(agentTaskRunService.countOutcomesSince(id, since * day).missed).toBe(1)
      expect(agentTaskRunService.countOutcomesSince(id, scheduledAt + 1).missed).toBe(0)
      if (detected === 28) expect(agentTaskRunService.countOutcomesSince(id, 20 * day).missed).toBe(1)
    }
  )
})
