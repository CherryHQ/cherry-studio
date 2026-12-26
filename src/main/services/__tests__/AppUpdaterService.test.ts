import type { UpdateInfo } from 'builder-util-runtime'
import { CancellationError, HttpError } from 'builder-util-runtime'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  loggerErrorMock,
  loggerWarnMock,
  netFetchMock,
  releaseNotesCheckMock,
  releaseNotesUpdaterInstances,
  trackAppUpdateMock
} = vi.hoisted(() => ({
  loggerErrorMock: vi.fn(),
  loggerWarnMock: vi.fn(),
  netFetchMock: vi.fn(),
  releaseNotesCheckMock: vi.fn(),
  releaseNotesUpdaterInstances: [] as Array<Record<string, unknown>>,
  trackAppUpdateMock: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      info: vi.fn(),
      error: loggerErrorMock,
      warn: loggerWarnMock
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
    return originalGet(name)
  })
  return result
})

vi.mock('@main/core/lifecycle', () => {
  class MockBaseService {
    registerDisposable = vi.fn()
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
  isWin: false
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
    logger: unknown = null
    requestHeaders: Record<string, string> = {}

    constructor(public options?: unknown) {
      releaseNotesUpdaterInstances.push(this as unknown as Record<string, unknown>)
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
import { app, net } from 'electron'
import { autoUpdater } from 'electron-updater'

import { application } from '@application'
import { WindowType } from '@main/core/window/types'
import { regionService } from '@main/services/RegionService'
import { UpgradeChannel } from '@shared/data/preference/preferenceTypes'
import { APP_NAME } from '@shared/utils/constants'
import { shouldReportFailure } from '@shared/utils/errorReporting'
import { getSentryLogContext } from '@shared/utils/sentry'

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
      expect(loggerErrorMock).toHaveBeenCalledWith('Failed to localize release notes', error)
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

function createChromiumNetError(message: string): Error {
  const error = new Error(message)
  error.stack = [
    `Error: ${message}`,
    '    at SimpleURLLoaderWrapper.<anonymous> (node:internal/electron/js2c/browser_init:4:32604)',
    '    at SimpleURLLoaderWrapper.emit (node:events:514:28)'
  ].join('\n')
  return error
}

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

  it.each([
    'net::ERR_NAME_NOT_RESOLVED',
    'net::ERR_CONNECTION_REFUSED',
    'net::ERR_CONNECTION_CLOSED',
    'net::ERR_NETWORK_CHANGED',
    'net::ERR_TIMED_OUT',
    'net::ERR_INTERNET_DISCONNECTED',
    'net::ERR_PROXY_CONNECTION_FAILED',
    'net::ERR_CERT_AUTHORITY_INVALID',
    'net::ERR_UNSAFE_PORT',
    'net::ERR_PROXY_CONNECTION_FAILED at https://releases.cherry-ai.com/latest.yml'
  ])('classifies codeless Chromium net error %s as expected environment unavailability', (message) => {
    const error = createChromiumNetError(message)
    expect('code' in error).toBe(false)
    expect('errno' in error).toBe(false)
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(['message', 'stack'])

    const failure = classifyUpdateFailure(error)
    expect(failure).toEqual({
      source: 'environment',
      kind: 'expected',
      reason: 'update_unavailable',
      outcome: 'failed'
    })
    expect(shouldReportFailure(failure)).toBe(false)
  })

  it.each([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'EACCES',
    'EPERM',
    'ENOSPC'
  ])('keeps Node error code %s as expected environment unavailability', (code) => {
    const failure = classifyUpdateFailure(Object.assign(new Error('offline'), { code }))
    expect(failure).toEqual({
      source: 'environment',
      kind: 'expected',
      reason: 'update_unavailable',
      outcome: 'failed'
    })
    expect(shouldReportFailure(failure)).toBe(false)
  })

  it.each([401, 403, 408, 429, 503])('keeps HttpError %i as expected environment unavailability', (statusCode) => {
    const failure = classifyUpdateFailure(new HttpError(statusCode))
    expect(failure).toEqual({
      source: 'environment',
      kind: 'expected',
      reason: 'update_unavailable',
      outcome: 'failed'
    })
    expect(shouldReportFailure(failure)).toBe(false)
  })

  it.each([404, 400])('keeps HttpError %i as reportable update_feed_invalid', (statusCode) => {
    const failure = classifyUpdateFailure(new HttpError(statusCode))
    expect(failure).toEqual({
      source: 'application',
      kind: 'reliability',
      reason: 'update_feed_invalid',
      outcome: 'failed'
    })
    expect(shouldReportFailure(failure)).toBe(true)
  })

  it.each(['ERR_UPDATER_INVALID_SIGNATURE', 'ERR_UPDATER_INVALID_VERSION', 'ERR_CHECKSUM_MISMATCH'])(
    'keeps updater package error %s as update_package_invalid even when message mentions net::ERR_*',
    (code) => {
      const failure = classifyUpdateFailure(Object.assign(new Error('net::ERR_CONNECTION_CLOSED'), { code }))
      expect(failure).toEqual({
        source: 'application',
        kind: 'reliability',
        reason: 'update_package_invalid',
        outcome: 'failed'
      })
      expect(shouldReportFailure(failure)).toBe(true)
    }
  )

  it.each([new CancellationError(), Object.assign(new Error('aborted'), { name: 'AbortError' })])(
    'keeps cancellation error %# as expected cancelled',
    (error) => {
      const failure = classifyUpdateFailure(error)
      expect(failure).toEqual({
        source: 'environment',
        kind: 'expected',
        reason: 'cancelled',
        outcome: 'cancelled'
      })
      expect(shouldReportFailure(failure)).toBe(false)
    }
  )

  it.each([
    new TypeError('net::ERR_CONNECTION_REFUSED'),
    new ReferenceError('net::ERR_NAME_NOT_RESOLVED'),
    new SyntaxError('net::ERR_TIMED_OUT')
  ])('keeps JS defect %s reportable even when message matches Chromium net error', (error) => {
    const failure = classifyUpdateFailure(error)
    expect(failure).toEqual({
      source: 'application',
      kind: 'defect',
      reason: 'update_failed',
      outcome: 'failed'
    })
    expect(shouldReportFailure(failure)).toBe(true)
  })

  it.each([
    new Error('unexpected failure'),
    new Error('net::ERR_INVALID_URL'),
    new Error('net::ERR_INVALID_ARGUMENT'),
    new Error('net::ERR_DISALLOWED_URL_SCHEME')
  ])('keeps unknown or config error %s reportable as application/unknown/update_failed', (error) => {
    const failure = classifyUpdateFailure(error)
    expect(failure).toEqual({
      source: 'application',
      kind: 'unknown',
      reason: 'update_failed',
      outcome: 'failed'
    })
    expect(shouldReportFailure(failure)).toBe(true)
  })
})

describe('AppUpdaterService update failure logging and reporting', () => {
  let appUpdater: AppUpdaterService

  beforeEach(() => {
    vi.clearAllMocks()
    MockMainPreferenceServiceUtils.resetMocks()
    MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.dist.test_plan.channel', UpgradeChannel.LATEST)
    vi.mocked(app.getVersion).mockReturnValue('1.0.0')
    vi.mocked(regionService.getCountry).mockResolvedValue('US')
    vi.mocked(autoUpdater.checkForUpdates).mockResolvedValue(null)
    appUpdater = new AppUpdaterService()
  })

  function getOnErrorListener(): (error: Error) => void {
    ;(appUpdater as any).registerAutoUpdaterListeners()
    const call = vi.mocked(autoUpdater.on).mock.calls.find(([event]) => event === 'error')
    if (!call) throw new Error('Expected autoUpdater error listener to be registered')
    return call[1] as (error: Error) => void
  }

  it('logs Chromium net::ERR_NAME_NOT_RESOLVED at warn, suppresses Sentry, and still broadcasts updater error', () => {
    const onError = getOnErrorListener()
    const error = createChromiumNetError('net::ERR_NAME_NOT_RESOLVED')

    onError(error)

    expect(loggerErrorMock).not.toHaveBeenCalled()
    expect(loggerWarnMock).toHaveBeenCalledOnce()
    const [message, payload] = loggerWarnMock.mock.calls[0]
    expect(message).toBe('update error')
    expect(payload).toMatchObject({
      operation: 'update.run',
      failure: {
        source: 'environment',
        kind: 'expected',
        reason: 'update_unavailable',
        outcome: 'failed'
      },
      errorName: 'OperationError',
      errorMessage: 'update_unavailable'
    })
    expect(getSentryLogContext({ module: 'AppUpdaterService', process: 'main', ...payload })).toBeUndefined()
    expect(application.get('IpcApiService').broadcastToType).toHaveBeenCalledExactlyOnceWith(
      WindowType.Main,
      'app.updater.error',
      error
    )
  })

  it('logs Chromium net::ERR_CONNECTION_CLOSED from checkForUpdates at warn and suppresses Sentry', async () => {
    vi.mocked(autoUpdater.checkForUpdates).mockRejectedValueOnce(createChromiumNetError('net::ERR_CONNECTION_CLOSED'))

    const result = await appUpdater.checkForUpdates()

    expect(result).toEqual({ currentVersion: '1.0.0', updateInfo: null })
    expect(loggerErrorMock).not.toHaveBeenCalled()
    expect(loggerWarnMock).toHaveBeenCalledOnce()
    const [message, payload] = loggerWarnMock.mock.calls[0]
    expect(message).toBe('Failed to check for update:')
    expect(payload).toMatchObject({
      operation: 'update.check',
      failure: {
        source: 'environment',
        kind: 'expected',
        reason: 'update_unavailable',
        outcome: 'failed'
      }
    })
    expect(getSentryLogContext({ module: 'AppUpdaterService', process: 'main', ...payload })).toBeUndefined()
  })

  it.each([
    ['HttpError 404', () => new HttpError(404)],
    [
      'ERR_UPDATER_INVALID_SIGNATURE',
      () => Object.assign(new Error('bad sig'), { code: 'ERR_UPDATER_INVALID_SIGNATURE' })
    ],
    ['TypeError', () => new TypeError('broken updater')]
  ])('keeps real defect %s at error level and reportable in onError and checkForUpdates', async (_label, makeError) => {
    const onError = getOnErrorListener()
    onError(makeError())

    expect(loggerWarnMock).not.toHaveBeenCalled()
    expect(loggerErrorMock).toHaveBeenCalledOnce()
    const onErrorPayload = loggerErrorMock.mock.calls[0][1]
    expect(
      getSentryLogContext({ module: 'AppUpdaterService', process: 'main', ...onErrorPayload })?.tags
    ).toMatchObject({
      'failure.source': 'application'
    })

    loggerErrorMock.mockClear()
    loggerWarnMock.mockClear()
    vi.mocked(autoUpdater.checkForUpdates).mockRejectedValueOnce(makeError())

    await appUpdater.checkForUpdates()

    expect(loggerWarnMock).not.toHaveBeenCalled()
    expect(loggerErrorMock).toHaveBeenCalledOnce()
    const checkPayload = loggerErrorMock.mock.calls[0][1]
    expect(getSentryLogContext({ module: 'AppUpdaterService', process: 'main', ...checkPayload })?.tags).toMatchObject({
      'failure.source': 'application'
    })
  })
})
