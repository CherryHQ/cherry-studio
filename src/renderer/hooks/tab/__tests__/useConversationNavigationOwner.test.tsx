import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { useConversationLocateRequest } from '@renderer/hooks/useConversationLocateRequest'
import { topicBrowserRuntimeService } from '@renderer/services/AgentBrowserRuntimeService'
import { takeAgentDraftHandoffs } from '@renderer/services/agentDraftHandoff'
import { streamDispatchService } from '@renderer/services/aiTransport'
import type { Tab } from '@shared/data/cache/cacheValueTypes'

import { useConversationNavigationOwner } from '../useConversationNavigationOwner'

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (payload: any) => void>(),
  request: vi.fn(() => Promise.resolve())
}))

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ warn: vi.fn() }) }
}))
vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.request },
  useIpcOn: (event: string, handler: (payload: any) => void) => mocks.handlers.set(event, handler)
}))

const target = { conversationType: 'agent' as const, conversationId: 'session-1' }

function emit(event: string, payload: unknown): void {
  const handler = mocks.handlers.get(event)
  if (!handler) throw new Error(`Missing ${event} handler`)
  act(() => handler(payload))
}

describe('useConversationNavigationOwner', () => {
  beforeEach(() => {
    mocks.handlers.clear()
    vi.clearAllMocks()
  })

  it('reports a browser runtime owner without requiring a visible conversation tab', () => {
    topicBrowserRuntimeService.declare('topic-1', 'old-tab')
    try {
      renderHook(() =>
        useConversationNavigationOwner({ tabs: [], activeTabId: '', openTab: vi.fn(), setActiveTab: vi.fn() })
      )
      emit('navigation.conversation_ownership_requested', {
        requestId: 'browser-check',
        target: { conversationType: 'assistant', conversationId: 'topic-1' },
        browserOwner: 'retained'
      })
      expect(mocks.request).toHaveBeenLastCalledWith('navigation.report_conversation_ownership', {
        requestId: 'browser-check',
        ownsTarget: true
      })
    } finally {
      topicBrowserRuntimeService.close('topic-1')
    }
  })

  it('does not report a turn-retained browser entry as a topic route owner', () => {
    const finishTurnStart = streamDispatchService.beginTurnStart('topic-1')
    const ask = (browserOwner: 'route' | 'retained') => {
      emit('navigation.conversation_ownership_requested', {
        requestId: browserOwner,
        target: { conversationType: 'assistant', conversationId: 'topic-1' },
        browserOwner
      })
      return (mocks.request.mock.calls.at(-1) as unknown[] | undefined)?.[1]
    }
    try {
      renderHook(() =>
        useConversationNavigationOwner({ tabs: [], activeTabId: '', openTab: vi.fn(), setActiveTab: vi.fn() })
      )
      topicBrowserRuntimeService.syncOwners(new Map([['tab-a', 'topic-1']]))
      expect(ask('route')).toEqual({ requestId: 'route', ownsTarget: true })

      // The tab switched away while the turn is starting; the entry stays only for that turn.
      topicBrowserRuntimeService.syncOwners(new Map())
      expect(ask('route')).toEqual({ requestId: 'route', ownsTarget: false })
      expect(ask('retained')).toEqual({ requestId: 'retained', ownsTarget: true })
    } finally {
      finishTurnStart(false)
      topicBrowserRuntimeService.close('topic-1')
    }
  })

  it.each([
    ['assistant', '/app/chat?topicId=session-1'],
    ['agent', '/app/agents?sessionId=session-1']
  ] as const)('distinguishes the active %s task from an open background tab', (conversationType, url) => {
    const owner = {
      tabs: [{ id: 'task', type: 'route' as const, url, title: 'Task' }],
      activeTabId: 'settings',
      openTab: vi.fn(),
      setActiveTab: vi.fn()
    }
    const rendered = renderHook(({ value }) => useConversationNavigationOwner(value), {
      initialProps: { value: owner }
    })
    const request = {
      requestId: 'active-check',
      target: { conversationType, conversationId: 'session-1' },
      activeOnly: true
    }
    emit('navigation.conversation_ownership_requested', request)
    expect(mocks.request).toHaveBeenLastCalledWith('navigation.report_conversation_ownership', {
      requestId: 'active-check',
      ownsTarget: false
    })
    rendered.rerender({ value: { ...owner, activeTabId: 'task' } })
    emit('navigation.conversation_ownership_requested', request)
    expect(mocks.request).toHaveBeenLastCalledWith('navigation.report_conversation_ownership', {
      requestId: 'active-check',
      ownsTarget: true
    })
  })

  it('keeps a requested anchor until the destination mounts and clears it when its tab closes', async () => {
    const owner = { tabs: [] as Tab[], activeTabId: '', openTab: vi.fn(), setActiveTab: vi.fn() }
    const rendered = renderHook(({ tabs }) => useConversationNavigationOwner({ ...owner, tabs }), {
      initialProps: { tabs: owner.tabs }
    })
    emit('navigation.conversation_focus_or_open_requested', {
      requestId: 'locate',
      target,
      title: 'Task',
      messageId: 'older-message'
    })
    rendered.rerender({
      tabs: [{ id: 'new-tab', type: 'route', url: '/app/agents?sessionId=session-1', title: 'Task' }]
    })
    const locating = renderHook(() =>
      useConversationLocateRequest({
        navigationTabId: 'new-tab',
        activeConversationId: 'session-1',
        visibleConversationId: 'session-1'
      })
    )
    await waitFor(() => expect(locating.result.current.locateMessageId).toBe('older-message'))
    locating.unmount()
    emit('navigation.conversation_focus_or_open_requested', {
      requestId: 'latest',
      target,
      title: 'Task',
      messageId: null
    })
    rendered.rerender({ tabs: [] })
    expect(cacheService.getCasual('navigation.conversation.locate.new-tab')).toBeUndefined()
  })

  it('answers ownership on demand from the latest tab state', () => {
    const owner = {
      activeTabId: '',
      tabs: [] as Tab[],
      openTab: vi.fn(),
      setActiveTab: vi.fn()
    }
    const rendered = renderHook(({ value }) => useConversationNavigationOwner(value), {
      initialProps: { value: owner }
    })

    expect(mocks.request).not.toHaveBeenCalled()
    const latest = {
      ...owner,
      tabs: [
        {
          id: 'agent-tab',
          type: 'route' as const,
          url: '/app/agents?sessionId=session-1',
          title: 'Refactor project'
        }
      ]
    }
    rendered.rerender({ value: latest })

    emit('navigation.conversation_ownership_requested', { requestId: 'request-1', target })

    expect(mocks.request).toHaveBeenCalledWith('navigation.report_conversation_ownership', {
      requestId: 'request-1',
      ownsTarget: true
    })
  })

  it('activates an existing target and confirms ownership after the command', () => {
    const owner = {
      activeTabId: '',
      tabs: [
        {
          id: 'agent-tab',
          type: 'route' as const,
          url: '/app/agents?sessionId=session-1',
          title: 'Refactor project'
        }
      ],
      openTab: vi.fn(),
      setActiveTab: vi.fn()
    }
    renderHook(({ value }) => useConversationNavigationOwner(value), {
      initialProps: { value: owner }
    })

    emit('navigation.conversation_focus_or_open_requested', {
      requestId: 'request-1',
      target,
      title: 'Refactor project'
    })
    expect(owner.setActiveTab).toHaveBeenCalledWith('agent-tab')
    expect(owner.openTab).not.toHaveBeenCalled()
    expect(mocks.request).toHaveBeenCalledWith('navigation.report_conversation_ownership', {
      requestId: 'request-1',
      ownsTarget: true
    })
  })

  it("hands a carried draft to the agent session's composer", () => {
    const draft = { text: 'And the tests?', tokens: [], files: [], knowledgeBaseIds: [] }
    renderHook(() =>
      useConversationNavigationOwner({ activeTabId: '', tabs: [], openTab: vi.fn(), setActiveTab: vi.fn() })
    )

    emit('navigation.conversation_focus_or_open_requested', { requestId: 'request-1', target, title: 'Fix', draft })

    expect(takeAgentDraftHandoffs('session-1')).toEqual([draft])
  })

  it('confirms a missing target only after the new tab is committed', async () => {
    const owner = {
      activeTabId: '',
      tabs: [] as Tab[],
      openTab: vi.fn(),
      setActiveTab: vi.fn()
    }
    const rendered = renderHook(({ value }) => useConversationNavigationOwner(value), {
      initialProps: { value: owner }
    })

    emit('navigation.conversation_focus_or_open_requested', {
      requestId: 'request-2',
      target,
      title: 'Refactor project'
    })
    expect(owner.openTab).toHaveBeenCalledWith('/app/agents?sessionId=session-1', {
      forceNew: true,
      title: 'Refactor project'
    })
    expect(mocks.request).not.toHaveBeenCalledWith('navigation.report_conversation_ownership', {
      requestId: 'request-2',
      ownsTarget: true
    })

    rendered.rerender({
      value: {
        ...owner,
        tabs: [
          {
            id: 'new-agent-tab',
            type: 'route',
            url: '/app/agents?sessionId=session-1',
            title: 'Refactor project'
          }
        ]
      }
    })

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith('navigation.report_conversation_ownership', {
        requestId: 'request-2',
        ownsTarget: true
      })
    )
  })

  it('coalesces repeated open commands for the same target until the tab is committed', async () => {
    const owner = {
      activeTabId: '',
      tabs: [] as Tab[],
      openTab: vi.fn(),
      setActiveTab: vi.fn()
    }
    const rendered = renderHook(({ value }) => useConversationNavigationOwner(value), {
      initialProps: { value: owner }
    })

    emit('navigation.conversation_focus_or_open_requested', {
      requestId: 'request-1',
      target,
      title: 'Refactor project'
    })
    emit('navigation.conversation_focus_or_open_requested', {
      requestId: 'request-2',
      target,
      title: 'Refactor project'
    })

    expect(owner.openTab).toHaveBeenCalledOnce()

    rendered.rerender({
      value: {
        ...owner,
        tabs: [
          {
            id: 'new-agent-tab',
            type: 'route',
            url: '/app/agents?sessionId=session-1',
            title: 'Refactor project'
          }
        ]
      }
    })

    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith('navigation.report_conversation_ownership', {
        requestId: 'request-1',
        ownsTarget: true
      })
      expect(mocks.request).toHaveBeenCalledWith('navigation.report_conversation_ownership', {
        requestId: 'request-2',
        ownsTarget: true
      })
    })
  })
})
