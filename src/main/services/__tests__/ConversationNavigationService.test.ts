import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BaseService } from '@main/core/lifecycle'
import { type WindowInfo, WindowType } from '@main/core/window/types'

const mocks = vi.hoisted(() => ({
  applicationGet: vi.fn(),
  getWindow: vi.fn(),
  getWindowInfosByType: vi.fn(),
  openRouteInMainWindow: vi.fn(),
  send: vi.fn(),
  showMainWindow: vi.fn()
}))

vi.mock('@application', () => ({ application: { get: mocks.applicationGet } }))
vi.mock('../mainWindowNavigation', () => ({ openRouteInMainWindow: mocks.openRouteInMainWindow }))

const { ConversationNavigationService } = await import('../ConversationNavigationService')

const windowInfo = (id: string, type: WindowType, overrides: Partial<WindowInfo> = {}): WindowInfo => ({
  id,
  type,
  title: id,
  isVisible: true,
  isFocused: false,
  createdAt: type === WindowType.Main ? 1 : 2,
  ...overrides
})

const target = { conversationType: 'agent' as const, conversationId: 'session-1' }

function ownershipRequestId(windowId = 'main-1'): string {
  const call = mocks.send.mock.calls.findLast(
    ([id, event]) => id === windowId && event === 'navigation.conversation_ownership_requested'
  )
  if (!call) throw new Error(`Missing ownership request for ${windowId}`)
  return call[2].requestId as string
}

