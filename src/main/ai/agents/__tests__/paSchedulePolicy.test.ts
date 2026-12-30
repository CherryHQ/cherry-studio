import { mkdir, mkdtemp, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { seedSessionRoot, setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTargetModel, seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceExport } from '@test-mocks/main/CacheService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentChannelTaskTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { jobTable } from '@data/db/schemas/job'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskRunService as runs } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { dispatchWork } from '@main/ai/agentSession/coordinatorDispatch'
import { onCoordinatorEvent } from '@main/ai/agentSession/coordinatorEvents'
import { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { JobManager } from '@main/core/job/JobManager'
import { JOB_PROGRESS_KEY_PREFIX, JOB_STATE_KEY_PREFIX } from '@main/core/job/types'
import { BaseService, Emitter } from '@main/core/lifecycle'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import { type PlanInput, readPaPlan } from '@shared/data/api/schemas/paSchedules'

import { AgentJobsService } from '../AgentJobsService'
import { agentTaskJobHandler } from '../agentTaskJobHandler'
import { eligibleScheduledRunTx, registerDueForScheduleTarget } from '../paScheduleAdmission'
import { applyPaPlanChange } from '../paScheduleManagement'
import { toPlanCard } from '../paSchedulePlans'
import { reconcilePaHandoffs } from '../paScheduleRecovery'
import { settleReadyPaReminder } from '../paScheduleSettlement'

const AGENT_ID = 'fixed-executor'

describe('Personal Assistant schedule policy', () => {
  const dbh = setupTestDatabase()
  let service: AgentJobsService
  let scheduler: SchedulerService
  let manager: JobManager
  let host: ReturnType<typeof seedCoordinatorTurn>

  beforeEach(async () => {
    BaseService.resetInstances()
    scheduler = new SchedulerService()
    manager = new JobManager()
    service = new AgentJobsService()
    MockApplicationUtils.setService('SchedulerService', scheduler)
    MockApplicationUtils.setService('JobManager', manager)
    MockApplicationUtils.setService('AgentJobsService', service)
    await scheduler._doInit()
    await manager._doInit()
    host = seedCoordinatorTurn(dbh.db)
    dbh.db
      .insert(agentTable)
      .values({
        id: AGENT_ID,
        model: seedCoordinatorTargetModel(dbh.db),
        type: 'pi-durable',
        name: 'Fixed executor',
        instructions: '',
        orderKey: AGENT_ID
      })
      .run()
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    await manager._doStop()
    await scheduler._doStop()
    vi.restoreAllMocks()
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  it('keeps a new plan out of storage while writes are paused and accepts it after release', () => {
    const request = host.next('paused-plan', 'Prepare the weekly report.')
    const stream = { isWriteQuiesced: true }
    MockApplicationUtils.setService('AiStreamManager', stream)
    expect(() => service.savePlan(request, planInput())).toThrow(expect.objectContaining({ code: 'RESOURCE_LOCKED' }))
    expect(jobScheduleService.listAll()).toEqual([])

    stream.isWriteQuiesced = false
    const saved = service.savePlan(request, planInput())
    expect(service.listPaPlans()).toMatchObject([{ id: saved.id, state: 'active' }])
    expect(scheduler.has('schedule:' + saved.id)).toBe(true)
  })

  it('creates the project and its binding only with the accepted plan', async () => {
    const request = host.next('first-project-plan', 'Prepare the weekly report.')
    const { id: workspaceId } = agentWorkspaceService.findOrCreateByPath('/tmp/first-project-plan')
    const input: PlanInput = { ...planInput(), owner: 'project', workspaceId, execution: 'coordinate' }
    const before = dbh.db.select().from(agentSessionTable).all()
    expect(() => service.savePlan(request, { ...input, trigger: { kind: 'cron', expr: 'bad cron' } })).toThrow(
      /invalid trigger/i
    )
    expect(pa.listProjects()).toEqual([])
    expect(dbh.db.select().from(agentSessionTable).all()).toEqual(before)
    await agentWorkspaceService.withWorkspaceDeletion(workspaceId, async () => {
      expect(() => service.savePlan(request, input)).toThrow(expect.objectContaining({ code: 'RESOURCE_LOCKED' }))
    })
    const card = service.savePlan(request, input)
    const binding = pa.getScopeBindingTx(dbh.db, workspaceId)
    expect(binding).toBeDefined()
    expect(readPaPlan(jobScheduleService.getById(card.id)!.metadata)).toMatchObject({
      ownerSessionId: binding!.mainSessionId,
      targetSessionId: binding!.mainSessionId,
      workspaceId
    })
    expect(service.savePlan(request, input).id).toEqual(card.id)
    await agentWorkspaceService.withWorkspaceDeletion(workspaceId, async () => {
      expect(() =>
        service.savePlan(request, { ...input, item: 2, target: { kind: 'coordinator', workspaceId } })
      ).toThrow(expect.objectContaining({ code: 'RESOURCE_LOCKED' }))
    })
    expect(jobScheduleService.listAll()).toHaveLength(1)
    expect(pa.listProjects()).toHaveLength(1)
  })

  it('rejects an invalid calendar before persistence and arms only the accepted plan', () => {
    const request = host.next('calendar', 'Prepare the weekly report.')
    const weekly = { ...planInput(), trigger: { kind: 'cron' as const, expr: '0 9 * * 5' } }
    expect(() => service.savePlan(request, { ...weekly, trigger: { kind: 'cron', expr: 'not a calendar' } })).toThrow(
      /invalid trigger/i
    )
    expect(jobScheduleService.listAll()).toEqual([])
    const accepted = service.savePlan(request, weekly)
    expect(accepted.trigger).toMatchObject({ kind: 'cron', timezone: 'Asia/Shanghai' })
    expect(scheduler.has('schedule:' + accepted.id)).toBe(true)
    expect(jobScheduleService.listAll().map((row) => row.id)).toEqual([accepted.id])
    expect(scheduler.getNextRun('schedule:' + accepted.id)?.toISOString()).toEqual(accepted.nextRun)
  })

  function editInstruction(id: string, expectedRevision: number) {
    return applyPaPlanChange(
      { id, expectedRevision, action: 'edit', patch: { instruction: 'Prepare the monthly report.' } },
      () => true
    )
  }

  function planInput(): PlanInput {
    return {
      owner: 'global',
      execution: 'remind',
      awareness: 'lookup',
      delivery: 'always',
      instruction: 'Prepare the weekly report.',
      timezone: 'Asia/Shanghai',
      trigger: { kind: 'once', at: Date.now() + 86_400_000 }
    }
  }

  describe('managed schedule handoff', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    function schedule(name: string, execution: 'remind' | 'coordinate' = 'coordinate') {
      return service.savePlan(host.next(name, 'Prepare the weekly report.'), {
        ...planInput(),
        execution,
        trigger: { kind: 'interval', ms: 60_000 }
      })
    }

    function history(taskId: string) {
      return dbh.db
        .select()
        .from(agentTaskRunTable)
        .where(eq(agentTaskRunTable.taskId, taskId))
        .orderBy(agentTaskRunTable.scheduledAt)
        .all()
    }

    it.each(['empty', 'ordinary', 'managed'])(
      'does not revisit %s schedules on idle minute boundaries',
      async (kind) => {
        vi.setSystemTime(new Date('2026-12-14T08:15:00Z'))
        await service._doAllReady()
        if (kind === 'managed') service.savePlan(host.next('future', 'Prepare the weekly report.'), planInput())
        if (kind === 'ordinary') {
          service.createTask(AGENT_ID, {
            name: 'standard',
            prompt: 'Prepare a report',
            trigger: { kind: 'interval', ms: 3_600_000 },
            workspace: { type: 'system' },
            timeoutMinutes: 5
          })
        }
        const reads = vi.spyOn(dbh.db, 'select')
        const events = vi.fn()
        const subscription = onCoordinatorEvent(events)
        try {
          await vi.advanceTimersByTimeAsync(180_000)
          expect(reads).not.toHaveBeenCalled()
          expect(events).not.toHaveBeenCalled()
        } finally {
          subscription.dispose()
          reads.mockRestore()
        }
      }
    )

    it('leaves the schedule cursor and audit untouched until every backup hold is released', async () => {
      await service._doAllReady()
      const plan = schedule('backup', 'remind')
      const due = Date.parse(plan.nextRun!)
      const first = manager.pause('backup')
      const second = manager.pause('restore')
      try {
        await vi.advanceTimersByTimeAsync(125_000)
        first.dispose()
        expect(history(plan.id)).toEqual([])
        expect(jobScheduleService.getById(plan.id)?.nextRun).toBe(plan.nextRun)
        expect(dbh.db.select().from(jobTable).where(eq(jobTable.scheduleId, plan.id)).all()).toEqual([])
        expect(() => schedule('held-write')).toThrow('temporarily paused')
      } finally {
        first.dispose()
        second.dispose()
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(history(plan.id)).toMatchObject([{ status: 'missed', missedCount: 2, jobId: null }])
      expect(scheduler.getNextRun('schedule:' + plan.id)?.getTime()).toBe(due + 120_000)
    })

    it('restores a future timer on release after a wake during backup without waiting for the next scan', async () => {
      const suspend = new Emitter<void>()
      const resume = new Emitter<void>()
      MockApplicationUtils.setService('PowerService', { onSuspend: suspend.event, onResume: resume.event })
      await service._doAllReady()
      const plan = schedule('wake-during-backup', 'remind')
      const hold = manager.pause('backup')
      try {
        suspend.fire()
        await vi.advanceTimersByTimeAsync(55_000)
        resume.fire()
        expect(manager.isOwnedScheduleArmed(plan.id)).toBe(false)
      } finally {
        hold.dispose()
        suspend.dispose()
        resume.dispose()
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(scheduler.getNextRun('schedule:' + plan.id)?.toISOString()).toBe(plan.nextRun)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(history(plan.id)).toMatchObject([
        { scheduledAt: Date.parse(plan.nextRun!), handoffAt: expect.any(Number) }
      ])
    })

    it.each(['startup', 'wake'])(
      'recovers an interrupted %s schedule lookup without replaying reminders',
      async (path) => {
        const plan = schedule('restore-after-read-fault', 'remind')
        if (path === 'startup') {
          application.get('SchedulerService').unregister('schedule:' + plan.id)
          await manager._doAllReady()
        } else {
          manager.setOwnedSchedulePowerSuspended(true)
        }
        const list = vi.spyOn(jobScheduleService, 'listEnabled').mockImplementationOnce(() => {
          throw new Error('schedule database unavailable')
        })
        if (path === 'startup') {
          await vi.advanceTimersByTimeAsync(60_000)
        } else {
          manager.setOwnedSchedulePowerSuspended(false)
        }
        await vi.advanceTimersByTimeAsync(60_001)
        expect(list).toHaveBeenCalledTimes(2)
        expect(history(plan.id).filter((run) => run.jobId)).toHaveLength(1)
      }
    )

    it('keeps a newly armed reminder when delayed discovery runs just after its deadline', async () => {
      manager.setOwnedSchedulePowerSuspended(true)
      vi.spyOn(jobScheduleService, 'listEnabled').mockImplementationOnce(() => {
        throw new Error('temporary read failure')
      })
      manager.setOwnedSchedulePowerSuspended(false)
      const at = Date.now() + 60_000
      const plan = service.savePlan(host.next('new-reminder', 'Remind me in a minute.'), {
        ...planInput(),
        trigger: { kind: 'once', at }
      })
      // Both timeouts are ready. The earlier lookup retry sees a slightly late wall clock.
      vi.setSystemTime(Date.now() + 3)
      await vi.advanceTimersByTimeAsync(60_001)
      expect(history(plan.id)).toMatchObject([{ scheduledAt: at, handoffAt: expect.any(Number) }])
    })

    async function rollBackFire(taskId: string) {
      dbh.sqlite.function('is_affected_plan', (id: unknown) => Number(id === taskId))
      dbh.sqlite.exec(`CREATE TEMP TRIGGER reject_registration BEFORE INSERT ON agent_task_run
        WHEN is_affected_plan(NEW.task_id) BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`)
      try {
        await vi.advanceTimersByTimeAsync(60_000)
      } finally {
        dbh.sqlite.exec('DROP TRIGGER reject_registration')
      }
    }

    it.each(['plan', 'paused', 'archived'] as const)(
      'keeps a rolled-back fire separate from a subsequent %s suspension',
      async (kind) => {
        const { id: workspaceId } = agentWorkspaceService.findOrCreateByPath('/tmp/pa-suspension')
        pa.enableProject({ workspaceId })
        pa.ensureProjectCoordinator(workspaceId)
        const plan = service.savePlan(host.next('pause', 'Prepare the weekly report.'), {
          ...planInput(),
          execution: 'coordinate',
          trigger: { kind: 'interval', ms: 60_000 },
          target: { kind: 'coordinator', workspaceId }
        })
        const due = Date.parse(plan.nextRun!)
        await rollBackFire(plan.id)
        expect(history(plan.id)).toEqual([])
        const change = (action: 'pause' | 'resume') => {
          if (kind === 'plan') applyPaPlanChange({ id: plan.id, expectedRevision: 1, action }, () => true)
          else
            pa.updateProject(workspaceId, {
              expectedRevision: pa.resolveProject(workspaceId).revision,
              state: action === 'pause' ? kind : 'active'
            })
        }
        await vi.advanceTimersByTimeAsync(1000)
        change('pause')
        expect(scheduler.has('schedule:' + plan.id)).toBe(false)
        await vi.advanceTimersByTimeAsync(1000)
        change('resume')
        expect(history(plan.id)).toMatchObject([
          { status: 'missed', scheduledAt: due, reasonCode: null, missedCount: 1 }
        ])
        expect(scheduler.getNextRun('schedule:' + plan.id)?.getTime()).toBe(due + 60_000)
        change('pause')
        await vi.advanceTimersByTimeAsync(60_000)
        change('resume')
        expect(history(plan.id)).toMatchObject([
          { scheduledAt: due, reasonCode: null },
          { scheduledAt: due + 60_000, reasonCode: kind === 'plan' ? 'plan-paused' : 'project-' + kind, missedCount: 1 }
        ])
        expect(scheduler.getNextRun('schedule:' + plan.id)?.getTime()).toBe(due + 120_000)
      }
    )

    it('recovers a committed handoff before onSettled and admits its original run only once', async () => {
      const plan = schedule('recover-receipt')
      vi.spyOn(agentTaskJobHandler, 'onSettled').mockResolvedValueOnce(undefined)
      await vi.advanceTimersByTimeAsync(60_000)
      const [run] = history(plan.id)
      expect(jobService.getById(run.id)?.status).toBe('completed')
      expect(run.handoffAt).toEqual(expect.any(Number))
      await vi.advanceTimersByTimeAsync(1000)
      await service._doAllReady()
      reconcilePaHandoffs()
      const candidate = eligibleScheduledRunTx(dbh.db, host.sessionId)!.run
      expect(candidate).toMatchObject({ id: run.id, handoffAt: run.handoffAt })
      const claim = (id: string) =>
        dbh.db.transaction((tx) =>
          runs.claimManagedRunTx(
            tx,
            candidate,
            {
              userMessageId: 'input-' + id,
              assistantMessageId: 'reply-' + id
            },
            Date.now()
          )
        )
      expect(claim('first')).toBe(true)
      reconcilePaHandoffs()
      expect(claim('second')).toBe(false)
      expect(history(plan.id)).toMatchObject([
        { id: run.id, handoffAt: run.handoffAt, status: 'running', assistantMessageId: 'reply-first' }
      ])
    })

    it('recovers the next reminder after a rolled back timer fire without a separate plan sweep', async () => {
      await vi.advanceTimersByTimeAsync(5_000)
      const plan = schedule('recover', 'remind')
      const control = schedule('control', 'remind')
      const due = Date.parse(plan.nextRun!)
      await rollBackFire(plan.id)
      expect(history(plan.id)).toEqual([])
      expect(jobScheduleService.getById(plan.id)?.nextRun).toBe(plan.nextRun)
      expect(scheduler.has('schedule:' + plan.id)).toBe(false)
      expect(manager.isOwnedScheduleArmed(plan.id)).toBe(false)
      expect(manager.tryRegisterOwnedScheduleFireById(plan.id)).toBe(false)
      // A late retry must not cost the following full minute as well.
      vi.setSystemTime(Date.now() + 3)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(history(control.id)).toHaveLength(3)
      expect(history(plan.id)).toMatchObject([
        { scheduledAt: due, status: 'missed', missedCount: 1, reasonCode: null, jobId: null },
        { scheduledAt: due + 60_000, handoffAt: expect.any(Number) },
        { scheduledAt: due + 120_000, handoffAt: expect.any(Number) }
      ])
      expect(scheduler.getNextRun('schedule:' + plan.id)?.getTime()).toBe(due + 180_000)
    })

    it.each(['session', 'timer'])('holds a %s-discovered fire until its queue resumes', async (source) => {
      const plan = schedule('held')
      const hold = manager.suspendQueue('pa-plan:' + plan.id)
      const due = Date.parse(plan.nextRun!)
      try {
        if (source === 'timer') await vi.advanceTimersByTimeAsync(60_000)
        else vi.setSystemTime(due)
        await registerDueForScheduleTarget(host.sessionId)
        await vi.advanceTimersByTimeAsync(0)
        expect(history(plan.id)).toMatchObject([{ status: 'queued', scheduledAt: due, handoffAt: null }])
        expect(jobService.getById(history(plan.id)[0].id)?.status).toBe('pending')
        expect(eligibleScheduledRunTx(dbh.db, host.sessionId)).toBeNull()
      } finally {
        hold.dispose()
      }
      await vi.advanceTimersByTimeAsync(0)
      const [run] = history(plan.id)
      expect(jobService.getById(run.id)?.status).toBe('completed')
      expect(eligibleScheduledRunTx(dbh.db, host.sessionId)).toMatchObject({ run: { id: run.id }, readyAt: due })
    })

    it('keeps reminders and session-discovered work pending while another queue occupies the last slot', async () => {
      ;(manager as unknown as { globalMaxConcurrency: number }).globalMaxConcurrency = 1
      const release = Promise.withResolvers<void>()
      manager.registerHandler('occupied' as never, { recovery: 'abandon', execute: () => release.promise })
      const blocker = manager.enqueue('occupied' as never, {} as never)
      try {
        await vi.advanceTimersByTimeAsync(0)
        expect(jobService.getById(blocker.id)?.status).toBe('running')
        const work = schedule('work')
        const reminder = schedule('reminder', 'remind')
        const due = Date.parse(work.nextRun!)
        vi.setSystemTime(due)
        await registerDueForScheduleTarget(host.sessionId)
        expect(manager.tryRegisterOwnedScheduleFireById(reminder.id)).toBe(true)
        await vi.advanceTimersByTimeAsync(8_000)
        for (const plan of [work, reminder]) {
          expect(history(plan.id)).toMatchObject([{ status: 'queued', handoffAt: null }])
          expect(jobService.getById(history(plan.id)[0].id)?.status).toBe('pending')
        }
        expect(settleReadyPaReminder(host.sessionId)).toBe(false)
        expect(eligibleScheduledRunTx(dbh.db, host.sessionId)).toBeNull()
        release.resolve()
        await blocker.finished
        await vi.advanceTimersByTimeAsync(0)
        expect(eligibleScheduledRunTx(dbh.db, host.sessionId)).toMatchObject({
          run: { taskId: work.id },
          readyAt: due + 8_000
        })
        expect(settleReadyPaReminder(host.sessionId)).toBe(true)
        expect(settleReadyPaReminder(host.sessionId)).toBe(false)
      } finally {
        release.resolve()
      }
    })

    it.each(['transient', 'persistent', 'startup', 'sweep'])('reconciles a %s handoff write failure', async (mode) => {
      const plan = schedule('failure')
      let writes = 0
      dbh.sqlite.function('fail_handoff', () => Number(++writes === 1 || mode !== 'transient'))
      dbh.sqlite.exec(`CREATE TEMP TRIGGER reject_handoff BEFORE UPDATE OF handoff_at ON agent_task_run
        WHEN fail_handoff() BEGIN SELECT RAISE(ABORT, 'handoff unavailable'); END`)
      if (mode === 'startup' || mode === 'sweep')
        vi.spyOn(agentTaskJobHandler, 'onSettled').mockResolvedValueOnce(undefined)
      try {
        await vi.advanceTimersByTimeAsync(60_001)
      } finally {
        dbh.sqlite.exec('DROP TRIGGER reject_handoff')
      }
      const [run] = history(plan.id)
      expect(history(plan.id)).toHaveLength(1)
      if (mode === 'transient') {
        expect(jobService.getById(run.id)?.status).toBe('completed')
        expect(eligibleScheduledRunTx(dbh.db, host.sessionId)?.run.id).toBe(run.id)
      } else {
        expect(jobService.getById(run.id)?.status).toBe('failed')
        if (mode === 'startup' || mode === 'sweep') {
          expect(run.status).toBe('queued')
          if (mode === 'startup') await service._doAllReady()
          else reconcilePaHandoffs()
        }
        expect(history(plan.id)).toMatchObject([{ status: 'failed', reasonCode: 'handoff-failed', handoffAt: null }])
        expect(eligibleScheduledRunTx(dbh.db, host.sessionId)).toBeNull()
      }
      expect(writes).toBe(2)
    })

    it('misses only the fire without project authority and resumes after the binding returns', async () => {
      const { id: workspaceId } = agentWorkspaceService.findOrCreateByPath('/tmp/pa-temporary-binding')
      pa.enableProject({ workspaceId })
      const { mainSessionId } = pa.ensureProjectCoordinator(workspaceId)
      const plan = service.savePlan(host.next('temporary-binding', 'Prepare the weekly report.'), {
        ...planInput(),
        execution: 'coordinate',
        trigger: { kind: 'interval', ms: 120_000 },
        target: { kind: 'coordinator', workspaceId }
      })
      const due = Date.parse(plan.nextRun!)
      const setDeletedAt = (deletedAt: number | null) =>
        dbh.db.update(agentSessionTable).set({ deletedAt }).where(eq(agentSessionTable.id, mainSessionId)).run()

      setDeletedAt(Date.now())
      await vi.advanceTimersByTimeAsync(120_000)
      expect(history(plan.id)).toMatchObject([
        { scheduledAt: due, status: 'missed', reasonCode: 'authority-unavailable', missedCount: 1, jobId: null }
      ])
      expect(dbh.db.select().from(jobTable).where(eq(jobTable.scheduleId, plan.id)).all()).toEqual([])

      setDeletedAt(null)
      await vi.advanceTimersByTimeAsync(120_000)
      expect(history(plan.id)).toMatchObject([
        { scheduledAt: due, status: 'missed', jobId: null },
        { scheduledAt: due + 120_000, targetSessionId: mainSessionId, handoffAt: expect.any(Number) }
      ])
    })

    it('drains a long cron backlog automatically and hands off only the next future fire', async () => {
      const plan = service.savePlan(host.next('cron-backlog', 'Prepare the weekly report.'), {
        ...planInput(),
        trigger: { kind: 'cron', expr: '*/5 * * * *' }
      })
      const missed = 2050
      const next = Date.parse(plan.nextRun!) + missed * 300_000
      vi.setSystemTime(next - 180_000)
      manager.syncJobScheduleTimerById(plan.id)
      await vi.advanceTimersByTimeAsync(60_000)
      await vi.advanceTimersByTimeAsync(60_000)

      const audit = history(plan.id)
      expect(audit.every((run) => run.status === 'missed' && run.jobId === null)).toBe(true)
      expect(audit.reduce((sum, run) => sum + (run.missedCount ?? 0), 0)).toBe(missed)
      expect(dbh.db.select().from(jobTable).where(eq(jobTable.scheduleId, plan.id)).all()).toEqual([])
      await vi.advanceTimersByTimeAsync(60_000)
      expect(history(plan.id).slice(audit.length)).toMatchObject([{ scheduledAt: next, handoffAt: expect.any(Number) }])
    })

    it('keeps the completed local reminder when the handler loses its acknowledgement', async () => {
      const plan = schedule('lost-ack', 'remind')
      const execute = agentTaskJobHandler.execute
      let receipt: number | null = null
      vi.spyOn(agentTaskJobHandler, 'execute').mockImplementationOnce(async (ctx) => {
        await execute(ctx)
        receipt = history(plan.id)[0].handoffAt
        settleReadyPaReminder(host.sessionId)
        throw new Error('lost acknowledgement')
      })
      await vi.advanceTimersByTimeAsync(60_001)
      reconcilePaHandoffs()
      expect(receipt).toEqual(expect.any(Number))
      expect(history(plan.id)).toMatchObject([{ status: 'completed', handoffAt: receipt, report: 'pending' }])
      expect(jobService.getById(history(plan.id)[0].id)?.status).toBe('completed')
      expect(settleReadyPaReminder(host.sessionId)).toBe(false)
    })

    it('preserves the one receipt when the job fails after handoff and the session is still waiting', async () => {
      const plan = schedule('accepted')
      const execute = agentTaskJobHandler.execute
      const receipts: (number | null)[] = []
      vi.spyOn(agentTaskJobHandler, 'execute').mockImplementation(async (ctx) => {
        await execute(ctx)
        receipts.push(history(plan.id)[0].handoffAt)
        throw new Error('lost acknowledgement')
      })
      await vi.advanceTimersByTimeAsync(60_001)
      const [run] = history(plan.id)
      expect(jobService.getById(run.id)?.status).toBe('failed')
      expect(receipts).toEqual([expect.any(Number), receipts[0]])
      reconcilePaHandoffs()
      expect(history(plan.id)).toMatchObject([{ status: 'queued', handoffAt: receipts[0] }])
      expect(eligibleScheduledRunTx(dbh.db, host.sessionId)?.run.id).toBe(run.id)
    })

    it.each(['missing', 'mismatched', 'completed'])(
      'leaves a %s job without a matching handoff for inspection',
      async (state) => {
        const plan = schedule('unknown')
        const hold = manager.suspendQueue('pa-plan:' + plan.id)
        try {
          await vi.advanceTimersByTimeAsync(60_000)
          const [run] = history(plan.id)
          if (state === 'missing') dbh.db.delete(jobTable).where(eq(jobTable.id, run.id)).run()
          else {
            jobService.setTerminalTx(dbh.db, run.id, state === 'completed' ? 'completed' : 'failed', undefined, null)
            if (state === 'mismatched')
              dbh.db
                .update(jobTable)
                .set({ input: { paPlanId: 'other-plan' } })
                .where(eq(jobTable.id, run.id))
                .run()
          }
          reconcilePaHandoffs()
          expect(history(plan.id)).toMatchObject([{ id: run.id, status: 'queued', handoffAt: null }])
          expect(eligibleScheduledRunTx(dbh.db, host.sessionId)).toBeNull()
        } finally {
          hold.dispose()
        }
      }
    )

    it('settles cancellation only for an unaccepted run of the same job', async () => {
      const plan = schedule('cancel')
      const hold = manager.suspendQueue('pa-plan:' + plan.id)
      try {
        await vi.advanceTimersByTimeAsync(60_000)
        const [run] = history(plan.id)
        await manager.cancel(run.id)
        expect(jobService.getById(run.id)?.status).toBe('cancelled')
        expect(history(plan.id)).toMatchObject([{ status: 'cancelled', handoffAt: null }])
      } finally {
        hold.dispose()
      }
    })
  })

  it('rejects a fixed reminder that would need a model to evaluate a condition', () => {
    const input = host.next('reminder-condition', 'Prepare the weekly report. Tell me only about new risks.')
    expect(() =>
      service.savePlan(input, { ...planInput(), delivery: 'conditional', condition: 'Tell me only about new risks.' })
    ).toThrow()
    expect(jobScheduleService.listAll()).toEqual([])
  })

  it('blocks a fixed work plan when a checkout is replaced in place', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'pa-plan-checkout-')))
    try {
      const workspaceId = agentWorkspaceService.findOrCreateByPath(root).id
      const checkout = join(root, 'checkout')
      await mkdir(checkout)
      dbh.db
        .insert(agentWorkspaceEnvironmentTable)
        .values({
          id: 'selected',
          workspaceId,
          name: 'Checkout',
          path: checkout,
          pluginId: 'builtin.vcs',
          provisionerId: 'worktree'
        })
        .run()
      const input = host.next('prepare-checkout', 'Prepare the weekly report.')
      const work = await dispatchWork(input, {
        target_agent_id: AGENT_ID,
        message: 'Prepare the weekly report.',
        workspace_id: workspaceId,
        environment: 'selected'
      })
      const save = host.next('scheduled-checkout', 'Prepare the weekly report.')
      const request: PlanInput = { ...planInput(), execution: 'work', target: { kind: 'work', ref: work.workRef } }
      const accepted = service.savePlan(save, request)
      expect(accepted.state).toBe('active')
      await rename(checkout, join(root, 'first'))
      await mkdir(checkout)
      const snapshot = jobScheduleService.getById(accepted.id)!
      expect(toPlanCard(dbh.db, snapshot, readPaPlan(snapshot.metadata)!).state).toBe('blocked')
      expect(() => editInstruction(accepted.id, accepted.revision)).toThrow(
        expect.objectContaining({ code: 'RESOURCE_LOCKED' })
      )
      expect(jobScheduleService.getById(accepted.id)).toEqual(snapshot)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('never retries an ordinary agent prompt after an ambiguous execution failure', async () => {
    const attempt = vi.spyOn(agentTaskJobHandler, 'execute').mockRejectedValue(new Error('unknown model outcome'))
    const job = manager.enqueue('agent.task', {
      agentId: AGENT_ID,
      prompt: 'Normal',
      timeoutMinutes: 5,
      reuseRevision: 0
    })
    expect((await job.finished).status).toBe('failed')
    expect(attempt).toHaveBeenCalledTimes(1)
  })

  it('keeps plan jobs and progress out of shared window caches without hiding ordinary jobs', async () => {
    vi.spyOn(agentTaskJobHandler, 'execute').mockImplementation(async (ctx) => {
      ctx.reportProgress(50, 'private result')
      return {}
    })
    const cache = MockMainCacheServiceExport.cacheService.setShared
    const accepted = application
      .get('DbService')
      .withWriteTx((tx) => manager.enqueueTx(tx, 'agent.task', { paPlanId: 'internal-plan' }))
    const other = manager.enqueue('agent.task', {
      agentId: AGENT_ID,
      prompt: 'Normal',
      timeoutMinutes: 5,
      reuseRevision: 0
    })
    const results = await Promise.all([accepted.finished, other.finished])
    expect(results.map((r) => r.status)).toEqual(['completed', 'completed'])
    const keys = cache.mock.calls.map(([name]) => name)
    for (const prefix of [JOB_STATE_KEY_PREFIX, JOB_PROGRESS_KEY_PREFIX]) {
      expect(keys).toContain(prefix + other.id)
      expect(keys).not.toContain(prefix + accepted.id)
    }
  })

  it('allows direct scheduling in an active unbound project without creating its coordinator', async () => {
    const { id } = agentWorkspaceService.findOrCreateByPath('/tmp/direct-plan')
    pa.enableProject({ workspaceId: id })
    const prompt = 'Prepare the weekly report.'
    const work = await dispatchWork(host.next('direct', prompt), {
      message: prompt,
      target_agent_id: AGENT_ID,
      workspace_id: id
    })
    const accepted = service.savePlan(host.next('run-direct', prompt), {
      ...planInput(),
      execution: 'work',
      target: { kind: 'work', ref: work.workRef }
    })
    expect(accepted).toMatchObject({ state: 'active', owner: 'global', target: { ref: work.workRef } })
    expect(pa.listProjects()).toMatchObject([{ workspaceId: id, binding: 'unbound' }])
    pa.updateProject(id, { expectedRevision: 1, state: 'paused' })
    const schedule = jobScheduleService.getById(accepted.id)!
    expect(toPlanCard(dbh.db, schedule, readPaPlan(schedule.metadata)!).state).not.toBe('active')
  })

  it.each(['accepted', 'completed'])(
    'rejects the wrong branch for %s work before and after plan creation',
    async (status) => {
      const prompt = 'Prepare the weekly report.'
      const work = await dispatchWork(host.next('assigned', prompt), {
        message: prompt,
        target_agent_id: AGENT_ID
      })
      const { sessionId, deliveryId } = work
      let anchor = deliveryId
      if (status === 'completed') {
        const reply = messages.saveMessage({
          sessionId,
          parentId: deliveryId,
          message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Done' }] } }
        })
        messages.linkReply(sessionId, [deliveryId], reply.id)
        dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, deliveryId, reply.id))
        messages.finalizeSessionDelivery({
          requestSessionId: sessionId,
          requestMessageId: deliveryId,
          assistantMessageId: reply.id,
          outcome: 'success'
        })
        anchor = reply.id
      }
      const other = messages.saveMessage({
        sessionId,
        parentId: seedSessionRoot(dbh.db, sessionId),
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Other' }] } }
      })
      const choose = (id: string) =>
        dbh.db.update(agentSessionTable).set({ activeNodeId: id }).where(eq(agentSessionTable.id, sessionId)).run()
      const caller = host.next('bind', prompt)
      const params: PlanInput = { ...planInput(), execution: 'work', target: { kind: 'work', ref: work.workRef } }
      choose(other.id)
      expect(() => service.savePlan(caller, params)).toThrow()
      expect(jobScheduleService.listAll()).toEqual([])
      choose(anchor)
      const receipt = service.savePlan(caller, params)
      expect(receipt.state).toBe('active')
      choose(other.id)
      const current = jobScheduleService.getById(receipt.id)!
      expect(toPlanCard(dbh.db, current, readPaPlan(current.metadata)!).state).toBe('blocked')
    }
  )

  it.each(['owner', 'target'])('checks the original %s work version when retrying plan creation', async (role) => {
    const { sessionId, deliveryId, workRef } = await dispatchWork(host.next('work-for-plan'), {
      target_agent_id: AGENT_ID,
      message: 'Draft a report'
    })
    const reply = messages.saveMessage({
      sessionId,
      parentId: deliveryId,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Draft ready' }] } }
    })
    messages.linkReply(sessionId, [deliveryId], reply.id)
    dbh.db.transaction((tx) => messages.claimSessionDeliveryTx(tx, sessionId, deliveryId, reply.id))
    messages.finalizeSessionDelivery({
      requestSessionId: sessionId,
      requestMessageId: deliveryId,
      assistantMessageId: reply.id,
      outcome: 'success'
    })
    const origin = host.next('plan-and-revise', 'Schedule a follow-up, then revise this report.')
    const tool = createCoordinatorTools().find((t) => t.name === 'cron')!
    const base = planInput()
    const create = (revision: number, item = 1) =>
      tool.execute(
        origin,
        {
          action: 'add',
          ...base,
          item,
          ...(role === 'owner'
            ? { owner: 'work', owner_work_id: workRef, owner_work_revision: revision }
            : { execution: 'work', target: { kind: 'work', work_id: workRef, expected_revision: revision } })
        },
        new AbortController().signal
      )
    expect((await create(2)).isError).toBe(true)
    expect(jobScheduleService.listAll()).toHaveLength(0)
    const accepted = await create(1)
    expect(accepted.isError, accepted.output).toBeFalsy()
    const next = await dispatchWork(origin, { message: 'Revise the draft', workRef, expectedRevision: 1 })
    expect(next.revision).toBe(2)
    const retry = await create(1)
    expect(retry.isError, retry.output).toBeFalsy()
    expect(JSON.parse(retry.output).plan_id).toBe(JSON.parse(accepted.output).plan_id)
    expect((await create(2)).isError).toBe(true)
    expect((await create(1, 2)).isError).toBe(true)
    expect(jobScheduleService.listAll()).toHaveLength(1)
  })

  it('suspends a work-owned reminder when its ordinary workspace later becomes a paused project', async () => {
    const request = host.next('before-project', 'Prepare the weekly report.')
    const { id } = agentWorkspaceService.findOrCreateByPath('/tmp/pa-reminder-before-project')
    const work = await dispatchWork(request, {
      target_agent_id: AGENT_ID,
      workspace_id: id,
      message: 'Prepare the weekly report.'
    })
    const plan = service.savePlan(request, { ...planInput(), owner: 'work', ownerWorkRef: work.workRef })
    expect(pa.listProjects()).toEqual([])
    const timer = 'schedule:' + plan.id
    expect(scheduler.has(timer)).toBe(true)
    pa.updateProject(id, { expectedRevision: 0, instructions: 'Use the current release.' })
    pa.updateProject(id, { expectedRevision: 1, state: 'paused' })
    expect(scheduler.has(timer)).toBe(false)
    expect(service.listPaPlans()).toMatchObject([{ id: plan.id, state: 'paused' }])
    pa.updateProject(id, { expectedRevision: 2, state: 'active' })
    expect(scheduler.has(timer)).toBe(true)
    expect(service.listPaPlans()).toMatchObject([{ id: plan.id, state: 'active' }])
    expect(pa.resolveProject(id).binding).toBe('unbound')
  })

  it('binds three plan owners and keeps fixed execution separate from a shared report destination', async () => {
    const request = host.next('two-work-items', 'Prepare the weekly report.')
    const first = await dispatchWork(request, {
      target_agent_id: AGENT_ID,
      message: 'Prepare the weekly report.'
    })
    const second = await dispatchWork(request, {
      target_agent_id: AGENT_ID,
      message: 'Prepare the weekly report.',
      title: 'Independent weekly report'
    })
    const input: PlanInput = {
      ...planInput(),
      execution: 'work',
      target: { kind: 'work', ref: first.workRef }
    }
    const global = service.savePlan(request, input)
    const work = service.savePlan(request, {
      ...input,
      item: 2,
      owner: 'work',
      ownerWorkRef: second.workRef,
      target: { kind: 'work', ref: second.workRef }
    })
    expect(service.savePlan(request, input).id).toBe(global.id)
    expect(() => service.savePlan(request, { ...input, target: { kind: 'work', ref: second.workRef } })).toThrow()
    expect(() => service.savePlan(request, { ...input, item: 3 })).toThrow()
    expect(() => editInstruction(global.id, 2)).toThrow(expect.objectContaining({ code: 'CONFLICT' }))
    expect(
      [global, work].map(({ id }) => readPaPlan(jobScheduleService.getById(id)!.metadata)?.reportSessionId)
    ).toEqual([host.sessionId, host.sessionId])
    expect(dbh.db.select().from(agentTaskConversationTable).all()).toEqual([])

    const ws = agentWorkspaceService.findOrCreateByPath('/tmp/pa-plan-project')
    const foreign = agentWorkspaceService.findOrCreateByPath('/tmp/pa-plan-foreign')
    pa.enableProject({ workspaceId: ws.id })
    pa.enableProject({ workspaceId: foreign.id })
    const local = pa.ensureProjectCoordinator(ws.id)
    pa.ensureProjectCoordinator(foreign.id)
    const scoped = host.next('project-plan', 'Prepare the weekly report.')
    publications.recordInputTx(dbh.db, host.sessionId, scoped.sourceRef, undefined, ws.id)
    const params: PlanInput = { ...planInput(), owner: 'project', workspaceId: ws.id, execution: 'coordinate' }
    const card = service.savePlan(scoped, params)
    expect([global.owner, card.owner, work.owner]).toEqual(['global', 'project', 'work'])
    expect(readPaPlan(jobScheduleService.getById(card.id)!.metadata)?.targetSessionId).toBe(local.mainSessionId)
    const delegated = service.savePlan(scoped, { ...params, item: 3, target: { kind: 'coordinator' } })
    expect(readPaPlan(jobScheduleService.getById(delegated.id)!.metadata)).toMatchObject({
      ownerSessionId: local.mainSessionId,
      workspaceId: ws.id,
      targetSessionId: host.sessionId,
      reportSessionId: host.sessionId
    })
    expect(() =>
      service.savePlan(scoped, { ...params, item: 4, target: { kind: 'coordinator', workspaceId: foreign.id } })
    ).toThrow()
    expect(() => service.savePlan(scoped, { ...params, item: 2, workspaceId: foreign.id })).toThrow()

    const sessionIds = () => dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable).all()
    dbh.db
      .update(agentSessionTable)
      .set({ deletedAt: Date.now() })
      .where(eq(agentSessionTable.id, local.mainSessionId))
      .run()
    const before = sessionIds()
    expect(() => service.savePlan(scoped, { ...params, item: 2 })).toThrow()
    expect(sessionIds()).toEqual(before)
    expect(
      dbh.db.select().from(agentChannelTaskTable).where(eq(agentChannelTaskTable.taskId, global.id)).all()
    ).toEqual([])
    expect(service.updateTask(AGENT_ID, global.id, { prompt: 'ordinary edit' })).toBeNull()
    expect(service.resumeTask(AGENT_ID, global.id)).toBeNull()
    await expect(service.pauseTask(AGENT_ID, global.id)).resolves.toBeNull()
    await expect(service.runTask(AGENT_ID, global.id)).resolves.toBe(false)
    await expect(service.deleteTask(AGENT_ID, global.id)).resolves.toBe(false)
  })

  it('keeps ordinary and PA fixed bindings exclusive without changing an ordinary conversation', () => {
    const caller = host.next('linked-plan', 'Prepare the weekly report.')
    const ordinarySession = () =>
      agentSessionService.create({ agentId: AGENT_ID, name: 'Ordinary', workspace: { type: 'system' } })
    const a = ordinarySession()
    const b = ordinarySession()
    const make = (ref: string): PlanInput => ({ ...planInput(), execution: 'work', target: { kind: 'session', ref } })
    const managed = service.savePlan(caller, make(a.id))
    const ordinary = service.createTask(AGENT_ID, {
      name: 'standard',
      prompt: 'Prepare a report',
      trigger: { kind: 'interval', ms: 60_000 },
      workspace: { type: 'system' },
      timeoutMinutes: 5,
      reuseSession: true
    })
    const bind = (sessionId: string) =>
      service.bindTaskSessionReuse({
        scheduleId: ordinary.id,
        sessionId,
        agentId: AGENT_ID,
        workspace: { type: 'system' },
        reuseRevision: 0
      })
    expect(() =>
      service.createTask(AGENT_ID, {
        name: 'Cannot take a reserved conversation',
        prompt: 'Prepare a report',
        trigger: { kind: 'interval', ms: 60_000 },
        workspace: { type: 'system' },
        timeoutMinutes: 5,
        reuseSession: true,
        reuseSessionId: a.id
      })
    ).toThrow('Conversation not found')
    expect(bind(a.id)).toBe(false)
    expect(bind(b.id)).toBe(true)
    expect(() => service.savePlan(caller, { ...make(b.id), item: 2 })).toThrow()
    expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, a.id)).get()).toMatchObject({
      purpose: 'ordinary',
      taskId: null
    })
    expect(dbh.db.select().from(agentTaskConversationTable).all()).toMatchObject([
      { taskId: ordinary.id, sessionId: b.id, isBound: true }
    ])
    dbh.db.update(agentSessionTable).set({ deletedAt: Date.now() }).where(eq(agentSessionTable.id, a.id)).run()
    expect(() => editInstruction(managed.id, managed.revision)).toThrow(
      expect.objectContaining({ code: 'RESOURCE_LOCKED' })
    )
  })
})
