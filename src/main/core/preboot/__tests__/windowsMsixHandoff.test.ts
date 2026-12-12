import { join, win32 as path } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  files: new Set<string>(),
  links: new Map<string, { target: string; args?: string }>(),
  set: vi.fn(),
  persist: vi.fn(),
  updateShortcut: vi.fn(async () => {})
}))

vi.mock('node:fs', () => ({
  default: {
    existsSync: (file: string) => state.files.has(file),
    statSync: (file: string) => (state.files.has(file) ? { isFile: () => true, size: 128 } : undefined),
    lstatSync: (file: string) => ({ isFile: () => state.links.has(file) })
  }
}))

const desktop = 'C:\\Users\\Alice\\Desktop'
const appData = 'C:\\Users\\Alice\\AppData\\Roaming'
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
  app: { getPath: (name: string) => (name === 'desktop' ? desktop : appData) },
  shell: { readShortcutLink: (file: string) => state.links.get(file) }
}))

vi.mock('@main/data/bootConfig', () => ({
  bootConfigService: { get: () => locations, set: state.set, persist: state.persist }
}))

vi.mock('@main/services/externalApp', () => ({ updatePackageShortcut: state.updateShortcut }))

import {
  completeMsixHandoff,
  findMsixHandoff,
  getMsixPackageFamily,
  MsixProfileRecoveryRequired
} from '../windowsMsixHandoff'

beforeEach(() => {
  vi.clearAllMocks()
  state.files.clear()
  state.links.clear()
  state.files.add(legacy)
  state.files.add(path.join(path.dirname(legacy), 'Uninstall Cherry Studio.exe'))
  state.files.add(join(custom, 'Data', 'cherrystudio.sqlite'))
  state.links.set(desktopShortcut, { target: legacy })
  state.links.set(startShortcut, { target: legacy })
})
afterEach(() => vi.unstubAllEnvs())

describe('Windows MSIX profile handoff', () => {
  it.each(['CherryStudio', 'Cherry Studio'])('finds an existing %s default NSIS data directory', (name) => {
    const profile = path.join(appData, name)
    state.files.add(join(path.join(appData, 'CherryStudio'), 'logs', 'main.log'))
    state.files.add(join(profile, 'Data', 'cherrystudio.sqlite'))
    expect(findMsixHandoff(packageExe, family, locationKey, {})).toMatchObject({
      profile,
      legacyExecutable: legacy
    })
  })

  it('requires recovery when an old NSIS shortcut points to an installation with no profile data', () => {
    state.files.add(join(path.join(appData, 'CherryStudio'), 'logs', 'main.log'))
    expect(() => findMsixHandoff(packageExe, family, locationKey, {})).toThrow(
      expect.objectContaining({
        reason: 'unavailable',
        profiles: [path.join(appData, 'CherryStudio'), path.join(appData, 'Cherry Studio')]
      })
    )
    expect(state.persist).not.toHaveBeenCalled()
    expect(state.updateShortcut).not.toHaveBeenCalled()
  })

  it('leaves a clean MSIX install without an old NSIS shortcut on the fresh startup path', () => {
    state.links.clear()
    expect(findMsixHandoff(packageExe, family, locationKey, {})).toBeUndefined()
  })

  it('requires profile selection when both default directory names contain data', () => {
    for (const name of ['CherryStudio', 'Cherry Studio']) {
      state.files.add(join(path.join(appData, name), 'Data', 'cherrystudio.sqlite'))
    }
    expect(() => findMsixHandoff(packageExe, family, locationKey, {})).toThrow(MsixProfileRecoveryRequired)
  })

  it('reuses the old NSIS profile and binds both verified shortcuts to the packaged application', async () => {
    expect(getMsixPackageFamily(packageExe)).toBe(family)
    const handoff = findMsixHandoff(packageExe, family, locationKey, locations)
    expect(handoff?.profile).toBe(custom)
    await completeMsixHandoff(handoff!)
    expect(state.set).toHaveBeenCalledWith('app.user_data_path', { ...locations, [locationKey]: custom })
    expect(state.persist).toHaveBeenCalledOnce()
    for (const shortcut of [desktopShortcut, startShortcut]) {
      expect(state.updateShortcut).toHaveBeenCalledWith(shortcut, legacy.toLowerCase(), '', family + '!CherryStudio')
    }
  })

  it('repairs a shortcut from the Explorer-based pilot and preserves another application shortcut', async () => {
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    const explorer = 'C:\\Windows\\explorer.exe'
    const args = 'shell:AppsFolder\\' + family + '!CherryStudio'
    state.links.set(desktopShortcut, { target: explorer, args })
    state.links.set(startShortcut, { target: 'C:\\Another App\\app.exe' })
    const handoff = findMsixHandoff(packageExe, family, locationKey, locations)
    await completeMsixHandoff(handoff!)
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
    state.files.add(other)
    state.files.add(path.join(path.dirname(other), 'Uninstall Cherry Studio.exe'))
    state.files.add(join(otherProfile, 'Data', 'cherrystudio.sqlite'))
    expect(() => findMsixHandoff(packageExe, family, locationKey, { ...locations, [other]: otherProfile })).toThrow(
      MsixProfileRecoveryRequired
    )
    expect(state.set).not.toHaveBeenCalled()
    expect(state.updateShortcut).not.toHaveBeenCalled()
  })
})
