// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { WebviewTag } from 'electron'
import { createInstance } from 'i18next'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'

import { WebviewSiteInfo } from '../WebviewSiteInfo'

vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() },
  useIpcOn: vi.fn()
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openSettingsTab: vi.fn()
}))

vi.mock('@renderer/services/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() }
}))

const i18n = createInstance()

beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})

beforeEach(() => {
  vi.mocked(ipcApi.request).mockReset()
  vi.mocked(openSettingsTab).mockReset()
})

afterEach(cleanup)

function Harness({ url = 'https://github.com/trending' }: { url?: string }) {
  const [open, setOpen] = useState(false)
  const reload = vi.fn()
  const guest = {
    getWebContentsId: () => 42,
    reload
  } as unknown as WebviewTag

  return (
    <I18nextProvider i18n={i18n}>
      <WebviewSiteInfo
        webviewRef={{ current: guest }}
        webviewRevision={1}
        currentUrl={url}
        isWebviewReady
        isHostActive
        open={open}
        onOpenChange={setOpen}
      />
    </I18nextProvider>
  )
}

describe('WebviewSiteInfo', () => {
  it('shows host, security state + certificate details, cookies + clear, and site settings', async () => {
    vi.mocked(ipcApi.request).mockImplementation(async (route: string) => {
      if (route === 'browser.security.get') {
        return {
          level: 'secure',
          schemeIsCryptographic: true,
          certStatus: [],
          displayedMixedContent: false,
          ranMixedContent: false,
          maliciousContentStatus: 'none',
          certificate: {
            subjectName: 'github.com',
            issuerName: 'Sectigo ECC Domain Validation Secure Server CA',
            validStart: 1700000000,
            validExpiry: 1800000000,
            fingerprint: 'sha256/AB:CD:EF'
          }
        }
      }
      if (route === 'browser.site_data.get') {
        return {
          origin: 'https://github.com',
          cookieCount: 2,
          cookies: [
            { name: '_gh_sess', domain: '.github.com', path: '/', secure: true, httpOnly: true, session: true },
            { name: 'logged_in', domain: '.github.com', path: '/', secure: true, httpOnly: false, session: false }
          ]
        }
      }
      if (route === 'browser.site_data.clear') {
        return { cleared: true, origin: 'https://github.com' }
      }
      if (route === 'browser.security.show_certificate') {
        return { shown: true }
      }
      if (route === 'browser.permissions.get') {
        return {
          origin: 'https://github.com',
          permissions: [
            { permission: 'clipboard', decision: 'default' },
            { permission: 'notifications', decision: 'default' },
            { permission: 'geolocation', decision: 'default' },
            { permission: 'camera', decision: 'default' },
            { permission: 'microphone', decision: 'default' }
          ]
        }
      }
      if (route === 'browser.permissions.set') {
        return {
          origin: 'https://github.com',
          permissions: [
            { permission: 'clipboard', decision: 'allow' },
            { permission: 'notifications', decision: 'default' },
            { permission: 'geolocation', decision: 'default' },
            { permission: 'camera', decision: 'default' },
            { permission: 'microphone', decision: 'default' }
          ]
        }
      }
      if (route === 'browser.permissions.reset') {
        return {
          origin: 'https://github.com',
          permissions: [
            { permission: 'clipboard', decision: 'default' },
            { permission: 'notifications', decision: 'default' },
            { permission: 'geolocation', decision: 'default' },
            { permission: 'camera', decision: 'default' },
            { permission: 'microphone', decision: 'default' }
          ]
        }
      }
      return null
    })

    const user = userEvent.setup()
    render(<Harness />)

    const trigger = screen.getByRole('button', { name: 'View site information' })
    await user.click(trigger)

    expect(await screen.findByText('github.com')).toBeVisible()
    expect(screen.getByText('Connection is secure')).toBeVisible()
    expect(screen.getByText('Cookies and site data')).toBeVisible()
    expect(screen.getByText('Site settings')).toBeVisible()

    // Security & Certificate sub-view
    await user.click(screen.getByRole('button', { name: /Connection is secure/i }))
    expect(await screen.findByText('Certificate details')).toBeVisible()
    expect(screen.getByText('Sectigo ECC Domain Validation Secure Server CA')).toBeVisible()
    expect(screen.getByText('sha256/AB:CD:EF')).toBeVisible()

    // Back -> Cookies & Site Data sub-view -> Clear
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: /Cookies and site data/i }))
    expect(await screen.findByText('_gh_sess')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Clear cookies and site data' }))
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('browser.site_data.clear', { webviewId: 42 }))

    // Back -> Security -> View certificate triggers native viewer IPC
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(await screen.findByRole('button', { name: /Connection is secure/i }))
    await user.click(await screen.findByRole('button', { name: 'View certificate' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.security.show_certificate', { webviewId: 42 })
    )
  })

  it('opens browser settings from Site settings row', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue(null)
    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'View site information' }))
    await user.click(await screen.findByRole('button', { name: 'Site settings' }))
    expect(openSettingsTab).toHaveBeenCalledWith('/settings/browser')
  })

  it('toggles and resets per-origin site permissions', async () => {
    vi.mocked(ipcApi.request).mockImplementation(async (route: string, payload?: any) => {
      if (route === 'browser.permissions.get') {
        return {
          origin: 'https://github.com',
          permissions: [
            { permission: 'clipboard', decision: 'default' },
            { permission: 'notifications', decision: 'default' },
            { permission: 'geolocation', decision: 'default' },
            { permission: 'camera', decision: 'default' },
            { permission: 'microphone', decision: 'default' }
          ]
        }
      }
      if (route === 'browser.permissions.set') {
        return {
          origin: 'https://github.com',
          permissions: [
            { permission: 'clipboard', decision: payload.decision },
            { permission: 'notifications', decision: 'default' },
            { permission: 'geolocation', decision: 'default' },
            { permission: 'camera', decision: 'default' },
            { permission: 'microphone', decision: 'default' }
          ]
        }
      }
      if (route === 'browser.permissions.reset') {
        return {
          origin: 'https://github.com',
          permissions: [
            { permission: 'clipboard', decision: 'default' },
            { permission: 'notifications', decision: 'default' },
            { permission: 'geolocation', decision: 'default' },
            { permission: 'camera', decision: 'default' },
            { permission: 'microphone', decision: 'default' }
          ]
        }
      }
      return null
    })

    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'View site information' }))
    await user.click(await screen.findByRole('button', { name: 'Permissions' }))

    const clipboardSwitch = await screen.findByRole('switch', { name: 'Clipboard' })
    expect(clipboardSwitch).not.toBeChecked()
    await user.click(clipboardSwitch)

    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('browser.permissions.set', {
        webviewId: 42,
        permission: 'clipboard',
        decision: 'allow'
      })
    )
    expect(screen.getByRole('switch', { name: 'Clipboard' })).toBeChecked()

    await user.click(screen.getByRole('button', { name: 'Reset permissions' }))
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('browser.permissions.reset', { webviewId: 42 }))
  })

  it('shows blocked label when a permission is blocked and enables Reset permissions', async () => {
    vi.mocked(ipcApi.request).mockImplementation(async (route: string) => {
      if (route === 'browser.permissions.get') {
        return {
          origin: 'https://github.com',
          permissions: [
            { permission: 'clipboard', decision: 'block' },
            { permission: 'notifications', decision: 'default' },
            { permission: 'geolocation', decision: 'default' },
            { permission: 'camera', decision: 'default' },
            { permission: 'microphone', decision: 'default' }
          ]
        }
      }
      return null
    })

    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'View site information' }))
    await user.click(await screen.findByRole('button', { name: 'Permissions' }))

    expect(await screen.findByText('Blocked')).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Clipboard' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Reset permissions' })).toBeEnabled()
  })
})
