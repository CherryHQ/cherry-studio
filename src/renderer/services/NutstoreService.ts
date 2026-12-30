/**
 * @deprecated v2 replacement pending. Like BackupService, this currently uses the retained v1
 * compatibility engine for real archives.
 */
import { type CreateDirectoryOptions } from 'webdav'

import { loggerService } from '@logger'
import i18n from '@renderer/i18n/resolver'
import { ipcApi } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { getLocalizedBackupErrorMessage } from '@renderer/utils/backup'
import { NUTSTORE_HOST } from '@shared/utils/nutstore'

import { recordManualBackupCompletion, type RemoteSyncState, setBackupSyncState } from './BackupService'

const logger = loggerService.withContext('NutstoreService')

const setNutstoreSyncState = (patch: Partial<RemoteSyncState>) => {
  setBackupSyncState('nutstore', patch)
}

export async function checkConnection() {
  return ipcApi.request('backup.nutstore.check_connection')
}

export async function backupToNutstore({ customFileName = '' }: { customFileName?: string } = {}) {
  const finalFileName = customFileName
    ? customFileName.endsWith('.zip')
      ? customFileName
      : `${customFileName}.zip`
    : undefined

  setNutstoreSyncState({ syncing: true, lastSyncError: null })

  try {
    const { result: isSuccess, cleanupFailed } = await window.api.backup.backupToWebdav({
      webdavHost: NUTSTORE_HOST,
      fileName: finalFileName
    })

    if (isSuccess) {
      await recordManualBackupCompletion('nutstore')
      if (cleanupFailed) {
        const message = i18n.t('message.backup.cleanup_failed')
        setNutstoreSyncState({ lastSyncError: message })
        toast.warning(message)
      } else {
        setNutstoreSyncState({ lastSyncError: null })
        toast.success(i18n.t('message.backup.success'))
      }
    } else {
      throw new Error(i18n.t('message.backup.failed'))
    }
  } catch (error) {
    logger.error('[Nutstore] Backup failed:', error as Error)
    const message = getLocalizedBackupErrorMessage(error)
    setNutstoreSyncState({ lastSyncError: message })
    toast.error(message)
  } finally {
    setNutstoreSyncState({ lastSyncTime: Date.now(), syncing: false })
  }
}

export async function restoreFromNutstore(fileName?: string) {
  await window.api.backup.restoreFromWebdav({ webdavHost: NUTSTORE_HOST, fileName })
  logger.info('[Nutstore] Backup restore staged, app will restart')
}

export async function createDirectory(path: string, options?: CreateDirectoryOptions) {
  await window.api.backup.createDirectory({ webdavHost: NUTSTORE_HOST }, path, options)
}
