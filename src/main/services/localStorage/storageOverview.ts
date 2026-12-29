import path from 'node:path'

import { application } from '@application'
import { agentWorkspaceEnvironmentService } from '@data/services/AgentWorkspaceEnvironmentService'
import { loggerService } from '@logger'
import { resolveStorageRoots } from '@main/ai/agents/workspaceStoragePaths'
import { cacheCleanupService, measurePaths } from '@main/services/cacheCleanup'
import type {
  LocalStorageCategoryUsage,
  LocalStorageCompleteness,
  LocalStorageOverview
} from '@shared/types/localStorage'

const logger = loggerService.withContext('StorageOverview')

function usage(bytes: number, issueCount: number): Omit<LocalStorageCategoryUsage, 'key'> {
  const partial = issueCount > 0
  return {
    bytes: partial && bytes === 0 ? null : bytes,
    completeness: partial ? 'partial' : 'complete'
  }
}

function sumUsage(...parts: Omit<LocalStorageCategoryUsage, 'key'>[]) {
  return usage(
    parts.reduce((total, part) => total + (part.bytes ?? 0), 0),
    parts.filter((part) => part.completeness === 'partial').length
  )
}

export async function inspectOverview(): Promise<LocalStorageOverview> {
  const filesName = path.basename(application.getPath('feature.files.data'))
  const db = path.basename(application.getPath('app.database.file'))
  const dbFiles = new Set([db, db + '-wal', db + '-shm', db + '-journal'])
  const files = { bytes: 0, issues: 0 }
  const database = { bytes: 0, issues: 0 }
  const appDataDir = application.getPath('app.userdata.data')
  const runtimeDir = application.getPath('app.userdata.runtime')
  const runtimeModelsDir = application.getPath('app.userdata.runtime.models')
  const toolchainDir = application.getPath('app.userdata.toolchain')
  const traceDir = application.getPath('feature.trace')
  const miseCacheDir = application.getPath('feature.binary.data.cache')
  const npmCacheDir = application.getPath('feature.binary.data.npm_cache')
  const aubeCacheDir = application.getPath('feature.binary.data.aube_metadata_cache')
  const homePath = application.getPath('sys.home')
  const ovmsDir = application.getPath('feature.ovms')
  const ovmsModelsDir = application.getPath('feature.ovms.models')

  const roots = await resolveStorageRoots()
  const { defaultWorktreesRoots, activeRoots, reposRoots, repositoryRoots } = roots
  // Custom roots can contain unrelated files. Count only the registered directories there.
  const worktreeExcludedPaths = new Set([
    ...defaultWorktreesRoots,
    ...agentWorkspaceEnvironmentService.listActivePaths()
  ])
  const worktreeTargets = [...worktreeExcludedPaths].map((path) => ({ item: 'worktree', path }))
  const storageExcludedPaths = new Set([...worktreeExcludedPaths, ...reposRoots])
  const diskPromise = application
    .get('StorageMonitorService')
    .refreshHealth()
    .then((health) => ({
      freeBytes: health.checkedAt > 0 ? health.freeBytes : null
    }))
    .catch((error: unknown) => {
      logger.warn('Failed to refresh disk space health', { error })
      return { freeBytes: null }
    })

  const [
    disk,
    worktreesMeasure,
    reposMeasure,
    appDataMeasure,
    localModelsMeasure,
    toolchain,
    runtime,
    ovms,
    cacheInspection
  ] = await Promise.all([
    diskPromise,
    measurePaths(worktreeTargets),
    measurePaths(
      reposRoots.map((root, index) => ({
        item: `repos_root:${index}`,
        path: root,
        excludedPaths: worktreeExcludedPaths
      }))
    ),
    measurePaths([
      {
        item: 'app_data',
        path: appDataDir,
        excludedPaths: storageExcludedPaths,
        // Classify immediate children during the existing walk, including SQLite sidecars.
        onEntry(name, size) {
          const part = name === filesName ? files : dbFiles.has(name) ? database : undefined
          if (part) {
            part.bytes += size.bytes
            part.issues += size.issues.length
          }
        }
      }
    ]),
    measurePaths([
      { item: 'runtime_models', path: runtimeModelsDir, excludedPaths: storageExcludedPaths },
      { item: 'ovms_models', path: ovmsModelsDir, excludedPaths: storageExcludedPaths }
    ]),
    measurePaths([
      {
        item: 'toolchain',
        path: toolchainDir,
        excludedPaths: new Set([
          path.resolve(miseCacheDir),
          path.resolve(npmCacheDir),
          path.resolve(aubeCacheDir),
          ...storageExcludedPaths
        ])
      }
    ]),
    measurePaths([
      {
        item: 'runtime',
        path: runtimeDir,
        excludedPaths: new Set([path.resolve(runtimeModelsDir), path.resolve(traceDir), ...storageExcludedPaths])
      }
    ]),
    measurePaths([
      {
        item: 'ovms_tools',
        path: ovmsDir,
        excludedPaths: new Set([path.resolve(ovmsModelsDir), ...storageExcludedPaths])
      }
    ]),
    cacheCleanupService.inspectWithOverlap(['normal_cache', 'site_data', 'orphaned_data', 'logs', 'legacy_v1'], {
      roots,
      excludedPaths: storageExcludedPaths
    })
  ])

  let cacheBytes = 0
  let cacheIssueCount = 0
  for (const entry of cacheInspection.results) {
    if (entry.size.bytes === null || entry.size.completeness === 'partial') cacheIssueCount += 1
    if (entry.size.bytes !== null) cacheBytes += entry.size.bytes
  }
  const unknownRoots = roots.complete && roots.isCurrent() ? 0 : 1
  const otherBytes = appDataMeasure.bytes - database.bytes - files.bytes
  const otherOverlap = cacheInspection.appDataOverlapBytes - cacheInspection.filesOverlapBytes
  const breakdown = {
    database: usage(database.bytes, database.issues),
    files: usage(Math.max(0, files.bytes - cacheInspection.filesOverlapBytes), files.issues),
    other: usage(Math.max(0, otherBytes - otherOverlap), appDataMeasure.issues.length - database.issues - files.issues),
    toolchain: usage(toolchain.bytes, toolchain.issues.length),
    runtime: usage(runtime.bytes, runtime.issues.length),
    ovms: usage(ovms.bytes, ovms.issues.length)
  }

  const categories: LocalStorageCategoryUsage[] = [
    { key: 'worktrees', ...usage(worktreesMeasure.bytes, worktreesMeasure.issues.length + unknownRoots) },
    { key: 'repos', ...usage(reposMeasure.bytes, reposMeasure.issues.length + unknownRoots) },
    { key: 'app_data', ...sumUsage(breakdown.database, breakdown.files, breakdown.other) },
    { key: 'local_models', ...usage(localModelsMeasure.bytes, localModelsMeasure.issues.length) },
    { key: 'dependencies', ...sumUsage(breakdown.toolchain, breakdown.runtime, breakdown.ovms) },
    { key: 'cache_logs', ...usage(cacheBytes, cacheIssueCount) }
  ]

  const totalBytes = categories.reduce((sum, category) => sum + (category.bytes ?? 0), 0)
  const completeness: LocalStorageCompleteness = categories.some((category) => category.completeness === 'partial')
    ? 'partial'
    : 'complete'

  return {
    disk,
    categories,
    breakdown,
    totalBytes,
    completeness,
    paths: {
      appDataPath: appDataDir,
      environmentRoots: activeRoots,
      repositoryRoots,
      homePath
    },
    cacheGroups: cacheInspection.results
  }
}
