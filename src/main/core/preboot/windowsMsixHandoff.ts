import fs from 'node:fs'
import { posix as posixPath, win32 as path } from 'node:path'

import { app, shell } from 'electron'

import { loggerService } from '@logger'
import { V1_HOME_CONFIG_PATH } from '@main/core/paths/constants'
import { bootConfigService } from '@main/data/bootConfig'
import { inspectLegacyProfile, legacyConfigSchema } from '@main/data/migration/profileClassification'

const logger = loggerService.withContext('WindowsMsixHandoff')

export interface MsixHandoff {
  profile: string
  shortcutPaths: string[]
  legacyExecutable?: string
  family: string
  locationKey: string
}

export class MsixProfileRecoveryRequired extends Error {
  constructor(
    readonly locationKey: string,
    readonly profiles: string[],
    readonly reason: 'unavailable' | 'conflict' = 'unavailable'
  ) {
    super('Cannot resolve an existing Cherry Studio data directory for MSIX')
  }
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

export function compareWindowsPaths(a: string, b: string): boolean {
  return comparable(a) === comparable(b)
}

export function readWindowsShortcut(file: string): Electron.ShortcutDetails | undefined {
  try {
    if (!fs.lstatSync(file).isFile()) return undefined
    return shell.readShortcutLink(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('Could not read shortcut', { file, error })
    return undefined
  }
}

function isWinPath(value: string): boolean {
  return value.includes('\\') || /^[a-z]:/i.test(value)
}

function joinPath(base: string, ...parts: string[]): string {
  return isWinPath(base) ? path.join(base, ...parts) : posixPath.join(base, ...parts)
}

function dirnamePath(value: string): string {
  return isWinPath(value) ? path.dirname(value) : posixPath.dirname(value)
}

function isNsisExecutable(file: string, executableName: string): boolean {
  if (!path.isAbsolute(file) || path.basename(file).toLowerCase() !== executableName.toLowerCase()) return false
  const uninstaller = joinPath(dirnamePath(file), 'Uninstall ' + path.basename(file))
  return (
    fs.statSync(file, { throwIfNoEntry: false })?.isFile() === true &&
    fs.statSync(uninstaller, { throwIfNoEntry: false })?.isFile() === true
  )
}

function isPortableExecutable(file: string): boolean {
  return file.replaceAll('\\', '/').split('/').at(-1)?.toLowerCase() === 'cherry-studio-portable.exe'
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
  if (desktop) paths.push(joinPath(desktop, shortcut))
  if (appData) paths.push(joinPath(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', shortcut))
  return paths
}

export function hasMsixProfileData(profile: string): boolean {
  if (!path.isAbsolute(profile)) return false
  try {
    return inspectLegacyProfile(profile) !== 'fresh'
  } catch {
    return false
  }
}

function getDefaultNsisProfiles(appData: string | undefined): string[] {
  return appData ? [joinPath(appData, 'CherryStudio'), joinPath(appData, 'Cherry Studio')] : [app.getPath('userData')]
}

interface LegacyCustomMappings {
  single?: string
  entries: Array<{ executablePath: string; dataPath: string }>
}

function readLegacyCustomMappings(configFile: string): LegacyCustomMappings {
  try {
    if (!fs.statSync(configFile, { throwIfNoEntry: false })?.isFile()) return { entries: [] }
    const parsed = legacyConfigSchema.safeParse(JSON.parse(fs.readFileSync(configFile, 'utf8')))
    if (!parsed.success || !parsed.data.appDataPath) return { entries: [] }
    const { appDataPath } = parsed.data
    return typeof appDataPath === 'string' ? { single: appDataPath, entries: [] } : { entries: appDataPath }
  } catch (error) {
    logger.warn('Could not read legacy config.json during MSIX discovery', { configFile, error })
    return { entries: [] }
  }
}

interface ProfileCandidate {
  profile: string
  explicit: boolean
}

/** Resolve the profile before Electron opens Chromium state or SQLite. */
export function findMsixHandoff(
  executable: string,
  family: string,
  locationKey: string,
  locations: Record<string, string>,
  legacyConfigPath: string = V1_HOME_CONFIG_PATH
): MsixHandoff | undefined {
  const executableName = path.basename(executable)
  const appData = readShellFolder('appData')
  const shortcutPaths = getDefaultShortcutPaths(executableName, appData)
  const candidates = new Map<string, { executable: string; profiles: ProfileCandidate[] }>()
  for (const [legacyExecutable, profile] of Object.entries(locations)) {
    if (isNsisExecutable(legacyExecutable, executableName)) {
      candidates.set(comparable(legacyExecutable), {
        executable: legacyExecutable,
        profiles: [{ profile, explicit: true }]
      })
    }
  }

  const legacyMappings = readLegacyCustomMappings(legacyConfigPath)
  for (const entry of legacyMappings.entries) {
    const key = comparable(entry.executablePath)
    if (!candidates.has(key) && isNsisExecutable(entry.executablePath, executableName)) {
      candidates.set(key, {
        executable: entry.executablePath,
        profiles: [{ profile: entry.dataPath, explicit: true }]
      })
    }
  }

  for (const shortcut of shortcutPaths) {
    const link = readWindowsShortcut(shortcut)
    if (!link?.target || !isNsisExecutable(link.target, executableName)) continue
    const key = comparable(link.target)
    if (candidates.has(key)) continue

    const profiles: ProfileCandidate[] = getDefaultNsisProfiles(appData).map((profile) => ({
      profile,
      explicit: false
    }))
    if (legacyMappings.single) {
      profiles.push({ profile: legacyMappings.single, explicit: true })
    }
    for (const entry of legacyMappings.entries) {
      if (!isPortableExecutable(entry.executablePath) && !candidates.has(comparable(entry.executablePath))) {
        profiles.push({ profile: entry.dataPath, explicit: true })
      }
    }
    candidates.set(key, { executable: link.target, profiles })
  }

  const configured = locations[locationKey]
  const recorded = [...candidates.values()].flatMap(({ executable, profiles }) =>
    profiles.map(({ profile, explicit }) => ({ executable, profile, explicit }))
  )

  if (configured) {
    const matching = recorded.filter(({ profile }) => comparable(configured) === comparable(profile))
    const matchedExecutables = new Map(matching.map(({ executable }) => [comparable(executable), executable]))
    const legacyExecutable = matchedExecutables.size === 1 ? [...matchedExecutables.values()][0] : undefined
    return { profile: configured, legacyExecutable, shortcutPaths, family, locationKey }
  }

  const populated = recorded.filter(({ profile }) => hasMsixProfileData(profile))
  const populatedProfiles = new Map(populated.map(({ profile }) => [comparable(profile), profile]))
  const activeProfiles = new Map<string, string>()
  for (const { profile, explicit } of recorded) {
    if (explicit) activeProfiles.set(comparable(profile), profile)
  }
  for (const [key, profile] of populatedProfiles) {
    activeProfiles.set(key, profile)
  }

  if (activeProfiles.size > 1) {
    throw new MsixProfileRecoveryRequired(locationKey, [...activeProfiles.values()], 'conflict')
  }
  if (!populatedProfiles.size && recorded.length > 0) {
    const unavailable = activeProfiles.size
      ? [...activeProfiles.values()]
      : [...new Map(recorded.map(({ profile }) => [comparable(profile), profile])).values()]
    throw new MsixProfileRecoveryRequired(locationKey, unavailable, 'unavailable')
  }

  const profile = [...populatedProfiles.values()][0]
  if (!profile) return undefined

  const matchedExecutables = new Map(populated.map(({ executable }) => [comparable(executable), executable]))
  const legacyExecutable = matchedExecutables.size === 1 ? [...matchedExecutables.values()][0] : undefined
  return { profile, legacyExecutable, shortcutPaths, family, locationKey }
}

/** Preboot-only persistence used during MSIX recovery before lifecycle services start. */
export function saveMsixProfile(locationKey: string, profile: string): void {
  if (bootConfigService.hasLoadError()) {
    throw new Error('Cannot save MSIX profile while boot config has an unresolved load error')
  }
  const locations = bootConfigService.get('app.user_data_path') ?? {}
  if (locations[locationKey] === profile) return

  bootConfigService.set('app.user_data_path', { ...locations, [locationKey]: profile })
  try {
    bootConfigService.persist()
  } catch (error) {
    bootConfigService.set('app.user_data_path', locations)
    throw error
  }
}
