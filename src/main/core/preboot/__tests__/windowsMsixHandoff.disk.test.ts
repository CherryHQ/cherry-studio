import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LegacyFileCleanupPolicySeeder } from '@data/db/seeding/seeders/legacyFileCleanupPolicySeeder'
import { SeedRunner } from '@data/db/seeding/SeedRunner'

const FAMILY = 'com.kangfenmao.CherryStudio_3r717x6e8sahj'
const LOCATION_KEY = 'msix:' + FAMILY.toLowerCase()
const PACKAGE_EXE =
  'C:\\Program Files\\WindowsApps\\com.kangfenmao.CherryStudio_2.2.8.0_x64__3r717x6e8sahj\\app\\Cherry Studio.exe'

const dialogMock = {
  showMessageBox: vi.fn(),
  showOpenDialog: vi.fn()
}
const setPathMock = vi.fn()

describe('Windows MSIX handoff and recovery (disk-backed)', () => {
  const dbh = setupTestDatabase()
  let root: string

  beforeEach(() => {
    vi.resetModules()
    dialogMock.showMessageBox.mockReset()
    dialogMock.showOpenDialog.mockReset()
    setPathMock.mockReset()
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'msix-disk-'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(root, { recursive: true, force: true })
  })

  async function writeDatabase(profileDir: string, seeded: boolean) {
    fs.mkdirSync(path.join(profileDir, 'Data'), { recursive: true })
    if (seeded) {
      new SeedRunner(dbh.db).runAll([new LegacyFileCleanupPolicySeeder()])
    }
    await dbh.sqlite.backup(path.join(profileDir, 'Data', 'cherrystudio.sqlite'))
  }

  function createVerifiedNsisInstall(dir: string) {
    fs.mkdirSync(dir, { recursive: true })
    const exe = path.join(dir, 'Cherry Studio.exe')
    fs.writeFileSync(exe, 'nsis-exe')
    fs.writeFileSync(path.join(dir, 'Uninstall Cherry Studio.exe'), 'nsis-uninstaller')
    return exe
  }

  function mockPlatformAndElectron({
    appData,
    desktop,
    shortcuts
  }: {
    appData: string
    desktop: string
    shortcuts: Map<string, { target: string; args?: string }>
  }) {
    vi.doMock('@main/core/platform', () => ({
      isLinux: false,
      isWin: true,
      isPortable: false,
      isMac: false,
      isDev: false
    }))
    vi.doMock('electron', () => ({
      __esModule: true,
      app: {
        isPackaged: true,
        getPath: (name: string) => {
          if (name === 'exe') return PACKAGE_EXE
          if (name === 'appData') return appData
          if (name === 'desktop') return desktop
          return path.join(root, 'userData')
        },
        getName: () => 'CherryStudio',
        getLocale: () => 'en-US',
        whenReady: async () => {},
        setPath: setPathMock,
        setAppLogsPath: vi.fn()
      },
      dialog: dialogMock,
      shell: {
        readShortcutLink: (file: string) => {
          const entry = shortcuts.get(path.win32.normalize(file).toLowerCase())
          if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
          return entry
        }
      }
    }))
  }

  function withWindowsStore<T>(fn: () => Promise<T>): Promise<T> {
    const previous = Object.getOwnPropertyDescriptor(process, 'windowsStore')
    Object.defineProperty(process, 'windowsStore', { value: true, configurable: true })
    return fn().finally(() => {
      if (previous) Object.defineProperty(process, 'windowsStore', previous)
      else Reflect.deleteProperty(process, 'windowsStore')
    })
  }

  it('selects a seeded default profile over a schema-only SQLite alternate and rejects the schema-only folder in recovery', async () => {
    const appData = path.join(root, 'AppData', 'Roaming')
    const desktop = path.join(root, 'Desktop')
    const seededDir = path.join(appData, 'CherryStudio')
    const schemaOnlyDir = path.join(appData, 'Cherry Studio')
    const nsisExe = createVerifiedNsisInstall(path.join(root, 'NSIS'))
    const desktopShortcut = path.join(desktop, 'Cherry Studio.lnk')
    fs.mkdirSync(desktop, { recursive: true })
    fs.writeFileSync(desktopShortcut, 'lnk')

    // Write schema-only DB first (before seeding dbh.db), then seed dbh.db for seededDir.
    await writeDatabase(schemaOnlyDir, false)
    await writeDatabase(seededDir, true)

    const bootConfigPath = path.join(root, 'cherry-home', 'boot-config.json')
    const v1ConfigPath = path.join(root, 'cherry-home', 'config', 'config.json')
    vi.doMock('@main/core/paths/constants', () => ({
      DEV_PROFILE_ROOT: undefined,
      CHERRY_HOME: path.join(root, 'cherry-home'),
      BOOT_CONFIG_PATH: bootConfigPath,
      V1_HOME_CONFIG_PATH: v1ConfigPath,
      resolveDevUserDataPath: () => path.join(root, 'dev')
    }))
    mockPlatformAndElectron({
      appData,
      desktop,
      shortcuts: new Map([[path.win32.normalize(desktopShortcut).toLowerCase(), { target: nsisExe }]])
    })

    const { findMsixHandoff, hasMsixProfileData, MsixProfileRecoveryRequired } = await import('../windowsMsixHandoff')
    const { recoverMsixProfile } = await import('../userDataLocation')

    expect(hasMsixProfileData(seededDir)).toBe(true)
    expect(hasMsixProfileData(schemaOnlyDir)).toBe(false)

    // Discovery selects only the seeded profile and does not report a false conflict with schemaOnlyDir.
    expect(findMsixHandoff(PACKAGE_EXE, FAMILY, LOCATION_KEY, {}, v1ConfigPath)).toMatchObject({
      profile: seededDir,
      legacyExecutable: nsisExe
    })

    // Recovery chooser rejects the schema-only folder and accepts the seeded profile.
    dialogMock.showMessageBox.mockResolvedValue({ response: 0 })
    dialogMock.showOpenDialog
      .mockResolvedValueOnce({ canceled: false, filePaths: [schemaOnlyDir] })
      .mockResolvedValueOnce({ canceled: false, filePaths: [seededDir] })

    const issue = new MsixProfileRecoveryRequired(LOCATION_KEY, [schemaOnlyDir], 'unavailable')
    await expect(recoverMsixProfile(issue)).resolves.toBe('relaunch')
    expect(dialogMock.showMessageBox).toHaveBeenCalledTimes(2)
    expect(dialogMock.showMessageBox).toHaveBeenNthCalledWith(2, expect.objectContaining({ detail: schemaOnlyDir }))
    const saved = JSON.parse(fs.readFileSync(bootConfigPath, 'utf8'))
    expect(saved['app.user_data_path']).toEqual({ [LOCATION_KEY]: seededDir })
  })

  it('recovers an established custom profile from legacy ~/.cherrystudio/config/config.json through resolveUserDataLocation', async () => {
    const appData = path.join(root, 'AppData', 'Roaming')
    const desktop = path.join(root, 'Desktop')
    const defaultLogsDir = path.join(appData, 'CherryStudio', 'logs')
    const customDir = path.join(root, 'CustomLegacyProfile')
    const nsisExe = createVerifiedNsisInstall(path.join(root, 'NSIS'))
    const desktopShortcut = path.join(desktop, 'Cherry Studio.lnk')

    fs.mkdirSync(defaultLogsDir, { recursive: true })
    fs.writeFileSync(path.join(defaultLogsDir, 'main.log'), 'logs-only')
    fs.mkdirSync(desktop, { recursive: true })
    fs.writeFileSync(desktopShortcut, 'lnk')
    await writeDatabase(customDir, true)

    const cherryHome = path.join(root, 'cherry-home')
    const bootConfigPath = path.join(cherryHome, 'boot-config.json')
    const v1ConfigPath = path.join(cherryHome, 'config', 'config.json')
    fs.mkdirSync(path.dirname(v1ConfigPath), { recursive: true })
    fs.writeFileSync(v1ConfigPath, JSON.stringify({ appDataPath: customDir }))

    vi.doMock('@main/core/paths/constants', () => ({
      DEV_PROFILE_ROOT: undefined,
      CHERRY_HOME: cherryHome,
      BOOT_CONFIG_PATH: bootConfigPath,
      V1_HOME_CONFIG_PATH: v1ConfigPath,
      resolveDevUserDataPath: () => path.join(root, 'dev')
    }))
    mockPlatformAndElectron({
      appData,
      desktop,
      shortcuts: new Map([[path.win32.normalize(desktopShortcut).toLowerCase(), { target: nsisExe }]])
    })

    await withWindowsStore(async () => {
      const { resolveUserDataLocation } = await import('../userDataLocation')
      const handoff = resolveUserDataLocation()
      expect(handoff).toMatchObject({ profile: customDir, legacyExecutable: nsisExe })
      expect(setPathMock).toHaveBeenCalledExactlyOnceWith('userData', customDir)
    })
  })

  it('preserves an invalid boot-config.json on disk during MSIX recovery until explicit user repair', async () => {
    const appData = path.join(root, 'AppData', 'Roaming')
    const desktop = path.join(root, 'Desktop')
    const missingProfile = path.join(root, 'DisconnectedDrive', 'Profile')
    const seededProfile = path.join(root, 'ValidProfile')
    await writeDatabase(seededProfile, true)

    const cherryHome = path.join(root, 'cherry-home')
    const bootConfigPath = path.join(cherryHome, 'boot-config.json')
    const v1ConfigPath = path.join(cherryHome, 'config', 'config.json')
    fs.mkdirSync(cherryHome, { recursive: true })
    const originalContent = JSON.stringify(
      {
        'app.user_data_path': { [LOCATION_KEY]: missingProfile },
        'app.remote_debugging.port': 'not-a-number'
      },
      null,
      2
    )
    fs.writeFileSync(bootConfigPath, originalContent, 'utf8')

    vi.doMock('@main/core/paths/constants', () => ({
      DEV_PROFILE_ROOT: undefined,
      CHERRY_HOME: cherryHome,
      BOOT_CONFIG_PATH: bootConfigPath,
      V1_HOME_CONFIG_PATH: v1ConfigPath,
      resolveDevUserDataPath: () => path.join(root, 'dev')
    }))
    mockPlatformAndElectron({ appData, desktop, shortcuts: new Map() })

    await withWindowsStore(async () => {
      const { bootConfigService } = await import('@main/data/bootConfig')
      const { resolveUserDataLocation, recoverMsixProfile } = await import('../userDataLocation')
      const { MsixProfileRecoveryRequired } = await import('../windowsMsixHandoff')

      expect(bootConfigService.hasLoadError()).toBe(true)
      expect(bootConfigService.getLoadError()?.type).toBe('validation_error')

      let issue: unknown
      try {
        resolveUserDataLocation()
      } catch (error) {
        issue = error
      }
      expect(issue).toBeInstanceOf(MsixProfileRecoveryRequired)
      if (!(issue instanceof MsixProfileRecoveryRequired)) throw issue

      // User chooses "Exit" on the BootConfig invalid dialog: original file stays untouched on disk.
      dialogMock.showMessageBox.mockResolvedValueOnce({ response: 1 })
      await expect(recoverMsixProfile(issue)).resolves.toBe('quit')
      expect(dialogMock.showOpenDialog).not.toHaveBeenCalled()
      expect(fs.readFileSync(bootConfigPath, 'utf8')).toBe(originalContent)

      // User chooses "Repair and Restart": file is explicitly repaired while preserving valid user_data_path.
      dialogMock.showMessageBox.mockResolvedValueOnce({ response: 0 })
      await expect(recoverMsixProfile(issue)).resolves.toBe('relaunch')
      expect(bootConfigService.hasLoadError()).toBe(false)
      const repaired = JSON.parse(fs.readFileSync(bootConfigPath, 'utf8'))
      expect(repaired).toEqual({ 'app.user_data_path': { [LOCATION_KEY]: missingProfile } })

      // After explicit repair, recovery saves the chosen profile cleanly.
      dialogMock.showMessageBox.mockResolvedValueOnce({ response: 0 })
      dialogMock.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [seededProfile] })
      await expect(recoverMsixProfile(issue)).resolves.toBe('relaunch')
      const finalConfig = JSON.parse(fs.readFileSync(bootConfigPath, 'utf8'))
      expect(finalConfig['app.user_data_path']).toEqual({ [LOCATION_KEY]: seededProfile })
    })
  })
})
