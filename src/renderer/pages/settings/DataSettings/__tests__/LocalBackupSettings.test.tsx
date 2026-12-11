import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import i18n from '@renderer/i18n/resolver'
import type { AppErrorDetailRequest } from '@renderer/services/AppErrorDetailService'
import { setBackupSyncState } from '@renderer/services/BackupService'
import { toast } from '@renderer/services/toast'

const detailMocks = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('@renderer/services/appErrorDetailOpen', () => ({
  openLoadedErrorDetail: (request: unknown) => detailMocks.open(request),
  showDetailOpenFailed: vi.fn()
}))

vi.mock('@renderer/components/LocalBackupManager', () => ({ LocalBackupManager: () => null }))
vi.mock('@renderer/components/LocalBackupModals', () => ({
  LocalBackupModal: () => null,
  useLocalBackupModal: () => ({
    isModalVisible: false,
    handleBackup: vi.fn(),
    handleCancel: vi.fn(),
    backuping: false,
    customFileName: '',
    setCustomFileName: vi.fn(),
    showBackupModal: vi.fn()
  })
}))

import LocalBackupSettings from '../LocalBackupSettings'

function lastDetailRequest(): AppErrorDetailRequest {
  const [request] = detailMocks.open.mock.lastCall ?? []
  return request
}

const appInfo = {
  version: 'test',
  isPackaged: true,
  appPath: '/mock/app',
  homePath: '/mock/home',
  notesPath: '/mock/notes',
  configPath: '/mock/config',
  appDataPath: '/mock/userData',
  resourcesPath: '/mock/resources',
  logsPath: '/mock/logs',
  arch: 'arm64',
  isPortable: false,
  installPath: '/mock/install'
}

describe('LocalBackupSettings', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    MockUsePreferenceUtils.setPreferenceValue('data.backup.local.dir', '/saved-backups')
    vi.stubGlobal('api', {
      ipcApi: {
        request: vi.fn(async (route: string, input?: unknown) => {
          switch (route) {
            case 'app.get_info':
              return { ok: true, data: appInfo }
            case 'app.path.resolve':
              return { ok: true, data: input }
            case 'app.path.is_inside': {
              const { childPath, parentPath } = input as { childPath: string; parentPath: string }
              return { ok: true, data: childPath.startsWith(parentPath) }
            }
            case 'app.path.has_write_permission':
              return { ok: true, data: true }
            default:
              return { ok: true, data: undefined }
          }
        }),
        on: vi.fn(() => () => {})
      }
    })
  })

  afterEach(() => {
    setBackupSyncState('local', { lastSyncError: null, lastSyncTime: null, syncing: false })
    cleanup()
    vi.unstubAllGlobals()
  })

  it('does not persist an unsafe directory while the user is editing it', async () => {
    const user = userEvent.setup()
    render(<LocalBackupSettings />)

    const input = screen.getByRole('textbox')
    await user.clear(input)
    await user.type(input, '/mock/userData/partial-path')

    expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.local.dir')).toBe('/saved-backups')

    await user.tab()

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledOnce()
    })
    expect(toast.error).toHaveBeenCalledWith(i18n.t('settings.data.local.directory.select_error_app_data_path'))
    expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.local.dir')).toBe('/saved-backups')
    expect(input).toHaveValue('/saved-backups')
  })

  it('shows the translated sync failure caption and keeps the reason behind details', async () => {
    MockUsePreferenceUtils.setPreferenceValue('data.backup.local.sync_interval', 5)
    setBackupSyncState('local', { lastSyncError: 'disk full' })
    const { rerender } = render(<LocalBackupSettings />)

    expect(screen.getByText(i18n.t('settings.data.local.syncError'))).toBeInTheDocument()
    expect(screen.queryByText(/disk full/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.detail') }))
    await waitFor(() => expect(detailMocks.open).toHaveBeenCalled())
    const first = lastDetailRequest()
    expect(first.localizedErrorMessage).toBe(i18n.t('settings.data.local.syncError'))
    expect(first.context.message).toBe('disk full')
    expect(first.context.stack).toBeUndefined()
    expect(first.context.source).toBe('settings.data.local')
    expect(first.context.operation).toBe('backup.sync')

    detailMocks.open.mockClear()
    rerender(<LocalBackupSettings />)
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.detail') }))
    await waitFor(() => expect(detailMocks.open).toHaveBeenCalled())
    expect(lastDetailRequest().context.id).toBe(first.context.id)

    setBackupSyncState('local', { lastSyncError: 'permission denied' })
    rerender(<LocalBackupSettings />)
    detailMocks.open.mockClear()
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.detail') }))
    await waitFor(() => expect(lastDetailRequest()?.context.message).toBe('permission denied'))
    expect(lastDetailRequest().context.id).not.toBe(first.context.id)
  })
})
