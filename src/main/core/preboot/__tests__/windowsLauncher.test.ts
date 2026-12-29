import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface PlatformFlags {
  isWin: boolean
  isPortable: boolean
}

function stubPlatform(flags: PlatformFlags) {
  vi.doMock('@main/core/platform', () => ({
    isWin: flags.isWin,
    isPortable: flags.isPortable,
    isMac: !flags.isWin,
    isLinux: false,
    isDev: false
  }))
}

function stubElectron({
  isPackaged = true,
  exePath,
  setAppDetails = vi.fn(),
  setLoginItemSettings = vi.fn(),
  setAsDefaultProtocolClient = vi.fn()
}: {
  isPackaged?: boolean
  exePath: string
  setAppDetails?: ReturnType<typeof vi.fn>
  setLoginItemSettings?: ReturnType<typeof vi.fn>
  setAsDefaultProtocolClient?: ReturnType<typeof vi.fn>
}) {
  const BrowserWindowMock = vi.fn().mockImplementation(function () {
    return {
      setAppDetails,
      webContents: {
        setWindowOpenHandler: vi.fn(),
        on: vi.fn(),
        getURL: vi.fn(() => ''),
        mainFrame: { frameTreeNodeId: 1 }
      }
    }
  })
  vi.doMock('electron', () => ({
    __esModule: true,
    app: {
      isPackaged,
      getPath: vi.fn((key: string) => (key === 'exe' ? exePath : os.tmpdir())),
      getName: () => 'CherryStudio',
      setPath: vi.fn(),
      setAppLogsPath: vi.fn(),
      setLoginItemSettings,
      setAsDefaultProtocolClient,
      on: vi.fn(),
      removeListener: vi.fn()
    },
    BrowserWindow: BrowserWindowMock
  }))
  return { BrowserWindowMock, setAppDetails, setLoginItemSettings, setAsDefaultProtocolClient }
}

