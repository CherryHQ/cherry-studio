/**
 * @deprecated v2 replacement pending. The retained v1 engine currently creates real compatibility
 * archives containing Data, IndexedDB, Local Storage, and cache.json.
 */
//TODO Data Refactor
// The code is messy, need to refactor all the backup related code

import dayjs from 'dayjs'

import { preferenceService } from '@data/PreferenceService'
import { loggerService } from '@logger'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { SerializedError } from '@renderer/types/error'
import { getBackupErrorTitleKey, getLocalizedBackupErrorMessage } from '@renderer/utils/backup'
import { uuid } from '@renderer/utils/uuid'
import { type AutoBackupType, BACKUP_FILENAME_TIMESTAMP_FORMAT } from '@shared/types/backup'
import { isSafeErrorCode } from '@shared/utils/appError'
import { redactDiagnosticText } from '@shared/utils/redaction'

import { diagnosticErrorFromUnknown } from './AppErrorContextService'
import { notificationService } from './notification'

const logger = loggerService.withContext('BackupService')

/** `upload_failed`: no backup was stored; `cleanup_failed`: the backup was stored but old backups were not removed. */
export type RemoteSyncOutcome = 'upload_failed' | 'cleanup_failed'

export interface RemoteSyncState {
  lastSyncTime: number | null
  syncing: boolean
  /** Localized summary of the last failed sync. */
  lastSyncError: string | null
  /** Redacted technical cause for Details; null when only a localized summary was recorded. */
  lastSyncCause: SerializedError | null
  lastSyncOutcome: RemoteSyncOutcome | null
}

const IDLE_SYNC_STATE: RemoteSyncState = {
  lastSyncTime: null,
  syncing: false,
  lastSyncError: null,
  lastSyncCause: null,
  lastSyncOutcome: null
}

let backupSyncState: Record<AutoBackupType, RemoteSyncState> = {
  webdav: IDLE_SYNC_STATE,
  s3: IDLE_SYNC_STATE,
  local: IDLE_SYNC_STATE,
  nutstore: IDLE_SYNC_STATE
}
const backupSyncListeners = new Set<() => void>()

export const getBackupSyncState = () => backupSyncState
export const subscribeBackupSyncState = (listener: () => void) => {
  backupSyncListeners.add(listener)
  return () => backupSyncListeners.delete(listener)
}

export const setBackupSyncState = (type: AutoBackupType, patch: Partial<RemoteSyncState>) => {
  // A plain-string error write replaces the whole failure, so a stale cause or outcome cannot outlive it.
  const failureReset = 'lastSyncError' in patch ? { lastSyncCause: null, lastSyncOutcome: null } : {}
  backupSyncState = { ...backupSyncState, [type]: { ...backupSyncState[type], ...failureReset, ...patch } }
  backupSyncListeners.forEach((listener) => listener())
}

const SYNC_OUTCOME_CODES: Record<RemoteSyncOutcome, string> = {
  upload_failed: 'BACKUP_UPLOAD_FAILED',
  cleanup_failed: 'BACKUP_CLEANUP_FAILED'
}

/**
 * Sync-state patch for a failed or partial sync: the localized summary, the outcome, and a redacted
 * technical cause. Without a technical error the summary stands in, tagged with the outcome code.
 */
export function remoteSyncFailure(
  outcome: RemoteSyncOutcome,
  message: string,
  error?: unknown
): Pick<RemoteSyncState, 'lastSyncError' | 'lastSyncCause' | 'lastSyncOutcome'> {
  const serialized = error === undefined ? undefined : diagnosticErrorFromUnknown(error)
  const redact = (text: string | null | undefined) => (text ? redactDiagnosticText(text) : null)
  const statusCode = serialized?.statusCode
  const code = serialized?.code
  return {
    lastSyncError: message,
    lastSyncOutcome: outcome,
    lastSyncCause: {
      name: serialized?.name ?? null,
      message: redact(serialized?.message) ?? message,
      stack: redact(serialized?.stack),
      ...(typeof statusCode === 'number' ? { statusCode } : {}),
      code: isSafeErrorCode(code) ? code : SYNC_OUTCOME_CODES[outcome]
    }
  }
}

export async function recordManualBackupCompletion(type: AutoBackupType): Promise<void> {
  try {
    await ipcApi.request('backup.manual_completion.record', { type })
  } catch (error) {
    logger.error('Failed to record manual backup completion', error as Error)
  }
}

const setWebDAVSyncState = (patch: Partial<RemoteSyncState>) => setBackupSyncState('webdav', patch)
const setS3SyncState = (patch: Partial<RemoteSyncState>) => setBackupSyncState('s3', patch)
const setLocalBackupSyncState = (patch: Partial<RemoteSyncState>) => setBackupSyncState('local', patch)

type ManualBackupOptions = { customFileName?: string }

