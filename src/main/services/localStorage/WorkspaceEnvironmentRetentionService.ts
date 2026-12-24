import { application } from '@application'
import { loggerService } from '@logger'
import type { JobHandlerFor } from '@main/core/job/types'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'

import { localStorageService } from './LocalStorageService'

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'local-storage.worktree-retention': Record<string, never>
  }
}

const logger = loggerService.withContext('WorkspaceEnvironmentRetentionService')

export const WORKTREE_RETENTION_JOB = 'local-storage.worktree-retention' as const

// Twice a day matches LogRetentionService so long-running sessions catch day boundaries.
const SWEEP_INTERVAL_MS = 12 * 60 * 60 * 1000

/**
 * Schedules periodic auto-release of unreferenced, clean managed workspace
 * environments (worktrees) through `JobManager` so sweeps honor backup
 * quiescing, startup quiet windows, and clean shutdown draining.
 */
@Injectable('WorkspaceEnvironmentRetentionService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['JobManager', 'PluginManagerService'])
export class WorkspaceEnvironmentRetentionService extends BaseService {
  private sweepGeneration = 0
  private stopped = false
  private readonly inFlightSweeps = new Set<Promise<void>>()

  private readonly jobHandler: JobHandlerFor<typeof WORKTREE_RETENTION_JOB> = {
    recovery: 'singleton',
    defaultConcurrency: 1,
    execute: async (ctx) => {
      await this.sweep(ctx.signal)
    }
  }

  protected onInit(): void {
    this.stopped = false
    application.get('JobManager').registerHandler(WORKTREE_RETENTION_JOB, this.jobHandler)
  }

  protected onReady(): void {
    const jobManager = application.get('JobManager')
    if (!jobManager.getJobSchedule(WORKTREE_RETENTION_JOB)) {
      jobManager.registerJobSchedule({
        type: WORKTREE_RETENTION_JOB,
        trigger: { kind: 'interval', ms: SWEEP_INTERVAL_MS },
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'after-startup', minutes: 3 }
      })
    }
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('data.local_storage.worktree_auto_release_days', () => {
        this.sweepGeneration += 1
        const days = application.get('PreferenceService').get('data.local_storage.worktree_auto_release_days')
        if (!this.stopped && Number.isFinite(days) && days > 0) {
          jobManager.enqueue(WORKTREE_RETENTION_JOB, {})
        }
      })
    )
  }

  protected override async onStop(): Promise<void> {
    this.stopped = true
    this.sweepGeneration += 1
    if (this.inFlightSweeps.size > 0) {
      await Promise.allSettled([...this.inFlightSweeps])
    }
  }

  async sweep(signal?: AbortSignal): Promise<void> {
    if (this.stopped || signal?.aborted) return
    const generation = ++this.sweepGeneration
    const readPolicy = () =>
      this.stopped || signal?.aborted || this.sweepGeneration !== generation
        ? 0
        : application.get('PreferenceService').get('data.local_storage.worktree_auto_release_days')
    const retentionDays = readPolicy()
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return

    const runPromise = (async () => {
      try {
        const result = await localStorageService.sweepExpiredEnvironments(readPolicy)
        if (result.releasedCount > 0 || result.failedCount > 0) {
          logger.info('Completed scheduled worktree environment retention sweep', { retentionDays, ...result })
        }
      } catch (error) {
        logger.error('Workspace environment retention sweep failed', error as Error)
      }
    })()
    this.inFlightSweeps.add(runPromise)
    try {
      await runPromise
    } finally {
      this.inFlightSweeps.delete(runPromise)
    }
  }
}
