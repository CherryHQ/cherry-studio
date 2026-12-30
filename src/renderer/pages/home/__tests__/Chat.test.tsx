import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as MessageEditingContextModule from '@renderer/components/chat/editing/MessageEditingContext'
import type * as ChatLayoutModeContextModule from '@renderer/components/chat/layout/ChatLayoutModeContext'
import type * as PaneShellModule from '@renderer/components/chat/panes/Shell'
import { popup } from '@renderer/services/popup'
import { toast } from '@renderer/services/toast'
import type { Topic } from '@renderer/types/topic'

import Chat from '../Chat'

const conversationShellProps = vi.hoisted(() => ({
  current: null as any
}))
const chatContentProps = vi.hoisted(() => ({
  current: null as any
}))
const assistantContextMock = vi.hoisted(() => ({
  isLoading: false,
  isModelPending: false
}))
const commandHandlers = vi.hoisted(() => new Map<string, () => void | Promise<void>>())
const eventEmitMock = vi.hoisted(() => vi.fn())
const clearTopicMessagesMock = vi.hoisted(() => vi.fn(async () => undefined))
const updateTopicMock = vi.hoisted(() => vi.fn(async () => undefined))
const openResourceEditDialogMock = vi.hoisted(() => vi.fn())
const activeTabMock = vi.hoisted(() => ({ current: true }))
const citationBrowserMocks = vi.hoisted(() => ({ openPage: vi.fn(), tryOpen: vi.fn() }))

vi.mock('@renderer/services/AgentBrowserRuntimeService', () => ({
  topicBrowserRuntimeService: { openPage: citationBrowserMocks.openPage }
}))

vi.mock('@renderer/components/chat/panes/Shell', async (importOriginal) => ({
  ...(await importOriginal<typeof PaneShellModule>()),
  useRightPanelActions: () => ({ tryOpen: citationBrowserMocks.tryOpen })
}))

const topic: Topic = {
  id: 'topic-1',
  assistantId: 'assistant-1',
  name: 'Topic',
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  messages: [],
  pinned: false,
  isNameManuallyEdited: false
}

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn()
    })
  }
}))

vi.mock('@renderer/components/chat/shell/ConversationShell', () => ({
  default: (props: any) => {
    conversationShellProps.current = props
    return (
      <div data-testid="conversation-shell">
        <div data-testid="conversation-top-bar">{props.topBar}</div>
        <div data-testid="conversation-top-bar-center">{props.topBarCenter}</div>
        {props.topRightTool}
        {props.center}
        {props.centerOverlay}
        {props.rightPane}
      </div>
    )
  }
}))

vi.mock('@renderer/components/chat/citations/CitationsPanel', () => ({
  default: () => <div data-testid="citations-panel" />
}))

vi.mock('@renderer/components/chat/shell/ConversationCenterState', () => ({
  default: ({ state }: { state: string }) => <div data-testid="conversation-center-state">{state}</div>
}))

vi.mock('@renderer/components/FindBar', () => ({
  FindBar: () => <div data-testid="content-search" />
}))

vi.mock('@renderer/components/popups/PromptPopup', () => ({
  default: {
    show: vi.fn()
  }
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({
    setTimeoutTimer: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useTopic', () => ({
  useTopicMutations: () => ({
    updateTopic: updateTopicMock
  })
}))

vi.mock('@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost', () => ({
  openResourceEditDialog: openResourceEditDialogMock
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => ({
    assistant: {
      id: 'assistant-1',
      name: 'Assistant',
      emoji: '😀',
      modelId: 'provider::model',
      settings: {}
    },
    isLoading: assistantContextMock.isLoading,
    model: {
      id: 'provider::model',
      providerId: 'provider',
      apiModelId: 'model',
      capabilities: [],
      name: 'Model'
    },
    isModelPending: assistantContextMock.isModelPending,
    isModelMissing: false,
    setModel: vi.fn(),
    updateAssistantSettings: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  getProviderDisplayName: (provider?: { name: string }) => provider?.name,
  useProviders: (_query?: unknown, options?: { enabled?: boolean }) => ({
    providers: options?.enabled === false ? [] : [{ id: 'provider', name: 'Provider' }]
  })
}))

vi.mock('@renderer/hooks/command', () => ({
  useCommandHandler: (command: string, handler: () => void | Promise<void>, options?: { enabled?: boolean }) => {
    if (options?.enabled === false) commandHandlers.delete(command)
    else commandHandlers.set(command, handler)
  }
}))

vi.mock('@renderer/hooks/tab', () => ({
  useIsActiveTab: () => activeTabMock.current
}))

vi.mock('@renderer/hooks/chat/useClearTopicMessages', () => ({
  useClearTopicMessages: () => clearTopicMessagesMock
}))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: {
    FOCUS_CHAT_COMPOSER: 'focus-chat-composer'
  },
  EventEmitter: {
    emit: eventEmitMock
  }
}))

vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', () => ({
  CherryCloudModelSelector: ({ trigger }: { trigger: ReactNode }) => trigger
}))

