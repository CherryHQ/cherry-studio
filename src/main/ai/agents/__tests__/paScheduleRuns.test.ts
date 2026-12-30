import { resolve } from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { applyMigrations } from '@data/db/applyMigrations'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { jobTable } from '@data/db/schemas/job'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import type { ScheduleCallback } from '@main/core/scheduler/SchedulerService'
import type { TimeTrigger } from '@shared/data/api/schemas/jobs'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'

import { agentTaskJobHandler } from '../agentTaskJobHandler'
import { verifyPaPlanTx } from '../paSchedulePolicy'
import { pausePaScheduleTx } from '../paScheduleRecovery'
import { registerDuePaRun, registerRunTx } from '../paScheduleRuns'

vi.mock('../paSchedulePolicy', () => ({ verifyPaPlanTx: vi.fn() }))

const FRIDAY = Date.parse('2026-12-18T01:00:00Z')
const NEXT_FRIDAY = Date.parse('2026-12-25T01:00:00Z')
const plan: PaPlan = {
  revision: 1,
  operationKey: 'create-plan',
  intentDigest: 'intent',
  originSessionId: 'global',
  originSourceRef: 'original-request',
  targetAuthoritySessionId: 'global',
  owner: 'global',
  ownerSessionId: 'global',
  reportSessionId: 'global',
  execution: 'work',
  targetSessionId: 'existing-work',
  targetAgentId: 'worker',
  targetBranch: 'main',
  awareness: 'lookup',
  delivery: 'silent',
  instruction: 'Review the weekly changes',
  sources: [],
  timezone: 'Asia/Shanghai',
  observeOnCreate: true
}
const trigger = { kind: 'cron', expr: '0 9 * * 5', timezone: plan.timezone } as const

