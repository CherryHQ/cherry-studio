import type { ChildProcess, spawn as nodeSpawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { CancellationError, HttpError } from 'builder-util-runtime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type ChildProcessModule = { spawn: typeof nodeSpawn }

const { netFetchMock, platformState, registerShutdownHandlerMock, spawnMock, trackAppUpdateMock } = vi.hoisted(() => ({
  netFetchMock: vi.fn(),
  platformState: { isWin: true, isPortable: false },
  registerShutdownHandlerMock: vi.fn(),
  spawnMock: vi.fn(),
  trackAppUpdateMock: vi.fn()
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<ChildProcessModule>()
  return {
    ...actual,
    spawn: spawnMock
  }
})

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn()
    })
  }
}))

vi.mock('@data/PreferenceService', async () => {
  const { MockMainPreferenceServiceExport } = await import('@test-mocks/main/PreferenceService')
  return MockMainPreferenceServiceExport
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'AnalyticsService') {
      return { trackAppUpdate: trackAppUpdateMock }
    }
    if (name === 'PowerService') {
      return { registerShutdownHandler: registerShutdownHandlerMock }
    }
    return originalGet(name)
  })
  return result
})

vi.mock('@main/core/lifecycle', () => {
  class MockBaseService {
    protected registerDisposable(_fn: () => void) {}
  }
  return {
    BaseService: MockBaseService,
    Injectable: () => (target: unknown) => target,
    ServicePhase: () => (target: unknown) => target,
    DependsOn: () => (target: unknown) => target,
    Phase: { Background: 'background', WhenReady: 'whenReady', BeforeReady: 'beforeReady' }
  }
})

vi.mock('@main/core/platform', () => ({
  get isWin() {
    return platformState.isWin
  },
  get isPortable() {
    return platformState.isPortable
  }
}))

vi.mock('@main/services/RegionService', () => ({
  regionService: { getCountry: vi.fn(async () => 'US') }
}))

vi.mock('@main/utils/systemInfo', () => ({
  generateUserAgent: vi.fn(() => 'test-user-agent'),
  getClientId: vi.fn(() => 'test-client-id')
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: vi.fn(() => '2.3.0'),
    getLocale: vi.fn(() => 'en-US'),
    getPath: vi.fn(() => '/test/path'),
    quit: vi.fn()
  },
  net: { fetch: netFetchMock }
}))

vi.mock('electron-updater', () => {
  class MockAppUpdater {
    checkForUpdates = vi.fn(async () => null)
  }
  return {
    autoUpdater: {
      logger: null,
      forceDevUpdateConfig: false,
      autoDownload: false,
      autoInstallOnAppQuit: false,
      requestHeaders: {},
      on: vi.fn(),
      removeListener: vi.fn(),
      checkForUpdates: vi.fn(async () => null),
      downloadUpdate: vi.fn(),
      quitAndInstall: vi.fn(),
      channel: '',
      allowDowngrade: false,
      disableDifferentialDownload: false,
      currentVersion: '2.3.0'
    },
    AppUpdater: MockAppUpdater,
    Logger: vi.fn(),
    NsisUpdater: vi.fn()
  }
})

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { app } from 'electron'
import { autoUpdater } from 'electron-updater'

import { application } from '@application'
import { ENV_CHERRY_INSTALL_DIR, ENV_CHERRY_LAUNCHER_EXE } from '@main/core/preboot/windowsLauncher'
import { WindowType } from '@main/core/window/types'
import { UpgradeChannel } from '@shared/data/preference/preferenceTypes'

import { AppUpdaterService } from '../AppUpdaterService'
import {
  buildWindowsRustBundleUrl,
  buildWindowsRustManifestUrl,
  ENV_WINDOWS_RUST_UPDATER_FEED_BASE,
  ENV_WINDOWS_RUST_UPDATER_PUBLIC_KEY,
  fetchWindowsRustManifest,
  getWindowsRustUpdaterConfig,
  launchWindowsRustApply,
  stageWindowsRustUpdate,
  type WindowsRustManifest
} from '../windowsRustUpdater'

class FakeChildProcess extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  unref = vi.fn()
  kill = vi.fn(() => {
    this.killed = true
    queueMicrotask(() => this.emit('close', null))
    return true
  })
}

