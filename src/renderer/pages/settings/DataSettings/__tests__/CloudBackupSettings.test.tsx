import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { t } from 'i18next'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'

import S3Settings from '../S3Settings'
import WebDavSettings from '../WebDavSettings'

vi.mock('@renderer/components/S3BackupManager', () => ({ S3BackupManager: () => null }))
vi.mock('@renderer/components/WebdavBackupManager', () => ({ WebdavBackupManager: () => null }))
vi.mock('@renderer/hooks/useBackupSyncState', () => ({ useBackupSyncState: () => undefined }))
vi.mock('@cherrystudio/ui', (importOriginal) => importOriginal())

const backupTarget = {
  region: 'us-east-1',
  bucket: 'test-backups'
}

beforeEach(() => MockUsePreferenceUtils.resetMocks())
afterEach(cleanup)

describe('S3Settings', () => {
  const scrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
  beforeAll(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
  })
  afterAll(() => {
    if (scrollIntoView) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', scrollIntoView)
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  })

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

  it('submits the endpoint and replacement secret together only on Save', async () => {
    const save = vi.spyOn(preferenceService, 'setMultiple').mockResolvedValue(undefined)
    try {
      const user = userEvent.setup()
      render(<S3Settings />)
      const endpoint = screen.getByLabelText(t('settings.data.s3.endpoint.label'))
      await user.clear(endpoint)
      await user.type(endpoint, 'https://new.example.test')
      expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.s3.endpoint')).toBe('https://s3.example.test')
      expect(screen.getByRole('button', { name: t('settings.data.s3.backup.manager.button') })).toBeDisabled()
      await user.type(screen.getByLabelText(t('settings.data.s3.secretAccessKey.label')), 'replacement')
      expect(save).not.toHaveBeenCalled()
      await user.click(screen.getByRole('button', { name: t('common.save') }))
      expect(save).toHaveBeenCalledExactlyOnceWith(
        { 'data.backup.s3.endpoint': 'https://new.example.test', 'data.backup.s3.secret_access_key': 'replacement' },
        { optimistic: false }
      )
    } finally {
      save.mockRestore()
    }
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

  it.each(['region', 'bucket'] as const)('lets users turn off active backups with no %s', async (field) => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      [`data.backup.s3.${field}`]: '',
      'data.backup.s3.auto_sync': true
    })
    const { rerender } = render(<S3Settings />)

    const interval = screen.getByRole('combobox', { name: t('settings.data.s3.autoSync.label') })
    expect(interval).toBeEnabled()
    interval.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('option', { name: t('settings.data.s3.autoSync.minute', { count: 5 }) })).toHaveAttribute(
      'aria-disabled',
      'true'
    )
    await user.click(screen.getByRole('option', { name: t('settings.data.s3.autoSync.off') }))
    await waitFor(() => expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.s3.auto_sync')).toBe(false))
    expect(MockUsePreferenceUtils.getPreferenceValue('data.backup.s3.sync_interval')).toBe(0)
    rerender(<S3Settings />)
    expect(interval).toBeDisabled()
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
