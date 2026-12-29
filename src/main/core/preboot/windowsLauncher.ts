import fs from 'node:fs'
import { posix as posixPath, win32 as win32Path } from 'node:path'

import { app } from 'electron'

import { loggerService } from '@logger'
import { isPortable, isWin } from '@main/core/platform'

const logger = loggerService.withContext('WindowsLauncher')

export const ENV_CHERRY_LAUNCHER_EXE = 'CHERRY_LAUNCHER_EXE'
export const ENV_CHERRY_INSTALL_DIR = 'CHERRY_INSTALL_DIR'
export const STATE_FILE_NAME = 'state.json'
export const VERSIONS_DIR_NAME = 'versions'
export const UPDATER_EXE_NAME = 'updater.exe'
const STATE_SCHEMA_VERSION = 1

export interface WindowsLauncherContext {
  launcherExe: string
  installDir: string
  updaterExe: string
  stateFile: string
}

function isWindowsPath(value: string): boolean {
  return value.includes('\\') || /^[a-z]:/i.test(value)
}

function pathApi(value: string) {
  return isWindowsPath(value) ? win32Path : posixPath
}

function samePath(a: string, b: string): boolean {
  return win32Path.normalize(a).toLowerCase() === win32Path.normalize(b).toLowerCase()
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

/**
 * Resolve the stable Rust stub launcher (`<InstallRoot>\Cherry Studio.exe`) and
 * `<InstallRoot>` when running a packaged Windows build from `versions/<ver>/`.
 *
 * Returns `undefined` on non-Windows, portable, unpackaged dev, or flat NSIS installs.
 */
export function resolveWindowsLauncherContext(executablePath?: string): WindowsLauncherContext | undefined {
  if (!isWin || isPortable || !app.isPackaged) return undefined

  const envLauncher = process.env[ENV_CHERRY_LAUNCHER_EXE]?.trim()
  const envInstallDir = process.env[ENV_CHERRY_INSTALL_DIR]?.trim()
  if (envLauncher && envInstallDir) {
    const api = pathApi(envLauncher)
    if (
      api.isAbsolute(envLauncher) &&
      api.isAbsolute(envInstallDir) &&
      samePath(api.dirname(envLauncher), envInstallDir) &&
      isExistingFile(envLauncher)
    ) {
      return {
        launcherExe: api.normalize(envLauncher),
        installDir: api.normalize(envInstallDir),
        updaterExe: api.join(envInstallDir, UPDATER_EXE_NAME),
        stateFile: api.join(envInstallDir, STATE_FILE_NAME)
      }
    }
  }

  const exe = executablePath ?? app.getPath('exe')
  const api = pathApi(exe)
  if (!api.isAbsolute(exe)) return undefined

  // Structural fallback: `<InstallRoot>/versions/<version>/Cherry Studio.exe`.
  const versionDir = api.dirname(exe)
  const versionsParent = api.dirname(versionDir)
  if (api.basename(versionsParent).toLowerCase() !== VERSIONS_DIR_NAME) return undefined

  const installDir = api.dirname(versionsParent)
  const launcherExe = api.join(installDir, api.basename(exe))
  const stateFile = api.join(installDir, STATE_FILE_NAME)
  if (!isExistingFile(launcherExe) || !isExistingFile(stateFile)) return undefined

  return {
    launcherExe: api.normalize(launcherExe),
    installDir: api.normalize(installDir),
    updaterExe: api.join(installDir, UPDATER_EXE_NAME),
    stateFile: api.normalize(stateFile)
  }
}

export function getWindowsLauncherExecutable(executablePath?: string): string | undefined {
  return resolveWindowsLauncherContext(executablePath)?.launcherExe
}

export function getWindowsInstallRoot(executablePath?: string): string | undefined {
  return resolveWindowsLauncherContext(executablePath)?.installDir
}

/**
 * Mark `state.json` `pendingVerification = false` after `application.bootstrap()` reaches
 * ready so `cherry-launcher` settles a freshly activated version and stops early-crash rollback.
 */
export function confirmWindowsLauncherBoot(context = resolveWindowsLauncherContext()): boolean {
  if (!context || !isExistingFile(context.stateFile)) return false

  try {
    const raw = fs.readFileSync(context.stateFile, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false

    const state = parsed as Record<string, unknown>
    if (state.schemaVersion !== STATE_SCHEMA_VERSION) return false
    if (state.pendingVerification !== true && state.bootFailures === 0) return false

    state.pendingVerification = false
    state.bootFailures = 0

    const tmpPath = `${context.stateFile}.tmp.${process.pid}`
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8')
    fs.renameSync(tmpPath, context.stateFile)
    logger.info('Confirmed Windows Rust launcher boot', {
      activeVersion: state.activeVersion,
      installDir: context.installDir
    })
    return true
  } catch (error) {
    logger.warn('Could not confirm Windows Rust launcher boot state', {
      stateFile: context.stateFile,
      error
    })
    return false
  }
}
