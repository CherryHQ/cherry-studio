import type { ProgressInfo, UpdateInfo } from 'builder-util-runtime'
import { CancellationError, CancellationToken, HttpError } from 'builder-util-runtime'
import { eq } from 'drizzle-orm'
import { app, net } from 'electron'
import type { Logger, UpdateCheckResult } from 'electron-updater'
import { AppUpdater, autoUpdater } from 'electron-updater'
import semver from 'semver'

import { application } from '@application'
import { appStateTable } from '@data/db/schemas/appState'
import { loggerService } from '@logger'
import { computeBackoff } from '@main/core/job/runtime/backoff'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { logFailure } from '@main/core/logger/logFailure'
import { isWin } from '@main/core/platform'
import { resolveWindowsLauncherContext } from '@main/core/preboot/windowsLauncher'
import { WindowType } from '@main/core/window/types'
import { getAppLanguage, t } from '@main/i18n'
import { regionService } from '@main/services/RegionService'
import {
  type ActiveRustStageTask,
  buildWindowsRustBundleUrl,
  buildWindowsRustManifestUrl,
  fetchWindowsRustManifest,
  getWindowsRustUpdaterConfig,
  launchWindowsRustApply,
  manifestToUpdateInfo,
  type StagedWindowsRustUpdate,
  stageWindowsRustUpdate
} from '@main/services/windowsRustUpdater'
import { generateUserAgent, getClientId } from '@main/utils/systemInfo'
import type { RetryPolicy } from '@shared/data/api/schemas/jobs'
import { UpgradeChannel } from '@shared/data/preference/preferenceTypes'
import { IpcError, IpcErrorCode } from '@shared/ipc/errors/IpcError'
import type { AppUpdaterNotAvailablePayload } from '@shared/ipc/schemas/app'
import type { OutputFor } from '@shared/ipc/types'
import type { FailureFacts } from '@shared/types/errorReporting'
import { APP_NAME } from '@shared/utils/constants'
import { isCancellation } from '@shared/utils/errorReporting'
import {
  hasMultiLanguageReleaseNotes,
  isStableReleaseVersion,
  localizeReleaseNotes,
  mergeReleaseHistory,
  parseReleaseHistory,
  type ReleaseNotesEntry
} from '@shared/utils/releaseNotes'

const logger = loggerService.withContext('AppUpdaterService')

export function classifyUpdateFailure(error: unknown): FailureFacts {
  if (error instanceof CancellationError || isCancellation(error)) {
    return { source: 'environment', kind: 'expected', reason: 'cancelled', outcome: 'cancelled' }
  }
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined
  if (error instanceof HttpError && ![401, 403, 408, 429].includes(error.statusCode) && !error.isServerError()) {
    return { source: 'application', kind: 'reliability', reason: 'update_feed_invalid', outcome: 'failed' }
  }
  if (
    error instanceof HttpError ||
    (typeof code === 'string' &&
      [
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
      ].includes(code))
  ) {
    return { source: 'environment', kind: 'expected', reason: 'update_unavailable', outcome: 'failed' }
  }
  if (typeof code === 'string' && (code.startsWith('ERR_UPDATER_') || code === 'ERR_CHECKSUM_MISMATCH')) {
    return { source: 'application', kind: 'reliability', reason: 'update_package_invalid', outcome: 'failed' }
  }
  return {
    source: 'application',
    kind:
      error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError
        ? 'defect'
        : 'unknown',
    reason: 'update_failed',
    outcome: 'failed'
  }
}

type ReleaseRegion = 'cn' | 'global'

export const RELEASE_HISTORY_URL = 'https://releases.cherry-ai.com/release-history.json'
const RELEASE_HISTORY_TIMEOUT_MS = 10_000
const RELEASE_HISTORY_MAX_BYTES = 1024 * 1024

function getUpdateHeaders(region: ReleaseRegion) {
  return {
    'User-Agent': generateUserAgent(),
    'Cache-Control': 'no-cache',
    'Client-Id': getClientId(),
    'App-Name': APP_NAME,
    'App-Version': `v${app.getVersion()}`,
    OS: process.platform,
    'X-Edition': 'global',
    'X-Region': region
  }
}

