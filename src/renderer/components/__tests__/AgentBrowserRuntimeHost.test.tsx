// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { Activity, useLayoutEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@renderer/data/CacheService'
import {
  agentBrowserRuntimeService as runtime,
  topicBrowserRuntimeService as topicRuntime
} from '@renderer/services/AgentBrowserRuntimeService'
import { streamDispatchService } from '@renderer/services/aiTransport'
import type { Tab } from '@shared/data/cache/cacheValueTypes'
import type { BrowserCursorState } from '@shared/types/browserCursor'

import { AgentBrowserRuntimeHost } from '../AgentBrowserRuntimeHost'

const bridge = vi.hoisted(() => ({
  listeners: new Map<string, (input: unknown) => void>(),
  binding: undefined as number | undefined,
  presented: false,
  browserBusy: vi.fn(() => false),
  tabs: [{ id: 'tab-a', type: 'route', url: '/app/agents?sessionId=session-a', title: 'Agent' }] as Tab[]
}))

vi.mock('@renderer/hooks/tab', () => ({ useTabs: () => ({ tabs: bridge.tabs }) }))
vi.mock('@renderer/data/hooks/usePreference', async () => {
  const { mockUsePreference } = await import('@test-mocks/renderer/usePreference')
  return { usePreference: mockUsePreference }
})
vi.mock('@renderer/ipc/ipcApi', () => ({
  ipcApi: {
    on: (event: string, handler: (input: { sessionId: string }) => void) => {
      bridge.listeners.set(event, (input) => handler(input as { sessionId: string }))
      return () => bridge.listeners.delete(event)
    },
    request: async (route: string, input: { webviewId?: number; presented?: boolean }) => {
      if (route === 'navigation.has_browser_turn') return bridge.browserBusy()
      if (route === 'browser.cursor.present') bridge.presented = input.presented ?? false
      if (route === 'browser.pane.attach') {
        bridge.binding = input.webviewId
        return { tabId: 'binding-a' }
      }
      if (route === 'browser.pane.detach') bridge.binding = undefined
      return undefined
    }
  }
}))

let livePresentation = 0
function Presentation() {
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    livePresentation += 1
    runtime.update('session-a', { anchor })
    return () => {
      livePresentation -= 1
      runtime.update('session-a', { anchor: null })
    }
  }, [anchor])
  return <div ref={setAnchor} />
}

function Harness({ visible }: { visible: boolean }) {
  return (
    <>
      <Activity mode={visible ? 'visible' : 'hidden'}>
        <Presentation />
      </Activity>
      <AgentBrowserRuntimeHost />
    </>
  )
}

function selectContents(element: HTMLElement): Selection {
  const selection = window.getSelection()
  if (!selection) throw new Error('Selection API is unavailable')
  const range = document.createRange()
  range.selectNodeContents(element)
  selection.removeAllRanges()
  selection.addRange(range)
  return selection
}

function emitCursorState(state: BrowserCursorState): void {
  act(() => bridge.listeners.get('browser.cursor.state')?.(state))
}

