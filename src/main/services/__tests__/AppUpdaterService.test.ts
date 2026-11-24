import type { UpdateInfo } from 'builder-util-runtime'
import { CancellationError, HttpError } from 'builder-util-runtime'
import type { Logger } from 'electron-updater'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { appEditionState, netFetchMock, releaseNotesCheckMock, releaseNotesUpdaterInstances, trackAppUpdateMock } =
  vi.hoisted(() => ({
    appEditionState: { current: 'global', bridge: false },
    netFetchMock: vi.fn(),
    releaseNotesCheckMock: vi.fn(),
    releaseNotesUpdaterInstances: [] as Array<{ logger: Logger | null }>,
    trackAppUpdateMock: vi.fn()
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
    return originalGet(name)
  })
  return result
})

vi.mock('@main/core/lifecycle', () => {
  class MockBaseService {}
  return {
    BaseService: MockBaseService,
    Injectable: () => (target: unknown) => target,
    ServicePhase: () => (target: unknown) => target,
    DependsOn: () => (target: unknown) => target,
    Phase: { Background: 'background', WhenReady: 'whenReady', BeforeReady: 'beforeReady' }
  }
})

vi.mock('@main/core/platform', () => ({
  isWin: false
}))

vi.mock('@main/utils/appEdition', () => ({
  getAppEdition: () => appEditionState.current
}))

vi.mock('@main/core/macElectronBridge', () => ({
  isMacElectronBridgePackage: () => appEditionState.bridge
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
    getVersion: vi.fn(() => '1.0.0'),
    getLocale: vi.fn(() => 'en-US')
  },
  net: { fetch: netFetchMock }
}))

vi.mock('electron-updater', () => {
  class MockAppUpdater {
    allowDowngrade = false
    autoDownload = true
    autoInstallOnAppQuit = true
    channel = ''
    forceDevUpdateConfig = false
    logger: Logger | null = null
    requestHeaders: Record<string, string> = {}

    constructor(public options?: unknown) {
      releaseNotesUpdaterInstances.push(this)
    }

    checkForUpdates() {
      return releaseNotesCheckMock()
    }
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
      checkForUpdates: vi.fn(),
      downloadUpdate: vi.fn(),
      quitAndInstall: vi.fn(),
      channel: '',
      allowDowngrade: false,
      disableDifferentialDownload: false,
      currentVersion: '1.0.0'
    },
    AppUpdater: MockAppUpdater,
    Logger: vi.fn(),
    NsisUpdater: vi.fn()
  }
})

import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { app, net } from 'electron'
import { autoUpdater } from 'electron-updater'

import { application } from '@application'
import { regionService } from '@main/services/RegionService'
import { UpgradeChannel } from '@shared/data/preference/preferenceTypes'
import { APP_NAME } from '@shared/utils/constants'
import { shouldReportFailure } from '@shared/utils/errorReporting'

import { AppUpdaterService, classifyUpdateFailure } from '../AppUpdaterService'

