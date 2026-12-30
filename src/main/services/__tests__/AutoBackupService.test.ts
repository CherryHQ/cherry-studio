import { tmpdir } from 'node:os'

import { mockNotificationService } from '@test-mocks/main/application'
import { MockMainCacheServiceExport, MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle/BaseService'
import { SchedulerService } from '@main/core/scheduler/SchedulerService'
import type * as LegacyFile from '@main/utils/legacyFile'

import { AutoBackupService, nextAnchoredRun } from '../AutoBackupService'
import { runManualBackup } from '../backupNotifications'
import type * as BackupModule from '../LegacyBackupManager'
import { BackupActiveWritersError, BackupOperationBusyError, legacyBackupManager } from '../LegacyBackupManager'

const mocks = vi.hoisted(() => ({
  BackupActiveWritersError: class extends Error {},
  BackupOperationBusyError: class extends Error {},
  applicationGet: vi.fn(),
  getVault: vi.fn(),
  applicationGetPath: vi.fn((key: string) => (key === 'app.userdata' ? '/mock/userData' : '/mock/install')),
  broadcastToType: vi.fn(),
  decryptToken: vi.fn(async () => ({ username: 'user', access_token: 'token' })),
  hasWritePermission: vi.fn(async () => true),
  backupToLocalDir: vi
    .fn<
      (
        event: unknown,
        fileName: string | undefined,
        config: unknown,
        signal?: AbortSignal
      ) => Promise<{ result: string; cleanupError: Error | null }>
    >()
    .mockResolvedValue({ result: '/backups/test.zip', cleanupError: null }),
  backupToS3: vi
    .fn<
      (event: unknown, config: unknown, signal?: AbortSignal) => Promise<{ result: object; cleanupError: Error | null }>
    >()
    .mockResolvedValue({ result: {}, cleanupError: null }),
  backupToWebdav: vi
    .fn<
      (
        event: unknown,
        config: unknown,
        signal?: AbortSignal
      ) => Promise<{ result: boolean; cleanupError: Error | null }>
    >()
    .mockResolvedValue({ result: true, cleanupError: null })
}))

vi.mock('@application', () => ({
  application: { get: mocks.applicationGet, getPath: mocks.applicationGetPath, getExisting: mocks.getVault }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() })
  }
}))

vi.mock('@main/utils/legacyFile', async (importOriginal) => ({
  ...(await importOriginal<typeof LegacyFile>()),
  hasWritePermission: mocks.hasWritePermission
}))

vi.mock('../nutstore/NutstoreService', () => ({ decryptToken: mocks.decryptToken }))

vi.mock('../LegacyBackupManager', async () => {
  const { classifyBackupFailure } = await vi.importActual<typeof BackupModule>('../LegacyBackupManager')
  return {
    classifyBackupFailure,
    BackupActiveWritersError: mocks.BackupActiveWritersError,
    BackupOperationBusyError: mocks.BackupOperationBusyError,
    legacyBackupManager: {
      backupToLocalDir: mocks.backupToLocalDir,
      backupToS3: mocks.backupToS3,
      backupToWebdav: mocks.backupToWebdav
    }
  }
})

