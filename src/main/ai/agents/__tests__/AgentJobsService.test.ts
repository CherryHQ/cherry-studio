/**
 * Integration tests for AgentJobsService — the sole command owner for agent
 * scheduled tasks. Runs against a real file-backed DB (production migrations)
 * with a real JobManager + SchedulerService so the properties under test are
 * the real ones: two-table atomicity, rollback leaving the timer untouched,
 * state-aware pause/resume no-ops, and trigger equality filtering.
 */

import '@data/services/AgentSessionMessageService'
import { setupTestDatabase } from '@test-helpers/db'
import { MockMainCacheServiceExport } from '@test-mocks/main/CacheService'
import { MockMainDbServiceExport } from '@test-mocks/main/DbService'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentChannelTable, agentChannelTaskTable } from '@data/db/schemas/agentChannel'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { jobTable } from '@data/db/schemas/job'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskService, taskPauseReason, writeCircuitBreakerPaused } from '@data/services/AgentTaskService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { JobManager } from '@main/core/job/JobManager'
import type { JobScheduleRegistrationInput } from '@main/core/job/types'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import type { Trigger } from '@shared/data/api/schemas/jobs'
import { JOB_ERROR_CODES } from '@shared/data/api/schemas/jobs'
import type { AgentTaskForm } from '@shared/ipc/schemas/ai'

import type * as HeartbeatScheduleModule from '../heartbeatSchedule'

// Registering a second schedule type exercises the type guard; the dummy
// entry is compile-time only and never enters production code.
declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'dummy.other': Record<string, unknown>
  }
}

vi.mock('@application', async () => {
  const mod = await import('@test-mocks/main/application')
  return mod.mockApplicationFactory()
})

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({ notifyDataApiDataChangeMock: vi.fn() }))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: notifyDataApiDataChangeMock }))

// The heartbeat sync is observed, not executed: these tests are about which
// service events reach it. Everything else in the module stays real so the
// deletion sweep under test is the production one.
const { syncHeartbeatScheduleMock, repairHeartbeatSchedulesMock } = vi.hoisted(() => ({
  // Both are awaited/chained by the service, so they must return promises.
  syncHeartbeatScheduleMock: vi.fn(async () => undefined),
  repairHeartbeatSchedulesMock: vi.fn(async () => undefined)
}))
vi.mock('../heartbeatSchedule', async (importOriginal) => {
  const actual = await importOriginal<typeof HeartbeatScheduleModule>()
  return {
    ...actual,
    syncHeartbeatSchedule: syncHeartbeatScheduleMock,
    repairHeartbeatSchedules: repairHeartbeatSchedulesMock
  }
})

// The real handler pulls in the whole runAgentTask execution chain; the
// service under test only needs SOME registered handler for 'agent.task'.
vi.mock('../runAgentTask', () => ({ runAgentTask: vi.fn(async () => ({})) }))

import { AgentJobsService } from '../AgentJobsService'
import { AgentLifecycleService } from '../AgentLifecycleService'
import {
  AGENT_TASK_RUN_RETENTION_JOB,
  agentTaskRunRetentionJobHandler,
  ORPHAN_RUN_SESSION_GRACE_MS
} from '../agentTaskRunRetentionJobHandler'
import { runAgentTask } from '../runAgentTask'
import { workspaceEnvironmentService } from '../WorkspaceEnvironmentService'

const AGENT_ID = 'agent-1'
const OTHER_AGENT_ID = 'agent-2'
const CHANNEL_ID = 'channel-1'

const intervalTrigger: Trigger = { kind: 'interval', ms: 60_000 }
const form: AgentTaskForm = {
  name: 'daily-report',
  prompt: 'Summarise yesterday',
  trigger: intervalTrigger,
  workspace: { type: 'system' },
  timeoutMinutes: 5
}

