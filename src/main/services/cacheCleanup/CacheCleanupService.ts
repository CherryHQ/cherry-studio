import { Mutex } from 'async-mutex'

import { loggerService } from '@logger'
import { resolveStorageRoots, type StorageRoots } from '@main/ai/agents/workspaceStoragePaths'
import type { CacheCleanupGroup } from '@shared/types/cacheCleanup'
import type {
  CacheCleanupGroupInspection,
  CacheCleanupGroupResult,
  CacheCleanupInspection,
  CacheCleanupRunResult
} from '@shared/types/cacheCleanupIpc'

import { clearLegacyV1, inspectLegacyV1Detailed } from './legacyV1'
import { clearLogs, inspectLogs, sweepAgedLogs } from './logs'
import { clearOrphanedData, inspectOrphanedDataDetailed } from './orphanedData'
import { clearNormalCache, clearSiteData, inspectNormalCache, inspectSiteData } from './sessionData'
import { issue, resultFromSteps, toSizeSnapshot } from './shared'
import { protectedStoragePaths } from './workspaceProtection'

const logger = loggerService.withContext('CacheCleanup')

async function inspectGroup(group: CacheCleanupGroup, excludedPaths?: ReadonlySet<string>) {
  const empty = { appDataOverlapBytes: 0, filesOverlapBytes: 0 }
  try {
    if (!excludedPaths) throw new Error('Protected storage roots are incomplete')
    if (group === 'orphaned_data') return await inspectOrphanedDataDetailed(excludedPaths)
    if (group === 'legacy_v1') return await inspectLegacyV1Detailed(excludedPaths)
    const inspect =
      group === 'normal_cache' ? inspectNormalCache : group === 'site_data' ? inspectSiteData : inspectLogs
    return { ...empty, snapshot: await inspect(excludedPaths) }
  } catch (error) {
    logger.warn('Could not inspect cache cleanup group', { group, error })
    return { ...empty, snapshot: toSizeSnapshot({ bytes: 0, issues: [issue(group, 'inspection_failed')] }, 'exact') }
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

  public async inspect(groups: CacheCleanupGroup[]): Promise<CacheCleanupInspection> {
    const { results } = await this.inspectWithOverlap(groups)
    return { results }
  }

  /** Share the overview's read-only root snapshot. Deletion resolves ownership again. */
  public async inspectWithOverlap(
    groups: CacheCleanupGroup[],
    options?: { readonly roots?: StorageRoots; readonly excludedPaths?: ReadonlySet<string> }
  ) {
    const excluded = protectedStoragePaths(options?.roots ?? (await resolveStorageRoots()))
    for (const path of options?.excludedPaths ?? []) excluded?.add(path)
    let appDataOverlapBytes = 0
    let filesOverlapBytes = 0
    const results = await Promise.all(
      groups.map(async (group): Promise<CacheCleanupGroupInspection> => {
        const detail = await inspectGroup(group, excluded)
        appDataOverlapBytes += detail.appDataOverlapBytes
        filesOverlapBytes += detail.filesOverlapBytes
        return { group, size: detail.snapshot }
      })
    )
    return { results, appDataOverlapBytes, filesOverlapBytes }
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
