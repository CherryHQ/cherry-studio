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
  setAsDefaultProtocolClient = vi.fn(),
  relaunch = vi.fn(),
  exit = vi.fn(),
  showMessageBox = vi.fn(async () => ({ response: 0, checkboxChecked: false }))
}: {
  isPackaged?: boolean
  exePath: string
  setAppDetails?: ReturnType<typeof vi.fn>
  setLoginItemSettings?: ReturnType<typeof vi.fn>
  setAsDefaultProtocolClient?: ReturnType<typeof vi.fn>
  relaunch?: ReturnType<typeof vi.fn>
  exit?: ReturnType<typeof vi.fn>
  showMessageBox?: ReturnType<typeof vi.fn>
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
      whenReady: vi.fn(async () => undefined),
      setPath: vi.fn(),
      setAppLogsPath: vi.fn(),
      setLoginItemSettings,
      setAsDefaultProtocolClient,
      relaunch,
      exit,
      on: vi.fn(),
      removeListener: vi.fn()
    },
    dialog: {
      showMessageBox
    },
    BrowserWindow: BrowserWindowMock
  }))
  return {
    BrowserWindowMock,
    setAppDetails,
    setLoginItemSettings,
    setAsDefaultProtocolClient,
    relaunch,
    exit,
    showMessageBox
  }
}