describe('ConversationNavigationService', () => {
  let service: InstanceType<typeof ConversationNavigationService>
  const subWindow = {
    isDestroyed: vi.fn(() => false),
    isMinimized: vi.fn(() => false),
    restore: vi.fn(),
    show: vi.fn(),
    focus: vi.fn()
  }

  beforeEach(() => {
    BaseService.resetInstances()
    vi.clearAllMocks()
    mocks.getWindow.mockReturnValue(subWindow)
    mocks.applicationGet.mockImplementation((name: string) => {
      if (name === 'WindowManager') {
        return { getWindow: mocks.getWindow, getWindowInfosByType: mocks.getWindowInfosByType }
      }
      if (name === 'IpcApiService') return { send: mocks.send }
      if (name === 'MainWindowService') return { showMainWindow: mocks.showMainWindow }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.getWindowInfosByType.mockImplementation((type: WindowType) =>
      type === WindowType.Main
        ? [windowInfo('main-1', WindowType.Main)]
        : [windowInfo('sub-1', WindowType.SubWindow, { isFocused: true })]
    )
    service = new ConversationNavigationService()
  })

  it('checks other windows for starts before releasing the browser host', async () => {
    const busy = service.hasBrowserTurn({ conversationType: 'assistant', conversationId: 'topic-1' }, 'main-1')
    const requestId = ownershipRequestId('sub-1')
    expect(mocks.send).toHaveBeenCalledWith(
      'sub-1',
      'navigation.conversation_ownership_requested',
      expect.objectContaining({ requestId, turnStarting: true })
    )
    service.reportOwnership(requestId, 'sub-1', true)
    await expect(busy).resolves.toBe(true)
  })

  it('keeps browser pages during main-owned preparation and releases them once idle', async () => {
    mocks.getWindowInfosByType.mockReturnValue([])
    const chat = { conversationType: 'assistant' as const, conversationId: 'topic-1' }
    const services = {
      WindowManager: { getWindowInfosByType: mocks.getWindowInfosByType },
      CacheService: { getShared: () => 'agent-session:session-1/context/selected' },
      ComposerFollowupQueueService: { isSending: (id: string): boolean => id === 'topic-1' },
      AiStreamManager: {
        isDispatchLocked: (id: string): boolean => id === 'agent-session:session-1',
        hasUnsettledTopicWork: () => false
      }
    }
    mocks.applicationGet.mockImplementation((name: keyof typeof services) => services[name])
    await expect(service.hasBrowserTurn(chat, 'main-1')).resolves.toBe(true)
    await expect(service.hasBrowserTurn(target, 'main-1')).resolves.toBe(true)
    services.ComposerFollowupQueueService.isSending = () => false
    services.AiStreamManager.isDispatchLocked = () => false
    await expect(service.hasBrowserTurn(chat, 'main-1')).resolves.toBe(false)
    await expect(service.hasBrowserTurn(target, 'main-1')).resolves.toBe(false)
  })

  it('selects one browser runtime owner even when two windows report ownership', async () => {
    const owner = service.findBrowserOwner('topic-1', new AbortController().signal)
    const requestId = ownershipRequestId()
    expect(mocks.send).toHaveBeenCalledWith('main-1', 'navigation.conversation_ownership_requested', {
      requestId,
      target: { conversationType: 'assistant', conversationId: 'topic-1' },
      browserOwner: 'route'
    })
    service.reportOwnership(requestId, 'main-1', true)
    service.reportOwnership(requestId, 'sub-1', true)
    await expect(owner).resolves.toBe('sub-1')
  })

  it('gives the first page to a window still routing the topic over a focused window that only retains it', async () => {
    mocks.getWindowInfosByType.mockImplementation((type: WindowType) =>
      type === WindowType.Main
        ? [windowInfo('main-1', WindowType.Main, { isFocused: true })]
        : [windowInfo('sub-1', WindowType.SubWindow)]
    )
    const owner = service.findBrowserOwner('topic-1', new AbortController().signal)
    const requestId = ownershipRequestId()
    expect(mocks.send).toHaveBeenCalledWith('sub-1', 'navigation.conversation_ownership_requested', {
      requestId,
      target: { conversationType: 'assistant', conversationId: 'topic-1' },
      browserOwner: 'route'
    })
    service.reportOwnership(requestId, 'main-1', false)
    service.reportOwnership(requestId, 'sub-1', true)
    await expect(owner).resolves.toBe('sub-1')
    expect(mocks.send).not.toHaveBeenCalledWith(
      expect.anything(),
      'navigation.conversation_ownership_requested',
      expect.objectContaining({ browserOwner: 'retained' })
    )
  })

  it('falls back to a turn-retained browser owner only after every window reports no topic route', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const owner = service.findBrowserOwner('topic-1', controller.signal)
    try {
      // A window that has not answered may still route the topic, so retry the route probe.
      const unanswered = ownershipRequestId()
      service.reportOwnership(unanswered, 'main-1', false)
      await vi.advanceTimersByTimeAsync(250)
      const routeRequest = ownershipRequestId()
      expect(routeRequest).not.toBe(unanswered)
      expect(mocks.send).not.toHaveBeenCalledWith(
        expect.anything(),
        'navigation.conversation_ownership_requested',
        expect.objectContaining({ browserOwner: 'retained' })
      )

      service.reportOwnership(routeRequest, 'main-1', false)
      service.reportOwnership(routeRequest, 'sub-1', false)
      await vi.advanceTimersByTimeAsync(0)
      const retainedRequest = ownershipRequestId()
      expect(mocks.send).toHaveBeenCalledWith('main-1', 'navigation.conversation_ownership_requested', {
        requestId: retainedRequest,
        target: { conversationType: 'assistant', conversationId: 'topic-1' },
        browserOwner: 'retained'
      })
      service.reportOwnership(retainedRequest, 'main-1', true)
      service.reportOwnership(retainedRequest, 'sub-1', false)
      await expect(owner).resolves.toBe('main-1')
    } finally {
      controller.abort()
      await owner.catch(() => undefined)
      vi.useRealTimers()
    }
  })

  it('discovers a minimized detached browser owner without querying the hidden standby', async () => {
    mocks.getWindowInfosByType.mockImplementation((type: WindowType) =>
      type === WindowType.Main
        ? [windowInfo('main-1', WindowType.Main, { isFocused: true })]
        : [
            windowInfo('sub-1', WindowType.SubWindow, { isVisible: false }),
            windowInfo('sub-idle', WindowType.SubWindow, { isVisible: false })
          ]
    )
    mocks.getWindow.mockImplementation((id: string) => ({
      ...subWindow,
      isMinimized: () => id === 'sub-1'
    }))
    const controller = new AbortController()
    const owner = service.findBrowserOwner('topic-1', controller.signal)
    try {
      const requestId = ownershipRequestId()
      expect(ownershipRequestId('sub-1')).toBe(requestId)
      expect(mocks.send).not.toHaveBeenCalledWith(
        'sub-idle',
        'navigation.conversation_ownership_requested',
        expect.anything()
      )
      service.reportOwnership(requestId, 'main-1', false)
      service.reportOwnership(requestId, 'sub-1', true)
      await expect(owner).resolves.toBe('sub-1')
    } finally {
      controller.abort()
      await owner.catch(() => undefined)
    }
  })

  it.each([WindowType.Main, WindowType.SubWindow])('detects an active task only in the focused %s', async (type) => {
    let focused = true
    mocks.getWindowInfosByType.mockImplementation((candidate: WindowType) =>
      candidate === type ? [windowInfo('focused', type, { isFocused: focused })] : []
    )
    const active = service.isActiveInFocusedWindow(target)
    const requestId = ownershipRequestId('focused')
    expect(mocks.send).toHaveBeenCalledWith('focused', 'navigation.conversation_ownership_requested', {
      requestId,
      target,
      activeOnly: true
    })
    service.reportOwnership(requestId, 'focused', true)
    await expect(active).resolves.toBe(true)

    const changedFocus = service.isActiveInFocusedWindow(target)
    focused = false
    service.reportOwnership(ownershipRequestId('focused'), 'focused', true)
    await expect(changedFocus).resolves.toBe(false)
    await expect(service.isActiveInFocusedWindow(target)).resolves.toBe(false)
  })

  it('waits for a busy focused renderer instead of treating a missing reply as an inactive task', async () => {
    vi.useFakeTimers()
    try {
      const active = service.isActiveInFocusedWindow(target)
      const firstRequestId = ownershipRequestId('sub-1')
      const outcomes: boolean[] = []
      void active.then((value) => outcomes.push(value))
      await vi.advanceTimersByTimeAsync(600)
      expect(outcomes).toEqual([])
      service.reportOwnership(firstRequestId, 'sub-1', false)
      service.reportOwnership(ownershipRequestId('sub-1'), 'sub-1', true)
      await expect(active).resolves.toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('bounds the wait when the focused renderer never answers', async () => {
    vi.useFakeTimers()
    try {
      const active = service.isActiveInFocusedWindow(target)
      service.reportOwnership(ownershipRequestId('sub-1'), 'unrelated-window', true)
      await vi.advanceTimersByTimeAsync(10_200)
      await expect(active).resolves.toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('serializes different anchors while coalescing the same anchor without opening a second tab', async () => {
    const first = service.focusOrOpen(target, 'Task', null, undefined, 'first')
    expect(service.focusOrOpen(target, 'Task', null, undefined, 'first')).toBe(first)
    const second = service.focusOrOpen(target, 'Task', null, undefined, null)
    const firstId = ownershipRequestId()
    service.reportOwnership(firstId, 'main-1', false)
    service.reportOwnership(firstId, 'sub-1', true)
    await vi.waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith('sub-1', 'navigation.conversation_focus_or_open_requested', {
        requestId: firstId,
        target,
        title: 'Task',
        messageId: 'first'
      })
    )
    service.reportOwnership(firstId, 'sub-1', true)
    await first
    await vi.waitFor(() => expect(ownershipRequestId()).not.toBe(firstId))
    const nextId = ownershipRequestId()
    service.reportOwnership(nextId, 'main-1', false)
    service.reportOwnership(nextId, 'sub-1', true)
    await vi.waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith('sub-1', 'navigation.conversation_focus_or_open_requested', {
        requestId: nextId,
        target,
        title: 'Task',
        messageId: null
      })
    )
    service.reportOwnership(nextId, 'sub-1', true)
    await second
    expect(mocks.openRouteInMainWindow).not.toHaveBeenCalled()
  })

  it('focuses the one window that currently owns the conversation', async () => {
    const navigation = service.focusOrOpen(target, 'Refactor project', 'main-1')
    const requestId = ownershipRequestId()

    service.reportOwnership(requestId, 'main-1', false)
    service.reportOwnership(requestId, 'sub-1', true)
    await vi.waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith('sub-1', 'navigation.conversation_focus_or_open_requested', {
        requestId,
        target,
        title: 'Refactor project'
      })
    )
    service.reportOwnership(requestId, 'sub-1', true)
    await navigation

    expect(mocks.send).toHaveBeenCalledWith('sub-1', 'navigation.conversation_focus_or_open_requested', {
      requestId,
      target,
      title: 'Refactor project'
    })
    expect(subWindow.show).toHaveBeenCalledOnce()
    expect(subWindow.focus).toHaveBeenCalledOnce()
    expect(mocks.openRouteInMainWindow).not.toHaveBeenCalled()
  })

  it('opens in the requesting full-chrome window when no window owns the conversation', async () => {
    const navigation = service.focusOrOpen(target, 'Refactor project', 'sub-1')
    const requestId = ownershipRequestId()

    service.reportOwnership(requestId, 'main-1', false)
    service.reportOwnership(requestId, 'sub-1', false)
    await vi.waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith('sub-1', 'navigation.conversation_focus_or_open_requested', {
        requestId,
        target,
        title: 'Refactor project'
      })
    )
    service.reportOwnership(requestId, 'sub-1', true)
    await navigation

    expect(mocks.send).toHaveBeenCalledWith('sub-1', 'navigation.conversation_focus_or_open_requested', {
      requestId,
      target,
      title: 'Refactor project'
    })
  })

  it('coalesces simultaneous focus-or-open requests for the same conversation', async () => {
    const first = service.focusOrOpen(target, 'Refactor project', 'main-1')
    const second = service.focusOrOpen(target, 'Refactor project', 'main-1')
    const requestId = ownershipRequestId()

    expect(second).toBe(first)
    expect(
      mocks.send.mock.calls.filter(([, event]) => event === 'navigation.conversation_ownership_requested')
    ).toHaveLength(2)

    service.reportOwnership(requestId, 'main-1', false)
    service.reportOwnership(requestId, 'sub-1', false)
    await vi.waitFor(() =>
      expect(
        mocks.send.mock.calls.filter(([, event]) => event === 'navigation.conversation_focus_or_open_requested')
      ).toHaveLength(1)
    )

    const afterCommand = service.focusOrOpen(target, 'Refactor project', 'main-1')
    expect(afterCommand).toBe(first)

    service.reportOwnership(requestId, 'main-1', true)
    await first

    expect(
      mocks.send.mock.calls.filter(([, event]) => event === 'navigation.conversation_focus_or_open_requested')
    ).toHaveLength(1)
  })

  it('shows the main window when a system-notification click has no existing owner', async () => {
    const navigation = service.focusOrOpen(target, 'Refactor project')
    const requestId = ownershipRequestId()

    service.reportOwnership(requestId, 'main-1', false)
    service.reportOwnership(requestId, 'sub-1', false)
    await vi.waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith('main-1', 'navigation.conversation_focus_or_open_requested', {
        requestId,
        target,
        title: 'Refactor project'
      })
    )
    service.reportOwnership(requestId, 'main-1', true)
    await navigation

    expect(mocks.send).toHaveBeenCalledWith('main-1', 'navigation.conversation_focus_or_open_requested', {
      requestId,
      target,
      title: 'Refactor project'
    })
    expect(mocks.showMainWindow).toHaveBeenCalledOnce()
  })

  it.each([undefined, null, 'older-message'])(
    'cold-opens and delivers the requested anchor (%s)',
    async (messageId) => {
      let mainWindowCreated = false
      mocks.getWindowInfosByType.mockImplementation((type: WindowType) =>
        mainWindowCreated && type === WindowType.Main ? [windowInfo('main-1', WindowType.Main)] : []
      )
      mocks.openRouteInMainWindow.mockImplementation(() => {
        mainWindowCreated = true
      })

      const navigation = service.focusOrOpen(target, 'Refactor project', null, undefined, messageId)

      expect(mocks.openRouteInMainWindow).toHaveBeenCalledWith('/app/agents?sessionId=session-1')
      await vi.waitFor(() =>
        expect(
          mocks.send.mock.calls.filter(([, event]) => event === 'navigation.conversation_ownership_requested')
        ).not.toHaveLength(0)
      )
      const requestId = ownershipRequestId()
      service.reportOwnership(requestId, 'main-1', true)
      if (messageId !== undefined) {
        await vi.waitFor(() =>
          expect(mocks.send).toHaveBeenCalledWith('main-1', 'navigation.conversation_focus_or_open_requested', {
            requestId,
            target,
            title: 'Refactor project',
            messageId
          })
        )
        service.reportOwnership(requestId, 'main-1', true)
      }
      await navigation

      expect(
        mocks.send.mock.calls.filter(([, event]) => event === 'navigation.conversation_focus_or_open_requested')
      ).toHaveLength(messageId === undefined ? 0 : 1)
    }
  )

  describe('draft hand-off', () => {
    const draft = { text: 'And the tests?', tokens: [], files: [], knowledgeBaseIds: [] }

    it('sends the draft with the focus command to the destination', async () => {
      const navigation = service.focusOrOpen(target, 'Refactor project', null, draft)
      const requestId = ownershipRequestId()
      service.reportOwnership(requestId, 'main-1', false)
      service.reportOwnership(requestId, 'sub-1', false)
      await vi.waitFor(() =>
        expect(mocks.send).toHaveBeenCalledWith('main-1', 'navigation.conversation_focus_or_open_requested', {
          requestId,
          target,
          title: 'Refactor project',
          draft
        })
      )
      service.reportOwnership(requestId, 'main-1', true)
      await navigation
    })

    it('hands the draft to a cold-opened main window once it owns the conversation', async () => {
      let mainWindowCreated = false
      mocks.getWindowInfosByType.mockImplementation((type: WindowType) =>
        mainWindowCreated && type === WindowType.Main ? [windowInfo('main-1', WindowType.Main)] : []
      )
      mocks.openRouteInMainWindow.mockImplementation(() => {
        mainWindowCreated = true
      })

      const navigation = service.focusOrOpen(target, 'Refactor project', null, draft)
      await vi.waitFor(() =>
        expect(
          mocks.send.mock.calls.filter(([, event]) => event === 'navigation.conversation_ownership_requested')
        ).not.toHaveLength(0)
      )
      const requestId = ownershipRequestId()
      service.reportOwnership(requestId, 'main-1', true)

      await vi.waitFor(() =>
        expect(mocks.send).toHaveBeenCalledWith('main-1', 'navigation.conversation_focus_or_open_requested', {
          requestId,
          target,
          title: 'Refactor project',
          draft
        })
      )
      service.reportOwnership(requestId, 'main-1', true)
      await navigation
    })
  })

  it('does not query hidden pooled subwindows for tab ownership', async () => {
    mocks.getWindowInfosByType.mockImplementation((type: WindowType) =>
      type === WindowType.Main
        ? [windowInfo('main-1', WindowType.Main)]
        : [windowInfo('sub-idle', WindowType.SubWindow, { isVisible: false })]
    )

    const navigation = service.focusOrOpen(target, 'Refactor project', 'main-1')
    const requestId = ownershipRequestId()
    service.reportOwnership(requestId, 'main-1', false)
    await vi.waitFor(() =>
      expect(mocks.send).toHaveBeenCalledWith('main-1', 'navigation.conversation_focus_or_open_requested', {
        requestId,
        target,
        title: 'Refactor project'
      })
    )
    service.reportOwnership(requestId, 'main-1', true)
    await navigation

    expect(mocks.send).not.toHaveBeenCalledWith(
      'sub-idle',
      'navigation.conversation_ownership_requested',
      expect.anything()
    )
  })

  it('retries an incomplete ownership snapshot instead of treating a late owner as absent', async () => {
    vi.useFakeTimers()
    try {
      const navigation = service.focusOrOpen(target, 'Refactor project', 'main-1')
      const firstRequestId = ownershipRequestId()
      service.reportOwnership(firstRequestId, 'main-1', false)

      await vi.advanceTimersByTimeAsync(250)

      expect(
        mocks.send.mock.calls.filter(([, event]) => event === 'navigation.conversation_focus_or_open_requested')
      ).toHaveLength(0)
      expect(mocks.openRouteInMainWindow).not.toHaveBeenCalled()

      const secondRequestId = ownershipRequestId()
      expect(secondRequestId).not.toBe(firstRequestId)
      service.reportOwnership(secondRequestId, 'main-1', false)
      service.reportOwnership(secondRequestId, 'sub-1', true)
      await vi.advanceTimersByTimeAsync(0)
      service.reportOwnership(secondRequestId, 'sub-1', true)
      await navigation

      expect(mocks.send).toHaveBeenCalledWith('sub-1', 'navigation.conversation_focus_or_open_requested', {
        requestId: secondRequestId,
        target,
        title: 'Refactor project'
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('waits for a live Main renderer to become ready instead of sending an ephemeral cold route', async () => {
    vi.useFakeTimers()
    try {
      mocks.getWindowInfosByType.mockImplementation((type: WindowType) =>
        type === WindowType.Main ? [windowInfo('main-1', WindowType.Main)] : []
      )
      const navigation = service.focusOrOpen(target, 'Refactor project')
      const firstRequestId = ownershipRequestId()

      await vi.advanceTimersByTimeAsync(250)

      expect(mocks.openRouteInMainWindow).not.toHaveBeenCalled()
      const secondRequestId = ownershipRequestId()
      expect(secondRequestId).not.toBe(firstRequestId)

      service.reportOwnership(secondRequestId, 'main-1', false)
      await vi.advanceTimersByTimeAsync(0)
      service.reportOwnership(secondRequestId, 'main-1', true)
      await navigation

      expect(mocks.send).toHaveBeenCalledWith('main-1', 'navigation.conversation_focus_or_open_requested', {
        requestId: secondRequestId,
        target,
        title: 'Refactor project'
      })
    } finally {
      vi.useRealTimers()
    }
  })
})
