import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { getI18n } from 'react-i18next'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { popup } from '@renderer/services/popup'

import { LocalBackupManager } from '../LocalBackupManager'
import { OverflowTooltip } from '../OverflowTooltip'
import { S3BackupManager } from '../S3BackupManager'
import { WebdavBackupManager } from '../WebdavBackupManager'

vi.unmock('@cherrystudio/ui')

const longName = 'cherry-studio.backup.2026-12-29.with-a-long-description.zip'
const shortName = 'short.zip'
const originalBackup = window.api.backup

beforeEach(async () => {
  await getI18n().changeLanguage('en-us')
  // jsdom has no layout; only the long filename exceeds the available text width.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(160)
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return this.textContent === longName ? 420 : 80
  })
})

afterEach(() => {
  Object.assign(window.api, { backup: originalBackup })
  vi.restoreAllMocks()
})

// Catches static filenames that reveal their full text only on pointer hover (#26145).
it.each([
  [
    'local',
    'listLocalBackupFiles',
    (restoreMethod: (name: string) => Promise<void>) => (
      <LocalBackupManager visible onClose={vi.fn()} localBackupDir="/backups" restoreMethod={restoreMethod} />
    )
  ],
  [
    'WebDAV',
    'listWebdavFiles',
    (restoreMethod: (name: string) => Promise<void>) => (
      <WebdavBackupManager
        visible
        onClose={vi.fn()}
        webdavConfig={{ webdavHost: 'https://example.com' }}
        restoreMethod={restoreMethod}
      />
    )
  ],
  [
    'S3',
    'listS3Files',
    (restoreMethod: (name: string) => Promise<void>) => (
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
        restoreMethod={restoreMethod}
      />
    )
  ]
] as const)(
  '%s reveals truncated filenames by keyboard without adding stops for short names',
  async (_, list, manager) => {
    Object.assign(window.api, {
      backup: {
        [list]: vi
          .fn()
          .mockResolvedValue(
            [longName, shortName].map((fileName) => ({ fileName, modifiedTime: '2026-12-29T10:00:00Z', size: 128 }))
          )
      }
    })
    const restore = vi.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()
    render(manager(restore))
    const filename = await screen.findByText(longName)
    for (let stop = 0; stop < 12 && document.activeElement !== filename; stop++) {
      await user.tab()
    }
    expect(filename).toHaveFocus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent(longName)

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument())
    expect(filename).toHaveFocus()
    await user.tab()
    expect(screen.getAllByRole('button', { name: 'Restore' })[0]).toHaveFocus()
    await user.tab()
    await user.tab()
    expect(within(screen.getByRole('row', { name: new RegExp(shortName) })).getByRole('checkbox')).toHaveFocus()
    await user.tab()
    expect(screen.getAllByRole('button', { name: 'Restore' })[1]).toHaveFocus()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

    await user.hover(filename)
    expect(await screen.findByRole('tooltip')).toHaveTextContent(longName)

    vi.mocked(popup.confirm).mockResolvedValueOnce(true)
    await user.click(screen.getAllByRole('button', { name: 'Restore' })[0])
    await waitFor(() => expect(restore).toHaveBeenCalledWith(longName))
  }
)

it('keeps existing OverflowTooltip consumers out of the tab order unless they opt in', async () => {
  const user = userEvent.setup()
  render(
    <>
      <button type="button">Before</button>
      <OverflowTooltip content={longName}>
        <span>{longName}</span>
      </OverflowTooltip>
      <button type="button">After</button>
    </>
  )
  await user.tab()
  expect(screen.getByRole('button', { name: 'Before' })).toHaveFocus()
  await user.tab()
  expect(screen.getByRole('button', { name: 'After' })).toHaveFocus()
  await user.hover(screen.getByText(longName))
  expect(await screen.findByRole('tooltip')).toHaveTextContent(longName)
})
