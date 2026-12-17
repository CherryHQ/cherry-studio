/**
 * Phase 1 coverage: focuses on the pure branches that do not engage the
 * Claude Code subprocess (heartbeat skip + agent-not-found). The full
 * streaming path is exercised by integration tests / Phase 5 manual e2e.
 *
 * Where a run's session starts (fork or fresh) is covered by taskRunSession.test.ts;
 * the 'run session' block covers what this module hands it and records.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { JobContext } from '@main/core/job/types'
import type { AgentEntity } from '@shared/data/api/schemas/agents'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import type { AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'

const {
  mockAbort,
  mockRemoveListener,
  mockGetAdapter,
  mockStartRun,
  mockOpenRunSession,
  mockAcceptDelivery,
  mockAcceptWithNewSession,
  mockUpdateJobScheduleTx,
  mockSyncJobScheduleTimerById,
  mockAssertAgentStorageDirectory,
  mockDiscardRunSession,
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
    mockOpenRunSession: vi.fn(),
    mockDiscardRunSession: vi.fn(),
    mockAcceptDelivery: vi.fn(),
    mockAcceptWithNewSession: vi.fn(),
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
    AgentJobsService: { syncHeartbeat: syncHeartbeatScheduleMock, discardRunSession: mockDiscardRunSession },
    AgentSessionDeliveryService: { accept: mockAcceptDelivery, acceptWithNewSession: mockAcceptWithNewSession },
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
vi.mock('@main/ai/agents/taskRunSession', () => ({ openTaskRunSession: mockOpenRunSession }))
vi.mock('@data/services/AgentTaskRunService', () => ({
  agentTaskRunService: { recordRunSessionTx: vi.fn(), recordReportOutcomeTx: vi.fn(), notifyRunChange: vi.fn() }
}))
vi.mock('@data/services/JobScheduleService', () => ({
  jobScheduleService: { getById: vi.fn(), getByIdTx: vi.fn() }
}))
vi.mock('@data/services/JobService', () => ({
  jobService: { getById: vi.fn() }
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
import { agentTaskRunService } from '@data/services/AgentTaskRunService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { readHeartbeat } from '@main/ai/agents/heartbeat'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { createScheduledRunReportPart } from '@shared/data/types/uiParts'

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
    vi.mocked(application.getPath).mockReturnValue('/agent-data')
    vi.mocked(jobService.getById).mockReset()
    vi.mocked(jobScheduleService.getById).mockReset()
    vi.mocked(agentService.getAgent).mockReset()
    mockOpenRunSession.mockReset()
    mockAcceptDelivery.mockReset()
    mockAcceptWithNewSession.mockReset()
    vi.mocked(jobScheduleService.getByIdTx).mockReset()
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

      expect(out).toEqual({ kind: 'skipped', result: 'Skipped (disabled)', reasonCode: 'heartbeat-disabled' })
      expect(mockOpenRunSession).not.toHaveBeenCalled()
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

    expect(out).toEqual({ kind: 'skipped', result: 'Skipped (disabled)', reasonCode: 'heartbeat-disabled' })
    expect(mockOpenRunSession).not.toHaveBeenCalled()
    expect(mockStartRun).not.toHaveBeenCalled()
  })

  it('runs a disambiguated heartbeat from heartbeat.md rather than the raw sentinel', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('task_hb-2'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent({ heartbeat_enabled: true }))
    vi.mocked(readHeartbeat).mockResolvedValueOnce('check the inbox')
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })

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

    expect(out).toEqual({
      kind: 'skipped',
      result: 'Skipped (untrusted agent data path)',
      reasonCode: 'untrusted-data-path'
    })
    expect(mockOpenRunSession).not.toHaveBeenCalled()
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

    expect(await runAgentTask(makeCtx())).toEqual({
      kind: 'skipped',
      result: 'Skipped (untrusted agent data path)',
      reasonCode: 'untrusted-data-path'
    })
    expect(mockUpdateJobScheduleTx).not.toHaveBeenCalled()
    expect(syncHeartbeatScheduleMock).not.toHaveBeenCalled()
  })

  it('skips an enabled heartbeat with no heartbeat.md WITHOUT creating a session', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('heartbeat'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent({ heartbeat_enabled: true }))
    vi.mocked(readHeartbeat).mockResolvedValueOnce(undefined)

    const out = await runAgentTask(makeCtx())

    expect(out).toEqual({ kind: 'skipped', result: 'Skipped (no file)', reasonCode: 'heartbeat-missing' })
    expect(mockOpenRunSession).not.toHaveBeenCalled()
  })

  describe('run session', () => {
    const REUSE_ON = { reuse: { enabled: true, revision: 0 } }
    const TASK_INPUT = { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0, workspace: { type: 'system' } } as const

    async function runToCompletion(
      scheduleMetadata: Record<string, unknown>,
      input: Partial<TestAgentTaskInput> = {},
      scheduleId: string | null = 's1'
    ) {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot(scheduleId))
      if (scheduleId) {
        vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary', scheduleMetadata))
      }
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
      const ctx = makeCtx({ input: { ...TASK_INPUT, ...input } })
      const promise = runAgentTask(ctx)
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({ status: 'completed' })
      return { output: await promise, ctx }
    }

    // AC1: catches an existing-session run executing in its bound conversation instead of its own session.
    it('hands a current existing-session task its reuse binding and runs in the session it gets', async () => {
      mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: { source: 'fork' } })

      await runToCompletion(REUSE_ON)

      expect(mockOpenRunSession).toHaveBeenCalledWith({
        agent: expect.objectContaining({ id: 'a1', type: 'claude-code' }),
        scheduleId: 's1',
        name: 'daily-summary',
        workspace: { type: 'system' },
        reuseBinding: { scheduleId: 's1', reuseRevision: 0 },
        signal: expect.any(AbortSignal)
      })
      expect(mockStartRun).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'sess-new', requireIdle: { expectedAgentId: 'a1' } })
      )
    })

    // A queued job captured its reuse epoch at enqueue; a newer configuration must not hand it a binding.
    it.each([
      ['reuse is off', {}, {}, 's1'],
      ['the queued revision is stale', { reuse: { enabled: true, revision: 1 } }, { reuseRevision: 0 }, 's1'],
      ['the job has no schedule', REUSE_ON, {}, null]
    ] as const)('opens a run without a reuse binding when %s', async (_case, metadata, input, scheduleId) => {
      mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })

      await runToCompletion(metadata, input, scheduleId)

      expect(mockOpenRunSession).toHaveBeenCalledWith(expect.objectContaining({ reuseBinding: null, scheduleId }))
    })

    // AC3: catches a fallback that is not recorded, or recorded only after a run that may never settle.
    it('records the run session and its context before the run starts', async () => {
      const context = { source: 'fresh', reason: 'no-forkable-reply' } as const
      mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context })

      const { ctx } = await runToCompletion(REUSE_ON)

      const patch = vi.mocked(ctx.patchMetadata)
      expect(patch).toHaveBeenCalledWith({
        sessionId: 'sess-new',
        contextSource: 'fresh',
        contextReason: 'no-forkable-reply'
      })
      expect(agentTaskRunService.recordRunSessionTx).toHaveBeenCalledWith(expect.anything(), 'j1', 'sess-new', context)
      expect(patch.mock.invocationCallOrder[0]).toBeLessThan(mockStartRun.mock.invocationCallOrder[0])
    })

    // A run never shares a session, so a session that cannot start is a failure, not a busy skip.
    it.each(['busy', 'session-invalid'])('fails a run whose session reports %s', async (reason) => {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary', REUSE_ON))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
      mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: { source: 'fork' } })
      mockStartRun.mockResolvedValueOnce({ mode: 'not-started', reason } as never)

      await expect(runAgentTask(makeCtx({ input: TASK_INPUT }))).rejects.toThrow(
        `Task run session sess-new could not start (${reason})`
      )
      expect(mockAbort).not.toHaveBeenCalled()
    })

    // Catches a run replayed after a crash that leaves its first session for no sweep to find.
    it('discards the session a replayed run replaces', async () => {
      vi.mocked(agentTaskRunService.recordRunSessionTx).mockReturnValueOnce('first-attempt')
      mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })

      await runToCompletion({})

      expect(mockDiscardRunSession).toHaveBeenCalledWith('first-attempt')
    })

    // Catches a session opened for a run cancelled meanwhile that never reaches its audit row, so retention misses it.
    it('links but does not start a run cancelled while its session opens', async () => {
      const controller = new AbortController()
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary', REUSE_ON))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
      mockOpenRunSession.mockImplementationOnce(async () => {
        controller.abort(new Error('cancelled while forking'))
        return { session: makeSession('/ws/a'), context: { source: 'fork' } }
      })

      await expect(runAgentTask(makeCtx({ input: TASK_INPUT, signal: controller.signal }))).rejects.toThrow(
        'cancelled while forking'
      )
      expect(mockStartRun).not.toHaveBeenCalled()
      expect(agentTaskRunService.recordRunSessionTx).toHaveBeenCalledWith(expect.anything(), 'j1', 'sess-new', {
        source: 'fork'
      })
    })
  })

  // Replacements must reach the saved job result even when no body chunks are emitted.
  it('uses the final authoritative message as the task result', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })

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
    expect(out).toEqual({ kind: 'executed', result: 'Hello world', summary: null })
  })

  // AC6: a valid result stores its summary; the report is kept for delivery, never as the summary.
  it('reads the summary from a final reply that is a valid result', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })

    const promise = runAgentTask(makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } }))

    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    captured.listeners[0].onDone({
      status: 'completed',
      finalMessage: {
        id: 'reply',
        role: 'assistant',
        parts: [
          { type: 'text', text: 'Checking the open PRs.' },
          { type: 'text', text: '{"summary":"Checked 3 PRs.","report":"PR #12 needs your review."}' }
        ]
      }
    })

    await expect(promise).resolves.toEqual({ kind: 'executed', result: 'Checked 3 PRs.', summary: 'Checked 3 PRs.' })
    const [{ userParts }] = mockStartRun.mock.calls[0] as unknown as [{ userParts: Array<{ text: string }> }]
    expect(userParts[0].text).toContain('only a JSON object with two fields')
    // The run is linked to its session before its first turn connects, so the runtime applies the schema.
    expect(agentTaskRunService.recordRunSessionTx).toHaveBeenCalledWith(expect.anything(), 'j1', 'sess-new', null)
  })

  // AC15: channels receive the relay reply of the report's conversation, never the run's stream.
  it.each(['done', 'paused'] as const)('sends nothing from a %s run stream to subscribed channels', async (end) => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null, boundSessionId: null })
    vi.mocked(agentChannelService.getSubscribedChannels).mockReturnValueOnce([
      { id: 'ch1', type: 'telegram', agentId: 'a1', isActive: true }
    ] as never)
    const adapter = {
      channelId: 'ch1',
      connected: true,
      notifyChatIds: ['chat-1'],
      sendMessage: vi.fn(async () => {}),
      onTextUpdate: vi.fn(async () => {}),
      onStreamComplete: vi.fn(async () => false)
    }
    mockGetAdapter.mockReturnValue(adapter as never)

    const promise = runAgentTask(makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } }))
    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    const finalMessage = { id: 'reply', role: 'assistant', parts: [{ type: 'text', text: 'daily summary' }] }
    if (end === 'done') {
      captured.listeners[0].onDone({ status: 'success', finalMessage })
      await promise
    } else {
      const rejected = expect(promise).rejects.toThrow('Task interrupted')
      captured.listeners[0].onPaused({ status: 'paused', finalMessage })
      await rejected
    }

    expect(captured.listeners).toHaveLength(1)
    expect(adapter.sendMessage).not.toHaveBeenCalled()
    expect(adapter.onStreamComplete).not.toHaveBeenCalled()
  })

  describe('report delivery', () => {
    const firedAt = '2026-05-20T00:00:00.000Z'
    const result = (report: string | null) => JSON.stringify({ summary: 'Checked 3 PRs.', report })

    async function completeRun(text: string, boundSessionId: string | null, prompt = 'hi') {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
      vi.mocked(readHeartbeat).mockResolvedValueOnce('check things')
      mockOpenRunSession.mockResolvedValueOnce({
        session: { ...makeSession('/ws/a'), environmentId: 'env-1' },
        context: boundSessionId ? { source: 'fork' } : null,
        boundSessionId
      })
      const promise = runAgentTask(makeCtx({ input: { agentId: 'a1', prompt, timeoutMinutes: 0 } }))
      await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
      captured.listeners[0].onDone({
        status: 'success',
        finalMessage: { id: 'reply', role: 'assistant', parts: text ? [{ type: 'text', text }] : [] }
      })
      return promise
    }

    // AC4: an existing-session run reports to its bound conversation; the receiver relays it.
    it('delivers the report of an existing-session run to the bound conversation', async () => {
      await completeRun(result('PR #12 needs your review.'), 'bound-1')

      const scheduledRun = { taskId: 's1', taskName: 'daily-summary', runId: 'j1', firedAt }
      expect(mockAcceptDelivery).toHaveBeenCalledWith({
        senderAgentId: 'a1',
        senderSessionId: 'sess-new',
        receiverSessionId: 'bound-1',
        parts: [createScheduledRunReportPart({ ...scheduledRun, report: 'PR #12 needs your review.' })],
        replyPolicy: 'none',
        scheduledRun
      })
      expect(mockAcceptWithNewSession).not.toHaveBeenCalled()
    })

    // AC7: a new-session run's report creates its conversation in the run's workspace.
    it('delivers the report of a new-session run to a new conversation in the run workspace', async () => {
      await completeRun(result('PR #12 needs your review.'), null)

      const scheduledRun = { taskId: 's1', taskName: 'daily-summary', runId: 'j1', firedAt }
      expect(mockAcceptWithNewSession).toHaveBeenCalledWith({
        senderAgentId: 'a1',
        senderSessionId: 'sess-new',
        sessionName: expect.stringMatching(/^daily-summary · \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/),
        workspace: { type: 'shared', workspaceId: 'ws-1' },
        environmentId: 'env-1',
        parts: [createScheduledRunReportPart({ ...scheduledRun, report: 'PR #12 needs your review.' })],
        replyPolicy: 'none',
        scheduledRun
      })
      expect(mockAcceptDelivery).not.toHaveBeenCalled()
    })

    // AC5: no report, no delivery and no conversation.
    it.each([
      ['a null report', result(null), 'bound-1'],
      ['a null report of a new-session run', result(null), null],
      ['an empty final reply', '', null]
    ])('delivers nothing for %s', async (_case, text, boundSessionId) => {
      await completeRun(text, boundSessionId)

      expect(mockAcceptDelivery).not.toHaveBeenCalled()
      expect(mockAcceptWithNewSession).not.toHaveBeenCalled()
    })

    it('delivers nothing from a heartbeat', async () => {
      await completeRun(result('All good.'), null, '__heartbeat__')

      expect(mockStartRun).toHaveBeenCalled()
      expect(mockAcceptWithNewSession).not.toHaveBeenCalled()
    })

    it('completes a run whose report could not be accepted and records the report as undelivered', async () => {
      mockAcceptDelivery.mockImplementationOnce(() => {
        throw new Error('Target Session not found')
      })

      await expect(completeRun(result('PR #12 needs your review.'), 'bound-1')).resolves.toMatchObject({
        kind: 'executed',
        summary: 'Checked 3 PRs.'
      })
      expect(agentTaskRunService.recordReportOutcomeTx).toHaveBeenCalledWith(expect.anything(), 'j1', 'undelivered')
      expect(agentTaskRunService.notifyRunChange).toHaveBeenCalledWith('s1', 'j1', 'projection')
    })

    // Catches delivery failure + audit write failure leaving report='none' in job output so retention would drop the session.
    it('flags reportUndelivered on the job output even if the inline undelivered audit write fails', async () => {
      mockAcceptDelivery.mockImplementationOnce(() => {
        throw new Error('Target Session not found')
      })
      vi.mocked(agentTaskRunService.recordReportOutcomeTx).mockImplementationOnce(() => {
        throw new Error('SQLITE_BUSY')
      })

      await expect(completeRun(result('PR #12 needs your review.'), 'bound-1')).resolves.toMatchObject({
        kind: 'executed',
        summary: 'Checked 3 PRs.',
        reportUndelivered: true
      })
    })
  })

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
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })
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

  // agents-jobs-4: on a non-abort error, a subscribed channel gets exactly one `[Task failed]`
  // summary, and a failed run delivers no report (AC5).
  it('notifies a subscribed channel exactly once on a non-abort run error', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })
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

    expect(adapter.sendMessage).toHaveBeenCalledTimes(1)
    expect(adapter.sendMessage.mock.calls[0][1]).toMatch(/^\[Task failed\] daily-summary/)
    expect(mockAcceptDelivery).not.toHaveBeenCalled()
    expect(mockAcceptWithNewSession).not.toHaveBeenCalled()
  })

  // C2 (agents-jobs-1) + agents-jobs-7: aborting the run (JobManager cancel or
  // per-task timeout) must abort the upstream stream AND settle the handler
  // promise — otherwise it leaks until the JobManager force-finalize timeout.
  it('aborts the upstream stream and rejects when the run signal aborts', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot('s1'))
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })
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
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })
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
    ).resolves.toEqual({ kind: 'executed', result: 'Completed', summary: null })

    expect(mockAbort).not.toHaveBeenCalled()
    expect(mockRemoveListener).toHaveBeenCalledWith(buildAgentSessionTopicId('sess-new'), 'agent-task:s1')
  })

  it('does not abort a user turn when cancellation lands while idle admission is waiting', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })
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

  it('persists the run→session link before the run starts so a failed run keeps it', async () => {
    vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
    vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
    vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
    mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })

    const ctx = makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 0 } })
    const promise = runAgentTask(ctx)

    await vi.waitFor(() => expect(mockStartRun).toHaveBeenCalled())
    const patch = vi.mocked(ctx.patchMetadata)
    // Catches a replay without a context keeping the context its previous attempt recorded.
    expect(patch).toHaveBeenCalledWith({ sessionId: 'sess-new', contextSource: null, contextReason: null })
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
      mockOpenRunSession.mockResolvedValueOnce({ session: makeSession('/ws/a'), context: null })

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

  it('aborts session preparation and marks timeout when per-task timeout fires during openTaskRunSession', async () => {
    vi.useFakeTimers()
    try {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeJobSnapshot())
      vi.mocked(jobScheduleService.getById).mockReturnValueOnce(makeSchedule('daily-summary'))
      vi.mocked(agentService.getAgent).mockReturnValueOnce(makeAgent())
      mockOpenRunSession.mockImplementationOnce(
        ({ signal }: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          })
      )

      const ctx = makeCtx({ input: { agentId: 'a1', prompt: 'hi', timeoutMinutes: 1 } })
      const promise = runAgentTask(ctx)
      const assertion = expect(promise).rejects.toThrow('Task timed out after 1 minute(s)')

      await vi.advanceTimersByTimeAsync(60_000)

      await assertion
      expect(vi.mocked(ctx.patchMetadata)).toHaveBeenCalledWith({ taskFailureReason: 'timeout' })
      expect(mockStartRun).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
