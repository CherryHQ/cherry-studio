import { beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'

import { getBackupSyncState } from '../BackupService'
import { backupToNutstore, restoreFromNutstore } from '../NutstoreService'

const mocks = vi.hoisted(() => ({
  ipcRequest: vi.fn(),
  backupToWebdav: vi.fn(),
  restoreFromWebdav: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

describe('restoreFromNutstore', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await preferenceService.set('data.backup.nutstore.token', 'encrypted-token')
    await preferenceService.set('data.backup.nutstore.path', '/cherry-studio')
    mocks.ipcRequest.mockResolvedValue({ username: 'user', userid: '1', access_token: 'access-token' })
    Object.assign(window.api, {
      backup: { backupToWebdav: mocks.backupToWebdav, restoreFromWebdav: mocks.restoreFromWebdav }
    })
  })

  it('propagates restore failures to the backup manager UI', async () => {
    const error = new Error('Unsupported backup version')
    mocks.restoreFromWebdav.mockRejectedValue(error)

    await expect(restoreFromNutstore('backup.zip')).rejects.toBe(error)
  })
})

describe('backupToNutstore', () => {
  beforeEach(async () => {
    vi.clearAllMocks()
    await preferenceService.set('data.backup.nutstore.token', 'encrypted-token')
    mocks.ipcRequest.mockResolvedValue({ username: 'user', userid: '1', access_token: 'access-token' })
    Object.assign(window.api, { backup: { backupToWebdav: mocks.backupToWebdav } })
  })

  // An upload that reports failure without throwing has no stack; a renderer-made Error would invent one.
  it('records an unthrown upload failure without a fabricated stack', async () => {
    mocks.backupToWebdav.mockResolvedValue({ result: false, cleanupFailed: false })

    await backupToNutstore()

    expect(getBackupSyncState().nutstore).toMatchObject({
      lastSyncOutcome: 'upload_failed',
      lastSyncCause: { stack: null, code: 'BACKUP_UPLOAD_FAILED' }
    })
  })

  it('records that the backup was stored when only old-backup cleanup failed', async () => {
    mocks.backupToWebdav.mockResolvedValue({ result: true, cleanupFailed: true })

    await backupToNutstore()

    expect(getBackupSyncState().nutstore.lastSyncOutcome).toBe('cleanup_failed')
  })
})