describe('Windows Rust stub launcher integration', () => {
  let root: string

  beforeEach(() => {
    vi.resetModules()
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'win-launcher-'))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    fs.rmSync(root, { recursive: true, force: true })
  })

  function seedVersionedInstall(version: string, pendingVerification = true) {
    const installDir = path.join(root, 'Cherry Studio')
    const versionDir = path.join(installDir, 'versions', version)
    fs.mkdirSync(versionDir, { recursive: true })
    const launcherExe = path.join(installDir, 'Cherry Studio.exe')
    const versionExe = path.join(versionDir, 'Cherry Studio.exe')
    const stateFile = path.join(installDir, 'state.json')
    fs.writeFileSync(launcherExe, 'stub')
    fs.writeFileSync(versionExe, 'electron')
    fs.writeFileSync(
      stateFile,
      JSON.stringify(
        {
          schemaVersion: 1,
          activeVersion: version,
          previousVersion: '2.3.0',
          pendingVerification,
          bootFailures: pendingVerification ? 1 : 0,
          channel: 'latest',
          arch: 'x64',
          installScope: 'per-user'
        },
        null,
        2
      )
    )
    return { installDir, launcherExe, versionExe, stateFile }
  }

  it('resolves stable stub launcher from CHERRY_LAUNCHER_EXE and rejects spoofed paths', async () => {
    const { installDir, launcherExe, versionExe } = seedVersionedInstall('2.3.1')
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: true, exePath: versionExe })

    vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', installDir)

    const { resolveWindowsLauncherContext } = await import('../windowsLauncher')
    expect(resolveWindowsLauncherContext()).toMatchObject({
      launcherExe,
      installDir
    })

    // Spoofed env pointing to a nonexistent binary falls back to verified structural detection.
    vi.stubEnv('CHERRY_LAUNCHER_EXE', path.join(root, 'missing', 'Cherry Studio.exe'))
    vi.stubEnv('CHERRY_INSTALL_DIR', path.join(root, 'missing'))
    expect(resolveWindowsLauncherContext()).toMatchObject({
      launcherExe,
      installDir
    })
  })

  it('returns undefined on non-Windows, portable, unpackaged dev, or flat NSIS installs', async () => {
    const { installDir, launcherExe, versionExe } = seedVersionedInstall('2.3.1')
    vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', installDir)

    // Portable build ignores launcher env
    stubPlatform({ isWin: true, isPortable: true })
    stubElectron({ isPackaged: true, exePath: versionExe })
    expect((await import('../windowsLauncher')).resolveWindowsLauncherContext()).toBeUndefined()

    // Unpackaged dev ignores launcher env
    vi.resetModules()
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: false, exePath: versionExe })
    expect((await import('../windowsLauncher')).resolveWindowsLauncherContext()).toBeUndefined()

    // Flat NSIS install without env or versions/<ver>/ layout returns undefined
    vi.resetModules()
    vi.unstubAllEnvs()
    const flatExe = path.join(root, 'FlatNSIS', 'Cherry Studio.exe')
    fs.mkdirSync(path.dirname(flatExe), { recursive: true })
    fs.writeFileSync(flatExe, 'nsis')
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: true, exePath: flatExe })
    expect((await import('../windowsLauncher')).resolveWindowsLauncherContext()).toBeUndefined()
  })

  it('atomically confirms pending boot state in state.json and is idempotent afterward', async () => {
    const { installDir, launcherExe, versionExe, stateFile } = seedVersionedInstall('2.3.1', true)
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: true, exePath: versionExe })
    vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', installDir)

    const { confirmWindowsLauncherBoot } = await import('../windowsLauncher')
    expect(confirmWindowsLauncherBoot()).toBe(true)

    const updated = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    expect(updated.pendingVerification).toBe(false)
    expect(updated.bootFailures).toBe(0)
    expect(updated.activeVersion).toBe('2.3.1')

    // Second confirmation is a clean no-op.
    expect(confirmWindowsLauncherBoot()).toBe(false)
  })

  it('keeps normalized executable path identical across version upgrades for userData and Tray GUID', async () => {
    const v1 = seedVersionedInstall('2.3.0', false)
    const v2 = seedVersionedInstall('2.3.1', false)
    stubPlatform({ isWin: true, isPortable: false })
    vi.stubEnv('CHERRY_LAUNCHER_EXE', v1.launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', v1.installDir)

    stubElectron({ isPackaged: true, exePath: v1.versionExe })
    const keyV1 = (await import('../userDataLocation')).getNormalizedExecutablePath()

    vi.resetModules()
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: true, exePath: v2.versionExe })
    const keyV2 = (await import('../userDataLocation')).getNormalizedExecutablePath()

    expect(keyV1).toBe(v1.launcherExe)
    expect(keyV2).toBe(v1.launcherExe)
  })

  it('sets Windows Taskbar relaunchCommand to the stable stub launcher on window creation', async () => {
    const { installDir, launcherExe, versionExe } = seedVersionedInstall('2.3.1', false)
    stubPlatform({ isWin: true, isPortable: false })
    const { setAppDetails } = stubElectron({ isPackaged: true, exePath: versionExe })
    vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', installDir)

    const { createNativeWindow } = await import('@main/core/window/nativeWindow')
    createNativeWindow(
      {
        type: 'main' as never,
        entry: 'index.html',
        lifecycle: { mode: 'singleton' },
        showMode: 'immediate'
      } as never,
      {}
    )

    expect(setAppDetails).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        appIconPath: launcherExe,
        appIconIndex: 0,
        relaunchCommand: `"${launcherExe}"`,
        relaunchDisplayName: 'Cherry Studio'
      })
    )
  })

  it('anchors launch-on-boot and protocol registration to the stable stub launcher on Windows', async () => {
    const { installDir, launcherExe, versionExe } = seedVersionedInstall('2.3.1', false)
    stubPlatform({ isWin: true, isPortable: false })
    const { setLoginItemSettings, setAsDefaultProtocolClient } = stubElectron({
      isPackaged: true,
      exePath: versionExe
    })
    vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', installDir)

    const { AppService } = await import('@main/services/AppService')
    const appService = new AppService()
    await appService.setAppLaunchOnBoot(true)
    expect(setLoginItemSettings).toHaveBeenCalledExactlyOnceWith({
      openAtLogin: true,
      path: launcherExe,
      args: []
    })

    const { ProtocolService } = await import('@main/services/protocol/ProtocolService')
    const protocolService = new ProtocolService()
    await (protocolService as unknown as { onInit: () => Promise<void> }).onInit()
    expect(setAsDefaultProtocolClient).toHaveBeenCalledExactlyOnceWith('cherrystudio', launcherExe, [])
  })

  it('resolves app.install in pathRegistry to the stable install root rather than versions/<ver>', async () => {
    const { installDir, launcherExe, versionExe } = seedVersionedInstall('2.3.1', false)
    stubPlatform({ isWin: true, isPortable: false })
    vi.doMock('electron', () => ({
      __esModule: true,
      app: {
        isPackaged: true,
        getPath: vi.fn((key: string) => (key === 'exe' ? versionExe : root)),
        getAppPath: () => path.join(root, 'app.asar'),
        getName: () => 'CherryStudio',
        setPath: vi.fn(),
        setAppLogsPath: vi.fn()
      }
    }))
    vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', installDir)

    const prevResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')
    Object.defineProperty(process, 'resourcesPath', { value: path.join(root, 'resources'), configurable: true })
    try {
      const { buildPathRegistry } = await import('@main/core/paths/pathRegistry')
      const registry = buildPathRegistry()
      expect(registry['app.install']).toBe(installDir)
    } finally {
      if (prevResourcesPath) Object.defineProperty(process, 'resourcesPath', prevResourcesPath)
      else Reflect.deleteProperty(process, 'resourcesPath')
    }
  })
})
