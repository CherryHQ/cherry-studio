import path from 'node:path'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { logFailure } from '@main/core/logger/logFailure'
import { WindowType } from '@main/core/window/types'
import { publishBackupResult } from '@main/services/backupNotifications'
import { isSameOrInside } from '@main/utils/file'
import { hasWritePermission, untildify } from '@main/utils/legacyFile'
import type { UnifiedPreferenceKeyType } from '@shared/data/preference/preferenceTypes'
import {
  AUTO_BACKUP_TYPES,
  BACKUP_WEBDAV_TOO_LARGE_ERROR_CODE,
  type AutoBackupEvent,
  type AutoBackupEventInput,
  type AutoBackupSnapshot,
  type AutoBackupType,
  type S3Config,
  type WebDavConfig
} from '@shared/types/backup'
import { NUTSTORE_HOST } from '@shared/utils/nutstore'

import {
  BackupActiveWritersError,
  BackupOperationBusyError,
  classifyBackupFailure,
  legacyBackupManager
} from './LegacyBackupManager'
import { decryptToken } from './nutstore/NutstoreService'

const logger = loggerService.withContext('AutoBackupService')

const SCHEDULE_ID_PREFIX = 'auto-backup:'
const LAST_ATTEMPT_TIMES_KEY = 'backup.auto_sync.last_attempt_times'
const FIRST_INTERVAL_STARTS_KEY = 'backup.auto_sync.first_interval_starts'
const MAX_ATTEMPTS = 4
const INITIAL_DELAY_MS = 1_000
const STARTUP_GRACE_PERIOD_MS = 60_000
const ACTIVE_WRITERS_POLL_MS = 30_000
const ANCHOR_SEARCH_DAYS = 7
// Bound how long a pending anchored one-shot sleeps before checking for a runtime timezone change.
const ANCHORED_RECHECK_MS = 15 * 60_000

const WATCHED_PREFERENCES: Record<AutoBackupType, UnifiedPreferenceKeyType[]> = {
  webdav: [
    'data.backup.webdav.auto_sync',
    'data.backup.webdav.host',
    'data.backup.webdav.sync_interval',
    'data.backup.webdav.sync_start'
  ],
  s3: [
    'data.backup.s3.auto_sync',
    'data.backup.s3.endpoint',
    'data.backup.s3.region',
    'data.backup.s3.bucket',
    'data.backup.s3.access_key_id',
    'data.backup.s3.secret_access_key',
    'data.backup.s3.sync_interval',
    'data.backup.s3.sync_start'
  ],
  local: [
    'data.backup.local.auto_sync',
    'data.backup.local.dir',
    'data.backup.local.sync_interval',
    'data.backup.local.sync_start'
  ],
  nutstore: [
    'data.backup.nutstore.auto_sync',
    'data.backup.nutstore.token',
    'data.backup.nutstore.sync_interval',
    'data.backup.nutstore.sync_start'
  ]
}

type ScheduleMode = 'immediate' | 'startup' | 'fromLastSyncTime' | 'fromNow'

interface ScheduleState {
  generation: number
  lastSyncTime: number | null
  retryCount: number
  running: boolean
}

interface ScheduleSettings {
  enabled: boolean
  intervalMs: number
  intervalMinutes: number
  /** Minutes after local midnight (0–1439) anchoring the backup grid; null uses plain intervals. */
  startMinute: number | null
}

interface AnchoredTarget {
  scheduledAt: number
  /** Timestamp when this one-shot was armed; destination slots crossed in (armedAt, now] run overdue. */
  armedAt: number
  /** IANA timezone name when armed so zone switches are detected even across equal UTC offsets. */
  timeZone: string
  year: number
  month: number
  day: number
  hours: number
  minutes: number
}

function normalizeStartMinute(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= 1440) {
    return null
  }
  return value
}

