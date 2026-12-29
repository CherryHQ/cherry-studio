import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, renderHook } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { OPEN_MAIN_ROUTE_EVENT, type OpenMainRouteEvent } from '@renderer/services/mainWindowNavigation'
import type { Tab } from '@shared/data/cache/cacheValueTypes'

const capture = vi.hoisted(() => ({
  current: null as {
    tabs: Tab[]
    activeTabId: string
    setActiveTab: (id: string) => void
    setTabs: (tabs: Tab[]) => void
  } | null
}))

const initialTabs: Tab[] = [
  { id: 'chat', type: 'route', url: '/app/chat?topicId=existing', title: 'Chat' },
  { id: 'agent', type: 'route', url: '/app/agents?sessionId=existing', title: 'Agent' },
  { id: 'other-agent', type: 'route', url: '/app/agents?sessionId=notification', title: 'Notification' },
  { id: 'note', type: 'route', url: '/app/notes/document', title: 'Note' }
]

vi.mock('@renderer/hooks/tab', () => ({
  useTabs: () => {
    const [tabs, setTabs] = useState(initialTabs)
    const [activeTabId, setActiveTab] = useState('chat')
    capture.current = { tabs, activeTabId, setActiveTab, setTabs }
    return {
      tabs,
      activeTabId,
      setActiveTab,
      closeTabs: (ids: readonly string[], activateId?: string) => {
        setTabs((current) => current.filter((tab) => !ids.includes(tab.id)))
        if (ids.includes(activeTabId) && activateId) setActiveTab(activateId)
      },
      openTab: (url: string) => {
        const id = `new:${url}`
        setTabs((current) => [...current, { id, url, title: '', type: 'route' }])
        setActiveTab(id)
        return id
      }
    }
  }
}))

import { useMinimalNavigation } from '../useMinimalNavigation'

afterEach(() => {
  MockUsePreferenceUtils.resetMocks()
  MockUseCacheUtils.resetMocks()
})

