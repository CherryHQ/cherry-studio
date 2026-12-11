import { win32 as path } from 'node:path'

import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  files: new Set<string>(),
  links: new Map<string, { target: string; args?: string }>(),
  set: vi.fn(),
  persist: vi.fn(),
  write: vi.fn(() => true)
}))

vi.mock('node:fs', () => ({
  default: {
    statSync: (file: string) => (state.files.has(file) ? { isFile: () => true } : undefined),
    lstatSync: (file: string) => (state.links.has(file) ? { isFile: () => true } : { isFile: () => false })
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
  shell: {
    readShortcutLink: (file: string) => state.links.get(file),
    writeShortcutLink: state.write
  }
}))

vi.mock('@main/data/bootConfig', () => ({
  bootConfigService: { get: () => locations, set: state.set, persist: state.persist }
}))

import { completeMsixHandoff, findMsixHandoff, getMsixPackageFamily } from '../windowsMsixHandoff'

beforeEach(() => {
  vi.clearAllMocks()
  state.files.clear()
  state.links.clear()
  state.files.add(legacy)
  state.files.add(path.join(path.dirname(legacy), 'Uninstall Cherry Studio.exe'))
  state.links.set(desktopShortcut, { target: legacy })
  state.links.set(startShortcut, { target: legacy })
})

describe('Windows MSIX profile handoff', () => {
  it('reuses the old NSIS profile and redirects both verified links to the version-independent package ID', () => {
    const original = process.env.SystemRoot
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    try {
      expect(getMsixPackageFamily(packageExe)).toBe(family)
      const handoff = findMsixHandoff(packageExe, family, locationKey, locations)
      expect(handoff?.profile).toBe(custom)
      completeMsixHandoff(handoff!)
      expect(state.set).toHaveBeenCalledWith('app.user_data_path', { ...locations, [locationKey]: custom })
      expect(state.persist).toHaveBeenCalledOnce()
      for (const shortcut of [desktopShortcut, startShortcut]) {
        expect(state.write).toHaveBeenCalledWith(shortcut, 'update', {
          target: 'C:\\Windows\\explorer.exe',
          cwd: 'C:\\Windows',
          args: 'shell:AppsFolder\\' + family + '!CherryStudio',
          appUserModelId: family + '!CherryStudio'
        })
      }
    } finally {
      vi.stubEnv('SystemRoot', original)
    }
  })

  it('declines conflicting old profiles before returning a data directory', () => {
    const other = 'D:\\Other\\Cherry Studio.exe'
    state.files.add(other)
    state.files.add(path.join(path.dirname(other), 'Uninstall Cherry Studio.exe'))
    expect(() =>
      findMsixHandoff(packageExe, family, locationKey, { ...locations, [other]: 'D:\\Other\\Data' })
    ).toThrow('More than one Cherry Studio NSIS data directory')
    expect(state.set).not.toHaveBeenCalled()
    expect(state.write).not.toHaveBeenCalled()
  })
})