describe('Windows Rust stub launcher integration', () => {
  let root: string
  let originalArgv: string[]

  beforeEach(() => {
    vi.resetModules()
    originalArgv = [...process.argv]
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'win-launcher-'))
  })

  afterEach(() => {
    process.argv = originalArgv
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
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

  it('resolves stub launcher from matching env or structural versions/<ver>/ and rejects unrelated installs', async () => {
    const { installDir, launcherExe, versionExe } = seedVersionedInstall('2.3.1')
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: true, exePath: versionExe })

    vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', installDir)

    const { resolveWindowsLauncherContext } = await import('../windowsLauncher')
    expect(resolveWindowsLauncherContext()).toMatchObject({
      launcherExe,
      installDir,
      runningVersion: '2.3.1'
    })

    // Inherited env vars pointing to an existing unrelated sibling install must NOT hijack this install.
    const siblingDir = path.join(root, 'SiblingInstall')
    const siblingStub = path.join(siblingDir, 'Cherry Studio.exe')
    fs.mkdirSync(siblingDir, { recursive: true })
    fs.writeFileSync(siblingStub, 'sibling-stub')
    vi.stubEnv('CHERRY_LAUNCHER_EXE', siblingStub)
    vi.stubEnv('CHERRY_INSTALL_DIR', siblingDir)
    expect(resolveWindowsLauncherContext()).toMatchObject({
      launcherExe,
      installDir,
      runningVersion: '2.3.1'
    })

    // A flat NSIS install inheriting valid env vars from another install must return undefined.
    const flatDir = path.join(root, 'FlatNsis')
    const flatExe = path.join(flatDir, 'Cherry Studio.exe')
    fs.mkdirSync(flatDir, { recursive: true })
    fs.writeFileSync(flatExe, 'flat-nsis')
    expect(resolveWindowsLauncherContext(flatExe)).toBeUndefined()
  })

  it('returns undefined on non-Windows, portable, unpackaged dev, or flat NSIS installs', async () => {
    const { installDir, launcherExe, versionExe } = seedVersionedInstall('2.3.1')
    vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', installDir)

    // Non-Windows always returns undefined
    stubPlatform({ isWin: false, isPortable: false })
    stubElectron({ isPackaged: true, exePath: versionExe })
    expect((await import('../windowsLauncher')).resolveWindowsLauncherContext()).toBeUndefined()

    // Portable build ignores launcher env
    vi.resetModules()
    stubPlatform({ isWin: true, isPortable: true })
    stubElectron({ isPackaged: true, exePath: versionExe })
    expect((await import('../windowsLauncher')).resolveWindowsLauncherContext()).toBeUndefined()

    // Unpackaged dev ignores launcher env
    vi.resetModules()
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: false, exePath: versionExe })
    expect((await import('../windowsLauncher')).resolveWindowsLauncherContext()).toBeUndefined()

    // Flat NSIS install without versions/<ver>/ layout returns undefined
    vi.resetModules()
    vi.unstubAllEnvs()
    const flatDir = path.join(root, 'FlatNSIS')
    const flatExe = path.join(flatDir, 'Cherry Studio.exe')
    fs.mkdirSync(flatDir, { recursive: true })
    fs.writeFileSync(flatExe, 'nsis-electron')
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: true, exePath: flatExe })
    expect((await import('../windowsLauncher')).resolveWindowsLauncherContext()).toBeUndefined()
  })

  it('confirms boot only when runningVersion matches state.activeVersion', async () => {
    const v1 = seedVersionedInstall('2.3.0', false)
    const v2 = seedVersionedInstall('2.3.1', true)
    stubPlatform({ isWin: true, isPortable: false })

    // Running retained previous version 2.3.0 must NOT clear 2.3.1's pendingVerification.
    stubElectron({ isPackaged: true, exePath: v1.versionExe })
    const { confirmWindowsLauncherBoot: confirmFromV1 } = await import('@main/services/windowsLauncherBoot')
    expect(confirmFromV1()).toBe(false)
    const stillPending = JSON.parse(fs.readFileSync(v2.stateFile, 'utf8'))
    expect(stillPending.pendingVerification).toBe(true)
    expect(stillPending.bootFailures).toBe(1)

    // Running active version 2.3.1 confirms boot using write-temp + fsync + atomic replace.
    vi.resetModules()
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: true, exePath: v2.versionExe })
    vi.stubEnv('CHERRY_LAUNCHER_EXE', v2.launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', v2.installDir)
    const { confirmWindowsLauncherBoot } = await import('@main/services/windowsLauncherBoot')
    expect(confirmWindowsLauncherBoot()).toBe(true)
    expect(fs.readdirSync(v2.installDir).filter((f) => f.startsWith('state.json.tmp.'))).toEqual([])

    const updated = JSON.parse(fs.readFileSync(v2.stateFile, 'utf8'))
    expect(updated.pendingVerification).toBe(false)
    expect(updated.bootFailures).toBe(0)
    expect(updated.activeVersion).toBe('2.3.1')

    // Second confirmation is a clean no-op.
    expect(confirmWindowsLauncherBoot()).toBe(false)

    // Per-machine CHERRY_WIN_STATE_FILE override is honored for writable ProgramData state.
    vi.resetModules()
    const pmDir = path.join(root, 'ProgramData', 'Cherry Studio', 'state', 'abc123')
    fs.mkdirSync(pmDir, { recursive: true })
    const pmStateFile = path.join(pmDir, 'state.json')
    fs.writeFileSync(
      pmStateFile,
      JSON.stringify({
        schemaVersion: 1,
        activeVersion: '2.3.1',
        previousVersion: '2.3.0',
        pendingVerification: true,
        bootFailures: 1,
        channel: 'latest',
        arch: 'x64',
        installScope: 'per-machine'
      })
    )
    stubPlatform({ isWin: true, isPortable: false })
    stubElectron({ isPackaged: true, exePath: v2.versionExe })
    vi.stubEnv('CHERRY_LAUNCHER_EXE', v2.launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', v2.installDir)
    vi.stubEnv('CHERRY_WIN_STATE_FILE', pmStateFile)
    const { confirmWindowsLauncherBoot: confirmPerMachine } = await import('@main/services/windowsLauncherBoot')
    expect(confirmPerMachine()).toBe(true)
    expect(JSON.parse(fs.readFileSync(pmStateFile, 'utf8')).pendingVerification).toBe(false)
  })

  it('returns false from Application.bootstrap() on fatal ServiceInitError (Exit & Restart)', async () => {
    const { installDir, launcherExe, versionExe, stateFile } = seedVersionedInstall('2.3.1', true)

    for (const dialogResponse of [0, 1]) {
      vi.resetModules()
      vi.doUnmock('@application')
      stubPlatform({ isWin: true, isPortable: false })
      const { exit, relaunch } = stubElectron({
        isPackaged: true,
        exePath: versionExe,
        showMessageBox: vi.fn(async () => ({ response: dialogResponse, checkboxChecked: false }))
      })
      vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
      vi.stubEnv('CHERRY_INSTALL_DIR', installDir)

      const { Application } = await import('@main/core/application/Application')
      const { BaseService, ErrorHandling, Injectable, LifecycleManager, Phase, ServiceContainer, ServicePhase } =
        await import('@main/core/lifecycle')

      @Injectable('FailingInitService')
      @ServicePhase(Phase.BeforeReady)
      @ErrorHandling('fail-fast')
      class FailingInitService extends BaseService {
        protected async onInit(): Promise<void> {
          throw new Error('simulated DB migration failure')
        }
      }

      LifecycleManager.reset()
      ServiceContainer.reset()
      BaseService.resetInstances()
      Reflect.set(Application, 'instance', null)

      const appInst = Application.getInstance()
      appInst.__setPathMapForTesting({ 'app.install': installDir } as never)
      appInst.registerAll([FailingInitService])

      const { confirmWindowsLauncherBoot } = await import('@main/services/windowsLauncherBoot')
      const bootstrapped = await appInst.bootstrap()
      expect(bootstrapped).toBe(false)
      if (bootstrapped) {
        confirmWindowsLauncherBoot()
      }
      if (dialogResponse === 0) {
        expect(exit).toHaveBeenCalledWith(1)
      } else {
        expect(relaunch).toHaveBeenCalled()
      }

      // Boot confirmation must NOT have cleared pendingVerification on failed startup.
      const stateAfter = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      expect(stateAfter.pendingVerification).toBe(true)
    }
  })

  it('preserves cold-start deep-link arguments when relaunching via the stable Windows stub', async () => {
    const { installDir, launcherExe, versionExe } = seedVersionedInstall('2.3.1', false)
    vi.doUnmock('@application')
    stubPlatform({ isWin: true, isPortable: false })
    const { relaunch, exit } = stubElectron({ isPackaged: true, exePath: versionExe })
    vi.stubEnv('CHERRY_LAUNCHER_EXE', launcherExe)
    vi.stubEnv('CHERRY_INSTALL_DIR', installDir)
    process.argv = [versionExe, 'cherrystudio://oauth/callback?code=abc']

    const { Application } = await import('@main/core/application/Application')
    Reflect.set(Application, 'instance', null)
    const appInst = Application.getInstance()
    appInst.relaunch()

    expect(relaunch).toHaveBeenCalledWith({
      execPath: launcherExe,
      args: ['cherrystudio://oauth/callback?code=abc']
    })
    expect(exit).toHaveBeenCalledWith(0)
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