describe('managed schedule fire registration', () => {
  const dbh = setupTestDatabase()
  const timers = new Map<string, { trigger: TimeTrigger; fire: ScheduleCallback }>()
  let manager: JobManager

  beforeEach(() => {
    BaseService.resetInstances()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(FRIDAY - 10_000)
    vi.mocked(verifyPaPlanTx).mockReturnValue(true)
    manager = new JobManager()
    manager.registerHandler('agent.task', agentTaskJobHandler)
    vi.spyOn(manager, 'dispatch').mockResolvedValue(undefined)
    MockApplicationUtils.setService('JobManager', manager)
    MockApplicationUtils.setService('SchedulerService', {
      has: (id: string) => timers.has(id),
      registerSchedule(id: string, trigger: TimeTrigger, fire: ScheduleCallback) {
        timers.set(id, { trigger, fire })
        return { dispose: () => timers.delete(id) }
      }
    })
  })

  afterEach(() => {
    timers.clear()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    vi.useRealTimers()
    BaseService.resetInstances()
  })

  function seedPlan(calendar: TimeTrigger = trigger) {
    return application.get('DbService').withWriteTx((tx) => {
      const snapshot = jobScheduleService.createTx(tx, {
        type: 'agent.task',
        name: 'managed',
        trigger: calendar,
        jobInputTemplate: {},
        metadata: { paPlan: plan },
        catchUpPolicy: { kind: 'skip-missed' }
      })
      jobScheduleService.updateTx(tx, snapshot.id, { jobInputTemplate: { paPlanId: snapshot.id } })
      jobScheduleService.setNextRunTx(tx, snapshot.id, FRIDAY)
      return jobScheduleService.getByIdTx(tx, snapshot.id)!
    })
  }

  function runs(taskId: string) {
    return dbh.db.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.taskId, taskId)).all()
  }

  it('keeps a paused plan private when a stale timer tries to register a fire', () => {
    const snapshot = seedPlan()
    manager.syncJobScheduleTimerById(snapshot.id)
    expect(timers.has('schedule:' + snapshot.id)).toBe(true)
    dbh.db.transaction((tx) => pausePaScheduleTx(tx, snapshot.id, Date.now()))
    manager.syncJobScheduleTimerById(snapshot.id)
    expect(timers.has('schedule:' + snapshot.id)).toBe(false)
    vi.setSystemTime(FRIDAY)
    expect(agentTaskJobHandler.tryRegisterFire?.(snapshot, FRIDAY)).toBe(true)
    expect(jobScheduleService.getById(snapshot.id)).toMatchObject({ enabled: false, nextRun: snapshot.nextRun })
    expect(runs(snapshot.id)).toEqual([])
    expect(dbh.db.select().from(jobTable).all()).toEqual([])
  })

  it('keeps the original timer after a target-side registration rolls back its job and cursor', async () => {
    const snapshot = seedPlan()
    manager.syncJobScheduleTimerById(snapshot.id)
    const timer = timers.get(`schedule:${snapshot.id}`)!
    vi.setSystemTime(FRIDAY + 1_500)
    dbh.sqlite.exec(`CREATE TEMP TRIGGER reject_managed_run BEFORE INSERT ON agent_task_run
      BEGIN SELECT RAISE(ABORT, 'fixture rejected audit write'); END;`)
    try {
      expect(() => manager.tryRegisterOwnedScheduleFireById(snapshot.id)).toThrow('fixture rejected audit write')
      await Promise.resolve()
      expect(dbh.db.select().from(jobTable).all()).toEqual([])
      expect(runs(snapshot.id)).toEqual([])
      expect(jobScheduleService.getById(snapshot.id)).toMatchObject({ nextRun: snapshot.nextRun, lastRun: null })
      expect(manager.dispatch).not.toHaveBeenCalled()
    } finally {
      dbh.sqlite.exec('DROP TRIGGER reject_managed_run')
    }
    expect(timers.get(`schedule:${snapshot.id}`)).toBe(timer)
    const fired = timer.fire()
    expect(runs(snapshot.id)).toMatchObject([{ status: 'queued', scheduledAt: FRIDAY }])
    expect(jobScheduleService.getById(snapshot.id)).toMatchObject({
      nextRun: new Date(NEXT_FRIDAY).toISOString(),
      lastRun: new Date(FRIDAY).toISOString()
    })
    expect(manager.dispatch).not.toHaveBeenCalled()
    await fired
    expect(manager.dispatch).toHaveBeenCalledTimes(1)
  })

  it.each(['timer', 'target'] as const)(
    'shares the original Shanghai occurrence after %s registers first',
    async (first) => {
      const snapshot = seedPlan()
      const other = jobScheduleService.create({
        type: 'agent.task',
        name: 'other-target',
        trigger,
        jobInputTemplate: {},
        metadata: { paPlan: { ...plan, targetSessionId: 'another-target' } },
        catchUpPolicy: { kind: 'skip-missed' }
      })
      jobScheduleService.setNextRun(other.id, FRIDAY)
      manager.syncJobScheduleTimerById(snapshot.id)
      const originalTimer = timers.get(`schedule:${snapshot.id}`)!
      expect(originalTimer.trigger).toEqual({ kind: 'once', at: FRIDAY })
      expect(manager.tryRegisterOwnedScheduleFireById(snapshot.id)).toBe(false)
      vi.setSystemTime(FRIDAY + 1_500)

      if (first === 'target') manager.tryRegisterOwnedScheduleFireById(snapshot.id)
      const fired = originalTimer.fire()
      if (first === 'timer') manager.tryRegisterOwnedScheduleFireById(snapshot.id)
      await fired

      const [run] = runs(snapshot.id)
      expect(runs(snapshot.id)).toHaveLength(1)
      expect(run).toMatchObject({
        scheduledAt: FRIDAY,
        jobId: run.id,
        planRevision: 1,
        operationId: null,
        trigger: 'schedule'
      })
      expect(jobService.getById(run.id)).toMatchObject({
        input: { paPlanId: snapshot.id },
        scheduledAt: new Date(FRIDAY).toISOString()
      })
      expect(runs(other.id)).toEqual([])
      expect(jobScheduleService.getById(other.id)?.nextRun).toBe(new Date(FRIDAY).toISOString())

      dbh.db.update(jobTable).set({ status: 'completed', finishedAt: FRIDAY }).where(eq(jobTable.id, run.id)).run()
      expect(jobService.pruneTerminalOlderThan(FRIDAY + 1)).toBe(1)
      expect(registerDuePaRun(snapshot, FRIDAY + 1_500)).toBe(run.id)
      expect(runs(snapshot.id)).toHaveLength(1)
      expect(jobService.getById(run.id)).toBeNull()
    }
  )

  it('keeps an initialization and a manual request independent of the natural cursor', () => {
    const snapshot = seedPlan()
    const register = (fire: Parameters<typeof registerRunTx>[3]) =>
      application.get('DbService').withWriteTx((tx) => registerRunTx(tx, snapshot.id, plan.revision, fire))

    vi.setSystemTime(FRIDAY)
    const initial = register({ kind: 'initialize', operationId: 'initialize-1' })
    const manual = register({ kind: 'manual', operationId: 'manual-1' })
    expect(initial).toBeTruthy()
    expect(manual).toBeTruthy()
    expect(initial).not.toBe(manual)
    expect(register({ kind: 'initialize', operationId: 'initialize-1' })).toBe(initial)
    expect(register({ kind: 'manual', operationId: 'manual-1' })).toBe(manual)
    expect(jobScheduleService.getById(snapshot.id)).toMatchObject({ nextRun: snapshot.nextRun, lastRun: null })
    const natural = register({ kind: 'schedule', scheduledForUtc: FRIDAY })
    expect(natural).toBeTruthy()
    expect(natural).not.toBe(manual)
    expect(runs(snapshot.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: initial, trigger: 'manual', operationKind: 'initialize' }),
        expect.objectContaining({ id: manual, trigger: 'manual', operationKind: 'manual' }),
        expect.objectContaining({ id: natural, trigger: 'schedule', operationKind: null })
      ])
    )
    expect(runs(snapshot.id)).toHaveLength(3)
  })

  it('rejects a changed revision, changed cursor, revoked permission and a disabled plan before enqueue', () => {
    const snapshot = seedPlan()
    vi.setSystemTime(FRIDAY + 1_500)
    jobScheduleService.update(snapshot.id, { metadata: { paPlan: { ...plan, revision: 2 } } })
    expect(registerDuePaRun(snapshot, Date.now())).toBeNull()
    const revised = jobScheduleService.getById(snapshot.id)!
    jobScheduleService.setNextRun(snapshot.id, NEXT_FRIDAY)
    expect(registerDuePaRun(revised, Date.now())).toBeNull()
    jobScheduleService.setNextRun(snapshot.id, FRIDAY)
    vi.mocked(verifyPaPlanTx).mockReturnValue(false)
    expect(registerDuePaRun(revised, Date.now())).toBeNull()
    vi.mocked(verifyPaPlanTx).mockReturnValue(true)
    jobScheduleService.setEnabled(snapshot.id, false)
    expect(registerDuePaRun(revised, Date.now())).toBeNull()
    expect(dbh.db.select().from(jobTable).all()).toEqual([])
    expect(runs(snapshot.id)).toEqual([])
  })

  it('leaves ordinary same-time records outside both unique run constraints', () => {
    const ordinary = jobScheduleService.create({
      type: 'agent.task',
      name: 'ordinary',
      trigger,
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    })
    dbh.db
      .insert(agentTaskRunTable)
      .values(
        ['old-job-1', 'old-job-2'].map((id) => ({
          id,
          jobId: id,
          taskId: ordinary.id,
          agentId: 'legacy-agent',
          trigger: 'schedule' as const,
          status: 'completed' as const,
          scheduledAt: FRIDAY
        }))
      )
      .run()

    expect(runs(ordinary.id)).toMatchObject([
      { planRevision: null, operationId: null, scheduledAt: FRIDAY },
      { planRevision: null, operationId: null, scheduledAt: FRIDAY }
    ])
  })

  it('does not infer a managed run outcome after its Job has been collected', () => {
    const snapshot = seedPlan()
    vi.setSystemTime(FRIDAY + 1_500)
    const runId = registerDuePaRun(snapshot, Date.now())
    dbh.db.delete(jobTable).where(eq(jobTable.id, runId!)).run()
    const affected = application.get('DbService').withWriteTx((tx) => agentTaskRunService.reconcileWithJobsTx(tx))
    expect(affected).toBe(0)
    expect(runs(snapshot.id)).toMatchObject([{ id: runId, status: 'queued', finishedAt: null }])
  })

  it('blocks the ordinary run-now path for a managed plan', async () => {
    const snapshot = seedPlan({ kind: 'once', at: FRIDAY })
    manager.syncJobScheduleTimerById(snapshot.id)
    await expect(manager.triggerJobScheduleNowById(snapshot.id)).resolves.toBe(false)
    expect(dbh.db.select().from(jobTable).all()).toEqual([])
    expect(jobScheduleService.getById(snapshot.id)?.nextRun).toBe(snapshot.nextRun)
  })
})

