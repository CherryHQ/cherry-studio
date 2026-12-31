import { beforeEach, describe, expect, it, vi } from 'vitest'

import { backupToWebdav, getBackupSyncState, setBackupSyncState } from '../BackupService'

const mocks = vi.hoisted(() => ({
  backupToWebdav: vi.fn(),
  ipcRequest: vi.fn()
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.ipcRequest }
}))

describe('backupToWebdav sync state', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setBackupSyncState('webdav', { lastSyncError: null, lastSyncTime: null, syncing: false })
    Object.assign(window.api, { backup: { backupToWebdav: mocks.backupToWebdav } })
  })

  // Details must show the fault itself, with local paths redacted, not only the localized summary.
  it('records the redacted technical cause of a failed upload', async () => {
    mocks.backupToWebdav.mockRejectedValue(new Error('EACCES: permission denied, open /Users/alice/tmp/backup.zip'))

    await backupToWebdav()

    const state = getBackupSyncState().webdav
    expect(state.lastSyncOutcome).toBe('upload_failed')
    expect(state.lastSyncError).toBeTruthy()
    expect(state.lastSyncCause?.message).toBe('EACCES: permission denied, open ~/tmp/backup.zip')
    expect(JSON.stringify(state.lastSyncCause)).not.toContain('alice')
  })

  it('records that the backup was stored when only old-backup cleanup failed', async () => {
    mocks.backupToWebdav.mockResolvedValue({ result: true, cleanupFailed: true })

    await backupToWebdav()

    expect(getBackupSyncState().webdav).toMatchObject({
      lastSyncOutcome: 'cleanup_failed',
      lastSyncCause: expect.objectContaining({ code: 'BACKUP_CLEANUP_FAILED' })
    })
  })
})