function buildLocalWallSlot(year: number, month: number, day: number, minuteOfDay: number): number | null {
  const hours = Math.floor(minuteOfDay / 60)
  const minutes = minuteOfDay % 60
  const slot = new Date(year, month, day, hours, minutes, 0, 0)
  // A spring-forward DST gap shifts nonexistent wall-clock times forward; skip those off-grid instants.
  if (
    slot.getFullYear() !== year ||
    slot.getMonth() !== month ||
    slot.getDate() !== day ||
    slot.getHours() !== hours ||
    slot.getMinutes() !== minutes
  ) {
    return null
  }
  return slot.getTime()
}

/**
 * Compute the next local wall-clock timestamp on the anchor grid (`startMinute + N * intervalMinutes`).
 *
 * Slots are built in local wall-clock time so daily schedules preserve their clock reading across
 * DST transitions, and missed slots never shift subsequent runs off the grid.
 */
export function nextAnchoredRun(
  from: number,
  startMinute: number,
  intervalMinutes: number,
  lastSyncTime?: number | null
): number {
  const normalizedStart = normalizeStartMinute(startMinute)
  if (normalizedStart === null || !Number.isFinite(intervalMinutes) || intervalMinutes <= 0) {
    return from + Math.max(INITIAL_DELAY_MS, Number.isFinite(intervalMinutes) ? intervalMinutes * 60_000 : 0)
  }

  const now = new Date(from)
  if (intervalMinutes > 1440) {
    const stepDays = Math.max(1, Math.round(intervalMinutes / 1440))
    let startOffsetDays = 0
    if (lastSyncTime != null && lastSyncTime <= from) {
      const last = new Date(lastSyncTime)
      const lastDayUtc = Date.UTC(last.getFullYear(), last.getMonth(), last.getDate())
      const nowDayUtc = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
      const elapsedDays = Math.floor((nowDayUtc - lastDayUtc) / 86_400_000)
      if (elapsedDays < stepDays) {
        startOffsetDays = stepDays - elapsedDays
      }
    }
    for (let dayOffset = startOffsetDays; dayOffset < startOffsetDays + ANCHOR_SEARCH_DAYS; dayOffset++) {
      const candidateDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset)
      const ts = buildLocalWallSlot(
        candidateDay.getFullYear(),
        candidateDay.getMonth(),
        candidateDay.getDate(),
        normalizedStart
      )
      if (ts !== null && ts > from) return ts
    }
    return from + intervalMinutes * 60_000
  }

  const firstSlotMinute = normalizedStart % intervalMinutes
  for (let dayOffset = 0; dayOffset < ANCHOR_SEARCH_DAYS; dayOffset++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset)
    for (let minute = firstSlotMinute; minute < 1440; minute += intervalMinutes) {
      const ts = buildLocalWallSlot(day.getFullYear(), day.getMonth(), day.getDate(), minute)
      if (ts !== null && ts > from) return ts
    }
  }
  return from + intervalMinutes * 60_000
}

const createScheduleState = (): ScheduleState => ({
  generation: 0,
  lastSyncTime: null,
  retryCount: 0,
  running: false
})

@Injectable('AutoBackupService')
@ServicePhase(Phase.WhenReady)
@DependsOn([
  'VaultService',
  'SchedulerService',
  'WindowManager',
  'ChannelManager',
  'AiStreamManager',
  'AgentSessionRuntimeService',
  'JobManager',
  'NotificationService',
  'PowerService'
])
export class AutoBackupService extends BaseService {
  private active = false
  private activeRun: Promise<void> | null = null
  private activeRunType: AutoBackupType | null = null
  private activeAbortController: AbortController | null = null
  private nextEventId = 0
  private readonly pendingNotifications = new Map<AutoBackupType, AutoBackupEvent>()
  private readonly pendingRuns = new Map<AutoBackupType, number>()
  private readonly schedules: Record<AutoBackupType, ScheduleState> = {
    webdav: createScheduleState(),
    s3: createScheduleState(),
    local: createScheduleState(),
    nutstore: createScheduleState()
  }
  private readonly anchoredTargets = new Map<AutoBackupType, AnchoredTarget>()

  private readonly handleSystemResume = (): void => {
    if (!this.active) return
    for (const type of AUTO_BACKUP_TYPES) {
      if (!this.anchoredTargets.has(type)) continue
      void this.handleScheduledBackup(type, this.schedules[type].generation)
    }
  }

