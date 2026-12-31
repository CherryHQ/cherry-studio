import dayjs from 'dayjs'

import { ipcApi } from '@renderer/ipc'
import { BACKUP_FILENAME_TIMESTAMP_FORMAT } from '@shared/types/backup'

export async function createDefaultBackupFileName(): Promise<string> {
  const [deviceType, hostname] = await Promise.all([
    ipcApi.request('system.get_device_type'),
    ipcApi.request('system.get_hostname')
  ])
  const timestamp = dayjs().format(BACKUP_FILENAME_TIMESTAMP_FORMAT)

  return `cherry-studio.${timestamp}.${hostname}.${deviceType}.zip`
}
