// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { mockPreferenceService, mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { WebviewTag } from 'electron'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { TabIdProvider } from '@renderer/components/layout/TabIdProvider'
import { Route as BrowserRoute } from '@renderer/routes/app/browser'
import { getDefaultValue } from '@shared/data/preference/preferenceUtils'

import { BrowserPage } from '../BrowserPage'

vi.unmock('@cherrystudio/ui')
const tabs = vi.hoisted(() => ({
  activeTabId: 'browser-tab',
  tabs: [{ id: 'browser-tab', type: 'route', url: '/app/browser?url=https://first.test', title: 'Old title' }],
  updateTab: vi.fn()
}))
vi.mock('@renderer/hooks/tab/useTabsContext', () => ({ useOptionalTabsContext: () => tabs }))

beforeEach(() => {
  vi.clearAllMocks()
  mockPreferenceService._resetMockState()
  mockPreferenceState.set('app.browser.start_page.mode', getDefaultValue('app.browser.start_page.mode'))
  mockPreferenceState.set('app.browser.start_page.custom_url', getDefaultValue('app.browser.start_page.custom_url'))
  MockCacheUtils.resetMocks()
})
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn().mockResolvedValue(undefined) }, useIpcOn: vi.fn() }))

function openBrowser(href: string) {
  const root = createRootRoute()
  const route = createRoute({
    getParentRoute: () => root,
    path: '/app/browser',
    validateSearch: BrowserRoute.options.validateSearch,
    component: () => (
      <TabIdProvider tabId="browser-tab">
        <BrowserPage initialUrl={route.useSearch().url} />
      </TabIdProvider>
    )
  })
  const router = createRouter({
    routeTree: root.addChildren([route]),
    history: createMemoryHistory({ initialEntries: [href] })
  })
  return { router, ...render(<RouterProvider router={router} />) }
}

describe('Browser tab restoration', () => {
  it.each([
    ['/app/browser', 'https://custom.test/start?q=1#section'],
    ['/app/browser?url=', 'https://custom.test/start?q=1#section'],
    ['/app/browser?url=%20%20', 'https://custom.test/start?q=1#section'],
    ['/app/browser?url=123', 'https://custom.test/start?q=1#section'],
    ['/app/browser?url=about%3Ablank', 'about:blank'],
    ['/app/browser?url=chrome-extension%3A%2F%2Fext-1%2Foptions.html', 'chrome-extension://ext-1/options.html'],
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
    expect(() => validate({ url: 'chrome-extension://' })).toThrow()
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
