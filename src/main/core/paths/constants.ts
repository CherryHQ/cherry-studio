// EARLIEST path constants for the Electron main process.
//
// CONSTRAINTS:
//   - No business-module dependencies (no @shared / @main / business code).
//   - Only node built-ins and `electron` are allowed.
//   - Electron's `app.getPath()` is safe at this layer: it works at module
//     import time, before `app.whenReady()`. Verified by LoggerService which
//     constructs at module load and consumes LOGS_DIR through this file.
//
// CONSUMERS (all main-process bootstrap services):
//   - src/main/core/logger/LoggerService.ts          → uses LOGS_DIR
//   - src/main/data/bootConfig/BootConfigService.ts  → uses BOOT_CONFIG_PATH
//   - src/main/core/paths/pathRegistry.ts            → re-exposes LOGS_DIR as 'app.logs'
//   - src/main/core/preboot/userDataLocation.ts      → uses resolveDevUserDataPath

import os from 'node:os'
import path from 'node:path'

import { app } from 'electron'

export const CHERRY_HOME_DIRNAME = '.cherrystudio'

function resolveDevProfileRoot(): string | undefined {
  if (app.isPackaged) return undefined

  const configured = process.env.CS_DEV_PROFILE_ROOT?.trim()
  if (!configured) return undefined

  const normalized = path.normalize(configured)
  if (!path.isAbsolute(normalized) || normalized === path.parse(normalized).root) {
    throw new Error('CS_DEV_PROFILE_ROOT must be an absolute directory other than the filesystem root.')
  }
  return normalized
}

export const DEV_PROFILE_ROOT = resolveDevProfileRoot()
export const CHERRY_HOME = DEV_PROFILE_ROOT
  ? path.join(DEV_PROFILE_ROOT, CHERRY_HOME_DIRNAME)
  : path.join(os.homedir(), CHERRY_HOME_DIRNAME)
export const BOOT_CONFIG_PATH = path.join(CHERRY_HOME, 'boot-config.json')

const DEV_USER_DATA_SUFFIX = 'Dev'

/**
 * Dev-instance userData directory (`…/CherryStudio` → `…/CherryStudioDev`).
 * Applied by `core/preboot/userDataLocation.ts` and — on Windows and Linux,
 * where logs live inside userData — by the logs diversion below, so both
 * derive from one definition.
 */
export function resolveDevUserDataPath(): string {
  if (DEV_PROFILE_ROOT) return path.join(DEV_PROFILE_ROOT, 'userData')
  return app.getPath('userData') + DEV_USER_DATA_SUFFIX
}

// Divert dev logs BEFORE the app.getPath('logs') call below caches Electron's
// default. That default never sees the dev userData suffix — on macOS it
// derives from the app *name* (~/Library/Logs/CherryStudio), elsewhere from
// the not-yet-suffixed userData — so without this a dev run would interleave
// its logs with a packaged install's.
if (!app.isPackaged) {
  app.setAppLogsPath(
    DEV_PROFILE_ROOT
      ? path.join(DEV_PROFILE_ROOT, 'logs')
      : process.platform === 'darwin'
        ? app.getPath('logs') + DEV_USER_DATA_SUFFIX
        : path.join(resolveDevUserDataPath(), 'logs')
  )
}

/**
 * Logs directory. Resolves to Electron's platform-standard location:
 *   - macOS:   ~/Library/Logs/<App>/
 *   - Windows: %APPDATA%/<App>/logs
 *   - Linux:   ~/.config/<App>/logs
 * where `<App>` carries the dev suffix in unpackaged runs (see above).
 *
 * Single source of truth — referenced by LoggerService directly and exposed
 * via pathRegistry as the `app.logs` key for `application.getPath()` consumers.
 */
export const LOGS_DIR = app.getPath('logs')
