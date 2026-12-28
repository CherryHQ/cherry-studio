import { join, win32 as path } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  desktop: 'C:\\Users\\Alice\\Desktop',
  appData: 'C:\\Users\\Alice\\AppData\\Roaming',
  files: new Map<string, string>(),
  links: new Map<string, { target: string; args?: string }>(),
  bootConfigLocations: {} as Record<string, string>,
  prefGet: vi.fn(),
  prefSet: vi.fn(async () => {}),
  updateShortcut: vi.fn(async () => {})
}))

vi.mock('node:fs', () => ({
  default: {
    existsSync: (file: string) => state.files.has(file),
    statSync: (file: string) => {
      if (!state.files.has(file)) return undefined
      return { isFile: () => true, size: state.files.get(file)!.length }
    },
    lstatSync: (file: string) => ({ isFile: () => state.links.has(file) }),
    readFileSync: (file: string) => {
      const content = state.files.get(file)
      if (content === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
      return content
    }
  }
}))

const desktop = state.desktop
const appData = state.appData
const legacyConfigFile = 'C:\\Users\\Alice\\.cherrystudio\\config\\config.json'
const exe = 'Cherry Studio.exe'
const family = 'com.kangfenmao.CherryStudio_3r717x6e8sahj'
const locationKey = 'msix:' + family.toLowerCase()
const packageExe = path.join(
  'C:\\Program Files\\WindowsApps',
  'com.kangfenmao.CherryStudio_2.2.7.0_x64__3r717x6e8sahj',
  'app',
  exe
)
const legacy = 'D:\\Cherry Studio\\Cherry Studio.exe'
const desktopShortcut = path.join(desktop, 'Cherry Studio.lnk')
const startShortcut = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Cherry Studio.lnk')
const custom = 'D:\\Personal\\CherryData'
const locations = { [legacy]: custom }

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: (name: string) => (name === 'desktop' ? state.desktop : state.appData),
    setAppLogsPath: vi.fn()
  },
  shell: { readShortcutLink: (file: string) => state.links.get(file) }
}))

vi.mock('@application', () => ({
  application: {
    get: (name: string) => {
      if (name === 'PreferenceService') return { get: state.prefGet, set: state.prefSet }
      throw new Error(`Unexpected service: ${name}`)
    }
  }
}))

vi.mock('@main/data/bootConfig', () => ({
  bootConfigService: {
    get: () => state.bootConfigLocations,
    set: vi.fn(),
    persist: vi.fn(),
    hasLoadError: () => false
  }
}))

vi.mock('@main/services/externalApp', () => ({ updatePackageShortcut: state.updateShortcut }))

import { completeMsixHandoff } from '@main/services/windowsMsixHandoff'

import { findMsixHandoff, getMsixPackageFamily, MsixProfileRecoveryRequired } from '../windowsMsixHandoff'

function markProfilePopulated(profile: string) {
  state.files.set(join(profile, 'config.json'), '{"language":"en-US"}')
}

beforeEach(() => {
  vi.clearAllMocks()
  state.files.clear()
  state.links.clear()
  state.bootConfigLocations = { ...locations }
  state.prefGet.mockImplementation(() => state.bootConfigLocations)
  state.prefSet.mockResolvedValue(undefined)
  state.files.set(legacy, 'exe')
  state.files.set(path.join(path.dirname(legacy), 'Uninstall Cherry Studio.exe'), 'uninstaller')
  markProfilePopulated(custom)
  state.links.set(desktopShortcut, { target: legacy })
  state.links.set(startShortcut, { target: legacy })
})
afterEach(() => vi.unstubAllEnvs())