  protected override onInit(): void {
    const lastAttemptTimes = application.get('CacheService').getPersist(LAST_ATTEMPT_TIMES_KEY)
    for (const type of AUTO_BACKUP_TYPES) {
      this.schedules[type].lastSyncTime = lastAttemptTimes[type]
    }

    const preferenceService = application.get('PreferenceService')
    this.registerDisposable(
      preferenceService.subscribeMultipleChanges(Object.values(WATCHED_PREFERENCES).flat(), (key) => {
        const type = AUTO_BACKUP_TYPES.find((candidate) => WATCHED_PREFERENCES[candidate].includes(key))
        if (type) {
          this.restartSchedule(type, key === 'data.backup.local.dir' ? 'immediate' : 'fromLastSyncTime')
        }
      })
    )
    this.registerDisposable(application.get('PowerService').onResume(this.handleSystemResume))
    this.registerDisposable(() => this.unregisterAllSchedules())
  }

  protected override onReady(): void {
    this.active = true
    for (const type of AUTO_BACKUP_TYPES) {
      this.restartSchedule(type, 'startup')
    }
  }

  protected override async onStop(): Promise<void> {
    this.active = false
    this.unregisterAllSchedules()
    this.pendingRuns.clear()
    this.activeAbortController?.abort(new DOMException('Automatic backup service stopped.', 'AbortError'))
    for (const type of AUTO_BACKUP_TYPES) {
      this.schedules[type].generation++
      this.schedules[type].running = false
      this.schedules[type].retryCount = 0
    }
    await this.activeRun
  }

  getStateSnapshot(): AutoBackupSnapshot {
    return {
      pendingNotifications: [...this.pendingNotifications.values()]
    }
  }

  acknowledgeNotification(type: AutoBackupType, id: number): void {
    if (this.pendingNotifications.get(type)?.id === id) {
      this.pendingNotifications.delete(type)
    }
  }

  recordManualBackupCompletion(type: AutoBackupType): void {
    this.recordLastAttemptTime(type, Date.now())
    if (this.active) this.restartSchedule(type, 'fromLastSyncTime')
  }

  private recordLastAttemptTime(type: AutoBackupType, timestamp: number): void {
    this.schedules[type].lastSyncTime = timestamp
    const cacheService = application.get('CacheService')
    cacheService.setPersist(LAST_ATTEMPT_TIMES_KEY, {
      ...cacheService.getPersist(LAST_ATTEMPT_TIMES_KEY),
      [type]: timestamp
    })
  }

  private firstIntervalStart(type: AutoBackupType, mode: ScheduleMode): number {
    const cache = application.get('CacheService')
    const starts = cache.getPersist(FIRST_INTERVAL_STARTS_KEY)
    const start = starts[type]
    const now = Date.now()
    // Resume on launch, but give a newly configured schedule its full first interval.
    if (mode === 'startup' && typeof start === 'number' && start <= now) return start

    cache.setPersist(FIRST_INTERVAL_STARTS_KEY, { ...starts, [type]: now })
    return now
  }

  private restartSchedule(type: AutoBackupType, mode: ScheduleMode): void {
    const state = this.schedules[type]
    state.generation++
    state.retryCount = 0
    this.unregisterSchedule(type)
    this.pendingRuns.delete(type)

    if (this.activeRunType === type) {
      this.activeAbortController?.abort(new DOMException('Automatic backup schedule changed.', 'AbortError'))
    }

    if (state.running && this.activeRunType !== type) {
      state.running = false
      this.emit({ type, status: 'stopped' })
    }

    this.scheduleNext(type, mode, state.generation)
  }

