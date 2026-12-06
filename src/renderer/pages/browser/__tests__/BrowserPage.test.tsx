// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { mockPreferenceService, mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { WebviewTag } from 'electron'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { TabIdProvider } from '@renderer/components/layout/TabIdProvider'
import { WindowFrameContext } from '@renderer/hooks/useWindowFrame'
import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import { Route as BrowserRoute } from '@renderer/routes/app/browser'
import { toast } from '@renderer/services/toast'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'
import type { BrowserPopoutSecurityProfile } from '@shared/types/subWindow'
import { WEBVIEW_ANNOTATION_BRIDGE_CHANNEL, type WebviewAnnotationGuestEvent } from '@shared/types/webviewAnnotation'

import { BrowserPage } from '../BrowserPage'

vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')
const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } }, keySeparator: false })
})
const tabs = vi.hoisted(() => ({
  activeTabId: 'browser-tab',
  tabs: [{ id: 'browser-tab', type: 'route', url: '/app/browser?url=https://first.test', title: 'Old title' }],
  updateTab: vi.fn()
}))
vi.mock('@renderer/hooks/tab/useTabsContext', () => ({ useOptionalTabsContext: () => tabs }))

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(ipcApi.request).mockReset().mockResolvedValue(undefined)
  mockPreferenceService._resetMockState()
  mockPreferenceState.set('app.browser.start_page.mode', getDefaultValue('app.browser.start_page.mode'))
  mockPreferenceState.set('app.browser.start_page.custom_url', getDefaultValue('app.browser.start_page.custom_url'))
  MockCacheUtils.resetMocks()
})
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn().mockResolvedValue(undefined) }, useIpcOn: vi.fn() }))

function openBrowser(href: string, popoutProfile?: BrowserPopoutSecurityProfile) {
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/app/browser',
    validateSearch: BrowserRoute.options.validateSearch,
    component: () => {
      const { url, profile } = route.useSearch()
      return (
        <TabIdProvider tabId="browser-tab">
          <BrowserPage initialUrl={url} initialProfile={profile} />
        </TabIdProvider>
      )
    }
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [href] })
  })
  const browserPopout = popoutProfile
    ? { scope: 'agent' as const, sessionId: 'session-1', pageId: 'preview', securityProfile: popoutProfile }
    : undefined
  return {
    router,
    ...render(
      <I18nextProvider i18n={i18n}>
        <WindowFrameContext value={{ mode: browserPopout ? 'window' : 'embedded', browserPopout }}>
          <RouterProvider router={router} />
        </WindowFrameContext>
      </I18nextProvider>
    )
  }
}

