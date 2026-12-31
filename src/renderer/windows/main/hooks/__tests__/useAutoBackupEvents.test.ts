import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getBackupSyncState, setBackupSyncState } from '@renderer/services/BackupService'
import { toast } from '@renderer/services/toast'
import type { AutoBackupEvent } from '@shared/types/backup'

import { useAutoBackupEvents } from '../useAutoBackupEvents'

const request = vi.fn()
let emitStateChanged: ((event: AutoBackupEvent) => void) | undefined

beforeEach(() => {
  MockCacheUtils.resetMocks()
  MockUseCacheUtils.resetMocks()
  setBackupSyncState('webdav', { lastSyncError: null, lastSyncTime: null, syncing: false })
  setBackupSyncState('nutstore', { lastSyncError: null, lastSyncTime: null, syncing: false })
  emitStateChanged = undefined
  request.mockReset()
  request.mockImplementation((route: string) =>
    Promise.resolve(route === 'backup.get_auto_sync_state' ? { pendingNotifications: [] } : undefined)
  )
  const on = vi.fn((event: string, handler: (event: AutoBackupEvent) => void) => {
    if (event === 'backup.auto_sync_state_changed') emitStateChanged = handler
    return () => {}
  })
  ;(window as unknown as { api: unknown }).api = { ipcApi: { request, on } }
})

describe('useAutoBackupEvents', () => {
  it('toasts a failed automatic backup pushed over IPC once and acknowledges it', () => {
    renderHook(() => useAutoBackupEvents())
    const failed: AutoBackupEvent = { id: 7, type: 's3', status: 'failed', timestamp: 1, errorMessage: 'boom' }

    act(() => {
      emitStateChanged?.(failed)
      emitStateChanged?.(failed)
    })

    expect(toast.error).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('backup.acknowledge_auto_sync_notification', { type: 's3', id: 7 })
  })

  // Automatic syncs feed the same settings notice, so they need the outcome and the main-process reason.
  it('records the outcome and the main-process reason of automatic backup results', () => {
    MockUseCacheUtils.setSharedCacheValue('backup.auto_sync.state.webdav', {
      id: 1,
      type: 'webdav',
      status: 'failed',
      timestamp: 1,
      errorMessage: 'ECONNRESET socket hang up'
    })
    MockUseCacheUtils.setSharedCacheValue('backup.auto_sync.state.nutstore', {
      id: 2,
      type: 'nutstore',
      status: 'warning',
      timestamp: 2,
      reason: 'cleanup_failed'
    })

    renderHook(() => useAutoBackupEvents())

    const { webdav, nutstore } = getBackupSyncState()
    expect(webdav.lastSyncOutcome).toBe('upload_failed')
    // Main sent only text, so no renderer-side stack may stand in for the fault's own.
    expect(webdav.lastSyncCause).toMatchObject({ message: 'ECONNRESET socket hang up', stack: null })
    expect(nutstore.lastSyncOutcome).toBe('cleanup_failed')
  })

  it('loads pending notifications once per mount, not on every render', () => {
    const { rerender } = renderHook(() => useAutoBackupEvents())
    rerender()
    rerender()

    const snapshotLoads = request.mock.calls.filter(([route]) => route === 'backup.get_auto_sync_state')
    expect(snapshotLoads).toHaveLength(1)
  })
})
