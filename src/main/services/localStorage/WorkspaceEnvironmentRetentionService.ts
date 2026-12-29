import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'

import { isRetentionEnabled, sweepExpiredEnvironments } from './environmentCleanup'

declare module '@main/core/job/jobRegistry' {
  interface JobRegistry {
    'local-storage.worktree-retention': Record<string, never>
  }
}

const logger = loggerService.withContext('WorkspaceEnvironmentRetentionService')

export const WORKTREE_RETENTION_JOB = 'local-storage.worktree-retention' as const
const RETENTION_KEY = 'data.local_storage.worktree_auto_release_days' as const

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
  private policyVersion = 0
  private stopped = false
  private pending?: Promise<void>

  protected onInit(): void {
    this.stopped = false
    const jobs = application.get('JobManager')
    if (!jobs.hasHandler(WORKTREE_RETENTION_JOB)) {
      jobs.registerHandler(WORKTREE_RETENTION_JOB, {
        recovery: 'singleton',
        defaultConcurrency: 1,
        execute: ({ signal }) => this.run(signal)
      })
    }
  }

  protected onReady(): void {
    const jobs = application.get('JobManager')
    if (!jobs.getJobSchedule(WORKTREE_RETENTION_JOB)) {
      jobs.registerJobSchedule({
        type: WORKTREE_RETENTION_JOB,
        trigger: { kind: 'interval', ms: SWEEP_INTERVAL_MS },
        jobInputTemplate: {},
        catchUpPolicy: { kind: 'after-startup', minutes: 3 }
      })
    }
    const preferences = application.get('PreferenceService')
    this.registerDisposable(
      preferences.subscribeChange(RETENTION_KEY, () => {
        this.policyVersion++
        if (!this.stopped && isRetentionEnabled(preferences.get(RETENTION_KEY))) {
          jobs.enqueue(WORKTREE_RETENTION_JOB, {})
        }
      })
    )
  }

  protected override async onStop(): Promise<void> {
    this.stopped = true
    this.policyVersion++
    // The handler reports failures to JobManager. Shutdown only waits for the running job to finish.
    await this.pending?.catch(() => undefined)
  }

  private async run(signal: AbortSignal) {
    signal.throwIfAborted()
    const version = this.policyVersion
    const readDays = () =>
      this.stopped || signal.aborted || this.policyVersion !== version
        ? 0
        : application.get('PreferenceService').get(RETENTION_KEY)
    const days = readDays()
    if (!isRetentionEnabled(days)) return

    this.pending = sweepExpiredEnvironments(readDays).then((result) => {
      signal.throwIfAborted()
      if (result.releasedCount || result.failedCount) {
        logger.info('Completed scheduled workspace environment cleanup', { days, ...result })
      }
    })
    try {
      await this.pending
    } finally {
      this.pending = undefined
    }
  }
}