  private scheduleNext(type: AutoBackupType, mode: ScheduleMode, generation: number, delayOverride?: number): void {
    if (!this.isCurrent(type, generation)) return
    if (this.isBackupBlocked()) {
      logger.warn('Automatic backup skipped because credential vault is unavailable', { type })
      return
    }

    this.unregisterSchedule(type)
    const settings = this.getScheduleSettings(type)
    if (!settings.enabled || settings.intervalMs <= 0) {
      logger.debug('Automatic backup is disabled or incomplete', { type })
      return
    }

    let delay = delayOverride ?? INITIAL_DELAY_MS
    const useAnchor = delayOverride === undefined && mode !== 'immediate' && settings.startMinute !== null
    if (useAnchor && settings.startMinute !== null) {
      const now = Date.now()
      const lastSyncTime = this.schedules[type].lastSyncTime
      let targetAt = nextAnchoredRun(now, settings.startMinute, settings.intervalMinutes, lastSyncTime)
      if (mode === 'startup') {
        const earliest = now + STARTUP_GRACE_PERIOD_MS
        if (targetAt < earliest) {
          // Keep the first post-startup run on the anchor grid instead of firing off-grid at grace expiry.
          targetAt = nextAnchoredRun(earliest, settings.startMinute, settings.intervalMinutes, lastSyncTime)
        }
      }
      this.armAnchoredSchedule(type, generation, targetAt)
      logger.debug('Automatic backup scheduled', { type, delayMs: Math.min(targetAt - now, ANCHORED_RECHECK_MS) })
      return
    }

    if (delayOverride === undefined && mode === 'fromNow') {
      delay = settings.intervalMs
    } else if (delayOverride === undefined && (mode === 'startup' || mode === 'fromLastSyncTime')) {
      const start = this.schedules[type].lastSyncTime ?? this.firstIntervalStart(type, mode)
      delay = Math.max(INITIAL_DELAY_MS, start + settings.intervalMs - Date.now())
      if (mode === 'startup') {
        delay = Math.max(STARTUP_GRACE_PERIOD_MS, delay)
      }
    }

    this.anchoredTargets.delete(type)
    application
      .get('SchedulerService')
      .registerSchedule(this.scheduleId(type), { kind: 'once', at: Date.now() + delay }, () =>
        this.handleScheduledBackup(type, generation)
      )
    logger.debug('Automatic backup scheduled', { type, delayMs: delay })
  }

  private armAnchoredSchedule(type: AutoBackupType, generation: number, at: number): void {
    const now = Date.now()
    const target = new Date(at)
    this.anchoredTargets.set(type, {
      scheduledAt: at,
      armedAt: now,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      year: target.getFullYear(),
      month: target.getMonth(),
      day: target.getDate(),
      hours: target.getHours(),
      minutes: target.getMinutes()
    })
    const wakeAt = Math.min(at, now + ANCHORED_RECHECK_MS)
    application
      .get('SchedulerService')
      .registerSchedule(this.scheduleId(type), { kind: 'once', at: wakeAt }, () =>
        this.handleScheduledBackup(type, generation)
      )
  }

  /**
   * Re-evaluate an armed wall-clock target against the current local clock and timezone.
   * Returns `true` when the backup should execute now, or `false` after re-arming.
   */
  private reconcileAnchoredTarget(type: AutoBackupType, generation: number): boolean {
    const target = this.anchoredTargets.get(type)
    if (!target) return true
    this.anchoredTargets.delete(type)

    const settings = this.getScheduleSettings(type)
    const startMinute = settings.startMinute
    const anchored = settings.enabled && settings.intervalMinutes > 0 && startMinute !== null
    const now = Date.now()
    const currentZone = Intl.DateTimeFormat().resolvedOptions().timeZone

    if (currentZone === target.timeZone) {
      const recomputed = buildLocalWallSlot(target.year, target.month, target.day, target.hours * 60 + target.minutes)
      if (recomputed !== null && recomputed <= now) return true
      if (anchored) {
        const nextAt =
          recomputed !== null && recomputed > now
            ? recomputed
            : nextAnchoredRun(now, startMinute, settings.intervalMinutes, this.schedules[type].lastSyncTime)
        this.armAnchoredSchedule(type, generation, nextAt)
      }
      return false
    }

    // Timezone changed: only run now if a destination-zone grid slot fell strictly inside (armedAt, now].
    if (!anchored || startMinute === null) return true
    const lastSyncTime = this.schedules[type].lastSyncTime
    if (nextAnchoredRun(target.armedAt, startMinute, settings.intervalMinutes, lastSyncTime) <= now) {
      return true
    }
    const nextAt = nextAnchoredRun(now, startMinute, settings.intervalMinutes, lastSyncTime)
    if (nextAt <= now) return true
    this.armAnchoredSchedule(type, generation, nextAt)
    return false
  }

