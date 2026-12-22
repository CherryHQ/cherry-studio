import { application } from '@application'
import { legacyBackupManager } from '@main/services/LegacyBackupManager'
import { backupErrorCodes } from '@shared/ipc/errors/backup'
import { IpcError } from '@shared/ipc/errors/IpcError'
import type { backupRequestSchemas } from '@shared/ipc/schemas/backup'
import type { IpcHandlersFor } from '@shared/ipc/types'
import { hasReportingOwner, markReportingHandled } from '@shared/utils/errorReporting'

export const backupHandlers: IpcHandlersFor<typeof backupRequestSchemas> = {
  'backup.export_configuration': async ({ destinationPath }) => {
    try {
      return { filePath: await legacyBackupManager.exportConfiguration(destinationPath) }
    } catch (error) {
      if (!(error instanceof Error)) throw error
      const [prefix, detail] = error.message.split(':', 2)
      const code =
        'code' in error && error.code === 'ENOSPC'
          ? backupErrorCodes.DISK_FULL
          : Object.values(backupErrorCodes).find((value) => value === prefix)
      if (!code) throw error

      const data =
        prefix === backupErrorCodes.DISK_FULL && detail !== undefined && /^\d+$/.test(detail)
          ? { availableBytes: Number(detail) }
          : undefined
      const failure = new IpcError(code, error.message, data)
      if (hasReportingOwner(error)) markReportingHandled(failure)
      throw failure
    }
  },
  'backup.get_auto_sync_state': async () => application.get('AutoBackupService').getStateSnapshot(),
  'backup.acknowledge_auto_sync_notification': async ({ type, id }) => {
    application.get('AutoBackupService').acknowledgeNotification(type, id)
  },
  'backup.manual_completion.record': async ({ type }) => {
    application.get('AutoBackupService').recordManualBackupCompletion(type)
  }
}