function makeSignedManifest(version = '2.3.1'): WindowsRustManifest {
  return {
    schemaVersion: 1,
    version,
    arch: 'x64',
    channel: 'latest',
    bundle: {
      filename: `Cherry-Studio-${version}-x64-update.csbundle`,
      sha256: 'a'.repeat(64),
      size: 10_000_000
    },
    files: [
      {
        path: 'resources/app.asar',
        size: 1024,
        sha256: 'b'.repeat(64),
        range: { offset: 12, length: 512 }
      }
    ],
    signature: {
      alg: 'ed25519',
      keyId: 'k1',
      sig: 'c2lnbmF0dXJl'
    },
    releaseDate: '2026-12-29T00:00:00.000Z',
    releaseNotes: '<!--LANG:en-->Fast incremental update<!--LANG:zh-CN-->极速增量更新<!--LANG:END-->'
  }
}

describe('windowsRustUpdater', () => {
  let tmpDir: string
  let installDir: string
  let launcherExe: string
  let updaterExe: string

  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.auto_update.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.channel', UpgradeChannel.LATEST)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')

    platformState.isWin = true
    platformState.isPortable = false
    vi.mocked(app.getVersion).mockReturnValue('2.3.0')

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-rust-updater-'))
    installDir = path.join(tmpDir, 'Cherry Studio')
    launcherExe = path.join(installDir, 'Cherry Studio.exe')
    updaterExe = path.join(installDir, 'updater.exe')
    const versionDir = path.join(installDir, 'versions', '2.3.0')
    const versionExe = path.join(versionDir, 'Cherry Studio.exe')
    fs.mkdirSync(versionDir, { recursive: true })
    fs.writeFileSync(launcherExe, 'stub')
    fs.writeFileSync(versionExe, 'electron-v2.3.0')
    fs.writeFileSync(updaterExe, 'updater')
    vi.mocked(app.getPath).mockReturnValue(versionExe)

    process.env[ENV_CHERRY_INSTALL_DIR] = installDir
    process.env[ENV_CHERRY_LAUNCHER_EXE] = launcherExe
    process.env[ENV_WINDOWS_RUST_UPDATER_PUBLIC_KEY] = 'dGVzdC1wdWJsaWMta2V5'
    delete process.env[ENV_WINDOWS_RUST_UPDATER_FEED_BASE]
  })

  afterEach(() => {
    delete process.env[ENV_CHERRY_INSTALL_DIR]
    delete process.env[ENV_CHERRY_LAUNCHER_EXE]
    delete process.env[ENV_WINDOWS_RUST_UPDATER_PUBLIC_KEY]
    delete process.env[ENV_WINDOWS_RUST_UPDATER_FEED_BASE]
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('resolves updater config only when launcher, updater.exe, and public key are present', () => {
    expect(getWindowsRustUpdaterConfig()).toMatchObject({
      publicKeyB64: 'dGVzdC1wdWJsaWMta2V5',
      feedBase: 'https://releases.cherry-ai.com'
    })

    delete process.env[ENV_WINDOWS_RUST_UPDATER_PUBLIC_KEY]
    expect(getWindowsRustUpdaterConfig()).toBeUndefined()

    process.env[ENV_WINDOWS_RUST_UPDATER_PUBLIC_KEY] = 'dGVzdC1wdWJsaWMta2V5'
    fs.unlinkSync(updaterExe)
    expect(getWindowsRustUpdaterConfig()).toBeUndefined()
  })

  it('builds manifest/bundle URLs and rejects path traversal in bundle filenames', () => {
    expect(buildWindowsRustManifestUrl('https://releases.cherry-ai.com/', 'rc', 'arm64')).toBe(
      'https://releases.cherry-ai.com/rc-win-arm64-manifest.json'
    )
    expect(buildWindowsRustBundleUrl('https://releases.cherry-ai.com', 'Cherry-2.3.1.csbundle')).toBe(
      'https://releases.cherry-ai.com/Cherry-2.3.1.csbundle'
    )
    for (const bad of ['../evil.csbundle', 'a/b.csbundle', 'https://evil.test/x', 'a\\b.csbundle']) {
      expect(() => buildWindowsRustBundleUrl('https://releases.cherry-ai.com', bad)).toThrow()
    }
  })

  it('throws HttpError on 404 and 503 manifest fetch without falling back to NSIS', async () => {
    netFetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }))
    await expect(
      fetchWindowsRustManifest('https://releases.cherry-ai.com/latest-win-x64-manifest.json', {})
    ).rejects.toBeInstanceOf(HttpError)

    netFetchMock.mockResolvedValueOnce(new Response('busy', { status: 503 }))
    await expect(
      fetchWindowsRustManifest('https://releases.cherry-ai.com/latest-win-x64-manifest.json', {})
    ).rejects.toBeInstanceOf(HttpError)
  })

  it('stages incrementally via updater.exe --json-progress and cancels cleanly', async () => {
    const config = getWindowsRustUpdaterConfig()!
    const manifest = makeSignedManifest('2.3.1')
    const bundleUrl = buildWindowsRustBundleUrl(config.feedBase, manifest.bundle.filename)
    const child = new FakeChildProcess()
    const progressEvents: Array<{ percent: number; transferred: number; total: number }> = []

    const task = stageWindowsRustUpdate({
      config,
      manifest,
      bundleUrl,
      updateInfo: {
        version: '2.3.1',
        files: [],
        path: manifest.bundle.filename,
        sha512: manifest.bundle.sha256,
        releaseDate: manifest.releaseDate!
      },
      onProgress: (info) => progressEvents.push(info),
      spawnFn: (() => child as unknown as ChildProcess) as unknown as typeof nodeSpawn
    })

    child.stdout.write(
      `${JSON.stringify({
        phase: 'downloading',
        fraction: 0.5,
        message: 'Downloading update 2.3.1...',
        transferredBytes: 2_500_000,
        totalBytes: 5_000_000
      })}\n`
    )
    child.stdout.write(
      `${JSON.stringify({
        phase: 'staging',
        fraction: 1.0,
        message: 'Version 2.3.1 ready',
        transferredBytes: 5_000_000,
        totalBytes: 5_000_000
      })}\n`
    )
    child.emit('close', 0)

    const staged = await task.promise
    expect(staged.version).toBe('2.3.1')
    expect(fs.existsSync(staged.manifestFile)).toBe(true)
    expect(progressEvents).toHaveLength(2)
    expect(progressEvents[0]).toMatchObject({ percent: 50, transferred: 2_500_000, total: 5_000_000 })
    expect(progressEvents[1]).toMatchObject({ percent: 100, transferred: 5_000_000, total: 5_000_000 })

    // Cancellation rejects with CancellationError.
    const cancelChild = new FakeChildProcess()
    const cancelTask = stageWindowsRustUpdate({
      config,
      manifest,
      bundleUrl,
      updateInfo: staged.updateInfo,
      onProgress: vi.fn(),
      spawnFn: (() => cancelChild as unknown as ChildProcess) as unknown as typeof nodeSpawn
    })
    cancelTask.cancel()
    await expect(cancelTask.promise).rejects.toBeInstanceOf(CancellationError)
    expect(cancelChild.kill).toHaveBeenCalledOnce()
  })

  it('spawns detached updater.exe apply with --wait-pid and calls unref()', () => {
    const config = getWindowsRustUpdaterConfig()!
    const fakeApply = new FakeChildProcess()
    const customSpawn = vi.fn(() => fakeApply as unknown as ChildProcess)

    launchWindowsRustApply(
      {
        version: '2.3.1',
        manifestFile: path.join(installDir, 'staging', '2.3.1.manifest.json'),
        bundleUrl: 'https://releases.cherry-ai.com/Cherry-Studio-2.3.1-x64-update.csbundle',
        publicKeyB64: config.publicKeyB64,
        updateInfo: {
          version: '2.3.1',
          files: [],
          path: 'Cherry-Studio-2.3.1-x64-update.csbundle',
          sha512: 'a'.repeat(64),
          releaseDate: '2026-12-29T00:00:00.000Z'
        }
      },
      config.context,
      customSpawn as unknown as typeof nodeSpawn
    )

    expect(customSpawn).toHaveBeenCalledWith(
      config.context.updaterExe,
      expect.arrayContaining(['apply', '--install-dir', config.context.installDir, '--wait-pid', String(process.pid)]),
      expect.objectContaining({ detached: true, stdio: 'ignore', windowsHide: false })
    )
    expect(fakeApply.unref).toHaveBeenCalledOnce()

    // Silent quit-apply passes --silent, --no-relaunch, and windowsHide: true.
    const silentApply = new FakeChildProcess()
    customSpawn.mockReturnValueOnce(silentApply as unknown as ChildProcess)
    launchWindowsRustApply(
      {
        version: '2.3.1',
        manifestFile: path.join(installDir, 'staging', '2.3.1.manifest.json'),
        bundleUrl: 'https://releases.cherry-ai.com/Cherry-Studio-2.3.1-x64-update.csbundle',
        publicKeyB64: config.publicKeyB64,
        updateInfo: {
          version: '2.3.1',
          files: [],
          path: 'Cherry-Studio-2.3.1-x64-update.csbundle',
          sha512: 'a'.repeat(64),
          releaseDate: '2026-12-29T00:00:00.000Z'
        }
      },
      config.context,
      { silent: true, noRelaunch: true, spawnFn: customSpawn as unknown as typeof nodeSpawn }
    )
    expect(customSpawn).toHaveBeenLastCalledWith(
      config.context.updaterExe,
      expect.arrayContaining([
        'apply',
        '--install-dir',
        config.context.installDir,
        '--wait-pid',
        String(process.pid),
        '--silent',
        '--no-relaunch'
      ]),
      expect.objectContaining({ detached: true, stdio: 'ignore', windowsHide: true })
    )
    expect(silentApply.unref).toHaveBeenCalledOnce()
  })

  describe('AppUpdaterService Rust updater integration', () => {
    it('never falls back to electron-updater/NSIS on Windows when manifest returns 404 or config is missing', async () => {
      netFetchMock.mockResolvedValueOnce(new Response('not found', { status: 404 }))
      const service = new AppUpdaterService()

      const res404 = await service.checkForUpdates()
      expect(res404.updateInfo).toBeNull()
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
      expect(application.get('IpcApiService').broadcastToType).toHaveBeenCalledWith(
        WindowType.Main,
        'app.updater.error',
        expect.any(HttpError)
      )

      // Even without a configured public key, Windows must never fall back to NSIS autoUpdater.
      delete process.env[ENV_WINDOWS_RUST_UPDATER_PUBLIC_KEY]
      const resNoKey = await service.checkForUpdates()
      expect(resNoKey.updateInfo).toBeNull()
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()

      // Calling quitAndInstall without a staged Rust update must not invoke NSIS autoUpdater either.
      service.quitAndInstall()
      await new Promise((resolve) => setImmediate(resolve))
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    })

    it('stages via updater.exe, broadcasts progress/downloaded, and applies on quitAndInstall()', async () => {
      const manifest = makeSignedManifest('2.3.1')
      netFetchMock.mockResolvedValueOnce(new Response(JSON.stringify(manifest), { status: 200 }))

      const stageChild = new FakeChildProcess()
      const applyChild = new FakeChildProcess()
      spawnMock.mockReturnValueOnce(stageChild).mockReturnValueOnce(applyChild)

      const service = new AppUpdaterService()
      const result = await service.checkForUpdates()

      expect(result.updateInfo?.version).toBe('2.3.1')
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()

      const broadcast = vi.mocked(application.get('IpcApiService').broadcastToType)
      expect(broadcast).toHaveBeenCalledWith(
        WindowType.Main,
        'app.updater.available',
        expect.objectContaining({ version: '2.3.1', releaseNotes: 'Fast incremental update' })
      )

      stageChild.stdout.write(
        `${JSON.stringify({
          phase: 'downloading',
          fraction: 0.75,
          message: 'Downloading update 2.3.1...',
          transferredBytes: 3_000_000,
          totalBytes: 4_000_000
        })}\n`
      )
      stageChild.emit('close', 0)

      await vi.waitFor(() =>
        expect(broadcast).toHaveBeenCalledWith(
          WindowType.Main,
          'app.updater.downloaded',
          expect.objectContaining({ version: '2.3.1' })
        )
      )
      expect(broadcast).toHaveBeenCalledWith(
        WindowType.Main,
        'app.updater.download_progress',
        expect.objectContaining({ percent: 75, transferred: 3_000_000, total: 4_000_000 })
      )

      service.quitAndInstall()
      await new Promise((resolve) => setImmediate(resolve))

      expect(spawnMock).toHaveBeenLastCalledWith(
        updaterExe,
        expect.arrayContaining(['apply', '--install-dir', installDir, '--wait-pid', String(process.pid)]),
        expect.objectContaining({ detached: true, stdio: 'ignore' })
      )
      expect(applyChild.unref).toHaveBeenCalledOnce()
      expect(application.quit).toHaveBeenCalledOnce()
      expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    })

    it('reports not_available with withheld-feed accuracy when Rust manifest is not newer', async () => {
      netFetchMock.mockResolvedValueOnce(new Response(JSON.stringify(makeSignedManifest('2.2.9')), { status: 200 }))
      const service = new AppUpdaterService()

      const result = await service.checkForUpdates()

      expect(result.updateInfo).toBeNull()
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
      expect(application.get('IpcApiService').broadcastToType).toHaveBeenCalledWith(
        WindowType.Main,
        'app.updater.not_available',
        { isCurrent: false }
      )
    })

    it('silently applies a staged Windows update on normal quit when auto_update is enabled and never double-launches', async () => {
      const manifest = makeSignedManifest('2.3.1')
      netFetchMock.mockResolvedValueOnce(new Response(JSON.stringify(manifest), { status: 200 }))
      const stageChild = new FakeChildProcess()
      const silentApplyChild = new FakeChildProcess()
      spawnMock.mockReturnValueOnce(stageChild).mockReturnValueOnce(silentApplyChild)

      const service = new AppUpdaterService()
      await service.checkForUpdates()
      stageChild.emit('close', 0)
      await vi.waitFor(() =>
        expect(application.get('IpcApiService').broadcastToType).toHaveBeenCalledWith(
          WindowType.Main,
          'app.updater.downloaded',
          expect.objectContaining({ version: '2.3.1' })
        )
      )

      await (service as unknown as { onStop: () => Promise<void> }).onStop()
      // Second onStop call must be a no-op.
      await (service as unknown as { onStop: () => Promise<void> }).onStop()

      expect(spawnMock).toHaveBeenCalledTimes(2)
      expect(spawnMock).toHaveBeenLastCalledWith(
        updaterExe,
        expect.arrayContaining([
          'apply',
          '--install-dir',
          installDir,
          '--wait-pid',
          String(process.pid),
          '--silent',
          '--no-relaunch'
        ]),
        expect.objectContaining({ detached: true, stdio: 'ignore', windowsHide: true })
      )
      expect(silentApplyChild.unref).toHaveBeenCalledOnce()
    })

    it('does not double-launch silent apply in onStop after explicit quitAndInstall()', async () => {
      const manifest = makeSignedManifest('2.3.1')
      netFetchMock.mockResolvedValueOnce(new Response(JSON.stringify(manifest), { status: 200 }))
      const stageChild = new FakeChildProcess()
      const applyChild = new FakeChildProcess()
      spawnMock.mockReturnValueOnce(stageChild).mockReturnValueOnce(applyChild)

      const service = new AppUpdaterService()
      await service.checkForUpdates()
      stageChild.emit('close', 0)
      await vi.waitFor(() =>
        expect(application.get('IpcApiService').broadcastToType).toHaveBeenCalledWith(
          WindowType.Main,
          'app.updater.downloaded',
          expect.objectContaining({ version: '2.3.1' })
        )
      )

      service.quitAndInstall()
      await new Promise((resolve) => setImmediate(resolve))
      await (service as unknown as { onStop: () => Promise<void> }).onStop()

      expect(spawnMock).toHaveBeenCalledTimes(2)
      const applyArgs = spawnMock.mock.calls[1][1] as string[]
      expect(applyArgs).not.toContain('--silent')
      expect(applyArgs).not.toContain('--no-relaunch')
    })

    it('skips silent apply on quit during OS shutdown or when auto_update is disabled', async () => {
      const manifest = makeSignedManifest('2.3.1')
      netFetchMock.mockResolvedValue(new Response(JSON.stringify(manifest), { status: 200 }))

      // Case 1: auto_update disabled
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.auto_update.enabled', false)
      const stageChild1 = new FakeChildProcess()
      spawnMock.mockReturnValueOnce(stageChild1)
      const service1 = new AppUpdaterService()
      await service1.checkForUpdates()
      stageChild1.emit('close', 0)
      await vi.waitFor(() =>
        expect(application.get('IpcApiService').broadcastToType).toHaveBeenCalledWith(
          WindowType.Main,
          'app.updater.downloaded',
          expect.objectContaining({ version: '2.3.1' })
        )
      )
      await (service1 as unknown as { onStop: () => Promise<void> }).onStop()
      expect(spawnMock).toHaveBeenCalledTimes(1)

      // Case 2: OS shutdown handler fired
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.auto_update.enabled', true)
      netFetchMock.mockResolvedValueOnce(new Response(JSON.stringify(manifest), { status: 200 }))
      const stageChild2 = new FakeChildProcess()
      spawnMock.mockReturnValueOnce(stageChild2)
      const service2 = new AppUpdaterService()
      await (service2 as unknown as { onAllReady: () => Promise<void> }).onAllReady()
      await service2.checkForUpdates()
      stageChild2.emit('close', 0)
      await vi.waitFor(() => expect(application.get('IpcApiService').broadcastToType).toHaveBeenCalledTimes(4))
      const shutdownCb = registerShutdownHandlerMock.mock.calls[0]?.[0] as (() => void) | undefined
      expect(shutdownCb).toBeTypeOf('function')
      shutdownCb?.()

      await (service2 as unknown as { onStop: () => Promise<void> }).onStop()
      expect(spawnMock).toHaveBeenCalledTimes(2)
    })
  })
})