export async function backup(skipBackupFile = false) {
  const selectFolder = await ipcApi.request('file.select_folder', {})
  if (selectFolder) {
    const filename = `cherry-studio.${dayjs().format(BACKUP_FILENAME_TIMESTAMP_FORMAT)}.zip`
    // Use the direct compatibility archive with the selected full or slim resource set.
    await window.api.backup.backup(filename, selectFolder, skipBackupFile)
    toast.success(i18n.t('message.backup.success'))
  }
}

export async function restore() {
  // notificationService is imported as a module-level singleton
  const file = await window.api.file.open({ filters: [{ name: '备份文件', extensions: ['zip'] }] })

  if (file) {
    try {
      await window.api.backup.restore(file.filePath)

      void notificationService.send({
        id: uuid(),
        type: 'success',
        title: i18n.t('common.success'),
        message: i18n.t('message.restore.success'),
        silent: false,
        timestamp: Date.now(),
        source: 'backup'
      })
      // The main process has committed the restore journal and will relaunch.
      return
    } catch (error) {
      logger.error('restore: Error restoring backup file:', error as Error)
      void popup.error({
        title: i18n.t(getBackupErrorTitleKey(error)),
        content: getLocalizedBackupErrorMessage(error, 'error.backup.file_format'),
        centered: true
      })
    }
  }
}

// 备份到 webdav
export async function backupToWebdav({ customFileName = '' }: ManualBackupOptions = {}) {
  setWebDAVSyncState({ syncing: true, lastSyncError: null })

  const {
    webdavHost,
    webdavUser,
    webdavPass,
    webdavPath,
    webdavMaxBackups,
    webdavSkipBackupFile,
    webdavDisableStream,
    webdavAllowSelfSignedTls
  } = await preferenceService.getMultiple({
    webdavHost: 'data.backup.webdav.host',
    webdavUser: 'data.backup.webdav.user',
    webdavPass: 'data.backup.webdav.pass',
    webdavPath: 'data.backup.webdav.path',
    webdavMaxBackups: 'data.backup.webdav.max_backups',
    webdavSkipBackupFile: 'data.backup.webdav.skip_backup_file',
    webdavDisableStream: 'data.backup.webdav.disable_stream',
    webdavAllowSelfSignedTls: 'data.backup.webdav.allow_self_signed_tls'
  })

  const finalFileName = customFileName
    ? customFileName.endsWith('.zip')
      ? customFileName
      : `${customFileName}.zip`
    : undefined

  // 上传文件 - Use direct backup method (copy IndexedDB/LocalStorage directories)
  try {
    const { result: success, cleanupFailed } = await window.api.backup.backupToWebdav({
      webdavHost,
      webdavUser,
      webdavPass,
      webdavPath,
      fileName: finalFileName,
      maxBackups: webdavMaxBackups,
      skipBackupFile: webdavSkipBackupFile,
      disableStream: webdavDisableStream,
      allowSelfSignedTls: webdavAllowSelfSignedTls
    })
    if (success) {
      await recordManualBackupCompletion('webdav')
      if (cleanupFailed) {
        const message = i18n.t('message.backup.cleanup_failed')
        setWebDAVSyncState(remoteSyncFailure('cleanup_failed', message))
        toast.warning(message)
      } else {
        setWebDAVSyncState({ lastSyncError: null })
        toast.success(i18n.t('message.backup.success'))
      }
    } else {
      const message = i18n.t('message.backup.failed')
      setWebDAVSyncState(remoteSyncFailure('upload_failed', message))
      toast.error(message)
    }
  } catch (error: any) {
    const message = getLocalizedBackupErrorMessage(error, 'message.backup.failed', { tlsCertificateHint: true })
    setWebDAVSyncState(remoteSyncFailure('upload_failed', message, error))
    toast.error(message)
    logger.error('[Backup] backupToWebdav: Error uploading file to WebDAV:', error)
  } finally {
    setWebDAVSyncState({ lastSyncTime: Date.now(), syncing: false })
  }
}

// 从 webdav 恢复
export async function restoreFromWebdav(fileName?: string) {
  const { webdavHost, webdavUser, webdavPass, webdavPath, webdavAllowSelfSignedTls } =
    await preferenceService.getMultiple({
      webdavHost: 'data.backup.webdav.host',
      webdavUser: 'data.backup.webdav.user',
      webdavPass: 'data.backup.webdav.pass',
      webdavPath: 'data.backup.webdav.path',
      webdavAllowSelfSignedTls: 'data.backup.webdav.allow_self_signed_tls'
    })
  await window.api.backup.restoreFromWebdav({
    webdavHost,
    webdavUser,
    webdavPass,
    webdavPath,
    allowSelfSignedTls: webdavAllowSelfSignedTls,
    fileName
  })
  logger.info('[WebDAVBackup] Backup restore staged, app will restart')
}

