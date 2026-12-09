import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render, screen } from '@testing-library/react'
import { t } from 'i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import S3Settings from '../S3Settings'
import WebDavSettings from '../WebDavSettings'

vi.mock('@renderer/components/S3BackupManager', () => ({ S3BackupManager: () => null }))
vi.mock('@renderer/components/WebdavBackupManager', () => ({ WebdavBackupManager: () => null }))
vi.mock('@renderer/hooks/useBackupSyncState', () => ({ useBackupSyncState: () => undefined }))

const backupTarget = {
  region: 'us-east-1',
  bucket: 'test-backups'
}

beforeEach(() => MockUsePreferenceUtils.resetMocks())
afterEach(cleanup)

describe('S3Settings', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'data.backup.s3.endpoint': 'https://s3.example.test',
      'data.backup.s3.region': backupTarget.region,
      'data.backup.s3.bucket': backupTarget.bucket,
      'data.backup.s3.access_key_id': 'test-id',
      'data.backup.s3.secret_access_key': 'test-key',
      'data.backup.s3.sync_interval': 15
    })
  })

  it.each(['region', 'bucket'] as const)('keeps the saved interval disabled while %s is missing', (field) => {
    const preference = `data.backup.s3.${field}` as const
    MockUsePreferenceUtils.setPreferenceValue(preference, '')

    const { rerender } = render(<S3Settings />)
    const backupControls = [
      screen.getByLabelText(t('settings.data.s3.autoSync.label')),
      screen.getByRole('button', { name: t('settings.general.backup.button') }),
      screen.getByRole('button', { name: t('settings.data.s3.backup.manager.button') })
    ]

    for (const control of backupControls) expect(control).toBeDisabled()
    expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.s3.sync_interval')).toBe(15)

    MockUsePreferenceUtils.setPreferenceValue(preference, backupTarget[field])
    rerender(<S3Settings />)

    for (const control of backupControls) expect(control).toBeEnabled()
    expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.s3.sync_interval')).toBe(15)
  })
})

it('enables WebDAV manual and automatic backup once the host is set', () => {
  MockUsePreferenceUtils.setPreferenceValue('data.backup.webdav.host', '')
  MockUsePreferenceUtils.setPreferenceValue('data.backup.webdav.sync_interval', 15)

  const { rerender } = render(<WebDavSettings />)
  const backupControls = [
    screen.getByRole('button', { name: t('settings.general.backup.button') }),
    screen.getByRole('button', { name: t('settings.general.restore.button') }),
    screen.getByLabelText(t('settings.data.webdav.autoSync.label'))
  ]

  for (const control of backupControls) expect(control).toBeDisabled()

  MockUsePreferenceUtils.setPreferenceValue('data.backup.webdav.host', 'https://dav.example.test')
  rerender(<WebDavSettings />)

  for (const control of backupControls) expect(control).toBeEnabled()
  expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.webdav.sync_interval')).toBe(15)
})
