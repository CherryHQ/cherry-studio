import type { ProgressInfo, UpdateInfo } from 'builder-util-runtime'
import { CancellationError, CancellationToken, HttpError } from 'builder-util-runtime'
import { eq } from 'drizzle-orm'
import { app, autoUpdater as nativeUpdater, net } from 'electron'
import type { Logger, NsisUpdater, UpdateCheckResult } from 'electron-updater'
import { AppUpdater, autoUpdater } from 'electron-updater'
import semver from 'semver'

import { application } from '@application'
import { appStateTable } from '@data/db/schemas/appState'
import { loggerService } from '@logger'
import { computeBackoff } from '@main/core/job/runtime/backoff'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { logFailure } from '@main/core/logger/logFailure'
import { isMac, isWin } from '@main/core/platform'
import { WindowType } from '@main/core/window/types'
import { getAppLanguage, t } from '@main/i18n'
import { regionService } from '@main/services/RegionService'
import { generateUserAgent, getClientId } from '@main/utils/systemInfo'
import type { RetryPolicy } from '@shared/data/api/schemas/jobs'
import { UpgradeChannel } from '@shared/data/preference/preferenceTypes'
import { appUpdateErrorCodes } from '@shared/ipc/errors/appUpdate'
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
  // Consecutive scheduled-check failures, drives backoff; reset on success.
  private updateCheckFailures = 0
  // Updater events do not name their check; a generation is one request, retired on cancel.
  // Only the version that check returned belongs to it (a prerelease feed may promote stable).
  private checkGeneration = 0
  private listeningGeneration = 0
  private acceptedRelease: { generation: number; version: string } | null = null
  private availableAnnouncedFor = 0
  private stagedAvailable: UpdateInfo | null = null
  private stagedDownloaded: UpdateInfo | null = null
  private stagedProgress: ProgressInfo | null = null
  // An auto download can fail before checkForUpdates returns; that failure ends its check.
  private failedGeneration = 0
  // Channel retirements; a check queued before one belongs to the retired channel.
  private retirements = 0
  // electron-updater installs whatever it cached last, so installation names the version it confirmed.
  private downloadedVersion: string | null = null
  // BaseUpdater reports install failures until its deferred handoff; Squirrel.Mac reports them on the native updater.
  private failInstall: ((error: Error) => void) | null = null
  // MacUpdater re-emits that native failure on the shared error stream, where it is not a lookup error.
  private nativeInstallError: Error | null = null
  private pendingInstall: Promise<void> | null = null
  // A failed Squirrel.Mac attempt, or a BaseUpdater launch failing after quitAndInstall returned, stays claimed
  // inside electron-updater, which then ignores later installs without an error until the app restarts.
  private installClaimed = false
  // Queued or running checks plus unsettled downloads; the read-only query must not add a feed request.
  private updaterActivity = 0
  // electron-updater returns its in-flight check promise. The next check waits
  // until that promise settles, then configures and calls checkForUpdates again.
  private updateCheckQueue: Promise<void> = Promise.resolve()
  // downloadUpdate() likewise returns the in-flight download until its finally
  // clears it. A canceled download must settle before the next check starts one.
  private pendingDownload: Promise<void> = Promise.resolve()

  protected async onInit(): Promise<void> {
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

    if (isWin) {
      ;(autoUpdater as NsisUpdater).installDirectory = application.getPath('app.install')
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
  }

  protected async onAllReady(): Promise<void> {
    application.get('PowerService').registerShutdownHandler(() => {
      autoUpdater.autoDownload = false
    })

    // Development builds skip automatic checks but still support manual checks.
    // Portable builds do not perform update checks.
    if (!app.isPackaged || this.isPortable()) {
      return
    }
    this.scheduleNextUpdateCheck(INITIAL_CHECK_DELAY_MS)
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

  private suppressUpdaterEvents(): void {
    this.checkGeneration += 1
    this.listeningGeneration = 0
    this.acceptedRelease = null
    this.clearStagedRelease()
  }

  /** Start one configured check. Events from the previous request stop matching. */
  private beginConfiguredCheck(): number {
    this.checkGeneration += 1
    this.listeningGeneration = this.checkGeneration
    this.acceptedRelease = null
    this.clearStagedRelease()
    return this.checkGeneration
  }

  private checkStillCurrent(generation: number): boolean {
    return generation === this.checkGeneration && generation === this.listeningGeneration
  }

  private trackDownload(promise: Promise<unknown> | null | undefined): void {
    if (promise == null) return
    // Cancellation and download failures are already emitted by electron-updater.
    // This chain only waits until the library drops its reused downloadPromise.
    this.updaterActivity += 1
    const settle = () => {
      this.updaterActivity -= 1
    }
    const settled = promise.then(settle, settle)
    const previous = this.pendingDownload
    this.pendingDownload = previous.then(() => settled)
  }

  private clearStagedRelease(): void {
    this.stagedAvailable = null
    this.stagedDownloaded = null
    this.stagedProgress = null
  }

  private releaseIsCurrent(info: UpdateInfo): boolean {
    return (
      this.acceptedRelease !== null &&
      this.acceptedRelease.generation === this.checkGeneration &&
      info.version === this.acceptedRelease.version
    )
  }

  private announceAvailable(info: UpdateInfo): void {
    if (!this.releaseIsCurrent(info) || this.availableAnnouncedFor === this.checkGeneration) return
    this.availableAnnouncedFor = this.checkGeneration
    logger.info('update available', info)
    const processedReleaseInfo = this.processReleaseInfo(info)
    void this.publishReleaseNotification(processedReleaseInfo)
    application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.available', processedReleaseInfo)
  }

  private announceDownloaded(info: UpdateInfo): void {
    if (!this.releaseIsCurrent(info)) return
    this.downloadedVersion = info.version
    const processedReleaseInfo = this.processReleaseInfo(info)
    application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.downloaded', processedReleaseInfo)
    logger.info('update downloaded', processedReleaseInfo)
  }

  /** Events that arrived before the check result are kept only when their version is that result. */
  private flushStagedRelease(): void {
    const available = this.stagedAvailable
    const downloaded = this.stagedDownloaded
    const progress = this.stagedProgress
    this.clearStagedRelease()
    const version = this.acceptedRelease?.version
    const stagedMatches = available?.version === version || downloaded?.version === version
    if (available) this.announceAvailable(available)
    if (stagedMatches && progress && this.acceptedRelease?.generation === this.checkGeneration) {
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.download_progress', progress)
    }
    if (downloaded) this.announceDownloaded(downloaded)
  }

  private registerAutoUpdaterListeners(): void {
    const onError = (error: Error) => {
      if (this.failInstall) {
        this.failInstall(error)
        return
      }
      if (error === this.nativeInstallError) return
      if (this.listeningGeneration === 0 || this.listeningGeneration !== this.checkGeneration) return
      if (!this.acceptedRelease) this.failedGeneration = this.checkGeneration
      logFailure(logger, 'update error', error, 'update.run', classifyUpdateFailure(error))
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.error', error)
    }
    autoUpdater.on('error', onError)
    this.registerDisposable(() => autoUpdater.removeListener('error', onError))

    const onUpdateAvailable = (releaseInfo: UpdateInfo) => {
      // The download that follows repoints electron-updater's installer before `update-downloaded`.
      if (this.downloadedVersion !== null && releaseInfo.version !== this.downloadedVersion) {
        this.downloadedVersion = null
        application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.download_revoked', undefined)
      }
      if (this.listeningGeneration === 0 || this.listeningGeneration !== this.checkGeneration) return
      if (!this.acceptedRelease) {
        this.stagedAvailable = releaseInfo
        return
      }
      this.announceAvailable(releaseInfo)
    }
    autoUpdater.on('update-available', onUpdateAvailable)
    this.registerDisposable(() => autoUpdater.removeListener('update-available', onUpdateAvailable))

    const onUpdateNotAvailable = (updateInfo: UpdateInfo) => {
      if (this.listeningGeneration === 0 || this.listeningGeneration !== this.checkGeneration) return
      if (this.acceptedRelease) return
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
      if (this.listeningGeneration === 0 || this.listeningGeneration !== this.checkGeneration) return
      if (!this.acceptedRelease) {
        this.stagedProgress = progress
        return
      }
      if (this.acceptedRelease.generation !== this.checkGeneration) return
      application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.download_progress', progress)
    }
    autoUpdater.on('download-progress', onDownloadProgress)
    this.registerDisposable(() => autoUpdater.removeListener('download-progress', onDownloadProgress))

    const onUpdateDownloaded = (releaseInfo: UpdateInfo) => {
      if (this.listeningGeneration === 0 || this.listeningGeneration !== this.checkGeneration) return
      if (!this.acceptedRelease) {
        this.stagedDownloaded = releaseInfo
        return
      }
      this.announceDownloaded(releaseInfo)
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

  /**
   * Check-only query for error details. A scheduled check does not mark the shared renderer state
   * as checking, so only main knows a running check or download already answers availability.
   */
  public async queryAvailabilityUnlessBusy(): Promise<OutputFor<'app.updater.query_availability'>> {
    return this.updaterActivity > 0 ? { status: 'busy' } : this.queryUpdateAvailability()
  }

  public async queryUpdateAvailability(): Promise<
    Exclude<OutputFor<'app.updater.query_availability'>, { status: 'busy' }>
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
    if (result.isUpdateAvailable) return { status: 'available', currentVersion, version: result.updateInfo.version }
    const { feedVersion, isCurrent } = this.resolveNotAvailableResult(result.updateInfo)
    return isCurrent || !feedVersion
      ? { status: 'current', currentVersion }
      : { status: 'withheld', currentVersion, version: feedVersion }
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
    this.retirements += 1
    this.suppressUpdaterEvents()
    this.downloadedVersion = null
    this.cancellationToken.cancel()
    this.cancellationToken = new CancellationToken()
    if (autoUpdater.autoDownload) {
      this.updateCheckResult?.cancellationToken?.cancel()
    }
    // Suppressed events include `update-cancelled`, and the write may come from a detached window.
    application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.channel_retired', undefined)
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
  private performUpdateCheck(manual: boolean) {
    const retirement = this.retirements
    this.updaterActivity += 1
    const run = this.updateCheckQueue.then(() => this.runConfiguredUpdateCheck(manual, retirement))
    const settle = () => {
      this.updaterActivity -= 1
    }
    this.updateCheckQueue = run.then(settle, settle)
    return run
  }

  private async runConfiguredUpdateCheck(manual: boolean, retirement: number) {
    void application.get('AnalyticsService').trackAppUpdate()

    if (this.isPortable()) {
      return {
        currentVersion: app.getVersion(),
        updateInfo: null
      }
    }

    await this.pendingDownload
    if (retirement !== this.retirements) {
      return { currentVersion: autoUpdater.currentVersion, updateInfo: null }
    }
    const generation = this.beginConfiguredCheck()
    // A click can queue behind a scheduled check; only its own check may answer it.
    application.get('IpcApiService').broadcastToType(WindowType.Main, 'app.updater.check_started', { manual })
    await this.configureUpdaterForCheck()
    if (!this.checkStillCurrent(generation)) {
      return { currentVersion: autoUpdater.currentVersion, updateInfo: null }
    }

    this.updateCheckResult = await autoUpdater.checkForUpdates()
    this.trackDownload(this.updateCheckResult?.downloadPromise)
    if (!this.checkStillCurrent(generation)) {
      // cancelDownload ran before this result existed, so its auto-download token
      // is still live. Cancel it here; pendingDownload already waits for settlement.
      this.updateCheckResult?.cancellationToken?.cancel()
      return { currentVersion: autoUpdater.currentVersion, updateInfo: null }
    }
    logger.info(
      `update check result: ${this.updateCheckResult?.isUpdateAvailable}, channel: ${autoUpdater.channel}, currentVersion: ${autoUpdater.currentVersion}`
    )

    const updateInfo = this.updateCheckResult?.isUpdateAvailable ? this.updateCheckResult.updateInfo : null
    if (updateInfo?.version && this.failedGeneration !== generation) {
      this.acceptedRelease = { generation, version: updateInfo.version }
      this.flushStagedRelease()
      this.announceAvailable(updateInfo)
    } else {
      this.clearStagedRelease()
    }

    if (updateInfo && !autoUpdater.autoDownload && this.checkStillCurrent(generation)) {
      // Manual download stays off the check's return path. The promise is retained
      // so the next check cannot observe electron-updater's reused download.
      logger.info('downloadUpdate manual by check for updates', this.cancellationToken)
      this.trackDownload(autoUpdater.downloadUpdate(this.cancellationToken))
    }

    return {
      currentVersion: autoUpdater.currentVersion,
      updateInfo
    }
  }

  public async checkForUpdates() {
    try {
      return await this.performUpdateCheck(true)
    } catch (error) {
      logFailure(logger, 'Failed to check for update:', error, 'update.check', classifyUpdateFailure(error))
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
        await this.performUpdateCheck(false)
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

  /**
   * @param version the release the install confirmation showed
   * @throws IpcError when that release is no longer the downloaded one, or the native installer fails
   */
  public async quitAndInstall(version: string): Promise<void> {
    if (version !== this.downloadedVersion) {
      throw new IpcError(IpcErrorCode.VALIDATION_FAILED, 'The confirmed update is no longer the downloaded one')
    }
    if (this.installClaimed) {
      throw new IpcError(
        appUpdateErrorCodes.APP_UPDATE_RESTART_REQUIRED,
        'The updater cannot install again until the app restarts'
      )
    }
    this.pendingInstall ??= this.runInstall().finally(() => {
      this.pendingInstall = null
    })
    return this.pendingInstall
  }

  /** Settles at the native `before-quit-for-update` handoff, or rejects with the installer's error before it. */
  private async runInstall(): Promise<void> {
    application.markQuitting()
    await new Promise((resolve) => setImmediate(resolve))
    let settle: (failure: Error | null) => void = () => undefined
    let returned = false
    let quitStillScheduled = false
    const handedOff = () => settle(null)
    const nativeFailed = (error: Error) => {
      this.nativeInstallError = error
      settle(error)
    }
    let failure: Error | null
    try {
      failure = await new Promise<Error | null>((resolve) => {
        settle = resolve
        nativeUpdater.once('before-quit-for-update', handedOff)
        // Prepended so the attempt claims the error before MacUpdater re-emits it.
        nativeUpdater.prependListener('error', nativeFailed)
        this.failInstall = (error) => {
          // NsisUpdater's installer launch rejects after quitAndInstall returned, which already scheduled the quit.
          quitStillScheduled = returned
          resolve(error)
        }
        autoUpdater.quitAndInstall(true, true)
        returned = true
        // MacUpdater's shared stream also carries lookup errors; Squirrel's own failures arrive natively.
        if (isMac) this.failInstall = null
      })
    } finally {
      this.failInstall = null
      this.nativeInstallError = null
      nativeUpdater.removeListener('before-quit-for-update', handedOff)
      nativeUpdater.removeListener('error', nativeFailed)
    }
    if (!failure) return
    if (quitStillScheduled) this.refuseScheduledQuit()
    if (isMac || quitStillScheduled) this.installClaimed = true
    logFailure(logger, 'update install failed', failure, 'update.install', classifyUpdateFailure(failure))
    throw new IpcError(
      this.installClaimed ? appUpdateErrorCodes.APP_UPDATE_RESTART_REQUIRED : IpcErrorCode.INTERNAL,
      'The downloaded update could not be installed'
    )
  }

  /**
   * BaseUpdater still emits `before-quit-for-update` and calls `app.quit()` on its next turn after a launch
   * failure it reported late. Hold that quit so the app stays open with the failed installation's error.
   */
  private refuseScheduledQuit(): void {
    const hold = application.preventQuit('The update installer failed to start')
    // app.quit() runs synchronously after that emit, so release the hold on the following turn.
    nativeUpdater.once('before-quit-for-update', () => setImmediate(() => hold.dispose()))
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