class ReleaseNotesUpdater extends AppUpdater {
  constructor() {
    super(undefined)
  }

  protected doDownloadUpdate(): Promise<string[]> {
    return Promise.reject(new Error('Release-notes updater cannot download updates'))
  }

  quitAndInstall(): never {
    throw new Error('Release-notes updater cannot install updates')
  }
}

// Auto update-check scheduling. The cadence lives in the main process (this
// service), not the renderer, so it survives window close and runs exactly
// once regardless of how many windows are open.
const AUTO_UPDATE_SCHEDULE_ID = 'app-updater:auto-check'
// Base interval between automatic checks.
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
// ± ratio of random jitter applied per cycle, so clients that launched around
// the same time don't all hit the update server on the same beat.
const CHECK_JITTER_RATIO = 0.15
// Short delay before the first check after startup, letting boot I/O settle.
const INITIAL_CHECK_DELAY_MS = 5_000
// Backoff for consecutive check failures: 5/10/20/40min, capped at 60min — always
// shorter than the normal cadence so a transient failure recovers sooner. Note
// `computeBackoff` ignores `maxAttempts`; auto-check never gives up, so it is a
// placeholder only to satisfy RetryPolicy's strictObject shape.
const CHECK_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 1,
  backoff: 'exponential',
  baseDelayMs: 5 * 60 * 1000,
  maxDelayMs: 60 * 60 * 1000
}

