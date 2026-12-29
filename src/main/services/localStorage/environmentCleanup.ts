import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { loggerService } from '@logger'
import { workspaceEnvironmentService } from '@main/ai/agents/WorkspaceEnvironmentService'
import { measurePaths } from '@main/services/cacheCleanup'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { WorkspaceEnvironmentErrorCode } from '@shared/ipc/errors/workspaceEnvironment'
import type { LocalStorageCleanSafeResult } from '@shared/types/localStorage'
import { Mutex } from '@shared/utils/async'

import { inspectEnvironmentPathStatus } from './environmentActivity'

const logger = loggerService.withContext('environmentCleanup')
const cleanupLock = new Mutex()

export function cleanSafeEnvironments(environmentIds: readonly string[]) {
  const confirmed = new Set(environmentIds)
  return cleanupLock.runExclusive(() => runCleanup(confirmed))
}

async function runCleanup(confirmed: ReadonlySet<string>): Promise<LocalStorageCleanSafeResult> {
  const candidates = agentWorkspaceEnvironmentService.listUnreferenced([...confirmed])
  let releasedCount = 0
  let failedCount = 0
  let freedBytes = 0
  for (const env of candidates) {
    if (!confirmed.has(env.id)) continue
    try {
      if ((await inspectEnvironmentPathStatus(env.path)) !== 'exists') continue
      const measure = await measurePaths([{ item: env.id, path: env.path }])
      // Release re-inspects risks under the reservation. No per-item options were confirmed here.
      await workspaceEnvironmentService.release(env.id, { keepFiles: false, force: false, options: {} })
      releasedCount++
      freedBytes += measure.bytes
    } catch (error) {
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
  return { releasedCount, failedCount, skippedCount: confirmed.size - releasedCount - failedCount, freedBytes }
}
