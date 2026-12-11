import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { getI18n } from 'react-i18next'
import { afterEach, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'

import { LocalBackupManager } from '../LocalBackupManager'
import { S3BackupManager } from '../S3BackupManager'
import { WebdavBackupManager } from '../WebdavBackupManager'

vi.unmock('@cherrystudio/ui')

const originalBackup = window.api.backup
afterEach(() => {
  Object.assign(window.api, { backup: originalBackup })
})

it.each([
  [
    'listLocalBackupFiles',
    'deleteLocalBackupFile',
    () => <LocalBackupManager visible onClose={vi.fn()} localBackupDir="/backups" />
  ],
  [
    'listWebdavFiles',
    'deleteWebdavFile',
    () => <WebdavBackupManager visible onClose={vi.fn()} webdavConfig={{ webdavHost: 'https://example.com' }} />
  ],
  [
    'listS3Files',
    'deleteS3File',
    () => (
      <S3BackupManager
        visible
        onClose={vi.fn()}
        s3Config={{
          endpoint: 'https://example.com',
          region: 'us-east-1',
          bucket: 'backups',
          accessKeyId: 'test',
          secretAccessKey: 'test'
        }}
      />
    )
  ]
] as const)('%s keeps only remaining files selected after a partial deletion', async (list, remove, manager) => {
  await getI18n().changeLanguage('en-us')
  const files = ['Monday.zip', 'Tuesday.zip'].map((fileName) => ({
    fileName,
    modifiedTime: '2026-01-05T10:00:00Z',
    size: 128
  }))
  const deleteFile = vi
    .fn()
    .mockResolvedValueOnce(true)
    .mockRejectedValueOnce(new Error('Storage unavailable'))
    .mockResolvedValueOnce(true)
  Object.assign(window.api, {
    backup: {
      [list]: vi.fn().mockResolvedValueOnce(files).mockResolvedValueOnce(files.slice(1)).mockResolvedValue([]),
      [remove]: deleteFile
    }
  })
  vi.mocked(popup.confirm).mockResolvedValueOnce(true).mockResolvedValueOnce(true)
  const user = userEvent.setup()
  render(manager())
  await screen.findByText('Monday.zip')
  await user.click(screen.getByRole('checkbox', { name: 'Select all rows' }))
  await user.click(screen.getByRole('button', { name: /Delete Selected \(2\)/i }))
  const retry = await screen.findByRole('button', { name: /Delete Selected \(1\)/i })
  expect(screen.queryByText('Monday.zip')).toBeNull()
  await user.click(retry)
  await waitFor(() =>
    expect(deleteFile.mock.calls.map(([name]) => name)).toEqual(['Monday.zip', 'Tuesday.zip', 'Tuesday.zip'])
  )
})
