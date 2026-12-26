import { Mutex } from 'async-mutex'

import { loggerService } from '@logger'
import type { CacheCleanupGroup } from '@shared/types/cacheCleanup'
import type {
  CacheCleanupGroupInspection,
  CacheCleanupGroupResult,
  CacheCleanupInspection,
  CacheCleanupRunResult
} from '@shared/types/cacheCleanupIpc'

import { clearLegacyV1, inspectLegacyV1, inspectLegacyV1Detailed } from './legacyV1'
import { clearLogs, inspectLogs, sweepAgedLogs } from './logs'
import { clearOrphanedData, inspectOrphanedData, inspectOrphanedDataDetailed } from './orphanedData'
import { clearNormalCache, clearSiteData, inspectNormalCache, inspectSiteData } from './sessionData'
import { issue, resultFromSteps, toSizeSnapshot } from './shared'

const logger = loggerService.withContext('CacheCleanup')

async function inspectGroup(
  group: CacheCleanupGroup,
  excludedPaths?: ReadonlySet<string>
): Promise<CacheCleanupGroupInspection> {
  try {
    const size =
      group === 'normal_cache'
        ? await inspectNormalCache(excludedPaths)
        : group === 'site_data'
          ? await inspectSiteData(excludedPaths)
          : group === 'orphaned_data'
            ? await inspectOrphanedData(excludedPaths)
            : group === 'logs'
              ? await inspectLogs(excludedPaths)
              : await inspectLegacyV1(excludedPaths)
    return { group, size }
  } catch (error) {
    logger.error('Unexpected cache cleanup inspection failure', { group, error })
    return {
      group,
      size: toSizeSnapshot({ bytes: 0, issues: [issue(group, 'inspection_failed')] }, 'exact')
    }
  }
}

async function inspectCacheCleanup(groups: CacheCleanupGroup[]): Promise<CacheCleanupInspection> {
  return {
    results: await Promise.all(groups.map((group) => inspectGroup(group)))
  }
}

async function runGroup(group: CacheCleanupGroup): Promise<CacheCleanupGroupResult> {
  try {
    if (group === 'normal_cache') return await clearNormalCache()
    if (group === 'site_data') return await clearSiteData()
    if (group === 'orphaned_data') return await clearOrphanedData()
    if (group === 'logs') return await clearLogs()
    return await clearLegacyV1()
  } catch (error) {
    logger.error('Unexpected cache cleanup group failure', { group, error })
    return resultFromSteps(group, [{ state: 'failed' }])
  }
}

async function runCacheCleanupNow(groups: CacheCleanupGroup[]): Promise<CacheCleanupRunResult> {
  const results: CacheCleanupGroupResult[] = []
  for (const group of groups) {
    results.push(await runGroup(group))
  }
  return { results }
}

class CacheCleanupService {
  private readonly cleanupMutex = new Mutex()

  public inspect(groups: CacheCleanupGroup[]): Promise<CacheCleanupInspection> {
    return inspectCacheCleanup(groups)
  }

  /** Inspects groups in one pass and reports bytes from orphaned/legacy targets located under `app.userdata.data`. */
  public async inspectWithOverlap(
    groups: CacheCleanupGroup[],
    options?: { readonly excludedPaths?: ReadonlySet<string> }
  ): Promise<{ results: CacheCleanupGroupInspection[]; appDataOverlapBytes: number }> {
    const excludedPaths = options?.excludedPaths
    let appDataOverlapBytes = 0
    const results = await Promise.all(
      groups.map(async (group): Promise<CacheCleanupGroupInspection> => {
        if (group !== 'orphaned_data' && group !== 'legacy_v1') return inspectGroup(group, excludedPaths)
        try {
          const detailed =
            group === 'orphaned_data'
              ? await inspectOrphanedDataDetailed(excludedPaths)
              : await inspectLegacyV1Detailed(excludedPaths)
          appDataOverlapBytes += detailed.appDataOverlapBytes
          return { group, size: detailed.snapshot }
        } catch (error) {
          logger.error('Unexpected cache cleanup inspection failure', { group, error })
          return {
            group,
            size: toSizeSnapshot(
              { bytes: 0, issues: [issue(group, 'inspection_failed')] },
              group === 'legacy_v1' ? 'estimated' : 'exact'
            )
          }
        }
      })
    )
    return { results, appDataOverlapBytes }
  }

  public run(groups: CacheCleanupGroup[]): Promise<CacheCleanupRunResult> {
    const requestedGroups = [...groups]
    return this.cleanupMutex.runExclusive(() => runCacheCleanupNow(requestedGroups))
  }

  /** Drops logs past the retention window, serialized against manual cleanups. */
  public sweepLogs(retentionDays: number): Promise<number> {
    return this.cleanupMutex.runExclusive(() => sweepAgedLogs(retentionDays))
  }
}

export const cacheCleanupService = new CacheCleanupService()
