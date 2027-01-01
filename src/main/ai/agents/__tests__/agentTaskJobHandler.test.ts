import { setupTestDatabase } from '@test-helpers/db'
import { mockNotificationService } from '@test-mocks/main/application'
import { MockMainDbServiceExport } from '@test-mocks/main/DbService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { JobContext, JobSettledEvent } from '@main/core/job/types'
import type { JobSnapshot } from '@shared/data/api/schemas/jobs'

const { mockClearTaskAdmission } = vi.hoisted(() => ({ mockClearTaskAdmission: vi.fn() }))

vi.mock('@application', async () => {
  const mod = await import('@test-mocks/main/application')
  return mod.mockApplicationFactory()
})

vi.mock('@data/services/JobService', () => ({
  jobService: {
    listRecentTerminalByScheduleId: vi.fn(),
    getById: vi.fn()
  }
}))

vi.mock('../runAgentTask', () => ({
  runAgentTask: vi.fn()
}))

import { application } from '@application'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { jobScheduleTable, jobTable } from '@data/db/schemas/job'
import { agentTaskService } from '@data/services/AgentTaskService'
import { jobScheduleService } from '@data/services/JobScheduleService'
import { jobService } from '@data/services/JobService'
import { AGENT_TASK_RUN_COALESCED_REASON } from '@shared/data/api/schemas/agentTaskRuns'

import { agentTaskJobHandler, runManualFire } from '../agentTaskJobHandler'
import { type AgentTaskInput, runAgentTask } from '../runAgentTask'

const WORKSPACE_SOURCE = { type: 'system' as const }

function makeTerminal(status: 'completed' | 'failed' | 'cancelled', id = `job-${status}`): JobSnapshot {
  return {
    id,
    type: 'agent.task',
    status,
    priority: 0,
    queue: 'agent:a1',
    idempotencyKey: null,
    scheduleId: 's1',
    scheduledAt: '2026-05-20T00:00:00.000Z',
    startedAt: '2026-05-20T00:00:01.000Z',
    finishedAt: '2026-05-20T00:00:02.000Z',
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
    updatedAt: '2026-05-20T00:00:02.000Z'
  }
}

function makeSettled(overrides: Partial<JobSettledEvent<AgentTaskInput>>): JobSettledEvent<AgentTaskInput> {
  return {
    jobId: 'job-1',
    type: 'agent.task',
    scheduleId: 's1',
    parentId: null,
    status: 'failed',
    input: {
      agentId: 'a1',
      prompt: 'run my report',
      timeoutMinutes: 30,
      workspace: WORKSPACE_SOURCE,
      reuseRevision: 0
    },
    output: null,
    error: { code: 'TEST', message: 'boom', retryable: false },
    attempt: 0,
    metadata: {},
    ...overrides
  }
}