vi.mock('@renderer/components/resourceCatalog/selectors', () => ({
  AssistantSelector: ({ trigger }: { trigger: ReactNode }) => trigger
}))

vi.mock('react-hotkeys-hook', () => ({
  useHotkeys: vi.fn()
}))

const mockChatContentLifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }))

vi.mock('../ChatContent', async () => {
  const { useEffect } = await import('react')
  const { useChatLayoutMode } = await vi.importActual<typeof ChatLayoutModeContextModule>(
    '@renderer/components/chat/layout/ChatLayoutModeContext'
  )
  const { useMessageEditing } = await vi.importActual<typeof MessageEditingContextModule>(
    '@renderer/components/chat/editing/MessageEditingContext'
  )

  function MockChatContent(props: any) {
    chatContentProps.current = props
    useEffect(() => {
      mockChatContentLifecycle.mounts += 1
      return () => {
        mockChatContentLifecycle.unmounts += 1
      }
    }, [])
    const { railGutterPx, setRailGutterPx } = useChatLayoutMode()
    const { editingMessageId, startEditing } = useMessageEditing()

    return (
      <div data-testid="chat-content">
        <output aria-label="rail gutter">{railGutterPx}</output>
        <output data-testid="editing-message">{editingMessageId ?? ''}</output>
        <button type="button" onClick={() => setRailGutterPx(24)}>
          reserve rail gutter
        </button>
        <button
          type="button"
          onClick={() =>
            startEditing(
              {
                id: `message-${props.topic.id}`,
                topicId: props.topic.id,
                role: 'user',
                createdAt: '2026-01-01T00:00:00.000Z',
                status: 'success'
              } as any,
              []
            )
          }>
          start editing
        </button>
      </div>
    )
  }

  return {
    default: MockChatContent
  }
})

vi.mock('../components/ChatNavbar', () => ({
  default: ({
    conversationControls,
    showSidebarControls
  }: {
    conversationControls?: ReactNode
    showSidebarControls?: boolean
  }) => (
    <div data-show-sidebar-controls={String(showSidebarControls)} data-testid="chat-navbar">
      {conversationControls}
    </div>
  )
}))

vi.mock('../components/TopicRightPane', () => {
  const TopicRightPane = {
    Scope: ({ children }: { children: ReactNode }) => <>{children}</>,
    Shortcuts: () => <div data-testid="topic-right-shortcuts" />,
    Viewport: () => <div data-testid="topic-right-pane-viewport" />
  }

  return {
    TopicRightPane,
    useTopicBranchLiveStateSetter: () => vi.fn()
  }
})

const identityCapsule = () => document.querySelector<HTMLElement>('[data-ui="chat.identity-capsule"]')!

