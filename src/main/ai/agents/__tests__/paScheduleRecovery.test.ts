import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { agentWorkspaceHandlers } from '@data/api/handlers/agentWorkspaces'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { jobTable } from '@data/db/schemas/job'
import type { DbOrTx } from '@data/db/types'
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { assertWorkspacePlanTargetsTx, retireWorkspacePlansTx } from '@data/services/assistantWorkspacePlans'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { BaseService } from '@main/core/lifecycle/BaseService'
import type { TimeTrigger } from '@shared/data/api/schemas/jobs'
import type { PaPlan } from '@shared/data/api/schemas/paSchedules'

import { AgentJobsService } from '../AgentJobsService'
import { changePaScheduleTx, expireUnacceptedOnceTx, recoverPaSchedule } from '../paScheduleRecovery'
import { registerRunTx } from '../paScheduleRuns'

describe('managed schedule recovery', () => {
  const dbh = setupTestDatabase()
  const friday = Date.parse('2026-12-11T01:00:00Z')
  const saturday = Date.parse('2026-12-12T01:00:00Z')
  const saturdayNoon = Date.parse('2026-12-12T04:00:00Z')
  const monday = Date.parse('2026-12-14T01:00:00Z')
  const reopened = monday - 5 * 60_000

  afterEach(() => {
    vi.restoreAllMocks()
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  function managedFixture() {
    BaseService.resetInstances()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(friday)
    MockApplicationUtils.setService('JobManager', {
      isOwnedScheduleArmed: () => false,
      syncJobScheduleTimerById: () => {},
      enqueueTx: (tx: DbOrTx, type: string, input: unknown, options: { scheduleId: string; scheduledAt: number }) => {
        const job = jobService.createTx(tx, {
          type,
          input,
          scheduleId: options.scheduleId,
          scheduledAt: options.scheduledAt,
          status: 'pending',
          queue: 'test-pa',
          createdAt: Date.now()
        })
        return { id: job.id, snapshot: job }
      }
    })
    MockApplicationUtils.setService('AgentJobsService', new AgentJobsService())
    const global = pa.ensureGlobal()
    const { id: workspaceId } = agentWorkspaceService.findOrCreateByPath('/tmp/pa-weekend-test')
    pa.enableProject({ workspaceId })
    const local = pa.ensureProjectCoordinator(workspaceId)
    const make = (name: string, trigger: TimeTrigger, nextRun: number) => {
      const plan: PaPlan = {
        revision: 1,
        operationKey: name,
        intentDigest: name,
        originSessionId: global.mainSessionId,
        originSourceRef: 'test-source',
        owner: 'global',
        ownerSessionId: global.mainSessionId,
        reportSessionId: global.mainSessionId,
        targetAuthoritySessionId: global.mainSessionId,
        targetSessionId: local.mainSessionId,
        targetAgentId: local.agentId,
        targetWorkspaceId: workspaceId,
        execution: 'coordinate',
        awareness: 'lookup',
        delivery: 'silent',
        instruction: name,
        timezone: 'Asia/Shanghai',
        observeOnCreate: false,
        sources: []
      }
      const task = jobScheduleService.create({
        name,
        trigger,
        type: 'agent.task',
        catchUpPolicy: { kind: 'skip-missed' },
        jobInputTemplate: { paPlanId: name },
        metadata: { paPlan: plan }
      })
      jobScheduleService.setNextRun(task.id, nextRun)
      return { ...task, plan }
    }
    const state = (next: 'active' | 'paused' | 'archived') =>
      pa.updateProject(workspaceId, {
        expectedRevision: pa.resolveProject(workspaceId).revision,
        state: next
      })
    const find = (id: string) => jobScheduleService.getById(id)!
    const audit = (id: string) => dbh.db.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.taskId, id)).all()
    return { clock, local, make, state, find, audit, workspaceId }
  }

  it('shows the schedules affected by deleting a workspace, excluding previously removed plans', async () => {
    const { make, workspaceId } = managedFixture()
    const once = { kind: 'once', at: saturday } as const
    make('targets this project', once, saturday)
    const removed = make('removed', once, saturday)
    dbh.db.transaction((tx) =>
      changePaScheduleTx(tx, { id: removed.id, expectedRevision: 1, action: 'remove' }, () => true, friday)
    )
    await expect(
      agentWorkspaceHandlers['/agent-workspaces/:workspaceId/references'].GET({ params: { workspaceId } })
    ).resolves.toMatchObject({ personalAssistant: { hasProject: true, workCount: 0, planCount: 1 } })
  })

  it('does not cancel a running global turn when deleting its project, and closes only affected runs after drain', () => {
    const { make, workspaceId, find, audit, local } = managedFixture()
    const global = pa.ensureGlobal()
    const trigger = { kind: 'once', at: saturday } as const
    const localPlan = make('work-owned reminder', trigger, saturday)
    const globalPlan = make('coordinate on global', trigger, saturday)
    const other = make('unrelated', trigger, saturday)
    const update = (id: string, plan: PaPlan) => jobScheduleService.setMetadataTx(dbh.db, id, { paPlan: plan })
    update(localPlan.id, {
      ...localPlan.plan,
      owner: 'work',
      ownerSessionId: local.mainSessionId,
      execution: 'remind',
      targetSessionId: undefined,
      targetWorkspaceId: undefined,
      targetAgentId: undefined
    })
    update(globalPlan.id, {
      ...globalPlan.plan,
      owner: 'project',
      workspaceId,
      ownerSessionId: local.mainSessionId,
      targetWorkspaceId: undefined,
      targetSessionId: global.mainSessionId,
      targetAgentId: global.agentId
    })
    update(other.id, {
      ...other.plan,
      targetWorkspaceId: undefined,
      targetSessionId: global.mainSessionId,
      targetAgentId: global.agentId
    })
    dbh.db
      .insert(agentTaskRunTable)
      .values([
        {
          id: 'future',
          taskId: localPlan.id,
          agentId: global.agentId,
          trigger: 'schedule',
          status: 'queued',
          scheduledAt: saturday,
          planRevision: 1,
          targetSessionId: global.mainSessionId
        },
        {
          id: 'busy',
          taskId: globalPlan.id,
          agentId: global.agentId,
          trigger: 'schedule',
          status: 'running',
          scheduledAt: friday,
          planRevision: 1,
          targetSessionId: global.mainSessionId
        }
      ])
      .run()
    expect(() => assertWorkspacePlanTargetsTx(dbh.db, workspaceId)).toThrow(
      expect.objectContaining({ code: 'RESOURCE_LOCKED' })
    )
    expect(audit(globalPlan.id)[0].status).toBe('running')
    agentTaskRunService.finishManagedRunTx(dbh.db, audit(globalPlan.id)[0], 'completed')
    const removed = dbh.db.transaction((tx) => {
      assertWorkspacePlanTargetsTx(tx, workspaceId)
      return retireWorkspacePlansTx(tx, workspaceId)
    })
    expect(removed.sort()).toEqual([localPlan.id, globalPlan.id].sort())
    expect(audit(localPlan.id)).toMatchObject([{ status: 'cancelled', reasonCode: 'plan-removed' }])
    expect(audit(globalPlan.id)[0].status).toBe('completed')
    expect(find(other.id).enabled).toBe(true)
    expect(recoverPaSchedule(find(localPlan.id), monday)).toBe(false)
    expect(recoverPaSchedule(find(globalPlan.id), monday)).toBe(false)
  })

  it('accounts for two missed Shanghai daily occurrences and the expired weekend once without jobs', () => {
    const { clock, make, state, find, audit } = managedFixture()
    const daily = make('daily', { kind: 'cron', expr: '0 9 * * *', timezone: 'Asia/Shanghai' }, saturday)
    const once = make('Saturday one-off', { kind: 'once', at: saturdayNoon }, saturdayNoon)
    const pausedByUser = make('user paused', { kind: 'cron', expr: '0 9 * * *', timezone: 'Asia/Shanghai' }, saturday)
    dbh.db.transaction((tx) =>
      changePaScheduleTx(tx, { id: pausedByUser.id, expectedRevision: 1, action: 'pause' }, () => true, friday)
    )
    state('paused')
    expect(find(daily.id).nextRun).toBe(new Date(saturday).toISOString())
    expect(find(pausedByUser.id)).toMatchObject({ enabled: false, nextRun: new Date(saturday).toISOString() })

    clock.mockReturnValue(reopened)
    expect(recoverPaSchedule(find(daily.id), reopened)).toBe(false)
    expect(recoverPaSchedule(find(once.id), reopened)).toBe(false)
    state('active')
    expect(recoverPaSchedule(find(daily.id), reopened)).toBe(true)
    expect(audit(daily.id).map(({ status, missedCount, reasonCode }) => ({ status, missedCount, reasonCode }))).toEqual(
      [{ status: 'missed', missedCount: 2, reasonCode: 'project-paused' }]
    )
    expect(audit(once.id).map(({ status, missedCount, reasonCode }) => ({ status, missedCount, reasonCode }))).toEqual([
      { status: 'missed', missedCount: 1, reasonCode: 'project-paused' }
    ])
    expect(find(daily.id).nextRun).toBe(new Date(monday).toISOString())
    expect(find(once.id).nextRun).toBeNull()
    expect(find(pausedByUser.id).enabled).toBe(false)
    dbh.db.transaction((tx) =>
      changePaScheduleTx(tx, { id: pausedByUser.id, expectedRevision: 1, action: 'resume' }, () => true, reopened)
    )
    expect(find(pausedByUser.id)).toMatchObject({ enabled: true, nextRun: new Date(monday).toISOString() })
    expect(audit(pausedByUser.id)).toMatchObject([{ reasonCode: 'plan-paused', missedCount: 2 }])
    expect(dbh.db.select().from(jobTable).all()).toEqual([])
    expect(recoverPaSchedule(find(daily.id), monday)).toBe(true)
    expect(audit(daily.id)).toHaveLength(1)
    clock.mockReturnValue(monday)
    const fire = () =>
      dbh.db.transaction((tx) => registerRunTx(tx, daily.id, 1, { kind: 'schedule', scheduledForUtc: monday }))
    const runId = fire()
    expect(runId).toBeTruthy()
    expect(fire()).toBe(runId)
    expect(dbh.db.select().from(jobTable).all()).toHaveLength(1)
  })

  it('does not relabel overdue cron batches when the plan pauses before recovery catches up', () => {
    const { make, find, audit, clock } = managedFixture()
    const plan = make('minutes', { kind: 'cron', expr: '* * * * *', timezone: 'Asia/Shanghai' }, saturday)
    const pause = saturday + 2050 * 60_000
    const resume = pause + 2 * 60_000
    const change = (action: 'pause' | 'resume', now: number) =>
      dbh.db.transaction((tx) => changePaScheduleTx(tx, { id: plan.id, expectedRevision: 1, action }, () => true, now))
    clock.mockReturnValue(pause)
    change('pause', pause)
    clock.mockReturnValue(resume)
    change('resume', resume)
    for (let i = 0; i < 3; i++) recoverPaSchedule(find(plan.id), resume)
    expect(find(plan.id).nextRun).toEqual(new Date(resume).toISOString())
    const rows = audit(plan.id)
    expect(rows.reduce((n, row) => n + row.missedCount!, 0)).toBe(2052)
    expect(rows.filter((row) => row.scheduledAt < pause).every((row) => row.reasonCode === null)).toBe(true)
    expect(dbh.db.select().from(jobTable).all()).toEqual([])
  })

  it('keeps an accepted run and original sessions but expires a once never handed off', () => {
    const { clock, local, make, find, audit } = managedFixture()
    const once = make('once', { kind: 'once', at: saturdayNoon }, saturdayNoon)
    dbh.db
      .insert(agentTaskRunTable)
      .values({
        id: 'registered-not-handed-off',
        taskId: once.id,
        agentId: local.agentId,
        trigger: 'schedule',
        status: 'queued',
        scheduledAt: saturdayNoon,
        planRevision: 1,
        targetSessionId: local.mainSessionId
      })
      .run()
    clock.mockReturnValue(reopened)
    const row = audit(once.id)[0]
    expect(dbh.db.transaction((tx) => expireUnacceptedOnceTx(tx, { ...row, handoffAt: friday }, reopened))).toBe(false)
    expect(dbh.db.transaction((tx) => expireUnacceptedOnceTx(tx, row, reopened))).toBe(true)
    expect(dbh.db.transaction((tx) => expireUnacceptedOnceTx(tx, audit(once.id)[0], reopened))).toBe(false)
    expect(audit(once.id)[0]).toMatchObject({ status: 'missed', reasonCode: 'expired-before-handoff' })

    const sessions = () =>
      dbh.db.select({ id: agentSessionTable.id, taskId: agentSessionTable.taskId }).from(agentSessionTable).all()
    const initial = sessions()
    dbh.db.transaction((tx) =>
      changePaScheduleTx(tx, { id: once.id, expectedRevision: 1, action: 'remove' }, () => true, reopened)
    )
    expect(find(once.id)).toMatchObject({ enabled: false, nextRun: null, metadata: { paPlan: { removed: true } } })
    expect(sessions()).toEqual(initial)
    expect(dbh.db.transaction((tx) => agentTaskRunService.purgeExpiredTx(tx, monday, 10))).toEqual([])
    expect(dbh.db.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.taskId, once.id)).all()).toHaveLength(1)
  })
})
