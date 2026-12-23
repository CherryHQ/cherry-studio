import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import type { AppErrorDetailRequest } from '@renderer/services/AppErrorDetailService'
import { remoteSyncFailure, setBackupSyncState } from '@renderer/services/BackupService'

const detailMocks = vi.hoisted(() => ({ open: vi.fn() }))

vi.mock('@renderer/ipc', () => ({
  ipcApi: {
    request: vi.fn(async (route: string) =>
      route === 'nutstore.decrypt_token' ? { username: 'nut', access_token: 'secret' } : undefined
    )
  }
}))

vi.mock('@renderer/services/appErrorDetailOpen', () => ({
  openLoadedErrorDetail: (request: unknown) => detailMocks.open(request),
  showDetailOpenFailed: vi.fn()
}))
vi.mock('@renderer/components/WebdavBackupManager', () => ({ WebdavBackupManager: () => null }))
vi.mock('@renderer/components/WebdavModals', () => ({
  WebdavBackupModal: () => null,
  useWebdavBackupModal: () => ({
    isModalVisible: false,
    handleBackup: vi.fn(),
    handleCancel: vi.fn(),
    backuping: false,
    customFileName: '',
    setCustomFileName: vi.fn(),
    showBackupModal: vi.fn()
  })
}))
vi.mock('@renderer/components/S3BackupManager', () => ({ S3BackupManager: () => null }))
vi.mock('@renderer/components/S3Modals', () => ({
  S3BackupModal: () => null,
  useS3BackupModal: () => ({
    isModalVisible: false,
    handleBackup: vi.fn(),
    handleCancel: vi.fn(),
    backuping: false,
    customFileName: '',
    setCustomFileName: vi.fn(),
    showBackupModal: vi.fn()
  })
}))
vi.mock('@renderer/components/Selector', () => ({ default: () => null }))
vi.mock('@renderer/hooks/useMiniAppPopup', () => ({
  useMiniAppPopup: () => ({ openSmartMiniApp: vi.fn() })
}))
vi.mock('@renderer/hooks/useNutstoreSso', () => ({
  useNutstoreSso: () => vi.fn()
}))
vi.mock('@renderer/services/NutstoreService', () => ({
  backupToNutstore: vi.fn(),
  checkConnection: vi.fn(),
  createDirectory: vi.fn(),
  restoreFromNutstore: vi.fn()
}))

import NutstoreSettings from '../NutstoreSettings'
import S3Settings from '../S3Settings'
import WebDavSettings from '../WebDavSettings'

async function openRequest(): Promise<AppErrorDetailRequest> {
  fireEvent.click(screen.getByRole('button', { name: i18n.t('common.detail') }))
  await waitFor(() => expect(detailMocks.open).toHaveBeenCalled())
  return detailMocks.open.mock.calls.at(-1)?.[0]
}

// A stored sync reason has no stack; a renderer-side Error wrapper would fabricate one.
async function openDetail() {
  const request = await openRequest()
  return {
    localized: request.localizedErrorMessage,
    cause: request.context.message,
    stack: request.context.stack,
    source: request.context.source,
    operation: request.context.operation,
    recordId: request.context.recordId
  }
}

