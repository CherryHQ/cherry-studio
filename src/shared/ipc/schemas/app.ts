import type { ProgressInfo, UpdateInfo } from 'builder-util-runtime'
import * as z from 'zod'

import type { AppErrorContext } from '@shared/types/appError'
import { appErrorContextSchema } from '@shared/utils/appError'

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
  'app.updater.present_check': defineRoute({ input: z.void(), output: z.void() }),
  /** Check-only feed query; never starts a download. */
  'app.updater.query_availability': defineRoute({
    input: z.void(),
    output: z.discriminatedUnion('status', [
      z.object({ status: z.literal('unsupported') }),
      z.object({ status: z.literal('busy') }),
      z.object({ status: z.literal('current'), currentVersion: z.string() }),
      z.object({ status: z.literal('available'), currentVersion: z.string(), version: z.string() }),
      // The feed names another version that the updater does not offer this installation, e.g. a staged rollout.
      z.object({ status: z.literal('withheld'), currentVersion: z.string(), version: z.string() })
    ])
  }),
  'app.surface.receiver': defineRoute({
    input: z.object({ kind: z.enum(['error', 'update']), ready: z.boolean() }),
    output: z.void()
  }),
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
  /** Installs only when `version` is still the downloaded artifact; a retired or replaced one is rejected. */
  'app.updater.quit_and_install': defineRoute({ input: z.object({ version: z.string() }), output: z.void() }),
  'app.error.handoff': defineRoute({ input: appErrorContextSchema, output: z.void() }),
  'app.error.degraded': defineRoute({ input: appErrorContextSchema, output: z.void() })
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
  /** Precedes the events of each configured check; `manual` marks the check a click requested. */
  'app.updater.check_started': { manual: boolean }
  'app.quit_confirmation.requested': AppQuitConfirmationRequestPayload
  'app.quit_confirmation.ended': AppQuitConfirmationEndedPayload
  'app.updater.error': Error
  'app.updater.available': UpdateInfo
  'app.edition_changed': AppEdition
  'app.updater.not_available': AppUpdaterNotAvailablePayload
  'app.updater.download_progress': ProgressInfo
  'app.updater.downloaded': UpdateInfo
  /** Main no longer installs the release it last downloaded; renderers drop its readiness. */
  'app.updater.download_revoked': void
  'app.updater.run_check': void
  /** Main dropped the previous channel's check and download; renderers forget their snapshot. */
  'app.updater.channel_retired': void
  'app.error.open': AppErrorContext
}
