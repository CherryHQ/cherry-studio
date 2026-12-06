import type { ProgressInfo, UpdateInfo } from 'builder-util-runtime'
import * as z from 'zod'

import { APP_EDITIONS, type AppEdition } from '../../types/appEdition'
import {
  CACHE_CLEANUP_GROUPS,
  CACHE_CLEANUP_RESULT_STATUSES,
  CACHE_CLEANUP_SIZE_ACCURACIES,
  CACHE_CLEANUP_SIZE_COMPLETENESS
} from '../../types/cacheCleanup'
import { NOTES_RELOCATION_VALIDATION_REASONS } from '../../types/notesRelocation'
import { USER_DATA_RELOCATION_VALIDATION_REASONS } from '../../types/userDataRelocation'
import { isStableReleaseVersion } from '../../utils/releaseNotes'
import { defineRoute } from '../define'

const relocationInspectionSchema = z.discriminatedUnion('valid', [
  z.object({ valid: z.literal(true), targetEmpty: z.boolean() }),
  z.object({ valid: z.literal(false), reason: z.enum(USER_DATA_RELOCATION_VALIDATION_REASONS) })
])

const notesDirectoryStatsSchema = z.object({
  markdownFileCount: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  folderCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative()
})

const notesRelocationInspectionSchema = z.discriminatedUnion('valid', [
  z.object({
    valid: z.literal(true),
    source: notesDirectoryStatsSchema,
    target: notesDirectoryStatsSchema,
    targetHasFiles: z.boolean(),
    sourceRealPath: z.string().min(1)
  }),
  z.object({ valid: z.literal(false), reason: z.enum(NOTES_RELOCATION_VALIDATION_REASONS) })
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

export const appRequestSchemas = {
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
  'app.notes_relocation.inspect': defineRoute({
    input: z.object({
      sourcePath: z.string().min(1),
      targetPath: z.string().min(1)
    }),
    output: notesRelocationInspectionSchema
  }),
  'app.notes_relocation.migrate': defineRoute({
    input: z.object({
      sourcePath: z.string().min(1),
      targetPath: z.string().min(1),
      merge: z.boolean(),
      expectedSourceRealPath: z.string().min(1)
    }),
    output: z.object({
      source: notesDirectoryStatsSchema,
      target: notesDirectoryStatsSchema,
      sessionId: z.string().uuid()
    })
  }),
  'app.notes_relocation.flush_ack': defineRoute({
    input: z.object({
      batchId: z.string().min(1),
      ok: z.boolean()
    }),
    output: z.void()
  }),
  'app.notes_relocation.migration_lock_ack': defineRoute({
    input: z.object({
      batchId: z.string().min(1),
      ok: z.boolean()
    }),
    output: z.void()
  }),
  'app.notes_relocation.commit': defineRoute({
    input: z.object({ sessionId: z.string().uuid() }),
    output: z.void()
  }),
  'app.notes_relocation.sync_state': defineRoute({
    input: z.void(),
    output: z.object({ migrationLocked: z.boolean() })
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
  'app.relaunch': defineRoute({ input: z.void(), output: z.void() }),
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

export type AppEventSchemas = {
  'app.updater.error': Error
  'app.updater.available': UpdateInfo
  'app.edition_changed': AppEdition
  'app.updater.not_available': AppUpdaterNotAvailablePayload
  'app.updater.download_progress': ProgressInfo
  'app.updater.downloaded': UpdateInfo
  'app.notes_relocation.flush_requested': { batchId: string }
  'app.notes_relocation.migration_started': { batchId: string }
  'app.notes_relocation.migration_finished': void
}
