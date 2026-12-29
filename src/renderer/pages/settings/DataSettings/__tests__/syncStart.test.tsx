import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { t } from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import S3Settings from '../S3Settings'
import WebDavSettings from '../WebDavSettings'

vi.mock('@renderer/components/S3BackupManager', () => ({ S3BackupManager: () => null }))
vi.mock('@renderer/components/WebdavBackupManager', () => ({ WebdavBackupManager: () => null }))
vi.mock('@renderer/hooks/useBackupSyncState', () => ({ useBackupSyncState: () => undefined }))
vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

beforeEach(() => MockUsePreferenceUtils.resetMocks())
afterEach(cleanup)

describe('BackupSyncStartRow integration', () => {
  it('persists and clears data.backup.webdav.sync_start when automatic backup is enabled', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'data.backup.webdav.host': 'https://dav.example.test',
      'data.backup.webdav.auto_sync': true,
      'data.backup.webdav.sync_interval': 360,
      'data.backup.webdav.sync_start': null
    })

    const { rerender } = render(<WebDavSettings />)
    const timeInput = screen.getByLabelText(t('settings.data.backup.syncStart.label'))
    expect(timeInput).toBeEnabled()

    fireEvent.change(timeInput, { target: { value: '18:30' } })
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.webdav.sync_start')).toBe(1110)
    })

    rerender(<WebDavSettings />)
    const clearButton = screen.getByRole('button', { name: t('common.clear') })
    fireEvent.click(clearButton)
    await waitFor(() => {
      expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.webdav.sync_start')).toBeNull()
    })
  })

  it('disables the start time control when automatic backup is off or config is incomplete', () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'data.backup.s3.endpoint': 'https://s3.example.test',
      'data.backup.s3.region': 'us-east-1',
      'data.backup.s3.bucket': 'backups',
      'data.backup.s3.access_key_id': 'key',
      'data.backup.s3.secret_access_key': 'secret',
      'data.backup.s3.sync_interval': 0
    })

    const { rerender } = render(<S3Settings />)
    const timeInput = screen.getByLabelText(t('settings.data.backup.syncStart.label'))
    expect(timeInput).toBeDisabled()

    MockUsePreferenceUtils.setPreferenceValue('data.backup.s3.sync_interval', 60)
    rerender(<S3Settings />)
    expect(timeInput).toBeEnabled()

    MockUsePreferenceUtils.setPreferenceValue('data.backup.s3.bucket', '')
    rerender(<S3Settings />)
    expect(timeInput).toBeDisabled()
  })
})
