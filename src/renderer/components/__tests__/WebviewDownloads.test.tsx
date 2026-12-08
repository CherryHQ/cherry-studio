// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { BrowserDownloadSummary } from '@shared/ipc/schemas/browser'

import { WebviewDownloads } from '../WebviewDownloads'

vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() },
  useIpcOn: vi.fn()
}))

const i18n = createInstance()

beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})

beforeEach(() => {
  vi.mocked(ipcApi.request).mockReset()
  vi.mocked(useIpcOn).mockReset()
})

afterEach(cleanup)

describe('WebviewDownloads', () => {
  it('renders live download updates and triggers cancel, open, reveal, and clear actions', async () => {
    const activeDownload: BrowserDownloadSummary = {
      downloadId: 'dl-1',
      guid: 'guid-1',
      url: 'https://example.com/archive.zip',
      filename: 'archive.zip',
      mimeType: 'application/zip',
      savedPath: '/tmp/archive.zip',
      state: 'progressing',
      totalBytes: 2048,
      receivedBytes: 1024,
      dangerType: 'not-dangerous',
      insecureStatus: 'safe',
      sha256: ''
    }
    const doneDownload: BrowserDownloadSummary = {
      ...activeDownload,
      downloadId: 'dl-2',
      guid: 'guid-2',
      filename: 'report.pdf',
      savedPath: '/tmp/report.pdf',
      state: 'completed',
      receivedBytes: 2048
    }

    vi.mocked(ipcApi.request).mockImplementation(async (route: string) => {
      if (route === 'browser.downloads.list') return [activeDownload, doneDownload]
      if (route === 'browser.downloads.cancel') return { cancelled: true }
      if (route === 'browser.downloads.open') return { opened: true }
      if (route === 'browser.downloads.show_in_folder') return { shown: true }
      if (route === 'browser.downloads.clear') return { cleared: 1 }
      return undefined
    })

    const user = userEvent.setup()
    render(
      <I18nextProvider i18n={i18n}>
        <WebviewDownloads visible isHostActive />
      </I18nextProvider>
    )

    const trigger = await screen.findByRole('button', { name: 'Downloads' })
    await user.click(trigger)

    expect(await screen.findByText('archive.zip')).toBeVisible()
    expect(screen.getByText('report.pdf')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Cancel download' }))
    expect(ipcApi.request).toHaveBeenCalledWith('browser.downloads.cancel', { downloadId: 'dl-1' })

    await user.click(screen.getByRole('button', { name: 'Open file' }))
    expect(ipcApi.request).toHaveBeenCalledWith('browser.downloads.open', { downloadId: 'dl-2' })

    await user.click(screen.getByRole('button', { name: 'Show in folder' }))
    expect(ipcApi.request).toHaveBeenCalledWith('browser.downloads.show_in_folder', { downloadId: 'dl-2' })

    const updatedHandler = vi.mocked(useIpcOn).mock.calls.findLast(([ev]) => ev === 'browser.downloads.updated')?.[1]
    act(() => {
      updatedHandler?.({ downloads: [doneDownload] })
    })
    expect(screen.queryByText('archive.zip')).not.toBeInTheDocument()

    vi.mocked(ipcApi.request).mockResolvedValueOnce({ cleared: 1 }).mockResolvedValueOnce([])
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('browser.downloads.clear'))
  })
})
