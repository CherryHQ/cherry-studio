// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { mockCacheService, MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { MockUseDataApiUtils, mockUseInfiniteQuery } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils, mockUsePreference } from '@test-mocks/renderer/usePreference'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import en from '@renderer/i18n/locales/en-us.json'
import { ipcApi } from '@renderer/ipc'
import type { BrowserVisit } from '@shared/data/api/schemas/browserVisits'
import type { BrowserImportReason, BrowserImportResult, BrowserImportSource } from '@shared/ipc/schemas/browserImport'

import { BrowserSettings } from '../BrowserSettings'

vi.mock('@renderer/components/VirtualList', () => ({
  GroupedVirtualList: ({
    groups,
    renderGroupHeader,
    renderItem,
    onScroll,
    scrollerProps
  }: {
    groups: Array<{
      group: string
      header: string
      items: BrowserVisit[]
    }>
    renderGroupHeader: (label: string) => React.ReactNode
    renderItem: (item: BrowserVisit) => React.ReactNode
    onScroll: React.UIEventHandler<HTMLDivElement>
    scrollerProps: React.HTMLAttributes<HTMLDivElement>
  }) => (
    <div role="list" {...scrollerProps} onScroll={onScroll}>
      {groups.map((group) => (
        <div key={group.group}>
          {renderGroupHeader(group.header)}
          {group.items.map((item) => (
            <div key={item.id}>{renderItem(item)}</div>
          ))}
        </div>
      ))}
    </div>
  )
}))
const emptyHistoryQuery = () => ({
  pages: [],
  isLoading: false,
  isRefreshing: false,
  error: undefined,
  hasNext: false,
  loadNext: vi.fn(),
  refresh: vi.fn().mockResolvedValue(undefined),
  reset: vi.fn(),
  mutate: vi.fn().mockResolvedValue(undefined)
})
const mockHistory = (data: { items: unknown[]; hasMore: boolean }) =>
  mockUseInfiniteQuery.mockReturnValue({ ...emptyHistoryQuery(), pages: [data], hasNext: data.hasMore })

vi.unmock('@cherrystudio/ui')
vi.unmock('react-i18next')
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))
const { openTab } = vi.hoisted(() => ({ openTab: vi.fn() }))
vi.mock('@renderer/hooks/tab', () => ({ useTabs: () => ({ openTab }) }))
const i18n = createInstance()
const chrome: BrowserImportSource = {
  id: 'chrome:Default',
  browser: 'chrome',
  profile: 'Default',
  history: true,
  cookies: 'requires_authorization'
}
const firefox: BrowserImportSource = {
  id: 'firefox:Default',
  browser: 'firefox',
  profile: 'Default',
  history: false,
  cookies: 'supported'
}
const emptyResult = (): BrowserImportResult => ({
  cancelled: false,
  history: { imported: 0, skipped: 0, failed: 0, unsupported: false },
  cookies: { imported: 0, skipped: 0, failed: 0, unsupported: false },
  localStorage: { imported: 0, skipped: 0, failed: 0, unsupported: false }
})
const renderSettings = () =>
  render(
    <I18nextProvider i18n={i18n}>
      <BrowserSettings />
    </I18nextProvider>
  )
const defaultUsePreference = mockUsePreference.getMockImplementation()!

beforeAll(async () => {
  Element.prototype.scrollIntoView = vi.fn()
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  await i18n.init({
    lng: 'en',
    resources: { en: { translation: en } },
    keySeparator: false,
    interpolation: { escapeValue: false }
  })
})
afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 20))
  cleanup()
})
beforeEach(() => {
  MockCacheUtils.resetMocks()
  mockUsePreference.mockImplementation(defaultUsePreference)
  MockUsePreferenceUtils.resetMocks()
  MockUsePreferenceUtils.setPreferenceValue('app.browser.auto_open_panel', true)
  MockUsePreferenceUtils.setPreferenceValue('app.browser.agent_control.enabled', false)
  MockUsePreferenceUtils.setPreferenceValue('app.browser.open_links_in_browser', false)
  openTab.mockReset()
  MockUseDataApiUtils.resetMocks()
  mockUseInfiniteQuery.mockReset()
  mockHistory({ items: [], hasMore: false })
  vi.mocked(ipcApi.request)
    .mockReset()
    .mockImplementation(async (route) => {
      if (route === 'browser.import.sources') return [chrome]
      if (route === 'browser.import.run') return emptyResult()
      return undefined
    })
})