  private async handleScheduledBackup(type: AutoBackupType, generation: number): Promise<void> {
    if (!this.isEnabled(type, generation)) return
    if (!this.reconcileAnchoredTarget(type, generation)) return
    // Clear any pending recheck timer before executing so resume + timer cannot double-queue.
    application.get('SchedulerService').unregister(this.scheduleId(type))

    if (this.activeRun) {
      this.pendingRuns.set(type, generation)
      logger.debug('Another automatic backup is running; queued', { type, activeType: this.activeRunType })
      return
    }

    const abortController = new AbortController()
    const run = this.runAttempt(type, generation, abortController.signal)
    this.activeRun = run
    this.activeRunType = type
    this.activeAbortController = abortController
    try {
      await run
    } finally {
      if (this.activeRun === run) {
        this.activeRun = null
        this.activeRunType = null
        this.activeAbortController = null
        this.schedulePendingRuns()
      }
    }
  }

  private async runAttempt(type: AutoBackupType, generation: number, signal: AbortSignal): Promise<void> {
    const state = this.schedules[type]
    if (!state.running) {
      state.running = true
      this.emit({ type, status: 'running' })
    }

    try {
      logger.info('Starting automatic backup', { type, attempt: state.retryCount + 1, maxAttempts: MAX_ATTEMPTS })
      const cleanupError = await this.runBackup(type, signal)

      if (!this.isEnabled(type, generation)) {
        this.markStopped(type)
        return
      }

      const timestamp = Date.now()
      this.recordLastAttemptTime(type, timestamp)
      state.retryCount = 0
      state.running = false
      if (cleanupError) {
        logger.warn('Automatic backup completed but old backups could not be cleaned up', {
          type,
          error: cleanupError.message
        })
        this.emit({ type, status: 'warning', timestamp, reason: 'cleanup_failed' })
      } else {
        this.emit({ type, status: 'succeeded', timestamp })
      }
      this.scheduleNext(type, 'fromNow', generation)
    } catch (error) {
      if (!this.isEnabled(type, generation)) {
        this.markStopped(type)
        return
      }

      if (error instanceof BackupOperationBusyError) {
        logger.debug('Another backup operation is running; automatic backup postponed', { type })
        this.recordLastAttemptTime(type, Date.now())
        this.markStopped(type)
        this.scheduleNext(type, 'fromNow', generation)
        return
      }

      if (error instanceof BackupActiveWritersError) {
        logger.debug('Active data writers detected; automatic backup postponed', { type })
        this.markStopped(type, false)
        this.scheduleNext(type, 'immediate', generation, ACTIVE_WRITERS_POLL_MS)
        return
      }

      state.retryCount++
      const payloadTooLarge = error instanceof Error && error.message.includes(BACKUP_WEBDAV_TOO_LARGE_ERROR_CODE)
      if (!payloadTooLarge && state.retryCount < MAX_ATTEMPTS) {
        const delay = 2 ** (state.retryCount - 1) * 10_000 - 3_000
        logger.warn('Automatic backup failed; retry scheduled', { type, retry: state.retryCount, delayMs: delay })
        this.scheduleNext(type, 'immediate', generation, delay)
        return
      }

      const timestamp = Date.now()
      this.recordLastAttemptTime(type, timestamp)
      state.retryCount = 0
      state.running = false
      const errorMessage = error instanceof Error ? error.message : String(error)
      logFailure(
        logger,
        payloadTooLarge ? 'Automatic backup rejected: HTTP 413' : 'Automatic backup failed after all attempts',
        error,
        'backup.automatic',
        classifyBackupFailure(error)
      )
      this.emit({ type, status: 'failed', timestamp, errorMessage })
      this.scheduleNext(type, 'fromNow', generation)
    }
  }