describe('Chat', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockUsePreferenceUtils.resetMocks()
    conversationShellProps.current = null
    chatContentProps.current = null
    assistantContextMock.isLoading = false
    assistantContextMock.isModelPending = false
    commandHandlers.clear()
    activeTabMock.current = true
    updateTopicMock.mockResolvedValue(undefined)
  })

  it('keeps the assistant edit trigger visible while sidebar is open and deduplicates the topic title', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode', 'assistant')
    const view = render(<Chat activeTopic={topic} sidebarOpen />)
    const bar = within(screen.getByTestId('chat-navbar'))
    const assistantButton = bar.getByRole('button', { name: /(?:Edit Assistant|编辑助手): Assistant/i })
    expect(assistantButton).toBeEnabled()
    expect(assistantButton).toHaveTextContent('😀')
    expect(bar.queryByText(topic.name)).not.toBeInTheDocument()
    expect(bar.queryByText('Model | Provider')).not.toBeInTheDocument()

    view.rerender(<Chat activeTopic={topic} sidebarOpen={false} />)
    expect(bar.getByRole('button', { name: /(?:Edit Assistant|编辑助手): Assistant/i })).toHaveTextContent('😀')
    expect(bar.getByRole('button', { name: new RegExp(topic.name) })).toBeEnabled()

    const nextTopic = { ...topic, id: 'topic-2', name: 'Second conversation' }
    view.rerender(<Chat activeTopic={nextTopic} sidebarOpen={false} />)
    expect(bar.getByRole('button', { name: new RegExp(nextTopic.name) })).toBeVisible()
    expect(bar.queryByText(topic.name)).not.toBeInTheDocument()
  })

  it('opens the assistant edit dialog from the top bar when the sidebar is open', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode', 'assistant')
    render(<Chat activeTopic={topic} sidebarOpen />)

    const bar = within(screen.getByTestId('chat-navbar'))
    await user.click(bar.getByRole('button', { name: /(?:Edit Assistant|编辑助手): Assistant/i }))

    expect(openResourceEditDialogMock).toHaveBeenCalledExactlyOnceWith({ kind: 'assistant', id: 'assistant-1' })
  })

  it.each([true, false])(
    'renames or cancels from the collapsed top bar with message headers %s',
    async (showHeader) => {
      const user = userEvent.setup()
      MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode', 'assistant')
      MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
      MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', showHeader)
      const view = render(<Chat activeTopic={topic} sidebarOpen={false} />)
      const renameTitle = () => screen.getByRole('button', { name: /(?:Edit conversation name|编辑对话名): Topic/i })
      await user.click(renameTitle())

      let dialog = screen.getByRole('dialog')
      let input = within(dialog).getByRole('textbox')
      expect(input).toHaveValue('Topic')
      await user.clear(input)
      await user.type(input, 'Cancelled Topic')
      await user.click(within(dialog).getByRole('button', { name: /^(?:cancel|取消)$/i }))
      expect(updateTopicMock).not.toHaveBeenCalled()
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(renameTitle()).toHaveTextContent('Topic')

      await user.click(renameTitle())
      dialog = screen.getByRole('dialog')
      input = within(dialog).getByRole('textbox')
      expect(input).toHaveValue('Topic')
      await user.clear(input)
      await user.type(input, 'Renamed Topic')
      await user.click(within(dialog).getByRole('button', { name: /^(?:save|保存)$/i }))

      expect(updateTopicMock).toHaveBeenCalledExactlyOnceWith('topic-1', {
        name: 'Renamed Topic',
        isNameManuallyEdited: true
      })
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      view.rerender(<Chat activeTopic={{ ...topic, name: 'Renamed Topic' }} sidebarOpen={false} />)
      expect(screen.getByRole('button', { name: /: Renamed Topic$/i })).toHaveTextContent('Renamed Topic')
    }
  )

  it('keeps the hidden-header title keyboard accessible after remounting', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode', 'assistant')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', false)
    const view = render(<Chat activeTopic={topic} sidebarOpen={false} />)
    view.unmount()
    render(<Chat activeTopic={topic} sidebarOpen={false} />)

    await user.tab()
    await user.tab()
    expect(screen.getByRole('button', { name: /(?:Edit conversation name|编辑对话名): Topic/i })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(within(screen.getByRole('dialog')).getByRole('textbox')).toHaveValue('Topic')
  })

  it('keeps the rename dialog open on failure and closes it when the active topic changes', async () => {
    const user = userEvent.setup()
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode', 'assistant')
    updateTopicMock.mockRejectedValueOnce(new Error('disk full'))
    const view = render(<Chat activeTopic={topic} sidebarOpen={false} />)

    const bar = within(screen.getByTestId('chat-navbar'))
    await user.click(bar.getByRole('button', { name: /(?:Edit conversation name|编辑对话名): Topic/i }))

    const dialog = screen.getByRole('dialog')
    const input = within(dialog).getByRole('textbox')
    await user.clear(input)
    await user.type(input, 'Failed Name')
    await user.click(within(dialog).getByRole('button', { name: /^(?:save|保存)$/i }))

    expect(toast.error).toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    expect(within(screen.getByRole('dialog')).getByRole('textbox')).toHaveValue('Failed Name')

    view.rerender(<Chat activeTopic={{ ...topic, id: 'topic-2', name: 'Other Topic' }} sidebarOpen={false} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('keeps the assistant switcher beside the time list', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode', 'time')
    render(<Chat activeTopic={topic} sidebarOpen />)
    expect(screen.getByRole('button', { name: /Assistant/ })).toBeEnabled()
    expect(within(screen.getByTestId('chat-navbar')).queryByText(topic.name)).not.toBeInTheDocument()
  })

  it('names the assistant and topic in the middle while bubble messages hide their headers', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode', 'assistant')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', false)
    const { unmount } = render(<Chat activeTopic={topic} sidebarOpen />)
    expect(within(identityCapsule()).getByRole('button', { name: /Assistant/ })).toBeEnabled()
    expect(within(identityCapsule()).getByText(topic.name)).toBeVisible()
    expect(within(screen.getByTestId('chat-navbar')).queryByText(topic.name)).not.toBeInTheDocument()
    unmount()

    MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'plain')
    render(<Chat activeTopic={topic} sidebarOpen />)
    expect(screen.getByTestId('conversation-top-bar-center')).toBeEmptyDOMElement()
    const bar = within(screen.getByTestId('chat-navbar'))
    expect(bar.getByRole('button', { name: /(?:Edit Assistant|编辑助手): Assistant/i })).toBeEnabled()
    expect(bar.queryByText(topic.name)).not.toBeInTheDocument()
  })

  it('names only the assistant until the conversation has a name', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode', 'assistant')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', false)
    render(<Chat activeTopic={{ ...topic, name: '' }} sidebarOpen />)
    const assistant = within(identityCapsule()).getByRole('button', { name: /Assistant/ })
    expect(identityCapsule().textContent).toBe(assistant.textContent)
  })

  it('leaves the topic out of the middle beside the time list, which shows the switcher', () => {
    MockUsePreferenceUtils.setPreferenceValue('topic.tab.display_mode', 'time')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', false)
    render(<Chat activeTopic={topic} sidebarOpen />)
    expect(within(identityCapsule()).getByRole('button', { name: /Assistant/ })).toBeEnabled()
    expect(within(identityCapsule()).queryByText(topic.name)).not.toBeInTheDocument()
  })

  it('keeps message editing state across topic switches', async () => {
    const user = userEvent.setup()
    const view = render(<Chat activeTopic={topic} />)

    await user.click(screen.getByRole('button', { name: 'start editing' }))
    expect(screen.getByTestId('editing-message')).toHaveTextContent('message-topic-1')

    view.rerender(<Chat activeTopic={{ ...topic, id: 'topic-2' }} />)

    expect(screen.getByTestId('editing-message')).toHaveTextContent('message-topic-1')
  })

  it('clears the active topic once the confirmation is accepted', async () => {
    render(<Chat activeTopic={topic} />)

    await act(async () => {
      await commandHandlers.get('topic.clear_messages')?.()
    })

    expect(popup.confirm).toHaveBeenCalled()
    expect(clearTopicMessagesMock).toHaveBeenCalledWith(topic.id)
  })

  it('opens citations in the active topic browser and closes the citation panel', () => {
    render(<Chat activeTopic={topic} />)
    act(() => {
      chatContentProps.current.onOpenCitationsPanel({ citations: [] })
    })
    const panel = conversationShellProps.current.sidePanel.props.children
    expect(panel.props.open).toBe(true)

    act(() => {
      panel.props.openBrowserUrl('https://example.com/reference')
    })

    expect(citationBrowserMocks.openPage).toHaveBeenCalledExactlyOnceWith(topic.id, 'https://example.com/reference')
    expect(citationBrowserMocks.tryOpen).toHaveBeenCalledExactlyOnceWith('browser', { userInitiated: true })
    expect(conversationShellProps.current.sidePanel.props.children.props.open).toBe(false)
  })

  it('leaves the topic untouched when the confirmation is dismissed', async () => {
    vi.mocked(popup.confirm).mockResolvedValueOnce(false)

    render(<Chat activeTopic={topic} />)

    await act(async () => {
      await commandHandlers.get('topic.clear_messages')?.()
    })

    expect(clearTopicMessagesMock).not.toHaveBeenCalled()
  })

  it('does not register the clear-messages command for a background tab', () => {
    activeTabMock.current = false

    render(<Chat activeTopic={topic} />)

    expect(commandHandlers.has('topic.clear_messages')).toBe(false)
  })

  it('keeps ChatContent mounted in-place when activeTopic switches', () => {
    mockChatContentLifecycle.mounts = 0
    mockChatContentLifecycle.unmounts = 0

    const view = render(<Chat activeTopic={topic} />)
    expect(mockChatContentLifecycle).toEqual({ mounts: 1, unmounts: 0 })
    expect(chatContentProps.current.topic.id).toBe('topic-1')

    view.rerender(<Chat activeTopic={{ ...topic, id: 'topic-2' }} />)
    expect(mockChatContentLifecycle).toEqual({ mounts: 1, unmounts: 0 })
    expect(chatContentProps.current.topic.id).toBe('topic-2')
  })
})
