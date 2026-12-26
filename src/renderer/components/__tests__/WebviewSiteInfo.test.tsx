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

function Harness({
  url = 'https://github.com/trending',
  permissionsEnabled = true
}: {
  url?: string
  permissionsEnabled?: boolean
}) {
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
        permissionsEnabled={permissionsEnabled}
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
    await user.click(await screen.findByRole('button', { name: /Permissions/i }))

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

  it('clears permission busy state even when reset or refresh overlaps an in-flight toggle', async () => {
    let resolveSet!: (value: unknown) => void
    let setCalls = 0
    const summaryWith = (decision: 'default' | 'allow' | 'block') => ({
      origin: 'https://github.com',
      permissions: [
        { permission: 'clipboard', decision },
        { permission: 'notifications', decision: 'default' },
        { permission: 'geolocation', decision: 'default' },
        { permission: 'camera', decision: 'default' },
        { permission: 'microphone', decision: 'default' }
      ]
    })

    vi.mocked(ipcApi.request).mockImplementation(async (route: string, payload?: any) => {
      if (route === 'browser.permissions.get') return summaryWith('allow')
      if (route === 'browser.permissions.set') {
        setCalls += 1
        if (setCalls === 1) {
          return new Promise((resolve) => {
            resolveSet = resolve
          })
        }
        return summaryWith(payload.decision)
      }
      if (route === 'browser.permissions.reset') return summaryWith('default')
      return null
    })

    const user = userEvent.setup()
    render(<Harness />)

    await user.click(screen.getByRole('button', { name: 'View site information' }))
    await user.click(await screen.findByRole('button', { name: /Permissions/i }))

    const clipboardSwitch = await screen.findByRole('switch', { name: 'Clipboard' })
    await user.click(clipboardSwitch)
    await waitFor(() => expect(clipboardSwitch).toBeDisabled())

    // Trigger overlapping reset while toggle request is still pending.
    await user.click(screen.getByRole('button', { name: 'Reset permissions' }))
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('browser.permissions.reset', { webviewId: 42 }))

    resolveSet(summaryWith('default'))
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Clipboard' })).toBeEnabled())

    await user.click(screen.getByRole('switch', { name: 'Clipboard' }))
    await waitFor(() => expect(setCalls).toBe(2))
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
    await user.click(await screen.findByRole('button', { name: /Permissions/i }))

    expect(await screen.findByText('Blocked')).toBeVisible()
    expect(screen.getByRole('switch', { name: 'Clipboard' })).not.toBeChecked()
    expect(screen.getByRole('button', { name: 'Reset permissions' })).toBeEnabled()
  })

  it('enables clearing site data when cookieCount is 0 and hides permissions when disabled', async () => {
    vi.mocked(ipcApi.request).mockImplementation(async (route: string) => {
      if (route === 'browser.site_data.get') {
        return { origin: 'https://github.com', cookieCount: 0, cookies: [] }
      }
      if (route === 'browser.site_data.clear') {
        return { cleared: true, origin: 'https://github.com' }
      }
      return null
    })

    const user = userEvent.setup()
    render(<Harness permissionsEnabled={false} />)

    await user.click(screen.getByRole('button', { name: 'View site information' }))
    expect(screen.queryByRole('button', { name: 'Permissions' })).not.toBeInTheDocument()
    expect(ipcApi.request).not.toHaveBeenCalledWith('browser.permissions.get', expect.anything())

    await user.click(await screen.findByRole('button', { name: /Cookies and site data/i }))
    const clearButton = await screen.findByRole('button', { name: 'Clear cookies and site data' })
    expect(clearButton).toBeEnabled()
    await user.click(clearButton)
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('browser.site_data.clear', { webviewId: 42 }))
  })

  it('renders localized severity-ordered warnings and discards stale site data responses on navigation', async () => {
    let resolveOldSiteData!: (value: any) => void
    let urlCalls = 0
    vi.mocked(ipcApi.request).mockImplementation((route: string) => {
      if (route === 'browser.security.get') {
        return Promise.resolve({
          level: 'dangerous',
          schemeIsCryptographic: true,
          certStatus: ['date-invalid'],
          displayedMixedContent: true,
          ranMixedContent: true,
          maliciousContentStatus: 'phishing'
        })
      }
      if (route === 'browser.site_data.get') {
        urlCalls += 1
        if (urlCalls === 1) {
          return new Promise((resolve) => {
            resolveOldSiteData = resolve
          })
        }
        return Promise.resolve({
          origin: 'https://next.example',
          cookieCount: 1,
          cookies: [{ name: 'fresh', domain: 'next.example', path: '/', secure: true, httpOnly: true, session: true }]
        })
      }
      return Promise.resolve(null)
    })

    const guest = { getWebContentsId: () => 42 } as unknown as WebviewTag
    const { rerender } = render(
      <I18nextProvider i18n={i18n}>
        <WebviewSiteInfo
          webviewRef={{ current: guest }}
          webviewRevision={1}
          currentUrl="https://old.example"
          isWebviewReady
          isHostActive
          open
          onOpenChange={vi.fn()}
        />
      </I18nextProvider>
    )

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /Dangerous site/i }))
    expect(await screen.findByText('This site may be attempting phishing.')).toBeVisible()
    expect(screen.getByText('The security certificate has expired or is not yet valid.')).toBeVisible()
    expect(screen.getByText('This page ran insecure HTTP scripts or active content.')).toBeVisible()

    // Back to main and navigate before first browser.site_data.get resolves.
    await user.click(screen.getByRole('button', { name: 'Back' }))
    rerender(
      <I18nextProvider i18n={i18n}>
        <WebviewSiteInfo
          webviewRef={{ current: guest }}
          webviewRevision={2}
          currentUrl="https://next.example"
          isWebviewReady
          isHostActive
          open
          onOpenChange={vi.fn()}
        />
      </I18nextProvider>
    )

    resolveOldSiteData({
      origin: 'https://old.example',
      cookieCount: 1,
      cookies: [{ name: 'stale', domain: 'old.example', path: '/', secure: true, httpOnly: true, session: true }]
    })

    await user.click(await screen.findByRole('button', { name: /Cookies and site data/i }))
    expect(await screen.findByText('fresh')).toBeVisible()
    expect(screen.queryByText('stale')).not.toBeInTheDocument()
  })

  it('keeps in-flight site data loading isolated when toggling a permission concurrently', async () => {
    let resolveSiteData!: (value: any) => void
    let resolveSetPermission!: (value: any) => void
    vi.mocked(ipcApi.request).mockImplementation((route: string) => {
      if (route === 'browser.security.get') {
        return Promise.resolve({
          level: 'secure',
          schemeIsCryptographic: true,
          certStatus: [],
          displayedMixedContent: false,
          ranMixedContent: false,
          maliciousContentStatus: 'none'
        })
      }
      if (route === 'browser.site_data.get') {
        return new Promise((resolve) => {
          resolveSiteData = resolve
        })
      }
      if (route === 'browser.permissions.get') {
        return Promise.resolve({
          origin: 'https://github.com',
          permissions: [{ permission: 'clipboard', decision: 'default', supported: true }]
        })
      }
      if (route === 'browser.permissions.set') {
        return new Promise((resolve) => {
          resolveSetPermission = resolve
        })
      }
      return Promise.resolve(null)
    })

    const guest = { getWebContentsId: () => 42 } as unknown as WebviewTag
    render(
      <I18nextProvider i18n={i18n}>
        <WebviewSiteInfo
          webviewRef={{ current: guest }}
          webviewRevision={1}
          currentUrl="https://github.com"
          isWebviewReady
          isHostActive
          permissionsEnabled
          open
          onOpenChange={vi.fn()}
        />
      </I18nextProvider>
    )

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /Permissions/i }))
    const toggle = await screen.findByRole('switch', { name: 'Clipboard' })
    await user.click(toggle)

    resolveSetPermission({
      origin: 'https://github.com',
      permissions: [{ permission: 'clipboard', decision: 'allow', supported: true }]
    })
    resolveSiteData({
      origin: 'https://github.com',
      cookieCount: 1,
      cookies: [{ name: 'session', domain: 'github.com', path: '/', secure: true, httpOnly: true, session: true }]
    })

    await waitFor(() => expect(toggle).toBeChecked())
    await user.click(screen.getByRole('button', { name: 'Back' }))
    await user.click(screen.getByRole('button', { name: /Cookies and site data/i }))
    expect(await screen.findByText('session')).toBeVisible()
    expect(screen.getAllByText('github.com').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: 'Clear cookies and site data' })).toBeEnabled()
  })
})