describe('minimal navigation', () => {
  it('requests the exact settings page even when a settings tab already exists', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const { result } = renderHook(useMinimalNavigation)
    act(() =>
      capture.current?.setTabs([...initialTabs, { id: 'settings', type: 'route', url: '/settings', title: 'Settings' }])
    )
    let path: string | undefined
    const handleRoute = (event: Event) => {
      event.preventDefault()
      path = (event as OpenMainRouteEvent).detail.path
    }
    window.addEventListener(OPEN_MAIN_ROUTE_EVENT, handleRoute, { once: true })
    try {
      act(() => result.current.openFeature('/settings/local-agents?tool=claude'))
      expect(path).toBe('/settings/local-agents?tool=claude')
    } finally {
      window.removeEventListener(OPEN_MAIN_ROUTE_EVENT, handleRoute)
    }
  })

  it('opens a single Agent home when there are no conversation tabs', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'efficiency')
    const { result, rerender } = renderHook(useMinimalNavigation)
    act(() => capture.current?.setTabs(initialTabs.filter((tab) => tab.id === 'note')))
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    rerender()
    expect(result.current.isHome).toBe(true)
    expect(capture.current?.activeTabId).toBe('new:/app/agents')
    expect(capture.current?.tabs.map((tab) => tab.url)).toEqual(['/app/notes/document', '/app/agents'])
  })

  it('enters Agent home on activation and preserves the chosen feature across rerenders', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'efficiency')
    const { result, rerender } = renderHook(useMinimalNavigation)
    expect(result.current.enabled).toBe(false)
    expect(result.current.isHome).toBe(false)
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    rerender()
    expect(result.current.isHome).toBe(true)
    act(() => result.current.openFeature('/app/chat'))
    expect(result.current.isHome).toBe(false)
    expect(capture.current?.activeTabId).toBe('chat')
    expect(capture.current?.tabs).toEqual(initialTabs)
    rerender()
    expect(result.current.isHome).toBe(false)
    act(() => {
      result.current.returnHome()
    })
    expect(result.current.isHome).toBe(true)
    expect(capture.current?.activeTabId).toBe('agent')
    expect(capture.current?.tabs).toEqual(initialTabs)
  })

  it('does not redirect a subsequent explicit navigation back to home', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const { result, rerender } = renderHook(useMinimalNavigation)
    act(() => capture.current?.setActiveTab('note'))
    rerender()
    expect(result.current.isHome).toBe(false)
    expect(capture.current?.activeTabId).toBe('note')
  })

  it('opens Agent as home rather than replacing it with a new session', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const { result } = renderHook(useMinimalNavigation)
    act(() => result.current.openFeature('/app/translate'))
    expect(result.current.isHome).toBe(false)
    act(() => result.current.openFeature('/app/agents'))
    expect(result.current.isHome).toBe(true)
    expect(capture.current?.activeTabId).toBe('agent')
    expect(capture.current?.tabs.filter((tab) => tab.url.startsWith('/app/agents'))).toHaveLength(2)
  })

  it('keeps the notified conversation as home across feature navigation', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const { result } = renderHook(useMinimalNavigation)
    expect(capture.current?.activeTabId).toBe('agent')
    act(() => capture.current?.setActiveTab('other-agent'))
    expect(result.current.isHome).toBe(true)
    expect(result.current.homeTabId).toBe('other-agent')
    act(() => result.current.openFeature('/app/notes'))
    act(() => {
      result.current.returnHome()
    })
    expect(capture.current?.activeTabId).toBe('other-agent')
    expect(capture.current?.tabs).toEqual(initialTabs)
  })

  it('reuses another Agent tab if the original home has been removed', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const { result } = renderHook(useMinimalNavigation)
    act(() => {
      capture.current?.setTabs(initialTabs.filter((tab) => tab.id !== 'agent'))
      capture.current?.setActiveTab('note')
    })
    act(() => {
      result.current.returnHome()
    })
    expect(capture.current?.activeTabId).toBe('other-agent')
    expect(result.current.isHome).toBe(true)
    expect(capture.current?.tabs).toHaveLength(initialTabs.length - 1)
  })

  it('creates a home when no Agent tab remains and reuses it on subsequent returns', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const { result } = renderHook(useMinimalNavigation)
    act(() => {
      capture.current?.setTabs(initialTabs.filter((tab) => !tab.url.startsWith('/app/agents')))
      capture.current?.setActiveTab('note')
    })
    act(() => {
      result.current.returnHome()
    })
    expect(result.current.isHome).toBe(true)
    const homeId = capture.current?.activeTabId
    act(() => result.current.openFeature('/app/notes'))
    act(() => {
      result.current.returnHome()
    })
    expect(capture.current?.activeTabId).toBe(homeId)
    expect(capture.current?.tabs.filter((tab) => tab.url.startsWith('/app/agents'))).toHaveLength(1)
  })
  it('keeps workspace tabs and split state when returning to efficiency mode', () => {
    MockUseCacheUtils.setCacheValue('mini_app.split', { appId: 'example' })
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const { result, rerender } = renderHook(useMinimalNavigation)
    act(() =>
      capture.current?.setTabs([
        ...initialTabs,
        { id: 'pinned', type: 'route', url: '/app/files', title: 'Files', isPinned: true },
        { id: 'mini', type: 'route', url: '/app/mini-app/example', title: 'Mini app' }
      ])
    )
    act(() => result.current.openFeature('/app/chat'))
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'efficiency')
    rerender()
    expect(capture.current?.tabs.map((tab) => tab.id)).toEqual([
      'chat',
      'agent',
      'other-agent',
      'note',
      'pinned',
      'mini'
    ])
    expect(capture.current?.activeTabId).toBe('agent')
    expect(MockUseCacheUtils.getCacheValue('mini_app.split')).toEqual({ appId: 'example' })
    act(() => result.current.openFeature('/app/notes'))
    rerender()
    expect(capture.current?.activeTabId).toBe('note')
  })

  it('creates a missing home without removing other tabs on exit', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'minimal')
    const { result, rerender } = renderHook(useMinimalNavigation)
    act(() => result.current.openFeature('/app/chat'))
    act(() => capture.current?.setTabs(initialTabs.filter((tab) => !tab.url.startsWith('/app/agents'))))
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'efficiency')
    rerender()
    expect(capture.current?.tabs.map((tab) => tab.id)).toEqual(['chat', 'note', 'new:/app/agents'])
    expect(capture.current?.activeTabId).toBe('new:/app/agents')
  })

  it('leaves restored tabs alone when starting in efficiency mode', () => {
    MockUsePreferenceUtils.setPreferenceValue('ui.mode', 'efficiency')
    renderHook(useMinimalNavigation)
    expect(capture.current?.tabs).toEqual(initialTabs)
    expect(capture.current?.activeTabId).toBe('chat')
  })
})