describe('Windows MSIX profile handoff', () => {
  it.each(['CherryStudio', 'Cherry Studio'])('finds an existing %s default NSIS data directory', (name) => {
    const profile = path.join(appData, name)
    state.files.set(join(path.join(appData, 'CherryStudio'), 'logs', 'main.log'), 'log')
    markProfilePopulated(profile)
    expect(findMsixHandoff(packageExe, family, locationKey, {}, legacyConfigFile)).toMatchObject({
      profile,
      legacyExecutable: legacy
    })
  })

  it.each(['string', 'exact-array', 'moved-exe-array'] as const)(
    'discovers a custom NSIS profile recorded only in legacy config.json (%s) when defaults are logs-only',
    (shape) => {
      const legacyCustom = 'E:\\Legacy\\CherryData'
      state.files.set(join(path.join(appData, 'CherryStudio'), 'logs', 'main.log'), 'log')
      markProfilePopulated(legacyCustom)
      const appDataPath =
        shape === 'string'
          ? legacyCustom
          : shape === 'exact-array'
            ? [{ executablePath: legacy, dataPath: legacyCustom }]
            : [{ executablePath: 'C:\\OldInstall\\Cherry Studio.exe', dataPath: legacyCustom }]
      state.files.set(legacyConfigFile, JSON.stringify({ appDataPath }))

      expect(findMsixHandoff(packageExe, family, locationKey, {}, legacyConfigFile)).toMatchObject({
        profile: legacyCustom,
        legacyExecutable: legacy
      })
    }
  )

  it('requires recovery when an old NSIS shortcut points to an installation with no profile data', () => {
    state.files.set(join(path.join(appData, 'CherryStudio'), 'logs', 'main.log'), 'log')
    expect(() => findMsixHandoff(packageExe, family, locationKey, {}, legacyConfigFile)).toThrow(
      expect.objectContaining({
        reason: 'unavailable',
        profiles: [path.join(appData, 'CherryStudio'), path.join(appData, 'Cherry Studio')]
      })
    )
    expect(state.prefSet).not.toHaveBeenCalled()
    expect(state.updateShortcut).not.toHaveBeenCalled()
  })

  it('leaves a clean MSIX install without an old NSIS shortcut on the fresh startup path', () => {
    state.links.clear()
    expect(findMsixHandoff(packageExe, family, locationKey, {}, legacyConfigFile)).toBeUndefined()
  })

  it('requires profile selection when both default directory names contain data', () => {
    for (const name of ['CherryStudio', 'Cherry Studio']) {
      markProfilePopulated(path.join(appData, name))
    }
    expect(() => findMsixHandoff(packageExe, family, locationKey, {}, legacyConfigFile)).toThrow(
      MsixProfileRecoveryRequired
    )
  })

  it('reuses the old NSIS profile, persists via PreferenceService, and binds both verified shortcuts', async () => {
    expect(getMsixPackageFamily(packageExe)).toBe(family)
    const handoff = findMsixHandoff(packageExe, family, locationKey, locations, legacyConfigFile)
    expect(handoff?.profile).toBe(custom)
    await completeMsixHandoff(handoff!)
    expect(state.prefSet).toHaveBeenCalledExactlyOnceWith('BootConfig.app.user_data_path', {
      ...locations,
      [locationKey]: custom
    })
    for (const shortcut of [desktopShortcut, startShortcut]) {
      expect(state.updateShortcut).toHaveBeenCalledWith(shortcut, legacy.toLowerCase(), '', family + '!CherryStudio')
    }
  })

  it('skips shortcut migration when PreferenceService persistence fails', async () => {
    state.prefSet.mockRejectedValueOnce(new Error('EACCES'))
    const handoff = findMsixHandoff(packageExe, family, locationKey, locations, legacyConfigFile)
    await completeMsixHandoff(handoff!)
    expect(state.updateShortcut).not.toHaveBeenCalled()
  })

  it('repairs a shortcut from the Explorer-based pilot and preserves another application shortcut', async () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    const explorer = 'C:\\Windows\\explorer.exe'
    const args = 'shell:AppsFolder\\' + family + '!CherryStudio'
    state.links.set(desktopShortcut, { target: explorer, args })
    state.links.set(startShortcut, { target: 'C:\\Another App\\app.exe' })
    const handoff = findMsixHandoff(packageExe, family, locationKey, locations, legacyConfigFile)
    await completeMsixHandoff(handoff!)
    expect(state.updateShortcut).toHaveBeenCalledExactlyOnceWith(
      desktopShortcut,
      explorer.toLowerCase(),
      args,
      family + '!CherryStudio'
    )
  })

  it('repairs the exact Explorer-pilot shortcut even after MSIX relocated to a distinct profile from NSIS', async () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    const relocated = 'E:\\Relocated\\CherryData'
    markProfilePopulated(relocated)
    const distinctLocations = { [legacy]: custom, [locationKey]: relocated }
    state.bootConfigLocations = distinctLocations

    const explorer = 'C:\\Windows\\explorer.exe'
    const args = 'shell:AppsFolder\\' + family + '!CherryStudio'
    state.links.set(desktopShortcut, { target: explorer, args })
    state.links.set(startShortcut, { target: legacy })

    const handoff = findMsixHandoff(packageExe, family, locationKey, distinctLocations, legacyConfigFile)
    expect(handoff).toMatchObject({ profile: relocated, legacyExecutable: undefined })

    await completeMsixHandoff(handoff!)
    expect(state.prefSet).not.toHaveBeenCalled()
    expect(state.updateShortcut).toHaveBeenCalledExactlyOnceWith(
      desktopShortcut,
      explorer.toLowerCase(),
      args,
      family + '!CherryStudio'
    )
  })

  it('declines conflicting old profiles before returning a data directory', () => {
    const other = 'D:\\Other\\Cherry Studio.exe'
    const otherProfile = 'D:\\Other\\Data'
    state.files.set(other, 'exe')
    state.files.set(path.join(path.dirname(other), 'Uninstall Cherry Studio.exe'), 'uninstaller')
    markProfilePopulated(otherProfile)
    expect(() =>
      findMsixHandoff(packageExe, family, locationKey, { ...locations, [other]: otherProfile }, legacyConfigFile)
    ).toThrow(MsixProfileRecoveryRequired)
    expect(state.prefSet).not.toHaveBeenCalled()
    expect(state.updateShortcut).not.toHaveBeenCalled()
  })

  it('requires recovery instead of silently pinning one profile when a second mapped NSIS drive is offline', () => {
    const offlineExe = 'D:\\Other\\Cherry Studio.exe'
    const offlineProfile = 'F:\\Disconnected\\Data'
    state.files.set(offlineExe, 'exe')
    state.files.set(path.join(path.dirname(offlineExe), 'Uninstall Cherry Studio.exe'), 'uninstaller')
    expect(() =>
      findMsixHandoff(packageExe, family, locationKey, { ...locations, [offlineExe]: offlineProfile }, legacyConfigFile)
    ).toThrow(
      expect.objectContaining({
        reason: 'conflict',
        profiles: [custom, offlineProfile]
      })
    )
    expect(state.prefSet).not.toHaveBeenCalled()
    expect(state.updateShortcut).not.toHaveBeenCalled()
  })
})
