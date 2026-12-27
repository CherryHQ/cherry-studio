// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { WebviewTag } from 'electron'
import { createInstance } from 'i18next'
import type { RefObject } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { BrowserExtensionSummary } from '@shared/ipc/schemas/browser'

import { WebviewExtensions } from '../WebviewExtensions'

vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() },
  useIpcOn: vi.fn()
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() }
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

describe('WebviewExtensions', () => {
  const sampleExtension: BrowserExtensionSummary = {
    id: 'abcdefghijklmnopabcdefghijklmnop',
    name: 'Sample Extension',
    version: '1.2.3',
    enabled: true,
    permissions: { apis: ['tabs', 'storage'], hosts: ['https://*/*'] },
    action: {
      title: 'Sample Action',
      badgeText: '5',
      badgeBgColor: '#2563eb',
      badgeTextColor: '#ffffff',
      enabled: true,
      popupUrl: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html'
    }
  }

  function createWebviewRef(id = 42): RefObject<WebviewTag | null> {
    return {
      current: {
        getWebContentsId: () => id
      } as unknown as WebviewTag
    }
  }

  it('hides when visible is false or when runtime does not support Phase 3 extensions', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue({ supported: false, cleanMode: false, extensions: [] })
    const { container } = render(
      <I18nextProvider i18n={i18n}>
        <WebviewExtensions visible isHostActive isWebviewReady webviewRef={createWebviewRef()} />
      </I18nextProvider>
    )
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('browser.extensions.list', { webviewId: 42 }))
    expect(container.firstChild).toBeNull()
  })

  it('opens action popup webview, toggles enabled switch, installs unpacked, and removes extension', async () => {
    let currentExtensions = [sampleExtension]
    vi.mocked(ipcApi.request).mockImplementation(async (route: string, payload?: unknown) => {
      if (route === 'browser.extensions.list') {
        return { supported: true, cleanMode: false, extensions: currentExtensions }
      }
      if (route === 'browser.extensions.set_clean_mode') {
        const { active } = payload as { active: boolean }
        return { cleanMode: active }
      }
      if (route === 'browser.extensions.trigger_action') {
        return { popupUrl: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html' }
      }
      if (route === 'browser.extensions.set_enabled') {
        const { enabled } = payload as { enabled: boolean }
        currentExtensions = currentExtensions.map((ext) => ({ ...ext, enabled }))
        return { enabled }
      }
      if (route === 'browser.extensions.install_unpacked') {
        return { cancelled: true }
      }
      if (route === 'browser.extensions.remove') {
        currentExtensions = []
        return { removed: true }
      }
      return undefined
    })

    const user = userEvent.setup()
    render(
      <I18nextProvider i18n={i18n}>
        <WebviewExtensions visible isHostActive isWebviewReady webviewRef={createWebviewRef()} />
      </I18nextProvider>
    )

    // Toolbar icon shows live badge and opens real extension popup webview when clicked.
    const actionBtn = await screen.findByRole('button', { name: 'Sample Action' })
    expect(screen.getByText('5')).toBeVisible()
    await user.click(actionBtn)

    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.extensions.trigger_action', {
        extensionId: sampleExtension.id,
        webviewId: 42
      })
    )
    const popupWebview = document.querySelector('webview')
    expect(popupWebview).toHaveAttribute('src', 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html')
    expect(popupWebview).toHaveAttribute('partition', 'persist:agent-browser')

    // Open Extensions management popover and exercise actions.
    await user.click(screen.getByRole('button', { name: 'Extensions' }))
    expect(await screen.findByText('Sample Extension')).toBeVisible()
    expect(screen.getByText('2 APIs, 1 sites')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Load unpacked' }))
    expect(ipcApi.request).toHaveBeenCalledWith('browser.extensions.install_unpacked', {})

    await user.click(screen.getByRole('switch', { name: 'Toggle Sample Extension' }))
    expect(ipcApi.request).toHaveBeenCalledWith('browser.extensions.set_enabled', {
      extensionId: sampleExtension.id,
      enabled: false
    })

    await user.click(screen.getByRole('switch', { name: 'Clean mode' }))
    expect(ipcApi.request).toHaveBeenCalledWith('browser.extensions.set_clean_mode', { active: true })

    // Simulate live broadcast event clearing the extension list.
    const updatedHandler = vi.mocked(useIpcOn).mock.calls.findLast(([ev]) => ev === 'browser.extensions.updated')?.[1]
    await user.click(screen.getByRole('button', { name: 'Remove Sample Extension' }))
    expect(ipcApi.request).toHaveBeenCalledWith('browser.extensions.remove', { extensionId: sampleExtension.id })

    act(() => {
      updatedHandler?.({ extensions: [], cleanMode: true })
    })
    expect(await screen.findByText('No extensions installed')).toBeVisible()
  })

  it('triggers action popup from manager row for 5th+ overflow extensions', async () => {
    const extensions = Array.from({ length: 5 }, (_, index) => ({
      ...sampleExtension,
      id: `ext-${index + 1}`.padEnd(32, 'a'),
      name: `Extension ${index + 1}`,
      action: {
        ...sampleExtension.action,
        title: `Action ${index + 1}`,
        popupUrl: `chrome-extension://ext-${index + 1}/popup.html`
      }
    }))
    vi.mocked(ipcApi.request).mockImplementation(async (route: string, payload?: unknown) => {
      if (route === 'browser.extensions.list') {
        return { supported: true, cleanMode: false, extensions }
      }
      if (route === 'browser.extensions.trigger_action') {
        const { extensionId } = payload as { extensionId: string }
        return { popupUrl: `chrome-extension://${extensionId}/popup.html` }
      }
      return undefined
    })

    const user = userEvent.setup()
    render(
      <I18nextProvider i18n={i18n}>
        <WebviewExtensions visible isHostActive isWebviewReady webviewRef={createWebviewRef()} />
      </I18nextProvider>
    )

    await user.click(await screen.findByRole('button', { name: 'Extensions' }))
    const overflowBtn = await screen.findByRole('button', { name: 'Open Extension 5' })
    await user.click(overflowBtn)

    await waitFor(() => {
      expect(ipcApi.request).toHaveBeenCalledWith('browser.extensions.trigger_action', {
        extensionId: extensions[4].id,
        webviewId: 42
      })
      const popupWebview = document.querySelector('webview')
      expect(popupWebview).toHaveAttribute('src', `chrome-extension://${extensions[4].id}/popup.html`)
    })
  })
})