describe('Browser settings workflows', () => {
  it('opens the import flow by keyboard, defaults to supported data, and restores focus on Escape', async () => {
    const user = userEvent.setup()
    renderSettings()
    expect(screen.queryByRole('dialog', { name: 'Import browser data' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Browser' })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Custom URL' })).toBeDisabled()
    expect(ipcApi.request).not.toHaveBeenCalled()
    const trigger = screen.getByRole('button', { name: 'Import Import browser data' })
    trigger.focus()
    await user.keyboard('{Enter}')
    const dialog = await screen.findByRole('dialog', { name: 'Import browser data' })
    expect(await within(dialog).findByRole('combobox', { name: 'Browser' })).toHaveTextContent('Google Chrome')
    expect(within(dialog).queryByRole('combobox', { name: 'Profile' })).not.toBeInTheDocument()
    expect(within(dialog).getByText('Importing: History · Website data')).toBeVisible()
    await user.click(within(dialog).getByRole('button', { name: 'Import' }))
    await screen.findByText('Import complete')
    expect(ipcApi.request).toHaveBeenCalledWith('browser.import.run', {
      sourceId: chrome.id,
      history: true,
      cookies: true,
      localStorage: false,
      domains: []
    })
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it.each([
    ['dia', 'Dia'],
    ['comet', 'Comet'],
    ['vivaldi', 'Vivaldi'],
    ['opera', 'Opera'],
    ['chromium', 'Chromium']
  ] as const)('imports the selected %s source when Chrome has the same profile name', async (browser, label) => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockImplementation(async (route) =>
      route === 'browser.import.sources'
        ? [
            chrome,
            { ...chrome, id: 'dia:Default', browser: 'dia' },
            { ...chrome, id: 'comet:Default', browser: 'comet' },
            { ...chrome, id: 'vivaldi:Default', browser: 'vivaldi' },
            { ...chrome, id: 'opera:root', browser: 'opera', profile: 'Opera' },
            { ...chrome, id: 'chromium:Default', browser: 'chromium' }
          ]
        : emptyResult()
    )
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Import Import browser data' }))
    const select = await screen.findByRole('combobox', { name: 'Browser' })
    select.focus()
    await user.keyboard('{Enter}')
    await user.click(screen.getByRole('option', { name: label }))
    expect(select).toHaveTextContent(label)
    await user.click(screen.getByRole('button', { name: 'Import' }))
    await screen.findByText('Import complete')
    expect(ipcApi.request).toHaveBeenCalledWith('browser.import.run', {
      sourceId: `${browser}:${browser === 'opera' ? 'root' : 'Default'}`,
      history: true,
      cookies: true,
      localStorage: false,
      domains: []
    })
  })

  it('shows profile names and accounts, disambiguates duplicates and imports by the unchanged source ID', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockImplementation(async (route) =>
      route === 'browser.import.sources'
        ? [
            { ...chrome, displayName: 'Work', account: 'user@example.com' },
            {
              ...chrome,
              id: 'chrome:Profile 1',
              profile: 'Profile 1',
              displayName: 'Work',
              account: 'user@example.com'
            },
            { ...chrome, id: 'chrome:Profile 2', profile: 'Profile 2', displayName: 'Personal' },
            { ...chrome, id: 'chrome:Profile 3', profile: 'Profile 3' }
          ]
        : emptyResult()
    )
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Import Import browser data' }))
    const select = await screen.findByRole('combobox', { name: 'Profile' })
    expect(select).toHaveTextContent('Work · user@example.com (Default)')
    select.focus()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('option', { name: 'Personal' })).toBeVisible()
    expect(screen.getByRole('option', { name: 'Profile 3' })).toBeVisible()
    await user.click(screen.getByRole('option', { name: 'Work · user@example.com (Profile 1)' }))
    await user.click(screen.getByRole('button', { name: 'Import' }))
    await screen.findByText('Import complete')
    expect(ipcApi.request).toHaveBeenCalledWith('browser.import.run', {
      sourceId: 'chrome:Profile 1',
      history: true,
      cookies: true,
      localStorage: false,
      domains: []
    })
  })

  it('imports a cookie-only profile without requiring an unavailable history choice', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockImplementation(async (route) =>
      route === 'browser.import.sources' ? [firefox] : emptyResult()
    )
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Import Import browser data' }))
    await screen.findByText('Importing: Website data')
    await user.click(screen.getByRole('button', { name: 'Import' }))
    await screen.findByText('Import complete')
    expect(ipcApi.request).toHaveBeenCalledWith('browser.import.run', {
      sourceId: firefox.id,
      history: false,
      cookies: true,
      localStorage: false,
      domains: []
    })
  })

  it('keeps file import available with control off and does not report cancellation as success', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockImplementation(async (route) =>
      route === 'browser.import.sources' ? [] : { ...emptyResult(), cancelled: true }
    )
    renderSettings()
    expect(screen.getByRole('switch', { name: 'Allow AI browser control' })).not.toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Import Import browser data' }))
    const pick = await screen.findByRole('button', { name: 'Choose file…' })
    await user.click(pick)
    await waitFor(() => expect(pick).toBeEnabled())
    expect(screen.queryByText('Import complete')).not.toBeInTheDocument()
    expect(ipcApi.request).toHaveBeenCalledWith('browser.import.run', {
      sourceId: undefined,
      history: false,
      cookies: true,
      localStorage: true,
      domains: []
    })
    expect(screen.getByRole('dialog')).toBeVisible()
  })

  it('shows partial results and prevents duplicate imports or dismissal while importing', async () => {
    const user = userEvent.setup()
    let finish!: (value: BrowserImportResult) => void
    vi.mocked(ipcApi.request).mockImplementation(async (route) =>
      route === 'browser.import.sources'
        ? [chrome]
        : new Promise<BrowserImportResult>((resolve) => {
            finish = resolve
          })
    )
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Import Import browser data' }))
    await screen.findByText('Importing: History · Website data')
    await user.click(screen.getByRole('button', { name: 'Import' }))
    expect(screen.getByRole('button', { name: 'Import' })).toBeDisabled()
    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog')).toBeVisible()
    finish({ ...emptyResult(), history: { imported: 4, skipped: 0, failed: 1, unsupported: false } })
    await screen.findByText('Import finished with some data unavailable')
    expect(screen.getByRole('status')).toHaveTextContent('Imported 4, skipped 0, failed 1')
    expect(screen.queryByText('Import complete')).not.toBeInTheDocument()
  })

  it('can retry browser discovery after an error', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('Read failed'))
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Import Import browser data' }))
    await screen.findByRole('alert')
    await user.click(screen.getByRole('button', { name: 'Refresh' }))
    await screen.findByText('Importing: History · Website data')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each([
    ['access_denied', 'Key access was denied: 159. Retry and allow access in the system prompt.'],
    ['app_bound', 'Protected by Windows app-bound encryption: 159. Sign in again in the built-in browser.']
  ] satisfies [BrowserImportReason, string][])(
    'explains %s and does not claim zero imported website data is ready to use',
    async (reason, message) => {
      const user = userEvent.setup()
      vi.mocked(ipcApi.request).mockImplementation(async (route) =>
        route === 'browser.import.sources'
          ? [chrome]
          : {
              ...emptyResult(),
              history: { imported: 627, skipped: 5, failed: 0, unsupported: false },
              cookies: { imported: 0, skipped: 159, failed: 0, unsupported: true, reasons: { [reason]: 159 } }
            }
      )
      renderSettings()
      await user.click(screen.getByRole('button', { name: 'Import Import browser data' }))
      await screen.findByText('Importing: History · Website data')
      await user.click(screen.getByRole('button', { name: 'Import' }))
      expect(await screen.findByText(message)).toBeVisible()
      expect(screen.getByText('Review the imported and skipped data below.')).toBeVisible()
      expect(screen.queryByText(en['settings.browser.importFinishHelp'])).not.toBeInTheDocument()
      expect(screen.getByText('Import finished with some data unavailable')).toBeVisible()
    }
  )

  it('offers reload guidance only after website data was imported', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockImplementation(async (route) =>
      route === 'browser.import.sources'
        ? [chrome]
        : {
            ...emptyResult(),
            cookies: { imported: 2, skipped: 1, failed: 0, unsupported: false, reasons: { expired: 1 } }
          }
    )
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Import Import browser data' }))
    await screen.findByText('Importing: History · Website data')
    await user.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByText(en['settings.browser.importFinishHelp'])).toBeVisible()
    expect(screen.getByText('Expired cookies: 1.')).toBeVisible()
    expect(screen.getByText('Import complete')).toBeVisible()
  })

  it.each([['history'], ['site_data'], ['history', 'site_data'], ['cache']])(
    'clears remembered pages only with successful history or website data clearing: %j',
    async (...kinds) => {
      const user = userEvent.setup()
      const remembered = { first: 'https://private.test/?token=secret', second: 'https://other.test/#secret' }
      MockCacheUtils.setInitialState({ persist: [['ui.browser.last_urls', remembered]] })
      renderSettings()
      await user.click(screen.getByRole('button', { name: 'Clear Clear browsing data' }))
      await user.click(screen.getByRole('checkbox', { name: 'Cached files' }))
      for (const kind of kinds) {
        const label = kind === 'history' ? 'History' : kind === 'site_data' ? 'Website data' : 'Cached files'
        await user.click(screen.getByRole('checkbox', { name: label }))
      }
      mockCacheService.setPersist.mockClear()
      await user.click(screen.getByRole('button', { name: 'Clear' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(mockCacheService.getPersist('ui.browser.last_urls')).toEqual(kinds.includes('cache') ? remembered : {})
      expect(mockCacheService.setPersist.mock.calls.filter(([key]) => key === 'ui.browser.last_urls')).toHaveLength(
        kinds.includes('cache') ? 0 : 1
      )
    }
  )

  it.each(['History', 'Website data'])('retains remembered pages when clearing %s fails', async (label) => {
    const user = userEvent.setup()
    const remembered = { first: 'https://private.test/?token=secret', second: 'https://other.test/#secret' }
    MockCacheUtils.setInitialState({ persist: [['ui.browser.last_urls', remembered]] })
    vi.mocked(ipcApi.request).mockRejectedValue(new Error('Clear failed'))
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Clear Clear browsing data' }))
    await user.click(screen.getByRole('checkbox', { name: label }))
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    await screen.findByRole('alert')
    expect(mockCacheService.getPersist('ui.browser.last_urls')).toEqual(remembered)
  })

  it('requires an explicit clear action and retries only categories that have not been cleared', async () => {
    const user = userEvent.setup()
    const remembered = { first: 'https://private.test/?token=secret', second: 'https://other.test/#secret' }
    MockCacheUtils.setInitialState({ persist: [['ui.browser.last_urls', remembered]] })
    const cleared: string[] = []
    let fail = true
    vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
      if (route === 'browser.data.clear') {
        const { kind } = input as { kind: string }
        if (fail && kind === 'site_data') throw new Error('Clear failed')
        cleared.push(kind)
      }
      return undefined
    })
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Clear Clear browsing data' }))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(cleared).toEqual([])
    expect(mockCacheService.getPersist('ui.browser.last_urls')).toEqual(remembered)
    await user.click(screen.getByRole('button', { name: 'Clear Clear browsing data' }))
    await user.click(screen.getByRole('checkbox', { name: 'History' }))
    await user.click(screen.getByRole('checkbox', { name: 'Website data' }))
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    await screen.findByRole('alert')
    expect(screen.getByRole('checkbox', { name: 'History' })).not.toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Website data' })).toBeChecked()
    expect(cleared).toEqual(['history'])
    expect(mockCacheService.getPersist('ui.browser.last_urls')).toEqual({})
    fail = false
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(cleared).toEqual(['history', 'site_data', 'cache'])
  })

  it('appends visits to the same day while retaining earlier records and stops requesting at the end', async () => {
    const user = userEvent.setup()
    const first = {
      id: 'visit-1',
      title: 'First page',
      url: 'https://example.com/first',
      visitedAt: 100,
      source: 'local'
    }
    const next = { ...first, id: 'visit-2', title: 'Next batch', visitedAt: 50 }
    const loadNext = vi.fn()
    const query = {
      ...emptyHistoryQuery(),
      pages: [{ items: [first], nextCursor: '100:visit-1' }],
      hasNext: true,
      loadNext
    }
    mockUseInfiniteQuery.mockReturnValue(query)
    const view = renderSettings()
    await user.click(screen.getByRole('button', { name: 'Manage History' }))
    const list = screen.getByRole('list', { name: 'History' })
    fireEvent.scroll(list)
    fireEvent.scroll(list)
    expect(loadNext).toHaveBeenCalledTimes(1)
    mockUseInfiniteQuery.mockReturnValue({ ...query, isRefreshing: true })
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <BrowserSettings />
      </I18nextProvider>
    )
    expect(screen.getByRole('button', { name: 'First page' })).toBeDisabled()
    mockUseInfiniteQuery.mockReturnValue({ ...query, hasNext: false, pages: [...query.pages, { items: [next] }] })
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <BrowserSettings />
      </I18nextProvider>
    )
    expect(screen.getByRole('button', { name: 'First page' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Next batch' })).toBeVisible()
    expect(within(list).getAllByRole('heading')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument()
    fireEvent.scroll(list)
    expect(loadNext).toHaveBeenCalledTimes(1)
  })

  it('groups records by local day and keeps deletion in each record menu', async () => {
    const user = userEvent.setup()
    const today = new Date()
    today.setHours(10, 30, 0, 0)
    const yesterday = new Date(today)
    yesterday.setDate(today.getDate() - 1)
    mockHistory({
      items: [
        {
          id: 'today',
          title: 'Latest report',
          url: 'https://example.com/latest',
          visitedAt: today.getTime(),
          source: 'local'
        },
        {
          id: 'yesterday',
          title: 'Older report',
          url: 'https://example.com/older',
          visitedAt: yesterday.getTime(),
          source: 'local'
        }
      ],
      hasMore: false
    })
    const remove = vi.fn().mockResolvedValue({ success: true })
    MockUseDataApiUtils.mockMutationWithTrigger('DELETE', '/browser-visits/:id', remove)
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Manage History' }))
    expect(await screen.findByRole('heading', { name: 'today' })).toBeVisible()
    expect(screen.getByRole('heading', { name: 'yesterday' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Latest report' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Older report' })).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument()
    await user.click(screen.getAllByRole('button', { name: 'More' })[0])
    await user.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    expect(remove).toHaveBeenCalledWith({ params: { id: 'today' } })
  })

  it('keeps history available to retry if the new window fails in minimal mode', async () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const user = userEvent.setup()
    mockHistory({
      items: [{ id: 'v1', title: 'Example', url: 'https://example.com', visitedAt: Date.now(), source: 'local' }],
      hasMore: false
    })
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Manage History' }))
    const visit = await screen.findByRole('button', { name: 'Example' })
    vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('Window creation failed'))
    await user.click(visit)
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(visit).toBeEnabled()
    expect(openTab).not.toHaveBeenCalled()
    await user.click(visit)
    await waitFor(() => expect(visit).not.toBeInTheDocument())
  })

  it('opens browser history in a visible window in minimal mode', async () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const user = userEvent.setup()
    const url = 'https://example.com/page?a=1#details'
    mockHistory({
      items: [{ id: 'v1', title: 'Example', url, visitedAt: Date.now(), source: 'local' }],
      hasMore: false
    })
    renderSettings()
    await user.click(screen.getByRole('button', { name: 'Manage History' }))
    await user.click(await screen.findByRole('button', { name: 'More' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Open in New Window' }))
    expect(ipcApi.request).toHaveBeenCalledWith(
      'tab.detach',
      expect.objectContaining({
        type: 'route',
        title: 'Example',
        url: '/app/browser?url=https%3A%2F%2Fexample.com%2Fpage%3Fa%3D1%23details'
      })
    )
    expect(openTab).not.toHaveBeenCalled()
  })

  it.each(['title', 'menu'])(
    'opens history from the %s in a new browser tab, preserving the complete URL',
    async (entry) => {
      const user = userEvent.setup()
      const url = 'http://internal.test/dashboard?q=a%26b&lang=zh#section'
      mockHistory({
        items: [{ id: 'visit-1', title: 'Dashboard', url, visitedAt: Date.now(), source: 'local' }],
        hasMore: false
      })
      renderSettings()
      await user.click(screen.getByRole('button', { name: 'Manage History' }))
      const open = await screen.findByRole('button', { name: 'Dashboard' })
      await waitFor(() => expect(open).toBeEnabled())
      expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
      await user.click(screen.getByRole('button', { name: 'More' }))
      await user.click(await screen.findByRole('menuitem', { name: 'Copy' }))
      expect(await navigator.clipboard.readText()).toBe(url)
      if (entry === 'menu') {
        await user.click(screen.getByRole('button', { name: 'More' }))
        await user.click(await screen.findByRole('menuitem', { name: 'Open in new tab' }))
      } else {
        await user.click(open)
      }
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      expect(openTab).toHaveBeenCalledWith(
        '/app/browser?url=http%3A%2F%2Finternal.test%2Fdashboard%3Fq%3Da%2526b%26lang%3Dzh%23section',
        { title: 'Dashboard', forceNew: true }
      )
      expect(ipcApi.request).not.toHaveBeenCalled()
    }
  )
})

describe('Browser preferences', () => {
  const waitForBrowserSwitchSave = async (label: string) => {
    const toggle = screen.getByRole('switch', { name: label })
    await waitFor(() => expect(toggle).not.toBeDisabled())
  }

  it('changes browser preferences only through the switches, not their titles', async () => {
    const user = userEvent.setup()
    renderSettings()
    for (const key of ['settings.browser.control', 'settings.browser.openLinks'] as const) {
      const toggle = screen.getByRole('switch', { name: en[key] })
      expect(toggle).not.toBeChecked()
      await user.click(screen.getByText(en[key], { exact: true }))
      expect(toggle).not.toBeChecked()
      await user.click(toggle)
      await waitFor(() => expect(toggle).toBeChecked())
      await waitForBrowserSwitchSave(en[key])
    }
  })

  it('saves auto-opening independently of control and link routing, including after remount', async () => {
    const user = userEvent.setup()
    const view = renderSettings()
    const label = en['settings.browser.autoOpenPanel']
    const toggle = screen.getByRole('switch', { name: label })
    expect(toggle).toHaveAccessibleDescription(en['settings.browser.autoOpenPanelHelp'])
    expect(toggle).toBeChecked()
    expect(screen.getByRole('switch', { name: en['settings.browser.control'] })).not.toBeChecked()
    expect(toggle).toBeEnabled()
    await user.click(screen.getByText(label, { exact: true }))
    expect(toggle).toBeChecked()
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.auto_open_panel')).toBe(true)
    await user.click(toggle)
    await waitFor(() => expect(toggle).not.toBeChecked())
    await waitForBrowserSwitchSave(label)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.auto_open_panel')).toBe(false)
    view.unmount()
    renderSettings()
    const savedToggle = screen.getByRole('switch', { name: label })
    expect(savedToggle).not.toBeChecked()
    await user.click(savedToggle)
    await waitFor(() => expect(savedToggle).toBeChecked())
    await waitForBrowserSwitchSave(label)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.auto_open_panel')).toBe(true)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.agent_control.enabled')).toBe(false)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.open_links_in_browser')).toBe(false)
  })

  it('saves Chat link routing independently and does not toggle from its title', async () => {
    const user = userEvent.setup()
    renderSettings()
    const label = en['settings.browser.openChatLinks']
    const toggle = screen.getByRole('switch', { name: label })
    expect(toggle).not.toBeChecked()
    expect(toggle).toHaveAccessibleDescription(en['settings.browser.openChatLinksHelp'])
    await user.click(screen.getByText(label, { exact: true }))
    expect(toggle).not.toBeChecked()
    await user.click(toggle)
    await waitForBrowserSwitchSave(label)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.open_chat_links_in_right_panel')).toBe(true)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.open_links_in_browser')).toBe(false)
  })

  it('persists website routing independently of Agent control', async () => {
    const user = userEvent.setup()
    renderSettings()
    const openLinks = screen.getByRole('switch', { name: en['settings.browser.openLinks'] })
    await user.click(openLinks)
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['app.browser.open_links_in_browser']).toBe(true)
    )
    await waitForBrowserSwitchSave(en['settings.browser.openLinks'])
    expect(MockUsePreferenceUtils.getAllPreferenceValues()['app.browser.agent_control.enabled']).not.toBe(true)
  })

  it('persists browser control without individual tool permission settings', async () => {
    const user = userEvent.setup()
    const view = renderSettings()
    const control = screen.getByRole('switch', { name: en['settings.browser.control'] })
    await user.click(control)
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['app.browser.agent_control.enabled']).toBe(true)
    )
    await waitForBrowserSwitchSave(en['settings.browser.control'])
    view.unmount()
    renderSettings()
    const controlAfterRemount = screen.getByRole('switch', { name: en['settings.browser.control'] })
    expect(controlAfterRemount).toBeChecked()
    expect(screen.queryByRole('button', { name: 'Manage Tool permissions' })).not.toBeInTheDocument()
    await user.click(controlAfterRemount)
    await waitFor(() =>
      expect(MockUsePreferenceUtils.getAllPreferenceValues()['app.browser.agent_control.enabled']).toBe(false)
    )
    await waitForBrowserSwitchSave(en['settings.browser.control'])
  })
})