  private async runBackup(type: AutoBackupType, signal: AbortSignal): Promise<Error | null> {
    const preferenceService = application.get('PreferenceService')

    if (type === 'webdav') {
      const config: WebDavConfig = {
        webdavHost: preferenceService.get('data.backup.webdav.host'),
        webdavUser: preferenceService.get('data.backup.webdav.user'),
        webdavPass: preferenceService.get('data.backup.webdav.pass'),
        webdavPath: preferenceService.get('data.backup.webdav.path'),
        maxBackups: preferenceService.get('data.backup.webdav.max_backups'),
        skipBackupFile: preferenceService.get('data.backup.webdav.skip_backup_file'),
        disableStream: preferenceService.get('data.backup.webdav.disable_stream'),
        allowSelfSignedTls: preferenceService.get('data.backup.webdav.allow_self_signed_tls') ?? false
      }
      const { result: success, cleanupError } = await legacyBackupManager.backupToWebdav(null, config, signal)
      if (success === false) throw new Error('WebDAV automatic backup failed')
      return cleanupError
    }

    if (type === 's3') {
      const config: S3Config = {
        endpoint: preferenceService.get('data.backup.s3.endpoint'),
        region: preferenceService.get('data.backup.s3.region'),
        bucket: preferenceService.get('data.backup.s3.bucket'),
        accessKeyId: preferenceService.get('data.backup.s3.access_key_id'),
        secretAccessKey: preferenceService.get('data.backup.s3.secret_access_key'),
        root: preferenceService.get('data.backup.s3.root'),
        skipBackupFile: preferenceService.get('data.backup.s3.skip_backup_file'),
        autoSync: preferenceService.get('data.backup.s3.auto_sync'),
        syncInterval: preferenceService.get('data.backup.s3.sync_interval'),
        maxBackups: preferenceService.get('data.backup.s3.max_backups')
      }
      const { cleanupError } = await legacyBackupManager.backupToS3(null, config, signal)
      return cleanupError
    }

    if (type === 'local') {
      const directory = path.resolve(untildify(preferenceService.get('data.backup.local.dir')))
      await this.validateLocalBackupDirectory(directory)
      const { cleanupError } = await legacyBackupManager.backupToLocalDir(
        null,
        undefined,
        {
          localBackupDir: directory,
          maxBackups: preferenceService.get('data.backup.local.max_backups'),
          skipBackupFile: preferenceService.get('data.backup.local.skip_backup_file')
        },
        signal
      )
      return cleanupError
    }

    const credentials = await decryptToken(preferenceService.get('data.backup.nutstore.token'))
    if (!credentials) throw new Error('Nutstore credentials are unavailable')

    const config: WebDavConfig = {
      webdavHost: NUTSTORE_HOST,
      webdavUser: credentials.username,
      webdavPass: credentials.access_token,
      webdavPath: preferenceService.get('data.backup.nutstore.path'),
      maxBackups: preferenceService.get('data.backup.nutstore.max_backups'),
      skipBackupFile: preferenceService.get('data.backup.nutstore.skip_backup_file')
    }
    const { result: success, cleanupError } = await legacyBackupManager.backupToWebdav(null, config, signal)
    if (success === false) throw new Error('Nutstore automatic backup failed')
    return cleanupError
  }

  private async validateLocalBackupDirectory(directory: string): Promise<void> {
    if (
      isSameOrInside(directory, application.getPath('app.userdata')) ||
      isSameOrInside(directory, application.getPath('app.install'))
    ) {
      throw new Error('Local automatic backup directory cannot be inside application data or installation directory.')
    }

    if (!(await hasWritePermission(directory))) {
      throw new Error('Local automatic backup directory does not exist or is not writable.')
    }
  }

