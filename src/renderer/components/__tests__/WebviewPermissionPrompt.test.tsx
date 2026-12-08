// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { WebviewTag } from 'electron'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { Popover } from '@cherrystudio/ui'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'

import { WebviewPermissionPrompt } from '../WebviewPermissionPrompt'

vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')

const ipcListeners = new Map<string, (payload: any) => void>()

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() },
  useIpcOn: vi.fn((event: string, listener: (payload: any) => void) => {
    ipcListeners.set(event, listener)
  })
}))

const i18n = createInstance()

beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})

beforeEach(() => {
  ipcListeners.clear()
  vi.mocked(ipcApi.request).mockReset()
  vi.mocked(ipcApi.request).mockResolvedValue({ handled: true })
})

afterEach(cleanup)

function renderPrompt(props: { webviewId?: number; webviewRevision?: number; suppressed?: boolean } = {}) {
  const guest = { getWebContentsId: () => props.webviewId ?? 42 } as unknown as WebviewTag
  return render(
    <I18nextProvider i18n={i18n}>
      <Popover open={false}>
        <WebviewPermissionPrompt
          webviewRef={{ current: guest }}
          webviewRevision={props.webviewRevision ?? 1}
          isWebviewReady
          isHostActive
          suppressed={props.suppressed}
        />
      </Popover>
    </I18nextProvider>
  )
}

describe('WebviewPermissionPrompt', () => {
  it('displays incoming permission prompt for matching webview and handles allow/block/clear', async () => {
    const user = userEvent.setup()
    renderPrompt()

    // Ignore events for other webviews.
    act(() => {
      ipcListeners.get('browser.permissions.prompt')?.({
        requestId: 'req-other',
        webviewId: 99,
        origin: 'https://other.test',
        permissions: ['geolocation']
      })
    })
    expect(screen.queryByText(/wants to/)).not.toBeInTheDocument()

    // Display prompt for matching webviewId 42.
    act(() => {
      ipcListeners.get('browser.permissions.prompt')?.({
        requestId: 'req-1',
        webviewId: 42,
        origin: 'https://github.com',
        permissions: ['notifications']
      })
    })
    expect(await screen.findByText('github.com wants to')).toBeVisible()
    expect(screen.getByText('Show notifications')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Allow' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.permissions.respond', {
        requestId: 'req-1',
        decision: 'allow'
      })
    )
    expect(screen.queryByText('github.com wants to')).not.toBeInTheDocument()

    // Second prompt cleared externally (e.g. main-frame navigation)
    act(() => {
      ipcListeners.get('browser.permissions.prompt')?.({
        requestId: 'req-2',
        webviewId: 42,
        origin: 'https://maps.example',
        permissions: ['camera', 'microphone']
      })
    })
    expect(await screen.findByText('maps.example wants to')).toBeVisible()
    expect(screen.getByText('Use your camera')).toBeVisible()
    expect(screen.getByText('Use your microphone')).toBeVisible()

    act(() => {
      ipcListeners.get('browser.permissions.prompt_cleared')?.({
        requestId: 'req-2',
        webviewId: 42
      })
    })
    await waitFor(() => expect(screen.queryByText('maps.example wants to')).not.toBeInTheDocument())
  })

  it('sends block and dismiss decisions', async () => {
    const user = userEvent.setup()
    renderPrompt()

    act(() => {
      ipcListeners.get('browser.permissions.prompt')?.({
        requestId: 'req-block',
        webviewId: 42,
        origin: 'https://geo.example',
        permissions: ['geolocation']
      })
    })
    expect(await screen.findByText('geo.example wants to')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Block' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.permissions.respond', {
        requestId: 'req-block',
        decision: 'block'
      })
    )

    act(() => {
      ipcListeners.get('browser.permissions.prompt')?.({
        requestId: 'req-dismiss',
        webviewId: 42,
        origin: 'https://clip.example',
        permissions: ['clipboard']
      })
    })
    expect(await screen.findByText('clip.example wants to')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.permissions.respond', {
        requestId: 'req-dismiss',
        decision: 'dismiss'
      })
    )
  })

  it('loads pending prompts on ready and clears stale prompts on webviewRevision change', async () => {
    vi.mocked(ipcApi.request).mockImplementation(async (route: string) => {
      if (route === 'browser.permissions.pending') {
        return [
          {
            requestId: 'req-pending',
            webviewId: 42,
            origin: 'https://pending.example',
            permissions: ['notifications']
          }
        ]
      }
      return { handled: true }
    })

    const guest = { getWebContentsId: () => 42 } as unknown as WebviewTag
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <Popover open={false}>
          <WebviewPermissionPrompt webviewRef={{ current: guest }} webviewRevision={1} isWebviewReady isHostActive />
        </Popover>
      </I18nextProvider>
    )

    expect(await screen.findByText('pending.example wants to')).toBeVisible()
    expect(ipcApi.request).toHaveBeenCalledWith('browser.permissions.pending', { webviewId: 42 })

    vi.mocked(ipcApi.request).mockResolvedValueOnce([])
    rerender(
      <I18nextProvider i18n={i18n}>
        <Popover open={false}>
          <WebviewPermissionPrompt webviewRef={{ current: guest }} webviewRevision={2} isWebviewReady isHostActive />
        </Popover>
      </I18nextProvider>
    )

    await waitFor(() => expect(screen.queryByText('pending.example wants to')).not.toBeInTheDocument())
  })

  it('does not leave subsequent prompts disabled when webviewRevision changes mid-respond', async () => {
    const user = userEvent.setup()
    let resolveFirst!: (value: { handled: boolean }) => void
    const firstResponse = new Promise<{ handled: boolean }>((resolve) => {
      resolveFirst = resolve
    })
    vi.mocked(ipcApi.request).mockImplementation(async (route: string, payload?: unknown) => {
      if (route === 'browser.permissions.pending') return []
      if (route === 'browser.permissions.respond' && (payload as { requestId?: string })?.requestId === 'req-old') {
        return firstResponse
      }
      return { handled: true }
    })

    const guest = { getWebContentsId: () => 42 } as unknown as WebviewTag
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <Popover open={false}>
          <WebviewPermissionPrompt webviewRef={{ current: guest }} webviewRevision={1} isWebviewReady isHostActive />
        </Popover>
      </I18nextProvider>
    )

    act(() => {
      ipcListeners.get('browser.permissions.prompt')?.({
        requestId: 'req-old',
        webviewId: 42,
        origin: 'https://old.example',
        permissions: ['notifications']
      })
    })
    await user.click(await screen.findByRole('button', { name: 'Allow' }))

    rerender(
      <I18nextProvider i18n={i18n}>
        <Popover open={false}>
          <WebviewPermissionPrompt webviewRef={{ current: guest }} webviewRevision={2} isWebviewReady isHostActive />
        </Popover>
      </I18nextProvider>
    )

    act(() => {
      ipcListeners.get('browser.permissions.prompt')?.({
        requestId: 'req-new',
        webviewId: 42,
        origin: 'https://new.example',
        permissions: ['notifications']
      })
    })

    const nextAllow = await screen.findByRole('button', { name: 'Allow' })
    expect(nextAllow).toBeEnabled()
    await user.click(nextAllow)
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.permissions.respond', {
        requestId: 'req-new',
        decision: 'allow'
      })
    )

    await act(async () => {
      resolveFirst({ handled: true })
    })
  })
})
