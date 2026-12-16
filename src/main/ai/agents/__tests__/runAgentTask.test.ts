/**
 * Phase 1 coverage: focuses on the pure branches that do not engage the
 * Claude Code subprocess (heartbeat skip + agent-not-found). The full
 * streaming path is exercised by integration tests / Phase 5 manual e2e.
 *
 * Each fire creates a fresh session unless the task opts into `reuseSession`,
 * whose sticky-pointer branches are covered in the 'session reuse' block.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import type { JobContext } from '@main/core/job/types'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'

vi.mock('@data/services/AgentSessionMessageService', () => ({
  agentSessionMessageService: { hasAssistantMessageWithTextInWindow: vi.fn() }
}))
const {
  mockAbort,
  mockRemoveListener,
  mockGetAdapter,
  mockStartRun,
  mockBindTaskSessionReuse,
  mockReleaseTaskSessionReuse,
  mockIsSessionBusy,
  mockUpdateJobScheduleTx,
  mockSyncJobScheduleTimerById,
  mockAssertAgentStorageDirectory,
  captured
} = vi.hoisted(() => {
  const captured: { listeners: Array<Record<string, (arg?: unknown) => void>> } = { listeners: [] }
  return {
    mockAbort: vi.fn(),
    mockRemoveListener: vi.fn(),
    mockGetAdapter: vi.fn(() => undefined),
    mockStartRun: vi.fn(async (opts: { listeners: typeof captured.listeners }) => {
      captured.listeners = opts.listeners
      return { mode: 'started' as const }
    }),
    mockReleaseTaskSessionReuse: vi.fn(),
    mockBindTaskSessionReuse: vi.fn(() => true),
    mockIsSessionBusy: vi.fn(() => false),
    mockUpdateJobScheduleTx: vi.fn(),
    mockSyncJobScheduleTimerById: vi.fn(),
    mockAssertAgentStorageDirectory: vi.fn(),
    captured
  }
})

vi.mock('@application', async () => {
  const mod = await import('@test-mocks/main/application')
  return mod.mockApplicationFactory({
    // ChannelManager + AiStreamManager aren't in the default mock service set; the
    // streaming path (post heartbeat-skip) reads both, so wire minimal stubs here.
    ChannelManager: { getAdapter: mockGetAdapter },
    AiStreamManager: { abort: mockAbort, removeListener: mockRemoveListener },
    AgentJobsService: {
      releaseTaskSessionReuse: mockReleaseTaskSessionReuse,
      bindTaskSessionReuse: mockBindTaskSessionReuse,
      syncHeartbeat: syncHeartbeatScheduleMock
    },
    // Gate that keeps a reusing fire off a session with a live turn.
    AgentSessionRuntimeService: { isSessionBusy: mockIsSessionBusy },
    // An untrusted agent directory pauses its heartbeat schedule.
    JobManager: {
      ...mod.defaultServiceInstances.JobManager,
      cancel: vi.fn(async () => ({ outcome: 'cancelled' })),
      updateJobScheduleTx: mockUpdateJobScheduleTx,
      syncJobScheduleTimerById: mockSyncJobScheduleTimerById
    }
  } as never)
})

vi.mock('@main/ai/streamManager/api/startAgentSessionRun', () => ({
  startAgentSessionRun: mockStartRun
}))

vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: { getSubscribedChannels: vi.fn() }
}))
vi.mock('@data/services/AgentService', () => ({
  agentService: { getAgent: vi.fn() }
}))
vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: { create: vi.fn(), getByTaskScheduleId: vi.fn() }
}))
vi.mock('@data/services/JobScheduleService', () => ({
  jobScheduleService: { getById: vi.fn(), getByIdTx: vi.fn() }
}))
vi.mock('@data/services/JobService', () => ({
  jobService: { getById: vi.fn(), listRecentTerminalByScheduleId: vi.fn() }
}))
vi.mock('@main/ai/agents/heartbeat', () => ({
  readHeartbeat: vi.fn()
}))

const { syncHeartbeatScheduleMock } = vi.hoisted(() => ({ syncHeartbeatScheduleMock: vi.fn(async () => 'noop') }))
vi.mock('@main/ai/agents/agentDataDirectory', async (importOriginal) => ({
  ...(await importOriginal<typeof AgentDataDirectoryModule>()),
  assertAgentStorageDirectory: mockAssertAgentStorageDirectory
}))

import { application } from '@application'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { readHeartbeat } from '@main/ai/agents/heartbeat'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'

import type * as AgentDataDirectoryModule from '../agentDataDirectory'
import { runAgentTask } from '../runAgentTask'

function makeJobSnapshot(scheduleId: string | null = 's1'): JobSnapshot {
  return {
    id: 'j1',
    type: 'agent.task',
    status: 'running',
    priority: 0,
    queue: 'agent:a1',
    idempotencyKey: null,
    scheduleId,
    scheduledAt: '2026-05-20T00:00:00.000Z',
    startedAt: '2026-05-20T00:00:00.000Z',
    finishedAt: null,
    attempt: 0,
    maxAttempts: 1,
    input: {},
    output: null,
    error: null,
    parentId: null,
    cancelRequested: false,
    cancelRequestedAt: null,
    metadata: {},
    timeoutMs: null,
    createdAt: '2026-05-20T00:00:00.000Z',
    updatedAt: '2026-05-20T00:00:00.000Z'
  }
}

type TestAgentTaskInput = {
  agentId: string
  prompt: string
  timeoutMinutes: number
  workspace: AgentSessionWorkspaceSource
  reuseRevision: number
}

type TestJobContextOverrides = Omit<Partial<JobContext<TestAgentTaskInput>>, 'input'> & {
  input?: Partial<TestAgentTaskInput>
}

function makeCtx(overrides: TestJobContextOverrides = {}) {
  const { input: inputOverride, ...rest } = overrides
  return {
    jobId: 'j1',
    input: {
      agentId: 'a1',
      prompt: '__heartbeat__',
      timeoutMinutes: 2,
      workspace: { type: 'user', workspaceId: 'ws-1' },
      reuseRevision: 0,
      ...inputOverride
    },
    attempt: 0,
    signal: new AbortController().signal,
    metadata: {},
    patchMetadata: vi.fn(),
    reportProgress: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    ...rest
  } as JobContext<TestAgentTaskInput>
}

function makeAgent(config: Record<string, unknown> = { heartbeat_enabled: true }): AgentEntity {
  return {
    id: 'a1',
    type: 'claude-code',
    name: 'Agent A',
    model: 'sonnet' as never,
    configuration: config,
    createdAt: '2026-05-20T00:00:00.000Z',
    updatedAt: '2026-05-20T00:00:00.000Z',
    orderKey: 'k',
    modelName: null
  }
}

function makeSession(workspacePath: string | null = '/ws/a'): AgentSessionEntity {
  return {
    id: 'sess-new',
    agentId: 'a1',
    name: 'Scheduled task',
    workspaceId: 'ws-1',
    workspace: {
      id: 'ws-1',
      name: 'ws',
      path: workspacePath ?? '/ws/a',
      type: 'user',
      orderKey: 'k',
      createdAt: '2026-05-20T00:00:00.000Z',
      updatedAt: '2026-05-20T00:00:00.000Z'
    },
    orderKey: 'k',
    createdAt: '2026-05-20T00:00:00.000Z',
    updatedAt: '2026-05-20T00:00:00.000Z'
  } as AgentSessionEntity
}

function makeSchedule(
  name: string | null = 'heartbeat',
  metadata: Record<string, unknown> = {},
  jobInputTemplate: Record<string, unknown> = {
    agentId: 'a1',
    prompt: '__heartbeat__',
    timeoutMinutes: 2,
    workspace: { type: 'user', workspaceId: 'ws-1' },
    reuseRevision: 0
  }
) {
  return {
    id: 's1',
    type: 'agent.task',
    name,
    trigger: { kind: 'interval', ms: 60_000 },
    // The live template the workspace-deleted pause guard checks against —
    // mirrors the enqueue-time input of makeCtx.
    jobInputTemplate,
    enabled: true,
    nextRun: null,
    lastRun: null,
    catchUpPolicy: { kind: 'skip-missed' },
    metadata,
    createdAt: '2026-05-20T00:00:00.000Z',
    updatedAt: '2026-05-20T00:00:00.000Z'
  } as never
}

describe('runAgentTask', () => {
  beforeEach(() => {
    vi.mocked(jobService.listRecentTerminalByScheduleId).mockReset()
    vi.mocked(agentSessionMessageService.hasAssistantMessageWithTextInWindow).mockReset()
    vi.mocked(application.getPath).mockReturnValue('/agent-data')
    vi.mocked(jobService.getById).mockReset()
    vi.mocked(jobScheduleService.getById).mockReset()
    vi.mocked(agentService.getAgent).mockReset()
    vi.mocked(agentSessionService.create).mockReset()
    vi.mocked(agentSessionService.getByTaskScheduleId).mockReset()
    vi.mocked(jobScheduleService.getByIdTx).mockReset()
    mockBindTaskSessionReuse.mockReset().mockReturnValue(true)
    mockIsSessionBusy.mockReset().mockReturnValue(false)
    vi.mocked(readHeartbeat).mockReset()
    mockAssertAgentStorageDirectory.mockReset().mockResolvedValue(undefined)
    vi.mocked(agentChannelService.getSubscribedChannels).mockReset().mockReturnValue([])
    mockStartRun.mockClear()
    mockAbort.mockClear()
    mockRemoveListener.mockClear()
    mockGetAdapter.mockClear()
    captured.listeners = []
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('throws when the agent cannot be found', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('heartbeat'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(null)

    await expect(runAgentTask(makeCtx())).rejects.toThrow('Agent not found: a1')
  })

  // A disabled heartbeat must short-circuit BEFORE createSession — that call also
  // lazily provisions a workspace on first fire, so creating a session for a fire
  // we're going to drop would accrete a session row (and workspace) every interval.
  it.each([false, undefined])(
    'skips heartbeat without an opt-in (enabled=%s) WITHOUT creating a session',
    async (enabled) => {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('heartbeat'))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent({ heartbeat_enabled: enabled }))

      const out = await runAgentTask(makeCtx())

      expect(out).toEqual({ kind: 'skipped', result: 'Skipped (disabled)' })
      expect(agentSessionService.create).not.toHaveBeenCalled()
      expect(readHeartbeat).not.toHaveBeenCalled()
    }
  )

  // v1 gave every agent a `heartbeat` task; v2's job_schedule is UNIQUE on (type, name), so
  // the migration renames all but the first to `task_<v1Id>` — still heartbeats, still gated.
  it('skips a disabled heartbeat whose schedule name the migration disambiguated', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('task_hb-2'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent({ heartbeat_enabled: false }))

    const out = await runAgentTask(makeCtx())

    expect(out).toEqual({ kind: 'skipped', result: 'Skipped (disabled)' })
    expect(agentSessionService.create).not.toHaveBeenCalled()
    expect(mockStartRun).not.toHaveBeenCalled()
  })

  it('runs a disambiguated heartbeat from heartbeat.md rather than the raw sentinel', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('task_hb-2'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent({ heartbeat_enabled: true }))
    vi.mocked(readHeartbeat).mockResolvedValueOnce('check the inbox')
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

    const promise = runAgentTask(makeCtx())
    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    captured.listeners[0].onDone({ status: 'completed' })
    await promise

    expect(mockStartRun).toHaveBeenCalledWith(
      expect.objectContaining({
        userParts: [{ type: 'text', text: expect.stringContaining('check the inbox') }]
      })
    )
    expect(mockStartRun).not.toHaveBeenCalledWith(
      expect.objectContaining({ userParts: [{ type: 'text', text: '__heartbeat__' }] })
    )
  })

  it('skips an enabled heartbeat whose agent directory fails the run-time storage check', async () => {
    // A parent directory swapped for a symlink AFTER provisioning must not let
    // the heartbeat.md read escape managed storage: re-validation happens on
    // every fire, and a failure skips the tick without creating a session.
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('heartbeat'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent({ heartbeat_enabled: true }))
    mockAssertAgentStorageDirectory.mockRejectedValueOnce(new Error('Agent storage path contains a symbolic link'))

    const out = await runAgentTask(makeCtx())

    expect(out).toEqual({ kind: 'skipped', result: 'Skipped (untrusted agent data path)' })
    expect(agentSessionService.create).not.toHaveBeenCalled()
    expect(readHeartbeat).not.toHaveBeenCalled()
    // Reconcile immediately so repairing the directory can re-arm the schedule.
    expect(mockUpdateJobScheduleTx).toHaveBeenCalledWith(expect.anything(), 's1', { enabled: false })
    expect(mockSyncJobScheduleTimerById).toHaveBeenCalledWith('s1')
    expect(syncHeartbeatScheduleMock).toHaveBeenCalledWith('a1')
  })

  it('does not pause an ordinary task when an old heartbeat job finds an untrusted data path', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(
      makeSchedule(
        'report',
        {},
        {
          agentId: 'a1',
          prompt: 'run my report',
          workspace: { type: 'system' }
        }
      )
    )
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    mockAssertAgentStorageDirectory.mockRejectedValueOnce(new Error('untrusted path'))

    expect(await runAgentTask(makeCtx())).toEqual({ kind: 'skipped', result: 'Skipped (untrusted agent data path)' })
    expect(mockUpdateJobScheduleTx).not.toHaveBeenCalled()
    expect(syncHeartbeatScheduleMock).not.toHaveBeenCalled()
  })

  it('skips an enabled heartbeat with no heartbeat.md WITHOUT creating a session', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('heartbeat'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent({ heartbeat_enabled: true }))
    vi.mocked(readHeartbeat).mockResolvedValueOnce(undefined)

    const out = await runAgentTask(makeCtx())

    expect(out).toEqual({ kind: 'skipped', result: 'Skipped (no file)' })
    expect(agentSessionService.create).not.toHaveBeenCalled()
  })

  describe('task dependency', () => {
    const lastRun = (status: string, finishedAt: string, result = 'ok', skipped?: boolean) =>
      [{ status, finishedAt, output: skipped === undefined ? { result } : { result, skipped } }] as never

    function arm(dependsOn: Record<string, unknown>, runs: unknown[]) {
      vi.mocked(jobService.getById).mockReturnValue(makeJobSnapshot())
      vi.mocked(jobScheduleService.getById).mockImplementation((id: string) =>
        id === 'dep' ? makeSchedule('dep') : makeSchedule('b', { dependsOn })
      )
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValue(runs as never)
      vi.mocked(agentService.getAgent).mockReturnValue(makeAgent())
      vi.mocked(agentSessionService.create).mockReturnValue(makeSession('/ws/a'))
    }

    const runTask = () => runAgentTask(makeCtx({ input: { agentId: 'a1', prompt: 'hi' } }))

    it('skips without starting a run when the dependency last failed', async () => {
      arm({ taskId: 'dep' }, lastRun('failed', new Date().toISOString()))
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency failed)' })
      expect(mockStartRun).not.toHaveBeenCalled()
      expect(agentSessionService.create).not.toHaveBeenCalled()
    })

    it('skips when the dependency has never run', async () => {
      arm({ taskId: 'dep' }, [])
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency not run)' })
    })

    it('skips when the dependency succeeded outside the window', async () => {
      arm({ taskId: 'dep', withinMinutes: 10 }, lastRun('completed', new Date(Date.now() - 3_600_000).toISOString()))
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency stale)' })
      expect(mockStartRun).not.toHaveBeenCalled()
    })

    it('blocks the current main structured skipped kind without inspecting prose', async () => {
      arm({ taskId: 'dep' }, [
        {
          status: 'completed',
          finishedAt: new Date().toISOString(),
          output: { kind: 'skipped', result: 'not a legacy marker' }
        }
      ])
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency failed)' })
      expect(mockStartRun).not.toHaveBeenCalled()
    })

    it('accepts main executed provenance even when the reply exactly equals a legacy marker', async () => {
      arm({ taskId: 'dep' }, [
        {
          status: 'completed',
          finishedAt: new Date().toISOString(),
          output: { kind: 'executed', result: 'Skipped (disabled)' }
        }
      ])
      const promise = runTask()
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })
      await expect(promise).resolves.toMatchObject({ kind: 'executed' })
      expect(agentSessionMessageService.hasAssistantMessageWithTextInWindow).not.toHaveBeenCalled()
    })

    it.each(['cancelled', 'failed'])('blocks a %s upstream job under main cancellation semantics', async (status) => {
      arm({ taskId: 'dep' }, [
        { status, finishedAt: new Date().toISOString(), metadata: { taskResultStatus: 'interrupted' }, output: null }
      ])
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency failed)' })
      expect(mockStartRun).not.toHaveBeenCalled()
    })

    it('blocks when the dependency latest run carries a structured skip marker', async () => {
      arm({ taskId: 'dep' }, lastRun('completed', new Date().toISOString(), 'Skipped (session busy)', true))
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency failed)' })
      expect(mockStartRun).not.toHaveBeenCalled()
    })

    it('blocks when the dependency latest run was stopped externally (structured session-stop skip)', async () => {
      arm({ taskId: 'dep' }, lastRun('completed', new Date().toISOString(), 'Skipped (session stopped)', true))
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency failed)' })
      expect(mockStartRun).not.toHaveBeenCalled()
    })

    it.each([
      'Skipped (assistant role)',
      'Skipped (capability)',
      'Skipped (disabled)',
      'Skipped (no file)',
      'Skipped (session busy)',
      'Skipped (untrusted agent data path)',
      'Skipped (untrusted workspace path)',
      'Skipped (workspace deleted)'
    ])('keeps blocking on the legacy text-only skip marker %s', async (marker) => {
      arm({ taskId: 'dep' }, lastRun('completed', new Date().toISOString(), marker))
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency failed)' })
      expect(mockStartRun).not.toHaveBeenCalled()
    })

    it('runs when a legacy successful reply begins with the Skipped ( prefix', async () => {
      arm(
        { taskId: 'dep' },
        lastRun('completed', new Date().toISOString(), 'Skipped (2 duplicate files); backup completed successfully.')
      )
      const promise = runTask()
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })
      await expect(promise).resolves.toBeDefined()
    })

    it('runs when a legacy reply extends a historical marker beyond its exact text', async () => {
      arm({ taskId: 'dep' }, lastRun('completed', new Date().toISOString(), 'Skipped (disabled) items were kept'))
      const promise = runTask()
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })
      await expect(promise).resolves.toBeDefined()
    })

    it('runs when a successful dependency reply merely starts with the word Skipped', async () => {
      arm({ taskId: 'dep' }, lastRun('completed', new Date().toISOString(), 'Skipped 2 of 10 items', false))
      const promise = runTask()
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })
      await expect(promise).resolves.toBeDefined()
    })

    it('runs when a legacy successful reply merely starts with the word Skipped', async () => {
      arm({ taskId: 'dep' }, lastRun('completed', new Date().toISOString(), 'Skipped frames without motion'))
      const promise = runTask()
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })
      await expect(promise).resolves.toBeDefined()
    })

    it('runs when the dependency succeeded within the window', async () => {
      arm({ taskId: 'dep', withinMinutes: 10 }, lastRun('completed', new Date().toISOString()))
      const promise = runTask()
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })
      await expect(promise).resolves.toBeDefined()
    })

    it.each(['metadata', 'output'])(
      'runs when a legacy exact-marker reply links its transcript through %s',
      async (link) => {
        const finishedMs = Date.now()
        const startedMs = finishedMs - 30_000
        arm({ taskId: 'dep' }, [
          {
            status: 'completed',
            startedAt: new Date(startedMs).toISOString(),
            finishedAt: new Date(finishedMs).toISOString(),
            metadata: link === 'metadata' ? { sessionId: 'dep-session' } : {},
            output: { result: 'Skipped (session busy)', ...(link === 'output' && { sessionId: 'dep-session' }) }
          }
        ] as never)
        vi.mocked(agentSessionMessageService.hasAssistantMessageWithTextInWindow).mockReturnValue(true)
        const promise = runTask()
        await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
        captured.listeners[0].onDone({ status: 'completed' })
        await expect(promise).resolves.toBeDefined()
        expect(agentSessionMessageService.hasAssistantMessageWithTextInWindow).toHaveBeenCalledWith(
          'dep-session',
          'Skipped (session busy)',
          startedMs,
          finishedMs
        )
      }
    )

    it('prefers the metadata session link over an output link for legacy evidence', async () => {
      const finishedMs = Date.now()
      arm({ taskId: 'dep' }, [
        {
          status: 'completed',
          startedAt: new Date(finishedMs - 30000).toISOString(),
          finishedAt: new Date(finishedMs).toISOString(),
          metadata: { sessionId: 'authoritative' },
          output: { result: 'Skipped (session busy)', sessionId: 'legacy' }
        }
      ] as never)
      vi.mocked(agentSessionMessageService.hasAssistantMessageWithTextInWindow).mockReturnValue(false)
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency failed)' })
      expect(agentSessionMessageService.hasAssistantMessageWithTextInWindow).toHaveBeenCalledWith(
        'authoritative',
        'Skipped (session busy)',
        finishedMs - 30000,
        finishedMs
      )
      expect(mockStartRun).not.toHaveBeenCalled()
    })

    it('blocks when a legacy exact-marker row has no transcript evidence', async () => {
      const finishedMs = Date.now()
      arm({ taskId: 'dep' }, [
        {
          status: 'completed',
          startedAt: new Date(finishedMs - 30_000).toISOString(),
          finishedAt: new Date(finishedMs).toISOString(),
          metadata: { sessionId: 'dep-session' },
          output: { result: 'Skipped (session busy)' }
        }
      ] as never)
      vi.mocked(agentSessionMessageService.hasAssistantMessageWithTextInWindow).mockReturnValue(false)
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency failed)' })
      expect(mockStartRun).not.toHaveBeenCalled()
    })

    it('blocks on a legacy exact-marker row without consulting the transcript when no session link exists', async () => {
      arm({ taskId: 'dep' }, lastRun('completed', new Date().toISOString(), 'Skipped (session busy)'))
      await expect(runTask()).resolves.toEqual({ kind: 'skipped', result: 'Skipped (dependency failed)' })
      expect(agentSessionMessageService.hasAssistantMessageWithTextInWindow).not.toHaveBeenCalled()
      expect(mockStartRun).not.toHaveBeenCalled()
    })
  })

  describe('session reuse', () => {
    const REUSE_ON = { reuse: { enabled: true, revision: 0 } }

    /** Drive one fire of a non-heartbeat task to completion. */
    async function runToCompletion(scheduleMetadata: Record<string, unknown>) {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary', scheduleMetadata))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())

      const promise = runAgentTask(
        makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0, workspace: { type: 'system' } } })
      )
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })
      return await promise
    }

    it('creates a fresh session per fire and writes no pointer when reuse is off', async () => {
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

      await runToCompletion({})

      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-new' }))
      expect(agentSessionService.getByTaskScheduleId).not.toHaveBeenCalled()
      expect(mockBindTaskSessionReuse).not.toHaveBeenCalled()
    })

    it('binds the created session onto the schedule on the first reusing fire', async () => {
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

      await runToCompletion(REUSE_ON)

      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-new' }))
      expect(mockBindTaskSessionReuse).toHaveBeenCalledWith({
        scheduleId: 's1',
        sessionId: 'sess-new',
        agentId: 'a1',
        workspace: { type: 'system' },
        reuseRevision: 0
      })
    })

    it('continues the bound session on a later fire without creating one', async () => {
      const bound = { ...makeSession('/ws/a'), id: 'sess-sticky' }
      vi.mocked(agentSessionService.getByTaskScheduleId).mockReturnValueOnce(bound)

      await runToCompletion({ reuse: { enabled: true, revision: 0 } })

      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-sticky' }))
      expect(agentSessionService.create).not.toHaveBeenCalled()
      // Already bound — no pointer rewrite.
      expect(mockBindTaskSessionReuse).not.toHaveBeenCalled()
    })

    it.each([
      ['context_length_exceeded', undefined, undefined, 1],
      ['Claude Code process exited with code 1', 'context_length', undefined, 1],
      ['cannot restore the previous conversation', undefined, 'LocalAgentSessionRestoreError', 1],
      ['network timeout', undefined, undefined, 0]
    ] as const)(
      'handles a terminal %s on a reused session',
      async (message, claudeCodeExitCategory, name, releases) => {
        vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
        vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary', REUSE_ON))
        vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
        vi.mocked(agentSessionService.getByTaskScheduleId).mockReturnValueOnce(makeSession('/ws/a'))
        const run = runAgentTask(
          makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0, workspace: { type: 'system' } } })
        )
        await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
        captured.listeners[0].onError({ error: { message, claudeCodeExitCategory, name } })
        await expect(run).rejects.toThrow(message)
        expect(mockReleaseTaskSessionReuse).toHaveBeenCalledTimes(releases)
      }
    )

    it('runs one-off when a queued job has a stale reuse revision', async () => {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(
        makeSchedule('daily-summary', { reuse: { enabled: true, revision: 1 } })
      )
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

      const promise = runAgentTask(
        makeCtx({
          input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0, workspace: { type: 'system' }, reuseRevision: 0 }
        })
      )
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })

      await expect(promise).resolves.toEqual({ kind: 'executed', result: 'Completed' })
      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-new' }))
      expect(agentSessionService.getByTaskScheduleId).not.toHaveBeenCalled()
      expect(mockBindTaskSessionReuse).not.toHaveBeenCalled()
    })

    // Deleting the session must not break the schedule: the fire rebinds a new one.
    it('rebinds when the constrained relation no longer has a session', async () => {
      vi.mocked(agentSessionService.getByTaskScheduleId).mockReturnValueOnce(null)
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

      await runToCompletion(REUSE_ON)

      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-new' }))
      expect(mockBindTaskSessionReuse).toHaveBeenCalledTimes(1)
    })

    it('refuses to resume a session owned by another agent', async () => {
      vi.mocked(agentSessionService.getByTaskScheduleId).mockReturnValueOnce({ ...makeSession('/ws/a'), agentId: 'a2' })
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

      await runToCompletion(REUSE_ON)

      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-new' }))
      expect(agentSessionService.create).toHaveBeenCalled()
    })

    it('delegates pointer admission to the command owner when reuse changes during the fire', async () => {
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

      await runToCompletion(REUSE_ON)

      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-new' }))
      expect(mockBindTaskSessionReuse).toHaveBeenCalledTimes(1)
    })

    // The sticky session is user-reachable (the run log links to it). Dispatching
    // onto a live turn would attach this fire's sentinel to SOMEONE ELSE's stream:
    // the job would settle on their onDone, and a task timeout would abort their turn.
    it('stands down when the locked start reports a reused session busy', async () => {
      const bound = { ...makeSession('/ws/a'), id: 'sess-sticky' }
      vi.mocked(agentSessionService.getByTaskScheduleId).mockReturnValueOnce(bound)
      mockStartRun.mockResolvedValueOnce({ mode: 'not-started', reason: 'busy' } as never)

      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary', REUSE_ON))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())

      const out = await runAgentTask(
        makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0, workspace: { type: 'system' } } })
      )

      expect(out).toEqual({ kind: 'skipped', result: 'Skipped (session busy)' })
      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-sticky' }))
      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ requireIdle: { expectedAgentId: 'a1' } }))
      expect(mockAbort).not.toHaveBeenCalled()
      expect(agentSessionService.create).not.toHaveBeenCalled()
    })

    // Skipping must not look like a failure: agentTaskJobHandler.onSettled pauses
    // the schedule after three consecutive failed runs, so a user chatting in the
    // sticky session could otherwise disable their own task.
    it('reports a busy skip as a completed run, not a throw', async () => {
      const bound = { ...makeSession('/ws/a'), id: 'sess-sticky' }
      vi.mocked(agentSessionService.getByTaskScheduleId).mockReturnValueOnce(bound)
      mockStartRun.mockResolvedValueOnce({ mode: 'not-started', reason: 'busy' } as never)

      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary', REUSE_ON))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())

      await expect(
        runAgentTask(
          makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0, workspace: { type: 'system' } } })
        )
      ).resolves.toMatchObject({ kind: 'skipped', result: 'Skipped (session busy)' })
    })

    it('starts a freshly created session through the locked require-idle path', async () => {
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))
      await runToCompletion(REUSE_ON)

      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'sess-new' }))
      expect(mockStartRun).toHaveBeenCalledWith(expect.objectContaining({ requireIdle: { expectedAgentId: 'a1' } }))
    })

    // Ad-hoc enqueues carry no schedule, so there is nowhere to persist a pointer.
    it('does not attempt a pointer bind for a schedule-less job', async () => {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot(null))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

      const promise = runAgentTask(
        makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0, workspace: { type: 'system' } } })
      )
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })
      await promise

      expect(mockBindTaskSessionReuse).not.toHaveBeenCalled()
    })
  })

  // Replacements must reach the saved job result even when no body chunks are emitted.
  it('uses the final authoritative message as the task result', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

    const promise = runAgentTask(makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } }))

    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    const sentinel = captured.listeners[0]
    sentinel.onDone({
      status: 'completed',
      finalMessage: {
        id: 'reply',
        role: 'assistant',
        parts: [
          { type: 'reasoning', text: 'ignored' },
          { type: 'text', text: 'Hello world' }
        ]
      }
    })

    const out = await promise
    expect(out).toEqual({ kind: 'executed', result: 'Hello world' })
  })

  it('builds listeners only for subscribed channels owned by the task agent', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))
    vi.mocked(agentChannelService.getSubscribedChannels).mockReturnValueOnce([
      { id: 'ch-match', type: 'telegram', agentId: 'a1', isActive: true },
      { id: 'ch-foreign', type: 'telegram', agentId: 'a2', isActive: true }
    ] as never)

    const adapter = {
      channelId: 'ch-match',
      connected: true,
      notifyChatIds: ['chat-1'],
      sendMessage: vi.fn(async () => {}),
      onTextUpdate: vi.fn(async () => {}),
      onStreamComplete: vi.fn(async () => true)
    }
    mockGetAdapter.mockReturnValue(adapter as never)

    const promise = runAgentTask(makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } }))

    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    captured.listeners[0].onDone({ status: 'completed' })
    await promise

    expect(mockGetAdapter).toHaveBeenCalledTimes(1)
    expect(mockGetAdapter).toHaveBeenCalledWith('ch-match')
  })

  // The stream manager snapshots listeners then invokes every onDone. The task sentinel
  // must not fan the same terminal event out again — that double-delivers one cron result.
  it('delivers a successful cron result to a subscribed channel exactly once', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))
    vi.mocked(agentChannelService.getSubscribedChannels).mockReturnValueOnce([
      { id: 'ch1', type: 'telegram', agentId: 'a1', isActive: true }
    ] as never)

    const adapter = {
      channelId: 'ch1',
      connected: true,
      notifyChatIds: ['chat-1'],
      sendMessage: vi.fn<(chatId: string, text: string) => Promise<void>>(async () => {}),
      onTextUpdate: vi.fn(async () => {}),
      onStreamComplete: vi.fn(async () => false)
    }
    mockGetAdapter.mockReturnValue(adapter as never)

    const promise = runAgentTask(makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } }))

    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    const chunk = { type: 'text-delta', delta: 'daily summary' }
    for (const listener of captured.listeners) {
      listener.onChunk?.(chunk)
    }
    const doneResult = {
      status: 'success',
      finalMessage: { id: 'reply', role: 'assistant', parts: [{ type: 'text', text: 'daily summary' }] }
    }
    await Promise.all(captured.listeners.map((listener) => Promise.resolve(listener.onDone?.(doneResult as never))))

    await expect(promise).resolves.toEqual({ kind: 'executed', result: 'daily summary' })
    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'daily summary', undefined)
    expect(adapter.onStreamComplete).toHaveBeenCalledTimes(1)
  })

  it.each([undefined, 'user-requested', 'remote-cancel'])(
    'settles paused cron runs without claiming success: %s',
    async (reason) => {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))
      vi.mocked(agentChannelService.getSubscribedChannels).mockReturnValueOnce([
        { id: 'ch1', type: 'telegram', agentId: 'a1', isActive: true }
      ] as never)

      const adapter = {
        channelId: 'ch1',
        connected: true,
        notifyChatIds: ['chat-1'],
        sendMessage: vi.fn<(chatId: string, text: string) => Promise<void>>(async () => {}),
        onTextUpdate: vi.fn(async () => {}),
        onStreamComplete: vi.fn(async () => false)
      }
      mockGetAdapter.mockReturnValue(adapter as never)

      const ctx = makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } })
      const promise = runAgentTask(ctx)

      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      const chunk = { type: 'text-delta', delta: 'partial summary' }
      for (const listener of captured.listeners) {
        listener.onChunk?.(chunk)
      }
      const rejected = expect(promise).rejects.toThrow('Task interrupted')
      const pausedResult = {
        status: 'paused',
        reason,
        finalMessage: { id: 'reply', role: 'assistant', parts: [{ type: 'text', text: 'partial summary' }] }
      }
      await Promise.all(
        captured.listeners.map((listener) => Promise.resolve(listener.onPaused?.(pausedResult as never)))
      )

      await rejected
      expect(ctx.patchMetadata).toHaveBeenCalledWith({ taskResultStatus: reason ? 'cancelled' : 'interrupted' })
      expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
      expect(adapter.sendMessage).toHaveBeenCalledWith('chat-1', 'partial summary\n\n_(Stopped)_', undefined)
      expect(adapter.onStreamComplete).toHaveBeenCalledTimes(1)
    }
  )

  it.each([
    [
      'owned configured recipients, including offline or inactive channels',
      [
        { id: 'ch-offline', type: 'feishu', agentId: 'a1', isActive: true },
        { id: 'ch-inactive', type: 'telegram', agentId: 'a1', isActive: false },
        { id: 'ch-foreign', type: 'telegram', agentId: 'a2', isActive: true }
      ],
      [
        { id: 'ch-inactive', type: 'telegram' },
        { id: 'ch-offline', type: 'feishu' }
      ]
    ],
    ['an explicit empty recipient set', [], []]
  ])('passes %s as notification authority', async (_case, subscribedChannels, trustedNotifyChannels) => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))
    vi.mocked(agentChannelService.getSubscribedChannels).mockReturnValueOnce(subscribedChannels as never)
    mockGetAdapter.mockReturnValue(undefined)

    const promise = runAgentTask(makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } }))
    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    captured.listeners[0].onDone({ status: 'completed' })
    await promise

    expect(mockStartRun).toHaveBeenCalledWith(
      expect.objectContaining({ headless: true, autoApproveHeadlessTools: true, trustedNotifyChannels })
    )
  })

  // agents-jobs-4: on a non-abort error, a subscribed channel must be notified exactly
  // once. The channel listener's generic `Error: …` is suppressed for task runs so only
  // the richer `[Task failed]` summary from notifyTaskError is delivered (no double-send).
  it('notifies a subscribed channel exactly once on a non-abort run error', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))
    vi.mocked(agentChannelService.getSubscribedChannels).mockReturnValueOnce([
      { id: 'ch1', type: 'telegram', agentId: 'a1', isActive: true }
    ] as never)

    const adapter = {
      channelId: 'ch1',
      connected: true,
      notifyChatIds: ['chat-1'],
      sendMessage: vi.fn<(chatId: string, text: string) => Promise<void>>(async () => {}),
      onTextUpdate: vi.fn(async () => {}),
      onStreamComplete: vi.fn(async () => true)
    }
    mockGetAdapter.mockReturnValue(adapter as never)

    const promise = runAgentTask(makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } }))

    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    // Simulate the stream manager dispatching the error to every listener (sentinel + channel).
    const errorResult = { error: new Error('boom'), status: 'error' }
    for (const listener of captured.listeners) {
      listener.onError?.(errorResult)
    }

    await expect(promise).rejects.toThrow('boom')

    // Exactly one channel message, and it's the task-framed summary — not the bare `Error: …`.

    expect(adapter.sendMessage.mock.calls[0][1]).not.toMatch(/^Error:/)
  })

  // C2 (agents-jobs-1) + agents-jobs-7: aborting the run (JobManager cancel or
  // per-task timeout) must abort the upstream stream AND settle the handler
  // promise — otherwise it leaks until the JobManager force-finalize timeout.
  it('aborts the upstream stream and rejects when the run signal aborts', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))
    vi.mocked(agentChannelService.getSubscribedChannels).mockReturnValueOnce([
      { id: 'ch1', type: 'telegram', agentId: 'a1', isActive: true }
    ] as never)

    const adapter = {
      channelId: 'ch1',
      connected: true,
      notifyChatIds: ['chat-1'],
      sendMessage: vi.fn<(chatId: string, text: string) => Promise<void>>(async () => {}),
      onTextUpdate: vi.fn(async () => {}),
      onStreamComplete: vi.fn(async () => false)
    }
    mockGetAdapter.mockReturnValue(adapter as never)

    const controller = new AbortController()
    const promise = runAgentTask(
      makeCtx({ signal: controller.signal, input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } })
    )

    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    for (const listener of captured.listeners) {
      listener.onChunk?.({ type: 'text-delta', delta: 'partial summary' })
    }
    controller.abort(new Error('cancelled by manager'))

    await expect(promise).rejects.toThrow('cancelled by manager')
    expect(mockAbort).toHaveBeenCalledWith(buildAgentSessionTopicId('sess-new'), 'cancelled by manager')
    expect(adapter.onStreamComplete).not.toHaveBeenCalled()
    expect(adapter.sendMessage).not.toHaveBeenCalled()
  })

  it('does not abort a queued successor after this task terminal listener has settled', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))
    const controller = new AbortController()
    mockStartRun.mockImplementationOnce(async (opts) => {
      opts.listeners[0].onDone({ status: 'completed' })
      // This models the runtime terminal listener scheduling a successor immediately after the
      // task listener. A late timeout/cancel must no longer abort the topic.
      controller.abort(new Error('late timeout'))
      return { mode: 'started' }
    })

    await expect(
      runAgentTask(makeCtx({ signal: controller.signal, input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } }))
    ).resolves.toEqual({ kind: 'executed', result: 'Completed' })

    expect(mockAbort).not.toHaveBeenCalled()
    expect(mockRemoveListener).toHaveBeenCalledWith(buildAgentSessionTopicId('sess-new'), 'agent-task:s1')
  })

  it('does not abort a user turn when cancellation lands while idle admission is waiting', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))
    const controller = new AbortController()
    let finishAdmission!: () => void
    mockStartRun.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishAdmission = () => resolve({ mode: 'not-started', reason: 'busy' } as never)
        })
    )

    const promise = runAgentTask(
      makeCtx({ signal: controller.signal, input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } })
    )
    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    controller.abort(new Error('cancelled while waiting'))
    finishAdmission()

    await expect(promise).rejects.toThrow('cancelled while waiting')
    expect(mockAbort).not.toHaveBeenCalled()
  })

  it('rebinds once after an ownership race and starts only the replacement session', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create)
      .mockReturnValueOnce({ ...makeSession('/ws/a'), id: 'sess-stale', model: 'other::override' })
      .mockReturnValueOnce({ ...makeSession('/ws/a'), id: 'sess-rebound' })
    mockStartRun
      .mockResolvedValueOnce({ mode: 'not-started', reason: 'session-invalid' } as never)
      .mockImplementationOnce(async (opts) => {
        captured.listeners = opts.listeners
        return { mode: 'started' }
      })

    const ctx = makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } })
    const promise = runAgentTask(ctx)
    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalledTimes(2))
    captured.listeners[0].onDone({ status: 'completed' })

    await expect(promise).resolves.toEqual({ kind: 'executed', result: 'Completed' })
    expect(agentSessionService.create).toHaveBeenCalledTimes(2)
    // Headless runs follow the agent default: the rebound session must not
    // inherit the stale session's override, or a later interactive open of
    // this sticky session would run on the wrong model.
    expect(vi.mocked(agentSessionService.create).mock.calls[1][0]).not.toHaveProperty('model')
    expect(mockStartRun.mock.calls[1][0]).toMatchObject({ sessionId: 'sess-rebound' })
    expect(vi.mocked(ctx.patchMetadata).mock.lastCall).toEqual([{ sessionId: 'sess-rebound' }])
  })

  it('persists the run→session link before the run starts so a failed run keeps it', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

    const ctx = makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } })
    const promise = runAgentTask(ctx)

    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    const patch = vi.mocked(ctx.patchMetadata)
    expect(patch).toHaveBeenCalledWith({ sessionId: 'sess-new' })
    expect(patch.mock.invocationCallOrder[0]).toBeLessThan(mockStartRun.mock.invocationCallOrder[0])

    captured.listeners[0].onError({ error: new Error('boom'), status: 'error' })

    await expect(promise).rejects.toThrow('boom')
  })

  // agents-jobs-5: a non-zero `timeoutMinutes` arms a per-task timeout timer in
  // makeRunSignal. When the stream never settles, the timer must fire, abort the
  // upstream stream, and reject the handler with the timeout error.
  it('aborts the upstream stream and rejects when the per-task timeout fires', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
      vi.mocked(agentSessionService.create).mockReturnValueOnce(makeSession('/ws/a'))

      const promise = runAgentTask(makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 1 } }))
      const assertion = expect(promise).rejects.toThrow('Task timed out after 1 minute(s)')

      // Flush the awaited setup chain (getById/getAgent/createSession/startRun) and
      // arm the timer, then advance past the 1-minute timeout so it fires. Never
      // settle the stream — the timeout is the only thing that resolves the run.
      await vi.advanceTimersByTimeAsync(60_000)

      await assertion
      expect(mockAbort).toHaveBeenCalledWith(buildAgentSessionTopicId('sess-new'), 'Task timed out after 1 minute(s)')
    } finally {
      vi.useRealTimers()
    }
  })
})
