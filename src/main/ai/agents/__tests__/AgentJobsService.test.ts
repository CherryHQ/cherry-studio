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
import { agentTaskConversationTable } from '@data/db/schemas/agentTaskConversation'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceEnvironmentTable } from '@data/db/schemas/agentWorkspaceEnvironment'
import { jobTable } from '@data/db/schemas/job'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentTaskConversationService } from '@data/services/AgentTaskConversationService'
import { agentTaskService, taskPauseReason, writeCircuitBreakerPaused } from '@data/services/AgentTaskService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { JobManager } from '@main/core/job/JobManager'
import type { JobScheduleRegistrationInput } from '@main/core/job/types'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import type { Trigger } from '@shared/data/api/schemas/jobs'
import { JOB_ERROR_CODES } from '@shared/data/api/schemas/jobs'
import type { AgentTaskForm } from '@shared/ipc/schemas/ai'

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

// The real handler pulls in the whole runAgentTask execution chain; the
// service under test only needs SOME registered handler for 'agent.task'.
vi.mock('../runAgentTask', () => ({ runAgentTask: vi.fn(async () => ({})) }))

import { AgentJobsService, AgentTaskDomainError } from '../AgentJobsService'
import { AgentLifecycleService, AgentSessionArchiveBusyError } from '../AgentLifecycleService'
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
  const isSessionBusyForArchive = vi.fn<(sessionId: string) => boolean>(() => false)
  const runtime = {
    getSessionBusyState: (sessionId: string, options?: { scope?: string }) =>
      (options?.scope === 'archive' ? isSessionBusyForArchive(sessionId) : false)
        ? { busy: true as const, reason: 'foreground_busy' as const }
        : { busy: false as const },
    isSessionBusy: () => false,
    isSessionBusyForArchive,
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
    { endpoint: '/agent-task-conversations', kind: 'membership' },
    { endpoint: '/agent-task-runs', kind: 'projection' },
    { endpoint: '/agent-task-runs/attention' },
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
    const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/task-visibility')
    agentSessionService.create(
      { agentId: AGENT_ID, name: 'Background', workspace: { type: 'user', workspaceId: workspace.id } },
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

  it('defaults the guard to always and persists guard create/update into the job template', () => {
    const task = service.createTask(AGENT_ID, form)
    expect(task.guard).toEqual({ type: 'always' })

    const updated = service.updateTask(AGENT_ID, task.id, { guard: { type: 'file_changed', path: '/tmp/a.txt' } })
    expect(updated?.guard).toEqual({ type: 'file_changed', path: '/tmp/a.txt' })
    expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({
      guard: { type: 'file_changed', path: '/tmp/a.txt' }
    })

    expect(service.updateTask(AGENT_ID, task.id, { name: 'renamed' })?.guard).toEqual({
      type: 'file_changed',
      path: '/tmp/a.txt'
    })
  })

  it('keeps an agent-set workspaceRoot when a rename resubmits the unchanged file guard', () => {
    const guard = { type: 'file_changed' as const, path: '/ws/report.json', workspaceRoot: '/ws' }
    const task = service.createTask(AGENT_ID, { ...form, guard })

    // The edit form rebuilds the guard from its displayed fields, so the root is missing.
    const renamed = service.updateTask(AGENT_ID, task.id, {
      name: 'renamed',
      guard: { type: 'file_changed', path: '/ws/report.json' }
    })

    expect(renamed?.guard).toEqual(guard)
    expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ guard })

    // A path the user edits is the user's own authority: no root is carried over.
    const edited = service.updateTask(AGENT_ID, task.id, { guard: { type: 'file_changed', path: '/other/x.json' } })
    expect(edited?.guard).toEqual({ type: 'file_changed', path: '/other/x.json' })
  })

  it('keeps an agent-persisted command guard pending until the user approves the exact command', () => {
    const command = 'check-something --flag'
    const task = service.createTask(AGENT_ID, { ...form, guard: { type: 'command', command } })
    expect(task.guard).toEqual({ type: 'command', command })
    expect(task.guardApproval).toBeNull()

    // A stale dialog (command changed underneath) approves nothing.
    expect(() => service.approveTaskGuardCommand(AGENT_ID, task.id, 'other-command')).toThrow(/changed/)

    const approved = service.approveTaskGuardCommand(AGENT_ID, task.id, command)
    expect(approved?.guardApproval?.command).toBe(command)
    expect(jobScheduleService.getById(task.id)?.metadata?.guardApproval).toMatchObject({ command })
  })

  it('auto-approves a command guard saved through the user-originated settings form', () => {
    const command = 'user-typed-command'
    const task = service.createTask(
      AGENT_ID,
      { ...form, guard: { type: 'command', command } },
      { guardApprovedByUser: true }
    )
    expect(task.guardApproval?.command).toBe(command)

    // A user-originated edit of the command re-approves in the same save.
    const edited = service.updateTask(
      AGENT_ID,
      task.id,
      { guard: { type: 'command', command: 'user-typed-v2' } },
      { guardApprovedByUser: true }
    )
    expect(edited?.guardApproval?.command).toBe('user-typed-v2')
  })

  it('drops the approval when an agent-origin edit changes the command, and keeps it otherwise', () => {
    const command = 'original-command'
    const task = service.createTask(
      AGENT_ID,
      { ...form, guard: { type: 'command', command } },
      { guardApprovedByUser: true }
    )
    expect(task.guardApproval?.command).toBe(command)

    // Unrelated update: approval survives.
    const renamed = service.updateTask(AGENT_ID, task.id, { name: 'renamed' })
    expect(renamed?.guardApproval?.command).toBe(command)

    // Agent-origin command change: approval is dropped (re-approval required).
    const edited = service.updateTask(AGENT_ID, task.id, { guard: { type: 'command', command: 'agent-supplied-v2' } })
    expect(edited?.guard).toEqual({ type: 'command', command: 'agent-supplied-v2' })
    expect(edited?.guardApproval).toBeNull()
    expect(jobScheduleService.getById(task.id)?.metadata?.guardApproval).toBeUndefined()

    // Switching away from a command guard also drops the record.
    service.approveTaskGuardCommand(AGENT_ID, task.id, 'agent-supplied-v2')
    const switched = service.updateTask(AGENT_ID, task.id, { guard: { type: 'file_changed', path: '/tmp/a.txt' } })
    expect(switched?.guardApproval).toBeNull()
    expect(jobScheduleService.getById(task.id)?.metadata?.guardApproval).toBeUndefined()
  })

  it('rejects approving a guard that is not a command guard', () => {
    const task = service.createTask(AGENT_ID, form)
    expect(() => service.approveTaskGuardCommand(AGENT_ID, task.id, 'anything')).toThrow(/no command guard/)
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

  describe('guard admission metadata', () => {
    it('records overlapping admissions with a monotone watermark and per-job membership', () => {
      const task = service.createTask(AGENT_ID, form)
      for (const id of ['j-a', 'j-b'])
        jobService.create({
          id,
          type: 'agent.task',
          status: 'running',
          queue: 'default',
          scheduledAt: Date.now(),
          input: {},
          maxAttempts: 1,
          scheduleId: task.id
        })

      service.recordTaskExecutionStart({ scheduleId: task.id, startedAtMs: 1000, jobId: 'j-a' })
      service.recordTaskExecutionStart({ scheduleId: task.id, startedAtMs: 2000, jobId: 'j-b' })

      let metadata = jobScheduleService.getById(task.id)?.metadata
      expect(metadata?.lastExecutedRunStartedAt).toBe(2000)
      expect(metadata?.lastExecutedRunJobId).toBe('j-b')
      expect(metadata?.lastAdmittedRunJobIds).toEqual(['j-a', 'j-b'])

      // A crash replay of the older job re-admits with its own start time: the
      // watermark must not regress below the newer admission.
      service.recordTaskExecutionStart({ scheduleId: task.id, startedAtMs: 1500, jobId: 'j-a' })
      metadata = jobScheduleService.getById(task.id)?.metadata
      expect(metadata?.lastExecutedRunStartedAt).toBe(2000)
      expect(metadata?.lastAdmittedRunJobIds).toEqual(['j-a', 'j-b'])
    })

    it('clears membership only at durable terminal and keeps the watermark', () => {
      const task = service.createTask(AGENT_ID, form)
      for (const id of ['j-a', 'j-b'])
        jobService.create({
          id,
          type: 'agent.task',
          status: 'running',
          queue: 'default',
          scheduledAt: Date.now(),
          input: {},
          maxAttempts: 1,
          scheduleId: task.id
        })
      service.recordTaskExecutionStart({ scheduleId: task.id, startedAtMs: 1000, jobId: 'j-a' })
      service.recordTaskExecutionStart({ scheduleId: task.id, startedAtMs: 2000, jobId: 'j-b' })

      service.clearTaskAdmission({ scheduleId: task.id, jobId: 'j-a' })
      let metadata = jobScheduleService.getById(task.id)?.metadata
      expect(metadata?.lastAdmittedRunJobIds).toEqual(['j-b'])
      expect(metadata?.lastExecutedRunStartedAt).toBe(2000)
      expect(metadata?.lastExecutedRunJobId).toBe('j-b')

      service.clearTaskAdmission({ scheduleId: task.id, jobId: 'j-b' })
      metadata = jobScheduleService.getById(task.id)?.metadata
      expect(metadata?.lastAdmittedRunJobIds).toBeUndefined()
      expect(metadata?.lastExecutedRunStartedAt).toBe(2000)
    })

    it('does not rewrite the schedule when a never-admitted job settles', () => {
      const task = service.createTask(AGENT_ID, form)
      const before = jobScheduleService.getById(task.id)
      service.clearTaskAdmission({ scheduleId: task.id, jobId: 'skipped-job' })
      const after = jobScheduleService.getById(task.id)
      expect(after?.updatedAt).toBe(before?.updatedAt)
      expect(after?.metadata).toEqual(before?.metadata)
    })

    it('reconciles recovered terminal and pruned admissions while preserving replayable jobs', () => {
      const task = service.createTask(AGENT_ID, form)
      const now = Date.now()
      for (const [id, status] of [
        ['cancelled-admission', 'cancelled'],
        ['running-admission', 'running'],
        ['pending-admission', 'pending'],
        ['new-admission', 'running']
      ] as const) {
        jobService.create({
          id,
          type: 'agent.task',
          status,
          queue: 'default',
          scheduledAt: now,
          input: {},
          maxAttempts: 1,
          scheduleId: task.id,
          ...(status === 'cancelled' ? { finishedAt: now } : {})
        })
      }
      jobScheduleService.update(task.id, {
        metadata: {
          lastExecutedRunStartedAt: 1000,
          lastAdmittedRunJobIds: ['cancelled-admission', 'pruned-admission', 'running-admission', 'pending-admission']
        }
      })
      service.recordTaskExecutionStart({ scheduleId: task.id, startedAtMs: 2000, jobId: 'new-admission' })
      expect(jobScheduleService.getById(task.id)?.metadata.lastAdmittedRunJobIds).toEqual([
        'running-admission',
        'pending-admission',
        'new-admission'
      ])
    })

    it('persists a recovered baseline without lowering a newer watermark', () => {
      const task = service.createTask(AGENT_ID, form)

      service.persistRecoveredTaskBaseline({ scheduleId: task.id, baselineMs: 5000 })
      let metadata = jobScheduleService.getById(task.id)?.metadata
      expect(metadata?.lastExecutedRunStartedAt).toBe(5000)
      // The baseline is not an admission: no slot, no membership.
      expect(metadata?.lastExecutedRunJobId).toBeUndefined()
      expect(metadata?.lastAdmittedRunJobIds).toBeUndefined()

      service.recordTaskExecutionStart({ scheduleId: task.id, startedAtMs: 9000, jobId: 'j-x' })
      service.persistRecoveredTaskBaseline({ scheduleId: task.id, baselineMs: 5000 })
      metadata = jobScheduleService.getById(task.id)?.metadata
      expect(metadata?.lastExecutedRunStartedAt).toBe(9000)
    })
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

    // Catches a task carrying the retired heartbeat's prompt, which the next startup would convert or delete.
    it('refuses the retired heartbeat prompt, even padded, on create and update without writing', () => {
      expect(() => service.createTask(AGENT_ID, { ...form, prompt: '  __heartbeat__  ' })).toThrow(
        'reserved for the retired Agent heartbeat'
      )
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(0)
      const task = service.createTask(AGENT_ID, form)
      expect(() => service.updateTask(AGENT_ID, task.id, { prompt: ' __heartbeat__ ' })).toThrow(
        'reserved for the retired Agent heartbeat'
      )
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ prompt: form.prompt })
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

    // #21190: the chosen conversation, not a new one, must receive the reports and lend its workspace.
    it('binds a chosen conversation on create and takes its workspace', () => {
      const workspace = agentWorkspaceService.findOrCreateByPath('/tmp/chosen-conversation')
      const chosen = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'Planning',
        workspace: { type: 'user', workspaceId: workspace.id }
      })

      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true, reuseSessionId: chosen.id })

      expect(task).toMatchObject({ reuseSession: true, reuseSessionId: chosen.id })
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({
        workspace: { type: 'user', workspaceId: workspace.id }
      })
    })

    // Catches a conversation another task binds being refused, or a background or foreign session accepted.
    it("binds a conversation another task binds and refuses a background session or another Agent's conversation", () => {
      const owner = service.createTask(AGENT_ID, { ...form, name: 'Inbox check', reuseSession: true })
      const shared = bindSession(owner.id)
      const background = agentSessionService.create(
        { agentId: AGENT_ID, name: 'Run', workspace: { type: 'system' } },
        'background'
      )
      seedAgent(OTHER_AGENT_ID)
      const foreign = agentSessionService.create({
        agentId: OTHER_AGENT_ID,
        name: 'Elsewhere',
        workspace: { type: 'system' }
      })
      const before = jobScheduleService.listAll().length

      for (const sessionId of [background.id, foreign.id]) {
        expect(() => service.createTask(AGENT_ID, { ...form, reuseSession: true, reuseSessionId: sessionId })).toThrow(
          'Conversation not found'
        )
      }
      expect(jobScheduleService.listAll()).toHaveLength(before)

      const second = service.createTask(AGENT_ID, { ...form, reuseSession: true, reuseSessionId: shared })
      expect(second.reuseSessionId).toBe(shared)
      expect(agentSessionService.getByTaskScheduleId(owner.id)?.id).toBe(shared)
    })

    it('keeps binding revisions on task reads and out of command responses', async () => {
      const chosen = agentSessionService.create({ agentId: AGENT_ID, name: 'Planning', workspace: { type: 'system' } })
      const created = service.createTask(AGENT_ID, { ...form, reuseSession: true, reuseSessionId: chosen.id })
      const detail = () => agentTaskService.getTaskDetail(created.id)
      expect(created).not.toHaveProperty('reuseRevision')
      expect(detail()?.reuseRevision).toBe(0)
      const renamed = service.updateTask(AGENT_ID, created.id, { name: 'Renamed' })
      expect(renamed).toMatchObject({ name: 'Renamed' })
      expect(renamed).not.toHaveProperty('reuseRevision')
      expect(await service.pauseTask(AGENT_ID, created.id)).not.toHaveProperty('reuseRevision')
      expect(service.resumeTask(AGENT_ID, created.id)).not.toHaveProperty('reuseRevision')
      expect(detail()?.reuseRevision).toBe(0)
      service.updateTask(AGENT_ID, created.id, { reuseSession: false })
      expect(detail()?.reuseRevision).toBe(1)
      service.updateTask(AGENT_ID, created.id, { reuseSession: true, reuseSessionId: chosen.id })
      expect(detail()).toMatchObject({ reuseSessionId: chosen.id, reuseRevision: 2 })
      service.updateTask(AGENT_ID, created.id, { reuseSessionId: chosen.id })
      expect(agentTaskService.listAllTasks().tasks.find((task) => task.id === created.id)?.reuseRevision).toBe(2)
    })

    it('rebinds to a chosen conversation on update and drops the binding on null', () => {
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })
      const previous = bindSession(task.id)
      const chosen = agentSessionService.create({ agentId: AGENT_ID, name: 'Planning', workspace: { type: 'system' } })

      const rebound = service.updateTask(AGENT_ID, task.id, { reuseSessionId: chosen.id })
      expect(rebound?.reuseSessionId).toBe(chosen.id)
      expect(agentSessionService.getById(previous)).toMatchObject({ id: previous })
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ reuseRevision: 1 })
      expect(service.updateTask(AGENT_ID, task.id, { reuseSessionId: chosen.id })?.reuseSessionId).toBe(chosen.id)
      expect(readReuse(task.id)).toMatchObject({ revision: 1 })

      const cleared = service.updateTask(AGENT_ID, task.id, { reuseSessionId: null })
      expect(cleared).toMatchObject({ reuseSession: true, reuseSessionId: null })
      expect(readReuse(task.id)).toMatchObject({ revision: 2 })
    })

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
        { endpoint: '/agent-sessions', kind: 'projection' },
        { endpoint: '/agent-tasks', kind: 'projection', entityIds: [task.id] },
        { endpoint: '/agents/:agentId/tasks', kind: 'projection', entityIds: [task.id] },
        { endpoint: '/agent-tasks/:taskId', entityIds: [task.id] },
        { endpoint: '/agents/:agentId/tasks/:taskId', entityIds: [task.id] },
        { endpoint: '/agent-task-conversations', kind: 'membership' },
        { endpoint: '/agent-task-runs', kind: 'projection' },
        { endpoint: '/agent-task-runs/attention' },
        { endpoint: '/agent-workspaces', kind: 'membership' }
      ])
    })

    // A bound session keeps its own workspace, so without this the user would
    // repoint the task at workspace B and watch it keep working in A.
    it('clears the bound session when the workspace changes, keeping reuse on', () => {
      const ws = agentWorkspaceService.findOrCreateByPath('/tmp/ws-9-clear-bound')
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })
      bindSession(task.id)

      const updated = service.updateTask(AGENT_ID, task.id, {
        workspace: { type: 'user', workspaceId: ws.id }
      })

      expect(updated?.reuseSession).toBe(true)
      expect(updated?.reuseSessionId).toBeNull()
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({
        workspace: { type: 'user', workspaceId: ws.id }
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
      const ws = agentWorkspaceService.findOrCreateByPath('/tmp/ws-9-reuse-revision')
      const task = service.createTask(AGENT_ID, { ...form, reuseSession: true })

      service.updateTask(AGENT_ID, task.id, { name: 'renamed' })
      expect(readReuse(task.id)).toMatchObject({ revision: 0 })

      service.updateTask(AGENT_ID, task.id, { workspace: { type: 'user', workspaceId: ws.id } })
      expect(readReuse(task.id)).toMatchObject({ enabled: true, revision: 1 })
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ reuseRevision: 1 })

      service.updateTask(AGENT_ID, task.id, { workspace: { type: 'user', workspaceId: ws.id } })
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

    // Catches deleting a task archiving a conversation the user did not ask to delete, or leaving its links behind.
    it('keeps the task conversations, drops their links, cancels queued runs, and preserves other tasks', async () => {
      const task = service.createTask(AGENT_ID, form)
      const other = service.createTask(AGENT_ID, { ...form, name: 'other' })
      const create = (name: string) =>
        agentSessionService.create({ agentId: AGENT_ID, name, workspace: { type: 'system' } })
      const sticky = create('sticky')
      const fresh = create('fresh')
      const legacy = create('legacy')
      const ordinary = create('ordinary')
      const foreign = create('foreign task')
      dbh.db.transaction((tx) => {
        expect(
          agentSessionService.bindTaskScheduleTx(tx, {
            sessionId: sticky.id,
            taskScheduleId: task.id,
            expectedAgentId: AGENT_ID
          })
        ).toBe(true)
        agentTaskConversationService.linkTx(tx, task.id, fresh.id)
        agentTaskConversationService.linkTx(tx, task.id, legacy.id)
        agentTaskConversationService.linkTx(tx, other.id, foreign.id)
      })
      dbh.db
        .insert(jobTable)
        .values({
          id: 'queued',
          scheduleId: task.id,
          metadata: {},
          status: 'pending',
          type: 'agent.task',
          queue: 'agent',
          input: {},
          scheduledAt: Date.now()
        })
        .run()
      runtime.closeSessionForArchive.mockClear()
      expect(await service.deleteTask(AGENT_ID, task.id)).toBe(true)
      expect(jobScheduleService.getById(task.id)).toBeNull()
      expect(jobService.getById('queued')?.status).toBe('cancelled')
      expect(runtime.closeSessionForArchive).not.toHaveBeenCalled()
      expect(
        agentSessionService
          .listByCursor({ agentId: AGENT_ID })
          .items.map((session) => session.id)
          .sort()
      ).toEqual([sticky.id, fresh.id, legacy.id, ordinary.id, foreign.id].sort())
      expect(dbh.db.select().from(agentTaskConversationTable).all()).toEqual([
        expect.objectContaining({ taskId: other.id, sessionId: foreign.id })
      ])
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

    it('rolls back conversation archival if deleting the task fails', async () => {
      const task = service.createTask(AGENT_ID, form)
      const session = agentSessionService.create({ agentId: AGENT_ID, name: 'task', workspace: { type: 'system' } })
      dbh.db.transaction((tx) =>
        agentSessionService.bindTaskScheduleTx(tx, {
          sessionId: session.id,
          taskScheduleId: task.id,
          expectedAgentId: AGENT_ID
        })
      )
      const remove = vi.spyOn(jobScheduleService, 'deleteTx').mockImplementationOnce(() => {
        throw new Error('delete failed')
      })
      await expect(service.deleteTask(AGENT_ID, task.id, { deleteConversations: true })).rejects.toThrow(
        'delete failed'
      )
      remove.mockRestore()
      expect(jobScheduleService.getById(task.id)?.enabled).toBe(true)
      expect(agentSessionService.getByTaskScheduleId(task.id)?.id).toBe(session.id)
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

      expect(await lifecycle.deleteActiveAgentPermanently(AGENT_ID, false)).toMatchObject({ deleted: true })

      expect(jobScheduleService.getById(own.id)).toBeNull()
      expect(jobScheduleService.getById(malformed.id)).toBeNull()
    })

    it('rolls back the Agent and its schedules together before retrying a failed deletion', async () => {
      const first = service.createTask(AGENT_ID, form)
      const second = service.createTask(AGENT_ID, { ...form, name: 'hourly-rollup' })
      const original = agentTaskService.setOwnerStateTx.bind(agentTaskService)
      const spy = vi.spyOn(agentTaskService, 'setOwnerStateTx').mockImplementationOnce((...args) => {
        original(...args)
        throw new Error('schedule cleanup failed')
      })
      try {
        await expect(lifecycle.deleteActiveAgentPermanently(AGENT_ID, false)).rejects.toThrow('schedule cleanup failed')
      } finally {
        spy.mockRestore()
      }

      expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, AGENT_ID)).get()).toBeDefined()
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toHaveLength(2)
      expect(jobScheduleService.getById(first.id)?.enabled).toBe(true)
      expect(jobScheduleService.getById(second.id)?.enabled).toBe(true)
      expect(scheduler.has(`schedule:${first.id}`)).toBe(true)
      expect(scheduler.has(`schedule:${second.id}`)).toBe(true)

      expect(await lifecycle.deleteActiveAgentPermanently(AGENT_ID, false)).toMatchObject({ deleted: true })
      expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, AGENT_ID)).get()).toBeUndefined()
      expect(jobScheduleService.listAll({ type: 'agent.task' })).toEqual([])
      expect(scheduler.has(`schedule:${first.id}`)).toBe(false)
      expect(scheduler.has(`schedule:${second.id}`)).toBe(false)
    })

    it('reconciles trashed, restored, and missing Agent schedules without deleting retained tasks', async () => {
      seedAgent(OTHER_AGENT_ID)
      seedAgent('agent-active')
      const trashed = service.createTask(AGENT_ID, form)
      const missing = service.createTask(OTHER_AGENT_ID, { ...form, name: 'missing-agent-task' })
      const restored = service.createTask('agent-active', { ...form, name: 'restored-agent-task' })
      const retained = agentSessionService.create({
        agentId: OTHER_AGENT_ID,
        name: 'Orphaned reuse target',
        workspace: { type: 'system' }
      })
      dbh.db
        .insert(agentTaskConversationTable)
        .values({ taskId: missing.id, sessionId: retained.id, isBound: true, createdAt: 1, updatedAt: 1 })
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
        deletedAt: null
      })
      expect(dbh.db.select().from(agentTaskConversationTable).all()).toEqual([])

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
        { endpoint: '/agent-task-conversations', kind: 'membership' },
        { endpoint: '/agent-task-runs', kind: 'membership' },
        { endpoint: '/agent-task-runs/attention' },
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
        { endpoint: '/agent-task-conversations', kind: 'membership' },
        { endpoint: '/agent-task-runs', kind: 'membership' },
        { endpoint: '/agent-task-runs/attention' },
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
      dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, task.id, session.id))

      expect((await lifecycle.archiveAgent(AGENT_ID, { archiveSessions: true })).deleted).toBe(true)
      await lifecycle.restoreAgent(AGENT_ID)

      expect(agentTaskService.getTask(AGENT_ID, task.id)?.reuseSessionId).toBeNull()
      expect(
        dbh.db
          .select({
            taskId: agentTaskConversationTable.taskId,
            isBound: agentTaskConversationTable.isBound,
            hasDelivered: agentTaskConversationTable.hasDelivered
          })
          .from(agentTaskConversationTable)
          .where(eq(agentTaskConversationTable.sessionId, session.id))
          .all()
      ).toEqual([{ taskId: task.id, isBound: false, hasDelivered: true }])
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
          .select()
          .from(agentTaskConversationTable)
          .where(eq(agentTaskConversationTable.sessionId, session.id))
          .all()
      ).toEqual([])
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
    it('deletes a task with its run sessions, records and links and keeps its conversations (AC17)', async () => {
      const task = service.createTask(AGENT_ID, form)
      const bound = agentSessionService.create({ agentId: AGENT_ID, name: 'bound', workspace: { type: 'system' } })
      const run = seedRunSession(task.id, bound.workspaceId)
      const report = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'report',
        workspace: { type: 'shared', workspaceId: run.workspaceId }
      })
      dbh.db.transaction((tx) => {
        agentSessionService.bindTaskScheduleTx(tx, {
          sessionId: bound.id,
          taskScheduleId: task.id,
          expectedAgentId: AGENT_ID
        })
        agentTaskConversationService.linkTx(tx, task.id, report.id)
      })
      seedRun('run', task.id, { runSessionId: run.id, report: 'relayed', reportSessionId: report.id })
      seedRun('missed', task.id, { status: 'missed', trigger: 'missed', missedCount: 2 })
      runtime.isSessionBusyForArchive.mockImplementation((id) => id === run.id)

      expect(await service.deleteTask(AGENT_ID, task.id)).toBe(true)

      expect(sessionRow(run.id)).toBeUndefined()
      expect(sessionRow(bound.id)?.deletedAt).toBeNull()
      expect(sessionRow(report.id)?.deletedAt).toBeNull()
      expect(runRows(task.id)).toEqual([])
      expect(dbh.db.select().from(agentTaskConversationTable).all()).toEqual([])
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
      const bound = agentSessionService.create({ agentId: AGENT_ID, name: 'bound', workspace: { type: 'system' } })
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

  describe('transactional task mutations, run controls, and domain guards', () => {
    function seedDoctorAgent(id: string): void {
      dbh.db
        .insert(agentTable)
        .values({
          id,
          type: 'claude-code',
          name: 'Doctor',
          instructions: '',
          orderKey: id,
          configuration: { builtin_role: BUILTIN_AGENT_ROLE.DOCTOR }
        })
        .run()
    }

    it('createTaskTx rolls back atomically on failure and arms timer only via afterTaskCreated', () => {
      let createdTaskId = ''
      expect(() =>
        application.get('DbService').withWriteTx((tx) => {
          createdTaskId = service.createTaskTx(tx, AGENT_ID, form).taskId
          throw new Error('outer rollback')
        })
      ).toThrow('outer rollback')

      expect(jobScheduleService.getById(createdTaskId)).toBeNull()
      expect(scheduler.has(`schedule:${createdTaskId}`)).toBe(false)

      const committed = application.get('DbService').withWriteTx((tx) => service.createTaskTx(tx, AGENT_ID, form))
      expect(scheduler.has(`schedule:${committed.taskId}`)).toBe(false)
      service.afterTaskCreated(AGENT_ID, committed.taskId, { sessionLinksChanged: committed.sessionLinksChanged })
      expect(scheduler.has(`schedule:${committed.taskId}`)).toBe(true)
    })

    it('rejects missing or system workspaces on createTaskTx and updateTask with WORKSPACE_NOT_FOUND', () => {
      const session = agentSessionService.create({ agentId: AGENT_ID, name: 'Sys', workspace: { type: 'system' } })
      const systemWorkspaceId = session.workspaceId

      for (const badWorkspaceId of ['missing-ws', systemWorkspaceId]) {
        try {
          service.createTask(AGENT_ID, {
            ...form,
            workspace: { type: 'user', workspaceId: badWorkspaceId }
          })
          expect.unreachable('should reject invalid workspace')
        } catch (error) {
          expect(error).toBeInstanceOf(AgentTaskDomainError)
          expect((error as AgentTaskDomainError).code).toBe('WORKSPACE_NOT_FOUND')
        }
      }

      const task = service.createTask(AGENT_ID, form)
      for (const badWorkspaceId of ['missing-ws', systemWorkspaceId]) {
        try {
          service.updateTask(AGENT_ID, task.id, {
            workspace: { type: 'user', workspaceId: badWorkspaceId }
          })
          expect.unreachable('should reject invalid workspace on update')
        } catch (error) {
          expect(error).toBeInstanceOf(AgentTaskDomainError)
          expect((error as AgentTaskDomainError).code).toBe('WORKSPACE_NOT_FOUND')
        }
      }
      expect(jobScheduleService.getById(task.id)?.jobInputTemplate).toMatchObject({ workspace: { type: 'system' } })
    })

    it('hides doctor agents from AgentTaskService reads and rejects them across task commands', async () => {
      const doctorId = 'doctor-agent'
      seedDoctorAgent(doctorId)

      expect(() => service.createTask(doctorId, form)).toThrowError(AgentTaskDomainError)
      try {
        service.createTask(doctorId, form)
      } catch (error) {
        expect((error as AgentTaskDomainError).code).toBe('AGENT_NOT_FOUND')
      }

      const raw = jobScheduleService.create({
        type: 'agent.task',
        name: 'doctor-task',
        trigger: intervalTrigger,
        jobInputTemplate: { agentId: doctorId, prompt: 'hidden', timeoutMinutes: 2, workspace: { type: 'system' } },
        catchUpPolicy: { kind: 'skip-missed' }
      })

      expect(agentTaskService.getTaskById(raw.id)).toBeNull()
      expect(agentTaskService.queryTasks({ agentId: doctorId }).tasks).toEqual([])
      expect(service.updateTask(doctorId, raw.id, { name: 'rename' })).toBeNull()
      expect(await service.pauseTask(doctorId, raw.id)).toBeNull()
      expect(service.resumeTask(doctorId, raw.id)).toBeNull()
      expect(await service.deleteTask(doctorId, raw.id)).toBe(false)
      await expect(service.runTaskNow(raw.id, { agentId: doctorId })).rejects.toMatchObject({
        code: 'TASK_NOT_FOUND'
      })
      await expect(service.cancelTaskRun(doctorId, raw.id, 'any-run')).rejects.toMatchObject({
        code: 'TASK_NOT_FOUND'
      })
    })

    it('runTaskNow records the queued agent_task_run row transactionally and emits enqueue membership once', async () => {
      const hold = jobManager.pause('inspect immediate queued run')
      const notifySpy = vi.spyOn(agentTaskService, 'notifyRunChange')
      try {
        const task = service.createTask(AGENT_ID, form)
        const { runId } = await service.runTaskNow(task.id, {
          agentId: AGENT_ID,
          idempotencyKey: 'manual-key-1',
          runInTx: (enqueueTx) =>
            application.get('DbService').withWriteTx((tx) => {
              const result = enqueueTx(tx)
              // Readable inside the same commit before JobManager.enqueueTx's post-commit microtask fires.
              const row = tx.select().from(agentTaskRunTable).where(eq(agentTaskRunTable.id, result.runId)).get()
              expect(row).toMatchObject({ id: result.runId, taskId: task.id, status: 'queued', trigger: 'manual' })
              return result
            })
        })

        const record = agentTaskService.getTaskRun(task.id, runId)
        expect(record).toMatchObject({ id: runId, taskId: task.id, status: 'queued' })

        // Let JobManager.enqueueTx's post-commit microtask run and verify membership is published once.
        await Promise.resolve()
        await Promise.resolve()
        const enqueueCalls = notifySpy.mock.calls.filter(
          ([tId, rId, kind]) => tId === task.id && rId === runId && kind === 'membership'
        )
        expect(enqueueCalls).toHaveLength(1)
      } finally {
        notifySpy.mockRestore()
        hold.dispose()
      }
    })

    it('serializes runTaskNow with deleteTask so a concurrent run cannot enqueue during async deletion cleanup', async () => {
      const hold = jobManager.pause('inspect jobs during delete/run race')
      try {
        const task = service.createTask(AGENT_ID, form)
        let enteredDeleteCleanup!: () => void
        let releaseDeleteCleanup!: () => void
        const cleanupEntered = new Promise<void>((resolve) => {
          enteredDeleteCleanup = resolve
        })
        const cleanupGate = new Promise<void>((resolve) => {
          releaseDeleteCleanup = resolve
        })

        const lifecycle = application.get('AgentLifecycleService')
        const origDelete = lifecycle.deleteTaskWithSessions.bind(lifecycle)
        const deleteSpy = vi.spyOn(lifecycle, 'deleteTaskWithSessions').mockImplementationOnce(async (id, opts) => {
          return origDelete(id, {
            ...opts,
            onAdmitted: async () => {
              await opts?.onAdmitted?.()
              enteredDeleteCleanup()
              await cleanupGate
            }
          })
        })

        try {
          const deletePromise = service.deleteTask(AGENT_ID, task.id)
          await cleanupEntered

          let runSettled = false
          const runPromise = service.runTaskNow(task.id, { agentId: AGENT_ID }).finally(() => {
            runSettled = true
          })

          // Yield microtasks: runTaskNow must remain blocked behind taskLocks while deletion is in flight.
          await Promise.resolve()
          await Promise.resolve()
          expect(runSettled).toBe(false)
          expect(jobService.list({ type: 'agent.task' })).toHaveLength(0)

          releaseDeleteCleanup()
          expect(await deletePromise).toBe(true)
          await expect(runPromise).rejects.toMatchObject({ code: 'TASK_NOT_FOUND' })
          expect(jobService.list({ type: 'agent.task' })).toHaveLength(0)
        } finally {
          deleteSpy.mockRestore()
        }
      } finally {
        hold.dispose()
      }
    })

    it('allows editing and pausing paused tasks of a disabled local agent while blocking create, resume, and run', async () => {
      const localId = 'local-disabled-edit'
      dbh.db
        .insert(agentTable)
        .values({
          id: localId,
          type: 'local',
          name: 'Local Disabled Edit',
          instructions: '',
          orderKey: localId
        })
        .run()
      application.get('DbService').withWriteTx((tx) =>
        agentProviderService.setBindingTx(tx, localId, {
          executableOverride: '/custom/acp',
          enabled: true
        })
      )
      const task = service.createTask(localId, { ...form, name: 'Local paused edit' })
      agentService.updateAgent(localId, { localRuntime: { enabled: false } })
      expect(agentTaskService.getTask(localId, task.id)?.status).toBe('paused')

      const updated = service.updateTask(localId, task.id, {
        name: 'Renamed while disabled',
        prompt: 'Updated prompt',
        trigger: { kind: 'interval', ms: 120_000 }
      })
      expect(updated).toMatchObject({
        id: task.id,
        name: 'Renamed while disabled',
        prompt: 'Updated prompt',
        status: 'paused'
      })
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)

      const paused = await service.pauseTask(localId, task.id, { strictState: true })
      expect(paused?.status).toBe('paused')

      expect(() => service.createTask(localId, { ...form, name: 'Blocked create' })).toThrowError(AgentTaskDomainError)
      try {
        service.resumeTask(localId, task.id, { strictState: true })
        expect.unreachable('should reject resume on disabled local agent')
      } catch (error) {
        expect((error as AgentTaskDomainError).code).toBe('AGENT_DISABLED')
      }
      await expect(service.runTaskNow(task.id, { agentId: localId })).rejects.toMatchObject({
        code: 'AGENT_DISABLED'
      })
    })

    it('advances job_schedule.updatedAt on conversation unbind so stale expectedUpdatedAt rejects rebinding', () => {
      const conversation = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'Bound sticky convo',
        workspace: { type: 'system' }
      })
      const task = service.createTask(AGENT_ID, {
        ...form,
        name: 'Sticky task',
        reuseSession: true,
        reuseSessionId: conversation.id
      })
      const preArchiveUpdatedAt = task.updatedAt

      application.get('DbService').withWriteTx((tx) => {
        agentSessionService.trashByIdsTx(tx, [conversation.id])
      })
      const afterUnbind = agentTaskService.getTask(AGENT_ID, task.id)!
      expect(afterUnbind.reuseSessionId).toBeNull()
      expect(afterUnbind.updatedAt).not.toBe(preArchiveUpdatedAt)

      // Restore conversation (does not restore the binding); stale patch must still fail with STALE_REVISION.
      dbh.db.update(agentSessionTable).set({ deletedAt: null }).where(eq(agentSessionTable.id, conversation.id)).run()
      try {
        service.updateTask(
          AGENT_ID,
          task.id,
          { reuseSession: true, reuseSessionId: conversation.id },
          { expectedUpdatedAt: preArchiveUpdatedAt }
        )
        expect.unreachable('stale expectedUpdatedAt should reject after conversation unbind')
      } catch (error) {
        expect((error as AgentTaskDomainError).code).toBe('STALE_REVISION')
      }
      expect(agentTaskService.getTask(AGENT_ID, task.id)?.reuseSessionId).toBeNull()
    })

    it('cancelTaskRun cancels an active run and rejects missed, foreign, non-task, and terminal runs', async () => {
      const hold = jobManager.pause('hold queued run for cancel')
      try {
        const task = service.createTask(AGENT_ID, form)
        const otherTask = service.createTask(AGENT_ID, { ...form, name: 'other-task' })

        const { runId } = await service.runTaskNow(task.id, { agentId: AGENT_ID })
        const cancelled = await service.cancelTaskRun(AGENT_ID, task.id, runId, 'user stop')
        expect(cancelled).toEqual({ outcome: 'cancelled' })
        expect(agentTaskService.getTaskRun(task.id, runId).status).toBe('cancelled')

        // Already terminal run -> RUN_NOT_ACTIVE
        await expect(service.cancelTaskRun(AGENT_ID, task.id, runId)).rejects.toMatchObject({
          code: 'RUN_NOT_ACTIVE'
        })

        // Foreign task's run -> RUN_NOT_FOUND
        const otherRun = await service.runTaskNow(otherTask.id, { agentId: AGENT_ID })
        await expect(service.cancelTaskRun(AGENT_ID, task.id, otherRun.runId)).rejects.toMatchObject({
          code: 'RUN_NOT_FOUND'
        })

        // Missed record -> RUN_NOT_FOUND
        const missedId = 'missed-record'
        dbh.db
          .insert(agentTaskRunTable)
          .values({
            id: missedId,
            taskId: task.id,
            agentId: AGENT_ID,
            trigger: 'missed',
            status: 'missed',
            scheduledAt: Date.now()
          })
          .run()
        await expect(service.cancelTaskRun(AGENT_ID, task.id, missedId)).rejects.toMatchObject({
          code: 'RUN_NOT_FOUND'
        })

        // Audit record pointing at a non-agent.task job -> RUN_NOT_FOUND (must never cancel non-task job)
        const nonTaskJob = jobManager.enqueue('dummy.other', {})
        dbh.db
          .insert(agentTaskRunTable)
          .values({
            id: 'forged-non-task-run',
            jobId: nonTaskJob.id,
            taskId: task.id,
            agentId: AGENT_ID,
            trigger: 'manual',
            status: 'queued',
            scheduledAt: Date.now()
          })
          .run()
        await expect(service.cancelTaskRun(AGENT_ID, task.id, 'forged-non-task-run')).rejects.toMatchObject({
          code: 'RUN_NOT_FOUND'
        })
        expect(jobService.getById(nonTaskJob.id)?.status).toBe('pending')
      } finally {
        hold.dispose()
      }
    })

    it('enforces expectedUpdatedAt concurrency check on updateTask and strict pause/resume state guards', async () => {
      const task = service.createTask(AGENT_ID, form)
      const initialUpdatedAt = task.updatedAt

      // Stale expectedUpdatedAt rejects with STALE_REVISION without writing
      try {
        service.updateTask(AGENT_ID, task.id, { name: 'stale' }, { expectedUpdatedAt: '1970-01-01T00:00:00.000Z' })
        expect.unreachable('should reject stale updatedAt')
      } catch (error) {
        expect(error).toBeInstanceOf(AgentTaskDomainError)
        expect((error as AgentTaskDomainError).code).toBe('STALE_REVISION')
      }
      expect(agentTaskService.getTask(AGENT_ID, task.id)?.name).toBe(form.name)

      // Matching expectedUpdatedAt succeeds
      const renamed = service.updateTask(
        AGENT_ID,
        task.id,
        { name: 'fresh-rename' },
        { expectedUpdatedAt: initialUpdatedAt }
      )
      expect(renamed?.name).toBe('fresh-rename')

      // Completed one-shot task rejects strict pause, strict resume, and runTaskNow with TASK_STATE_CONFLICT
      const onceAt = Date.now() - 10_000
      const completed = service.createTask(AGENT_ID, {
        ...form,
        name: 'spent-once',
        trigger: { kind: 'once', at: onceAt }
      })
      jobScheduleService.markFired(completed.id, onceAt + 1000, null)
      expect(agentTaskService.getTask(AGENT_ID, completed.id)?.status).toBe('completed')

      await expect(service.pauseTask(AGENT_ID, completed.id, { strictState: true })).rejects.toMatchObject({
        code: 'TASK_STATE_CONFLICT'
      })
      try {
        service.resumeTask(AGENT_ID, completed.id, { strictState: true })
        expect.unreachable('should reject strict resume on completed task')
      } catch (error) {
        expect((error as AgentTaskDomainError).code).toBe('TASK_STATE_CONFLICT')
      }
      await expect(service.runTaskNow(completed.id, { agentId: AGENT_ID })).rejects.toMatchObject({
        code: 'TASK_STATE_CONFLICT'
      })

      // Missed task rejects strict pause and strict resume with TASK_STATE_CONFLICT
      const missed = service.createTask(AGENT_ID, {
        ...form,
        name: 'missed-once',
        trigger: { kind: 'once', at: Date.now() + 60_000 }
      })
      const meta = jobScheduleService.getById(missed.id)!.metadata
      jobScheduleService.update(missed.id, {
        enabled: false,
        metadata: { ...meta, missed: { reason: 'agent_archived', at: Date.now() } }
      })
      expect(agentTaskService.getTask(AGENT_ID, missed.id)?.status).toBe('missed')

      await expect(service.pauseTask(AGENT_ID, missed.id, { strictState: true })).rejects.toMatchObject({
        code: 'TASK_STATE_CONFLICT'
      })
      try {
        service.resumeTask(AGENT_ID, missed.id, { strictState: true })
        expect.unreachable('should reject strict resume on missed task')
      } catch (error) {
        expect((error as AgentTaskDomainError).code).toBe('TASK_STATE_CONFLICT')
      }
    })

    // Catches updateTask clobbering the bound conversation's workspace when the same reuseSessionId
    // is re-submitted alongside a different workspace field.
    it('keeps the bound conversation workspace when updateTask re-specifies the same reuseSessionId with a different workspace', () => {
      const wsA = agentWorkspaceService.findOrCreateByPath('/tmp/ws-bound-owner-a')
      const wsB = agentWorkspaceService.findOrCreateByPath('/tmp/ws-bound-owner-b')
      const convoA = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'Bound in A',
        workspace: { type: 'user', workspaceId: wsA.id }
      })
      const task = service.createTask(AGENT_ID, {
        ...form,
        name: 'bound-ws-invariant',
        workspace: { type: 'user', workspaceId: wsA.id },
        reuseSession: true,
        reuseSessionId: convoA.id
      })

      const updated = service.updateTask(AGENT_ID, task.id, {
        reuseSession: true,
        reuseSessionId: convoA.id,
        workspace: { type: 'user', workspaceId: wsB.id }
      })

      expect(updated?.reuseSessionId).toBe(convoA.id)
      expect(updated?.workspace).toEqual({ type: 'user', workspaceId: wsA.id })
    })

    // Catches pauseTask racing ahead of a failing deleteTask and getting silently re-enabled by deleteTask rollback.
    it('serializes pauseTask behind deleteTask rollback so a busy delete never silently re-enables a paused task', async () => {
      const task = service.createTask(AGENT_ID, { ...form, name: 'pause-delete-race' })
      const convo = agentSessionService.create({
        agentId: AGENT_ID,
        name: 'Busy convo',
        workspace: { type: 'system' }
      })
      dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, task.id, convo.id))

      let enteredClose!: () => void
      let releaseClose!: () => void
      const closeEntered = new Promise<void>((resolve) => {
        enteredClose = resolve
      })
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve
      })
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockImplementationOnce(async () => {
        enteredClose()
        await closeGate
        throw new AgentSessionArchiveBusyError([convo.id])
      })

      const deletePromise = service.deleteTask(AGENT_ID, task.id, { deleteConversations: true })
      await closeEntered

      const pausePromise = service.pauseTask(AGENT_ID, task.id)
      await Promise.resolve()
      releaseClose()

      await expect(deletePromise).rejects.toBeInstanceOf(AgentSessionArchiveBusyError)
      const paused = await pausePromise
      expect(paused?.status).toBe('paused')
      expect(agentTaskService.getTask(AGENT_ID, task.id)?.enabled).toBe(false)
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)
    })

    // Catches deleteTask rollback re-arming a schedule whose local agent was disabled mid-delete.
    it('does not re-arm a schedule on deleteTask rollback if its local agent was disabled while suspended', async () => {
      const localId = 'local-disabled-mid-delete'
      dbh.db
        .insert(agentTable)
        .values({
          id: localId,
          type: 'local',
          name: 'Local Disabled Mid Delete',
          instructions: '',
          orderKey: localId
        })
        .run()
      application.get('DbService').withWriteTx((tx) =>
        agentProviderService.setBindingTx(tx, localId, {
          executableOverride: '/custom/acp',
          enabled: true
        })
      )
      const task = service.createTask(localId, { ...form, name: 'local-rollback-race' })
      const convo = agentSessionService.create({
        agentId: localId,
        name: 'Local busy convo',
        workspace: { type: 'system' }
      })
      dbh.db.transaction((tx) => agentTaskConversationService.linkTx(tx, task.id, convo.id))

      let enteredClose!: () => void
      let releaseClose!: () => void
      const closeEntered = new Promise<void>((resolve) => {
        enteredClose = resolve
      })
      const closeGate = new Promise<void>((resolve) => {
        releaseClose = resolve
      })
      runtime.isSessionBusyForArchive.mockReturnValue(false)
      runtime.closeSessionForArchive.mockImplementationOnce(async () => {
        enteredClose()
        await closeGate
        throw new AgentSessionArchiveBusyError([convo.id])
      })

      const deletePromise = service.deleteTask(localId, task.id, { deleteConversations: true })
      await closeEntered

      agentService.updateAgent(localId, { localRuntime: { enabled: false } })
      releaseClose()

      await expect(deletePromise).rejects.toBeInstanceOf(AgentSessionArchiveBusyError)
      expect(agentTaskService.getTask(localId, task.id)?.enabled).toBe(false)
      expect(scheduler.has(`schedule:${task.id}`)).toBe(false)
      expect(jobScheduleService.getById(task.id)?.metadata).toMatchObject({
        agentTrash: { resumeOnRestore: true }
      })
    })
  })
})
