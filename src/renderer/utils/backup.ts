import type { Key } from 'react'

import i18n from '@renderer/i18n/resolver'
import { formatFileSize } from '@renderer/utils/file'
import { backupErrorCodes } from '@shared/ipc/errors/backup'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { BACKUP_NEWER_VERSION_ERROR_CODE, BACKUP_WEBDAV_TOO_LARGE_ERROR_CODE } from '@shared/types/backup'

export function retainListedBackupKeys(keys: Key[], files: ReadonlyArray<{ fileName: string }>): Key[] {
  const listed = new Set(files.map((file) => file.fileName))
  return keys.filter((key) => listed.has(String(key)))
}

type BackupErrorFallbackKey =
  | 'error.backup.file_format'
  | 'message.backup.failed'
  | 'message.restore.failed'
  | 'settings.data.local.backup.manager.restore.error'
  | 'settings.data.webdav.backup.manager.restore.error'
  | 'settings.data.webdav.backup.manager.fetch.error'
  | 'settings.data.webdav.backup.manager.delete.error'

// error.code is lost crossing IPC, so match on message text. Chain-trust
// failures only — expiry/hostname issues need a cert fix, not a bypass.
const TLS_CERTIFICATE_FAILURE_PATTERNS = [
  'unable to verify the first certificate',
  'unable to get local issuer certificate',
  'unable to get issuer certificate',
  'self-signed certificate',
  'self signed certificate'
]

function isTlsCertificateFailure(error: unknown): boolean {
  if (!(error instanceof Error) || !error.message) return false
  const message = error.message.toLowerCase()
  return TLS_CERTIFICATE_FAILURE_PATTERNS.some((pattern) => message.includes(pattern))
}

// Closed set: every key this mapper can select, so a typo cannot compile.
type BackupMessageKey =
  | BackupErrorFallbackKey
  | 'backup.error.active_data_writers'
  | 'backup.error.background_tasks'
  | 'backup.error.disk_full'
  | 'backup.error.newer_version'
  | 'backup.error.operation_busy'
  | 'backup.error.configuration_invalid'
  | 'backup.error.configuration_incompatible'
  | 'backup.error.configuration_conflict'
  | 'backup.error.webdav_too_large'
  | 'backup.error.webdav_tls_certificate'

const backupMessages = new Map<string, BackupMessageKey>([
  [backupErrorCodes.CONFIGURATION_INVALID, 'backup.error.configuration_invalid'],
  [backupErrorCodes.CONFIGURATION_INCOMPATIBLE, 'backup.error.configuration_incompatible'],
  [backupErrorCodes.CONFIGURATION_CONFLICT, 'backup.error.configuration_conflict'],
  [backupErrorCodes.OPERATION_BUSY, 'backup.error.operation_busy'],
  [backupErrorCodes.BACKGROUND_TASKS, 'backup.error.background_tasks'],
  [backupErrorCodes.ACTIVE_WRITERS, 'backup.error.active_data_writers'],
  [backupErrorCodes.DISK_FULL, 'backup.error.disk_full']
])

function resolveBackupErrorKey(error: unknown): BackupMessageKey | null {
  if (!(error instanceof Error)) return null
  if (error instanceof IpcError) {
    const key = backupMessages.get(error.code)
    if (key) return key
  }
  // Legacy invoke channels only preserve the message.
  for (const [code, key] of backupMessages) {
    if (error.message.includes(code)) return key
  }
  if (error.message.includes(BACKUP_WEBDAV_TOO_LARGE_ERROR_CODE)) return 'backup.error.webdav_too_large'
  if (error.message.includes(BACKUP_NEWER_VERSION_ERROR_CODE)) return 'backup.error.newer_version'
  if (error.name === 'BackupOperationBusyError') return 'backup.error.operation_busy'
  return null
}

export function getLocalizedBackupErrorMessage(
  error: unknown,
  fallbackKey: BackupErrorFallbackKey = 'message.backup.failed',
  options?: { tlsCertificateHint?: boolean }
): string {
  const errorMessage = error instanceof Error ? error.message : ''
  const errorCode =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined

  const resolvedKey = resolveBackupErrorKey(error)
  if (resolvedKey === 'backup.error.disk_full') {
    const data = error instanceof IpcError && error.code === backupErrorCodes.DISK_FULL ? error.data : undefined
    const available =
      data && typeof data === 'object' && 'availableBytes' in data && typeof data.availableBytes === 'number'
        ? data.availableBytes
        : Number(errorMessage.match(new RegExp(`${backupErrorCodes.DISK_FULL}:(\\d+)`))?.[1])
    if (Number.isFinite(available) && available >= 0) {
      return i18n.t('backup.error.disk_full_with_available', { available: formatFileSize(available) })
    }
  }
  if (resolvedKey) {
    return i18n.t(resolvedKey)
  }

  let messageKey: BackupMessageKey = fallbackKey
  if (errorCode === 'ENOSPC' || errorMessage.includes('ENOSPC') || /no space left on device/i.test(errorMessage)) {
    messageKey = 'backup.error.disk_full'
  } else if (options?.tlsCertificateHint === true && isTlsCertificateFailure(error)) {
    // Scoped to WebDAV callers: the guidance points at the WebDAV self-signed
    // switch, which does not exist for S3/local/nutstore transports.
    messageKey = 'backup.error.webdav_tls_certificate'
  }

  return i18n.t(messageKey)
}

export function getBackupErrorTitleKey(error: unknown): string {
  return resolveBackupErrorKey(error) ?? 'error.backup.file_format'
}