describe('Browser tab restoration', () => {
  it.each([
    ['/app/browser', 'https://custom.test/start?q=1#section'],
    ['/app/browser?url=', 'https://custom.test/start?q=1#section'],
    ['/app/browser?url=%20%20', 'https://custom.test/start?q=1#section'],
    ['/app/browser?url=123', 'https://custom.test/start?q=1#section'],
    ['/app/browser?url=about%3Ablank', 'about:blank'],
    ['/app/browser?url=https%3A%2F%2Frestored.test%2Fsaved', 'https://restored.test/saved']
  ])('applies the configured custom start only when %s has no explicit destination', async (href, expected) => {
    mockPreferenceState.set('app.browser.start_page.mode', 'custom')
    mockPreferenceState.set('app.browser.start_page.custom_url', 'https://custom.test/start?q=1#section')
    openBrowser(href)
    expect(await screen.findByTestId('webview-browser-guest')).toHaveAttribute('src', expected)
  })

  it('rejects an invalid explicit destination instead of treating it as a start-page request', () => {
    const validate = BrowserRoute.options.validateSearch as (search: Record<string, unknown>) => { url?: string }
    expect(() => validate({ url: 'javascript:alert(1)' })).toThrow('Unsupported browser URL')
  })

  it('preserves the local HTML guest when fragment navigation is synchronized to the route', async () => {
    const first = 'file:///tmp/report.html?view=all'
    const view = openBrowser(`/app/browser?url=${encodeURIComponent(first)}`)
    const guest = (await screen.findByTestId('webview-browser-guest')) as unknown as WebviewTag
    let currentUrl = first
    Object.assign(guest, {
      getURL: () => currentUrl,
      getTitle: () => 'Local report',
      getWebContentsId: () => 42,
      isLoading: () => false,
      canGoBack: () => false,
      canGoForward: () => false,
      stopFindInPage: vi.fn()
    })
    act(() => {
      guest.dispatchEvent(new Event('dom-ready'))
    })
    const setAttribute = vi.spyOn(guest, 'setAttribute')

    for (const hash of ['#section', '#other-section', '']) {
      currentUrl = `${first}${hash}`
      act(() => {
        guest.dispatchEvent(Object.assign(new Event('did-navigate-in-page'), { url: currentUrl, isMainFrame: true }))
      })
      await waitFor(() => expect(view.router.state.location.search).toEqual({ url: currentUrl }))
      // Replacing the native guest would discard the document's input, JS state and history.
      expect(screen.getByTestId('webview-browser-guest')).toBe(guest)
    }
    expect(setAttribute.mock.calls.filter(([name]) => name === 'src')).toEqual([])
  })

  it.each(['/app/browser', '/app/browser?url=', '/app/browser?url=%20%20', '/app/browser?url=about%3Ablank'])(
    'opens an empty browser page for %s',
    async (href) => {
      openBrowser(href)
      expect(await screen.findByTestId('webview-browser-guest')).toHaveAttribute('src', 'about:blank')
    }
  )

  it('restores committed navigation after unmount without reloading the guest during route synchronization', async () => {
    const first = 'https://example.com/start'
    const view = openBrowser(`/app/browser?url=${encodeURIComponent(first)}`)
    const guest = (await screen.findByTestId('webview-browser-guest')) as unknown as WebviewTag
    let currentUrl = first
    Object.assign(guest, {
      getURL: () => currentUrl,
      getTitle: () => 'Example',
      getWebContentsId: () => 42,
      isLoading: () => false,
      canGoBack: () => false,
      canGoForward: () => false,
      stopFindInPage: vi.fn()
    })
    act(() => {
      guest.dispatchEvent(new Event('dom-ready'))
    })
    const setAttribute = vi.spyOn(guest, 'setAttribute')
    const emit = (name: string, url: string, fields = {}) => {
      act(() => {
        guest.dispatchEvent(Object.assign(new Event(name), { url, ...fields }))
      })
    }

    currentUrl = 'https://example.com/redirected?q=a%20b'
    emit('did-navigate', currentUrl)
    await waitFor(() => expect(view.router.state.location.search).toEqual({ url: currentUrl }))
    currentUrl = 'https://example.com/redirected?q=a%20b#/details'
    emit('did-navigate-in-page', currentUrl, { isMainFrame: true })
    await waitFor(() => expect(view.router.state.location.search).toEqual({ url: currentUrl }))
    emit('did-navigate-in-page', 'https://frame.test/', { isMainFrame: false })
    expect(view.router.state.location.search).toEqual({ url: currentUrl })
    expect(setAttribute.mock.calls.filter(([name]) => name === 'src')).toEqual([])

    const savedRoute = view.router.state.location.href
    view.unmount()
    openBrowser(savedRoute)
    expect(await screen.findByTestId('webview-browser-guest')).toHaveAttribute('src', currentUrl)
  })
})

describe('Browser tab metadata', () => {
  it('follows page titles and favicons across navigation without retaining the previous website icon', async () => {
    const view = openBrowser('/app/browser?url=https://first.test')
    const guest = await view.findByTestId('webview-browser-guest')
    Object.assign(guest, {
      getWebContentsId: () => 42,
      getURL: () => 'https://first.test',
      getTitle: () => 'First website',
      canGoBack: () => false,
      canGoForward: () => false,
      isLoading: () => false
    })
    const emit = (name: string, fields = {}) =>
      act(() => {
        guest.dispatchEvent(Object.assign(new Event(name), fields))
      })
    emit('dom-ready')
    expect(tabs.updateTab).toHaveBeenLastCalledWith('browser-tab', { title: 'First website', icon: undefined })
    emit('page-favicon-updated', { favicons: ['https://first.test/favicon.ico'] })
    expect(tabs.updateTab).toHaveBeenLastCalledWith('browser-tab', {
      title: 'First website',
      icon: 'https://first.test/favicon.ico'
    })
    emit('did-start-navigation', { url: 'https://frame.test', isMainFrame: false, isInPlace: false })
    expect(tabs.updateTab).toHaveBeenLastCalledWith('browser-tab', {
      title: 'First website',
      icon: 'https://first.test/favicon.ico'
    })
    emit('did-start-navigation', { url: 'https://second.test', isMainFrame: true, isInPlace: false })
    expect(tabs.updateTab).toHaveBeenLastCalledWith('browser-tab', { title: 'https://second.test', icon: undefined })
    emit('page-title-updated', { title: 'Second website' })
    emit('page-favicon-updated', { favicons: ['https://second.test/icon.png'] })
    expect(tabs.updateTab).toHaveBeenLastCalledWith('browser-tab', {
      title: 'Second website',
      icon: 'https://second.test/icon.png'
    })
    emit('page-title-updated', { title: 'Pull requests · Second website' })
    expect(tabs.updateTab).toHaveBeenLastCalledWith('browser-tab', {
      title: 'Pull requests · Second website',
      icon: 'https://second.test/icon.png'
    })
    emit('page-favicon-updated', { favicons: [] })
    expect(tabs.updateTab).toHaveBeenLastCalledWith('browser-tab', {
      title: 'Pull requests · Second website',
      icon: undefined
    })
  })
})

