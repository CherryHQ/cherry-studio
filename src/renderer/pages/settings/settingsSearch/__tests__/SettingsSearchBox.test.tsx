import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { Activity } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import SettingsSearchBox from '../SettingsSearchBox'
import { SettingsSearchDomIdsProvider, useSettingsSearchDomIds } from '../SettingsSearchDomIds'
import { publishResults, setLiveQuery, useSettingsSearchKeyboard } from '../store'

const { locationMock, navigateMock, routerMock, searchMock, onCollapseMock } = vi.hoisted(() => ({
  locationMock: { pathname: '/settings/general', state: {} },
  navigateMock: vi.fn(),
  routerMock: {
    history: { canGoBack: vi.fn(() => true), back: vi.fn() }
  },
  searchMock: {} as Record<string, unknown>,
  onCollapseMock: vi.fn()
}))

vi.mock('@tanstack/react-router', () => ({
  useLocation: () => locationMock,
  useNavigate: () => navigateMock,
  useRouter: () => routerMock,
  useSearch: () => ({ ...searchMock })
}))

vi.mock('@cherrystudio/ui', () => ({
  SearchInput: ({
    value,
    onChange,
    onKeyDown,
    onBlur,
    onClear,
    'aria-controls': ariaControls,
    'aria-activedescendant': ariaActivedescendant
  }: {
    value: string
    onChange: (e: { target: { value: string } }) => void
    onKeyDown: (e: { key: string; preventDefault: () => void }) => void
    onBlur?: () => void
    onClear?: () => void
    'aria-controls'?: string
    'aria-activedescendant'?: string
  }) => (
    <div>
      <input
        data-testid="search-input"
        value={value}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onBlur={onBlur}
        aria-controls={ariaControls}
        aria-activedescendant={ariaActivedescendant}
      />
      {value && onClear ? <button type="button" data-testid="clear-btn" onClick={onClear} /> : null}
    </div>
  )
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

describe('SettingsSearchBox', () => {
  afterEach(() => vi.useRealTimers())

  beforeEach(() => {
    locationMock.pathname = '/settings/general'
    locationMock.state = {}
    delete searchMock.q
    navigateMock.mockReset()
    routerMock.history.back.mockReset()
    routerMock.history.canGoBack.mockReturnValue(true)
    setLiveQuery(undefined)
    publishResults(0)
    onCollapseMock.mockReset()
  })

  it('reports collapse on empty Escape/blur off the search page without walking history', () => {
    render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId('search-input')

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(onCollapseMock).toHaveBeenCalledTimes(1)
    expect(routerMock.history.back).not.toHaveBeenCalled()

    fireEvent.blur(input)
    expect(onCollapseMock).toHaveBeenCalledTimes(2)
  })

  it('reports collapse when navigation leaves the search page', () => {
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    const view = render(<SettingsSearchBox onCollapse={onCollapseMock} />)

    locationMock.pathname = '/settings/general'
    searchMock.q = undefined
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)

    expect(onCollapseMock).toHaveBeenCalledTimes(1)
  })

  it('flushes navigation to the results on Enter off the search page', async () => {
    vi.useFakeTimers()
    render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId('search-input')

    // Type and press Enter within the debounce window: the results list is
    // not mounted off the search page, so Enter must navigate now, not no-op
    fireEvent.change(input, { target: { value: 'pro' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect(navigateMock).toHaveBeenCalledTimes(1)
    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/settings/search', search: { q: 'pro' }, replace: false })
    )

    // The flushed debounce timer must not fire a second navigation later
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenCalledTimes(1)
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    'leaves IME confirmation and dismissal to the input method (%j)',
    (compositionEvent) => {
      vi.useFakeTimers()
      render(<SettingsSearchBox onCollapse={onCollapseMock} />)
      const input = screen.getByTestId('search-input')
      fireEvent.change(input, { target: { value: 'ni' } })

      expect(fireEvent.keyDown(input, { key: 'Enter', ...compositionEvent })).toBe(true)
      expect(fireEvent.keyDown(input, { key: 'Escape', ...compositionEvent })).toBe(true)
      expect(input).toHaveValue('ni')
      expect(navigateMock).not.toHaveBeenCalled()
      expect(onCollapseMock).not.toHaveBeenCalled()

      fireEvent.keyDown(input, { key: 'Enter' })
      expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ search: { q: 'ni' } }))
    }
  )

  it('clearing before the first push keeps search available and cancels navigation', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useSettingsSearchKeyboard())
    render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId<HTMLInputElement>('search-input')

    fireEvent.change(input, { target: { value: 'pro' } })
    fireEvent.click(screen.getByTestId('clear-btn'))

    expect(input.value).toBe('')
    expect(result.current.liveQuery).toBe('')
    expect(onCollapseMock).not.toHaveBeenCalled()
    expect(routerMock.history.back).not.toHaveBeenCalled()
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'theme' } })
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/settings/search', search: { q: 'theme' }, replace: false })
    )
  })

  it('does not walk history back when a deep-link dispatch lands on the search page', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useSettingsSearchKeyboard())
    const view = render(<SettingsSearchBox onCollapse={onCollapseMock} />)

    // External dispatch navigates to /settings/search?q= while the input is
    // still empty — the seed setValue is in flight for one effect pass
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)

    expect(routerMock.history.back).not.toHaveBeenCalled()

    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/settings/search', search: { q: 'proxy' }, replace: true })
    )
    expect(screen.getByTestId<HTMLInputElement>('search-input').value).toBe('proxy')
    expect(result.current.liveQuery).toBe('proxy')
    expect(navigateMock.mock.calls.some(([options]) => typeof options.search === 'function')).toBe(false)
  })

  it('clearing an active search replaces q with absence and keeps the session', async () => {
    vi.useFakeTimers()
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    const { result } = renderHook(() => useSettingsSearchKeyboard())
    const view = render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId<HTMLInputElement>('search-input')

    fireEvent.change(input, { target: { value: '' } })

    expect(input.value).toBe('')
    expect(result.current.liveQuery).toBe('')
    expect(routerMock.history.back).not.toHaveBeenCalled()
    expect(onCollapseMock).not.toHaveBeenCalled()
    expect(navigateMock).toHaveBeenCalledTimes(1)
    expect(navigateMock).toHaveBeenLastCalledWith({
      to: '/settings/search',
      replace: true,
      state: expect.any(Function),
      search: expect.any(Function)
    })
    const previous = { q: 'proxy', panel: 'advanced', id: 'provider-1', focusId: 'anchor' }
    expect(navigateMock.mock.calls[0][0].search(previous)).toEqual({
      panel: 'advanced',
      id: 'provider-1',
      focusId: 'anchor'
    })
    expect(previous).toEqual({ q: 'proxy', panel: 'advanced', id: 'provider-1', focusId: 'anchor' })

    delete searchMock.q
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)
    navigateMock.mockClear()
    fireEvent.change(input, { target: { value: 'theme' } })
    fireEvent.change(input, { target: { value: '' } })
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).not.toHaveBeenCalled()

    fireEvent.change(input, { target: { value: 'theme' } })
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ search: { q: 'theme' }, replace: true }))
  })

  it('mirrors a whitespace-only user edit without normalizing the raw input or leaving', () => {
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId<HTMLInputElement>('search-input')
    fireEvent.change(input, { target: { value: '   ' } })

    expect(input.value).toBe('   ')
    expect(routerMock.history.back).not.toHaveBeenCalled()
    expect(onCollapseMock).not.toHaveBeenCalled()
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/settings/search',
      replace: true,
      state: expect.any(Function),
      search: expect.any(Function)
    })
    expect(navigateMock.mock.calls[0][0].search({ q: 'proxy' })).toEqual({})
  })

  it('preserves a whitespace-only seed across mount and Activity re-show until the user clears it', async () => {
    vi.useFakeTimers()
    locationMock.pathname = '/settings/search'
    searchMock.q = '   '
    const view = render(
      <Activity mode="visible">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )
    view.rerender(
      <Activity mode="hidden">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )
    view.rerender(
      <Activity mode="visible">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(screen.getByTestId<HTMLInputElement>('search-input').value).toBe('   ')
    expect(navigateMock).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('clear-btn'))
    expect(screen.getByTestId<HTMLInputElement>('search-input').value).toBe('')
    expect(navigateMock).toHaveBeenCalledWith({
      to: '/settings/search',
      replace: true,
      state: expect.any(Function),
      search: expect.any(Function)
    })
    expect(navigateMock.mock.calls[0][0].search({ q: '   ' })).toEqual({})
    expect(routerMock.history.back).not.toHaveBeenCalled()
    expect(onCollapseMock).not.toHaveBeenCalled()
  })

  it('follows external ?q= updates within the same search tab', () => {
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    const view = render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId('search-input')
    expect((input as HTMLInputElement).value).toBe('proxy')

    // Same pathname, only the query param changes (history back/forward,
    // another deep link) — the input must track the URL
    searchMock.q = 'theme'
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)

    expect((input as HTMLInputElement).value).toBe('theme')
  })

  it('publishes keystrokes to the live query store immediately (pre-debounce)', () => {
    render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId('search-input')
    const { result } = renderHook(() => useSettingsSearchKeyboard())

    fireEvent.change(input, { target: { value: 'pro' } })

    // Before any debounced navigation: Enter must already jump on 'pro'
    expect(result.current.liveQuery).toBe('pro')
    expect(navigateMock).not.toHaveBeenCalled()
  })

  it('releases the live query on unmount (hidden tab must not leak it)', () => {
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    const { result } = renderHook(() => useSettingsSearchKeyboard())
    const { unmount } = render(<SettingsSearchBox onCollapse={onCollapseMock} />)

    fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'pro' } })
    expect(result.current.liveQuery).toBe('pro')

    unmount()
    // Store is window-global across tabs: a hidden tab falls back to its URL
    expect(result.current.liveQuery).toBeUndefined()
  })

  it('pushes a fresh history entry for the first search after Escape ends the session', async () => {
    vi.useFakeTimers()
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    const view = render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId('search-input')

    fireEvent.keyDown(input, { key: 'Escape' })
    expect(routerMock.history.back).toHaveBeenCalled()

    // Landing on another section collapses the box back to the icon — the
    // next search re-expands it, and that fresh session must push (not replace)
    locationMock.pathname = '/settings/general'
    searchMock.q = undefined
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)

    fireEvent.change(screen.getByTestId('search-input'), { target: { value: 'theme' } })
    // replace:false is the contract: back must return to the origin section
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/settings/search', search: { q: 'theme' }, replace: false })
    )
  })

  it('preserves newer input when an earlier debounced URL mirror arrives late', async () => {
    vi.useFakeTimers()
    let completeNavigation!: () => void
    navigateMock.mockImplementationOnce(() => new Promise<void>((resolve) => (completeNavigation = resolve)))
    const { result } = renderHook(() => useSettingsSearchKeyboard())
    const view = render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId<HTMLInputElement>('search-input')

    fireEvent.change(input, { target: { value: 'prox' } })
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenCalledWith(
      expect.objectContaining({ to: '/settings/search', search: { q: 'prox' } })
    )
    fireEvent.change(input, { target: { value: 'proxy' } })
    expect(input.value).toBe('proxy')

    await act(async () => {
      locationMock.pathname = '/settings/search'
      searchMock.q = 'prox'
      locationMock.state = navigateMock.mock.calls[0][0].state(locationMock.state)
      view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)
      completeNavigation()
    })

    expect(input.value).toBe('proxy')
    expect(result.current.liveQuery).toBe('proxy')
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ to: '/settings/search', search: { q: 'proxy' }, replace: true })
    )
  })

  it('restores an acknowledged mirror when history revisits it after an external query', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useSettingsSearchKeyboard())
    const view = render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId<HTMLInputElement>('search-input')

    fireEvent.change(input, { target: { value: 'proxy' } })
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenCalledTimes(1)
    const searchHistoryState = navigateMock.mock.calls[0][0].state(locationMock.state)
    locationMock.pathname = '/settings/search'
    locationMock.state = searchHistoryState
    searchMock.q = 'proxy'
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)

    locationMock.state = {}
    searchMock.q = 'theme'
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)
    expect(input.value).toBe('theme')
    expect(result.current.liveQuery).toBe('theme')

    fireEvent.change(input, { target: { value: 'unfinished edit' } })
    locationMock.state = searchHistoryState
    searchMock.q = 'proxy'
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)
    expect(input.value).toBe('proxy')
    expect(result.current.liveQuery).toBe('proxy')
  })

  it('replaces, not pushes, the mirrored navigate after a back/forward re-entry', async () => {
    vi.useFakeTimers()
    const view = render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    const input = screen.getByTestId('search-input')

    // First session on general pushes the search entry
    fireEvent.change(input, { target: { value: 'proxy' } })
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenCalledTimes(1)

    // The push lands; jumping to a result leaves, then browser-forward returns
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)
    locationMock.pathname = '/settings/provider'
    searchMock.q = undefined
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    view.rerender(<SettingsSearchBox onCollapse={onCollapseMock} />)

    // The URL seed re-fires the debounced mirror — landing on an existing
    // entry again must replace it, not push a duplicate behind it
    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(navigateMock).toHaveBeenCalledTimes(2)
    expect(navigateMock).toHaveBeenLastCalledWith(expect.objectContaining({ replace: true }))
  })

  it('leaves exactly once on Escape without an empty mirror or delayed navigation', async () => {
    vi.useFakeTimers()
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    render(<SettingsSearchBox onCollapse={onCollapseMock} />)

    fireEvent.keyDown(screen.getByTestId('search-input'), { key: 'Escape' })

    await act(() => vi.advanceTimersByTimeAsync(250))
    expect(routerMock.history.back).toHaveBeenCalledTimes(1)
    expect(navigateMock).not.toHaveBeenCalled()
  })

  it('still dismisses an already-empty search on Escape', () => {
    locationMock.pathname = '/settings/search'
    render(<SettingsSearchBox onCollapse={onCollapseMock} />)
    fireEvent.keyDown(screen.getByTestId('search-input'), { key: 'Escape' })
    expect(routerMock.history.back).toHaveBeenCalledTimes(1)
    expect(navigateMock).not.toHaveBeenCalled()
  })

  it('fires the fallback navigation only once when back is unavailable', () => {
    routerMock.history.canGoBack.mockReturnValue(false)
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    render(<SettingsSearchBox onCollapse={onCollapseMock} />)

    fireEvent.keyDown(screen.getByTestId('search-input'), { key: 'Escape' })

    expect(navigateMock).toHaveBeenCalledTimes(1)
    expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ to: '/settings/general' }))
  })

  it('keeps input typed during the hide window across an <Activity> show', () => {
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    const { result } = renderHook(() => useSettingsSearchKeyboard())
    const view = render(
      <Activity mode="visible">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )
    const input = screen.getByTestId('search-input')

    // Type within the debounce window, then the tab is hidden mid-flight
    fireEvent.change(input, { target: { value: 'theme' } })
    view.rerender(
      <Activity mode="hidden">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )
    view.rerender(
      <Activity mode="visible">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )

    // The URL mirror is still q=proxy; the surviving input must win
    expect((input as HTMLInputElement).value).toBe('theme')
    // Re-show re-publishes the surviving input to the window-global store
    expect(result.current.liveQuery).toBe('theme')
  })

  it('still follows a genuine external ?q= change after an <Activity> re-show', () => {
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    const view = render(
      <Activity mode="visible">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )
    view.rerender(
      <Activity mode="hidden">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )
    view.rerender(
      <Activity mode="visible">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )

    // The re-show guard must only skip UNCHANGED urlQuery values — a real
    // external update (back/forward, deep link) still overrides the box
    searchMock.q = 'theme'
    view.rerender(
      <Activity mode="visible">
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </Activity>
    )

    expect(screen.getByTestId<HTMLInputElement>('search-input').value).toBe('theme')
  })

  it('wires aria-controls to the shared per-instance listbox id', () => {
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    publishResults(3)
    render(
      <SettingsSearchDomIdsProvider>
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </SettingsSearchDomIdsProvider>
    )
    const listboxId = screen.getByTestId('search-input').getAttribute('aria-controls')
    // Not the legacy window-global constant: two tabs must not share one id
    expect(listboxId).toMatch(/^settings-search-listbox-/)
    expect(listboxId).not.toBe('settings-search-results-listbox')
  })

  it('gates aria-controls on the listbox actually being rendered', () => {
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    const view = render(
      <SettingsSearchDomIdsProvider>
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </SettingsSearchDomIdsProvider>
    )
    // Zero results: the results page renders no listbox — the reference must
    // not dangle on an id that is not in the DOM
    expect(screen.getByTestId('search-input').getAttribute('aria-controls')).toBeNull()

    publishResults(3)
    view.rerender(
      <SettingsSearchDomIdsProvider>
        <SettingsSearchBox onCollapse={onCollapseMock} />
      </SettingsSearchDomIdsProvider>
    )
    expect(screen.getByTestId('search-input').getAttribute('aria-controls')).toMatch(/^settings-search-listbox-/)
  })

  it('shares one id set between the box and a results-listbox consumer', () => {
    locationMock.pathname = '/settings/search'
    searchMock.q = 'proxy'
    publishResults(3)
    const ListboxProbe = () => {
      const { listboxId } = useSettingsSearchDomIds()
      return <div role="listbox" id={listboxId} data-testid="probe-listbox" />
    }
    render(
      <SettingsSearchDomIdsProvider>
        <SettingsSearchBox onCollapse={onCollapseMock} />
        <ListboxProbe />
      </SettingsSearchDomIdsProvider>
    )

    // Same provider tree: the combobox must reference the listbox's own id,
    // not a fallback (box on provider, listbox on fallback would pass neither)
    expect(screen.getByTestId('search-input').getAttribute('aria-controls')).toBe(
      screen.getByTestId('probe-listbox').id
    )
  })
})
