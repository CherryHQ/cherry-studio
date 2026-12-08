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
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: en } },
    keySeparator: false,
    interpolation: { escapeValue: false }
  })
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

  it('displays pending download approvals and sends approve/deny decisions', async () => {
    vi.mocked(ipcApi.request).mockImplementation(async (route: string) => {
      if (route === 'browser.downloads.list') return []
      if (route === 'browser.downloads.approvals.list') {
        return [
          {
            approvalId: 'apr-1',
            url: 'https://cdn.example.com/installer.dmg',
            sourceUrl: 'https://app.example.com/download',
            filename: 'installer.dmg',
            mimeType: 'application/x-apple-diskimage',
            totalBytes: 4096,
            reason: 'Executable download requires user confirmation'
          }
        ]
      }
      if (route === 'browser.downloads.approvals.respond') return { handled: true }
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

    expect(await screen.findByText('installer.dmg')).toBeVisible()
    expect(screen.getByText(/4\.0 KB · application\/x-apple-diskimage - Approval required/)).toBeVisible()
    expect(screen.getByText('URL: https://cdn.example.com/installer.dmg')).toBeVisible()
    expect(screen.getByText('Source: https://app.example.com/download')).toBeVisible()
    expect(screen.getByText('Reason: Executable download requires user confirmation')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Approve' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.downloads.approvals.respond', {
        approvalId: 'apr-1',
        approved: true
      })
    )
    expect(screen.queryByText('installer.dmg')).not.toBeInTheDocument()

    const approvalsHandler = vi
      .mocked(useIpcOn)
      .mock.calls.findLast(([ev]) => ev === 'browser.downloads.approvals_changed')?.[1]
    act(() => {
      approvalsHandler?.({
        approvals: [
          {
            approvalId: 'apr-2',
            url: 'https://example.com/payload.exe',
            filename: 'payload.exe',
            mimeType: 'application/octet-stream',
            totalBytes: 1024,
            reason: 'dangerous-file'
          }
        ]
      })
    })
    expect(await screen.findByText('payload.exe')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Deny' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.downloads.approvals.respond', {
        approvalId: 'apr-2',
        approved: false
      })
    )
  })

  it('prevents a slow initial refresh from overwriting newer push updates', async () => {
    let resolveInitialList!: (value: BrowserDownloadSummary[]) => void
    let resolveInitialApprovals!: (value: any[]) => void
    vi.mocked(ipcApi.request).mockImplementation((route: string) => {
      if (route === 'browser.downloads.list') {
        return new Promise((resolve) => {
          resolveInitialList = resolve
        })
      }
      if (route === 'browser.downloads.approvals.list') {
        return new Promise((resolve) => {
          resolveInitialApprovals = resolve
        })
      }
      return Promise.resolve(undefined)
    })

    const pushedDownload: BrowserDownloadSummary = {
      downloadId: 'dl-pushed',
      guid: 'guid-pushed',
      url: 'https://example.com/pushed.pdf',
      filename: 'pushed.pdf',
      mimeType: 'application/pdf',
      savedPath: '/tmp/pushed.pdf',
      state: 'completed',
      totalBytes: 512,
      receivedBytes: 512,
      dangerType: 'not-dangerous',
      insecureStatus: 'safe',
      sha256: ''
    }

    render(
      <I18nextProvider i18n={i18n}>
        <WebviewDownloads visible isHostActive />
      </I18nextProvider>
    )

    const downloadsHandler = vi.mocked(useIpcOn).mock.calls.findLast(([ev]) => ev === 'browser.downloads.updated')?.[1]
    const approvalsHandler = vi
      .mocked(useIpcOn)
      .mock.calls.findLast(([ev]) => ev === 'browser.downloads.approvals_changed')?.[1]
    act(() => {
      downloadsHandler?.({ downloads: [pushedDownload] })
      approvalsHandler?.({
        approvals: [
          {
            approvalId: 'apr-pushed',
            url: 'https://example.com/pushed.zip',
            filename: 'pushed.zip',
            mimeType: 'application/zip',
            totalBytes: 0,
            reason: 'Archive requires approval'
          }
        ]
      })
    })

    await act(async () => {
      resolveInitialList([])
      resolveInitialApprovals([])
      await Promise.resolve()
    })

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'Downloads' }))
    expect(await screen.findByText('pushed.pdf')).toBeVisible()
    expect(screen.getByText('pushed.zip')).toBeVisible()
  })
})