describe('Browser start page', () => {
  const chooseMode = async (user: ReturnType<typeof userEvent.setup>, label: string) => {
    const select = screen.getByRole('combobox', { name: 'Start page' })
    select.focus()
    await user.keyboard('{Enter}')
    await user.click(screen.getByRole('option', { name: label }))
    await waitFor(() => expect(select).toBeEnabled())
  }

  it.each(['Blank page', 'Custom URL'])('erases all remembered pages when leaving last for %s', async (label) => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.browser.start_page.mode', 'last')
    MockCacheUtils.setInitialState({
      persist: [
        ['ui.browser.last_urls', { first: 'https://private.test/?token=secret', second: 'https://other.test/' }]
      ]
    })
    renderSettings()
    await chooseMode(user, label)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.mode')).toBe(
      label === 'Blank page' ? 'blank' : 'custom'
    )
    expect(mockCacheService.getPersist('ui.browser.last_urls')).toEqual({})
  })

  it('retains remembered pages on entering last and erases them only after leaving succeeds', async () => {
    const user = userEvent.setup()
    const remembered = { first: 'https://saved.test/', second: 'https://other.test/' }
    MockCacheUtils.setInitialState({ persist: [['ui.browser.last_urls', remembered]] })
    let finishSave!: () => void
    const pending = new Promise<void>((resolve) => {
      finishSave = resolve
    })
    mockUsePreference.mockImplementation((key, options) => {
      const [value, setValue] = defaultUsePreference(key, options)
      return [
        value,
        async (next) => {
          if (key === 'app.browser.start_page.mode' && next === 'blank') await pending
          await setValue(next)
        }
      ]
    })
    renderSettings()
    await chooseMode(user, 'Last opened page')
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.mode')).toBe('last')
    expect(mockCacheService.getPersist('ui.browser.last_urls')).toEqual(remembered)
    const select = screen.getByRole('combobox', { name: 'Start page' })
    select.focus()
    await user.keyboard('{Enter}')
    await user.click(screen.getByRole('option', { name: 'Blank page' }))
    expect(select).toBeDisabled()
    expect(mockCacheService.getPersist('ui.browser.last_urls')).toEqual(remembered)
    finishSave()
    await waitFor(() => expect(select).toBeEnabled())
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.mode')).toBe('blank')
    expect(mockCacheService.getPersist('ui.browser.last_urls')).toEqual({})
  })

  it('retains remembered pages when leaving last mode is rejected', async () => {
    const user = userEvent.setup()
    const remembered = { first: 'https://saved.test/', second: 'https://other.test/' }
    MockCacheUtils.setInitialState({ persist: [['ui.browser.last_urls', remembered]] })
    MockUsePreferenceUtils.setPreferenceValue('app.browser.start_page.mode', 'last')
    MockUsePreferenceUtils.mockPreferenceError('app.browser.start_page.mode', new Error('Save failed'))
    renderSettings()
    await chooseMode(user, 'Blank page')
    expect(await screen.findByRole('alert')).toHaveTextContent(en['settings.browser.error'])
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.mode')).toBe('last')
    expect(mockCacheService.getPersist('ui.browser.last_urls')).toEqual(remembered)
  })

  it('persists a keyboard-selected mode independently of AI control and auto-opening', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.browser.auto_open_panel', false)
    const view = renderSettings()
    const select = screen.getByRole('combobox', { name: 'Start page' })
    expect(select).toHaveTextContent('Blank page')
    select.focus()
    await user.keyboard('{Enter}')
    await user.keyboard('{ArrowDown}{Enter}')
    await waitFor(() => expect(select).toBeEnabled())
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.mode')).toBe('last')
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.agent_control.enabled')).toBe(false)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.auto_open_panel')).toBe(false)
    view.unmount()
    renderSettings()
    expect(screen.getByRole('combobox', { name: 'Start page' })).toHaveTextContent('Last opened page')
  })

  it.each([
    ['  https://example.com/path?q=1#section  ', 'https://example.com/path?q=1#section'],
    ['  not a valid URL  ', 'not a valid URL'],
    ['   ', '']
  ])('saves the trimmed draft %j verbatim on blur and retains it across modes and remount', async (draft, saved) => {
    const user = userEvent.setup()
    const previous = 'https://previous.example/'
    MockUsePreferenceUtils.setPreferenceValue('app.browser.start_page.custom_url', previous)
    const view = renderSettings()
    await chooseMode(user, 'Custom URL')
    const input = screen.getByRole('textbox', { name: 'Custom URL' })
    expect(input).toHaveAccessibleDescription(en['settings.browser.startPageCustomUrlHelp'])
    await user.clear(input)
    await user.type(input, draft)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.custom_url')).toBe(previous)
    await user.tab()
    await waitFor(() => expect(input).toBeEnabled())
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.custom_url')).toBe(saved)
    expect(input).toHaveValue(saved)
    await chooseMode(user, 'Blank page')
    expect(input).toBeDisabled()
    expect(input).toHaveValue(saved)
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.custom_url')).toBe(saved)
    await chooseMode(user, 'Custom URL')
    expect(screen.getByRole('textbox', { name: 'Custom URL' })).toHaveValue(saved)
    view.unmount()
    renderSettings()
    expect(screen.getByRole('textbox', { name: 'Custom URL' })).toHaveValue(saved)
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'saves the custom start page only after IME composition (%j)',
    async (compositionEvent) => {
      const key = 'app.browser.start_page.custom_url'
      const previous = 'https://previous.example/'
      MockUsePreferenceUtils.setPreferenceValue('app.browser.start_page.mode', 'custom')
      MockUsePreferenceUtils.setPreferenceValue(key, previous)
      renderSettings()
      const input = screen.getByRole('textbox', { name: 'Custom URL' })
      fireEvent.change(input, { target: { value: 'https://example.com/ni' } })

      expect(fireEvent.keyDown(input, { key: 'Enter', ...compositionEvent })).toBe(true)
      expect(input).toBeEnabled()
      expect(MockUsePreferenceUtils.getPreferenceValue(key)).toBe(previous)

      fireEvent.change(input, { target: { value: 'https://example.com/你' } })
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(MockUsePreferenceUtils.getPreferenceValue(key)).toBe('https://example.com/你'))
    }
  )

  it('commits Enter and blur only once, and skips unchanged trimmed drafts', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.browser.start_page.mode', 'custom')
    let finishSave!: () => void
    const pending = new Promise<void>((resolve) => {
      finishSave = resolve
    })
    const savedValues: string[] = []
    mockUsePreference.mockImplementation((key, options) => {
      const [value, setValue] = defaultUsePreference(key, options)
      return [
        value,
        async (next) => {
          if (key === 'app.browser.start_page.custom_url') {
            savedValues.push(next)
            await pending
          }
          await setValue(next)
        }
      ]
    })
    renderSettings()
    const input = screen.getByRole('textbox', { name: 'Custom URL' })
    await user.type(input, ' https://example.com/ ')
    await user.keyboard('{Enter}')
    // Deliver blur before persistence finishes to exercise the Enter/blur race.
    fireEvent.blur(input)
    expect(input).toBeDisabled()
    expect(savedValues).toEqual(['https://example.com/'])
    finishSave()
    await waitFor(() => expect(input).toBeEnabled())
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.custom_url')).toBe('https://example.com/')
    await user.click(input)
    await user.type(input, ' ')
    await user.keyboard('{Enter}')
    await user.tab()
    expect(savedValues).toEqual(['https://example.com/'])
  })

  it('keeps a rejected draft editable and retries it without restoring the old URL', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.browser.start_page.mode', 'custom')
    MockUsePreferenceUtils.setPreferenceValue('app.browser.start_page.custom_url', 'https://previous.example/')
    MockUsePreferenceUtils.mockPreferenceError('app.browser.start_page.custom_url', new Error('Save failed'))
    const view = renderSettings()
    const input = screen.getByRole('textbox', { name: 'Custom URL' })
    await user.clear(input)
    await user.type(input, 'failed draft')
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('alert')).toHaveTextContent(en['settings.browser.error'])
    expect(input).toBeEnabled()
    expect(input).toHaveValue('failed draft')
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.custom_url')).toBe(
      'https://previous.example/'
    )
    mockUsePreference.mockImplementation(defaultUsePreference)
    view.rerender(
      <I18nextProvider i18n={i18n}>
        <BrowserSettings />
      </I18nextProvider>
    )
    expect(input).toHaveValue('failed draft')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(input).toBeEnabled())
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.custom_url')).toBe('failed draft')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('reports a mode persistence failure through the existing translated alert', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.mockPreferenceError('app.browser.start_page.mode', new Error('Save failed'))
    renderSettings()
    await chooseMode(user, 'Last opened page')
    expect(await screen.findByRole('alert')).toHaveTextContent(en['settings.browser.error'])
    expect(MockUsePreferenceUtils.getPreferenceValue('app.browser.start_page.mode')).toBe('blank')
    expect(screen.getByRole('combobox', { name: 'Start page' })).toHaveTextContent('Blank page')
  })

  it('displays invalid stored text as stored and resynchronizes only when the stored URL changes', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('app.browser.start_page.mode', 'custom')
    MockUsePreferenceUtils.setPreferenceValue('app.browser.start_page.custom_url', '  invalid stored text  ')
    const view = renderSettings()
    const input = screen.getByRole('textbox', { name: 'Custom URL' })
    expect(input).toHaveValue('  invalid stored text  ')
    await user.clear(input)
    await user.type(input, 'local draft')
    const rerender = () =>
      view.rerender(
        <I18nextProvider i18n={i18n}>
          <BrowserSettings />
        </I18nextProvider>
      )
    rerender()
    expect(input).toHaveValue('local draft')
    MockUsePreferenceUtils.simulateExternalPreferenceChange(
      'app.browser.start_page.custom_url',
      'external invalid text'
    )
    rerender()
    expect(input).toHaveValue('external invalid text')
  })

  it('opens the Passwords manager dialog, renders saved entries without plaintext, and removes entries', async () => {
    const user = userEvent.setup()
    vi.mocked(ipcApi.request).mockImplementation(async (channel: string) => {
      if (channel === 'browser.passwords.list') {
        return {
          supported: true,
          credentials: [
            {
              id: 'cred-1',
              origin: 'https://github.com',
              username: 'octocat',
              createdAt: 1000,
              blockedByUser: false
            }
          ]
        }
      }
      if (channel === 'browser.passwords.remove') {
        return { removed: true }
      }
      return {}
    })

    renderSettings()
    await user.click(screen.getByRole('button', { name: /Manage Passwords/i }))

    expect(await screen.findByText('github.com')).toBeVisible()
    expect(screen.getByText('octocat')).toBeVisible()
    expect(screen.getByText('••••••••')).toBeVisible()

    await user.click(screen.getByRole('button', { name: en['common.delete'] }))
    await waitFor(() => expect(ipcApi.request).toHaveBeenCalledWith('browser.passwords.remove', { id: 'cred-1' }))
    await waitFor(() => expect(screen.queryByText('github.com')).not.toBeInTheDocument())
  })
})
