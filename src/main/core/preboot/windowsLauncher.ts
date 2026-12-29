import fs from 'node:fs'
import { posix as posixPath, win32 as win32Path } from 'node:path'

import { app } from 'electron'

import { isPortable, isWin } from '@main/core/platform'

export const ENV_CHERRY_LAUNCHER_EXE = 'CHERRY_LAUNCHER_EXE'
export const ENV_CHERRY_INSTALL_DIR = 'CHERRY_INSTALL_DIR'
export const STATE_FILE_NAME = 'state.json'
export const VERSIONS_DIR_NAME = 'versions'
export const UPDATER_EXE_NAME = 'updater.exe'

export interface WindowsLauncherContext {
  launcherExe: string
  installDir: string
  updaterExe: string
  stateFile: string
  runningVersion: string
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
 * Resolve the stable Rust stub launcher (`<InstallRoot>\Cherry Studio.exe`), `<InstallRoot>`,
 * and `<runningVersion>` when running a packaged Windows build from `versions/<ver>/`.
 *
 * Always derives expected ownership from the running executable first so inherited env vars
 * from another or flat installation cannot hijack launcher identity. Returns `undefined` on
 * non-Windows, portable, unpackaged dev, or flat NSIS installs.
 */
export function resolveWindowsLauncherContext(executablePath?: string): WindowsLauncherContext | undefined {
  if (!isWin || isPortable || !app.isPackaged) return undefined

  const exe = executablePath ?? app.getPath('exe')
  const api = pathApi(exe)
  if (!api.isAbsolute(exe)) return undefined

  // Structural ownership check: executable MUST reside at `<InstallRoot>/versions/<version>/<exe>`.
  const versionDir = api.dirname(exe)
  const runningVersion = api.basename(versionDir)
  const versionsParent = api.dirname(versionDir)
  if (!runningVersion || api.basename(versionsParent).toLowerCase() !== VERSIONS_DIR_NAME) {
    return undefined
  }

  const derivedInstallDir = api.normalize(api.dirname(versionsParent))
  const derivedLauncherExe = api.normalize(api.join(derivedInstallDir, api.basename(exe)))
  const stateFile = api.normalize(api.join(derivedInstallDir, STATE_FILE_NAME))
  const updaterExe = api.normalize(api.join(derivedInstallDir, UPDATER_EXE_NAME))

  const envLauncher = process.env[ENV_CHERRY_LAUNCHER_EXE]?.trim()
  const envInstallDir = process.env[ENV_CHERRY_INSTALL_DIR]?.trim()
  if (envLauncher && envInstallDir) {
    if (
      samePath(envInstallDir, derivedInstallDir) &&
      samePath(envLauncher, derivedLauncherExe) &&
      isExistingFile(derivedLauncherExe)
    ) {
      return {
        launcherExe: derivedLauncherExe,
        installDir: derivedInstallDir,
        updaterExe,
        stateFile,
        runningVersion
      }
    }
  }

  if (!isExistingFile(derivedLauncherExe) || !isExistingFile(stateFile)) return undefined

  return {
    launcherExe: derivedLauncherExe,
    installDir: derivedInstallDir,
    updaterExe,
    stateFile,
    runningVersion
  }
}

export function getWindowsLauncherExecutable(executablePath?: string): string | undefined {
  return resolveWindowsLauncherContext(executablePath)?.launcherExe
}

export function getWindowsInstallRoot(executablePath?: string): string | undefined {
  return resolveWindowsLauncherContext(executablePath)?.installDir
}
