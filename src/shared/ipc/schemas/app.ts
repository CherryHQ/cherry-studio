import type { ProgressInfo, UpdateInfo } from 'builder-util-runtime'
import * as z from 'zod'

import { APP_EDITIONS, type AppEdition } from '../../types/appEdition'
import {
  CACHE_CLEANUP_GROUPS,
  CACHE_CLEANUP_RESULT_STATUSES,
  CACHE_CLEANUP_SIZE_ACCURACIES,
  CACHE_CLEANUP_SIZE_COMPLETENESS
} from '../../types/cacheCleanup'
import { USER_DATA_RELOCATION_VALIDATION_REASONS } from '../../types/userDataRelocation'
import { isStableReleaseVersion } from '../../utils/releaseNotes'
import { defineRoute } from '../define'
import { WorkspaceEnvironmentReleaseRiskSchema } from './agent'

const relocationInspectionSchema = z.discriminatedUnion('valid', [
  z.object({ valid: z.literal(true), targetEmpty: z.boolean() }),
  z.object({ valid: z.literal(false), reason: z.enum(USER_DATA_RELOCATION_VALIDATION_REASONS) })
])

const cacheCleanupGroupSchema = z.enum(CACHE_CLEANUP_GROUPS)
const cacheCleanupSizeSchema = z.object({
  bytes: z.number().int().nonnegative().nullable(),
  accuracy: z.enum(CACHE_CLEANUP_SIZE_ACCURACIES),
  completeness: z.enum(CACHE_CLEANUP_SIZE_COMPLETENESS)
})
const cacheCleanupGroupsInputSchema = z
  .object({
    groups: z.array(cacheCleanupGroupSchema).min(1)
  })
  .refine(({ groups }) => new Set(groups).size === groups.length, {
    message: 'Cache cleanup groups must be unique',
    path: ['groups']
  })