describe('backup sync error details', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    detailMocks.open.mockReset()
  })

  afterEach(async () => {
    cleanup()
    await Promise.resolve()
    setBackupSyncState('webdav', { lastSyncError: null, lastSyncTime: null, syncing: false })
    setBackupSyncState('nutstore', { lastSyncError: null, lastSyncTime: null, syncing: false })
    setBackupSyncState('s3', { lastSyncError: null, lastSyncTime: null, syncing: false })
    vi.unstubAllGlobals()
  })

  it('keeps the WebDAV reason separate from the translated caption', async () => {
    MockUsePreferenceUtils.setPreferenceValue('data.backup.webdav.host', 'https://dav.example')
    MockUsePreferenceUtils.setPreferenceValue('data.backup.webdav.sync_interval', 5)
    setBackupSyncState('webdav', { lastSyncError: 'unauthorized' })
    const { rerender } = render(<WebDavSettings />)

    expect(screen.getByText(i18n.t('settings.data.webdav.syncError'))).toBeInTheDocument()
    expect(screen.queryByText(/unauthorized/)).not.toBeInTheDocument()
    expect(await openDetail()).toEqual({
      localized: i18n.t('settings.data.webdav.syncError'),
      cause: 'unauthorized',
      stack: undefined,
      source: 'settings.data.webdav',
      operation: 'backup.sync',
      recordId: undefined
    })
    const first = detailMocks.open.mock.calls.at(-1)?.[0] as AppErrorDetailRequest
    detailMocks.open.mockClear()
    rerender(<WebDavSettings />)
    expect((await openRequest()).context.id).toBe(first.context.id)
  })

  // Two different upload faults must stay distinguishable in Details, not collapse to one localized line.
  it('opens WebDAV Details with the stored technical cause instead of the localized summary', async () => {
    MockUsePreferenceUtils.setPreferenceValue('data.backup.webdav.host', 'https://dav.example')
    MockUsePreferenceUtils.setPreferenceValue('data.backup.webdav.sync_interval', 5)
    const fault = Object.assign(new Error('Request failed with status code 507'), { statusCode: 507 })
    setBackupSyncState('webdav', remoteSyncFailure('upload_failed', 'Backup failed', fault))
    render(<WebDavSettings />)

    expect(screen.getByText(i18n.t('settings.data.webdav.syncError'))).toBeInTheDocument()
    const { context } = await openRequest()
    expect(context).toMatchObject({
      message: 'Request failed with status code 507',
      statusCode: 507,
      code: 'BACKUP_UPLOAD_FAILED',
      source: 'settings.data.webdav'
    })
  })

  it.each([
    ['webdav', 'data.backup.webdav.host', 'https://dav.example', WebDavSettings],
    ['nutstore', 'data.backup.nutstore.token', 'token', NutstoreSettings]
  ] as const)(
    'tells the user the %s backup itself succeeded when only old-backup cleanup failed',
    async (type, key, value, Page) => {
      MockUsePreferenceUtils.setPreferenceValue(key, value)
      MockUsePreferenceUtils.setPreferenceValue(`data.backup.${type}.sync_interval`, 5)
      MockUsePreferenceUtils.setPreferenceValue('data.backup.nutstore.auto_sync', true)
      const summary = i18n.t('message.backup.cleanup_failed')
      setBackupSyncState(type, remoteSyncFailure('cleanup_failed', summary))
      render(<Page />)

      expect(await screen.findByText(summary)).toBeInTheDocument()
      expect(screen.queryByText(i18n.t('settings.data.webdav.syncError'))).not.toBeInTheDocument()
      const request = await openRequest()
      expect(request.localizedErrorMessage).toBe(summary)
      expect(request.context.code).toBe('BACKUP_CLEANUP_FAILED')
    }
  )

  it('uses the WebDAV caption for Nutstore and isolates its cause', async () => {
    MockUsePreferenceUtils.setPreferenceValue('data.backup.nutstore.token', 'token')
    MockUsePreferenceUtils.setPreferenceValue('data.backup.nutstore.auto_sync', true)
    MockUsePreferenceUtils.setPreferenceValue('data.backup.nutstore.sync_interval', 5)
    setBackupSyncState('nutstore', { lastSyncError: 'quota' })
    render(<NutstoreSettings />)

    expect(await screen.findByText(i18n.t('settings.data.webdav.syncError'))).toBeInTheDocument()
    expect(screen.queryByText(/quota/)).not.toBeInTheDocument()
    expect(await openDetail()).toEqual({
      localized: i18n.t('settings.data.webdav.syncError'),
      cause: 'quota',
      stack: undefined,
      source: 'settings.data.nutstore',
      operation: 'backup.sync',
      recordId: undefined
    })
  })

  it('shows the translated S3 caption and keeps the raw reason on the error', async () => {
    MockUsePreferenceUtils.setPreferenceValue('data.backup.s3.endpoint', 'https://s3.example')
    MockUsePreferenceUtils.setPreferenceValue('data.backup.s3.sync_interval', 5)
    setBackupSyncState('s3', { lastSyncError: 'bucket missing' })
    render(<S3Settings />)

    const caption = i18n.t('settings.data.s3.syncStatus.error')
    expect(screen.getByText(caption)).toBeInTheDocument()
    expect(screen.queryByText(/bucket missing/)).not.toBeInTheDocument()
    expect(await openDetail()).toEqual({
      localized: caption,
      cause: 'bucket missing',
      stack: undefined,
      source: 'settings.data.s3',
      operation: 'backup.sync',
      recordId: undefined
    })

    setBackupSyncState('s3', { lastSyncError: null })
    await waitFor(() => expect(screen.queryByRole('button', { name: i18n.t('common.detail') })).not.toBeInTheDocument())
  })
})