it('opens a typed local HTML URL in a new artifact guest and persists the route', async () => {
  const view = openBrowser('/app/browser?url=https://first.test')
  const oldGuest = await screen.findByTestId('webview-browser-guest')
  const address = screen.getByRole('combobox')
  fireEvent.focus(address)
  fireEvent.change(address, { target: { value: 'file:///tmp/local%20page.html' } })
  fireEvent.submit(address.closest('form')!)
  await waitFor(() => expect(view.router.state.location.search).toEqual({ url: 'file:///tmp/local%20page.html' }))
  const guest = screen.getByTestId('webview-browser-guest')
  expect(guest).not.toBe(oldGuest)
  expect(guest).toHaveAttribute('partition', 'agent-html-artifact')
  expect(guest).toHaveAttribute('src', 'file:///tmp/local%20page.html')
})

it.each([
  ['http://localhost:3000/preview', 'agent-dev-preview'],
  ['about:blank', 'agent-html-artifact']
] as const)('sets the first pop-out guest for %s to %s from the window frame', async (url, profile) => {
  openBrowser(`/app/browser?${new URLSearchParams({ url, profile: 'agent-browser' })}`, profile)
  expect(await screen.findByTestId('webview-browser-guest')).toHaveAttribute('partition', profile)
})

it('preserves a pop-out preview guest during same-origin navigation and switches profiles for a typed external page', async () => {
  const original = 'http://localhost:3000/preview'
  const view = openBrowser(`/app/browser?url=${encodeURIComponent(original)}`, 'agent-dev-preview')
  const guest = await screen.findByTestId('webview-browser-guest')
  const sameOrigin = 'http://localhost:3000/preview#details'
  act(() => {
    guest.dispatchEvent(
      Object.assign(new Event('did-navigate-in-page'), {
        url: sameOrigin,
        isMainFrame: true
      })
    )
  })
  await waitFor(() => expect(view.router.state.location.search).toEqual({ url: sameOrigin }))
  expect(screen.getByTestId('webview-browser-guest')).toBe(guest)
  expect(guest).toHaveAttribute('partition', 'agent-dev-preview')

  const address = screen.getByRole('textbox', { name: en['webview.navigation.address'] })
  fireEvent.focus(address)
  fireEvent.change(address, { target: { value: 'https://127.example.test/' } })
  fireEvent.submit(address.closest('form')!)
  await waitFor(() => {
    expect(screen.getByTestId('webview-browser-guest')).toHaveAttribute('src', 'https://127.example.test/')
    expect(screen.getByTestId('webview-browser-guest')).toHaveAttribute('partition', 'persist:agent-browser')
  })
})

it('restores only whitelisted browser profiles from a standalone browser route', async () => {
  const href = '/app/browser?url=http%3A%2F%2Flocalhost%3A3000%2F&profile='
  const view = openBrowser(href + 'agent-dev-preview')
  expect(await screen.findByTestId('webview-browser-guest')).toHaveAttribute('partition', 'agent-dev-preview')
  view.unmount()
  openBrowser(href + 'mini-app')
  expect(await screen.findByTestId('webview-browser-guest')).toHaveAttribute('partition', 'persist:agent-browser')
})

