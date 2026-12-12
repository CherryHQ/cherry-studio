import fs from 'node:fs'
import { win32 as path } from 'node:path'

import { app, shell } from 'electron'

import { loggerService } from '@logger'
import { bootConfigService } from '@main/data/bootConfig'
import { updatePackageShortcut } from '@main/services/externalApp'

const logger = loggerService.withContext('WindowsMsixHandoff')

export interface MsixHandoff {
  profile: string
  shortcutPaths: string[]
  legacyExecutable?: string
  family: string
  locationKey: string
}

export function getMsixPackageFamily(executable: string): string | undefined {
  let directory = path.dirname(executable)
  if (path.basename(directory).toLowerCase() === 'app') directory = path.dirname(directory)
  const fullName = /^([a-z\d.-]+)_\d+\.\d+\.\d+\.\d+_(?:arm64|x64)_[a-z\d.-]*_([a-z\d]{13})$/i.exec(
    path.basename(directory)
  )
  if (!fullName) return undefined
  return fullName[1] + '_' + fullName[2]
}

function comparable(value: string): string {
  return path.normalize(value).toLowerCase()
}

function readShortcut(file: string): Electron.ShortcutDetails | undefined {
  try {
    if (!fs.lstatSync(file).isFile()) return undefined
    return shell.readShortcutLink(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('Could not read shortcut', { file, error })
    return undefined
  }
}

function isNsisExecutable(file: string, executableName: string): boolean {
  if (!path.isAbsolute(file) || path.basename(file).toLowerCase() !== executableName.toLowerCase()) return false
  const uninstaller = path.join(path.dirname(file), 'Uninstall ' + path.basename(file))
  return (
    fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true &&
    fs.statSync(uninstaller, { throwIfNoEntry: false })?.isFile() === true
  )
}

function readShellFolder(name: 'desktop' | 'appData'): string | undefined {
  try {
    return app.getPath(name)
  } catch (error) {
    logger.warn('Could not resolve a Windows shortcut directory', { name, error })
    return undefined
  }
}

function getDefaultShortcutPaths(executableName: string, appData: string | undefined): string[] {
  const shortcut = path.basename(executableName, '.exe') + '.lnk'
  const paths: string[] = []
  const desktop = readShellFolder('desktop')
  if (desktop) paths.push(path.join(desktop, shortcut))
  if (appData) paths.push(path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', shortcut))
  return paths
}

/** Resolve the profile before Electron opens Chromium state or SQLite. */
export function findMsixHandoff(
  executable: string,
  family: string,
  locationKey: string,
  locations: Record<string, string>
): MsixHandoff | undefined {
  const executableName = path.basename(executable)
  const appData = readShellFolder('appData')
  const shortcutPaths = getDefaultShortcutPaths(executableName, appData)
  const candidates = new Map<string, { executable: string; profile: string }>()
  for (const [legacyExecutable, profile] of Object.entries(locations)) {
    if (isNsisExecutable(legacyExecutable, executableName)) {
      candidates.set(comparable(legacyExecutable), { executable: legacyExecutable, profile })
    }
  }

  const defaultProfile = appData ? path.join(appData, path.basename(executableName, '.exe')) : app.getPath('userData')
  for (const shortcut of shortcutPaths) {
    const link = readShortcut(shortcut)
    if (!link?.target || !isNsisExecutable(link.target, executableName)) continue
    const key = comparable(link.target)
    if (!candidates.has(key)) candidates.set(key, { executable: link.target, profile: defaultProfile })
  }

  const configured = locations[locationKey]
  const matching = [...candidates.values()].filter(
    ({ profile }) => !configured || comparable(configured) === comparable(profile)
  )
  const profiles = new Set(matching.map(({ profile }) => comparable(profile)))
  if (!configured && profiles.size > 1) throw new Error('More than one Cherry Studio NSIS data directory was found')

  const profile = configured ?? matching[0]?.profile
  if (!profile) return undefined

  const legacyExecutable = matching.length === 1 ? matching[0].executable : undefined
  return { profile, legacyExecutable, shortcutPaths, family, locationKey }
}

/** Persist the confirmed profile, then move matching links to the Windows package app ID. */
export async function completeMsixHandoff(handoff: MsixHandoff): Promise<void> {
  const { profile, legacyExecutable, shortcutPaths, family, locationKey } = handoff
  const locations = bootConfigService.get('app.user_data_path') ?? {}
  if (locations[locationKey] !== profile) {
    bootConfigService.set('app.user_data_path', { ...locations, [locationKey]: profile })
    try {
      bootConfigService.persist()
    } catch (error) {
      bootConfigService.set('app.user_data_path', locations)
      logger.error('Could not save MSIX profile selection', { error })
      return
    }
  }

  if (!legacyExecutable) return

  const systemRoot = process.env.SystemRoot
  const explorer = systemRoot && path.isAbsolute(systemRoot) ? path.join(systemRoot, 'explorer.exe') : undefined
  const appUserModelId = family + '!CherryStudio'
  const pilotArguments = 'shell:AppsFolder\\' + appUserModelId
  for (const shortcut of shortcutPaths) {
    const link = readShortcut(shortcut)
    if (!link?.target) continue
    const args = link.args ?? ''
    const targetsNsis = !args && comparable(link.target) === comparable(legacyExecutable)
    const targetsPilot = explorer && args === pilotArguments && comparable(link.target) === comparable(explorer)
    if (!targetsNsis && !targetsPilot) continue
    try {
      await updatePackageShortcut(shortcut, comparable(link.target), args, appUserModelId)
    } catch (error) {
      logger.warn('Could not update the old shortcut', { shortcut, error })
    }
  }
}
