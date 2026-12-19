// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { WebviewTag } from 'electron'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'

import { WebviewAutofillPopup } from '../WebviewAutofillPopup'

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

function renderPopup(props: { webviewId?: number; isHostActive?: boolean } = {}) {
  const guest = { getWebContentsId: () => props.webviewId ?? 42 } as unknown as WebviewTag
  return render(
    <I18nextProvider i18n={i18n}>
      <WebviewAutofillPopup webviewRef={{ current: guest }} isWebviewReady isHostActive={props.isHostActive ?? true} />
    </I18nextProvider>
  )
}

describe('WebviewAutofillPopup', () => {
  it('displays suggestions for matching webview, selects an item, and clears on event or escape', async () => {
    const user = userEvent.setup()
    renderPopup()

    // Ignore requests for other webviews.
    act(() => {
      ipcListeners.get('browser.passwords.autofill_suggestions')?.({
        requestId: 'req-other',
        webviewId: 99,
        frameId: 1,
        origin: 'https://other.test',
        bounds: { x: 20, y: 40, width: 200, height: 30 },
        kind: 'username',
        items: [{ id: 'item-other', label: 'bob@other.test', credentialId: 'cred-other' }]
      })
    })
    expect(screen.queryByText('bob@other.test')).not.toBeInTheDocument()

    // Render suggestions for webviewId 42 and select an option.
    act(() => {
      ipcListeners.get('browser.passwords.autofill_suggestions')?.({
        requestId: 'req-1',
        webviewId: 42,
        frameId: 2,
        processId: 7,
        origin: 'https://github.com',
        bounds: { x: 100, y: 120, width: 240, height: 32 },
        kind: 'password',
        items: [{ id: 'item-1', label: 'octocat@github.com', sublabel: 'github.com', credentialId: 'cred-1' }]
      })
    })

    expect(await screen.findByText('Saved passwords')).toBeVisible()
    await user.click(screen.getByRole('option', { name: /octocat@github\.com/ }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.passwords.autofill.respond', {
        requestId: 'req-1',
        action: 'select',
        itemId: 'item-1'
      })
    )
    expect(screen.queryByText('octocat@github.com')).not.toBeInTheDocument()

    // Second request cleared by native event.
    act(() => {
      ipcListeners.get('browser.passwords.autofill_suggestions')?.({
        requestId: 'req-2',
        webviewId: 42,
        frameId: 2,
        origin: 'https://example.com',
        bounds: { x: 50, y: 60, width: 180, height: 28 },
        kind: 'username',
        items: [{ id: 'item-2', label: 'alice@example.com', credentialId: 'cred-2' }]
      })
    })
    expect(await screen.findByText('alice@example.com')).toBeVisible()

    act(() => {
      ipcListeners.get('browser.passwords.autofill_suggestions_cleared')?.({
        requestId: 'req-2',
        webviewId: 42
      })
    })
    await waitFor(() => expect(screen.queryByText('alice@example.com')).not.toBeInTheDocument())

    // Escape key dismisses active popup.
    act(() => {
      ipcListeners.get('browser.passwords.autofill_suggestions')?.({
        requestId: 'req-3',
        webviewId: 42,
        frameId: 2,
        origin: 'https://example.com',
        bounds: { x: 50, y: 60, width: 180, height: 28 },
        kind: 'password',
        items: [{ id: 'item-3', label: 'charlie@example.com', credentialId: 'cred-3' }]
      })
    })
    expect(await screen.findByText('charlie@example.com')).toBeVisible()

    await user.keyboard('{Escape}')
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.passwords.autofill.respond', {
        requestId: 'req-3',
        action: 'dismiss'
      })
    )
  })
})