it('offers screenshots only in enabled pop-outs and warns when the originating conversation is unavailable', async () => {
  mockPreferenceState.set('feature.screenshot.enabled', false)
  const href = '/app/browser?url=https://first.test'
  const disabled = openBrowser(href, 'agent-browser')
  await screen.findByTestId('webview-browser-guest')
  const label = en['webview.popout.screenshot']
  expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument()
  disabled.unmount()

  mockPreferenceState.set('feature.screenshot.enabled', true)
  const standalone = openBrowser(href)
  await screen.findByTestId('webview-browser-guest')
  expect(screen.queryByRole('button', { name: label })).not.toBeInTheDocument()
  standalone.unmount()

  const warning = vi.spyOn(toast, 'warning').mockReturnValue('popout-warning')
  const request = vi.mocked(ipcApi.request)
  const result = Promise.withResolvers<{ status: 'unavailable'; reason: 'target_unavailable' }>()
  request.mockReturnValueOnce(result.promise)
  try {
    openBrowser(href, 'agent-browser')
    const button = await screen.findByRole('button', { name: label })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(request).toHaveBeenCalledExactlyOnceWith('browser.popout.share', { kind: 'screenshot' })
    expect(button).toBeDisabled()
    await act(async () => result.resolve({ status: 'unavailable', reason: 'target_unavailable' }))
    expect(warning).toHaveBeenCalledWith(en['webview.popout.target_unavailable'])
    expect(button).toBeEnabled()
  } finally {
    warning.mockRestore()
  }
})

async function openAnnotationBrowser(isPopout: boolean) {
  const url = 'https://first.test/notes'
  const title = 'Documentation'
  openBrowser(`/app/browser?url=${encodeURIComponent(url)}`, isPopout ? 'agent-browser' : undefined)
  const guest = await screen.findByTestId('webview-browser-guest')
  Object.assign(guest, {
    getURL: () => url,
    getTitle: () => title,
    getWebContentsId: () => 42,
    isLoading: () => false,
    canGoBack: () => false,
    canGoForward: () => false,
    stopFindInPage: vi.fn(),
    send: vi.fn().mockResolvedValue(undefined)
  })
  const sessionId = '00000000-0000-4000-8000-000000000001'
  const annotation = {
    id: '00000000-0000-4000-8000-000000000002',
    comment: 'Revised annotation',
    element: { selector: '#intro', tagName: 'h1', text: 'Intro', ariaLabel: null, role: null }
  }
  const send = (event: WebviewAnnotationGuestEvent) =>
    guest.dispatchEvent(
      Object.assign(new Event('ipc-message'), { channel: WEBVIEW_ANNOTATION_BRIDGE_CHANNEL, args: [event] })
    )
  await act(async () => guest.dispatchEvent(new Event('dom-ready')))
  await act(async () => send({ type: 'state_changed', sessionId, enabled: true, count: 1 }))
  const save = (requestNumber: number, updated: boolean, comment = annotation.comment) =>
    act(async () => {
      send({
        type: 'editor_saved',
        sessionId,
        requestId: `00000000-0000-4000-8000-00000000000${requestNumber}`,
        updated,
        annotation: { ...annotation, comment }
      })
    })
  return { annotation, page: { url, title }, save }
}

it.each([true, false])('forwards a saved guest annotation only for pop-outs (%s)', async (isPopout) => {
  vi.mocked(ipcApi.request).mockImplementation(async (route) =>
    route === 'browser.popout.share' ? { status: 'delivered' } : undefined
  )
  const { annotation, page, save } = await openAnnotationBrowser(isPopout)
  await save(3, false)
  if (isPopout) {
    expect(ipcApi.request).toHaveBeenCalledWith('browser.popout.share', {
      kind: 'annotation',
      annotation,
      updated: false,
      page
    })
  } else {
    expect(ipcApi.request).not.toHaveBeenCalledWith('browser.popout.share', expect.anything())
  }
})

it('retries an undelivered annotation as a new share and sends updates after delivery', async () => {
  using warning = vi.spyOn(toast, 'warning').mockReturnValue('popout-warning')
  const { annotation, page, save } = await openAnnotationBrowser(true)
  const request = vi.mocked(ipcApi.request)
  request
    .mockResolvedValueOnce({ status: 'unavailable', reason: 'target_unavailable' })
    .mockResolvedValueOnce({ status: 'delivered' })
    .mockResolvedValueOnce({ status: 'delivered' })

  const payload = { kind: 'annotation', annotation, page }
  await save(3, false)
  expect(request).toHaveBeenLastCalledWith('browser.popout.share', { ...payload, updated: false })
  expect(warning).toHaveBeenCalledWith(en['webview.popout.target_unavailable'])

  await save(4, true, 'Retried annotation')
  expect(request).toHaveBeenLastCalledWith('browser.popout.share', {
    ...payload,
    annotation: { ...annotation, comment: 'Retried annotation' },
    updated: false
  })

  await save(5, true, 'Edited after delivery')
  expect(request).toHaveBeenLastCalledWith('browser.popout.share', {
    ...payload,
    annotation: { ...annotation, comment: 'Edited after delivery' },
    updated: true
  })
})
