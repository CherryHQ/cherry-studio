import { describe, expect, it, vi } from 'vitest'

import { legacyBackupManager } from '@main/services/LegacyBackupManager'
import { IpcError } from '@shared/ipc/errors/IpcError'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { markReportingHandled } from '@shared/utils/errorReporting'

import { backupHandlers } from '../backup'

vi.mock('@main/services/LegacyBackupManager', () => ({ legacyBackupManager: { exportConfiguration: vi.fn() } }))

describe('backup.export_configuration', () => {
  const request = () =>
    backupHandlers['backup.export_configuration'](
      { destinationPath: AbsoluteFilePathSchema.parse(process.cwd()) },
      { senderId: null }
    )

  it.each([
    'BACKUP_OPERATION_BUSY',
    'BACKUP_ACTIVE_WRITERS',
    'BACKUP_BACKGROUND_TASKS',
    'BACKUP_CONFIGURATION_INVALID',
    'BACKUP_CONFIGURATION_INCOMPATIBLE',
    'BACKUP_CONFIGURATION_CONFLICT'
  ])('preserves %s and its reporting owner', async (code) => {
    const error = new Error(`${code}: detail`)
    markReportingHandled(error)
    vi.mocked(legacyBackupManager.exportConfiguration).mockRejectedValueOnce(error)
    const result = request()
    await expect(result).rejects.toBeInstanceOf(IpcError)
    await expect(result).rejects.toMatchObject({ code, message: error.message, reportingHandled: true })
  })

  it('passes available bytes as disk-full data', async () => {
    vi.mocked(legacyBackupManager.exportConfiguration).mockRejectedValueOnce(new Error('BACKUP_DISK_FULL:0'))
    await expect(request()).rejects.toMatchObject({ code: 'BACKUP_DISK_FULL', data: { availableBytes: 0 } })
  })

  it('classifies ENOSPC when the free space cannot be read', async () => {
    vi.mocked(legacyBackupManager.exportConfiguration).mockRejectedValueOnce(
      Object.assign(new Error('write failed'), { code: 'ENOSPC' })
    )
    await expect(request()).rejects.toMatchObject({ code: 'BACKUP_DISK_FULL' })
  })

  it('leaves unexpected errors to the router', async () => {
    const error = new Error('Unexpected path BACKUP_CONFIGURATION_INVALID')
    vi.mocked(legacyBackupManager.exportConfiguration).mockRejectedValueOnce(error)
    await expect(request()).rejects.toBe(error)
  })
})