@Injectable('AppUpdaterService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['WindowManager', 'SchedulerService', 'NotificationService'])
export class AppUpdaterService extends BaseService {
  private readonly pendingReleaseNotifications = new Set<string>()
  private cancellationToken: CancellationToken = new CancellationToken()
  private updateCheckResult: UpdateCheckResult | null = null
  private activeRustStageTask: ActiveRustStageTask | null = null
  private stagedRustUpdate: StagedWindowsRustUpdate | null = null
  private appliedRustUpdateOnQuit = false
  private isSystemShuttingDown = false
  // Consecutive scheduled-check failures, drives backoff; reset on success.
  private updateCheckFailures = 0

  protected async onInit(): Promise<void> {
    if (!isWin) {
      autoUpdater.logger = logger as Logger
      // Packaged builds use app-update.yml generated from electron-builder.yml;
      // development uses the repository's dev-app-update.yml.
      autoUpdater.forceDevUpdateConfig = !app.isPackaged
      autoUpdater.autoDownload = application.get('PreferenceService').get('app.dist.auto_update.enabled')
      // Never auto-install on quit - user must explicitly click "Install Now"
      // Auto-install on quit can cause issues: unexpected updates on restart,
      // corruption if system shuts down during install, or app uninstall on force shutdown
      autoUpdater.autoInstallOnAppQuit = false

      this.registerAutoUpdaterListeners()
    }

    // Cancel an in-flight download when the test plan or channel changes — the
    // download targets the previously selected channel. The v2 settings UI
    // writes these preferences directly (no IPC), so react to the change here
    // rather than in a now-removed `App_SetTestPlan`/`App_SetTestChannel` handler.
    this.registerDisposable(
      application
        .get('PreferenceService')
        .subscribeMultipleChanges(['app.dist.test_plan.enabled', 'app.dist.test_plan.channel'], () =>
          this.cancelDownload()
        )
    )

    // Stop the scheduled check when this service stops (it depends on
    // SchedulerService, so SchedulerService is still alive at this point).
    this.registerDisposable(() => application.get('SchedulerService').unregister(AUTO_UPDATE_SCHEDULE_ID))
    this.registerDisposable(() => this.cancelDownload())
  }

  protected async onAllReady(): Promise<void> {
    application.get('PowerService').registerShutdownHandler(() => {
      this.isSystemShuttingDown = true
      autoUpdater.autoDownload = false
    })

    // Development builds skip automatic checks but still support manual checks.
    // Portable builds do not perform update checks.
    if (!app.isPackaged || this.isPortable()) {
      return
    }
    this.scheduleNextUpdateCheck(INITIAL_CHECK_DELAY_MS)
  }

  protected async onStop(): Promise<void> {
    this.applyStagedWindowsUpdateOnQuit()
  }

  private applyStagedWindowsUpdateOnQuit(): void {
    if (!isWin || !this.stagedRustUpdate || this.appliedRustUpdateOnQuit || this.isSystemShuttingDown) {
      return
    }
    if (!application.get('PreferenceService').get('app.dist.auto_update.enabled')) {
      return
    }
    const context = resolveWindowsLauncherContext()
    if (!context) {
      return
    }
    this.appliedRustUpdateOnQuit = true
    try {
      // Quietly flip state.json after exit so the next launch opens the new version without a popup.
      launchWindowsRustApply(this.stagedRustUpdate, context, { silent: true, noRelaunch: true })
    } catch (error) {
      logger.warn('Failed to launch silent Windows Rust update apply on quit', error as Error)
    }
  }

  private async publishReleaseNotification(releaseInfo: UpdateInfo): Promise<void> {
    if (this.pendingReleaseNotifications.has(releaseInfo.version)) return
    this.pendingReleaseNotifications.add(releaseInfo.version)
    try {
      const db = application.get('DbService').getDb()
      const key = `appUpdater:notification:${releaseInfo.version}`
      if (db.select().from(appStateTable).where(eq(appStateTable.key, key)).get()) return

      const releaseNotes =
        typeof releaseInfo.releaseNotes === 'string'
          ? releaseInfo.releaseNotes
          : (releaseInfo.releaseNotes
              ?.map(({ note }) => note)
              .filter(Boolean)
              .join('\n\n') ?? '')
      const title = t('notification.center.version_available', { version: releaseInfo.version })
      const summary = releaseNotes
        .split('\n')
        .find((line) => line.trim() && !/^\s*#/.test(line))
        ?.replace(/^\s*[-*>]\s*/, '')
        .trim()
        .slice(0, 240)
      const recorded = await application.get('NotificationService').publish(
        {
          eventKey: `release:${releaseInfo.version}`,
          category: 'official',
          kind: 'release',
          title,
          message: summary || title,
          createdAt: Date.now(),
          target: { kind: 'release', version: releaseInfo.version, releaseNotes }
        },
        { source: 'update' }
      )
      if (recorded) db.insert(appStateTable).values({ key, value: true }).onConflictDoNothing().run()
    } catch (error) {
      logger.warn('Failed to publish release notification', error as Error)
    } finally {
      this.pendingReleaseNotifications.delete(releaseInfo.version)
    }
  }

  private registerAutoUpdaterListeners(): void {
    const onError = (error: Error) => {
      logFailure(logger, 'update error', error, 'update.run', classifyUpdateFailure(error))
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.error', error)
    }
    autoUpdater.on('error', onError)
    this.registerDisposable(() => autoUpdater.removeListener('error', onError))

    const onUpdateAvailable = (releaseInfo: UpdateInfo) => {
      logger.info('update available', releaseInfo)
      const processedReleaseInfo = this.processReleaseInfo(releaseInfo)
      void this.publishReleaseNotification(processedReleaseInfo)
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.available', processedReleaseInfo)
    }
    autoUpdater.on('update-available', onUpdateAvailable)
    this.registerDisposable(() => autoUpdater.removeListener('update-available', onUpdateAvailable))

    const onUpdateNotAvailable = (updateInfo: UpdateInfo) => {
      const result = this.resolveNotAvailableResult(updateInfo)
      if (!result.isCurrent) {
        logger.warn(
          `managed feed target ${result.feedVersion} differs from installed ${result.currentVersion} (channel: ${autoUpdater.channel}) — treating as withheld, not current`
        )
      }
      const payload: AppUpdaterNotAvailablePayload = { isCurrent: result.isCurrent }
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.not_available', payload)
    }
    autoUpdater.on('update-not-available', onUpdateNotAvailable)
    this.registerDisposable(() => autoUpdater.removeListener('update-not-available', onUpdateNotAvailable))

    const onDownloadProgress = (progress: ProgressInfo) => {
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.download_progress', progress)
    }
    autoUpdater.on('download-progress', onDownloadProgress)
    this.registerDisposable(() => autoUpdater.removeListener('download-progress', onDownloadProgress))

    const onUpdateDownloaded = (releaseInfo: UpdateInfo) => {
      const processedReleaseInfo = this.processReleaseInfo(releaseInfo)
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.downloaded', processedReleaseInfo)
      logger.info('update downloaded', processedReleaseInfo)
    }
    autoUpdater.on('update-downloaded', onUpdateDownloaded)
    this.registerDisposable(() => autoUpdater.removeListener('update-downloaded', onUpdateDownloaded))
  }

  private async getUpdateRequest() {
    const currentVersion = app.getVersion()
    const testPlan = application.get('PreferenceService').get('app.dist.test_plan.enabled')
    const updateChannel = testPlan
      ? application.get('PreferenceService').get('app.dist.test_plan.channel') || UpgradeChannel.RC
      : UpgradeChannel.LATEST

    const ipCountry = await regionService.getCountry()
    const region: ReleaseRegion = ipCountry.toLowerCase() === 'cn' ? 'cn' : 'global'
    const updateHeaders = getUpdateHeaders(region)
    return { currentVersion, ipCountry, region, testPlan, updateChannel, updateHeaders }
  }

  private async configureUpdaterForCheck() {
    const { currentVersion, ipCountry, region, testPlan, updateChannel, updateHeaders } = await this.getUpdateRequest()

    autoUpdater.requestHeaders = {
      ...autoUpdater.requestHeaders,
      ...updateHeaders
    }

    logger.info(
      `Using managed update feed for version ${currentVersion}, testPlan: ${testPlan}, channel: ${updateChannel}, region: ${region} (IP country: ${ipCountry})`
    )
    autoUpdater.channel = updateChannel

    // disable downgrade after change the channel
    autoUpdater.allowDowngrade = false
    // The updater falls back to a full download when blockmaps or the cached base are unavailable.
    autoUpdater.disableDifferentialDownload = false
  }

  private async fetchReleaseHistory(): Promise<ReleaseNotesEntry[] | null> {
    try {
      const { updateHeaders } = await this.getUpdateRequest()
      const response = await net.fetch(RELEASE_HISTORY_URL, {
        headers: updateHeaders,
        redirect: 'follow',
        signal: AbortSignal.timeout(RELEASE_HISTORY_TIMEOUT_MS)
      })

      if (!response.ok) {
        throw new Error(`Release history request failed with HTTP ${response.status}`)
      }

      const contentLength = Number(response.headers.get('content-length'))
      if (Number.isFinite(contentLength) && contentLength > RELEASE_HISTORY_MAX_BYTES) {
        throw new Error('Release history response exceeds the size limit')
      }

      const source = await response.text()
      if (Buffer.byteLength(source, 'utf8') > RELEASE_HISTORY_MAX_BYTES) {
        throw new Error('Release history response exceeds the size limit')
      }

      return parseReleaseHistory(source)
    } catch (error) {
      logger.warn('Failed to fetch release history', error as Error)
      return null
    }
  }

  public async queryUpdateAvailability(): Promise<
    | { status: 'unsupported' }
    | { status: 'current'; currentVersion: string }
    | { status: 'available'; currentVersion: string; version: string }
  > {
    if (this.isPortable()) return { status: 'unsupported' }
    const { currentVersion, updateChannel, updateHeaders } = await this.getUpdateRequest()
    const updater = new ReleaseNotesUpdater()
    updater.logger = logger as Logger
    updater.forceDevUpdateConfig = !app.isPackaged
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = false
    updater.requestHeaders = updateHeaders
    updater.channel = updateChannel
    updater.allowDowngrade = false
    const result = await updater.checkForUpdates()
    if (!result) throw new Error('Update query did not produce a result')
    return result.isUpdateAvailable
      ? { status: 'available', currentVersion, version: result.updateInfo.version }
      : { status: 'current', currentVersion }
  }

  public async getLatestReleaseNotes(): Promise<ReleaseNotesEntry | null> {
    try {
      const { updateChannel, updateHeaders } = await this.getUpdateRequest()
      const updater = new ReleaseNotesUpdater()
      updater.logger = logger as Logger
      updater.forceDevUpdateConfig = !app.isPackaged
      updater.autoDownload = false
      updater.autoInstallOnAppQuit = false
      updater.requestHeaders = updateHeaders
      updater.channel = updateChannel
      updater.allowDowngrade = false

      const result = await updater.checkForUpdates()
      if (!result?.isUpdateAvailable) {
        return null
      }

      const releaseNotes = result.updateInfo.releaseNotes
      if (typeof releaseNotes !== 'string' || !releaseNotes.trim()) {
        return null
      }

      return { releaseNotes, version: result.updateInfo.version }
    } catch (error) {
      logger.warn('Failed to fetch latest release notes', error as Error)
      return null
    }
  }

  public async getReleaseHistory(): Promise<ReleaseNotesEntry[] | null> {
    const [history, latestRelease] = await Promise.all([this.fetchReleaseHistory(), this.getLatestReleaseNotes()])

    if (!history) {
      return latestRelease ? [latestRelease] : null
    }

    return latestRelease ? mergeReleaseHistory([latestRelease], history) : history
  }

  public async getUpgradeReleaseNotes(targetVersion: string): Promise<OutputFor<'app.updater.upgrade_notes.get'>> {
    const fromVersion = app.getVersion()
    if (
      !isStableReleaseVersion(fromVersion) ||
      !isStableReleaseVersion(targetVersion) ||
      !semver.gt(targetVersion, fromVersion)
    ) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'Expected a stable upgrade range')
    }
    const history = await this.fetchReleaseHistory()
    return {
      fromVersion,
      toVersion: targetVersion,
      historyStatus: history ? 'available' : 'unavailable',
      releases: (history ?? [])
        .filter(({ version }) => semver.gt(version, fromVersion) && semver.lte(version, targetVersion))
        .sort((left, right) => semver.rcompare(left.version, right.version))
    }
  }

  public cancelDownload() {
    this.cancellationToken.cancel()
    this.cancellationToken = new CancellationToken()
    this.activeRustStageTask?.cancel()
    this.activeRustStageTask = null
    if (autoUpdater.autoDownload) {
      this.updateCheckResult?.cancellationToken?.cancel()
    }
  }

  private async performWindowsRustUpdateCheck(): Promise<{
    currentVersion: string
    updateInfo: UpdateInfo | null
  }> {
    const config = getWindowsRustUpdaterConfig()
    if (!config) {
      throw Object.assign(
        new Error(
          'Windows Rust updater is not configured (missing stub launcher, updater.exe, or manifest public key)'
        ),
        { code: 'ERR_UPDATER_RUST_UNAVAILABLE' }
      )
    }

    const { currentVersion, updateChannel, updateHeaders } = await this.getUpdateRequest()
    const manifestUrl = buildWindowsRustManifestUrl(config.feedBase, updateChannel)
    const manifest = await fetchWindowsRustManifest(manifestUrl, updateHeaders)

    const bundleUrl = buildWindowsRustBundleUrl(config.feedBase, manifest.bundle.filename)
    const updateInfo = manifestToUpdateInfo(manifest, bundleUrl)

    const isUpdateAvailable = (() => {
      try {
        return semver.gt(manifest.version, currentVersion)
      } catch {
        return false
      }
    })()

    if (!isUpdateAvailable) {
      const result = this.resolveNotAvailableResult(updateInfo)
      if (!result.isCurrent) {
        logger.warn(
          `Windows Rust feed target ${result.feedVersion} differs from installed ${result.currentVersion} (channel: ${updateChannel}) — treating as withheld, not current`
        )
      }
      const payload: AppUpdaterNotAvailablePayload = { isCurrent: result.isCurrent }
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.not_available', payload)
      return { currentVersion, updateInfo: null }
    }

    const processedReleaseInfo = this.processReleaseInfo(updateInfo)
    logger.info('Windows Rust update available', { version: processedReleaseInfo.version, channel: updateChannel })
    void this.publishReleaseNotification(processedReleaseInfo)
    application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.available', processedReleaseInfo)

    if (this.stagedRustUpdate?.version === manifest.version) {
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.downloaded', processedReleaseInfo)
      return { currentVersion, updateInfo: processedReleaseInfo }
    }

    this.activeRustStageTask?.cancel()
    const stageTask = stageWindowsRustUpdate({
      config,
      manifest,
      bundleUrl,
      updateInfo: processedReleaseInfo,
      onProgress: (progress) => {
        application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.download_progress', progress)
      }
    })
    this.activeRustStageTask = stageTask

    void stageTask.promise
      .then((staged) => {
        if (this.activeRustStageTask === stageTask) {
          this.activeRustStageTask = null
        }
        this.stagedRustUpdate = staged
        this.appliedRustUpdateOnQuit = false
        application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.downloaded', staged.updateInfo)
        logger.info('Windows Rust update staged', { version: staged.version })
      })
      .catch((error: Error) => {
        if (this.activeRustStageTask === stageTask) {
          this.activeRustStageTask = null
        }
        logFailure(logger, 'Windows Rust update stage error', error, 'update.run', classifyUpdateFailure(error))
        application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.error', error)
      })

    return { currentVersion, updateInfo: processedReleaseInfo }
  }

  private isPortable(): boolean {
    return isWin && 'PORTABLE_EXECUTABLE_DIR' in process.env
  }

  /**
   * Throwing core of the update check: updater setup → check → (manual) download
   * trigger. A check/network failure REJECTS so callers that need a failure
   * signal — the scheduler's backoff — can observe it. The public IPC entry
   * `checkForUpdates()` wraps this and swallows the error to preserve its
   * event-driven contract: errors reach the renderer via the `UpdateError`
   * broadcast (see `registerAutoUpdaterListeners`), not the return value.
   */
  private async performUpdateCheck() {
    void application.get('AnalyticsService').trackAppUpdate()

    if (this.isPortable()) {
      return {
        currentVersion: app.getVersion(),
        updateInfo: null
      }
    }

    if (isWin) {
      return await this.performWindowsRustUpdateCheck()
    }

    await this.configureUpdaterForCheck()

    this.updateCheckResult = await autoUpdater.checkForUpdates()
    logger.info(
      `update check result: ${this.updateCheckResult?.isUpdateAvailable}, channel: ${autoUpdater.channel}, currentVersion: ${autoUpdater.currentVersion}`
    )

    if (this.updateCheckResult?.isUpdateAvailable && !autoUpdater.autoDownload) {
      // 如果 autoDownload 为 false，则需要再调用下面的函数触发下
      // do not use await, because it will block the return of this function
      logger.info('downloadUpdate manual by check for updates', this.cancellationToken)
      void autoUpdater.downloadUpdate(this.cancellationToken)
    }

    return {
      currentVersion: autoUpdater.currentVersion,
      updateInfo: this.updateCheckResult?.isUpdateAvailable ? this.updateCheckResult?.updateInfo : null
    }
  }

  public async checkForUpdates() {
    try {
      return await this.performUpdateCheck()
    } catch (error) {
      logFailure(logger, 'Failed to check for update:', error, 'update.check', classifyUpdateFailure(error))
      if (isWin) {
        const err = error instanceof Error ? error : new Error(String(error))
        application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.error', err)
      }
      return {
        currentVersion: app.getVersion(),
        updateInfo: null
      }
    }
  }

  /**
   * Arm the next automatic check on SchedulerService as a one-shot `delayMs`
   * from now. Re-registering the same id replaces the prior timer, so the
   * callback re-arming itself with a freshly computed delay (jitter on success,
   * backoff on failure) forms the recurring loop. The returned Disposable is
   * discarded; cleanup is the single `unregister` registered in `onInit`.
   */
  private scheduleNextUpdateCheck(delayMs: number): void {
    application
      .get('SchedulerService')
      .registerSchedule(AUTO_UPDATE_SCHEDULE_ID, { kind: 'once', at: Date.now() + delayMs }, () =>
        this.runScheduledUpdateCheck()
      )
  }

  private async runScheduledUpdateCheck(): Promise<void> {
    try {
      // Gate per tick rather than subscribing to the preference: when disabled
      // the loop keeps ticking (harmless no-op) and resumes automatically once
      // re-enabled. Only the detection failure of `performUpdateCheck` drives
      // backoff — the manual download trigger is fire-and-forget and surfaces
      // its own errors via the `UpdateError` event.
      if (application.get('PreferenceService').get('app.dist.auto_update.enabled')) {
        await this.performUpdateCheck()
      }
      this.updateCheckFailures = 0
      this.scheduleNextUpdateCheck(this.nextUpdateCheckDelayMs())
    } catch {
      this.updateCheckFailures++
      const backoffMs = computeBackoff(CHECK_RETRY_POLICY, this.updateCheckFailures)
      logger.warn(`scheduled update check failed, backing off for ${backoffMs}ms`)
      this.scheduleNextUpdateCheck(backoffMs)
    }
  }

  private nextUpdateCheckDelayMs(): number {
    return Math.round(CHECK_INTERVAL_MS * (1 + (Math.random() * 2 - 1) * CHECK_JITTER_RATIO))
  }

  public quitAndInstall() {
    if (isWin) {
      const staged = this.stagedRustUpdate
      const context = resolveWindowsLauncherContext()
      if (!staged || !context) {
        logger.warn('Ignoring quitAndInstall on Windows: no staged Rust update is ready')
        return
      }
      this.appliedRustUpdateOnQuit = true
      application.markQuitting()
      setImmediate(() => {
        launchWindowsRustApply(staged, context)
        application.quit()
      })
      return
    }
    application.markQuitting()
    setImmediate(() => autoUpdater.quitAndInstall(true, true))
  }

  /**
   * Feed/install mismatch means withheld (withdrawn/stale/staged). A prerelease install stays
   * current against an older (e.g. stable) feed, but not when the feed advertises a newer version.
   * Unparseable versions stay current.
   */
  private resolveNotAvailableResult(updateInfo: UpdateInfo | null | undefined): {
    currentVersion: string
    feedVersion: string | null
    isCurrent: boolean
  } {
    const currentVersion = app.getVersion()
    const feedVersion = updateInfo?.version || null
    let isCurrent = true
    if (feedVersion) {
      try {
        isCurrent =
          semver.eq(feedVersion, currentVersion) ||
          (semver.prerelease(currentVersion) !== null && !semver.gt(feedVersion, currentVersion))
      } catch {
        // Unparseable versions fail closed to current.
      }
    }
    return { currentVersion, feedVersion, isCurrent }
  }

  /**
   * Process release info to handle multi-language release notes
   * @param releaseInfo - Original release info from updater
   * @returns Processed release info with localized release notes
   */
  private processReleaseInfo(releaseInfo: UpdateInfo): UpdateInfo {
    const processedInfo = { ...releaseInfo }

    // Handle multi-language release notes in string format
    if (releaseInfo.releaseNotes && typeof releaseInfo.releaseNotes === 'string') {
      if (hasMultiLanguageReleaseNotes(releaseInfo.releaseNotes)) {
        try {
          const language = getAppLanguage()
          processedInfo.releaseNotes = localizeReleaseNotes(releaseInfo.releaseNotes, language)
        } catch (error) {
          logger.error('Failed to localize release notes', error as Error)
        }
      }
    }

    return processedInfo
  }
}