describe('AgentJobsService', () => {
  const dbh = setupTestDatabase()
  let scheduler: SchedulerService
  let jobManager: JobManager
  let service: AgentJobsService
  let lifecycle: AgentLifecycleService
  const runtime = {
    isSessionBusy: () => false,
    isSessionBusyForArchive: vi.fn<(sessionId: string) => boolean>(() => false),
    closeSession: async () => {},
    closeSessionForArchive: vi.fn(async () => {}),
    cancelSessionForks: async () => {},
    recoverSessionForks: async () => {}
  }

  function seedAgent(id: string): void {
    dbh.db
      .insert(agentTable)
      .values({ id, type: 'claude-code', name: `Agent ${id}`, instructions: '', orderKey: id })
      .run()
  }

  function seedChannel(id: string, agentId: string | null): void {
    dbh.db
      .insert(agentChannelTable)
      .values({ id, type: 'telegram', name: `ch ${id}`, agentId, workspace: { type: 'system' }, config: {} })
      .run()
  }

  function subscriptionRows(taskId: string): { channelId: string; taskId: string }[] {
    return dbh.db
      .select()
      .from(agentChannelTaskTable)
      .all()
      .filter((r) => r.taskId === taskId)
  }

  function getIntervalEntry(scheduleId: string): unknown {
    const handles = (scheduler as unknown as { intervalHandles: Map<string, unknown> }).intervalHandles
    return handles.get(`schedule:${scheduleId}`)
  }

  function clearScheduleDisposables(): void {
    const map = (jobManager as unknown as { scheduleDisposables: Map<string, { dispose: () => void }> })
      .scheduleDisposables
    for (const disp of map.values()) disp.dispose()
    map.clear()
  }

  /** Full effect set one task-change broadcast must carry for every window to converge. */
  const taskProjectionEffects = (taskId: string) => [
    { endpoint: '/agent-tasks', kind: 'projection', entityIds: [taskId] },
    { endpoint: '/agents/:agentId/tasks', kind: 'projection', entityIds: [taskId] },
    { endpoint: '/agent-tasks/:taskId', entityIds: [taskId] },
    { endpoint: '/agents/:agentId/tasks/:taskId', entityIds: [taskId] },
    { endpoint: '/agent-workspaces', kind: 'membership' }
  ]

  beforeAll(async () => {
    BaseService.resetInstances()
    scheduler = new SchedulerService()
    jobManager = new JobManager()
    service = new AgentJobsService()
    lifecycle = new AgentLifecycleService()

    const dbSvc = MockMainDbServiceExport.dbService
    // The default mock withWriteTx passes the bare db through with no BEGIN /
    // ROLLBACK — atomicity tests need the real thing.
    dbSvc.withWriteTx.mockImplementation(<T>(fn: (tx: unknown) => T): T => dbh.db.transaction((tx) => fn(tx)))
    const cacheSvc = MockMainCacheServiceExport.cacheService
    ;(application.get as ReturnType<typeof vi.fn<(...args: any[]) => any>>).mockImplementation((name: string) => {
      switch (name) {
        case 'DbService':
          return dbSvc
        case 'CacheService':
          return cacheSvc
        case 'SchedulerService':
          return scheduler
        case 'JobManager':
          return jobManager
        case 'AgentJobsService':
          return service
        case 'AgentLifecycleService':
          return lifecycle
        case 'AgentDelegationService':
          return { cancelOwnedBy: async () => {} }
        case 'AiStreamManager':
          return {
            isWriteQuiesced: false,
            withDispatchLock: (_id: string, fn: () => unknown) => fn(),
            hasUnsettledTopicWork: () => false,
            pauseRuntimeTurn: () => {},
            abortAndDrain: async () => {},
            whenTerminalDispatchSettled: async () => {}
          }
        case 'AgentWorkspaceStorageService':
          return { restoreWorkspaces: async (_workspaces: unknown[], activate: () => unknown) => activate() }
        case 'TerminalService':
          return { prepareReopenConversation: async () => {}, reopenConversation: async () => {} }
        case 'AgentSessionRuntimeService':
          return runtime
        case 'AgentSessionDeliveryService':
          return { kick: () => {}, drainSessionQueues: async () => {}, pause: () => ({ dispose() {} }) }
        case 'ChannelManager':
          return { reconcileAgent: () => {} }
        case 'RuntimeActivityService':
          return { begin: () => ({ dispose: () => {} }) }
      }
      throw new Error(`Unexpected application.get('${name}')`)
    })

    await scheduler._doInit()
    await jobManager._doInit()
    await service._doInit() // registers the (mocked) 'agent.task' handler
    jobManager.registerHandler('dummy.other', {
      recovery: 'abandon',
      async execute() {
        return {}
      }
    })
  })

  beforeEach(() => {
    notifyDataApiDataChangeMock.mockClear()
    runtime.isSessionBusyForArchive.mockReturnValue(false)
    runtime.closeSessionForArchive.mockResolvedValue(undefined)
  })

  afterAll(async () => {
    // The service owns the in-flight drain and the agent-event subscriptions;
    // stopping only JobManager/SchedulerService would leave both behind.
    await service._doStop()
    await jobManager._doStop()
    await scheduler._doStop()
    BaseService.resetInstances()
  })

  beforeEach(() => {
    clearScheduleDisposables()
    syncHeartbeatScheduleMock.mockClear()
    seedAgent(AGENT_ID)
  })

  // ---------------------------------------------------------------- create

  it('suspends existing local tasks on disable and re-arms only previously active schedules', async () => {
    const id = OTHER_AGENT_ID
    dbh.db
      .insert(agentTable)
      .values({
        id,
        type: 'local',
        name: 'Local ACP',
        instructions: '',
        orderKey: id
      })
      .run()
    application.get('DbService').withWriteTx((tx) =>
      agentProviderService.setBindingTx(tx, id, {
        executableOverride: '/custom/acp',
        enabled: true
      })
    )
    const active = service.createTask(id, form)
    const paused = service.createTask(id, { ...form, name: 'paused task' })
    await service.pauseTask(id, paused.id)

    agentService.updateAgent(id, { localRuntime: { enabled: false } })
    expect(agentTaskService.getTaskById(active.id)).toMatchObject({ status: 'paused', enabled: false })
    expect(scheduler.has(`schedule:${active.id}`)).toBe(false)
    await expect(service.runTask(id, active.id)).rejects.toThrow('Scheduled tasks require an enabled local agent')
    expect(() => service.resumeTask(id, active.id)).toThrow('Scheduled tasks require an enabled local agent')
    expect(jobService.list({ scheduleId: active.id })).toEqual([])

    agentService.updateAgent(id, { localRuntime: { enabled: true } })
    expect(scheduler.has(`schedule:${active.id}`)).toBe(true)
    expect(scheduler.has(`schedule:${paused.id}`)).toBe(false)
  })

  it('restores a custom ACP with repaired launch settings and its original schedule', async () => {
    const id = OTHER_AGENT_ID
    dbh.db
      .insert(agentTable)
      .values({
        id,
        type: 'local',
        name: 'Custom ACP',
        instructions: '',
        orderKey: id
      })
      .run()
    application.get('DbService').withWriteTx((tx) =>
      agentProviderService.setBindingTx(tx, id, {
        enabled: true,
        executableOverride: '/old/acp',
        args: ['old'],
        env: {},
        nativeModel: 'saved-model'
      })
    )
    const task = service.createTask(id, form)
    const session = agentSessionService.create({ agentId: id, name: 'Owned', workspace: { type: 'system' } })
    await lifecycle.archiveAgent(id, { archiveSessions: true })

    const settings = { executableOverride: '/new/acp', args: ['new'], env: {} }
    const restored = await lifecycle.restoreAgent(id, settings)

    expect(restored.id).toBe(id)
    expect(restored.localRuntime).toMatchObject({
      ...settings,
      nativeModel: 'saved-model',
      enabled: true
    })
    expect(agentSessionService.getById(session.id).deletedAt).toBeUndefined()
    expect(agentTaskService.getTaskById(task.id)).toMatchObject({ id: task.id, status: 'active' })
    expect(scheduler.has(`schedule:${task.id}`)).toBe(true)
  })

  it('refreshes workspace visibility after task creation, workspace changes and deletion', async () => {
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/heartbeat-task-visibility')
    agentSessionService.create(
      { agentId: AGENT_ID, name: 'Heartbeat', workspace: { type: 'user', workspaceId: workspace.id } },
      'background'
    )
    let visible = agentWorkspaceService.list().map((row) => row.id)
    notifyDataApiDataChangeMock.mockImplementation((effects) => {
      if (effects.some((effect: { endpoint: string }) => effect.endpoint === '/agent-workspaces')) {
        visible = agentWorkspaceService.list().map((row) => row.id)
      }
    })
    try {
      const source = { type: 'user' as const, workspaceId: workspace.id }
      const task = service.createTask(AGENT_ID, { ...form, workspace: source })
      expect(visible).toEqual([workspace.id])
      service.updateTask(AGENT_ID, task.id, { workspace: { type: 'system' } })
      expect(visible).toEqual([])
      service.updateTask(AGENT_ID, task.id, { workspace: source })
      expect(visible).toEqual([workspace.id])
      await service.deleteTask(AGENT_ID, task.id)
      expect(visible).toEqual([])
    } finally {
      notifyDataApiDataChangeMock.mockReset()
    }
  })

  it('rolls back the Agent, Sessions and schedules together when archive or restore fails', async () => {
    const task = service.createTask(AGENT_ID, form)
    const session = agentSessionService.create({ agentId: AGENT_ID, name: 'Owned', workspace: { type: 'system' } })
    const fail = vi.spyOn(agentTaskService, 'setOwnerStateTx').mockImplementationOnce(() => {
      throw new Error('write failed')
    })
    await expect(lifecycle.archiveAgent(AGENT_ID, { archiveSessions: true })).rejects.toThrow('write failed')
    expect(dbh.db.select().from(agentTable).get()?.deletedAt).toBeNull()
    expect(agentSessionService.getById(session.id).id).toBe(session.id)
    expect(jobScheduleService.getById(task.id)?.enabled).toBe(true)
    expect(scheduler.has(`schedule:${task.id}`)).toBe(true)
    fail.mockRestore()

    await lifecycle.archiveAgent(AGENT_ID, { archiveSessions: false })
    const failRestore = vi.spyOn(agentTaskService, 'setOwnerStateTx').mockImplementationOnce(() => {
      throw new Error('restore failed')
    })
    await expect(lifecycle.restoreAgent(AGENT_ID)).rejects.toThrow('restore failed')
    expect(dbh.db.select().from(agentTable).get()?.deletedAt).not.toBeNull()
    expect(jobScheduleService.getById(task.id)?.enabled).toBe(false)
    expect(scheduler.has(`schedule:${task.id}`)).toBe(false)
    failRestore.mockRestore()
  })

  it('discards archived occurrences and only rearms future cron, interval and once triggers', async () => {
    vi.useFakeTimers()
    try {
      const tasks = [
        service.createTask(AGENT_ID, form),
        service.createTask(AGENT_ID, { ...form, name: 'cron', trigger: { kind: 'cron', expr: '* * * * *' } }),
        service.createTask(AGENT_ID, { ...form, name: 'future', trigger: { kind: 'once', at: Date.now() + 3_600_000 } })
      ]
      await lifecycle.archiveAgent(AGENT_ID, { archiveSessions: true })
      await vi.advanceTimersByTimeAsync(180_000)
      for (const task of tasks) {
        expect(jobService.list({ scheduleId: task.id })).toEqual([])
        expect(scheduler.has(`schedule:${task.id}`)).toBe(false)
      }
      await lifecycle.restoreAgent(AGENT_ID)
      for (const task of tasks) {
        expect(jobService.list({ scheduleId: task.id })).toEqual([])
        expect(Date.parse(jobScheduleService.getById(task.id)!.nextRun!)).toBeGreaterThan(Date.now())
      }
    } finally {
      clearScheduleDisposables()
      vi.useRealTimers()
    }
  })

  it('keeps an overdue one-shot eligible for a deduplicated retry after its first catch-up is skipped', async () => {
    vi.useFakeTimers()
    try {
      const task = service.createTask(AGENT_ID, { ...form, trigger: { kind: 'once', at: Date.now() + 60_000 } })
      await lifecycle.archiveAgent(AGENT_ID, { archiveSessions: false })
      await vi.advanceTimersByTimeAsync(120_000)
      await lifecycle.restoreAgent(AGENT_ID)
      expect(agentTaskService.getTask(AGENT_ID, task.id)).toMatchObject({ status: 'missed', enabled: false })
      expect(service.resumeTask(AGENT_ID, task.id)?.status).toBe('missed')
      expect(jobService.list({ scheduleId: task.id })).toEqual([])
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)

      const hold = jobManager.pause('test manual admission')
      vi.mocked(runAgentTask).mockResolvedValueOnce({
        kind: 'skipped',
        result: 'Skipped (disabled)',
        reasonCode: 'owner-disabled'
      })
      await Promise.all([service.runTask(AGENT_ID, task.id), service.runTask(AGENT_ID, task.id)])
      expect(jobService.list({ scheduleId: task.id })).toHaveLength(1)
      expect(agentTaskService.getTask(AGENT_ID, task.id)?.status).toBe('missed')
      hold.dispose()
      await vi.waitFor(() =>
        expect(agentTaskService.getTaskDetail(task.id)).toMatchObject({
          status: 'missed',
          runSummary: { status: 'skipped' }
        })
      )

      expect(await service.runTask(AGENT_ID, task.id)).toBe(true)
      await vi.waitFor(() => expect(agentTaskService.getTask(AGENT_ID, task.id)?.status).toBe('completed'))
      expect(jobScheduleService.getById(task.id)?.metadata).not.toHaveProperty('missed')
      expect(await service.runTask(AGENT_ID, task.id)).toBe(false)
      expect(jobService.list({ scheduleId: task.id })).toHaveLength(2)
    } finally {
      clearScheduleDisposables()
      vi.useRealTimers()
    }
  })

  it('clears missed state on rescheduling but requires explicit enable and preserves reuse metadata', async () => {
    const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })
    const metadata = jobScheduleService.getById(task.id)!.metadata
    jobScheduleService.update(task.id, {
      enabled: false,
      metadata: { ...metadata, missed: { reason: 'agent_archived', at: Date.now() } }
    })
    jobManager.syncJobScheduleTimerById(task.id)
    const updated = service.updateTask(AGENT_ID, task.id, { trigger: { kind: 'once', at: Date.now() + 60_000 } })
    expect(updated).toMatchObject({ status: 'paused', enabled: false, reuseSession: true })
    expect(jobScheduleService.getById(task.id)?.metadata).toEqual(metadata)
    expect(scheduler.has(`schedule:${task.id}`)).toBe(false)
  })

  describe('createTask', () => {
    it.each([
      ['codex', true, true],
      ['codex', false, false],
      ['opencode', true, true],
      ['claude', true, true],
      [undefined, false, false]
    ] as const)('allows scheduling the %s preset only when supported and enabled', (presetId, enabled, supported) => {
      dbh.db
        .insert(agentTable)
        .values({
          id: OTHER_AGENT_ID,
          type: 'local',
          name: presetId ?? 'Custom ACP',
          instructions: '',
          orderKey: OTHER_AGENT_ID
        })
        .run()
      application.get('DbService').withWriteTx((tx) =>
        agentProviderService.setBindingTx(tx, OTHER_AGENT_ID, {
          presetId,
          ...(presetId === undefined ? { executableOverride: '/custom/acp' } : {}),
          enabled
        })
      )

      if (supported) {
        const task = service.createTask(OTHER_AGENT_ID, form)
        expect(task.agentId).toBe(OTHER_AGENT_ID)
        expect(scheduler.has(`schedule:${task.id}`)).toBe(true)
      } else {
        expect(() => service.createTask(OTHER_AGENT_ID, form)).toThrow('Scheduled tasks require an enabled local agent')
        expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
      }
    })

    it('stores an explicitly empty timeout as unlimited', () => {
      const task = service.createTask(AGENT_ID, { ...form, timeoutMinutes: null })

      expect(task.timeoutMinutes).toBe(0)
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ timeoutMinutes: 0 })
    })

    it('persists the schedule + subscriptions in one transaction and arms the timer after commit', () => {
      seedChannel(CHANNEL_ID, AGENT_ID)

      const task = service.createTask(AGENT_ID, { ...form, channelIds: [CHANNEL_ID] })

      expect(task).toMatchObject({ agentId: AGENT_ID, name: form.name, enabled: true, channelIds: [CHANNEL_ID] })
      expect(jobScheduleService.getById(task.id)).toMatchObject({ type: 'agent.task', enabled: true })
      expect(subscriptionRows(task.id)).toHaveLength(1)
      // Anti-regression for the two-step design: forgetting the post-commit
      // sync would leave a committed row with no timer.
      expect(scheduler.has(`schedule:${task.id}`)).toBe(true)
    })

    it('validates the agent before any write', () => {
      expect(() => service.createTask('missing-agent', form)).toThrow('Agent not found')
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
    })

    it('refuses a trashed Agent before any write', () => {
      // Registering first would arm the schedule and only then fail the
      // post-commit read, stranding an enabled row behind the error.
      dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, AGENT_ID)).run()

      expect(() => service.createTask(AGENT_ID, form)).toThrow('Agent not found')
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
    })

    it('rejects a prompt that only trims to the heartbeat sentinel', () => {
      // The sweep's tolerant identity reads a padded sentinel as a heartbeat
      // row, so an ordinary task carrying one would lose its workspace.
      expect(() => service.createTask(AGENT_ID, { ...form, prompt: '  __heartbeat__  ' })).toThrow(
        'reserved for the agent heartbeat'
      )
      const task = service.createTask(AGENT_ID, form)
      expect(() => service.updateTask(AGENT_ID, task.id, { prompt: ' __heartbeat__ ' })).toThrow(
        'reserved for the agent heartbeat'
      )
    })

    it('rejects a foreign channel before any write', () => {
      seedAgent(OTHER_AGENT_ID)
      seedChannel('foreign-channel', OTHER_AGENT_ID)

      expect(() => service.createTask(AGENT_ID, { ...form, channelIds: ['foreign-channel'] })).toThrow(
        'Channel not found'
      )
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
    })

    it('rolls back the schedule row when the subscription write fails — no row, no timer', () => {
      seedChannel(CHANNEL_ID, AGENT_ID)
      const spy = vi.spyOn(agentChannelService, 'replaceTaskSubscriptionsTx').mockImplementationOnce(() => {
        throw new Error('subscription write failed')
      })

      expect(() => service.createTask(AGENT_ID, { ...form, channelIds: [CHANNEL_ID] })).toThrow(
        'subscription write failed'
      )

      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
      expect(dbh.db.select().from(agentChannelTaskTable).all()).toHaveLength(0)
      const disposables = (jobManager as unknown as { scheduleDisposables: Map<string, unknown> }).scheduleDisposables
      expect(disposables.size).toBe(0)
      spy.mockRestore()
    })

    it('refuses the reserved heartbeat prompt — nothing is written', () => {
      expect(() => service.createTask(AGENT_ID, { ...form, prompt: '__heartbeat__' })).toThrow(
        'reserved for the agent heartbeat'
      )
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
    })

    it('refuses the reserved heartbeat schedule name — nothing is written', () => {
      expect(() => service.createTask(AGENT_ID, { ...form, name: `heartbeat_${AGENT_ID}` })).toThrow(
        'reserved for the agent heartbeat'
      )
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
    })

    it("refuses another agent's reserved heartbeat schedule name — the UNIQUE index is per type, not per agent", () => {
      seedAgent(OTHER_AGENT_ID)
      expect(() => service.createTask(AGENT_ID, { ...form, name: `heartbeat_${OTHER_AGENT_ID}` })).toThrow(
        'reserved for the agent heartbeat'
      )
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
    })

    it('allows a heartbeat_-prefixed name that is not a live agent’s reserved name', () => {
      const task = service.createTask(AGENT_ID, { ...form, name: 'heartbeat_daily' })

      expect(task.name).toBe('heartbeat_daily')
    })

    it('rejects an invalid cron trigger up front — no row, no subscriptions, no timer', () => {
      seedChannel(CHANNEL_ID, AGENT_ID)

      expect(() =>
        service.createTask(AGENT_ID, {
          ...form,
          trigger: { kind: 'cron', expr: 'not a cron' },
          channelIds: [CHANNEL_ID]
        })
      ).toThrow(JOB_ERROR_CODES.SCHEDULE_TRIGGER_INVALID)

      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
      expect(dbh.db.select().from(agentChannelTaskTable).all()).toHaveLength(0)
    })

    it('rejects a cron without a future occurrence before creating a task', () => {
      seedChannel(CHANNEL_ID, AGENT_ID)

      expect(() =>
        service.createTask(AGENT_ID, {
          ...form,
          trigger: { kind: 'cron', expr: '0 0 31 2 *' },
          channelIds: [CHANNEL_ID]
        })
      ).toThrow(JOB_ERROR_CODES.SCHEDULE_TRIGGER_INVALID)

      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
      expect(dbh.db.select().from(agentChannelTaskTable).all()).toHaveLength(0)
    })
  })

  // ---------------------------------------------------------------- update

  describe('updateTask', () => {
    it('updates an explicitly empty timeout to unlimited', () => {
      const task = service.createTask(AGENT_ID, form)

      const updated = service.updateTask(AGENT_ID, task.id, { timeoutMinutes: null })

      expect(updated?.timeoutMinutes).toBe(0)
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ timeoutMinutes: 0 })
    })

    it('rebuilds the job input template on a prompt change without touching the timer', () => {
      const task = service.createTask(AGENT_ID, form)
      const originalEntry = getIntervalEntry(task.id)

      const updated = service.updateTask(AGENT_ID, task.id, { prompt: 'new prompt' })

      expect(updated?.prompt).toBe('new prompt')
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ prompt: 'new prompt' })
      expect(getIntervalEntry(task.id)).toBe(originalEntry)
    })

    it('broadcasts the projection after a pure rename — IM/MCP edits have no renderer invalidation to fall back on', () => {
      const task = service.createTask(AGENT_ID, form)
      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)

      const updated = service.updateTask(AGENT_ID, task.id, { name: 'renamed' })

      expect(updated?.name).toBe('renamed')
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(taskProjectionEffects(task.id))
    })

    it('refuses to repoint an existing task at the reserved heartbeat prompt', () => {
      const task = service.createTask(AGENT_ID, form)

      expect(() => service.updateTask(AGENT_ID, task.id, { prompt: '__heartbeat__' })).toThrow(
        'reserved for the agent heartbeat'
      )
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ prompt: form.prompt })
    })

    it('refuses to rename an existing task onto the reserved heartbeat name', () => {
      const task = service.createTask(AGENT_ID, form)

      expect(() => service.updateTask(AGENT_ID, task.id, { name: `heartbeat_${AGENT_ID}` })).toThrow(
        'reserved for the agent heartbeat'
      )
      expect(jobScheduleService.getById(task.id)?.name).toBe(form.name)
    })

    it('drops a semantically-equal trigger from the patch — the interval phase is not reset', () => {
      const task = service.createTask(AGENT_ID, form)
      const originalEntry = getIntervalEntry(task.id)

      // Full-field save as the edit dialog submits it: fresh trigger object, same value.
      const updated = service.updateTask(AGENT_ID, task.id, {
        name: 'renamed',
        trigger: { kind: 'interval', ms: 60_000 }
      })

      expect(updated?.name).toBe('renamed')
      expect(getIntervalEntry(task.id)).toBe(originalEntry)
    })

    it('re-arms the timer after commit when the trigger actually changed', () => {
      const task = service.createTask(AGENT_ID, form)
      const originalEntry = getIntervalEntry(task.id)

      const updated = service.updateTask(AGENT_ID, task.id, { trigger: { kind: 'interval', ms: 120_000 } })

      expect(updated?.trigger).toEqual({ kind: 'interval', ms: 120_000 })
      expect(scheduler.has(`schedule:${task.id}`)).toBe(true)
      expect(getIntervalEntry(task.id)).not.toBe(originalEntry)
    })

    it('updates subscriptions atomically with the schedule row', () => {
      seedChannel(CHANNEL_ID, AGENT_ID)
      const task = service.createTask(AGENT_ID, { ...form, channelIds: [CHANNEL_ID] })
      seedChannel('channel-2', AGENT_ID)

      const updated = service.updateTask(AGENT_ID, task.id, { channelIds: ['channel-2'] })

      expect(updated?.channelIds).toEqual(['channel-2'])
      expect(subscriptionRows(task.id)).toEqual([{ channelId: 'channel-2', taskId: task.id }])
    })

    it('a failed subscription replacement leaves row, subscriptions and timer all unchanged', () => {
      seedChannel(CHANNEL_ID, AGENT_ID)
      seedChannel('channel-2', AGENT_ID)
      const task = service.createTask(AGENT_ID, { ...form, channelIds: [CHANNEL_ID] })
      const originalEntry = getIntervalEntry(task.id)
      const spy = vi.spyOn(agentChannelService, 'replaceTaskSubscriptionsTx').mockImplementationOnce(() => {
        throw new Error('subscription write failed')
      })

      expect(() =>
        service.updateTask(AGENT_ID, task.id, {
          name: 'renamed',
          trigger: { kind: 'interval', ms: 120_000 },
          channelIds: ['channel-2']
        })
      ).toThrow('subscription write failed')

      const row = jobScheduleService.getById(task.id)
      expect(row?.name).toBe(form.name)
      expect(row?.trigger).toEqual(intervalTrigger)
      expect(subscriptionRows(task.id)).toEqual([{ channelId: CHANNEL_ID, taskId: task.id }])
      expect(getIntervalEntry(task.id)).toBe(originalEntry)
      spy.mockRestore()
    })

    it('rejects an invalid trigger with the old row, subscriptions and timer intact', () => {
      seedChannel(CHANNEL_ID, AGENT_ID)
      const task = service.createTask(AGENT_ID, { ...form, channelIds: [CHANNEL_ID] })
      const originalEntry = getIntervalEntry(task.id)

      expect(() =>
        service.updateTask(AGENT_ID, task.id, { trigger: { kind: 'cron', expr: '0 0 * * *', timezone: 'Not/AZone' } })
      ).toThrow(JOB_ERROR_CODES.SCHEDULE_TRIGGER_INVALID)

      expect(jobScheduleService.getById(task.id)?.trigger).toEqual(intervalTrigger)
      expect(subscriptionRows(task.id)).toEqual([{ channelId: CHANNEL_ID, taskId: task.id }])
      expect(getIntervalEntry(task.id)).toBe(originalEntry)
    })

    it('returns null for a schedule that is not an agent.task', () => {
      const foreign = jobManager.registerJobSchedule({
        type: 'dummy.other',
        trigger: intervalTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(service.updateTask(AGENT_ID, foreign.id, { name: 'hijack' })).toBeNull()
      expect(jobScheduleService.getById(foreign.id)?.name).toBeNull()
    })

    it("returns null for another agent's task", () => {
      seedAgent(OTHER_AGENT_ID)
      const task = service.createTask(OTHER_AGENT_ID, form)

      expect(service.updateTask(AGENT_ID, task.id, { name: 'hijack' })).toBeNull()
      expect(jobScheduleService.getById(task.id)?.name).toBe(form.name)
    })
  })

  // ---------------------------------------------------------------- session reuse

  describe('session reuse', () => {
    /** Simulate a fire having bound its sticky session, plus an unrelated metadata key. */
    function bindSession(taskId: string): string {
      const session = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'Scheduled task',
        workspace: { type: 'system' }
      })
      dbh.db.transaction((tx) =>
        agentSessionService.bindTaskScheduleTx(tx, {
          sessionId: session.id,
          taskScheduleId: taskId,
          expectedAgentId: AGENT_ID
        })
      )
      const current = jobScheduleService.getById(taskId)?.metadata ?? {}
      jobScheduleService.update(taskId, { metadata: { ...current, unrelated: 'keep-me' } })
      return session.id
    }

    function readReuse(taskId: string): unknown {
      return jobScheduleService.getById(taskId)?.metadata?.reuse
    }

    it('enables reuse without binding a session up front', () => {
      const task = service.createTask(AGENT_ID, form)

      const updated = service.updateTask(AGENT_ID, task.id, { reuseSession: true })

      expect(updated?.reuseSession).toBe(true)
      expect(updated?.reuseSessionId).toBeNull()
      expect(readReuse(task.id)).toEqual({ enabled: true, revision: 1 })
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ reuseRevision: 1 })
    })

    it('clears the bound session when reuse is turned off', () => {
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })
      const sessionId = bindSession(task.id)
      expect(service.updateTask(AGENT_ID, task.id, {})?.reuseSessionId).toBe(sessionId)

      const updated = service.updateTask(AGENT_ID, task.id, { reuseSession: false })

      expect(updated?.reuseSession).toBe(false)
      expect(updated?.reuseSessionId).toBeNull()
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-tasks', kind: 'projection', entityIds: [task.id] },
        { endpoint: '/agents/:agentId/tasks', kind: 'projection', entityIds: [task.id] },
        { endpoint: '/agent-tasks/:taskId', entityIds: [task.id] },
        { endpoint: '/agents/:agentId/tasks/:taskId', entityIds: [task.id] },
        { endpoint: '/agent-workspaces', kind: 'membership' }
      ])
    })

    // A bound session keeps its own workspace, so without this the user would
    // repoint the task at workspace B and watch it keep working in A.
    it('clears the bound session when the workspace changes, keeping reuse on', () => {
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })
      bindSession(task.id)

      const updated = service.updateTask(AGENT_ID, task.id, {
        workspace: { type: 'user', workspaceId: 'ws-9' }
      })

      expect(updated?.reuseSession).toBe(true)
      expect(updated?.reuseSessionId).toBeNull()
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({
        workspace: { type: 'user', workspaceId: 'ws-9' }
      })
    })

    // The edit dialog submits full-field saves, so a no-op workspace resubmit
    // must not silently reset the conversation.
    it('keeps the bound session when the workspace is resubmitted unchanged', () => {
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })
      const sessionId = bindSession(task.id)

      const updated = service.updateTask(AGENT_ID, task.id, { workspace: { type: 'system' } })

      expect(updated?.reuseSessionId).toBe(sessionId)
    })

    // `updateTx` replaces the metadata column wholesale — the read-merge-write
    // in updateTask is what keeps foreign keys alive.
    it('preserves unrelated metadata keys when clearing the pointer', () => {
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })
      bindSession(task.id)

      service.updateTask(AGENT_ID, task.id, { reuseSession: false })

      expect(jobScheduleService.getById(task.id)?.metadata).toEqual({
        reuse: { enabled: false, revision: 1 },
        unrelated: 'keep-me'
      })
    })

    it('bumps the reuse revision only for reuse or effective workspace changes', () => {
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })

      service.updateTask(AGENT_ID, task.id, { name: 'renamed' })
      expect(readReuse(task.id)).toMatchObject({ revision: 0 })

      service.updateTask(AGENT_ID, task.id, { workspace: { type: 'user', workspaceId: 'ws-9' } })
      expect(readReuse(task.id)).toMatchObject({ enabled: true, revision: 1 })
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ reuseRevision: 1 })

      service.updateTask(AGENT_ID, task.id, { workspace: { type: 'user', workspaceId: 'ws-9' } })
      expect(readReuse(task.id)).toMatchObject({ revision: 1 })

      service.updateTask(AGENT_ID, task.id, { reuseSession: false })
      expect(readReuse(task.id)).toMatchObject({ enabled: false, revision: 2 })
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ reuseRevision: 2 })
    })

    it('binds only matching current reuse config and preserves unrelated metadata', () => {
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })
      jobScheduleService.update(task.id, {
        metadata: { reuse: { enabled: true, revision: 0 }, unrelated: 'keep-me' }
      })

      const session = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'Scheduled task',
        workspace: { type: 'system' }
      })
      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)

      expect(
        service.bindTaskSessionReuse({
          scheduleId: task.id,
          sessionId: session.id,
          agentId: AGENT_ID,
          workspace: { type: 'user', workspaceId: 'wrong' },
          reuseRevision: 0
        })
      ).toBe(false)
      expect(
        service.bindTaskSessionReuse({
          scheduleId: task.id,
          sessionId: session.id,
          agentId: AGENT_ID,
          workspace: { type: 'system' },
          reuseRevision: 1
        })
      ).toBe(false)

      expect(
        service.bindTaskSessionReuse({
          scheduleId: task.id,
          sessionId: session.id,
          agentId: AGENT_ID,
          workspace: { type: 'system' },
          reuseRevision: 0
        })
      ).toBe(true)
      expect(jobScheduleService.getById(task.id)?.metadata).toEqual({
        reuse: { enabled: true, revision: 0 },
        unrelated: 'keep-me'
      })
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
    })
  })

  // ---------------------------------------------------------------- pause / resume

  describe('pauseTask / resumeTask', () => {
    it('pause disables the row and disposes the timer; resume re-arms it', async () => {
      const task = service.createTask(AGENT_ID, form)
      expect(scheduler.has(`schedule:${task.id}`)).toBe(true)

      const paused = await service.pauseTask(AGENT_ID, task.id)
      expect(paused?.enabled).toBe(false)
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)

      const resumed = service.resumeTask(AGENT_ID, task.id)
      expect(resumed?.enabled).toBe(true)
      expect(scheduler.has(`schedule:${task.id}`)).toBe(true)
    })

    // Catches a task the breaker once paused reporting every later manual pause as the breaker's.
    it('ends a circuit-breaker pause on resume so a later pause is the user’s', async () => {
      const task = service.createTask(AGENT_ID, form)
      await service.pauseTask(AGENT_ID, task.id)
      jobScheduleService.update(task.id, {
        metadata: writeCircuitBreakerPaused(jobScheduleService.getById(task.id)!.metadata, true)
      })
      expect(taskPauseReason(jobScheduleService.getById(task.id)!)).toBe('circuit-breaker')

      service.resumeTask(AGENT_ID, task.id)
      await service.pauseTask(AGENT_ID, task.id)

      expect(taskPauseReason(jobScheduleService.getById(task.id)!)).toBe('user')
    })

    it('broadcasts the projection on a real pause and resume', async () => {
      const task = service.createTask(AGENT_ID, form)
      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)

      await service.pauseTask(AGENT_ID, task.id)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(taskProjectionEffects(task.id))

      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)
      service.resumeTask(AGENT_ID, task.id)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(taskProjectionEffects(task.id))
    })

    it('the state-aware no-ops stay silent — nothing changed, nothing to refetch', async () => {
      const task = service.createTask(AGENT_ID, form)
      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)

      service.resumeTask(AGENT_ID, task.id) // already enabled
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()

      await service.pauseTask(AGENT_ID, task.id) // the first pause is real
      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)
      await service.pauseTask(AGENT_ID, task.id) // already paused
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    })

    it('broadcasts when the enable committed but re-arming threw, stays silent when the write itself failed', async () => {
      const task = service.createTask(AGENT_ID, form)
      await service.pauseTask(AGENT_ID, task.id) // reach the disabled state resume operates on
      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)

      // Inject at the real scheduling entry: resumeJobScheduleById commits the
      // enable, then armSchedule → registerSchedule throws — the committed
      // enable must still be broadcast before the error propagates.
      const registerSpy = vi.spyOn(scheduler, 'registerSchedule').mockImplementation(() => {
        throw new Error('register failed')
      })
      expect(() => service.resumeTask(AGENT_ID, task.id)).toThrow('register failed')
      expect(jobScheduleService.getById(task.id)?.enabled).toBe(true)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(taskProjectionEffects(task.id))
      registerSpy.mockRestore()

      // The retry reaches the state-aware no-op: no re-registration, no new broadcast.
      const retryRegisterSpy = vi.spyOn(scheduler, 'registerSchedule')
      expect(service.resumeTask(AGENT_ID, task.id)?.enabled).toBe(true)
      expect(retryRegisterSpy).not.toHaveBeenCalled()
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
      retryRegisterSpy.mockRestore()

      await service.pauseTask(AGENT_ID, task.id) // back to disabled for the write-failure branch
      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)

      const writeSpy = vi.spyOn(jobScheduleService, 'setEnabled').mockImplementation(() => {
        throw new Error('db write failed')
      })
      expect(() => service.resumeTask(AGENT_ID, task.id)).toThrow('db write failed')
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
      writeSpy.mockRestore()
    })

    it('keeps the original error and stays silent when the classification read itself fails', async () => {
      const task = service.createTask(AGENT_ID, form)
      await service.pauseTask(AGENT_ID, task.id)
      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)

      const originalRegisterError = new Error('register failed')
      const registerSpy = vi.spyOn(scheduler, 'registerSchedule').mockImplementation(() => {
        throw originalRegisterError
      })
      // getById serves the entry read and JobManager's post-commit read; fail
      // only the catch's classification read — the third call.
      const realGetById = jobScheduleService.getById.bind(jobScheduleService)
      const getByIdSpy = vi
        .spyOn(jobScheduleService, 'getById')
        .mockImplementationOnce(realGetById)
        .mockImplementationOnce(realGetById)
        .mockImplementation(() => {
          throw new Error('classification read failed')
        })

      let caught: unknown
      try {
        service.resumeTask(AGENT_ID, task.id)
      } catch (error) {
        caught = error
      }

      expect(caught).toBe(originalRegisterError)
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
      registerSpy.mockRestore()
      getByIdSpy.mockRestore()
    })

    it('a repeated pause is a state-aware no-op that never reaches the DB', async () => {
      const task = service.createTask(AGENT_ID, form)
      await service.pauseTask(AGENT_ID, task.id)
      const updatedAtAfterFirst = jobScheduleService.getById(task.id)?.updatedAt
      const setEnabledSpy = vi.spyOn(jobScheduleService, 'setEnabled')

      const again = await service.pauseTask(AGENT_ID, task.id)

      expect(again?.enabled).toBe(false)
      expect(setEnabledSpy).not.toHaveBeenCalled()
      expect(jobScheduleService.getById(task.id)?.updatedAt).toBe(updatedAtAfterFirst)
      setEnabledSpy.mockRestore()
    })

    it('a repeated resume neither re-registers the timer nor resets the interval phase', () => {
      const task = service.createTask(AGENT_ID, form)
      const originalEntry = getIntervalEntry(task.id)
      const updatedAtBefore = jobScheduleService.getById(task.id)?.updatedAt
      const registerSpy = vi.spyOn(scheduler, 'registerSchedule')

      const again = service.resumeTask(AGENT_ID, task.id)

      expect(again?.enabled).toBe(true)
      expect(registerSpy).not.toHaveBeenCalled()
      expect(getIntervalEntry(task.id)).toBe(originalEntry)
      expect(jobScheduleService.getById(task.id)?.updatedAt).toBe(updatedAtBefore)
      registerSpy.mockRestore()
    })

    it('returns null for a non-agent.task schedule', async () => {
      const foreign = jobManager.registerJobSchedule({
        type: 'dummy.other',
        trigger: intervalTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(await service.pauseTask(AGENT_ID, foreign.id)).toBeNull()
      expect(service.resumeTask(AGENT_ID, foreign.id)).toBeNull()
      expect(jobScheduleService.getById(foreign.id)?.enabled).toBe(true)
    })
  })

  // ---------------------------------------------------------------- delete / run

  describe('deleteTask / runTask', () => {
    it('delete removes the row, cascades the subscriptions, and disposes the timer', async () => {
      seedChannel(CHANNEL_ID, AGENT_ID)
      const task = service.createTask(AGENT_ID, { ...form, channelIds: [CHANNEL_ID] })

      expect(await service.deleteTask(AGENT_ID, task.id)).toBe(true)

      expect(jobScheduleService.getById(task.id)).toBeNull()
      expect(subscriptionRows(task.id)).toHaveLength(0)
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)
    })

    it('archives every linked task conversation, cancels queued runs, and preserves ordinary and other task sessions', async () => {
      const task = service.createTask(AGENT_ID, form)
      const other = service.createTask(AGENT_ID, { ...form, name: 'other' })
      const create = (name: string, scheduleId: string | null = null) =>
        agentSessionService.create(
          { agentId: AGENT_ID, name, workspace: { type: 'system' } },
          'conversation',
          scheduleId
        )
      const sticky = create('sticky')
      const fresh = create('fresh', task.id)
      const legacy = create('legacy', task.id)
      const ordinary = create('ordinary')
      const foreign = create('foreign task', other.id)
      dbh.db
        .update(agentSessionTable)
        .set({ isTaskReuseTarget: true, taskId: task.id })
        .where(eq(agentSessionTable.id, sticky.id))
        .run()
      for (const [id, scheduleId, metadata, output, status] of [
        ['fresh', task.id, { sessionId: fresh.id }, null, 'completed'],
        ['legacy', task.id, {}, { sessionId: legacy.id }, 'completed'],
        ['foreign', other.id, { sessionId: foreign.id }, null, 'completed'],
        ['queued', task.id, {}, null, 'pending']
      ] as const) {
        dbh.db
          .insert(jobTable)
          .values({
            id,
            scheduleId,
            metadata,
            output,
            status,
            type: 'agent.task',
            queue: 'agent',
            input: {},
            scheduledAt: Date.now()
          })
          .run()
      }
      expect(await service.deleteTask(AGENT_ID, task.id)).toBe(true)
      expect(jobScheduleService.getById(task.id)).toBeNull()
      expect(jobService.getById('queued')?.status).toBe('cancelled')
      for (const session of [sticky, fresh, legacy]) {
        expect(
          dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id)).get()?.deletedAt
        ).toEqual(expect.any(Number))
      }
      for (const session of [ordinary, foreign]) {
        expect(agentSessionService.getById(session.id).id).toBe(session.id)
      }
      expect(jobScheduleService.getById(other.id)).not.toBeNull()
      for (const session of [sticky, fresh, legacy]) {
        agentSessionService.restore(session.id)
      }
      const restoredIds = agentSessionService
        .listByCursor({ scope: 'ordinary', agentId: AGENT_ID })
        .items.map((session) => session.id)
      expect(restoredIds.sort()).toEqual([ordinary.id, sticky.id, fresh.id, legacy.id].sort())
      expect(jobScheduleService.getById(task.id)).toBeNull()
      expect(jobService.getById('fresh')?.metadata.sessionId).toBe(fresh.id)
      expect(jobService.getById('legacy')?.output).toEqual({ sessionId: legacy.id })
    })

    it('refuses manual runs arriving while deletion is cancelling queued jobs', async () => {
      const task = service.createTask(AGENT_ID, form)
      dbh.db
        .insert(jobTable)
        .values({
          id: 'queued-run',
          scheduleId: task.id,
          status: 'pending',
          type: 'agent.task',
          queue: 'agent',
          input: {},
          scheduledAt: Date.now()
        })
        .run()
      const queued = jobService.list({ scheduleId: task.id })
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let entered!: () => void
      const cancelling = new Promise<void>((resolve) => {
        entered = resolve
      })
      const cancel = jobManager.cancel.bind(jobManager)
      const spy = vi.spyOn(jobManager, 'cancel').mockImplementationOnce(async (...args) => {
        entered()
        await gate
        return cancel(...args)
      })
      const deletion = service.deleteTask(AGENT_ID, task.id)
      await cancelling
      const run = service.runTask(AGENT_ID, task.id)
      release()
      expect(await deletion).toBe(true)
      expect(await run).toBe(false)
      expect(jobService.list({ type: 'agent.task' }).map((job) => job.id)).toEqual(queued.map((job) => job.id))
      expect(jobService.getById(queued[0].id)?.status).toBe('cancelled')
      spy.mockRestore()
    })

    it('finishes an admitted run before deletion takes its cancellation snapshot', async () => {
      const task = service.createTask(AGENT_ID, form)
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let entered!: () => void
      const triggering = new Promise<void>((resolve) => {
        entered = resolve
      })
      const trigger = vi.spyOn(scheduler, 'triggerNow').mockImplementationOnce(async () => {
        entered()
        await gate
        return false
      })
      const run = service.runTask(AGENT_ID, task.id)
      await triggering
      const deletion = service.deleteTask(AGENT_ID, task.id)
      await new Promise<void>((resolve) => setImmediate(resolve))
      const retainedDuringAdmission = jobScheduleService.getById(task.id) !== null
      release()
      const results = await Promise.allSettled([run, deletion])
      trigger.mockRestore()
      expect(retainedDuringAdmission).toBe(true)
      expect(results).toEqual([
        { status: 'fulfilled', value: true },
        { status: 'fulfilled', value: true }
      ])
      expect(jobScheduleService.getById(task.id)).toBeNull()
      expect(jobService.list({ status: ['pending', 'delayed', 'running'] })).toHaveLength(0)
    })

    it('waits for runtime closure before archiving task sessions', async () => {
      const task = service.createTask(AGENT_ID, form)
      const session = agentSessionService.create(
        { agentId: AGENT_ID, name: 'closing task', workspace: { type: 'system' } },
        'conversation',
        task.id
      )
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let entered!: () => void
      const closing = new Promise<void>((resolve) => {
        entered = resolve
      })
      runtime.isSessionBusyForArchive.mockReturnValue(true)
      runtime.closeSessionForArchive.mockImplementationOnce(async () => {
        entered()
        await gate
        runtime.isSessionBusyForArchive.mockReturnValue(false)
      })
      const deletion = service.deleteTask(AGENT_ID, task.id)
      const result = deletion.then(
        (value) => ({ value }),
        (error) => ({ error })
      )
      await Promise.race([closing, result])
      expect(jobScheduleService.getById(task.id)?.enabled).toBe(false)
      expect(agentSessionService.getById(session.id).id).toBe(session.id)
      release()
      expect(await result).toEqual({ value: true })
      expect(jobScheduleService.getById(task.id)).toBeNull()
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id)).get()?.deletedAt
      ).toEqual(expect.any(Number))
    })

    it('rolls back conversation archival if deleting the task fails', async () => {
      const task = service.createTask(AGENT_ID, form)
      const session = agentSessionService.create({ agentId: AGENT_ID, name: 'task', workspace: { type: 'system' } })
      dbh.db
        .update(agentSessionTable)
        .set({ isTaskReuseTarget: true, taskId: task.id })
        .where(eq(agentSessionTable.id, session.id))
        .run()
      const remove = vi.spyOn(jobScheduleService, 'deleteTx').mockImplementationOnce(() => {
        throw new Error('delete failed')
      })
      await expect(service.deleteTask(AGENT_ID, task.id)).rejects.toThrow('delete failed')
      remove.mockRestore()
      expect(jobScheduleService.getById(task.id)?.enabled).toBe(true)
      expect(agentSessionService.getById(session.id).id).toBe(session.id)
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, session.id)).get()?.deletedAt
      ).toBeNull()
    })

    it('deletes every Agent task through JobManager while preserving other agents tasks', async () => {
      seedAgent(OTHER_AGENT_ID)
      const own = service.createTask(AGENT_ID, form)
      const second = service.createTask(AGENT_ID, { ...form, name: 'hourly-rollup' })
      const foreign = service.createTask(OTHER_AGENT_ID, { ...form, name: 'foreign-task' })

      await lifecycle.archiveAgent(AGENT_ID, { archiveSessions: false })
      expect((await lifecycle.purgeAgent(AGENT_ID)).deleted).toBe(true)

      expect(jobScheduleService.getById(own.id)).toBeNull()
      expect(jobScheduleService.getById(second.id)).toBeNull()
      // other agents' schedules are untouched
      expect(jobScheduleService.getById(foreign.id)).not.toBeNull()
      expect(scheduler.has(`schedule:${own.id}`)).toBe(false)
      expect(scheduler.has(`schedule:${second.id}`)).toBe(false)
      expect(scheduler.has(`schedule:${foreign.id}`)).toBe(true)
    })

    it('sweep removes a malformed-template row whose raw agentId still claims ownership', async () => {
      // Ownership is the raw template agentId — the same contract the startup
      // reaper reads. Requiring the full template parse here would strand a
      // bad-workspace row armed on a deleted agent until the next restart.
      seedAgent(OTHER_AGENT_ID)
      const own = service.createTask(AGENT_ID, form)
      const malformed = jobManager.registerJobSchedule({
        type: 'agent.task',
        name: 'task_malformed_template',
        trigger: intervalTrigger,
        // Deliberately violates the agent.task contract: no workspace/timeout/reuseRevision.
        jobInputTemplate: { agentId: AGENT_ID, prompt: 'orphan me' } as never,
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(await service.deleteSchedulesForAgent(AGENT_ID)).toBe(2)

      expect(jobScheduleService.getById(own.id)).toBeNull()
      expect(jobScheduleService.getById(malformed.id)).toBeNull()
    })

    it('rolls back the Agent, schedules and workspace together before retrying a failed deletion', async () => {
      dbh.db
        .insert(agentWorkspaceTable)
        .values({
          id: 'ws-hb-busy',
          name: 'Heartbeat — Agent agent-1',
          path: '/tmp/hb-ws-busy',
          type: 'user',
          orderKey: 'ws-hb-busy'
        })
        .run()
      const first = service.createTask(AGENT_ID, form)
      const second = service.createTask(AGENT_ID, { ...form, name: 'hourly-rollup' })
      jobManager.registerJobSchedule({
        type: 'agent.task',
        name: `heartbeat_${AGENT_ID}`,
        trigger: intervalTrigger,
        jobInputTemplate: {
          agentId: AGENT_ID,
          prompt: '__heartbeat__',
          timeoutMinutes: 2,
          workspace: { type: 'user', workspaceId: 'ws-hb-busy' },
          reuseRevision: 0
        },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      const spy = vi.spyOn(agentWorkspaceService, 'deleteIfUnreferencedTx').mockImplementationOnce(() => {
        throw new Error('workspace cleanup failed')
      })
      try {
        await expect(lifecycle.deleteActiveAgentPermanently(AGENT_ID, false)).rejects.toThrow(
          'workspace cleanup failed'
        )
      } finally {
        spy.mockRestore()
      }

      expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, AGENT_ID)).get()).toBeDefined()
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(3)
      expect(jobScheduleService.getById(first.id)?.enabled).toBe(true)
      expect(jobScheduleService.getById(second.id)?.enabled).toBe(true)
      expect(scheduler.has(`schedule:${first.id}`)).toBe(true)
      expect(scheduler.has(`schedule:${second.id}`)).toBe(true)
      expect(dbh.db.select().from(agentWorkspaceTable).all()).toHaveLength(1)

      expect(await lifecycle.deleteActiveAgentPermanently(AGENT_ID, false)).toMatchObject({ deleted: true })
      expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, AGENT_ID)).get()).toBeUndefined()
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toEqual([])
      expect(dbh.db.select().from(agentWorkspaceTable).all()).toEqual([])
      expect(scheduler.has(`schedule:${first.id}`)).toBe(false)
      expect(scheduler.has(`schedule:${second.id}`)).toBe(false)
    })

    it('deleting an agent also removes the heartbeat workspace row its schedule referenced', async () => {
      dbh.db
        .insert(agentWorkspaceTable)
        .values({
          id: 'ws-hb-1',
          name: 'Heartbeat — Agent agent-1',
          path: '/tmp/hb-ws-agent-1',
          type: 'user',
          orderKey: 'ws-hb-1'
        })
        .run()
      dbh.db
        .insert(agentWorkspaceTable)
        .values({ id: 'ws-user-1', name: 'My workspace', path: '/tmp/user-ws', type: 'user', orderKey: 'ws-user-1' })
        .run()
      jobManager.registerJobSchedule({
        type: 'agent.task',
        name: `heartbeat_${AGENT_ID}`,
        trigger: intervalTrigger,
        jobInputTemplate: {
          agentId: AGENT_ID,
          prompt: '__heartbeat__',
          timeoutMinutes: 2,
          workspace: { type: 'user', workspaceId: 'ws-hb-1' },
          reuseRevision: 0
        },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(await lifecycle.deleteActiveAgentPermanently(AGENT_ID, false)).toMatchObject({ deleted: true })

      // Only the heartbeat workspace goes; an unrelated user workspace stays.
      expect(
        dbh.db
          .select()
          .from(agentWorkspaceTable)
          .all()
          .map((row) => row.id)
      ).toEqual(['ws-user-1'])
    })

    it('also removes the heartbeat workspace of a whitespace-corrupted sentinel row (deletion identity matches repair)', async () => {
      dbh.db
        .insert(agentWorkspaceTable)
        .values({
          id: 'ws-hb-corr',
          name: 'Heartbeat — Agent agent-1',
          path: '/tmp/hb-ws-corr',
          type: 'user',
          orderKey: 'ws-hb-corr'
        })
        .run()
      jobManager.registerJobSchedule({
        type: 'agent.task',
        name: `heartbeat_${AGENT_ID}__disambig0a`,
        trigger: intervalTrigger,
        jobInputTemplate: {
          agentId: AGENT_ID,
          prompt: '  __heartbeat__  ',
          timeoutMinutes: 2,
          workspace: { type: 'user', workspaceId: 'ws-hb-corr' },
          reuseRevision: 0
        },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(await service.deleteSchedulesForAgent(AGENT_ID)).toBe(1)

      expect(dbh.db.select().from(agentWorkspaceTable).all()).toEqual([])
    })

    it('also removes the workspace of a heartbeat row the v1 migration renamed (exact sentinel, non-reserved name)', async () => {
      // #19568 renames all but the first v1 `heartbeat` to `task_<v1Id>`, and
      // sync repairs such a row in place under its migrated name — the reserved
      // name shapes alone would strand its workspace on agent deletion.
      dbh.db
        .insert(agentWorkspaceTable)
        .values({
          id: 'ws-hb-v1renamed',
          name: 'Heartbeat — Agent agent-1',
          path: '/tmp/hb-ws-v1renamed',
          type: 'user',
          orderKey: 'ws-hb-v1renamed'
        })
        .run()
      jobManager.registerJobSchedule({
        type: 'agent.task',
        name: 'task_v1-7',
        trigger: intervalTrigger,
        jobInputTemplate: {
          agentId: AGENT_ID,
          prompt: '__heartbeat__',
          timeoutMinutes: 2,
          workspace: { type: 'user', workspaceId: 'ws-hb-v1renamed' },
          reuseRevision: 0
        },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(await service.deleteSchedulesForAgent(AGENT_ID)).toBe(1)

      expect(dbh.db.select().from(agentWorkspaceTable).all()).toEqual([])
    })

    it('keeps the workspace of an ordinary task whose padded-sentinel prompt sits outside the reserved names', async () => {
      // createTask blocks new padded-sentinel prompts; a row from before that
      // guard (or a manual write) must not have its user workspace swept.
      dbh.db
        .insert(agentWorkspaceTable)
        .values({
          id: 'ws-task-padded',
          name: 'My task workspace',
          path: '/tmp/task-ws-padded',
          type: 'user',
          orderKey: 'ws-task-padded'
        })
        .run()
      jobManager.registerJobSchedule({
        type: 'agent.task',
        name: 'daily-report',
        trigger: intervalTrigger,
        jobInputTemplate: {
          agentId: AGENT_ID,
          prompt: '  __heartbeat__  ',
          timeoutMinutes: 2,
          workspace: { type: 'user', workspaceId: 'ws-task-padded' },
          reuseRevision: 0
        },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(await service.deleteSchedulesForAgent(AGENT_ID)).toBe(1)

      expect(
        dbh.db
          .select()
          .from(agentWorkspaceTable)
          .all()
          .map((row) => row.id)
      ).toEqual(['ws-task-padded'])
    })

    it('keeps a heartbeat workspace row that still has a session bound (no cascade)', async () => {
      dbh.db
        .insert(agentWorkspaceTable)
        .values({
          id: 'ws-hb-shared',
          name: 'Heartbeat — Agent agent-1',
          path: '/tmp/hb-ws-shared',
          type: 'user',
          orderKey: 'ws-hb-shared'
        })
        .run()
      // A session bound to the row — deleting the workspace would cascade it
      // away (agent_session.workspaceId is ON DELETE CASCADE).
      dbh.db
        .insert(agentSessionTable)
        .values({ id: 'sess-1', name: 'kept session', workspaceId: 'ws-hb-shared', orderKey: 'sess-1' })
        .run()
      jobManager.registerJobSchedule({
        type: 'agent.task',
        name: `heartbeat_${AGENT_ID}`,
        trigger: intervalTrigger,
        jobInputTemplate: {
          agentId: AGENT_ID,
          prompt: '__heartbeat__',
          timeoutMinutes: 2,
          workspace: { type: 'user', workspaceId: 'ws-hb-shared' },
          reuseRevision: 0
        },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(await service.deleteSchedulesForAgent(AGENT_ID)).toBe(1)

      // The schedule goes, but the referenced workspace row AND its session stay.
      expect(
        dbh.db
          .select()
          .from(agentWorkspaceTable)
          .all()
          .map((row) => row.id)
      ).toEqual(['ws-hb-shared'])
      expect(
        dbh.db
          .select()
          .from(agentSessionTable)
          .all()
          .map((row) => row.id)
      ).toEqual(['sess-1'])
    })

    it("keeps a heartbeat workspace row referenced by another agent's task schedule", async () => {
      seedAgent(OTHER_AGENT_ID)
      dbh.db
        .insert(agentWorkspaceTable)
        .values({
          id: 'ws-hb-shared',
          name: 'Heartbeat — Agent agent-1',
          path: '/tmp/hb-ws-shared',
          type: 'user',
          orderKey: 'ws-hb-shared'
        })
        .run()
      jobManager.registerJobSchedule({
        type: 'agent.task',
        name: `heartbeat_${AGENT_ID}`,
        trigger: intervalTrigger,
        jobInputTemplate: {
          agentId: AGENT_ID,
          prompt: '__heartbeat__',
          timeoutMinutes: 2,
          workspace: { type: 'user', workspaceId: 'ws-hb-shared' },
          reuseRevision: 0
        },
        catchUpPolicy: { kind: 'skip-missed' }
      })
      // Another agent's task pointing at the same row: deleting the row would
      // leave this template's workspaceId dangling.
      const foreign = service.createTask(OTHER_AGENT_ID, {
        ...form,
        name: 'foreign-on-shared-ws',
        workspace: { type: 'user', workspaceId: 'ws-hb-shared' }
      })

      expect(await service.deleteSchedulesForAgent(AGENT_ID)).toBe(1)

      expect(
        dbh.db
          .select()
          .from(agentWorkspaceTable)
          .all()
          .map((row) => row.id)
      ).toEqual(['ws-hb-shared'])
      expect(jobScheduleService.getById(foreign.id)).not.toBeNull()
    })

    it('keeps a heartbeat workspace row referenced by a channel', async () => {
      dbh.db
        .insert(agentWorkspaceTable)
        .values({
          id: 'ws-hb-shared',
          name: 'Heartbeat — Agent agent-1',
          path: '/tmp/hb-ws-shared',
          type: 'user',
          orderKey: 'ws-hb-shared'
        })
        .run()
      dbh.db
        .insert(agentChannelTable)
        .values({
          id: CHANNEL_ID,
          type: 'telegram',
          name: 'ch on shared ws',
          agentId: AGENT_ID,
          workspace: { type: 'user', workspaceId: 'ws-hb-shared' },
          config: {}
        })
        .run()
      jobManager.registerJobSchedule({
        type: 'agent.task',
        name: `heartbeat_${AGENT_ID}`,
        trigger: intervalTrigger,
        jobInputTemplate: {
          agentId: AGENT_ID,
          prompt: '__heartbeat__',
          timeoutMinutes: 2,
          workspace: { type: 'user', workspaceId: 'ws-hb-shared' },
          reuseRevision: 0
        },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(await service.deleteSchedulesForAgent(AGENT_ID)).toBe(1)

      expect(
        dbh.db
          .select()
          .from(agentWorkspaceTable)
          .all()
          .map((row) => row.id)
      ).toEqual(['ws-hb-shared'])
      // The channel's workspace reference is untouched.
      expect(dbh.db.select().from(agentChannelTable).all()[0]?.workspace).toEqual({
        type: 'user',
        workspaceId: 'ws-hb-shared'
      })
    })

    it('reconciles trashed, restored, and missing Agent schedules without deleting retained tasks', async () => {
      seedAgent(OTHER_AGENT_ID)
      seedAgent('agent-active')
      const trashed = service.createTask(AGENT_ID, form)
      const missing = service.createTask(OTHER_AGENT_ID, { ...form, name: 'missing-agent-task' })
      const restored = service.createTask('agent-active', { ...form, name: 'restored-agent-task' })
      const retained = agentSessionService.create(
        {
          agentId: OTHER_AGENT_ID,
          name: 'Orphaned reuse target',
          workspace: { type: 'system' }
        },
        'conversation',
        missing.id
      )
      dbh.db
        .update(agentSessionTable)
        .set({ isTaskReuseTarget: true })
        .where(eq(agentSessionTable.id, retained.id))
        .run()

      dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, AGENT_ID)).run()
      dbh.db.delete(agentTable).where(eq(agentTable.id, OTHER_AGENT_ID)).run()
      jobScheduleService.update(restored.id, {
        enabled: false,
        metadata: { ...jobScheduleService.getById(restored.id)?.metadata, agentTrash: { resumeOnRestore: true } }
      })
      jobManager.syncJobScheduleTimerById(restored.id)
      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)

      expect(await lifecycle.reconcile()).toBe(3)

      expect(jobScheduleService.getById(trashed.id)).toMatchObject({
        enabled: false,
        metadata: { agentTrash: { resumeOnRestore: true } }
      })
      expect(jobScheduleService.getById(missing.id)).toBeNull()
      expect(dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, retained.id)).get()).toMatchObject({
        taskId: null,
        isTaskReuseTarget: false
      })

      expect(jobScheduleService.getById(restored.id)).toMatchObject({ enabled: true })
      expect(jobScheduleService.getById(restored.id)?.metadata).not.toHaveProperty('agentTrash')
      expect(scheduler.has(`schedule:${trashed.id}`)).toBe(false)
      expect(scheduler.has(`schedule:${missing.id}`)).toBe(false)
      expect(scheduler.has(`schedule:${restored.id}`)).toBe(true)
    })

    it('trashing preserves task configuration and subscriptions, then restores only tasks that were enabled', async () => {
      seedChannel(CHANNEL_ID, AGENT_ID)
      const enabledTask = service.createTask(AGENT_ID, {
        ...form,
        channelIds: [CHANNEL_ID],
        reuseSession: true
      })
      const pausedTask = service.createTask(AGENT_ID, {
        ...form,
        name: 'manually-paused',
        channelIds: [CHANNEL_ID]
      })
      await service.pauseTask(AGENT_ID, pausedTask.id)
      const enabledBeforeTrash = jobScheduleService.getById(enabledTask.id)
      const pausedBeforeTrash = jobScheduleService.getById(pausedTask.id)

      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)
      expect((await lifecycle.archiveAgent(AGENT_ID, { archiveSessions: true })).deleted).toBe(true)

      expect(jobScheduleService.getById(enabledTask.id)).toMatchObject({
        name: enabledBeforeTrash?.name,
        trigger: enabledBeforeTrash?.trigger,
        jobInputTemplate: enabledBeforeTrash?.jobInputTemplate,
        catchUpPolicy: enabledBeforeTrash?.catchUpPolicy,
        enabled: false,
        metadata: {
          ...enabledBeforeTrash?.metadata,
          agentTrash: { resumeOnRestore: true }
        }
      })
      expect(jobScheduleService.getById(pausedTask.id)).toMatchObject({
        name: pausedBeforeTrash?.name,
        trigger: pausedBeforeTrash?.trigger,
        jobInputTemplate: pausedBeforeTrash?.jobInputTemplate,
        catchUpPolicy: pausedBeforeTrash?.catchUpPolicy,
        enabled: false,
        metadata: pausedBeforeTrash?.metadata
      })
      expect(jobScheduleService.getById(pausedTask.id)?.metadata).not.toHaveProperty('agentTrash')
      expect(subscriptionRows(enabledTask.id)).toEqual([{ channelId: CHANNEL_ID, taskId: enabledTask.id }])
      expect(subscriptionRows(pausedTask.id)).toEqual([{ channelId: CHANNEL_ID, taskId: pausedTask.id }])
      expect(scheduler.has(`schedule:${enabledTask.id}`)).toBe(false)
      expect(scheduler.has(`schedule:${pausedTask.id}`)).toBe(false)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-tasks', kind: 'membership', entityIds: [enabledTask.id, pausedTask.id] },
        { endpoint: '/agents/:agentId/tasks', kind: 'membership', entityIds: [enabledTask.id, pausedTask.id] },
        { endpoint: '/agent-tasks/:taskId', entityIds: [enabledTask.id, pausedTask.id] },
        { endpoint: '/agents/:agentId/tasks/:taskId', entityIds: [enabledTask.id, pausedTask.id] },
        { endpoint: '/agent-workspaces', kind: 'membership' }
      ])

      notifyDataApiDataChangeMock.mockClear()
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockResolvedValue(undefined)
      await lifecycle.restoreAgent(AGENT_ID)

      expect(jobScheduleService.getById(enabledTask.id)).toMatchObject({
        enabled: true,
        metadata: enabledBeforeTrash?.metadata
      })
      expect(jobScheduleService.getById(enabledTask.id)?.metadata).not.toHaveProperty('agentTrash')
      expect(jobScheduleService.getById(pausedTask.id)).toMatchObject({
        enabled: false,
        metadata: pausedBeforeTrash?.metadata
      })
      expect(subscriptionRows(enabledTask.id)).toEqual([{ channelId: CHANNEL_ID, taskId: enabledTask.id }])
      expect(subscriptionRows(pausedTask.id)).toEqual([{ channelId: CHANNEL_ID, taskId: pausedTask.id }])
      expect(scheduler.has(`schedule:${enabledTask.id}`)).toBe(true)
      expect(scheduler.has(`schedule:${pausedTask.id}`)).toBe(false)
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-tasks', kind: 'membership', entityIds: [enabledTask.id, pausedTask.id] },
        { endpoint: '/agents/:agentId/tasks', kind: 'membership', entityIds: [enabledTask.id, pausedTask.id] },
        { endpoint: '/agent-tasks/:taskId', entityIds: [enabledTask.id, pausedTask.id] },
        { endpoint: '/agents/:agentId/tasks/:taskId', entityIds: [enabledTask.id, pausedTask.id] },
        { endpoint: '/agent-workspaces', kind: 'membership' }
      ])
    })

    it('detaches a sticky task session trashed with its Agent', async () => {
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })
      const session = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'Scheduled task',
        workspace: { type: 'system' }
      })
      expect(
        service.bindTaskSessionReuse({
          scheduleId: task.id,
          sessionId: session.id,
          agentId: AGENT_ID,
          workspace: { type: 'system' },
          reuseRevision: 0
        })
      ).toBe(true)
      expect(agentTaskService.getTask(AGENT_ID, task.id)?.reuseSessionId).toBe(session.id)

      expect((await lifecycle.archiveAgent(AGENT_ID, { archiveSessions: true })).deleted).toBe(true)
      await lifecycle.restoreAgent(AGENT_ID)

      expect(agentTaskService.getTask(AGENT_ID, task.id)?.reuseSessionId).toBeNull()
      expect(
        dbh.db
          .select({ isTaskReuseTarget: agentSessionTable.isTaskReuseTarget })
          .from(agentSessionTable)
          .where(eq(agentSessionTable.id, session.id))
          .get()
      ).toEqual({ isTaskReuseTarget: false })
    })

    it('trashing and restoring also preserves a legacy task whose template has no workspace', async () => {
      seedChannel(CHANNEL_ID, AGENT_ID)
      const task = jobManager.registerJobSchedule({
        type: 'agent.task',
        name: 'legacy-task-without-workspace',
        trigger: intervalTrigger,
        jobInputTemplate: {
          agentId: AGENT_ID,
          prompt: form.prompt,
          reuseRevision: 0,
          timeoutMinutes: form.timeoutMinutes
        } as JobScheduleRegistrationInput<'agent.task'>['jobInputTemplate'],
        catchUpPolicy: { kind: 'skip-missed' }
      })
      dbh.db.insert(agentChannelTaskTable).values({ channelId: CHANNEL_ID, taskId: task.id }).run()

      expect(scheduler.has(`schedule:${task.id}`)).toBe(true)
      expect(subscriptionRows(task.id)).toEqual([{ channelId: CHANNEL_ID, taskId: task.id }])

      expect((await lifecycle.archiveAgent(AGENT_ID, { archiveSessions: true })).deleted).toBe(true)

      expect(jobScheduleService.getById(task.id)).toMatchObject({
        enabled: false,
        metadata: { agentTrash: { resumeOnRestore: true } }
      })
      expect(subscriptionRows(task.id)).toEqual([{ channelId: CHANNEL_ID, taskId: task.id }])
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)

      await lifecycle.restoreAgent(AGENT_ID)

      expect(jobScheduleService.getById(task.id)).toMatchObject({ enabled: true })
      expect(jobScheduleService.getById(task.id)?.metadata).not.toHaveProperty('agentTrash')
      expect(subscriptionRows(task.id)).toEqual([{ channelId: CHANNEL_ID, taskId: task.id }])
      expect(scheduler.has(`schedule:${task.id}`)).toBe(true)
    })

    it('permanent deletion cleans up a task left behind when trash event handling was interrupted', async () => {
      const task = service.createTask(AGENT_ID, form)
      dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, AGENT_ID)).run()

      expect((await lifecycle.purgeAgent(AGENT_ID)).deleted).toBe(true)

      await vi.waitFor(() => expect(jobScheduleService.getById(task.id)).toBeNull())
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)
    })

    it('retention purge deletes retained schedules and cascades their channel subscriptions', async () => {
      seedChannel(CHANNEL_ID, AGENT_ID)
      const task = service.createTask(AGENT_ID, { ...form, channelIds: [CHANNEL_ID] })
      await lifecycle.archiveAgent(AGENT_ID, { archiveSessions: false })
      expect(jobScheduleService.getById(task.id)).not.toBeNull()
      expect(subscriptionRows(task.id)).toHaveLength(1)

      await lifecycle.purgeExpiredAgents(Number.MAX_SAFE_INTEGER, 10)

      await vi.waitFor(() => expect(jobScheduleService.getById(task.id)).toBeNull())
      expect(subscriptionRows(task.id)).toHaveLength(0)
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)
    })

    it('rejects every by-id task command after its Agent becomes inactive', async () => {
      const enabledTask = service.createTask(AGENT_ID, { ...form, reuseSession: true })
      const pausedTask = service.createTask(AGENT_ID, { ...form, name: 'paused-task' })
      await service.pauseTask(AGENT_ID, pausedTask.id)
      const session = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'Scheduled task',
        workspace: { type: 'system' }
      })
      dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, AGENT_ID)).run()

      expect(service.updateTask(AGENT_ID, enabledTask.id, { name: 'must-not-update' })).toBeNull()
      expect(await service.pauseTask(AGENT_ID, enabledTask.id)).toBeNull()
      expect(service.resumeTask(AGENT_ID, pausedTask.id)).toBeNull()
      expect(await service.runTask(AGENT_ID, enabledTask.id)).toBe(false)
      expect(await service.deleteTask(AGENT_ID, enabledTask.id)).toBe(false)
      expect(
        service.bindTaskSessionReuse({
          scheduleId: enabledTask.id,
          sessionId: session.id,
          agentId: AGENT_ID,
          workspace: { type: 'system' },
          reuseRevision: 0
        })
      ).toBe(false)

      expect(jobScheduleService.getById(enabledTask.id)).toMatchObject({ enabled: true, name: form.name })
      expect(jobScheduleService.getById(pausedTask.id)).toMatchObject({ enabled: false, name: 'paused-task' })
      expect(
        dbh.db
          .select({ isTaskReuseTarget: agentSessionTable.isTaskReuseTarget })
          .from(agentSessionTable)
          .where(eq(agentSessionTable.id, session.id))
          .get()
      ).toEqual({ isTaskReuseTarget: false })
    })

    it('repairs archived owner schedules without enabling them', async () => {
      const task = service.createTask(AGENT_ID, form)
      dbh.db.update(agentTable).set({ deletedAt: Date.now() }).where(eq(agentTable.id, AGENT_ID)).run()

      await lifecycle.reconcile()

      await vi.waitFor(() =>
        expect(jobScheduleService.getById(task.id)).toMatchObject({
          enabled: false,
          metadata: { agentTrash: { resumeOnRestore: true } }
        })
      )
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)
    })

    it('delete and run refuse non-agent.task schedules and foreign tasks', async () => {
      seedAgent(OTHER_AGENT_ID)
      const foreignType = jobManager.registerJobSchedule({
        type: 'dummy.other',
        trigger: intervalTrigger,
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      const foreignAgent = service.createTask(OTHER_AGENT_ID, form)

      expect(await service.deleteTask(AGENT_ID, foreignType.id)).toBe(false)
      expect(await service.deleteTask(AGENT_ID, foreignAgent.id)).toBe(false)
      expect(await service.runTask(AGENT_ID, foreignType.id)).toBe(false)
      expect(await service.runTask(AGENT_ID, foreignAgent.id)).toBe(false)

      expect(jobScheduleService.getById(foreignType.id)).not.toBeNull()
      expect(jobScheduleService.getById(foreignAgent.id)).not.toBeNull()
    })

    it('run fires an owned task', async () => {
      const task = service.createTask(AGENT_ID, form)
      expect(await service.runTask(AGENT_ID, task.id)).toBe(true)
    })
  })

  describe('run retention', () => {
    const DAY = 86_400_000
    const sessionRow = (id: string) => dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, id)).get()
    const runRows = (taskId: string) =>
      dbh.db.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.taskId, taskId)).all()

    function seedRunSession(taskId: string, workspaceId?: string) {
      return agentSessionService.create(
        {
          agentId: AGENT_ID,
          name: 'run',
          workspace: workspaceId ? { type: 'shared', workspaceId } : { type: 'system' }
        },
        'background',
        taskId
      )
    }

    function seedRun(id: string, taskId: string, values: Partial<typeof agentTaskRunTable.$inferInsert> = {}) {
      const at = Date.now() - DAY
      dbh.db
        .insert(agentTaskRunTable)
        .values({
          id,
          taskId,
          agentId: AGENT_ID,
          trigger: 'schedule',
          status: 'completed',
          scheduledAt: at,
          finishedAt: at,
          ...values
        })
        .run()
    }

    // Catches a deleted task leaving run sessions or records behind, failing on a run still stopping, or taking report conversations.
    it('deletes a task with its run sessions and records and keeps its report conversations (AC17)', async () => {
      const task = service.createTask(AGENT_ID, form)
      const bound = agentSessionService.create(
        { agentId: AGENT_ID, name: 'bound', workspace: { type: 'system' } },
        'conversation',
        task.id
      )
      const run = seedRunSession(task.id, bound.workspaceId)
      const report = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'report',
        workspace: { type: 'shared', workspaceId: run.workspaceId }
      })
      seedRun('run', task.id, { runSessionId: run.id, report: 'relayed', reportSessionId: report.id })
      seedRun('missed', task.id, { status: 'missed', trigger: 'missed', missedCount: 2 })
      runtime.isSessionBusyForArchive.mockImplementation((id) => id === run.id)

      expect(await service.deleteTask(AGENT_ID, task.id)).toBe(true)

      expect(sessionRow(run.id)).toBeUndefined()
      expect(sessionRow(bound.id)?.deletedAt).toEqual(expect.any(Number))
      expect(sessionRow(report.id)?.deletedAt).toBeNull()
      expect(runRows(task.id)).toEqual([])
    })

    // Catches a completed run's session waiting for the sweep, a failed one lost before its 7 days, or a busy one torn down.
    it('deletes a completed run session right after the run and keeps failed and busy ones', async () => {
      const task = service.createTask(AGENT_ID, form)
      const completed = seedRunSession(task.id)
      const failed = seedRunSession(task.id)
      const busy = seedRunSession(task.id)
      seedRun('completed', task.id, { runSessionId: completed.id })
      seedRun('failed', task.id, { runSessionId: failed.id, status: 'failed' })
      seedRun('busy', task.id, { runSessionId: busy.id })
      runtime.isSessionBusyForArchive.mockImplementation((id: string) => id === busy.id)

      notifyDataApiDataChangeMock.mockClear()
      for (const runId of ['completed', 'failed', 'busy']) service.releaseRunSession(runId)
      await service.drainInFlight({ timeoutMs: 5000 })

      // An open run list stops offering the deleted session's process.
      const runEffects = notifyDataApiDataChangeMock.mock.calls
        .flatMap(([effects]) => effects)
        .filter((effect) => effect.endpoint === '/agents/:agentId/tasks/:taskId/logs')
      expect(runEffects).toEqual([expect.objectContaining({ kind: 'projection', entityIds: ['completed'] })])
      expect(sessionRow(completed.id)).toBeUndefined()
      expect(sessionRow(failed.id)).toBeDefined()
      expect(sessionRow(busy.id)).toBeDefined()
      expect(new Map(runRows(task.id).map((row) => [row.id, row.runSessionId]))).toEqual(
        new Map([
          ['completed', null],
          ['failed', failed.id],
          ['busy', busy.id]
        ])
      )
    })

    // Catches a run session's environment outliving it: nobody is asked about it, unlike a user's deletion.
    it('releases the environment of a deleted run session that no other session uses', async () => {
      const release = vi.spyOn(workspaceEnvironmentService, 'releaseUnreferenced').mockResolvedValue()
      const task = service.createTask(AGENT_ID, form)
      const run = seedRunSession(task.id)
      dbh.db
        .insert(agentWorkspaceEnvironmentTable)
        .values({
          id: 'env-run',
          workspaceId: run.workspaceId,
          name: 'Env',
          path: '/tmp/env/run',
          pluginId: 'plugin',
          provisionerId: 'provisioner'
        })
        .run()
      dbh.db.update(agentSessionTable).set({ environmentId: 'env-run' }).where(eq(agentSessionTable.id, run.id)).run()
      seedRun('completed', task.id, { runSessionId: run.id })

      service.releaseRunSession('completed')
      await service.drainInFlight({ timeoutMs: 5000 })

      expect(sessionRow(run.id)).toBeUndefined()
      expect(release).toHaveBeenCalledWith(['env-run'])
      release.mockRestore()
    })

    // Catches the sweep deleting a session too early, stopping at a busy one, or keeping records forever.
    it('sweeps expired run sessions one at a time and purges old records', async () => {
      const task = service.createTask(AGENT_ID, form)
      const sessions = Object.fromEntries(
        ['leftover', 'busy', 'failedOld', 'failedNew'].map((name) => [name, seedRunSession(task.id).id])
      )
      seedRun('a-busy', task.id, { runSessionId: sessions.busy })
      seedRun('b-leftover', task.id, { runSessionId: sessions.leftover })
      seedRun('c-failed-old', task.id, {
        runSessionId: sessions.failedOld,
        status: 'failed',
        finishedAt: Date.now() - 8 * DAY
      })
      seedRun('d-failed-new', task.id, {
        runSessionId: sessions.failedNew,
        status: 'failed',
        finishedAt: Date.now() - 6 * DAY
      })
      seedRun('e-old', task.id, { scheduledAt: Date.now() - 181 * DAY })
      runtime.isSessionBusyForArchive.mockImplementation((id: string) => id === sessions.busy)
      notifyDataApiDataChangeMock.mockClear()

      await expect(
        agentTaskRunRetentionJobHandler.execute({
          jobId: 'sweep',
          input: {},
          signal: new AbortController().signal
        } as never)
      ).resolves.toEqual({ deletedSessions: 2, deferredSessions: 1, purgedRecords: 1 })

      const runEffects = notifyDataApiDataChangeMock.mock.calls
        .flatMap(([effects]) => effects)
        .filter((effect) => effect.endpoint === '/agents/:agentId/tasks/:taskId/logs')
        .map((effect) => [effect.kind, ...effect.entityIds])
      expect(runEffects).toEqual([
        ['projection', 'b-leftover'],
        ['projection', 'c-failed-old'],
        ['membership', 'e-old']
      ])

      expect(sessionRow(sessions.leftover)).toBeUndefined()
      expect(sessionRow(sessions.failedOld)).toBeUndefined()
      expect(sessionRow(sessions.busy)).toBeDefined()
      expect(sessionRow(sessions.failedNew)).toBeDefined()
      expect(
        runRows(task.id)
          .map((row) => row.id)
          .sort()
      ).toEqual(['a-busy', 'b-leftover', 'c-failed-old', 'd-failed-new'])
    })

    // Catches a sweep that handles one batch a day while expired sessions pile up behind it.
    it('sweeps past a full batch of expired run sessions', async () => {
      const task = service.createTask(AGENT_ID, form)
      const bound = agentSessionService.create(
        { agentId: AGENT_ID, name: 'bound', workspace: { type: 'system' } },
        'conversation',
        task.id
      )
      for (let index = 0; index < 51; index++) {
        const run = seedRunSession(task.id, bound.workspaceId)
        seedRun(`run-${String(index).padStart(2, '0')}`, task.id, { runSessionId: run.id })
      }

      await expect(
        agentTaskRunRetentionJobHandler.execute({
          jobId: 'sweep',
          input: {},
          signal: new AbortController().signal
        } as never)
      ).resolves.toMatchObject({ deletedSessions: 51, deferredSessions: 0 })
      expect(runRows(task.id).every((row) => row.runSessionId === null)).toBe(true)
    })

    // Catches crash-replaced or shutdown-skipped background run sessions no audit record links staying around forever.
    it('sweeps orphaned unlinked background task sessions past the grace period and keeps fresh ones', async () => {
      const task = service.createTask(AGENT_ID, form)
      const oldOrphan = seedRunSession(task.id)
      const freshOrphan = seedRunSession(task.id)
      dbh.db
        .update(agentSessionTable)
        .set({ createdAt: Date.now() - ORPHAN_RUN_SESSION_GRACE_MS - 60_000 })
        .where(eq(agentSessionTable.id, oldOrphan.id))
        .run()

      await expect(
        agentTaskRunRetentionJobHandler.execute({
          jobId: 'sweep',
          input: {},
          signal: new AbortController().signal
        } as never)
      ).resolves.toEqual({ deletedSessions: 1, deferredSessions: 0, purgedRecords: 0 })

      expect(sessionRow(oldOrphan.id)).toBeUndefined()
      expect(sessionRow(freshOrphan.id)).toBeDefined()
    })

    // Catches one more sweep schedule row on every launch.
    it('registers the daily sweep once across launches', () => {
      const register = (service as unknown as { registerRunRetention(): void }).registerRunRetention.bind(service)
      register()
      register()
      expect(jobScheduleService.listAll({ type: AGENT_TASK_RUN_RETENTION_JOB })).toHaveLength(1)
    })
  })
})