  private getScheduleSettings(type: AutoBackupType): ScheduleSettings {
    const preferenceService = application.get('PreferenceService')
    if (type === 'webdav') {
      const intervalMinutes = preferenceService.get('data.backup.webdav.sync_interval')
      return {
        enabled:
          preferenceService.get('data.backup.webdav.auto_sync') &&
          Boolean(preferenceService.get('data.backup.webdav.host')),
        intervalMinutes,
        intervalMs: intervalMinutes * 60_000,
        startMinute: normalizeStartMinute(preferenceService.get('data.backup.webdav.sync_start'))
      }
    }
    if (type === 's3') {
      const intervalMinutes = preferenceService.get('data.backup.s3.sync_interval')
      return {
        enabled:
          preferenceService.get('data.backup.s3.auto_sync') &&
          Boolean(
            preferenceService.get('data.backup.s3.endpoint') &&
            preferenceService.get('data.backup.s3.region') &&
            preferenceService.get('data.backup.s3.bucket') &&
            preferenceService.get('data.backup.s3.access_key_id') &&
            preferenceService.get('data.backup.s3.secret_access_key')
          ),
        intervalMinutes,
        intervalMs: intervalMinutes * 60_000,
        startMinute: normalizeStartMinute(preferenceService.get('data.backup.s3.sync_start'))
      }
    }
    if (type === 'local') {
      const intervalMinutes = preferenceService.get('data.backup.local.sync_interval')
      return {
        enabled:
          preferenceService.get('data.backup.local.auto_sync') &&
          Boolean(preferenceService.get('data.backup.local.dir')),
        intervalMinutes,
        intervalMs: intervalMinutes * 60_000,
        startMinute: normalizeStartMinute(preferenceService.get('data.backup.local.sync_start'))
      }
    }
    const intervalMinutes = preferenceService.get('data.backup.nutstore.sync_interval')
    return {
      enabled:
        preferenceService.get('data.backup.nutstore.auto_sync') &&
        Boolean(preferenceService.get('data.backup.nutstore.token')),
      intervalMinutes,
      intervalMs: intervalMinutes * 60_000,
      startMinute: normalizeStartMinute(preferenceService.get('data.backup.nutstore.sync_start'))
    }
  }

  private isBackupBlocked(): boolean {
    return application.getExisting('VaultService')?.canAccessSecrets === false
  }

  private isEnabled(type: AutoBackupType, generation: number): boolean {
    if (this.isBackupBlocked()) return false
    const settings = this.getScheduleSettings(type)
    return this.isCurrent(type, generation) && settings.enabled && settings.intervalMs > 0
  }

  private isCurrent(type: AutoBackupType, generation: number): boolean {
    return this.active && this.schedules[type].generation === generation
  }

  private markStopped(type: AutoBackupType, resetRetryCount = true): void {
    const state = this.schedules[type]
    if (resetRetryCount) {
      state.retryCount = 0
    }
    if (!state.running) return
    state.running = false
    this.emit({ type, status: 'stopped' })
  }

  private emit(event: AutoBackupEventInput): void {
    if (!this.active) return
    if (event.status === 'succeeded' || event.status === 'warning' || event.status === 'failed') {
      publishBackupResult(`backup:auto:${event.type}:${event.timestamp}`, event.status, event.timestamp)
    }
    const emittedEvent = { ...event, id: ++this.nextEventId }
    application.get('CacheService').setShared(`backup.auto_sync.state.${event.type}`, emittedEvent)
    if (event.status === 'warning' || event.status === 'failed') {
      this.pendingNotifications.set(event.type, emittedEvent)
    }
    application.get('IpcApiService').broadcastToType(WindowType.Main, 'backup.auto_sync_state_changed', emittedEvent)
  }

  private unregisterAllSchedules(): void {
    for (const type of AUTO_BACKUP_TYPES) this.unregisterSchedule(type)
  }

  private schedulePendingRuns(): void {
    for (const [type, generation] of this.pendingRuns) {
      this.pendingRuns.delete(type)
      if (this.isEnabled(type, generation)) {
        this.scheduleNext(type, 'immediate', generation)
      }
    }
  }

  private unregisterSchedule(type: AutoBackupType): void {
    this.anchoredTargets.delete(type)
    application.get('SchedulerService').unregister(this.scheduleId(type))
  }

  private scheduleId(type: AutoBackupType): string {
    return `${SCHEDULE_ID_PREFIX}${type}`
  }
}
