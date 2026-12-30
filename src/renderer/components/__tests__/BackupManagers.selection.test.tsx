import { act, render, screen, waitFor } from '@testing-library/react'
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

const managers = [
  [
    'listLocalBackupFiles',
    'deleteLocalBackupFile',
    (path = '/backups', visible = true) => (
      <LocalBackupManager visible={visible} onClose={vi.fn()} localBackupDir={path} />
    )
  ],
  [
    'listWebdavFiles',
    'deleteWebdavFile',
    (path = '/backups', visible = true) => (
      <WebdavBackupManager
        visible={visible}
        onClose={vi.fn()}
        webdavConfig={{ webdavHost: 'https://example.com', webdavPath: path }}
      />
    )
  ],
  [
    'listS3Files',
    'deleteS3File',
    (path = '/backups', visible = true) => (
      <S3BackupManager
        visible={visible}
        onClose={vi.fn()}
        s3Config={{
          endpoint: 'https://example.com',
          region: 'us-east-1',
          bucket: 'backups',
          root: path,
          accessKeyId: 'test',
          secretAccessKey: 'test'
        }}
      />
    )
  ]
] as const

it.each(managers)('%s ignores a late listing from the previous backup location', async (list, _, manager) => {
  const file = { fileName: 'Work.zip', modifiedTime: '2026-01-05T10:00:00Z', size: 128 }
  const old = Promise.withResolvers<(typeof file)[]>()
  Object.assign(window.api, { backup: { [list]: vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue([file]) } })

  const view = render(manager('/home'))
  view.rerender(manager('/home', false))
  view.rerender(manager('/work'))
  await screen.findByText('Work.zip')
  await act(async () => old.resolve([{ ...file, fileName: 'Home.zip' }]))

  expect(screen.queryByText('Home.zip')).toBeNull()
  expect(screen.getByText('Work.zip')).toBeVisible()
})

it.each(managers)('%s clears old files even when the new location fails to load', async (list, _, manager) => {
  const files = [{ fileName: 'Home.zip', modifiedTime: '2026-01-05T10:00:00Z', size: 128 }]
  const read = vi.fn().mockResolvedValueOnce(files).mockRejectedValueOnce(new Error('Storage unavailable'))
  Object.assign(window.api, { backup: { [list]: read } })

  const view = render(manager('/home'))
  await screen.findByText('Home.zip')
  view.rerender(manager('/work'))
  await screen.findByText(getI18n().t('common.no_results'))
  expect(screen.queryByText('Home.zip')).toBeNull()
})

it.each(managers)('%s keeps only remaining files selected after a partial deletion', async (list, remove, manager) => {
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