describe('upgrading existing task runs', () => {
  const dbh = setupTestDatabase({ beforeMigration: '0067_personal_assistant' })
  it('preserves ordinary runs at the same time and reserves each managed occurrence or operation only once', () => {
    dbh.sqlite.exec(`
      INSERT INTO job_schedule (id,type,name,trigger,job_input_template,catch_up_policy,created_at,updated_at)
      VALUES ('legacy','agent.task','ordinary','{"kind":"interval","ms":60000}','{}','{"kind":"skip-missed"}',1,1);
      INSERT INTO agent_task_run (id,task_id,agent_id,trigger,status,scheduled_at,created_at,updated_at)
      VALUES ('a','legacy','worker','schedule','completed',100,1,1), ('b','legacy','worker','manual','completed',100,1,1)
    `)
    applyMigrations(dbh.db, resolve('migrations/sqlite-drizzle'))
    const keep = dbh.db.select().from(agentTaskRunTable).orderBy(agentTaskRunTable.id).all()
    expect(
      keep.map(({ id, planRevision, scheduledAt, status }) => ({ id, planRevision, scheduledAt, status }))
    ).toEqual([
      { id: 'a', planRevision: null, scheduledAt: 100, status: 'completed' },
      { id: 'b', planRevision: null, scheduledAt: 100, status: 'completed' }
    ])
    const record = (id: string, planRevision: number, operationId?: string) =>
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id,
          taskId: 'legacy',
          agentId: 'worker',
          trigger: operationId ? 'manual' : 'schedule',
          scheduledAt: 100,
          status: 'queued',
          planRevision,
          operationId,
          operationKind: operationId ? 'manual' : undefined
        })
        .run()
    record('c', 1)
    expect(() => record('d', 1)).toThrow()
    record('e', 2)
    record('f', 2, 'manual-a')
    record('g', 2, 'manual-b')
    expect(() => record('h', 3, 'manual-a')).toThrow()
    expect(dbh.sqlite.pragma('foreign_key_check')).toEqual([])
    expect(dbh.sqlite.pragma('integrity_check', { simple: true })).toBe('ok')
  })
})