const enabledPreferences: Record<string, unknown> = {
  'data.backup.webdav.auto_sync': true,
  'data.backup.webdav.host': 'https://example.com/dav',
  'data.backup.webdav.user': 'user',
  'data.backup.webdav.pass': 'pass',
  'data.backup.webdav.path': '/backups',
  'data.backup.webdav.max_backups': 0,
  'data.backup.webdav.skip_backup_file': false,
  'data.backup.webdav.disable_stream': false,
  'data.backup.webdav.sync_interval': 1,
  'data.backup.s3.auto_sync': true,
  'data.backup.s3.endpoint': 'https://s3.example.com',
  'data.backup.s3.region': 'region',
  'data.backup.s3.bucket': 'bucket',
  'data.backup.s3.access_key_id': 'key',
  'data.backup.s3.secret_access_key': 'secret',
  'data.backup.s3.root': '/backups',
  'data.backup.s3.max_backups': 0,
  'data.backup.s3.skip_backup_file': false,
  'data.backup.s3.sync_interval': 1,
  'data.backup.local.auto_sync': true,
  'data.backup.local.dir': tmpdir(),
  'data.backup.local.max_backups': 0,
  'data.backup.local.skip_backup_file': false,
  'data.backup.local.sync_interval': 1,
  'data.backup.nutstore.auto_sync': true,
  'data.backup.nutstore.token': 'encrypted-token',
  'data.backup.nutstore.path': '/backups',
  'data.backup.nutstore.max_backups': 0,
  'data.backup.nutstore.skip_backup_file': false,
  'data.backup.nutstore.sync_interval': 1
}

