import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { loggerService } from '@logger'
import { isPastRetention, workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { measurePaths } from '@main/services/cacheCleanup'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { WorkspaceEnvironmentErrorCode } from '@shared/ipc/errors/workspaceEnvironment'
import { type LocalStorageCleanSafeResult, WORKTREE_AUTO_RELEASE_DAYS } from '@shared/types/localStorage'
import { Mutex } from '@shared/utils/async'

import { inspectEnvironmentPathStatus, inspectIdleDirectory, type RetentionPolicy } from './environmentActivity'

const logger = loggerService.withContext('environmentCleanup')
const cleanupLock = new Mutex()
const DAY_MS = 86_400_000

type CleanupRequest =
  | { confirmed: ReadonlySet<string>; policy?: never }
  | { confirmed?: never; policy: RetentionPolicy }

export function isRetentionEnabled(days: number) {
  return days !== 0 && WORKTREE_AUTO_RELEASE_DAYS.some((value) => value === days)
}

export function sweepExpiredEnvironments(readDays: () => number, now = Date.now()) {
  const days = readDays()
  const policy = {
    cutoffMs: now - days * DAY_MS,
    isCurrent: () => isRetentionEnabled(days) && readDays() === days
  }
  return cleanupLock.runExclusive(() => runCleanup({ policy }))
}

export function cleanSafeEnvironments(environmentIds: readonly string[]) {
  const confirmed = new Set(environmentIds)
  return cleanupLock.runExclusive(() => runCleanup({ confirmed }))
}

async function runCleanup({ confirmed, policy }: CleanupRequest): Promise<LocalStorageCleanSafeResult> {
  if (policy && !policy.isCurrent()) return { releasedCount: 0, skippedCount: 0, failedCount: 0, freedBytes: 0 }
  const candidates = agentWorkspaceEnvironmentService.listUnreferenced(confirmed ? [...confirmed] : undefined)
  let releasedCount = 0
  let failedCount = 0
  let freedBytes = 0
  for (const env of candidates) {
    if (confirmed && !confirmed.has(env.id)) continue
    if (policy && !policy.isCurrent()) break
    if (policy && !isPastRetention(env, policy.cutoffMs)) continue
    try {
      let bytes: number
      let unattended
      if (policy) {
        const idle = await inspectIdleDirectory(env.path, policy)
        if (!idle) continue
        if (!policy.isCurrent()) break
        bytes = idle.bytes
        unattended = { ...policy, verifyActivity: idle.verifyActivity }
      } else {
        if ((await inspectEnvironmentPathStatus(env.path)) !== 'exists') continue
        bytes = (await measurePaths([{ item: env.id, path: env.path }])).bytes
      }
      // Release re-inspects risks under the reservation. No per-item options were confirmed here.
      await workspaceEnvironmentService.release(env.id, { keepFiles: false, force: false, options: {}, unattended })
      releasedCount++
      freedBytes += bytes
    } catch (error) {
      if (policy && !policy.isCurrent()) break
      if (
        error instanceof IpcError &&
        (error.code === WorkspaceEnvironmentErrorCode.IN_USE ||
          error.code === WorkspaceEnvironmentErrorCode.PROVISIONER_NOT_FOUND ||
          error.code === WorkspaceEnvironmentErrorCode.RELEASE_RISKS)
      )
        continue
      failedCount++
      logger.warn('Failed to clean workspace environment', { id: env.id, error })
    }
  }
  return {
    releasedCount,
    failedCount,
    skippedCount: (confirmed?.size ?? candidates.length) - releasedCount - failedCount,
    freedBytes
  }
}