describe('AppUpdaterService', () => {
  let appUpdater: AppUpdaterService

  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.channel', UpgradeChannel.LATEST)
    vi.mocked(app.getVersion).mockReturnValue('1.0.0')
    vi.mocked(app.getLocale).mockReset().mockReturnValue('en-US')
    vi.mocked(regionService.getCountry).mockResolvedValue('US')
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue(null)
    netFetchMock.mockReset()
    appEditionState.current = 'global'
    releaseNotesCheckMock.mockReset().mockResolvedValue(null)
    releaseNotesUpdaterInstances.length = 0
    autoUpdater.requestHeaders = {}
    autoUpdater.channel = ''
    autoUpdater.allowDowngrade = false
    autoUpdater.disableDifferentialDownload = false
    appUpdater = new AppUpdaterService()
  })

  describe('upgrade release notes', () => {
    const notes = '<!--LANG:en-->Notes<!--LANG:zh-CN-->说明<!--LANG:END-->'

    it('returns only the requested upgrade range without checking or downloading another update', async () => {
      vi.mocked(app.getVersion).mockReturnValue('2.1.8')
      netFetchMock.mockResolvedValue(
        new Response(
          JSON.stringify(['2.1.8', '2.1.10', '2.1.11', '2.1.9'].map((version) => ({ version, releaseNotes: notes })))
        )
      )
      await expect(appUpdater.getUpgradeReleaseNotes('2.1.10')).resolves.toEqual({
        fromVersion: '2.1.8',
        toVersion: '2.1.10',
        historyStatus: 'available',
        releases: [
          { version: '2.1.10', releaseNotes: notes },
          { version: '2.1.9', releaseNotes: notes }
        ]
      })
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
      expect(releaseNotesCheckMock).not.toHaveBeenCalled()
    })

    it('distinguishes a failed fetch from a valid history with no matching records', async () => {
      netFetchMock.mockRejectedValueOnce(new Error('offline'))
      await expect(appUpdater.getUpgradeReleaseNotes('2.0.0')).resolves.toMatchObject({
        historyStatus: 'unavailable',
        releases: []
      })
      netFetchMock.mockResolvedValueOnce(new Response(JSON.stringify([{ version: '1.0.0', releaseNotes: notes }])))
      await expect(appUpdater.getUpgradeReleaseNotes('2.0.0')).resolves.toMatchObject({
        historyStatus: 'available',
        releases: []
      })
    })

    it.each(['1.0.0', '0.9.0', 'invalid', '2.0.0-rc.1'])(
      'rejects unsupported target %s before fetching history',
      async (target) => {
        await expect(appUpdater.getUpgradeReleaseNotes(target)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' })
        expect(netFetchMock).not.toHaveBeenCalled()
      }
    )
  })

  describe('read-only update query', () => {
    it('reports an available release without using the application updater or analytics', async () => {
      releaseNotesCheckMock.mockResolvedValue({ isUpdateAvailable: true, updateInfo: { version: '2.0.0' } })
      await expect(appUpdater.queryUpdateAvailability()).resolves.toEqual({
        status: 'available',
        currentVersion: '1.0.0',
        version: '2.0.0'
      })
      expect(releaseNotesUpdaterInstances[0]).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: false })
      expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
      expect(autoUpdater.downloadUpdate).not.toHaveBeenCalled()
      expect(trackAppUpdateMock).not.toHaveBeenCalled()
    })

    it('does not turn a failed or unsupported updater query into an up-to-date result', async () => {
      releaseNotesCheckMock.mockRejectedValueOnce(new Error('HTTP 503'))
      await expect(appUpdater.queryUpdateAvailability()).rejects.toThrow('HTTP 503')
      releaseNotesCheckMock.mockResolvedValueOnce(null)
      await expect(appUpdater.queryUpdateAvailability()).rejects.toThrow('did not produce a result')
    })
  })

  describe('updater diagnostics', () => {
    beforeEach(async () => {
      releaseNotesCheckMock.mockResolvedValue({ isUpdateAvailable: false, updateInfo: { version: '1.0.0' } })
      await appUpdater.queryUpdateAvailability()
      vi.clearAllMocks()
    })

    it.each(['warn', 'error'] as const)('preserves the original Error in %s diagnostics', (level) => {
      const error = new Error('Native updater failed')

      releaseNotesUpdaterInstances[0].logger?.[level](error)

      expect(mockMainLoggerService[level]).toHaveBeenCalledWith('Updater diagnostic', error)
      expect(mockMainLoggerService[level].mock.calls[0][1]).toBe(error)
    })

    it.each(['info', 'warn', 'error', 'debug'] as const)('keeps string %s diagnostics unchanged', (level) => {
      releaseNotesUpdaterInstances[0].logger?.[level]?.('Checking for update')

      expect(mockMainLoggerService[level]).toHaveBeenCalledWith('Checking for update')
    })

    it.each([undefined, null, 42])('keeps a non-string diagnostic in metadata (%s)', (message) => {
      releaseNotesUpdaterInstances[0].logger?.info(message)

      expect(mockMainLoggerService.info).toHaveBeenCalledWith('Updater diagnostic', { message })
    })

    it('does not coerce opaque diagnostic objects before the logger serializes them', () => {
      const message = {
        toString() {
          throw new Error('Diagnostic must not be coerced')
        }
      }

      expect(() => releaseNotesUpdaterInstances[0].logger?.warn(message)).not.toThrow()
      expect(mockMainLoggerService.warn.mock.calls[0][0]).toBe('Updater diagnostic')
      expect(mockMainLoggerService.warn.mock.calls[0][1].message).toBe(message)
    })
  })

  describe('managed update feed', () => {
    it('uses the latest channel and global region outside China', async () => {
      await (appUpdater as any).configureUpdaterForCheck()

      expect(autoUpdater.channel).toBe(UpgradeChannel.LATEST)
      expect(autoUpdater.requestHeaders).toMatchObject({
        'User-Agent': 'test-user-agent',
        'Cache-Control': 'no-cache',
        'Client-Id': 'test-client-id',
        'App-Name': APP_NAME,
        'App-Version': 'v1.0.0',
        OS: process.platform,
        'X-Edition': 'global',
        'X-Region': 'global'
      })
      expect(autoUpdater.requestHeaders).not.toHaveProperty('X-Release-Channel')
    })

    it('uses the China region for users in China', async () => {
      vi.mocked(regionService.getCountry).mockResolvedValue('CN')

      await (appUpdater as any).configureUpdaterForCheck()

      expect(autoUpdater.channel).toBe(UpgradeChannel.LATEST)
      expect(autoUpdater.requestHeaders).toMatchObject({
        'X-Region': 'cn'
      })
      expect(autoUpdater.requestHeaders).not.toHaveProperty('X-Release-Channel')
    })

    it('uses the China edition stable channel', async () => {
      appEditionState.current = 'cn'

      await (appUpdater as any).configureUpdaterForCheck()

      expect(autoUpdater.channel).toBe('latest-cn')
      expect(autoUpdater.requestHeaders).toMatchObject({
        'X-Edition': 'cn',
        'X-Region': 'global'
      })
      expect(autoUpdater.requestHeaders).not.toHaveProperty('X-Desktop-Update-Bridge')
    })

    it('checks the marked CN stable feed and preserves the preview preference', async () => {
      appEditionState.current = 'cn'
      appEditionState.bridge = true
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.enabled', true)
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.channel', UpgradeChannel.BETA)
      try {
        await appUpdater.checkForUpdates()
        expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce()
        expect(autoUpdater.channel).toBe('latest-cn')
        expect(autoUpdater.requestHeaders).toMatchObject({
          'X-Edition': 'cn',
          'X-Desktop-Update-Bridge': 'cn-macos'
        })
      } finally {
        appEditionState.bridge = false
      }
      await (appUpdater as any).configureUpdaterForCheck()
      expect(autoUpdater.channel).toBe('beta-cn')
    })

    it('keeps existing updater request headers', async () => {
      autoUpdater.requestHeaders = { Authorization: 'existing-header' }

      await (appUpdater as any).configureUpdaterForCheck()

      expect(autoUpdater.requestHeaders).toMatchObject({
        Authorization: 'existing-header',
        'X-Region': 'global'
      })
    })

    it.each([
      ['RC', UpgradeChannel.RC],
      ['Beta', UpgradeChannel.BETA]
    ])('requests the %s manifest when that test channel is enabled', async (_label, channel) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.enabled', true)
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.channel', channel)

      await (appUpdater as any).configureUpdaterForCheck()

      expect(autoUpdater.channel).toBe(channel)
    })

    it.each([
      ['RC', UpgradeChannel.RC, 'rc-cn'],
      ['Beta', UpgradeChannel.BETA, 'beta-cn']
    ])(
      'requests the China edition %s manifest when that test channel is enabled',
      async (_label, channel, expected) => {
        appEditionState.current = 'cn'
        MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.enabled', true)
        MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.channel', channel)

        await (appUpdater as any).configureUpdaterForCheck()

        expect(autoUpdater.channel).toBe(expected)
      }
    )

    it('uses the selected test channel when the installed prerelease came from another channel', async () => {
      vi.mocked(app.getVersion).mockReturnValue('2.0.0-rc.1')
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.enabled', true)
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.channel', UpgradeChannel.BETA)

      await (appUpdater as any).configureUpdaterForCheck()

      expect(autoUpdater.channel).toBe(UpgradeChannel.BETA)
    })

    it('applies the channel and request headers before checking for updates', async () => {
      vi.mocked(autoUpdater.checkForUpdates).mockImplementation(async () => {
        expect(autoUpdater.channel).toBe(UpgradeChannel.LATEST)
        expect(autoUpdater.requestHeaders).toMatchObject({
          'App-Version': 'v1.0.0',
          'X-Edition': 'global',
          'X-Region': 'global'
        })
        return null
      })

      await appUpdater.checkForUpdates()

      expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce()
    })

    it('fetches and validates release history through the managed release service', async () => {
      vi.mocked(regionService.getCountry).mockResolvedValue('CN')
      const releaseNotes = '<!--LANG:en-->Remote notes<!--LANG:zh-CN-->远端说明<!--LANG:END-->'
      const history = [{ releaseNotes, version: '1.1.0' }]
      netFetchMock.mockResolvedValue(new Response(JSON.stringify(history)))

      await expect(appUpdater.getReleaseHistory()).resolves.toEqual(history)

      expect(net.fetch).toHaveBeenCalledWith(
        'https://releases.cherry-ai.com/release-history.json',
        expect.objectContaining({
          headers: expect.objectContaining({
            'App-Version': 'v1.0.0',
            'X-Edition': 'global',
            'X-Region': 'cn'
          }),
          redirect: 'follow',
          signal: expect.any(AbortSignal)
        })
      )
    })

    it('uses the China edition channel for the latest release notes request', async () => {
      appEditionState.current = 'cn'
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.enabled', true)
      MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.channel', UpgradeChannel.RC)
      releaseNotesCheckMock.mockResolvedValue(null)

      await appUpdater.getLatestReleaseNotes()

      expect(releaseNotesUpdaterInstances).toHaveLength(1)
      expect(releaseNotesUpdaterInstances[0]).toMatchObject({
        channel: 'rc-cn',
        requestHeaders: expect.objectContaining({ 'X-Edition': 'cn' })
      })
    })

    it('merges a newer channel release with stable release history', async () => {
      const stableNotes = '<!--LANG:en-->Stable notes<!--LANG:zh-CN-->稳定版说明<!--LANG:END-->'
      const rcNotes = '<!--LANG:en-->RC notes<!--LANG:zh-CN-->测试版说明<!--LANG:END-->'
      netFetchMock.mockResolvedValue(new Response(JSON.stringify([{ releaseNotes: stableNotes, version: '1.1.0' }])))
      releaseNotesCheckMock.mockResolvedValue({
        isUpdateAvailable: true,
        updateInfo: { releaseNotes: rcNotes, version: '1.2.0-rc.1' }
      })

      await expect(appUpdater.getReleaseHistory()).resolves.toEqual([
        { releaseNotes: rcNotes, version: '1.2.0-rc.1' },
        { releaseNotes: stableNotes, version: '1.1.0' }
      ])
    })

    it('keeps newer updater notes when release history is unavailable', async () => {
      netFetchMock.mockRejectedValue(new Error('offline'))
      releaseNotesCheckMock.mockResolvedValue({
        isUpdateAvailable: true,
        updateInfo: { releaseNotes: 'New release notes', version: '1.1.0' }
      })

      await expect(appUpdater.getReleaseHistory()).resolves.toEqual([
        { releaseNotes: 'New release notes', version: '1.1.0' }
      ])
    })

    it('falls back to bundled history when the managed response is invalid', async () => {
      netFetchMock.mockResolvedValue(new Response(JSON.stringify([{ releaseNotes: 'English only', version: '1.1.0' }])))

      await expect(appUpdater.getReleaseHistory()).resolves.toBeNull()
    })

    it('falls back to bundled history when the managed request fails', async () => {
      netFetchMock.mockRejectedValue(new Error('offline'))

      await expect(appUpdater.getReleaseHistory()).resolves.toBeNull()
    })

    it('rejects release history larger than the response limit before reading it', async () => {
      const text = vi.fn()
      netFetchMock.mockResolvedValue({
        headers: new Headers({ 'content-length': String(1024 * 1024 + 1) }),
        ok: true,
        status: 200,
        text
      })

      await expect(appUpdater.getReleaseHistory()).resolves.toBeNull()
      expect(text).not.toHaveBeenCalled()
    })
  })

  describe('processReleaseInfo', () => {
    it.each([
      [null, 'zh-CN', '中文说明'],
      [null, 'zh-TW', '中文说明'],
      [null, 'en-US', 'English notes'],
      [null, 'de-DE', 'English notes'],
      ['zh-CN', 'en-US', '中文说明'],
      ['zh-TW', 'en-US', '中文说明'],
      ['en-US', 'zh-CN', 'English notes']
    ] as const)('selects notes for preference %s and system locale %s', (preference, locale, expectedNotes) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', preference)
      vi.mocked(app.getLocale).mockReturnValue(locale)
      const releaseInfo = {
        version: '1.0.0',
        files: [{ url: 'update.zip', sha512: 'file-checksum', size: 123 }],
        path: 'update.zip',
        sha512: 'release-checksum',
        releaseDate: '2026-11-13T00:00:00.000Z',
        releaseName: 'Bilingual update',
        releaseNotes: '<!--LANG:en-->English notes<!--LANG:zh-CN-->中文说明<!--LANG:END-->'
      } as UpdateInfo

      const result = (appUpdater as any).processReleaseInfo(releaseInfo)

      expect(result.releaseNotes).toBe(expectedNotes)
      expect(result).toEqual({ ...releaseInfo, releaseNotes: expectedNotes })
      expect(result).not.toBe(releaseInfo)
      expect(releaseInfo.releaseNotes).toBe('<!--LANG:en-->English notes<!--LANG:zh-CN-->中文说明<!--LANG:END-->')
    })

    it('leaves unmarked release notes unchanged', () => {
      const releaseInfo = {
        version: '1.0.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
        releaseNotes: 'Simple release notes'
      } as UpdateInfo

      expect((appUpdater as any).processReleaseInfo(releaseInfo).releaseNotes).toBe('Simple release notes')
    })

    it('leaves array release notes unchanged', () => {
      const releaseInfo = {
        version: '1.0.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
        releaseNotes: [
          { version: '1.0.0', note: 'Note 1' },
          { version: '1.0.1', note: 'Note 2' }
        ]
      } as UpdateInfo

      expect((appUpdater as any).processReleaseInfo(releaseInfo).releaseNotes).toEqual(releaseInfo.releaseNotes)
    })

    it('leaves null release notes unchanged', () => {
      const releaseInfo = {
        version: '1.0.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
        releaseNotes: null
      } as UpdateInfo

      expect((appUpdater as any).processReleaseInfo(releaseInfo).releaseNotes).toBeNull()
    })

    it('leaves marked release notes unchanged when locale lookup fails', () => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', null)
      const releaseInfo = {
        version: '1.0.0',
        files: [],
        path: 'update.zip',
        sha512: 'release-checksum',
        releaseDate: '2026-11-13T00:00:00.000Z',
        releaseNotes: '<!--LANG:en-->English notes<!--LANG:zh-CN-->中文说明<!--LANG:END-->'
      } as UpdateInfo
      const error = new Error('Locale lookup failed')
      vi.mocked(app.getLocale).mockImplementationOnce(() => {
        throw error
      })

      const result = (appUpdater as any).processReleaseInfo(releaseInfo)

      expect(result).toEqual(releaseInfo)
      expect(result).not.toBe(releaseInfo)
      expect(mockMainLoggerService.error).toHaveBeenCalledWith('Failed to localize release notes', error)
    })

    it('leaves marked release notes unchanged when language lookup fails', () => {
      const releaseInfo = {
        version: '1.0.0',
        files: [],
        path: '',
        sha512: '',
        releaseDate: new Date().toISOString(),
        releaseNotes: '<!--LANG:en-->English notes<!--LANG:zh-CN-->中文说明<!--LANG:END-->'
      } as UpdateInfo
      vi.mocked(application.get('PreferenceService').get).mockImplementationOnce(() => {
        throw new Error('Test error')
      })

      expect((appUpdater as any).processReleaseInfo(releaseInfo).releaseNotes).toBe(releaseInfo.releaseNotes)
    })
  })
})

describe('update failure classification', () => {
  it.each([
    new CancellationError(),
    new HttpError(429),
    new HttpError(503),
    Object.assign(new Error('offline'), { code: 'ENOTFOUND' })
  ])('keeps cancellation and temporary external failures local', (error) => {
    expect(shouldReportFailure(classifyUpdateFailure(error))).toBe(false)
  })
  it.each(['ERR_CHECKSUM_MISMATCH', 'ERR_UPDATER_INVALID_SIGNATURE', 'ERR_UPDATER_INVALID_VERSION'])(
    'reports invalid update artifacts: %s',
    (code) => {
      expect(classifyUpdateFailure(Object.assign(new Error('private download'), { code })).kind).toBe('reliability')
    }
  )
  it('retains broken feeds and implementation errors', () => {
    expect(shouldReportFailure(classifyUpdateFailure(new HttpError(404)))).toBe(true)
    expect(classifyUpdateFailure(new TypeError('network failed')).kind).toBe('defect')
  })
})