export async function backupToS3({ customFileName = '' }: ManualBackupOptions = {}) {
  setS3SyncState({ syncing: true, lastSyncError: null })

  const s3Config = await preferenceService.getMultiple({
    autoSync: 'data.backup.s3.auto_sync',
    accessKeyId: 'data.backup.s3.access_key_id',
    secretAccessKey: 'data.backup.s3.secret_access_key',
    endpoint: 'data.backup.s3.endpoint',
    bucket: 'data.backup.s3.bucket',
    region: 'data.backup.s3.region',
    root: 'data.backup.s3.root',
    maxBackups: 'data.backup.s3.max_backups',
    skipBackupFile: 'data.backup.s3.skip_backup_file',
    syncInterval: 'data.backup.s3.sync_interval'
  })
  const finalFileName = customFileName
    ? customFileName.endsWith('.zip')
      ? customFileName
      : `${customFileName}.zip`
    : undefined

  try {
    // Use the direct backup method with the configured full or slim resource set.
    const { result: success, cleanupFailed } = await window.api.backup.backupToS3({
      ...s3Config,
      fileName: finalFileName
    })

    if (success) {
      await recordManualBackupCompletion('s3')
      if (cleanupFailed) {
        const message = i18n.t('message.backup.cleanup_failed')
        setS3SyncState({ lastSyncError: message })
        toast.warning(message)
      } else {
        setS3SyncState({ lastSyncError: null })
        toast.success(i18n.t('message.backup.success'))
      }
    } else {
      const message = i18n.t('message.backup.failed')
      setS3SyncState({ lastSyncError: message })
      toast.error(message)
    }
  } catch (error: any) {
    const message = getLocalizedBackupErrorMessage(error)
    setS3SyncState({ lastSyncError: message })
    logger.error('backupToS3: Error uploading file to S3:', error)
    toast.error(message)
  } finally {
    setS3SyncState({ lastSyncTime: Date.now(), syncing: false })
  }
}

// 从 S3 恢复
export async function restoreFromS3(fileName?: string) {
  const s3Config = await preferenceService.getMultiple({
    autoSync: 'data.backup.s3.auto_sync',
    accessKeyId: 'data.backup.s3.access_key_id',
    secretAccessKey: 'data.backup.s3.secret_access_key',
    endpoint: 'data.backup.s3.endpoint',
    bucket: 'data.backup.s3.bucket',
    region: 'data.backup.s3.region',
    root: 'data.backup.s3.root',
    maxBackups: 'data.backup.s3.max_backups',
    syncInterval: 'data.backup.s3.sync_interval'
  })

  if (!fileName) {
    const files = await window.api.backup.listS3Files(s3Config)
    if (files.length > 0) {
      fileName = files[0].fileName
    }
  }

  if (fileName) {
    await window.api.backup.restoreFromS3({
      ...s3Config,
      fileName
    })
    logger.info('[S3Backup] Backup restore staged, app will restart')
  }
}

/**
 * Backup to local directory
 */
export async function backupToLocal({ customFileName = '' }: ManualBackupOptions = {}) {
  setLocalBackupSyncState({ syncing: true, lastSyncError: null })

  const { localBackupDirSetting, localBackupMaxBackups, localBackupSkipBackupFile } =
    await preferenceService.getMultiple({
      localBackupDirSetting: 'data.backup.local.dir',
      localBackupMaxBackups: 'data.backup.local.max_backups',
      localBackupSkipBackupFile: 'data.backup.local.skip_backup_file'
    })
  const localBackupDir = await ipcApi.request('app.path.resolve', localBackupDirSetting)
  const finalFileName = customFileName
    ? customFileName.endsWith('.zip')
      ? customFileName
      : `${customFileName}.zip`
    : undefined

  try {
    // Use direct backup method (copy IndexedDB/LocalStorage directories)
    const { result, cleanupFailed } = await window.api.backup.backupToLocalDir(finalFileName, {
      localBackupDir,
      maxBackups: localBackupMaxBackups,
      skipBackupFile: localBackupSkipBackupFile
    })

    if (result) {
      await recordManualBackupCompletion('local')
      if (cleanupFailed) {
        const message = i18n.t('message.backup.cleanup_failed')
        setLocalBackupSyncState({ lastSyncError: message })
        toast.warning(message)
      } else {
        setLocalBackupSyncState({ lastSyncError: null })
      }
    } else {
      const message = i18n.t('message.backup.failed')
      setLocalBackupSyncState({
        lastSyncError: message
      })
      void popup.error({ title: message, content: message })
    }

    return result
  } catch (error: any) {
    logger.error('[LocalBackup] Backup failed:', error)
    const message = getLocalizedBackupErrorMessage(error)

    setLocalBackupSyncState({
      lastSyncError: message
    })
    void popup.error({ title: i18n.t('message.backup.failed'), content: message })

    throw error
  } finally {
    setLocalBackupSyncState({ lastSyncTime: Date.now(), syncing: false })
  }
}

export async function restoreFromLocal(fileName: string) {
  const localBackupDirSetting = await preferenceService.get('data.backup.local.dir')
  const localBackupDir = await ipcApi.request('app.path.resolve', localBackupDirSetting)
  await window.api.backup.restoreFromLocalBackup(fileName, localBackupDir)
  logger.info('[LocalBackup] Backup restore staged, app will restart')

  return true
}
