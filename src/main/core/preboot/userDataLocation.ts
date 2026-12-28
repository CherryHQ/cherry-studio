import fs from 'node:fs'
import path from 'node:path'

import { app, dialog } from 'electron'

import { loggerService } from '@logger'
import { DEV_PROFILE_ROOT, resolveDevUserDataPath } from '@main/core/paths/constants'
import { isLinux, isPortable, isWin } from '@main/core/platform'
import { bootConfigService } from '@main/data/bootConfig'
import { resolveSystemLanguage, t } from '@main/i18n'

import { resolveBootConfigLoadError } from './bootConfigError'
import type { MsixHandoff } from './windowsMsixHandoff'
import {
  findMsixHandoff,
  getMsixPackageFamily,
  hasMsixProfileData,
  MsixProfileRecoveryRequired,
  saveMsixProfile
} from './windowsMsixHandoff'

const logger = loggerService.withContext('Preboot')

/**
 * "userData" in this module means Electron's complete OS-level userData
 * directory, including user content, Chromium state, and — on Windows and
 * Linux — application logs. macOS normally keeps logs in ~/Library/Logs;
 * dev profile-root mode keeps them under the configured root on every OS.
 */

export function getNormalizedExecutablePath(): string {
  if (isLinux && process.env.APPIMAGE) {
    return path.join(path.dirname(process.env.APPIMAGE), 'cherry-studio.appimage')
  }
  if (isWin && isPortable) {
    return path.join(process.env.PORTABLE_EXECUTABLE_DIR || '', 'cherry-studio-portable.exe')
  }
  return app.getPath('exe')
}

export function getUserDataLocationKey(): string {
  const executable = getNormalizedExecutablePath()
  if (!isWin || !process.windowsStore) return executable

  const family = getMsixPackageFamily(executable)
  return family ? 'msix:' + family.toLowerCase() : executable
}

export function canonicalizeUserDataPath(userDataPath: string): string {
  if (!path.isAbsolute(userDataPath)) {
    throw new Error(`userData path must be absolute: ${userDataPath}`)
  }
  return path.normalize(userDataPath)
}

/**
 * Resolve Electron's userData directory before the path registry is frozen.
 * Pending relocation is deliberately not executed here: after the source path
 * is resolved and its single-instance lock is acquired, the
 * `services/userDataRelocation` domain owns validation, copy/switch, commit,
 * progress UI, and relaunch (`runUserDataRelocation()` called from main.ts).
 * The `app.user_data_path` mapping read below is written by that domain's
 * commit step.
 *
 * Electron derives sessionData lazily from userData when no explicit
 * sessionData path was set. Keeping this setPath call before app.whenReady()
 * therefore carries Cookies, Local Storage, IndexedDB, and other Chromium
 * storage to the selected directory as well.
 */
export function resolveUserDataLocation(): MsixHandoff | undefined {
  if (!app.isPackaged) {
    const devPath = resolveDevUserDataPath()
    if (DEV_PROFILE_ROOT) {
      const tempPath = path.join(DEV_PROFILE_ROOT, 'home', 'temp')
      fs.mkdirSync(devPath, { recursive: true })
      fs.mkdirSync(tempPath, { recursive: true })
      app.setPath('temp', tempPath)
    }
    app.setPath('userData', devPath)
    logger.info(DEV_PROFILE_ROOT ? 'userData set from dev profile root' : 'userData set with dev suffix', { devPath })
    return
  }

  const locationKey = getUserDataLocationKey()
  const locations = bootConfigService.get('app.user_data_path') ?? {}
  if (locationKey.startsWith('msix:')) {
    const executable = getNormalizedExecutablePath()
    const family = getMsixPackageFamily(executable)
    if (family) {
      const handoff = findMsixHandoff(executable, family, locationKey, locations)
      if (handoff) {
        if (!path.isAbsolute(handoff.profile) || !isUsableDataDir(handoff.profile)) {
          throw new MsixProfileRecoveryRequired(locationKey, [handoff.profile])
        }
        app.setPath('userData', handoff.profile)
        return handoff
      }
    }
  }
  const resolved = locations[locationKey]
  if (resolved && isUsableDataDir(resolved)) {
    app.setPath('userData', resolved)
    logger.info('userData set from BootConfig', { locationKey, resolved })
    return
  }

  if (isPortable) {
    const portableDir = process.env.PORTABLE_EXECUTABLE_DIR
    const portablePath = path.join(portableDir || app.getPath('exe'), 'data')
    app.setPath('userData', portablePath)
    logger.info('userData set for portable build', { portablePath })
  }
  return undefined
}

/** Recover in a separate launch so Electron can apply the chosen path before it is ready. */
export async function recoverMsixProfile(issue: MsixProfileRecoveryRequired): Promise<'relaunch' | 'quit'> {
  await app.whenReady()
  if (bootConfigService.hasLoadError()) {
    const outcome = await resolveBootConfigLoadError({ allowContinue: false })
    return outcome === 'relaunch' ? 'relaunch' : 'quit'
  }
  const language = resolveSystemLanguage(app.getLocale())
  const title = t('startup.msix_profile.title', undefined, language)
  const selectFolder = t('dialog.select_folder', undefined, language)
  const quit = t('appMenu.quit', undefined, language)
  let message =
    issue.reason === 'conflict'
      ? t('startup.msix_profile.conflict', undefined, language)
      : t('startup.msix_profile.unavailable', undefined, language)
  let detail = issue.profiles.join('\n')
  while (true) {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      title,
      message,
      detail,
      buttons: [selectFolder, quit],
      cancelId: 1
    })
    if (response !== 0) return 'quit'

    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: selectFolder,
      defaultPath: issue.profiles.find((profile) => path.isAbsolute(profile) && isUsableDataDir(profile)),
      properties: ['openDirectory']
    })
    const profile = filePaths[0]
    if (canceled || !profile) return 'quit'

    if (path.isAbsolute(profile) && isUsableDataDir(profile) && hasMsixProfileData(profile)) {
      saveMsixProfile(issue.locationKey, profile)
      return 'relaunch'
    }
    message = t('startup.msix_profile.invalid', undefined, language)
    detail = profile
  }
}

/**
 * A usable data directory must be readable, writable, and searchable. This is
 * shared with v1-to-v2 migration path selection so both startup paths enforce
 * the same filesystem bar.
 */
export function isUsableDataDir(value: string): boolean {
  try {
    if (!fs.statSync(value).isDirectory()) return false
    fs.accessSync(value, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}