describe('AutoBackupService', () => {
  let service: AutoBackupService
  let scheduler: SchedulerService
  let preferences: Record<string, unknown>
  let preferenceListener: ((key: string, newValue: unknown, oldValue: unknown) => void) | undefined
  let powerResumeListener: (() => void) | undefined

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.clearAllMocks()
    mocks.getVault.mockReset()
    MockMainCacheServiceUtils.resetMocks()
    BaseService.resetInstances()
    preferences = { ...enabledPreferences }
    powerResumeListener = undefined

    const preferenceService = {
      get: vi.fn((key: string) => preferences[key]),
      subscribeMultipleChanges: vi.fn((_keys, listener) => {
        preferenceListener = listener
        return vi.fn()
      })
    }

    const powerService = {
      onResume: vi.fn((listener: () => void) => {
        powerResumeListener = listener
        return {
          dispose: vi.fn(() => {
            if (powerResumeListener === listener) powerResumeListener = undefined
          })
        }
      })
    }

    scheduler = new SchedulerService()
    service = new AutoBackupService()
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'PreferenceService') return preferenceService
      if (name === 'SchedulerService') return scheduler
      if (name === 'CacheService') return MockMainCacheServiceExport.cacheService
      if (name === 'IpcApiService') return { broadcastToType: mocks.broadcastToType }
      if (name === 'NotificationService') return mockNotificationService
      if (name === 'PowerService') return powerService
      throw new Error(`Unexpected service: ${name}`)
    })

    await scheduler._doInit()
    await service._doInit()
    await service._doAllReady()
  })

  afterEach(async () => {
    await service._doStop()
    await scheduler._doStop()
    vi.useRealTimers()
    BaseService.resetInstances()
  })

  const setPreference = (key: string, value: unknown) => {
    const oldValue = preferences[key]
    preferences[key] = value
    preferenceListener?.(key, value, oldValue)
  }

  it('waits for a replacement S3 secret after a target change', async () => {
    setPreference('data.backup.s3.endpoint', 'https://new.example.com')
    setPreference('data.backup.s3.secret_access_key', '')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.backupToS3).not.toHaveBeenCalled()
    setPreference('data.backup.s3.secret_access_key', 'replacement')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.backupToS3).toHaveBeenCalledOnce()
  })
  it('skips local and remote jobs when credentials are unavailable at startup', async () => {
    mocks.getVault.mockReturnValue({ canAccessSecrets: false })
    await service._doStop()
    BaseService.resetInstances()
    service = new AutoBackupService()
    await service._doInit()
    await service._doAllReady()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.backupToLocalDir).not.toHaveBeenCalled()
    expect(mocks.backupToS3).not.toHaveBeenCalled()
    expect(mocks.backupToWebdav).not.toHaveBeenCalled()
  })

  it('records automatic backup results independently of renderer delivery', async () => {
    await vi.advanceTimersByTimeAsync(60_000)
    const records = mockNotificationService.publish.mock.calls.map(([record]) => record)
    expect(records).toHaveLength(4)
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: 'system',
          kind: 'backup-success',
          target: { kind: 'settings', tab: 'data' }
        })
      ])
    )
    expect(new Set(records.map((record) => record.eventKey)).size).toBe(4)
  })

  it('preserves manual backup outcomes while recording success, cleanup warning, and failure', async () => {
    const result = { result: '/backups/saved.zip', cleanupError: null }
    await expect(runManualBackup(async () => result)).resolves.toBe(result)
    const warning = { result: '/backups/saved.zip', cleanupError: new Error('cleanup') }
    await expect(runManualBackup(async () => warning)).resolves.toBe(warning)
    const failure = new Error('upload failed')
    await expect(
      runManualBackup(async () => {
        throw failure
      })
    ).rejects.toBe(failure)
    expect(mockNotificationService.publish.mock.calls.map(([record]) => record.kind)).toEqual([
      'backup-success',
      'backup-warning',
      'backup-failed'
    ])
  })

  it('does not publish backup failure while a retry can still succeed', async () => {
    mocks.backupToLocalDir.mockRejectedValueOnce(new Error('temporary failure'))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mockNotificationService.publish.mock.calls.map(([record]) => record.kind)).not.toContain('backup-failed')
    await vi.advanceTimersByTimeAsync(7_000)
    const records = mockNotificationService.publish.mock.calls.map(([record]) => record)
    expect(records).toHaveLength(4)
    expect(records.every((record) => record.kind === 'backup-success')).toBe(true)
  })

  const recreateService = async () => {
    await service._doStop()
    await scheduler._doStop()
    BaseService.resetInstances()

    scheduler = new SchedulerService()
    service = new AutoBackupService()
    await scheduler._doInit()
    await service._doInit()
    await service._doAllReady()
  }

  it('waits one full interval before the first automatic backup after application startup', async () => {
    await vi.advanceTimersByTimeAsync(59_000)
    expect(legacyBackupManager.backupToWebdav).not.toHaveBeenCalled()
    expect(legacyBackupManager.backupToS3).not.toHaveBeenCalled()
    expect(legacyBackupManager.backupToLocalDir).not.toHaveBeenCalled()
    expect(mocks.decryptToken).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(legacyBackupManager.backupToWebdav).toHaveBeenCalledTimes(2)
    expect(legacyBackupManager.backupToS3).toHaveBeenCalledOnce()
    expect(legacyBackupManager.backupToLocalDir).toHaveBeenCalledOnce()
    expect(mocks.decryptToken).toHaveBeenCalledOnce()
  })

  it.each([
    { elapsedHours: 16, remainingMs: 8 * 3_600_000 },
    { elapsedHours: 25, remainingMs: 60_000 }
  ])(
    'keeps the first daily backup due after restarting $elapsedHours hours later',
    async ({ elapsedHours, remainingMs }) => {
      for (const type of ['local', 'webdav', 's3', 'nutstore']) {
        setPreference(`data.backup.${type}.sync_interval`, 1440)
      }
      vi.setSystemTime(Date.now() + elapsedHours * 3_600_000)
      await recreateService()

      await vi.advanceTimersByTimeAsync(remainingMs - 1)
      expect(legacyBackupManager.backupToLocalDir).not.toHaveBeenCalled()
      expect(legacyBackupManager.backupToS3).not.toHaveBeenCalled()
      expect(legacyBackupManager.backupToWebdav).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(legacyBackupManager.backupToLocalDir).toHaveBeenCalledOnce()
      expect(legacyBackupManager.backupToS3).toHaveBeenCalledOnce()
      expect(legacyBackupManager.backupToWebdav).toHaveBeenCalledTimes(2)
      expect(mocks.decryptToken).toHaveBeenCalledOnce()
    }
  )

  it('preserves a remaining interval that is longer than the startup grace period', async () => {
    setPreference('data.backup.webdav.sync_interval', 5)
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    MockMainCacheServiceExport.cacheService.setPersist('backup.auto_sync.last_attempt_times', {
      webdav: Date.now() - 3.5 * 60_000,
      s3: null,
      local: null,
      nutstore: null
    })
    await recreateService()

    await vi.advanceTimersByTimeAsync(89_999)
    expect(legacyBackupManager.backupToWebdav).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(legacyBackupManager.backupToWebdav).toHaveBeenCalledOnce()
  })

  it('schedules from a manual completion when automatic backup is enabled later', async () => {
    setPreference('data.backup.webdav.auto_sync', false)
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)

    service.recordManualBackupCompletion('webdav')
    await vi.advanceTimersByTimeAsync(30_000)
    await recreateService()
    setPreference('data.backup.webdav.auto_sync', true)

    await vi.advanceTimersByTimeAsync(29_000)
    expect(legacyBackupManager.backupToWebdav).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(legacyBackupManager.backupToWebdav).toHaveBeenCalledOnce()
  })

  it('does not reschedule after automatic backup is disabled during an upload', async () => {
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)

    let finishBackup: (() => void) | undefined
    mocks.backupToWebdav.mockImplementationOnce(
      () =>
        new Promise<{ result: boolean; cleanupError: null }>((resolve) => {
          finishBackup = () => resolve({ result: true, cleanupError: null })
        })
    )

    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.backupToWebdav).toHaveBeenCalledOnce()

    setPreference('data.backup.webdav.auto_sync', false)
    finishBackup?.()
    vi.runAllTicks()
    await vi.advanceTimersByTimeAsync(5 * 60_000)

    expect(mocks.backupToWebdav).toHaveBeenCalledOnce()
    expect(scheduler.has('auto-backup:webdav')).toBe(false)
  })

  it('rejects a local backup directory inside application data before creating a backup', async () => {
    setPreference('data.backup.webdav.auto_sync', false)
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    setPreference('data.backup.local.dir', '/mock/userData/partial-path')

    await vi.advanceTimersByTimeAsync(60_000)

    expect(legacyBackupManager.backupToLocalDir).not.toHaveBeenCalled()
  })

  it.each([
    '/mock/userData',
    '/mock/userData/..backup',
    ...(process.platform === 'darwin' || process.platform === 'win32' ? ['/MOCK/USERDATA/backups'] : [])
  ])('rejects %s as a local backup directory', async (directory) => {
    setPreference('data.backup.webdav.auto_sync', false)
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    setPreference('data.backup.local.dir', directory)

    await vi.advanceTimersByTimeAsync(60_000)

    expect(legacyBackupManager.backupToLocalDir).not.toHaveBeenCalled()
  })

  it('warns without uploading again when old backup cleanup fails', async () => {
    setPreference('data.backup.webdav.auto_sync', false)
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    preferences['data.backup.local.max_backups'] = 1
    mocks.backupToLocalDir.mockResolvedValueOnce({
      result: '/backups/test.zip',
      cleanupError: new Error('delete denied')
    })

    await vi.advanceTimersByTimeAsync(60_000)
    await vi.advanceTimersByTimeAsync(7_000)

    expect(legacyBackupManager.backupToLocalDir).toHaveBeenCalledOnce()
    expect(mocks.broadcastToType).toHaveBeenCalledWith(
      expect.anything(),
      'backup.auto_sync_state_changed',
      expect.objectContaining({ type: 'local', status: 'warning', reason: 'cleanup_failed' })
    )
    expect(mocks.broadcastToType).not.toHaveBeenCalledWith(
      expect.anything(),
      'backup.auto_sync_state_changed',
      expect.objectContaining({ type: 'local', status: 'succeeded' })
    )
  })

  it('aborts an active automatic backup while stopping', async () => {
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)

    let uploadSignal: AbortSignal | undefined
    mocks.backupToWebdav.mockImplementationOnce(
      (_event, _config, signal) =>
        new Promise<{ result: boolean; cleanupError: null }>((_resolve, reject) => {
          uploadSignal = signal
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )

    await vi.advanceTimersByTimeAsync(60_000)
    await service._doStop()

    expect(uploadSignal?.aborted).toBe(true)
  })

  it('preserves a busy-operation postponement after the service is recreated', async () => {
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    mocks.backupToWebdav.mockRejectedValueOnce(new BackupOperationBusyError())

    await vi.advanceTimersByTimeAsync(60_000)
    expect(mocks.backupToWebdav).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(30_000)
    await recreateService()
    await vi.advanceTimersByTimeAsync(59_000)
    expect(mocks.backupToWebdav).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.backupToWebdav).toHaveBeenCalledTimes(2)
  })

  it('postpones automatic backup while data writers are active without exhausting retries', async () => {
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    mocks.backupToWebdav.mockRejectedValue(new BackupActiveWritersError())

    await vi.advanceTimersByTimeAsync(60_000 + 30_000 + 30_000 + 30_000)

    expect(mocks.backupToWebdav).toHaveBeenCalledTimes(4)
    expect(mocks.broadcastToType).not.toHaveBeenCalledWith(
      expect.anything(),
      'backup.auto_sync_state_changed',
      expect.objectContaining({ type: 'webdav', status: 'failed' })
    )
    expect(service.getStateSnapshot().pendingNotifications).toEqual([])
  })

  it('preserves ordinary retry count when alternating with active writer blocks', async () => {
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    const backupError = new Error('WebDAV automatic backup failed')
    mocks.backupToWebdav
      .mockRejectedValueOnce(backupError)
      .mockRejectedValueOnce(new BackupActiveWritersError())
      .mockRejectedValueOnce(backupError)
      .mockRejectedValueOnce(new BackupActiveWritersError())
      .mockRejectedValueOnce(backupError)
      .mockRejectedValueOnce(new BackupActiveWritersError())
      .mockRejectedValueOnce(backupError)

    await vi.advanceTimersByTimeAsync(211_000)

    expect(mocks.backupToWebdav).toHaveBeenCalledTimes(7)
    expect(mocks.broadcastToType).toHaveBeenCalledWith(
      expect.anything(),
      'backup.auto_sync_state_changed',
      expect.objectContaining({ type: 'webdav', status: 'failed', errorMessage: 'WebDAV automatic backup failed' })
    )
  })

  it('starts automatic backup after active data writers clear', async () => {
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    mocks.backupToWebdav
      .mockRejectedValueOnce(new BackupActiveWritersError())
      .mockRejectedValueOnce(new BackupActiveWritersError())
      .mockResolvedValueOnce({ result: true, cleanupError: null })

    await vi.advanceTimersByTimeAsync(60_000 + 30_000 + 30_000)

    expect(mocks.backupToWebdav).toHaveBeenCalledTimes(3)
    expect(mocks.broadcastToType).toHaveBeenCalledWith(
      expect.anything(),
      'backup.auto_sync_state_changed',
      expect.objectContaining({ type: 'webdav', status: 'succeeded' })
    )
    expect(mocks.broadcastToType).not.toHaveBeenCalledWith(
      expect.anything(),
      'backup.auto_sync_state_changed',
      expect.objectContaining({ type: 'webdav', status: 'failed' })
    )
  })

  it('reports a size rejection once without retrying the same WebDAV upload', async () => {
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    mocks.backupToWebdav.mockRejectedValue(new Error('BACKUP_WEBDAV_TOO_LARGE: HTTP 413'))

    await vi.advanceTimersByTimeAsync(60_000 + 59_000)

    expect(mocks.backupToWebdav).toHaveBeenCalledTimes(1)
    expect(service.getStateSnapshot().pendingNotifications).toEqual([
      expect.objectContaining({ type: 'webdav', status: 'failed', errorMessage: 'BACKUP_WEBDAV_TOO_LARGE: HTTP 413' })
    ])
    await vi.advanceTimersByTimeAsync(1_000)
    expect(mocks.backupToWebdav).toHaveBeenCalledTimes(2)
  })

  it('emits one failure after the retry budget is exhausted for non-transient errors', async () => {
    setPreference('data.backup.s3.auto_sync', false)
    setPreference('data.backup.local.auto_sync', false)
    setPreference('data.backup.nutstore.auto_sync', false)
    mocks.backupToWebdav.mockRejectedValue(new Error('WebDAV automatic backup failed'))

    await vi.advanceTimersByTimeAsync(60_000 + 7_000 + 17_000 + 37_000)

    expect(mocks.backupToWebdav).toHaveBeenCalledTimes(4)
    expect(mocks.broadcastToType).toHaveBeenCalledWith(
      expect.anything(),
      'backup.auto_sync_state_changed',
      expect.objectContaining({ type: 'webdav', status: 'failed', errorMessage: 'WebDAV automatic backup failed' })
    )

    const failure = service.getStateSnapshot().pendingNotifications[0]
    expect(failure).toMatchObject({ type: 'webdav', status: 'failed' })
    service.acknowledgeNotification(failure.type, failure.id)
    expect(service.getStateSnapshot().pendingNotifications).toEqual([])
  })

  it('publishes the latest state per backup type', () => {
    ;(service as any).emit({ type: 'webdav', status: 'succeeded', timestamp: 123 })
    ;(service as any).emit({ type: 'webdav', status: 'running' })

    expect(MockMainCacheServiceExport.cacheService.getShared('backup.auto_sync.state.webdav')).toMatchObject({
      type: 'webdav',
      status: 'running'
    })
  })

  it('forwards data.backup.webdav.allow_self_signed_tls into the backup config', async () => {
    preferences['data.backup.webdav.allow_self_signed_tls'] = true
    await recreateService()
    await vi.advanceTimersByTimeAsync(61_000)

    expect(legacyBackupManager.backupToWebdav).toHaveBeenCalled()
    // Both webdav and nutstore schedules hit backupToWebdav; select by host,
    // not by call order.
    const config = vi
      .mocked(legacyBackupManager.backupToWebdav)
      .mock.calls.map(([, callConfig]) => callConfig as { webdavHost?: string; allowSelfSignedTls?: boolean })
      .find((callConfig) => callConfig.webdavHost === 'https://example.com/dav')
    expect(config?.allowSelfSignedTls).toBe(true)
  })

  it('defaults the flag to false in the config when the preference is unset (fail-closed)', async () => {
    delete preferences['data.backup.webdav.allow_self_signed_tls']
    await recreateService()
    await vi.advanceTimersByTimeAsync(61_000)

    const config = vi
      .mocked(legacyBackupManager.backupToWebdav)
      .mock.calls.map(([, callConfig]) => callConfig as { webdavHost?: string; allowSelfSignedTls?: boolean })
      .find((callConfig) => callConfig.webdavHost === 'https://example.com/dav')
    expect(config?.allowSelfSignedTls).toBe(false)
  })

  describe('anchored start time (sync_start)', () => {
    const originalTz = process.env.TZ

    beforeEach(() => {
      // Earlier tests in this suite install persistent mockRejectedValue implementations on backupToWebdav.
      mocks.backupToWebdav.mockResolvedValue({ result: true, cleanupError: null })
    })

    afterEach(() => {
      if (originalTz === undefined) {
        delete process.env.TZ
      } else {
        process.env.TZ = originalTz
      }
    })

    const disableOthers = () => {
      setPreference('data.backup.s3.auto_sync', false)
      setPreference('data.backup.local.auto_sync', false)
      setPreference('data.backup.nutstore.auto_sync', false)
    }

    it('fires on the local anchor grid and advances to subsequent grid slots', async () => {
      process.env.TZ = 'UTC'
      vi.setSystemTime(new Date('2026-06-15T10:00:00Z'))
      disableOthers()
      setPreference('data.backup.webdav.sync_interval', 360)
      setPreference('data.backup.webdav.sync_start', 18 * 60)

      // 10:00 -> next 6h slot on the 18:00 grid is 12:00 (2 hours later).
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 - 1)
      expect(mocks.backupToWebdav).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.backupToWebdav).toHaveBeenCalledTimes(1)

      // Next slot is 18:00 (6 hours later).
      await vi.advanceTimersByTimeAsync(6 * 60 * 60_000 - 1)
      expect(mocks.backupToWebdav).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.backupToWebdav).toHaveBeenCalledTimes(2)
    })

    it('keeps startup grace on the anchor grid instead of firing off-grid', async () => {
      process.env.TZ = 'UTC'
      // 30 seconds before the 12:00 slot — inside the 60s startup grace period.
      vi.setSystemTime(new Date('2026-06-15T11:59:30Z'))
      preferences['data.backup.s3.auto_sync'] = false
      preferences['data.backup.local.auto_sync'] = false
      preferences['data.backup.nutstore.auto_sync'] = false
      preferences['data.backup.webdav.sync_interval'] = 360
      preferences['data.backup.webdav.sync_start'] = 12 * 60
      await recreateService()

      // Must not fire at 12:00:00 or at 12:00:30 (grace expiry); waits for 18:00:00.
      await vi.advanceTimersByTimeAsync(60 * 60_000)
      expect(mocks.backupToWebdav).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(5 * 60 * 60_000 + 30_000)
      expect(mocks.backupToWebdav).toHaveBeenCalledTimes(1)
    })

    it('advances multi-day intervals by stepDays and recovers cleanly when overdue', () => {
      process.env.TZ = 'UTC'
      const may1At18 = new Date('2026-05-01T18:00:00Z').getTime()
      // Just finished at 18:00 with 48h interval -> May 3 18:00 (not May 2 18:00).
      expect(nextAnchoredRun(may1At18 + 1_000, 18 * 60, 2880, may1At18)).toBe(
        new Date('2026-05-03T18:00:00Z').getTime()
      )
      // Restarted on May 2 10:00 -> still waits for May 3 18:00.
      expect(nextAnchoredRun(new Date('2026-05-02T10:00:00Z').getTime(), 18 * 60, 2880, may1At18)).toBe(
        new Date('2026-05-03T18:00:00Z').getTime()
      )
      // App reopened 30 days later -> next occurrence of 18:00 today, still on the anchor clock.
      expect(nextAnchoredRun(new Date('2026-05-31T10:00:00Z').getTime(), 18 * 60, 2880, may1At18)).toBe(
        new Date('2026-05-31T18:00:00Z').getTime()
      )
    })

    it('skips nonexistent DST spring-forward wall-clock slots', () => {
      process.env.TZ = 'America/New_York'
      // 2026-03-08 02:30 does not exist in America/New_York (clocks jump 02:00 -> 03:00).
      const beforeDst = new Date('2026-03-08T06:00:00Z').getTime() // 01:00 EST
      const next = nextAnchoredRun(beforeDst, 2 * 60 + 30, 1440)
      const nextDate = new Date(next)
      expect(nextDate.getDate()).toBe(9)
      expect(nextDate.getHours()).toBe(2)
      expect(nextDate.getMinutes()).toBe(30)
    })

    it('falls back to plain interval scheduling for invalid startMinute values', () => {
      const from = new Date('2026-06-15T10:00:00Z').getTime()
      expect(nextAnchoredRun(from, -1, 60)).toBe(from + 60 * 60_000)
      expect(nextAnchoredRun(from, 1440, 60)).toBe(from + 60 * 60_000)
      expect(nextAnchoredRun(from, 90.5, 60)).toBe(from + 60 * 60_000)
    })

    it('does not spuriously fire immediately on eastward timezone switch (NY -> Tokyo)', async () => {
      process.env.TZ = 'America/New_York'
      // 08:00 EDT = 12:00 UTC = 21:00 JST. Daily anchor 18:00.
      vi.setSystemTime(new Date('2026-06-15T12:00:00Z'))
      disableOthers()
      setPreference('data.backup.webdav.sync_interval', 1440)
      setPreference('data.backup.webdav.sync_start', 18 * 60)

      // Travel to Tokyo before the 15-minute recheck fires.
      // In Tokyo at armedAt (21:00 JST), 18:00 JST was already 3 hours ago, so (armedAt, now] crossed no slot.
      process.env.TZ = 'Asia/Tokyo'
      await vi.advanceTimersByTimeAsync(15 * 60_000)
      expect(mocks.backupToWebdav).not.toHaveBeenCalled()

      // Fires at the next Tokyo 18:00 JST (2026-06-16T09:00:00Z = 20h45m later).
      await vi.advanceTimersByTimeAsync(20 * 60 * 60_000 + 45 * 60_000 - 1)
      expect(mocks.backupToWebdav).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(mocks.backupToWebdav).toHaveBeenCalledTimes(1)
    })

    it('runs overdue when a destination-zone slot falls strictly inside (armedAt, now]', async () => {
      process.env.TZ = 'America/New_York'
      // 17:50 EDT = 21:50 UTC = 14:50 PDT. Daily anchor 15:00.
      vi.setSystemTime(new Date('2026-06-15T21:50:00Z'))
      disableOthers()
      setPreference('data.backup.webdav.sync_interval', 1440)
      setPreference('data.backup.webdav.sync_start', 15 * 60)

      // Switch to Los Angeles; 15:00 PDT = 22:00 UTC falls inside (21:50 UTC, 22:05 UTC].
      process.env.TZ = 'America/Los_Angeles'
      await vi.advanceTimersByTimeAsync(15 * 60_000)
      expect(mocks.backupToWebdav).toHaveBeenCalledTimes(1)
    })

    it('reconciles overdue anchored slots on system resume without double-running', async () => {
      process.env.TZ = 'UTC'
      vi.setSystemTime(new Date('2026-06-15T17:50:00Z'))
      disableOthers()
      setPreference('data.backup.webdav.sync_interval', 1440)
      setPreference('data.backup.webdav.sync_start', 18 * 60)

      expect(powerResumeListener).toBeTypeOf('function')

      // Simulate sleep across the 18:00 slot without ticking fake timers.
      vi.setSystemTime(new Date('2026-06-15T18:05:00Z'))
      powerResumeListener?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(mocks.backupToWebdav).toHaveBeenCalledTimes(1)

      // Advancing past the original 10-minute wake timer must not trigger a duplicate backup.
      await vi.advanceTimersByTimeAsync(15 * 60_000)
      expect(mocks.backupToWebdav).toHaveBeenCalledTimes(1)
    })

    it('keeps local.dir changes immediate and returns to the anchor grid afterwards', async () => {
      process.env.TZ = 'UTC'
      vi.setSystemTime(new Date('2026-06-15T10:00:00Z'))
      setPreference('data.backup.webdav.auto_sync', false)
      setPreference('data.backup.s3.auto_sync', false)
      setPreference('data.backup.nutstore.auto_sync', false)
      setPreference('data.backup.local.sync_interval', 360)
      setPreference('data.backup.local.sync_start', 18 * 60)

      // Changing the local directory triggers an immediate backup (1s delay), not waiting until 12:00.
      setPreference('data.backup.local.dir', `${tmpdir()}/subdir`)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(mocks.backupToLocalDir).toHaveBeenCalledTimes(1)

      // Subsequent automatic backup resumes on the 12:00 grid slot (1h59m59s later).
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000 - 2_000)
      expect(mocks.backupToLocalDir).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(mocks.backupToLocalDir).toHaveBeenCalledTimes(2)
    })
  })
})