describe('AgentBrowserRuntimeHost', () => {
  beforeEach(() => {
    streamDispatchService.dispose()
    cacheService.deleteShared('topic.stream.statuses.topic-a')
    runtime.dispose()
    topicRuntime.dispose()
    bridge.tabs = [{ id: 'tab-a', type: 'route', url: '/app/agents?sessionId=session-a', title: 'Agent' }]
    bridge.binding = undefined
    bridge.presented = false
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      }
    )
    MockUsePreferenceUtils.setPreferenceValue('app.spell_check.enabled', true)
    Object.assign(HTMLElement.prototype, {
      getWebContentsId: () => 42,
      isLoading: () => false,
      getTitle: () => 'Background page',
      getURL: () => 'https://example.com/'
    })
    runtime.declare('session-a', 'tab-a')
  })
  afterEach(() => {
    cleanup()
    window.getSelection()?.removeAllRanges()
    for (const key of ['getWebContentsId', 'isLoading', 'getTitle', 'getURL', 'loadURL'])
      Reflect.deleteProperty(HTMLElement.prototype, key)
    streamDispatchService.dispose()
    cacheService.deleteShared('topic.stream.statuses.topic-a')
    runtime.dispose()
    topicRuntime.dispose()
    vi.unstubAllGlobals()
  })

  it('loads topic guests through src in separate tabs without calling loadURL', async () => {
    const loadURL = vi.fn().mockResolvedValue(undefined)
    Object.assign(HTMLElement.prototype, { isLoading: () => true, loadURL })
    bridge.tabs = [{ id: 'tab-a', type: 'route', url: '/app/chat?topicId=topic-a', title: 'Chat' }]
    const firstUrl = 'https://example.com/'
    const secondUrl = 'https://other.example/'
    const view = render(<AgentBrowserRuntimeHost />)

    act(() => {
      topicRuntime.openPage('topic-a', firstUrl)
    })
    const guest = await view.findByTestId('webview-browser-guest')

    await act(async () => {
      guest.dispatchEvent(new Event('dom-ready'))
    })

    expect(guest).toHaveAttribute('src', firstUrl)
    expect(loadURL).not.toHaveBeenCalled()

    act(() => {
      topicRuntime.openPage('topic-a', secondUrl)
    })
    const guests = await view.findAllByTestId('webview-browser-guest')
    expect(guests).toHaveLength(2)
    expect(guests[0]).toHaveAttribute('src', firstUrl)
    expect(guests[1]).toHaveAttribute('src', secondUrl)
    expect(loadURL).not.toHaveBeenCalled()
  })

  it.each([
    { type: 'route', url: '/app/chat' },
    { type: 'route', url: '/app/chat?topicId=topic-b' },
    { type: 'route', url: '/app/settings?topicId=topic-a' },
    { type: 'webview', url: '/app/chat?topicId=topic-a' }
  ] as const)('releases a topic guest when its tab retargets to $type $url', async (destination) => {
    bridge.tabs = [{ id: 'tab-a', type: 'route', url: '/app/chat?topicId=topic-a', title: 'Chat' }]
    const view = render(<AgentBrowserRuntimeHost />)
    act(() => bridge.listeners.get('browser.guest.ensure_requested')?.({ sessionId: 'topic-a', scope: 'topic' }))
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')

    bridge.tabs = [{ ...bridge.tabs[0], ...destination }]
    view.rerender(<AgentBrowserRuntimeHost />)

    await waitFor(() => expect(bridge.binding).toBeUndefined())
    expect(guest.isConnected).toBe(false)
    expect(topicRuntime.get('topic-a')).toBeUndefined()
    act(() => bridge.listeners.get('browser.guest.ensure_requested')?.({ sessionId: 'topic-a', scope: 'topic' }))
    expect(topicRuntime.get('topic-a')).toBeUndefined()
  })

  it('keeps the original topic browser and accepts new pages until a background turn ends', async () => {
    const key = 'topic.stream.statuses.topic-a' as const
    const turn = { activeExecutions: [], awaitingApprovalAnchors: [] }
    cacheService.setShared(key, { ...turn, status: 'streaming' })
    bridge.tabs = [{ id: 'tab-a', type: 'route', url: '/app/chat?topicId=topic-a', title: 'Chat' }]
    const view = render(<AgentBrowserRuntimeHost />)
    act(() => topicRuntime.ensure('topic-a'))
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')

    bridge.tabs = [{ ...bridge.tabs[0], url: '/app/chat?topicId=topic-b' }]
    view.rerender(<AgentBrowserRuntimeHost />)
    act(() => cacheService.setShared(key, { ...turn, status: 'awaiting-approval' }))
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    act(() =>
      bridge.listeners.get('browser.guest.ensure_requested')?.({ scope: 'topic', sessionId: 'topic-a', pageId: 'next' })
    )
    expect(topicRuntime.get('topic-a', 'next')?.guest?.isConnected).toBe(true)
    expect(topicRuntime.getPages('topic-b')).toHaveLength(0)

    act(() => cacheService.setShared(key, { ...turn, status: 'done' }))
    await waitFor(() => expect(bridge.binding).toBeUndefined())
    expect(view.queryAllByTestId('webview-browser-guest')).toHaveLength(0)
    expect(topicRuntime.openPage('topic-a')).toBeUndefined()
  })

  it('can open the first page after switching away and keep it when the pending topic returns', () => {
    const key = 'topic.stream.statuses.topic-a' as const
    const turn = { activeExecutions: [], awaitingApprovalAnchors: [] }
    cacheService.setShared(key, { ...turn, status: 'pending' })
    const tab: Tab = { id: 'tab-a', type: 'route', url: '/app/chat?topicId=topic-a', title: 'Chat' }
    bridge.tabs = [tab]
    const view = render(<AgentBrowserRuntimeHost />)
    bridge.tabs = [{ ...tab, url: '/app/chat?topicId=topic-b' }]
    view.rerender(<AgentBrowserRuntimeHost />)
    act(() => bridge.listeners.get('browser.guest.ensure_requested')?.({ scope: 'topic', sessionId: 'topic-a' }))
    const guest = view.getByTestId('webview-browser-guest')

    bridge.tabs = [tab]
    view.rerender(<AgentBrowserRuntimeHost />)
    act(() => cacheService.setShared(key, { ...turn, status: 'done' }))
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
  })

  it('retains the guest during another window’s turn start and releases it when idle', async () => {
    vi.useFakeTimers()
    try {
      topicRuntime.declare('topic-a', 'tab-a')
      topicRuntime.ensure('topic-a')
      const page = topicRuntime.get('topic-a')
      expect(page).toBeDefined()
      bridge.browserBusy.mockReturnValueOnce(true)
      topicRuntime.syncOwners(new Map())
      await vi.advanceTimersByTimeAsync(0)
      expect(topicRuntime.get('topic-a')).toBe(page)
      await vi.advanceTimersByTimeAsync(1000)
      expect(topicRuntime.get('topic-a')).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  it('retains a topic browser and owner when switching away before pending status propagates', async () => {
    const key = 'topic.stream.statuses.topic-a' as const
    const turn = { activeExecutions: [], awaitingApprovalAnchors: [] }
    cacheService.setShared(key, { ...turn, status: 'done', turnId: 'turn-1' })
    const tab: Tab = { id: 'tab-a', type: 'route', url: '/app/chat?topicId=topic-a', title: 'Chat' }
    bridge.tabs = [tab]
    const view = render(<AgentBrowserRuntimeHost />)
    act(() => topicRuntime.ensure('topic-a'))
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')

    const finishTurnStart = streamDispatchService.beginTurnStart('topic-a')
    bridge.tabs = [{ ...tab, url: '/app/chat?topicId=topic-b' }]
    view.rerender(<AgentBrowserRuntimeHost />)
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    expect(topicRuntime.hasOwner('topic-a')).toBe(true)

    act(() => finishTurnStart(true))
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    expect(topicRuntime.hasOwner('topic-a')).toBe(true)
    act(() =>
      bridge.listeners.get('browser.guest.ensure_requested')?.({ scope: 'topic', sessionId: 'topic-a', pageId: 'next' })
    )
    expect(topicRuntime.get('topic-a', 'next')?.guest?.isConnected).toBe(true)

    act(() => cacheService.setShared(key, { ...turn, status: 'pending', turnId: 'turn-2' }))
    expect(view.getAllByTestId('webview-browser-guest')).toHaveLength(2)
    expect(view.getAllByTestId('webview-browser-guest')).toContain(guest)

    act(() => cacheService.setShared(key, { ...turn, status: 'done', turnId: 'turn-2' }))
    await waitFor(() => expect(bridge.binding).toBeUndefined())
    expect(view.queryAllByTestId('webview-browser-guest')).toHaveLength(0)
    expect(topicRuntime.hasOwner('topic-a')).toBe(false)
  })

  it('releases an unowned topic immediately when an in-flight turn start fails or is blocked', async () => {
    const tab: Tab = { id: 'tab-a', type: 'route', url: '/app/chat?topicId=topic-a', title: 'Chat' }
    bridge.tabs = [tab]
    const view = render(<AgentBrowserRuntimeHost />)
    act(() => topicRuntime.ensure('topic-a'))
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')

    const finishTurnStart = streamDispatchService.beginTurnStart('topic-a')
    bridge.tabs = [{ ...tab, url: '/app/chat?topicId=topic-b' }]
    view.rerender(<AgentBrowserRuntimeHost />)
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    expect(topicRuntime.hasOwner('topic-a')).toBe(true)

    act(() => finishTurnStart(false))
    await waitFor(() => expect(bridge.binding).toBeUndefined())
    expect(guest.isConnected).toBe(false)
    expect(topicRuntime.hasOwner('topic-a')).toBe(false)
  })

  it('retains a topic guest until its last owning tab leaves, including an atomic owner transfer', async () => {
    const tab: Tab = { id: 'tab-a', type: 'route', url: '/app/chat?topicId=topic-a', title: 'Chat' }
    bridge.tabs = [tab]
    const view = render(<AgentBrowserRuntimeHost />)
    act(() => topicRuntime.ensure('topic-a'))
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')

    bridge.tabs = [{ ...tab, id: 'tab-b' }]
    view.rerender(<AgentBrowserRuntimeHost />)
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    bridge.tabs = [tab, { ...tab, id: 'tab-b' }]
    view.rerender(<AgentBrowserRuntimeHost />)
    bridge.tabs = [
      { ...tab, url: '/app/chat?topicId=topic-b' },
      { ...tab, id: 'tab-b' }
    ]
    view.rerender(<AgentBrowserRuntimeHost />)
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    expect(bridge.binding).toBe(42)

    bridge.tabs = [bridge.tabs[0]]
    view.rerender(<AgentBrowserRuntimeHost />)
    await waitFor(() => expect(bridge.binding).toBeUndefined())
    expect(guest.isConnected).toBe(false)
  })

  it('keeps a topic guest while its page is hidden by Activity and releases it when the tab closes', async () => {
    bridge.tabs = [{ id: 'tab-a', type: 'route', url: '/app/chat?topicId=topic-a', title: 'Chat' }]
    const view = render(<Harness visible />)
    act(() => topicRuntime.ensure('topic-a'))
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')

    view.rerender(<Harness visible={false} />)
    expect(livePresentation).toBe(0)
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    expect(bridge.binding).toBe(42)
    view.rerender(<Harness visible />)
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)

    bridge.tabs = []
    view.rerender(<Harness visible />)
    await waitFor(() => expect(bridge.binding).toBeUndefined())
    expect(guest.isConnected).toBe(false)
  })

  it('keeps the execution binding while Activity stops the view and releases it when the owner closes', async () => {
    runtime.ensure('session-a', 'https://example.com/')
    const view = render(<Harness visible />)
    await waitFor(() => expect(bridge.binding).toBe(42))
    await waitFor(() => expect(bridge.presented).toBe(true))
    const guest = view.getByTestId('webview-browser-guest')
    view.rerender(<Harness visible={false} />)
    await act(async () => {})
    expect(livePresentation).toBe(0)
    expect(bridge.binding).toBe(42)
    expect(bridge.presented).toBe(false)
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)

    view.rerender(<Harness visible />)
    await waitFor(() => expect(bridge.presented).toBe(true))
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    bridge.tabs = []
    view.rerender(<Harness visible />)
    await waitFor(() => expect(bridge.binding).toBeUndefined())
    expect(guest.isConnected).toBe(false)
    expect(runtime.get('session-a')).toBeUndefined()
  })

  it('mounts the guest above the pane and host overlays above the guest at the document root', async () => {
    runtime.ensure('session-a', 'https://example.com/')
    const view = render(<Harness visible />)
    await waitFor(() => expect(bridge.binding).toBe(42))

    const guest = view.getByTestId('webview-browser-guest')
    const cursor = await view.findByTestId('browser-cursor-overlay')
    const guestPlane = guest.parentElement
    const overlayPlane = cursor.parentElement

    // Electron compositing requires body siblings ordered above the z-40 pane host.
    expect(guestPlane).not.toBeNull()
    expect(overlayPlane).not.toBeNull()
    expect(guestPlane?.parentElement).toBe(document.body)
    expect(overlayPlane?.parentElement).toBe(document.body)
    expect(guestPlane?.nextElementSibling).toBe(overlayPlane)
    expect(guestPlane).toHaveClass('z-[45]')
    expect(overlayPlane).toHaveClass('z-50')
    expect(guestPlane).not.toContainElement(cursor)
    expect(overlayPlane).toContainElement(runtime.get('session-a')?.overlays ?? null)
  })

  it('tracks the favicon per page and clears it only for a new main document', async () => {
    runtime.ensure('session-a', 'https://example.com/')
    const view = render(<Harness visible />)
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')
    const emit = (type: string, values: object) => {
      act(() => {
        guest.dispatchEvent(Object.assign(new Event(type), values))
      })
    }
    emit('page-favicon-updated', { favicons: ['file:///private/icon.png', 'https://example.com/favicon.ico'] })
    expect(runtime.get('session-a')?.favicon).toBe('https://example.com/favicon.ico')
    emit('did-start-navigation', { isMainFrame: false, isInPlace: false })
    emit('did-start-navigation', { isMainFrame: true, isInPlace: true })
    expect(runtime.get('session-a')?.favicon).toBe('https://example.com/favicon.ico')
    emit('did-start-navigation', { isMainFrame: true, isInPlace: false })
    expect(runtime.get('session-a')?.favicon).toBeUndefined()
    emit('page-favicon-updated', { favicons: ['https://next.test/icon.png'] })
    expect(runtime.get('session-a')?.favicon).toBe('https://next.test/icon.png')
    emit('page-favicon-updated', { favicons: [] })
    expect(runtime.get('session-a')?.favicon).toBeUndefined()
  })

  it('ends loading when subframe loading stops after the main document finished', async () => {
    runtime.ensure('session-a', 'https://example.com/')
    const view = render(<Harness visible />)
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')
    act(() => {
      guest.dispatchEvent(new Event('did-finish-load'))
    })
    expect(runtime.get('session-a')?.loading).toBe(false)
    act(() => {
      guest.dispatchEvent(new Event('did-start-loading'))
    })
    expect(runtime.get('session-a')?.loading).toBe(true)
    act(() => {
      guest.dispatchEvent(new Event('did-stop-loading'))
    })
    expect(runtime.get('session-a')?.loading).toBe(false)
  })

  it.each([
    { scope: undefined, service: runtime, sessionId: 'session-a' },
    { scope: 'topic', service: topicRuntime, sessionId: 'topic-a' }
  ])('removes only the page that closed itself in $sessionId', async ({ scope, service, sessionId }) => {
    if (scope) bridge.tabs = [{ id: 'tab-a', type: 'route', url: '/app/chat?topicId=topic-a', title: 'Chat' }]
    const view = render(<AgentBrowserRuntimeHost />)
    for (const pageId of ['page-a', 'page-b'])
      act(() =>
        bridge.listeners.get('browser.guest.ensure_requested')?.({
          sessionId,
          scope,
          pageId,
          url: `https://example.com/${pageId}`,
          action: 'create',
          activate: true
        })
      )
    const [first, second] = view.getAllByTestId('webview-browser-guest')

    act(() => {
      second.dispatchEvent(new Event('close'))
    })

    expect(service.getPages(sessionId).map((page) => page.pageId)).toEqual(['page-a'])
    expect(service.get(sessionId)?.pageId).toBe('page-a')
    expect(view.getAllByTestId('webview-browser-guest')).toEqual([first])
    await act(async () => {})
  })

  it('clears only chat selections after an agent browser press, even behind a hidden Activity #messages', async () => {
    const outside = document.createElement('div')
    outside.textContent = 'Outside selection'
    const hiddenMessages = document.createElement('div')
    hiddenMessages.id = 'messages'
    hiddenMessages.style.display = 'none'
    hiddenMessages.textContent = 'Hidden warm topic'
    const messages = document.createElement('div')
    messages.id = 'messages'
    messages.textContent = 'Chat selection'
    document.body.append(outside, hiddenMessages, messages)

    runtime.ensure('session-a', 'https://example.com/')
    const view = render(<Harness visible />)
    await waitFor(() => expect(bridge.presented).toBe(true))
    vi.spyOn(view.getByTestId('webview-browser-guest'), 'getBoundingClientRect').mockReturnValue({
      width: 800,
      height: 600
    } as DOMRect)

    const pressed = (sequence: number): BrowserCursorState => ({
      sessionId: 'session-a',
      tabId: 'binding-a',
      kind: 'pressed',
      sequence,
      documentId: 'document',
      x: 80,
      y: 40,
      scale: 1,
      animate: false
    })

    const outsideSelection = selectContents(outside)
    emitCursorState(pressed(1))
    expect(outsideSelection.toString()).toBe('Outside selection')

    const chatSelection = selectContents(messages)
    emitCursorState(pressed(2))
    expect(chatSelection.rangeCount).toBe(0)
  })

  it.each(['switch', 'close'] as const)('keeps a running guest after tab %s until its turn ends', async (action) => {
    const key = 'topic.stream.statuses.agent-session:session-a' as const
    const status = { activeExecutions: [], awaitingApprovalAnchors: [] }
    cacheService.setShared(key, { ...status, status: 'streaming' })
    runtime.ensure('session-a', 'https://example.com/')
    const view = render(<Harness visible />)
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')

    if (action === 'switch') act(() => runtime.declare('session-b', 'tab-a'))
    else bridge.tabs = []
    view.rerender(<Harness visible={false} />)
    act(() => runtime.reconcileOwners(new Set(bridge.tabs.map((tab) => tab.id))))
    act(() => cacheService.setShared(key, { ...status, status: 'awaiting-approval' }))
    act(() =>
      bridge.listeners.get('browser.guest.ensure_requested')?.({
        sessionId: 'session-a',
        pageId: runtime.get('session-a')?.pageId,
        action: 'create',
        activate: false
      })
    )

    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    expect(bridge.binding).toBe(42)
    expect(runtime.get('session-a')?.anchor).toBeNull()
    act(() => cacheService.setShared(key, { ...status, status: 'done' }))
    await waitFor(() => expect(bridge.binding).toBeUndefined())
    expect(guest.isConnected).toBe(false)
    expect(runtime.get('session-a')).toBeUndefined()
    act(() => runtime.ensure('session-a'))
    expect(runtime.get('session-a')).toBeUndefined()
  })

  it('can create a guest after switching away during a pending turn and retain it when switching back', async () => {
    const key = 'topic.stream.statuses.agent-session:session-a' as const
    const status = { activeExecutions: [], awaitingApprovalAnchors: [] }
    cacheService.setShared(key, { ...status, status: 'pending' })
    const view = render(<Harness visible={false} />)
    act(() => runtime.declare('session-b', 'tab-a'))
    act(() =>
      bridge.listeners.get('browser.guest.ensure_requested')?.({
        sessionId: 'session-a',
        pageId: runtime.get('session-a')?.pageId,
        action: 'create',
        activate: false
      })
    )
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')

    act(() => runtime.declare('session-a', 'tab-a'))
    view.rerender(<Harness visible />)
    act(() => cacheService.setShared(key, { ...status, status: 'done' }))
    expect(view.getByTestId('webview-browser-guest')).toBe(guest)
    expect(bridge.binding).toBe(42)
    act(() => runtime.close('session-a'))
    await waitFor(() => expect(bridge.binding).toBeUndefined())
  })

  it('releases the previous session guest when its only owning tab changes sessions', async () => {
    runtime.ensure('session-a', 'https://example.com/')
    const view = render(<Harness visible />)
    await waitFor(() => expect(bridge.binding).toBe(42))
    const guest = view.getByTestId('webview-browser-guest')

    act(() => runtime.declare('session-b', 'tab-a'))
    await waitFor(() => expect(bridge.binding).toBeUndefined())
    expect(guest.isConnected).toBe(false)
    expect(runtime.get('session-a')).toBeUndefined()
    runtime.ensure('session-a')
    expect(runtime.get('session-a')).toBeUndefined()
    act(() => runtime.ensure('session-b', 'https://other.test/'))
    expect(runtime.get('session-b')?.sourceUrl).toBe('https://other.test/')
    await act(async () => {})
  })

  it('retains the previous session while another tab still owns it', async () => {
    runtime.declare('session-a', 'tab-b')
    runtime.ensure('session-a', 'https://example.com/')
    const resource = runtime.get('session-a')
    runtime.declare('session-b', 'tab-a')
    expect(runtime.get('session-a')).toBe(resource)
    runtime.reconcileOwners(new Set(['tab-a']))
    await waitFor(() => expect(runtime.get('session-a')).toBeUndefined())
    runtime.ensure('session-b', 'https://other.test/')
    expect(runtime.get('session-b')?.sourceUrl).toBe('https://other.test/')
  })

  it('creates an execution target on request without mounting the hidden panel', async () => {
    render(<Harness visible={false} />)
    act(() =>
      bridge.listeners.get('browser.guest.ensure_requested')?.({
        sessionId: 'session-a',
        pageId: runtime.get('session-a')?.pageId,
        action: 'create',
        activate: false
      })
    )
    await waitFor(() => expect(bridge.binding).toBe(42))
    expect(livePresentation).toBe(0)
    expect(runtime.get('session-a')?.ready).toBe(true)
    expect(runtime.get('session-a')?.anchor).toBeNull()
  })

  it('preserves ordinary navigation and replaces the guest before changing file or preview authorization', async () => {
    runtime.ensure('session-a', 'https://example.com/')
    const view = render(<Harness visible />)
    await waitFor(() => expect(bridge.binding).toBe(42))
    const ordinary = view.getByTestId('webview-browser-guest')
    act(() => runtime.ensure('session-a', 'http://192.168.1.2/'))
    expect(view.getByTestId('webview-browser-guest')).toBe(ordinary)
    act(() => runtime.ensure('session-a', 'file:///workspace/first.html'))
    const file = view.getByTestId('webview-browser-guest')
    expect(file).not.toBe(ordinary)
    expect(file).toHaveAttribute('partition', 'agent-html-artifact')
    act(() => runtime.ensure('session-a', 'file:///workspace/second.html'))
    expect(view.getByTestId('webview-browser-guest')).not.toBe(file)
    act(() => runtime.ensure('session-a', 'http://localhost:5173/', 'agent-dev-preview'))
    const preview = view.getByTestId('webview-browser-guest')
    act(() => runtime.ensure('session-a', 'http://localhost:5173/next', 'agent-dev-preview'))
    expect(view.getByTestId('webview-browser-guest')).toBe(preview)
    act(() => runtime.ensure('session-a', 'http://localhost:5174/', 'agent-dev-preview'))
    expect(view.getByTestId('webview-browser-guest')).not.toBe(preview)
    await act(async () => {})
  })
})