const localStorageCategoryKeySchema = z.enum([
  'worktrees',
  'repos',
  'app_data',
  'local_models',
  'dependencies',
  'cache_logs'
])
const localStorageCompletenessSchema = z.enum(['complete', 'partial'])
const localStorageSizeSchema = z.object({
  bytes: z.number().int().nonnegative().nullable(),
  completeness: localStorageCompletenessSchema
})
const localStorageCategoryUsageSchema = localStorageSizeSchema.extend({ key: localStorageCategoryKeySchema })
const storageDirectoryTargetSchema = z.strictObject({
  path: z.string().min(1),
  pluginId: z.string().min(1),
  providerId: z.string().min(1)
})
const localStorageClonedRepoSchema = z.object({
  providerId: z.string().min(1),
  pluginId: z.string(),
  name: z.string(),
  displayPath: z.string(),
  path: z.string(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  sizeCompleteness: localStorageCompletenessSchema,
  inUse: z.boolean(),
  hasLocalWork: z.boolean(),
  hasActiveCloneLock: z.boolean()
})
const localStorageOverviewSchema = z.object({
  disk: z.object({
    freeBytes: z.number().int().nonnegative().nullable()
  }),
  categories: z.array(localStorageCategoryUsageSchema),
  breakdown: z.object({
    files: localStorageSizeSchema,
    database: localStorageSizeSchema,
    other: localStorageSizeSchema,
    toolchain: localStorageSizeSchema,
    runtime: localStorageSizeSchema,
    ovms: localStorageSizeSchema
  }),
  totalBytes: z.number().int().nonnegative(),
  completeness: localStorageCompletenessSchema,
  paths: z.object({
    appDataPath: z.string(),
    environmentRoots: z.array(z.string()),
    repositoryRoots: z.array(z.string()),
    homePath: z.string()
  }),
  cacheGroups: z.array(
    z.object({
      group: cacheCleanupGroupSchema,
      size: cacheCleanupSizeSchema
    })
  )
})
const localStorageEnvironmentStatusSchema = z.enum([
  'in_use',
  'safe',
  'risky',
  'missing',
  'inaccessible',
  'unavailable'
])
const localStorageManagedEnvironmentSchema = z.object({
  id: z.string(),
  name: z.string(),
  label: z.string().nullable(),
  path: z.string(),
  pluginId: z.string(),
  workspaceName: z.string().nullable(),
  workspacePath: z.string().nullable(),
  pathStatus: z.enum(['exists', 'missing', 'inaccessible']),
  sizeBytes: z.number().int().nonnegative().nullable(),
  sizeCompleteness: localStorageCompletenessSchema,
  claimedByWorkspace: z.boolean(),
  boundSessions: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      trashed: z.boolean()
    })
  ),
  status: localStorageEnvironmentStatusSchema,
  risks: z.array(WorkspaceEnvironmentReleaseRiskSchema)
})
const localStorageOrphanDirectorySchema = z.object({
  providerId: z.string().min(1),
  pluginId: z.string(),
  name: z.string(),
  path: z.string(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  sizeCompleteness: localStorageCompletenessSchema
})
const localStorageEnvironmentsSnapshotSchema = z.object({
  completeness: localStorageCompletenessSchema,
  environmentRoots: z.array(z.string()),
  environments: z.array(localStorageManagedEnvironmentSchema),
  orphanDirectories: z.array(localStorageOrphanDirectorySchema)
})

export const appRequestSchemas = {
  'app.quit_confirmation.ack': defineRoute({
    input: z.object({ requestId: z.string().min(1) }),
    output: z.boolean()
  }),
  'app.quit_confirmation.respond': defineRoute({
    input: z.object({ requestId: z.string().min(1), decision: z.enum(['continue', 'quit']) }),
    output: z.void()
  }),
  'app.edition.get': defineRoute({ input: z.void(), output: z.enum(APP_EDITIONS) }),
  'app.mobile.get_android_download_url': defineRoute({ input: z.void(), output: z.url() }),
  'app.get_info': defineRoute({
    input: z.void(),
    output: z.object({
      version: z.string(),
      isPackaged: z.boolean(),
      appPath: z.string(),
      homePath: z.string(),
      notesPath: z.string(),
      configPath: z.string(),
      appDataPath: z.string(),
      resourcesPath: z.string(),
      logsPath: z.string(),
      arch: z.string(),
      isPortable: z.boolean(),
      installPath: z.string()
    })
  }),
  'app.user_data_relocation.inspect': defineRoute({
    input: z.object({ path: z.string().min(1) }),
    output: relocationInspectionSchema
  }),
  'app.user_data_relocation.request': defineRoute({
    input: z.object({
      path: z.string().min(1),
      copy: z.boolean()
    }),
    output: z.void()
  }),
  'app.cache_cleanup.inspect': defineRoute({
    input: cacheCleanupGroupsInputSchema,
    output: z.object({
      results: z.array(
        z.object({
          group: cacheCleanupGroupSchema,
          size: cacheCleanupSizeSchema
        })
      )
    })
  }),
  'app.cache_cleanup.run': defineRoute({
    input: cacheCleanupGroupsInputSchema,
    output: z.object({
      results: z.array(
        z.object({
          group: cacheCleanupGroupSchema,
          status: z.enum(CACHE_CLEANUP_RESULT_STATUSES)
        })
      )
    })
  }),
  'app.local_storage.inspect_overview': defineRoute({
    input: z.void(),
    output: localStorageOverviewSchema
  }),
  'app.local_storage.list_repos': defineRoute({
    input: z.void(),
    output: z.object({ completeness: localStorageCompletenessSchema, repos: z.array(localStorageClonedRepoSchema) })
  }),
  'app.local_storage.list_environments': defineRoute({
    input: z.void(),
    output: localStorageEnvironmentsSnapshotSchema
  }),
  'app.local_storage.clean_safe_environments': defineRoute({
    input: z.strictObject({ environmentIds: z.array(z.string().min(1).max(200)).min(1) }),
    output: z.object({
      skippedCount: z.number().int().nonnegative(),
      releasedCount: z.number().int().nonnegative(),
      failedCount: z.number().int().nonnegative(),
      freedBytes: z.number().int().nonnegative()
    })
  }),
  'app.local_storage.remove_orphan_directory': defineRoute({
    input: storageDirectoryTargetSchema,
    output: z.void()
  }),
  'app.local_storage.remove_cloned_repo': defineRoute({
    input: storageDirectoryTargetSchema.extend({ confirmLocalWork: z.boolean().optional() }),
    output: z.void()
  }),
  'app.relaunch': defineRoute({ input: z.void(), output: z.void() }),
  // `resolve` expands a leading `~` to the home directory before resolving to an absolute path.
  'app.path.resolve': defineRoute({ input: z.string(), output: z.string() }),
  'app.path.is_inside': defineRoute({
    input: z.strictObject({ childPath: z.string(), parentPath: z.string() }),
    output: z.boolean()
  }),
  'app.path.has_write_permission': defineRoute({ input: z.string(), output: z.boolean() }),
  'app.adjust_zoom': defineRoute({
    input: z.object({ delta: z.number(), reset: z.boolean().optional() }),
    output: z.number()
  }),
  'app.data_reset.request': defineRoute({ input: z.void(), output: z.void() }),
  'app.updater.check_for_update': defineRoute({ input: z.void(), output: z.void() }),
  'app.updater.release_notes.get': defineRoute({
    input: z.void(),
    output: z
      .array(z.object({ releaseNotes: z.string().min(1), version: z.string().min(1) }))
      .min(1)
      .nullable()
  }),
  'app.updater.upgrade_notes.get': defineRoute({
    input: z.object({ targetVersion: z.string().refine(isStableReleaseVersion) }),
    output: z.object({
      fromVersion: z.string(),
      toVersion: z.string(),
      historyStatus: z.enum(['available', 'unavailable']),
      releases: z.array(z.object({ version: z.string(), releaseNotes: z.string() }))
    })
  }),
  'app.updater.quit_and_install': defineRoute({ input: z.void(), output: z.void() })
}

/**
 * A `not_available` result is not always "already current": electron-updater
 * reports it with the feed's target even when that target is older than the
 * install (withdrawn or stale feed) or newer but unoffered (staged rollout).
 * `isCurrent` carries the explicit comparison so the UI never presents a
 * withheld rollout as up to date. The compared versions stay in main-process logs.
 */
export type AppUpdaterNotAvailablePayload = {
  isCurrent: boolean
}

export type AppQuitConfirmationRequestPayload = {
  requestId: string
  title: string
  message: string
  detail: string
  continueLabel: string
  quitLabel: string
}

export type AppQuitConfirmationEndedPayload = { requestId: string }

export type AppEventSchemas = {
  'app.quit_confirmation.requested': AppQuitConfirmationRequestPayload
  'app.quit_confirmation.ended': AppQuitConfirmationEndedPayload
  'app.updater.error': Error
  'app.updater.available': UpdateInfo
  'app.edition_changed': AppEdition
  'app.updater.not_available': AppUpdaterNotAvailablePayload
  'app.updater.download_progress': ProgressInfo
  'app.updater.downloaded': UpdateInfo
  'app.local_storage.changed': { reason: 'environment_released' | 'orphan_removed' | 'repo_removed' }
}