describe('AgentTaskJobHandler', () => {
  const dbh = setupTestDatabase()
  const updateTxSpy = vi.fn((tx, id, patch) => jobScheduleService.updateTx(tx, id, patch))
  const syncTimerSpy = vi.fn()
  const releaseRunSession = vi.fn()
  let testLocale = 'en-US'

  beforeEach(() => {
    testLocale = 'en-US'
    vi.mocked(application.get).mockImplementation((name: string) => {
      if (name === 'NotificationService') return mockNotificationService as never
      if (name === 'JobManager')
        return { updateJobScheduleTx: updateTxSpy, syncJobScheduleTimerById: syncTimerSpy } as never
      if (name === 'DbService') return MockMainDbServiceExport.dbService as never
      if (name === 'AgentJobsService') return { clearTaskAdmission: mockClearTaskAdmission, releaseRunSession } as never
      if (name === 'PreferenceService') return { get: () => testLocale } as never
      throw new Error(`Unexpected application.get('${name}')`)
    })
    updateTxSpy.mockClear()
    syncTimerSpy.mockReset()
    releaseRunSession.mockReset()
    dbh.db
      .insert(jobScheduleTable)
      .values({
        id: 's1',
        type: 'agent.task',
        name: 'daily-summary',
        trigger: { kind: 'interval', ms: 60_000 },
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'skip-missed' }
      })
      .run()
    vi.mocked(jobService.listRecentTerminalByScheduleId).mockReset()
    vi.mocked(jobService.getById).mockReset()
    vi.spyOn(agentTaskService, 'notifyRunChange').mockImplementation(() => {})
    vi.mocked(runAgentTask).mockReset()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.clearAllMocks()
  })

  describe('onEnqueued', () => {
    it('announces log membership while a scheduled job is still pending', () => {
      agentTaskJobHandler.onEnqueued?.({ ...makeTerminal('completed', 'j1'), status: 'pending', startedAt: null })

      expect(vi.mocked(agentTaskService.notifyRunChange).mock.calls).toEqual([['s1', 'j1', 'membership']])
    })

    it('does not announce task logs for an ad-hoc job', () => {
      agentTaskJobHandler.onEnqueued?.({ ...makeTerminal('completed', 'j1'), status: 'pending', scheduleId: null })

      expect(agentTaskService.notifyRunChange).not.toHaveBeenCalled()
    })
  })

  describe('run audit', () => {
    const pending = (id: string): JobSnapshot => ({
      ...makeTerminal('completed', id),
      status: 'pending',
      startedAt: null,
      finishedAt: null,
      input: { agentId: 'a1' }
    })
    const audit = () => dbh.db.select().from(agentTaskRunTable).all()

    // Catches manual runs recorded as scheduled ones and ad-hoc jobs leaking into the task audit.
    it('records each enqueued run once, marking a manual fire as manual', async () => {
      agentTaskJobHandler.onEnqueued?.(pending('j-schedule'))
      await runManualFire('s1', async () => agentTaskJobHandler.onEnqueued?.(pending('j-manual')))
      agentTaskJobHandler.onEnqueued?.(pending('j-after-manual'))
      agentTaskJobHandler.onEnqueued?.({ ...pending('j-ad-hoc'), scheduleId: null })

      expect(new Map(audit().map((row) => [row.jobId, [row.status, row.trigger]]))).toEqual(
        new Map([
          ['j-schedule', ['queued', 'schedule']],
          ['j-manual', ['queued', 'manual']],
          ['j-after-manual', ['queued', 'schedule']]
        ])
      )
    })

    // Catches a settled run whose audit record keeps showing it as queued.
    it('records the settled outcome from the job row', async () => {
      agentTaskJobHandler.onEnqueued?.(pending('j1'))
      vi.mocked(jobService.getById).mockReturnValue({
        ...makeTerminal('failed', 'j1'),
        input: { agentId: 'a1' },
        error: { code: 'TEST', message: 'boom', retryable: false }
      })
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([])

      await agentTaskJobHandler.onSettled?.(makeSettled({ jobId: 'j1', status: 'failed' }))

      expect(audit()).toMatchObject([{ jobId: 'j1', status: 'failed', reason: 'boom' }])
      expect(mockNotificationService.publishTaskResult).toHaveBeenCalledWith(
        expect.objectContaining({
          resultId: 'j1',
          status: 'failed',
          errorSummary: 'boom',
          durationMs: 1000,
          target: { kind: 'scheduled-task', taskId: 's1', runId: 'j1' }
        })
      )
    })

    it.each([
      {
        locale: 'en-US',
        message: 'Task timed out after 1 minute(s)',
        expectedSummary: 'Reached the 1-minute maximum execution time'
      },
      {
        locale: 'zh-CN',
        message: 'Task timed out after 1.5 minute(s)',
        expectedSummary: '已达到最长执行时间（1.5 分钟）'
      }
    ])(
      'publishes a localized maximum-execution-time summary for timed-out runs in $locale (#29901)',
      async ({ locale, message, expectedSummary }) => {
        testLocale = locale
        agentTaskJobHandler.onEnqueued?.(pending('j-timeout'))
        vi.mocked(jobService.getById).mockReturnValue({
          ...makeTerminal('failed', 'j-timeout'),
          input: { agentId: 'a1' },
          metadata: { taskFailureReason: 'timeout' },
          error: { code: 'HANDLER_THREW', message, retryable: false }
        })
        vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([])

        await agentTaskJobHandler.onSettled?.(makeSettled({ jobId: 'j-timeout', status: 'failed' }))

        expect(audit()).toMatchObject([{ jobId: 'j-timeout', status: 'failed', reasonCode: 'timeout' }])
        expect(mockNotificationService.publishTaskResult).toHaveBeenCalledWith(
          expect.objectContaining({
            resultId: 'j-timeout',
            status: 'failed',
            errorSummary: expectedSummary,
            target: { kind: 'scheduled-task', taskId: 's1', runId: 'j-timeout' }
          })
        )
      }
    )

    it('does not treat matching provider wording without timeout reasonCode as a local execution-limit timeout', async () => {
      agentTaskJobHandler.onEnqueued?.(pending('j-provider-text'))
      vi.mocked(jobService.getById).mockReturnValue({
        ...makeTerminal('failed', 'j-provider-text'),
        input: { agentId: 'a1' },
        metadata: {},
        error: { code: 'HANDLER_THREW', message: 'Task timed out after 1 minute(s)', retryable: false }
      })
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([])

      await agentTaskJobHandler.onSettled?.(makeSettled({ jobId: 'j-provider-text', status: 'failed' }))

      expect(audit()).toMatchObject([{ jobId: 'j-provider-text', status: 'failed', reasonCode: 'HANDLER_THREW' }])
      expect(mockNotificationService.publishTaskResult).toHaveBeenCalledWith(
        expect.objectContaining({
          resultId: 'j-provider-text',
          status: 'failed',
          errorSummary: 'Task timed out after 1 minute(s)',
          target: { kind: 'scheduled-task', taskId: 's1', runId: 'j-provider-text' }
        })
      )
    })

    // Catches a skipped run notifying, or a run whose record was never written notifying from a stale source.
    it('notifies only runs whose record settled with a notified status', async () => {
      vi.mocked(jobService.getById).mockReturnValue({
        ...makeTerminal('completed', 'j-skipped'),
        input: { agentId: 'a1' },
        output: { kind: 'skipped', result: 'Skipped (disabled)', reasonCode: 'owner-disabled' }
      })
      await agentTaskJobHandler.onSettled?.(makeSettled({ jobId: 'j-skipped', status: 'completed' }))
      vi.mocked(jobService.getById).mockReturnValue(null)
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([])
      await agentTaskJobHandler.onSettled?.(makeSettled({ jobId: 'j-unrecorded', status: 'failed' }))

      expect(audit()).toMatchObject([{ jobId: 'j-skipped', status: 'skipped' }])
      expect(mockNotificationService.publishTaskResult).not.toHaveBeenCalled()
    })

    // Catches a missed fire that leaves no record, or one record per missed fire.
    it('records one missed row with the missed count', async () => {
      dbh.db
        .update(jobScheduleTable)
        .set({ jobInputTemplate: { agentId: 'a1' } })
        .run()

      await agentTaskJobHandler.onMissed?.({ scheduleId: 's1', type: 'agent.task', missedCount: 7, lastFireAt: 1000 })

      const [missed] = audit()
      expect(missed).toMatchObject({ taskId: 's1', agentId: 'a1', status: 'missed', missedCount: 7, jobId: null })
      expect(vi.mocked(agentTaskService.notifyRunChange).mock.calls).toEqual([['s1', missed.id, 'membership']])
      expect(runAgentTask).not.toHaveBeenCalled()
    })
  })

  describe('execute', () => {
    it('publishes the run-state change before running so open task lists leave the previous state', async () => {
      vi.mocked(jobService.getById).mockReturnValueOnce(makeTerminal('completed', 'j1'))
      vi.mocked(runAgentTask).mockImplementationOnce(async () => {
        expect(vi.mocked(agentTaskService.notifyRunChange).mock.calls).toEqual([['s1', 'j1', 'projection']])
        return { kind: 'executed', result: 'ok', summary: null }
      })

      await agentTaskJobHandler.execute({ jobId: 'j1' } as JobContext<AgentTaskInput>)

      expect.assertions(1)
    })

    // AC8: catches a second run of a task starting while the first still runs.
    it('coalesces a run of a task whose other run is still running', async () => {
      const running = (id: string): JobSnapshot => ({
        ...makeTerminal('completed', id),
        status: 'running',
        finishedAt: null,
        input: { agentId: 'a1' }
      })
      for (const id of ['j-first', 'j-overlap']) {
        dbh.db
          .insert(jobTable)
          .values({
            id,
            type: 'agent.task',
            scheduleId: 's1',
            queue: 'agent:a1',
            status: 'running',
            scheduledAt: 1,
            input: { agentId: 'a1' }
          })
          .run()
      }
      vi.mocked(runAgentTask).mockResolvedValue({ kind: 'executed', result: 'ok', summary: null })
      vi.mocked(jobService.getById).mockReturnValueOnce(running('j-first')).mockReturnValueOnce(running('j-overlap'))

      await agentTaskJobHandler.execute({ jobId: 'j-first' } as JobContext<AgentTaskInput>)
      const overlap = await agentTaskJobHandler.execute({ jobId: 'j-overlap' } as JobContext<AgentTaskInput>)

      expect(overlap).toEqual({
        kind: 'skipped',
        result: 'Skipped (another run is running)',
        reasonCode: 'run-in-progress'
      })
      expect(runAgentTask).toHaveBeenCalledTimes(1)
      expect(
        new Map(
          dbh.db
            .select()
            .from(agentTaskRunTable)
            .all()
            .map((row) => [row.jobId, row.status])
        )
      ).toEqual(
        new Map([
          ['j-first', 'running'],
          ['j-overlap', 'coalesced']
        ])
      )
    })

    it('does not publish for an ad-hoc job with no schedule', async () => {
      vi.mocked(jobService.getById).mockReturnValueOnce({ ...makeTerminal('completed', 'j1'), scheduleId: null })

      await agentTaskJobHandler.execute({ jobId: 'j1' } as JobContext<AgentTaskInput>)

      expect(agentTaskService.notifyRunChange).not.toHaveBeenCalled()
    })
  })

  describe('onSettled admission cleanup', () => {
    it.each(['completed', 'failed', 'cancelled'] as const)(
      'clears the admitted-job record once %s is durable',
      async (status) => {
        // Keep the circuit breaker out of the way; cleanup is under test.
        vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValue([])
        vi.mocked(jobService.getById).mockReturnValue(makeTerminal(status, 'job-1'))
        await agentTaskJobHandler.onSettled?.(makeSettled({ status }))
        expect(mockClearTaskAdmission).toHaveBeenCalledWith({ scheduleId: 's1', jobId: 'job-1' })
      }
    )

    it('keeps membership when the terminal write was not durable', async () => {
      // finalizeJob still invokes onSettled with a synthetic snapshot when the
      // terminal write fails; the live row stays non-terminal and restart
      // recovery replays the job, so its admission must survive.
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValue([])
      vi.mocked(jobService.getById).mockReturnValue({ ...makeTerminal('failed', 'job-1'), status: 'running' })
      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'failed' }))
      expect(mockClearTaskAdmission).not.toHaveBeenCalled()
    })

    it('skips cleanup for jobs without a schedule', async () => {
      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'completed', scheduleId: null }))
      expect(mockClearTaskAdmission).not.toHaveBeenCalled()
    })

    it('keeps settle handling alive when cleanup fails', async () => {
      vi.mocked(jobService.getById).mockReturnValue(makeTerminal('completed', 'job-1'))
      mockClearTaskAdmission.mockImplementationOnce(() => {
        throw new Error('db down')
      })
      await expect(agentTaskJobHandler.onSettled?.(makeSettled({ status: 'completed' }))).resolves.not.toThrow()
    })
  })

  describe('onSettled circuit breaker', () => {
    it('pauses schedule after 3 consecutive failures', async () => {
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([
        makeTerminal('failed', 'a'),
        makeTerminal('failed', 'b'),
        makeTerminal('failed', 'c')
      ])

      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'failed' }))

      expect(jobService.listRecentTerminalByScheduleId).toHaveBeenCalledWith('s1', 3, {
        excludeOutputReasonCode: AGENT_TASK_RUN_COALESCED_REASON
      })
      expect(jobScheduleService.getById('s1')).toMatchObject({
        enabled: false,
        metadata: { circuitBreakerPaused: true }
      })
      expect(syncTimerSpy).toHaveBeenCalledWith('s1')
    })

    it('does not pause when the latest is failed but a recent one is completed', async () => {
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([
        makeTerminal('failed', 'a'),
        makeTerminal('completed', 'b'),
        makeTerminal('failed', 'c')
      ])

      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'failed' }))

      expect(jobScheduleService.getById('s1')?.enabled).toBe(true)
    })

    it('does not pause when the recent-terminal window is not yet full', async () => {
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([
        makeTerminal('failed', 'a'),
        makeTerminal('failed', 'b')
      ])

      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'failed' }))

      expect(jobScheduleService.getById('s1')?.enabled).toBe(true)
    })

    it('keeps a skipped one-shot eligible for another manual catch-up', async () => {
      const at = Date.now() - 1000
      jobScheduleService.update('s1', {
        trigger: { kind: 'once', at },
        enabled: false,
        metadata: { missed: { reason: 'agent_archived', at, jobId: 'job-1' } }
      })

      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'completed', output: { kind: 'skipped' } }))

      expect(jobScheduleService.getById('s1')).toMatchObject({
        metadata: { missed: { reason: 'agent_archived', at } },
        lastRun: null
      })

      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'completed', output: { kind: 'executed' } }))

      expect(jobScheduleService.getById('s1')?.metadata).not.toHaveProperty('missed')
      expect(jobScheduleService.getById('s1')?.lastRun).not.toBeNull()
    })

    it('does not act on non-failed terminal events', async () => {
      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'completed' }))
      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'cancelled' }))

      expect(jobService.listRecentTerminalByScheduleId).not.toHaveBeenCalled()
      expect(jobScheduleService.getById('s1')?.enabled).toBe(true)
    })

    // Catches a settle published as a projection, which leaves a filtered run list without the run.
    it.each(['completed', 'failed', 'cancelled'] as const)(
      'publishes one run membership change on %s',
      async (status) => {
        vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([])
        await agentTaskJobHandler.onSettled?.(makeSettled({ status }))

        expect(vi.mocked(agentTaskService.notifyRunChange).mock.calls).toEqual([['s1', 'job-1', 'membership']])
      }
    )

    // Catches a completed run's session waiting for the sweep, or a failed run's session lost before its 7 days.
    it.each([
      ['completed', true],
      ['failed', false],
      ['cancelled', false]
    ] as const)('releases the run session of a %s run: %s', async (status, released) => {
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([])
      await agentTaskJobHandler.onSettled?.(makeSettled({ status }))

      expect(releaseRunSession.mock.calls).toEqual(released ? [['job-1']] : [])
    })

    it('does not act when the failed job has no scheduleId (ad-hoc enqueue)', async () => {
      await agentTaskJobHandler.onSettled?.(makeSettled({ status: 'failed', scheduleId: null }))

      expect(jobService.listRecentTerminalByScheduleId).not.toHaveBeenCalled()
      expect(jobScheduleService.getById('s1')?.enabled).toBe(true)
      expect(agentTaskService.notifyRunChange).not.toHaveBeenCalled()
    })

    it('swallows pause-write errors so onSettled cannot throw', async () => {
      vi.mocked(jobService.listRecentTerminalByScheduleId).mockReturnValueOnce([
        makeTerminal('failed', 'a'),
        makeTerminal('failed', 'b'),
        makeTerminal('failed', 'c')
      ])
      updateTxSpy.mockImplementationOnce(() => {
        throw new Error('db lost')
      })

      await expect(agentTaskJobHandler.onSettled?.(makeSettled({ status: 'failed' }))).resolves.not.toThrow()
    })
  })
})
