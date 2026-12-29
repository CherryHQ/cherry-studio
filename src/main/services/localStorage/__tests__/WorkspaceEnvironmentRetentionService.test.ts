import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { jobService } from '@data/services/JobService'
import { JobManager } from '@main/core/job/JobManager'
import { BaseService } from '@main/core/lifecycle'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'

import * as cleanup from '../environmentCleanup'
import { WORKTREE_RETENTION_JOB, WorkspaceEnvironmentRetentionService } from '../WorkspaceEnvironmentRetentionService'

vi.mock('@application', async () => (await import('@test-mocks/main/application')).mockApplicationFactory())

describe('scheduled workspace retention', () => {
  setupTestDatabase()
  let service: WorkspaceEnvironmentRetentionService
  let jobs: JobManager
  let scheduler: SchedulerService
  let days: number
  const listeners = new Set<() => void>()
  const changeTo = (value: number) => {
    days = value
    for (const listener of listeners) listener()
  }

  beforeEach(async () => {
    days = 0
    BaseService.resetInstances()
    scheduler = new SchedulerService()
    jobs = new JobManager()
    service = new WorkspaceEnvironmentRetentionService()
    MockApplicationUtils.setService('SchedulerService', scheduler)
    MockApplicationUtils.setService('JobManager', jobs)
    MockApplicationUtils.setService('PreferenceService', {
      get: () => days,
      subscribeChange: (_key: string, callback: () => void) => {
        listeners.add(callback)
        return () => listeners.delete(callback)
      }
    })
    await scheduler._doInit()
    await jobs._doInit()
    await service._doInit()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await service._doStop()
    await jobs._doStop()
    await scheduler._doStop()
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
    listeners.clear()
  })

  it('keeps one live subscription and one working job after an in-process restart', async () => {
    const schedule = jobs.getJobSchedule(WORKTREE_RETENTION_JOB)
    expect(schedule).toMatchObject({ trigger: { kind: 'interval', ms: 12 * 60 * 60 * 1000 } })
    await service._doStop()
    await jobs._doStop()
    await scheduler._doStop()
    expect(listeners.size).toBe(0)
    await scheduler._doInit()
    await jobs._doInit()
    await service._doInit()
    expect(jobs.getJobSchedule(WORKTREE_RETENTION_JOB)?.id).toBe(schedule?.id)
    const enqueue = vi.spyOn(jobs, 'enqueue')
    const query = vi.spyOn(agentWorkspaceEnvironmentService, 'listUnreferenced')
    for (const value of [0, -1, 1, 15, Number.NaN]) changeTo(value)
    expect(enqueue).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
    changeTo(30)
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith(WORKTREE_RETENTION_JOB, {})
    const handle = enqueue.mock.results[0].value
    expect((await handle.finished).status).toBe('completed')
    expect(query).toHaveBeenCalledOnce()
  })

  it('persists a failed job on a candidate query error and completes a run with individual failures', async () => {
    days = 14
    vi.spyOn(agentWorkspaceEnvironmentService, 'listUnreferenced').mockImplementationOnce(() => {
      throw new Error('candidate query failed')
    })
    const failed = await jobs.enqueue(WORKTREE_RETENTION_JOB, {}, { maxAttempts: 1 }).finished
    expect(failed.status).toBe('failed')
    expect(jobService.getById(failed.id)?.status).toBe('failed')
    vi.spyOn(cleanup, 'sweepExpiredEnvironments').mockResolvedValueOnce({
      releasedCount: 1,
      failedCount: 1,
      skippedCount: 0,
      freedBytes: 4
    })
    expect((await jobs.enqueue(WORKTREE_RETENTION_JOB, {}).finished).status).toBe('completed')
  })

  it('lets JobManager retry a transient candidate query failure', async () => {
    days = 7
    const query = vi.spyOn(agentWorkspaceEnvironmentService, 'listUnreferenced').mockImplementationOnce(() => {
      throw new Error('busy')
    })
    const job = await jobs.enqueue(WORKTREE_RETENTION_JOB, {}).finished
    expect(job.status).toBe('completed')
    expect(query).toHaveBeenCalledTimes(2)
  })

  it.each(['stop', 'cancel', 'disable'])('withdraws permission during %s and drains the operation', async (mode) => {
    days = 7
    const ready = Promise.withResolvers<() => number>()
    const resume = Promise.withResolvers<void>()
    vi.spyOn(cleanup, 'sweepExpiredEnvironments').mockImplementationOnce(async (readDays) => {
      ready.resolve(readDays)
      await resume.promise
      return { releasedCount: 0, failedCount: 0, skippedCount: 1, freedBytes: 0 }
    })
    const handle = jobs.enqueue(WORKTREE_RETENTION_JOB, {})
    const read = await ready.promise
    const stopped = vi.fn()
    let stopping: Promise<unknown> | undefined
    try {
      expect(read()).toBe(7)
      if (mode === 'stop') stopping = service._doStop().then(stopped)
      else if (mode === 'cancel') void jobs.cancel(handle.id)
      else changeTo(0)
      await vi.waitFor(() => expect(read()).toBe(0))
      expect(stopped).not.toHaveBeenCalled()
    } finally {
      resume.resolve()
      await stopping
    }
    if (mode === 'stop') expect(stopped).toHaveBeenCalledOnce()
    expect((await handle.finished).status).toBe(mode === 'cancel' ? 'cancelled' : 'completed')
  })
})
