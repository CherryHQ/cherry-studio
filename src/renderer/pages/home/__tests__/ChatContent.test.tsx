import { createRenderTracker } from '@test-helpers/renderer/renderTracker'
import { mockDataApiService } from '@test-mocks/renderer/DataApiService'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { mockUseDataChange, mockUseInvalidateCache, mockUseMutation } from '@test-mocks/renderer/useDataApi'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { act, type ReactNode, useRef } from 'react'
import { getI18n } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RightPanelProvider } from '@renderer/components/chat/panes/Shell'
import {
  ConversationTopBarPortalHost,
  ConversationTopBarPortalProvider
} from '@renderer/components/chat/shell/ConversationTopBarPortal'
import { CommandFocusScope } from '@renderer/components/command/CommandFocusScope'
import { CommandProvider } from '@renderer/components/command/CommandProvider'
import type * as ToolApprovalOverridesModule from '@renderer/components/composer/useToolApprovalComposerOverrides'
import {
  useChatComposerStateSelector,
  useChatComposerStateStore,
  useChatContextUsage
} from '@renderer/components/composer/variants/chat/ChatComposerStateContext'
import { TabIdProvider } from '@renderer/components/layout/TabIdProvider'
import { TabIdContext } from '@renderer/hooks/tab/useCurrentTab'
import { TabsContext, type TabsContextValue } from '@renderer/hooks/tab/useTabsContext'
import { useStreamCommands } from '@renderer/hooks/useStreamCommands'
import type { useTopicCompletion } from '@renderer/hooks/useTopicCompletion'
import type * as RendererIpc from '@renderer/ipc'
import type * as EventServiceModule from '@renderer/services/EventService'
import { toast } from '@renderer/services/toast'
import { messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { platform } from '@renderer/utils/platform'
import type { ComposerChatTarget } from '@shared/ai/transport'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import type { AssistantTurnOptions, CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'

import ChatContent from '../ChatContent'

interface IpcMock {
  request: (route: string, input: unknown) => unknown
  on: (event: string, callback: (payload: unknown) => void) => () => void
}

// The send path calls ipcApi.request('ai.stream.open', …); route it to the per-test
// `streamOpen` spy (a describe-level var asserted directly). `ipcMock.request` is
// re-pointed in beforeEach (hoisted so the vi.mock factory can capture it).
const { ipcMock } = vi.hoisted((): { ipcMock: IpcMock } => ({
  ipcMock: {
    request: () => Promise.resolve(undefined),
    on: () => () => {}
  }
}))
vi.mock('@renderer/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof RendererIpc>()),
  ipcApi: {
    request: (route: string, input: unknown) => ipcMock.request(route, input),
    on: (event: string, cb: (p: unknown) => void) => ipcMock.on(event, cb)
  }
}))

const mockUseChatWithHistory = vi.fn()
const mockUseTopicMessages = vi.fn()
const mockMessageListValue = vi.hoisted(() => ({ current: null as any }))
const mockChatWriteValue = vi.hoisted(() => ({ current: null as any }))
const mockEventEmit = vi.hoisted(() => vi.fn())
const mockLiveReplies = vi.hoisted(() => ({ current: [] as CherryUIMessage[] }))
const mockCompletion = vi.hoisted(() => vi.fn<typeof useTopicCompletion>())
type ToolApprovalOverridesModuleType = typeof ToolApprovalOverridesModule
type ToolApprovalOverridesOptions = Parameters<ToolApprovalOverridesModuleType['useToolApprovalComposerOverrides']>[0]
const mockToolApprovalOverridesOptions = vi.hoisted(() => ({
  current: undefined as ToolApprovalOverridesOptions | undefined
}))
const mockInvalidateCache = vi.fn<(keys?: string | string[] | boolean) => Promise<void>>(async () => undefined)
let capturedOnSend:
  | ((
      text: string,
      options?: { userMessageParts?: CherryMessagePart[]; chatTarget?: ComposerChatTarget }
    ) => Promise<void> | void)
  | undefined
let capturedControlsChange:
  | ((
      snapshot: {
        scopeKey?: string
        submittedMentionedModels: Array<{ id: string }>
        turnOptions?: AssistantTurnOptions
      } | null
    ) => void)
  | undefined

vi.mock('@renderer/hooks/useChatWithHistory', () => ({
  useChatWithHistory: (...args: unknown[]) => mockUseChatWithHistory(...args)
}))

vi.mock('@renderer/hooks/chat/ChatWriteContext', () => ({
  ChatWriteProvider: ({ value, children }: { value: unknown; children: ReactNode }) => {
    mockChatWriteValue.current = value
    return children
  }
}))

vi.mock('@renderer/hooks/useTopicMessages', () => ({
  useTopicMessages: (...args: unknown[]) => {
    const result = mockUseTopicMessages(...args)
    return {
      ...result,
      displayIndex: (id: string) => {
        const index = result.uiMessages.findIndex((message: CherryUIMessage) => message.id === id)
        return index < 0 ? undefined : index
      }
    }
  }
}))

vi.mock('@renderer/services/EventService', async (importOriginal) => {
  const actual = await importOriginal<typeof EventServiceModule>()
  return {
    ...actual,
    EventEmitter: { emit: mockEventEmit, on: actual.EventEmitter.on.bind(actual.EventEmitter) }
  }
})

vi.mock('@renderer/hooks/useHistoryReplies', () => ({ useHistoryReplies: () => mockLiveReplies.current }))
vi.mock('@renderer/hooks/useTopicSpeech', () => ({ useTopicSpeech: () => {} }))
vi.mock('@renderer/hooks/useTopicCompletion', () => ({ useTopicCompletion: mockCompletion }))

vi.mock('@renderer/components/composer/useToolApprovalComposerOverrides', async (importOriginal) => {
  const actual = await importOriginal<ToolApprovalOverridesModuleType>()

  function useToolApprovalComposerOverrides(options: ToolApprovalOverridesOptions) {
    mockToolApprovalOverridesOptions.current = options
    return actual.useToolApprovalComposerOverrides(options)
  }

  return { ...actual, useToolApprovalComposerOverrides }
})

vi.mock('@renderer/utils/assistant', () => ({
  isSupportedToolUse: vi.fn(() => false)
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => ({
    assistant: {
      id: 'assistant-1',
      knowledgeBaseIds: [],
      settings: { enableWebSearch: false }
    },
    model: undefined,
    setModel: vi.fn()
  }),
  useAssistantApiById: () => ({ assistant: { id: 'assistant-1', emoji: '😀' } })
}))

const composerRenderTracker = createRenderTracker()

function TestChatContextUsageLeaf() {
  const contextUsage = useChatContextUsage()
  if (contextUsage?.contextTokens === 'pending') return <span role="status">pending usage</span>
  if (contextUsage) return <span role="meter" aria-label="context usage" aria-valuenow={contextUsage.contextTokens} />
  return null
}

function TestChatNoticesLeaf() {
  const suggestSubscriptionModel = useChatComposerStateSelector((state) => state?.suggestSubscriptionModel ?? false)
  return suggestSubscriptionModel ? <span role="status" aria-label="subscription suggestion" /> : null
}

function TestChatSendButton({
  onSend,
  sendDisabled
}: {
  onSend: (
    text: string,
    options?: { userMessageParts?: CherryMessagePart[]; chatTarget?: ComposerChatTarget }
  ) => Promise<void> | void
  sendDisabled?: boolean
}) {
  const store = useChatComposerStateStore()
  const lastUsedModelId = useChatComposerStateSelector((state) => state?.lastUsedModelId ?? null)
  return (
    <button
      type="button"
      data-last-used-model={lastUsedModelId ?? ''}
      data-testid="seed-composer"
      data-use-mentioned-model-selector="true"
      disabled={sendDisabled}
      onClick={() =>
        onSend('hello', {
          userMessageParts: [{ type: 'text', text: 'hello' }],
          chatTarget: store?.getSnapshot().chatTarget
        })
      }>
      send
    </button>
  )
}

vi.mock('@renderer/components/composer/variants/ChatComposer', () => ({
  default: ({
    onSend,
    sendDisabled,
    useMentionedModelSelector
  }: {
    onSend: (text: string, options?: { userMessageParts?: CherryMessagePart[] }) => Promise<void> | void
    sendDisabled?: boolean
    useMentionedModelSelector?: boolean
  }) => (
    (capturedOnSend = onSend),
    (
      <button
        type="button"
        data-use-mentioned-model-selector={String(Boolean(useMentionedModelSelector))}
        disabled={sendDisabled}
        onClick={() => onSend('hello', { userMessageParts: [{ type: 'text', text: 'hello' }] })}>
        send
      </button>
    )
  ),
  ChatHomeComposer: ({
    onSend,
    onDraftAssistantChange
  }: {
    onSend: (text: string, options?: { userMessageParts?: CherryMessagePart[] }) => Promise<void> | void
    onDraftAssistantChange?: (assistantId: string | null) => void | Promise<void>
  }) => {
    capturedOnSend = onSend
    return (
      <button type="button" data-testid="chat-home-composer" onClick={() => onDraftAssistantChange?.('assistant-2')}>
        home composer
      </button>
    )
  },
  ChatPlacementComposer: ({
    placement,
    onSend,
    sendDisabled,
    onDraftAssistantChange,
    onConversationControlsChange
  }: {
    placement: 'home' | 'docked'
    onSend: (
      text: string,
      options?: { userMessageParts?: CherryMessagePart[]; chatTarget?: ComposerChatTarget }
    ) => Promise<void> | void
    sendDisabled?: boolean
    onDraftAssistantChange?: (assistantId: string | null) => void | Promise<void>
    onConversationControlsChange?: typeof capturedControlsChange
  }) => {
    composerRenderTracker.recordRender('chat-placement-composer')
    capturedOnSend = onSend
    capturedControlsChange = onConversationControlsChange
    if (placement === 'home') {
      return (
        <>
          <button
            type="button"
            data-testid="chat-home-composer"
            onClick={() => onDraftAssistantChange?.('assistant-2')}>
            home composer
          </button>
          <TestChatContextUsageLeaf />
          <TestChatNoticesLeaf />
        </>
      )
    }

    return (
      <>
        <TestChatSendButton onSend={onSend} sendDisabled={sendDisabled} />
        <TestChatContextUsageLeaf />
        <TestChatNoticesLeaf />
      </>
    )
  }
}))

vi.mock('@renderer/components/composer/ConversationComposerStage', () => ({
  default: ({ placement, main, composer }: { placement: string; main: ReactNode; composer: ReactNode }) => (
    <div
      data-testid="composer-dock-frame"
      data-placement={placement}
      data-main-visible={String(placement === 'docked')}>
      <div data-testid="composer-dock-main">{main}</div>
      <div data-testid="composer-dock-composer">
        <textarea aria-label="Chat message" />
        {composer}
      </div>
    </div>
  )
}))

vi.mock('@renderer/components/chat/messages/blocks/MessagePartsContext', () => ({
  PartsProvider: ({ children }: { children: ReactNode }) => children
}))

vi.mock('@renderer/components/chat/messages/MessageListProvider', () => ({
  MessageListProvider: ({ value, children }: { value: unknown; children: ReactNode }) => {
    mockMessageListValue.current = value
    return children
  }
}))

vi.mock('../messages/homeMessageListAdapter', () => ({
  useHomeMessageListProviderValue: (params: {
    messages: CherryUIMessage[]
    partsByMessageId: Record<string, CherryMessagePart[]>
    streamingLayers: {
      historyPartsByMessageId: Record<string, CherryMessagePart[]>
      liveMessageIds: readonly string[]
    }
    onBindRuntime?: (runtime: unknown) => void | (() => void)
    sendMessage?: (text: string) => Promise<boolean>
    isInitialLoading?: boolean
    messageHead?: { content: ReactNode }
    afterMessages?: ReactNode
  }) => ({
    state: {
      messages: params.messages,
      partsByMessageId: params.partsByMessageId,
      streamingLayers: params.streamingLayers,
      isInitialLoading: params.isInitialLoading,
      messageHead: params.messageHead,
      afterMessages: params.afterMessages
    },
    actions: { bindRuntime: params.onBindRuntime, sendMessage: params.sendMessage },
    meta: {}
  })
}))

vi.mock('@renderer/components/chat/messages/MessageList', () => ({
  default: () =>
    mockMessageListValue.current?.state.isInitialLoading ? (
      <div data-testid="message-list-loading" />
    ) : (
      <div data-testid="messages">
        {mockMessageListValue.current?.state.messageHead?.content}
        {mockMessageListValue.current?.state.messages.map((message: CherryUIMessage) => message.id).join(',')}
        {mockMessageListValue.current?.state.afterMessages}
      </div>
    )
}))

function ConversationScope({ children, active = true }: { children: ReactNode; active?: boolean }) {
  const rootRef = useRef<HTMLDivElement>(null)
  return (
    <CommandFocusScope rootRef={rootRef} active={active}>
      <div ref={rootRef}>{children}</div>
    </CommandFocusScope>
  )
}

function createUiMessage(id: string, role: CherryUIMessage['role']): CherryUIMessage {
  return {
    id,
    role,
    parts: role === 'assistant' ? [{ type: 'text', text: `reply-${id}` }] : [{ type: 'text', text: `prompt-${id}` }],
    metadata: { createdAt: '2026-01-01T00:00:00.000Z' }
  }
}

describe('ChatContent', () => {
  const topic = {
    id: 'topic-1',
    assistantId: 'assistant-1',
    name: 'Topic 1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: []
  } as any

  const originalApi = window.api as any
  let streamOpen: ReturnType<typeof vi.fn<(...args: any[]) => any>>

  beforeEach(() => {
    streamOpen = vi.fn().mockResolvedValue({ mode: 'started' })
    // Route ai.stream.open through the spy; other stream routes/events are inert here
    // (useChatWithHistory is mocked, so the real transport never runs).
    ipcMock.request = (route, input) => (route === 'ai.stream.open' ? streamOpen(input) : Promise.resolve(undefined))
    ipcMock.on = () => () => {}
    mockUseInvalidateCache.mockReturnValue(mockInvalidateCache)
    mockUseMutation.mockImplementation((method: string) => ({
      trigger: vi.fn(async () => {
        switch (method) {
          case 'POST':
            return { id: 'new_item', created: true }
          case 'PUT':
          case 'PATCH':
            return { id: 'updated_item', updated: true }
          case 'DELETE':
            return { deleted: true, deletedIds: [] }
          default:
            return { success: true }
        }
      }),
      isLoading: false,
      error: undefined
    }))
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('history-user', 'user'), createUiMessage('history-assistant', 'assistant')],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'branch-a',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate: vi.fn(),
      stop: vi.fn(),
      error: null,
      status: 'ready',
      activeExecutions: []
    })
    mockLiveReplies.current = []
    mockToolApprovalOverridesOptions.current = undefined

    ;(window as any).api = { ...originalApi }
  })

  afterEach(() => {
    ;(window as any).api = originalApi
    vi.clearAllMocks()
    capturedOnSend = undefined
    capturedControlsChange = undefined
    mockMessageListValue.current = null
    mockChatWriteValue.current = null
    mockEventEmit.mockReset()
    MockUseCacheUtils.resetMocks()
    MockUsePreferenceUtils.resetMocks()
  })

  it('only previews the next new turn with resolved assistant settings and an idle topic', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.context_settings.max_messages', 1)
    mockUseTopicMessages.mockReturnValue({
      ...mockUseTopicMessages(),
      pathMessages: [
        { id: 'history-user', role: 'user', data: {} },
        { id: 'history-assistant', role: 'assistant', data: {} }
      ]
    })
    const dividerLabel = getI18n().t('chat.message.context_window_excluded', { limit: 1 })
    const { rerender } = render(<ChatContent topic={topic} />)
    expect(screen.queryByText(dividerLabel)).toBeNull()

    const assistantContext = {
      assistant: { id: topic.assistantId, settings: {} }
    } as NonNullable<Parameters<typeof ChatContent>[0]['assistantContext']>
    rerender(<ChatContent topic={topic} assistantContext={assistantContext} />)
    expect(screen.getByText(dividerLabel)).toBeInTheDocument()
    expect(screen.queryByRole('separator')).toBeNull()

    MockUseCacheUtils.setSharedCacheValue('topic.stream.statuses.topic-1', {
      status: 'streaming',
      activeExecutions: [],
      awaitingApprovalAnchors: []
    })
    rerender(<ChatContent topic={topic} assistantContext={assistantContext} />)
    expect(screen.queryByText(dividerLabel)).toBeNull()
  })

  it.each(['pending', 'paused'] as const)('does not seed from an empty %s assistant reservation', (status) => {
    const reply = createUiMessage('actual-reply', 'assistant')
    reply.metadata = {
      ...reply.metadata,
      modelId: 'provider::actual',
      status: 'success'
    }
    const reservation = createUiMessage('reservation', 'assistant')
    reservation.parts = []
    reservation.metadata = {
      ...reservation.metadata,
      modelId: 'provider::reserved',
      status
    }
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [reply, reservation],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn(),
      activeNodeId: reservation.id,
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn()
    })
    render(<ChatContent topic={topic} />)
    expect(screen.getByTestId('seed-composer')).toHaveAttribute('data-last-used-model', 'provider::actual')
  })

  // Catches a Button answered by the assistant's default model while the top bar shows another.
  it('sends an inline UI Button message with the models the top bar selected', async () => {
    render(<ChatContent topic={topic} />)
    await screen.findByRole('button', { name: 'send' })
    act(() => capturedControlsChange?.({ submittedMentionedModels: [{ id: 'provider-b::model-b' }] }))

    await act(async () => {
      await mockMessageListValue.current?.actions.sendMessage('Book the 9:00 train')
    })

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'submit-message',
        mentionedModelIds: ['provider-b::model-b'],
        userMessageParts: [{ type: 'text', text: 'Book the 9:00 train' }]
      })
    )
  })

  it('uses composer turnOptions matching the current topic scope when regenerating a reply', async () => {
    const historyUser = createUiMessage('history-user', 'user')
    const historyAssistant = {
      ...createUiMessage('history-assistant', 'assistant'),
      parts: [{ type: 'text', text: 'old answer' }],
      metadata: {
        parentId: 'history-user',
        createdAt: '2026-01-01T00:00:01.000Z',
        status: 'success',
        modelId: 'provider::model-a',
        turnOptions: { reasoningEffort: 'low', serviceTier: 'standard', fastMode: false }
      }
    } as CherryUIMessage
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [historyUser, historyAssistant],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'history-assistant',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    render(<ChatContent topic={topic} composerModelId="provider::model-a" />)
    await screen.findByRole('button', { name: 'send' })
    act(() =>
      capturedControlsChange?.({
        scopeKey: topic.id,
        submittedMentionedModels: [{ id: 'provider::model-a' }],
        turnOptions: { reasoningEffort: 'high', serviceTier: 'fast', fastMode: true }
      })
    )

    await act(async () => {
      await mockChatWriteValue.current?.regenerate('history-assistant')
    })

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: topic.id,
        parentAnchorId: 'history-user',
        appendToLiveGroupMessageId: 'history-assistant',
        mentionedModelIds: ['provider::model-a'],
        reasoningEffort: 'high',
        serviceTier: 'fast',
        fastMode: true
      })
    )
  })

  it('preserves the regenerated turnOptions when retrying a failed in-place regeneration from the error toast', async () => {
    const historyUser = createUiMessage('history-user', 'user')
    const historyAssistant = {
      ...createUiMessage('history-assistant', 'assistant'),
      parts: [],
      metadata: {
        parentId: 'history-user',
        createdAt: '2026-01-01T00:00:01.000Z',
        status: 'error',
        modelId: 'provider::model-a',
        turnOptions: { reasoningEffort: 'low', serviceTier: 'flex', fastMode: true }
      }
    } as CherryUIMessage
    streamOpen
      .mockResolvedValueOnce({
        mode: 'started',
        activeExecutions: [{ executionId: 'provider::model-a', attemptId: 1, anchorMessageId: 'history-assistant' }],
        reservedMessages: [
          {
            id: 'history-assistant',
            role: 'assistant',
            parts: [],
            metadata: {
              parentId: 'history-user',
              modelId: 'provider::model-a',
              status: 'pending',
              turnOptions: { reasoningEffort: 'high', serviceTier: 'standard', fastMode: false },
              createdAt: '2026-01-01T00:00:01.000Z'
            }
          }
        ],
        preserveActiveNode: true
      })
      .mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [historyUser, historyAssistant],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'history-assistant',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    render(<ChatContent topic={topic} composerModelId="provider::model-a" />)
    await screen.findByRole('button', { name: 'send' })
    act(() =>
      capturedControlsChange?.({
        scopeKey: topic.id,
        submittedMentionedModels: [{ id: 'provider::model-a' }],
        turnOptions: { reasoningEffort: 'high', serviceTier: 'standard', fastMode: false }
      })
    )

    await act(async () => {
      await mockChatWriteValue.current?.regenerate('history-assistant')
    })

    expect(streamOpen).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: topic.id,
        parentAnchorId: 'history-user',
        retryMessageId: 'history-assistant',
        mentionedModelIds: ['provider::model-a'],
        reasoningEffort: 'high',
        serviceTier: 'standard',
        fastMode: false
      })
    )

    const finish = mockCompletion.mock.lastCall?.[2]
    expect(finish).toBeDefined()
    act(() => {
      finish!('provider::model-a', {
        attemptId: 1,
        message: {
          id: 'history-assistant',
          role: 'assistant',
          parts: [{ type: 'data-error', data: { name: 'Error', message: 'transient server error', stack: '' } }],
          metadata: { parentId: 'history-user', status: 'error' }
        },
        isAbort: false,
        isError: true
      })
    })

    await waitFor(() => expect(toast.errorFromException).toHaveBeenCalledTimes(1))
    const retryAction = vi.mocked(toast.errorFromException).mock.calls[0]?.[1]?.actions?.retry
    expect(retryAction).toBeTypeOf('function')

    act(() =>
      capturedControlsChange?.({
        scopeKey: topic.id,
        submittedMentionedModels: [{ id: 'provider::model-a' }],
        turnOptions: { reasoningEffort: 'low', serviceTier: 'flex', fastMode: true }
      })
    )

    await act(async () => {
      await retryAction!()
    })

    expect(streamOpen).toHaveBeenCalledTimes(2)
    expect(streamOpen).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: topic.id,
        parentAnchorId: 'history-user',
        retryMessageId: 'history-assistant',
        mentionedModelIds: ['provider::model-a'],
        reasoningEffort: 'high',
        serviceTier: 'standard',
        fastMode: false
      })
    )
  })

  it('ignores composer turnOptions from another topic scope when regenerating a reply', async () => {
    const historyUser = createUiMessage('history-user', 'user')
    const historyAssistant = {
      ...createUiMessage('history-assistant', 'assistant'),
      parts: [{ type: 'text', text: 'old answer' }],
      metadata: {
        parentId: 'history-user',
        createdAt: '2026-01-01T00:00:01.000Z',
        status: 'success',
        modelId: 'provider::model-a',
        turnOptions: { reasoningEffort: 'low', serviceTier: 'standard', fastMode: false }
      }
    } as CherryUIMessage
    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [historyUser, historyAssistant],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'history-assistant',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    render(<ChatContent topic={topic} composerModelId="provider::model-a" />)
    await screen.findByRole('button', { name: 'send' })
    act(() =>
      capturedControlsChange?.({
        scopeKey: 'other-topic',
        submittedMentionedModels: [{ id: 'provider::model-a' }],
        turnOptions: { reasoningEffort: 'high', serviceTier: 'fast', fastMode: true }
      })
    )

    await act(async () => {
      await mockChatWriteValue.current?.regenerate('history-assistant')
    })

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: topic.id,
        parentAnchorId: 'history-user',
        appendToLiveGroupMessageId: 'history-assistant',
        mentionedModelIds: ['provider::model-a'],
        reasoningEffort: 'low',
        serviceTier: 'standard',
        fastMode: false
      })
    )
  })

  it.each([true, false])('stops a pending conversation without consuming an idle chord (pending=%s)', (pending) => {
    const stop = vi.fn().mockResolvedValue(undefined)
    mockUseChatWithHistory.mockReturnValue({ ...mockUseChatWithHistory(), stop })
    MockUseCacheUtils.setSharedCacheValue('topic.stream.statuses.topic-1', {
      status: pending ? 'streaming' : 'done',
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      lastCompletedAt: undefined
    })
    render(
      <TabsContext value={{ activeTabId: 'chat-tab' } as TabsContextValue}>
        <TabIdContext value="chat-tab">
          <CommandProvider>
            <ConversationScope>
              <ChatContent topic={topic} />
            </ConversationScope>
          </CommandProvider>
        </TabIdContext>
      </TabsContext>
    )
    const event = new KeyboardEvent('keydown', {
      key: 'S',
      code: 'KeyS',
      shiftKey: true,
      metaKey: platform === 'darwin',
      ctrlKey: platform !== 'darwin',
      bubbles: true,
      cancelable: true
    })
    fireEvent(screen.getByRole('button', { name: 'send' }), event)
    expect(stop).toHaveBeenCalledTimes(pending ? 1 : 0)
    expect(event.defaultPrevented).toBe(pending)
  })

  function setStreamStatus(topicId: string, status: 'pending' | 'streaming' | 'done' | 'aborted') {
    MockUseCacheUtils.setSharedCacheValue(`topic.stream.statuses.${topicId}`, {
      status,
      activeExecutions: [],
      awaitingApprovalAnchors: [],
      lastCompletedAt: undefined
    })
  }

  function shortcut(target: HTMLElement, prevented = false) {
    const event = new KeyboardEvent('keydown', {
      key: 'S',
      code: 'KeyS',
      shiftKey: true,
      metaKey: platform === 'darwin',
      ctrlKey: platform !== 'darwin',
      bubbles: true,
      cancelable: true
    })
    if (prevented) event.preventDefault()
    fireEvent(target, event)
    return event
  }

  function ChatTabs({ activeTabId = 'chat-a', firstTopicId = 'topic-1', keepInactiveScopeActive = false }) {
    return (
      <TabsContext value={{ activeTabId } as TabsContextValue}>
        <CommandProvider>
          {['chat-a', 'chat-b'].map((tabId, index) => (
            <ConversationScope key={tabId} active={keepInactiveScopeActive || activeTabId === tabId}>
              <TabIdProvider tabId={tabId}>
                <ChatContent topic={{ ...topic, id: index === 0 ? firstTopicId : 'topic-2' }} />
              </TabIdProvider>
            </ConversationScope>
          ))}
        </CommandProvider>
      </TabsContext>
    )
  }

  function observeAbortPayloads() {
    const abort = vi.fn().mockResolvedValue(undefined)
    ipcMock.request = (route, input) => (route === 'ai.stream.abort' ? abort(input) : Promise.resolve(undefined))
    mockUseChatWithHistory.mockImplementation(function useCancellationRuntime(topicId: string) {
      return { ...useStreamCommands(topicId), activeExecutions: [] }
    })
    return abort
  }

  it('cancels only the active topic and follows tab switches while leaving the background live', () => {
    const abort = observeAbortPayloads()
    setStreamStatus('topic-1', 'streaming')
    setStreamStatus('topic-2', 'streaming')
    const view = render(<ChatTabs />)
    const [first, second] = screen.getAllByRole('button', { name: 'send' })
    expect(shortcut(first).defaultPrevented).toBe(true)
    expect(abort.mock.calls).toEqual([[{ topicId: 'topic-1' }]])
    abort.mockClear()
    setStreamStatus('topic-1', 'done')
    view.rerender(<ChatTabs />)
    expect(shortcut(first).defaultPrevented).toBe(false)
    expect(abort).not.toHaveBeenCalled()
    view.rerender(<ChatTabs activeTabId="chat-b" />)
    expect(shortcut(second).defaultPrevented).toBe(true)
    expect(abort.mock.calls).toEqual([[{ topicId: 'topic-2' }]])
    abort.mockClear()
    setStreamStatus('topic-1', 'streaming')
    view.rerender(<ChatTabs />)
    expect(shortcut(first).defaultPrevented).toBe(true)
    expect(abort.mock.calls).toEqual([[{ topicId: 'topic-1' }]])
  })

  it('updates mounted eligibility through pending before text, streaming, terminal, and a new topic owner', () => {
    const abort = observeAbortPayloads()
    mockUseTopicMessages.mockReturnValue({ ...mockUseTopicMessages(), uiMessages: [] })
    setStreamStatus('topic-1', 'done')
    setStreamStatus('topic-2', 'streaming')
    const view = render(<ChatTabs />)
    const first = screen.getAllByRole('textbox', { name: 'Chat message' })[0]
    for (const status of ['done', 'pending', 'streaming', 'aborted'] as const) {
      setStreamStatus('topic-1', status)
      // The unified cache mock is per-render; production subscribes via useSyncExternalStore (useCache.ts:399).
      view.rerender(<ChatTabs />)
      expect(screen.getAllByRole('textbox', { name: 'Chat message' })[0]).toBe(first)
      abort.mockClear()
      const live = status === 'pending' || status === 'streaming'
      expect(shortcut(first).defaultPrevented).toBe(live)
      expect(abort.mock.calls).toEqual(live ? [[{ topicId: 'topic-1' }]] : [])
    }
    setStreamStatus('topic-new', 'pending')
    view.rerender(<ChatTabs firstTopicId="topic-new" />)
    expect(screen.getAllByRole('textbox', { name: 'Chat message' })[0]).toBe(first)
    expect(shortcut(first).defaultPrevented).toBe(true)
    expect(abort.mock.calls).toEqual([[{ topicId: 'topic-new' }]])
  })

  it.each(['inactive', 'prevented'])('does not cancel a live topic for an %s composer event', (scenario) => {
    const abort = observeAbortPayloads()
    setStreamStatus('topic-1', 'streaming')
    setStreamStatus('topic-2', 'streaming')
    // Keep scopes eligible to independently exercise the page's active-tab guard.
    render(<ChatTabs keepInactiveScopeActive />)
    const target = screen.getAllByRole('textbox', { name: 'Chat message' })[scenario === 'inactive' ? 1 : 0]
    const event = shortcut(target, scenario === 'prevented')
    expect(abort).not.toHaveBeenCalled()
    expect(event.defaultPrevented).toBe(scenario === 'prevented')
  })

  it('opens a stream against the active branch node', async () => {
    const sendMessage = vi.fn()
    mockUseChatWithHistory.mockReturnValue({
      sendMessage,
      regenerate: vi.fn(),
      stop: vi.fn(),
      error: null,
      activeExecutions: []
    })

    render(<ChatContent topic={topic} />)

    const sendButton = await screen.findByRole('button', { name: 'send' })
    await act(async () => {
      fireEvent.click(sendButton)
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(streamOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          trigger: 'submit-message',
          topicId: 'topic-1',
          parentAnchorId: 'branch-a',
          userMessageParts: [{ type: 'text', text: 'hello' }]
        })
      )
    })
    expect(sendMessage).not.toHaveBeenCalled()
  })

  it('shows reported context only for the active live reply before history catches up', async () => {
    const pending = {
      ...createUiMessage('active', 'assistant'),
      metadata: { createdAt: '2026-01-01T00:00:01.000Z', modelId: 'provider::model', status: 'pending' }
    } as CherryUIMessage
    const live = {
      ...pending,
      metadata: { stats: { contextTokens: 42 } }
    } as CherryUIMessage
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [pending],
      siblingsMap: {},
      isLoading: false,
      isStale: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: pending.id,
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    mockLiveReplies.current = [{ ...live, id: 'sibling' }]
    composerRenderTracker.reset()
    const view = render(<ChatContent topic={topic} />)
    expect(screen.queryByRole('meter', { name: 'context usage' })).not.toBeInTheDocument()

    await composerRenderTracker.expectStableDuring('chat-placement-composer', () => {
      mockLiveReplies.current = [live]
      view.rerender(<ChatContent topic={topic} />)
      expect(screen.getByRole('meter', { name: 'context usage' })).toHaveAttribute('aria-valuenow', '42')

      mockLiveReplies.current = [{ ...live, metadata: { ...pending.metadata, stats: { contextTokens: 57 } } }]
      view.rerender(<ChatContent topic={topic} />)
      expect(screen.getByRole('meter', { name: 'context usage' })).toHaveAttribute('aria-valuenow', '57')

      mockLiveReplies.current = [{ ...live, metadata: { ...pending.metadata, stats: { contextTokens: 0 } } }]
      view.rerender(<ChatContent topic={topic} />)
      expect(screen.queryByRole('meter', { name: 'context usage' })).not.toBeInTheDocument()
      expect(screen.getByText('pending usage')).toBeInTheDocument()

      mockLiveReplies.current = [pending]
      view.rerender(<ChatContent topic={topic} />)
      expect(screen.queryByRole('meter', { name: 'context usage' })).not.toBeInTheDocument()
      expect(screen.getByText('pending usage')).toBeInTheDocument()

      mockLiveReplies.current = []
      view.rerender(<ChatContent topic={{ ...topic, name: 'Renamed Topic' }} />)
      expect(screen.queryByText('pending usage')).not.toBeInTheDocument()
    })
  })

  it('hides context usage while topic history is stale', () => {
    const activeAssistant = {
      ...createUiMessage('history-assistant', 'assistant'),
      metadata: {
        createdAt: '2026-01-01T00:00:01.000Z',
        modelId: 'provider::model-a',
        stats: { contextTokens: 42 }
      }
    } as CherryUIMessage
    const topicMessagesResult = {
      uiMessages: [activeAssistant],
      siblingsMap: {},
      isLoading: false,
      isStale: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: activeAssistant.id,
      rootId: 'root-1',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    }
    mockUseTopicMessages.mockReturnValue(topicMessagesResult)

    const view = render(<ChatContent topic={topic} />)

    expect(screen.getByRole('meter', { name: 'context usage' })).toBeInTheDocument()

    mockUseTopicMessages.mockReturnValue({ ...topicMessagesResult, isLoading: true, isStale: true })
    view.rerender(<ChatContent topic={topic} />)

    expect(screen.queryByRole('meter', { name: 'context usage' })).not.toBeInTheDocument()
  })

  it('suggests a subscription model to the composer while the latest reply failed at its provider', () => {
    const failedReply = {
      ...createUiMessage('history-assistant', 'assistant'),
      parts: [{ type: 'data-error', data: { message: 'Invalid API key', statusCode: 401 } }],
      metadata: { createdAt: '2026-01-01T00:00:01.000Z', modelId: 'openai::gpt-4o', status: 'error' }
    } as CherryUIMessage
    const topicMessagesResult = {
      uiMessages: [createUiMessage('history-user', 'user'), failedReply],
      siblingsMap: {},
      isLoading: false,
      isStale: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: failedReply.id,
      rootId: 'root-1',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    }
    mockUseTopicMessages.mockReturnValue(topicMessagesResult)

    const view = render(<ChatContent topic={topic} />)

    expect(screen.getByRole('status', { name: 'subscription suggestion' })).toBeInTheDocument()

    // Pages that still belong to the topic keep their messages while the topic is not ready yet.
    mockUseTopicMessages.mockReturnValue({
      ...topicMessagesResult,
      isLoading: true,
      isStale: true,
      pagesBelongToTopic: true
    })
    view.rerender(<ChatContent topic={topic} />)

    expect(screen.queryByRole('status', { name: 'subscription suggestion' })).not.toBeInTheDocument()
  })

  it('submits against the captured empty branch without patching it first and hides its empty bubble', async () => {
    const patchAwaitingInput = vi.fn().mockResolvedValue({
      id: 'awaiting-input-user',
      role: 'user',
      data: { parts: [{ type: 'text', text: 'hello' }] }
    })
    mockUseMutation.mockImplementation((method: string, path: string) => ({
      trigger:
        method === 'PATCH' && path === '/messages/:id'
          ? patchAwaitingInput
          : vi.fn(async () => ({ deleted: true, deletedIds: [] })),
      isLoading: false,
      error: undefined
    }))
    const awaitingInput = {
      id: 'awaiting-input-user',
      role: 'user',
      parts: [],
      metadata: {
        parentId: 'assistant-old',
        status: 'success',
        createdAt: '2026-01-01T00:00:02.000Z'
      }
    } as CherryUIMessage
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [
        createUiMessage('history-user', 'user'),
        createUiMessage('assistant-old', 'assistant'),
        awaitingInput
      ],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: awaitingInput.id,
      rootId: 'root-1',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    render(<ChatContent topic={topic} />)

    expect(screen.getByTestId('messages')).toHaveTextContent('history-user,assistant-old')
    expect(screen.getByTestId('messages')).not.toHaveTextContent(awaitingInput.id)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'send' }))
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(streamOpen).toHaveBeenCalledWith(
        expect.objectContaining({
          trigger: 'submit-message',
          parentAnchorId: awaitingInput.id,
          topicId: 'topic-1',
          targetMode: 'reserved-branch',
          userMessageParts: [{ type: 'text', text: 'hello' }]
        })
      )
      expect(patchAwaitingInput).not.toHaveBeenCalled()
    })
  })

  it('resend opens a regenerate stream and seeds reserved messages without waiting for stream terminal', async () => {
    const onBranchLiveStateChange = vi.fn()
    const historyUser = createUiMessage('history-user', 'user')
    const historyAssistant = {
      ...createUiMessage('history-assistant', 'assistant'),
      metadata: { parentId: 'history-user', createdAt: '2026-01-01T00:00:01.000Z' }
    } as CherryUIMessage
    const reservedAssistant = {
      id: 'reserved-assistant',
      role: 'assistant',
      parts: [],
      metadata: {
        createdAt: '2026-01-01T00:00:03.000Z',
        modelId: 'provider::model-a',
        parentId: 'history-user',
        status: 'pending'
      }
    } as CherryUIMessage
    const regenerate = vi.fn().mockResolvedValue(undefined)

    streamOpen.mockResolvedValueOnce({
      mode: 'started',
      reservedMessages: [reservedAssistant],
      activeExecutions: [{ executionId: 'provider::model-a', anchorMessageId: 'reserved-assistant' }]
    })
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [historyUser, historyAssistant],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'history-assistant',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate,
      stop: vi.fn(),
      error: null,
      status: 'ready',
      activeExecutions: []
    })

    render(<ChatContent topic={topic} onBranchLiveStateChange={onBranchLiveStateChange} />)

    await act(async () => {
      await mockChatWriteValue.current?.resend('history-user')
    })

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'history-user'
      })
    )
    expect(regenerate).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(onBranchLiveStateChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          activeNodeId: 'reserved-assistant',
          nodes: expect.arrayContaining([
            expect.objectContaining({ id: 'reserved-assistant', parentId: 'history-user', status: 'pending' })
          ])
        })
      )
    })
  })

  // Catches the empty-chat greeting replacing a broken uploaded avatar with a generic robot.
  it('greets with the saved emoji when the uploaded avatar fails to load', () => {
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: null,
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    const assistantContext = {
      assistant: {
        id: 'assistant-1',
        emoji: '🦊',
        avatarSrc: 'file:///missing-avatar.png',
        knowledgeBaseIds: [],
        settings: { enableWebSearch: false }
      }
    } as never

    render(<ChatContent topic={topic} assistantContext={assistantContext} />)

    const greeting = screen.getByTestId('conversation-greeting')
    fireEvent.error(greeting.querySelector('img')!)
    expect(within(greeting).getAllByText('🦊').length).toBeGreaterThan(0)
    expect(within(greeting).queryAllByText('🤖')).toHaveLength(0)
  })

  it('keeps the assistant profile accessible after the only reply is deleted', async () => {
    const user = userEvent.setup()
    const onOpenChange = vi.fn()
    const assistantContext = {
      assistant: { id: topic.assistantId, name: 'Fox', emoji: '🦊', settings: {} }
    } as NonNullable<Parameters<typeof ChatContent>[0]['assistantContext']>
    const view = () => (
      <RightPanelProvider
        scope={{}}
        capabilities={[
          {
            component: () => null,
            resolve: () => ({ id: 'profile', instanceKey: 'profile', title: 'Profile', readiness: 'ready' })
          }
        ]}
        onOpenChange={onOpenChange}>
        <ConversationTopBarPortalProvider>
          <ConversationTopBarPortalHost />
          <ChatContent topic={topic} assistantContext={assistantContext} />
        </ConversationTopBarPortalProvider>
      </RightPanelProvider>
    )
    const { rerender } = render(view())
    mockUseTopicMessages.mockReturnValue({
      ...mockUseTopicMessages(),
      uiMessages: [createUiMessage('history-user', 'user')],
      activeNodeId: 'history-user'
    })
    rerender(view())

    expect(screen.queryByText(getI18n().t('chat.home.welcome_title'))).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: getI18n().t('chat.profile_pane.open', { name: 'Fox' }) }))
    expect(onOpenChange).toHaveBeenCalledWith(true)
  })

  it('keeps the composer visible while topic history is loading', () => {
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('stale-user', 'user'), createUiMessage('stale-assistant', 'assistant')],
      siblingsMap: {},
      isLoading: true,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: null,
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    render(<ChatContent topic={topic} />)

    expect(screen.getByRole('button', { name: 'send' })).toBeDisabled()
  })

  it('renders only uiMessages in the list (execution overlay affects parts, not the list itself)', async () => {
    // Core architectural contract post-refactor: the rendered list is a
    // projection of `uiMessages` (DB truth). Overlay from an active
    // Execution overlay updates `partsByMessageId` but never adds entries
    // to the message list — any streaming bubble must already exist in
    // uiMessages as a pending placeholder (Main reserves before streaming).
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [
        createUiMessage('history-user', 'user'),
        createUiMessage('history-assistant', 'assistant'),
        createUiMessage('pending-placeholder', 'assistant') // reserved by Main
      ],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'branch-a',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate: vi.fn(),
      stop: vi.fn(),
      error: null,
      activeExecutions: [{ executionId: 'pending-placeholder', anchorMessageId: 'pending-placeholder' }] as never
    })

    render(<ChatContent topic={topic} />)

    // List reflects uiMessages exactly — no extra `live-*` entry appended.
    await waitFor(() => {
      expect(screen.getByTestId('messages')).toHaveTextContent('history-user,history-assistant,pending-placeholder')
    })
  })

  it('keeps Home history parts and live ids stable across execution overlay frames', async () => {
    const historyMessage = createUiMessage('history-assistant', 'assistant')
    const pendingMessage = {
      ...createUiMessage('pending-placeholder', 'assistant'),
      parts: [{ type: 'text', text: 'persisted seed' }],
      metadata: {
        createdAt: '2026-01-01T00:00:01.000Z',
        modelId: 'provider::model',
        status: 'pending'
      }
    } as CherryUIMessage
    const messages = [historyMessage, pendingMessage]
    const activeExecutions = [{ executionId: 'provider::model', anchorMessageId: pendingMessage.id }]
    const firstLiveAssistant = {
      ...pendingMessage,
      parts: [{ type: 'text', text: 'stream frame 1' }]
    } as CherryUIMessage

    mockUseTopicMessages.mockReturnValue({
      uiMessages: messages,
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: pendingMessage.id,
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate: vi.fn(),
      stop: vi.fn(),
      error: null,
      status: 'streaming',
      activeExecutions
    })
    mockLiveReplies.current = [firstLiveAssistant]

    const view = render(<ChatContent topic={topic} />)

    await waitFor(() => {
      expect(
        messagePartsAt(mockMessageListValue.current?.state.partsByMessageId, pendingMessage.id)?.[0]
      ).toMatchObject({
        text: 'stream frame 1'
      })
    })
    const firstStreamingLayers = mockMessageListValue.current.state.streamingLayers
    expect(firstStreamingLayers.historyPartsByMessageId[pendingMessage.id][0]).toMatchObject({
      text: 'persisted seed'
    })
    expect(firstStreamingLayers.liveMessageIds).toEqual([pendingMessage.id])

    const secondLiveAssistant = {
      ...pendingMessage,
      parts: [{ type: 'text', text: 'stream frame 2' }]
    } as CherryUIMessage
    mockLiveReplies.current = [secondLiveAssistant]
    view.rerender(<ChatContent topic={topic} />)

    await waitFor(() => {
      expect(
        messagePartsAt(mockMessageListValue.current?.state.partsByMessageId, pendingMessage.id)?.[0]
      ).toMatchObject({
        text: 'stream frame 2'
      })
    })
  })

  it('streams branch live state from reserved messages and live assistant snapshots before topic cache updates', async () => {
    const onBranchLiveStateChange = vi.fn()
    const reservedUser = {
      id: 'reserved-user',
      role: 'user',
      parts: [{ type: 'text', text: 'live prompt' }],
      metadata: {
        createdAt: '2026-01-01T00:00:01.000Z',
        parentId: 'branch-a',
        status: 'success'
      }
    } as CherryUIMessage
    const reservedAssistant = {
      id: 'reserved-assistant',
      role: 'assistant',
      parts: [],
      metadata: {
        createdAt: '2026-01-01T00:00:02.000Z',
        modelId: 'provider::model',
        parentId: 'reserved-user',
        status: 'pending'
      }
    } as CherryUIMessage
    const liveAssistant = {
      id: 'reserved-assistant',
      role: 'assistant',
      parts: [{ type: 'text', text: 'partial stream preview' }]
    } as CherryUIMessage

    streamOpen.mockResolvedValueOnce({
      mode: 'started',
      reservedMessages: [reservedUser, reservedAssistant],
      activeExecutions: [{ executionId: 'provider::model', anchorMessageId: 'reserved-assistant' }]
    })

    const view = render(<ChatContent topic={topic} onBranchLiveStateChange={onBranchLiveStateChange} />)

    await act(async () => {
      await capturedOnSend?.('live prompt', {
        userMessageParts: [{ type: 'text', text: 'live prompt' }]
      })
    })

    await waitFor(() => {
      expect(onBranchLiveStateChange).toHaveBeenCalledWith(
        expect.objectContaining({
          activeNodeId: 'reserved-assistant',
          nodes: expect.arrayContaining([
            expect.objectContaining({ id: 'reserved-user', preview: 'live prompt' }),
            expect.objectContaining({ id: 'reserved-assistant', status: 'pending' })
          ])
        })
      )
    })

    mockLiveReplies.current = [liveAssistant]
    view.rerender(<ChatContent topic={topic} onBranchLiveStateChange={onBranchLiveStateChange} />)

    await waitFor(() => {
      expect(onBranchLiveStateChange).toHaveBeenCalledWith(
        expect.objectContaining({
          nodes: expect.arrayContaining([
            expect.objectContaining({
              id: 'reserved-assistant',
              parentId: 'reserved-user',
              preview: 'partial stream preview',
              status: 'pending'
            })
          ])
        })
      )
    })
    expect(screen.getByTestId('messages')).toHaveTextContent('history-user,history-assistant')
  })

  it('clears branch live state when runtime live producers disappear', async () => {
    const onBranchLiveStateChange = vi.fn()
    const liveAssistant = {
      id: 'reserved-assistant',
      role: 'assistant',
      parts: [{ type: 'text', text: 'final stream text' }],
      metadata: {
        createdAt: '2026-01-01T00:00:02.000Z',
        modelId: 'provider::model',
        parentId: 'reserved-user',
        status: 'success'
      }
    } as CherryUIMessage

    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate: vi.fn(),
      stop: vi.fn(),
      error: null,
      status: 'ready',
      activeExecutions: [{ executionId: 'provider::model', anchorMessageId: 'reserved-assistant' }]
    })
    mockLiveReplies.current = [liveAssistant]

    const view = render(<ChatContent topic={topic} onBranchLiveStateChange={onBranchLiveStateChange} />)

    await waitFor(() => {
      expect(onBranchLiveStateChange).toHaveBeenCalledWith(
        expect.objectContaining({
          nodes: expect.arrayContaining([
            expect.objectContaining({
              id: 'reserved-assistant',
              preview: 'final stream text',
              status: 'pending'
            })
          ])
        })
      )
    })

    onBranchLiveStateChange.mockClear()
    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate: vi.fn(),
      stop: vi.fn(),
      error: null,
      status: 'ready',
      activeExecutions: []
    })
    mockLiveReplies.current = []

    view.rerender(<ChatContent topic={topic} onBranchLiveStateChange={onBranchLiveStateChange} />)

    await waitFor(() => {
      expect(onBranchLiveStateChange).toHaveBeenLastCalledWith(null)
    })
  })

  it('adds the forked user sibling to branch live state and advances the local send generation', async () => {
    const onBranchLiveStateChange = vi.fn()
    const editedParts = [{ type: 'text', text: 'edited branch prompt' } as CherryMessagePart]
    const historyUser = {
      ...createUiMessage('history-user', 'user'),
      metadata: { parentId: 'branch-a', createdAt: '2026-01-01T00:00:00.000Z' }
    } as CherryUIMessage
    const historyAssistant = {
      ...createUiMessage('history-assistant', 'assistant'),
      metadata: { parentId: 'history-user', status: 'success', createdAt: '2026-01-01T00:00:01.000Z' }
    } as CherryUIMessage
    const createSiblingTrigger = vi.fn().mockResolvedValue({
      id: 'forked-user',
      topicId: 'topic-1',
      parentId: 'branch-a',
      role: 'user',
      data: { parts: editedParts },
      searchableText: '',
      status: 'success',
      siblingsGroupId: 17,
      modelId: null,
      messageSnapshot: null,
      traceId: null,
      stats: null,
      createdAt: '2026-01-01T00:00:03.000Z',
      updatedAt: '2026-01-01T00:00:03.000Z'
    })
    const refresh = vi.fn().mockResolvedValue([
      historyUser,
      historyAssistant,
      {
        id: 'forked-user',
        role: 'user',
        parts: editedParts,
        metadata: {
          parentId: 'branch-a',
          siblingsGroupId: 17,
          status: 'success',
          createdAt: '2026-01-01T00:00:03.000Z'
        }
      } as CherryUIMessage
    ])
    const reservedAssistant = {
      id: 'forked-assistant',
      role: 'assistant',
      parts: [],
      metadata: {
        parentId: 'forked-user',
        modelId: 'forked-exec',
        status: 'pending',
        createdAt: '2026-01-01T00:00:04.000Z'
      }
    } as CherryUIMessage
    const regenerate = vi.fn().mockResolvedValue(undefined)
    streamOpen.mockResolvedValueOnce({
      mode: 'started',
      reservedMessages: [reservedAssistant]
    })

    mockUseMutation.mockImplementation((method: string, path: string) => ({
      trigger: method === 'POST' && path === '/messages/:id/siblings' ? createSiblingTrigger : vi.fn(),
      isLoading: false,
      error: undefined
    }))
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [historyUser, historyAssistant],
      siblingsMap: {},
      isLoading: false,
      refresh,
      activeNodeId: 'branch-a',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate,
      stop: vi.fn(),
      error: null,
      status: 'ready',
      activeExecutions: [
        {
          executionId: 'forked-exec',
          attemptId: 9,
          anchorMessageId: 'forked-assistant'
        }
      ] as never
    })

    render(<ChatContent topic={topic} onBranchLiveStateChange={onBranchLiveStateChange} />)

    await act(async () => {
      await mockChatWriteValue.current?.forkAndResend('history-user', editedParts)
    })

    expect(createSiblingTrigger).toHaveBeenCalledWith({
      params: { id: 'history-user' },
      body: { parts: editedParts }
    })
    expect(refresh).toHaveBeenCalled()
    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'forked-user'
      })
    )
    expect(regenerate).not.toHaveBeenCalled()
    await waitFor(() => {
      expect(onBranchLiveStateChange).toHaveBeenCalledWith(
        expect.objectContaining({
          activeNodeId: 'forked-assistant',
          nodes: expect.arrayContaining([
            expect.objectContaining({
              id: 'forked-user',
              parentId: 'branch-a',
              role: 'user',
              preview: 'edited branch prompt',
              status: 'success',
              siblingsGroupId: 17
            }),
            expect.objectContaining({
              id: 'forked-assistant',
              parentId: 'forked-user',
              role: 'assistant',
              status: 'pending'
            })
          ])
        })
      )
    })

    const finish = mockCompletion.mock.lastCall?.[2]
    expect(finish).toBeDefined()

    act(() => {
      finish!('forked-exec', {
        attemptId: 9,
        message: {
          id: 'forked-assistant',
          role: 'assistant',
          parts: [{ type: 'text', text: 'final answer' }] as CherryMessagePart[],
          metadata: { parentId: 'forked-user', status: 'success' }
        },
        isAbort: false,
        isError: false
      })
    })

    await waitFor(() => {
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(onBranchLiveStateChange).toHaveBeenLastCalledWith(null)
    })
  })

  it('preserves direct multi-model replies when resending an edited user message', async () => {
    const editedParts = [{ type: 'text', text: 'edited multi-model prompt' } as CherryMessagePart]
    const historyUser = {
      ...createUiMessage('history-user', 'user'),
      metadata: { parentId: 'branch-a', createdAt: '2026-01-01T00:00:00.000Z' }
    } as CherryUIMessage
    const firstModelReply = {
      ...createUiMessage('reply-model-a', 'assistant'),
      metadata: {
        parentId: 'history-user',
        modelId: 'provider-a::model-a',
        status: 'success',
        createdAt: '2026-01-01T00:00:01.000Z'
      }
    } as CherryUIMessage
    const secondModelReply = {
      ...createUiMessage('reply-model-b', 'assistant'),
      metadata: {
        parentId: 'history-user',
        modelId: 'legacy-model-b',
        messageSnapshot: {
          id: 'a1',
          name: 'A',
          emoji: '',
          model: { id: 'model-b', name: 'Model B', provider: 'provider-b' }
        },
        status: 'success',
        createdAt: '2026-01-01T00:00:02.000Z'
      }
    } as CherryUIMessage
    const followUpUser = {
      ...createUiMessage('follow-up-user', 'user'),
      metadata: { parentId: 'reply-model-a', createdAt: '2026-01-01T00:00:03.000Z' }
    } as CherryUIMessage
    const laterModelReply = {
      ...createUiMessage('later-reply-model-c', 'assistant'),
      metadata: {
        parentId: 'follow-up-user',
        modelId: 'provider-c::model-c',
        status: 'success',
        createdAt: '2026-01-01T00:00:04.000Z'
      }
    } as CherryUIMessage
    const createSiblingTrigger = vi.fn().mockResolvedValue({
      id: 'forked-user',
      topicId: 'topic-1',
      parentId: 'branch-a',
      role: 'user',
      data: { parts: editedParts },
      searchableText: '',
      status: 'success',
      siblingsGroupId: 19,
      modelId: null,
      messageSnapshot: null,
      traceId: null,
      stats: null,
      createdAt: '2026-01-01T00:00:05.000Z',
      updatedAt: '2026-01-01T00:00:05.000Z'
    })
    const refresh = vi.fn().mockResolvedValue([])

    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    mockUseMutation.mockImplementation((method: string, path: string) => ({
      trigger: method === 'POST' && path === '/messages/:id/siblings' ? createSiblingTrigger : vi.fn(),
      isLoading: false,
      error: undefined
    }))
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [historyUser, firstModelReply, secondModelReply, followUpUser, laterModelReply],
      siblingsMap: {},
      isLoading: false,
      refresh,
      activeNodeId: 'later-reply-model-c',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate: vi.fn(),
      stop: vi.fn(),
      error: null,
      status: 'ready',
      activeExecutions: []
    })

    render(<ChatContent topic={topic} />)

    await act(async () => {
      await mockChatWriteValue.current?.forkAndResend('history-user', editedParts)
    })

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'forked-user',
        mentionedModelIds: ['provider-a::model-a', 'provider-b::model-b']
      })
    )
  })

  it('preserves a single reply model when editing an assistant-less conversation', async () => {
    const editedParts = [{ type: 'text', text: 'edited single-model prompt' } as CherryMessagePart]
    const unlinkedTopic = { ...topic, assistantId: null }
    const historyUser = {
      ...createUiMessage('history-user', 'user'),
      metadata: { parentId: 'branch-a', createdAt: '2026-01-01T00:00:00.000Z' }
    } as CherryUIMessage
    const singleModelReply = {
      ...createUiMessage('reply-model-a', 'assistant'),
      metadata: {
        parentId: 'history-user',
        modelId: 'provider-a::model-a',
        status: 'success',
        createdAt: '2026-01-01T00:00:01.000Z'
      }
    } as CherryUIMessage
    const createSiblingTrigger = vi.fn().mockResolvedValue({
      id: 'forked-user',
      topicId: 'topic-1',
      parentId: 'branch-a',
      role: 'user',
      data: { parts: editedParts },
      searchableText: '',
      status: 'success',
      siblingsGroupId: 20,
      modelId: null,
      modelSnapshot: null,
      traceId: null,
      stats: null,
      createdAt: '2026-01-01T00:00:02.000Z',
      updatedAt: '2026-01-01T00:00:02.000Z'
    })

    streamOpen.mockResolvedValueOnce({ mode: 'started', reservedMessages: [] })
    mockUseMutation.mockImplementation((method: string, path: string) => ({
      trigger: method === 'POST' && path === '/messages/:id/siblings' ? createSiblingTrigger : vi.fn(),
      isLoading: false,
      error: undefined
    }))
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [historyUser, singleModelReply],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'reply-model-a',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate: vi.fn(),
      stop: vi.fn(),
      error: null,
      status: 'ready',
      activeExecutions: []
    })

    render(<ChatContent topic={unlinkedTopic} />)

    await act(async () => {
      await mockChatWriteValue.current?.forkAndResend('history-user', editedParts)
    })

    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'forked-user',
        mentionedModelIds: ['provider-a::model-a']
      })
    )
  })

  it('resends an edited root user message by creating a root sibling', async () => {
    const editedParts = [{ type: 'text', text: 'edited root prompt' } as CherryMessagePart]
    const createSiblingTrigger = vi.fn().mockResolvedValue({
      id: 'forked-root-user',
      topicId: 'topic-1',
      parentId: null,
      role: 'user',
      data: { parts: editedParts },
      searchableText: '',
      status: 'success',
      siblingsGroupId: 23,
      modelId: null,
      messageSnapshot: null,
      traceId: null,
      stats: null,
      createdAt: '2026-01-01T00:00:03.000Z',
      updatedAt: '2026-01-01T00:00:03.000Z'
    })
    const regenerate = vi.fn().mockResolvedValue(undefined)
    const rootUser = {
      ...createUiMessage('root-user', 'user'),
      metadata: { parentId: null, createdAt: '2026-01-01T00:00:00.000Z' }
    } as CherryUIMessage
    const rootAssistant = {
      ...createUiMessage('root-assistant', 'assistant'),
      metadata: {
        parentId: 'root-user',
        modelId: 'provider::root-model',
        status: 'success',
        createdAt: '2026-01-01T00:00:01.000Z'
      }
    } as CherryUIMessage

    const refresh = vi.fn().mockResolvedValue([
      rootUser,
      rootAssistant,
      {
        id: 'forked-root-user',
        role: 'user',
        parts: editedParts,
        metadata: {
          parentId: null,
          siblingsGroupId: 23,
          status: 'success',
          createdAt: '2026-01-01T00:00:03.000Z'
        }
      } as CherryUIMessage
    ])
    streamOpen.mockResolvedValueOnce({
      mode: 'started',
      reservedMessages: [
        {
          id: 'forked-root-assistant',
          role: 'assistant',
          parts: [],
          metadata: {
            parentId: 'forked-root-user',
            modelId: 'provider::root-model',
            status: 'pending',
            createdAt: '2026-01-01T00:00:04.000Z'
          }
        } as CherryUIMessage
      ]
    })

    mockUseMutation.mockImplementation((method: string, path: string) => ({
      trigger: method === 'POST' && path === '/messages/:id/siblings' ? createSiblingTrigger : vi.fn(),
      isLoading: false,
      error: undefined
    }))
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [rootUser, rootAssistant],
      siblingsMap: {},
      isLoading: false,
      refresh,
      activeNodeId: 'root-assistant',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate,
      stop: vi.fn(),
      error: null,
      status: 'ready',
      activeExecutions: []
    })

    render(<ChatContent topic={topic} />)

    await act(async () => {
      await mockChatWriteValue.current?.forkAndResend('root-user', editedParts)
    })

    expect(createSiblingTrigger).toHaveBeenCalledWith({
      params: { id: 'root-user' },
      body: { parts: editedParts }
    })
    expect(refresh).toHaveBeenCalled()
    expect(streamOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: 'regenerate-message',
        topicId: 'topic-1',
        parentAnchorId: 'forked-root-user'
      })
    )
    expect(streamOpen.mock.calls.at(-1)?.[0]).not.toHaveProperty('mentionedModelIds')
    expect(regenerate).not.toHaveBeenCalled()
  })

  it('clears branch live state after all multi-model executions finish in the same tick', async () => {
    const onBranchLiveStateChange = vi.fn()
    const reservedUser = {
      id: 'reserved-user',
      role: 'user',
      parts: [{ type: 'text', text: 'multi prompt' }],
      metadata: {
        createdAt: '2026-01-01T00:00:01.000Z',
        parentId: 'branch-a',
        status: 'success'
      }
    } as CherryUIMessage
    const reservedAssistantA = {
      id: 'reserved-assistant-a',
      role: 'assistant',
      parts: [],
      metadata: {
        createdAt: '2026-01-01T00:00:02.000Z',
        modelId: 'provider::model-a',
        parentId: 'reserved-user',
        siblingsGroupId: 8,
        status: 'pending'
      }
    } as CherryUIMessage
    const reservedAssistantB = {
      id: 'reserved-assistant-b',
      role: 'assistant',
      parts: [],
      metadata: {
        createdAt: '2026-01-01T00:00:03.000Z',
        modelId: 'provider::model-b',
        parentId: 'reserved-user',
        siblingsGroupId: 8,
        status: 'pending'
      }
    } as CherryUIMessage

    streamOpen.mockResolvedValueOnce({
      mode: 'started',
      reservedMessages: [reservedUser, reservedAssistantA, reservedAssistantB],
      activeExecutions: [
        {
          executionId: 'provider::model-a',
          attemptId: 1,
          anchorMessageId: 'reserved-assistant-a'
        },
        {
          executionId: 'provider::model-b',
          attemptId: 2,
          anchorMessageId: 'reserved-assistant-b'
        }
      ]
    })
    const refresh = vi.fn().mockResolvedValue([])
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('history-user', 'user'), createUiMessage('history-assistant', 'assistant')],
      siblingsMap: {},
      isLoading: false,
      refresh,
      activeNodeId: 'branch-a',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    render(<ChatContent topic={topic} onBranchLiveStateChange={onBranchLiveStateChange} />)

    await act(async () => {
      await capturedOnSend?.('multi prompt', {
        userMessageParts: [{ type: 'text', text: 'multi prompt' }]
      })
    })

    await waitFor(() => {
      expect(onBranchLiveStateChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          nodes: expect.arrayContaining([
            expect.objectContaining({ id: 'reserved-assistant-a', status: 'pending' }),
            expect.objectContaining({ id: 'reserved-assistant-b', status: 'pending' })
          ])
        })
      )
    })

    const finish = mockCompletion.mock.lastCall?.[2]
    expect(finish).toBeDefined()
    refresh.mockClear()

    act(() => {
      finish!('provider::model-a', {
        attemptId: 1,
        message: { ...reservedAssistantA, parts: [{ type: 'text', text: 'model a final' }] as CherryMessagePart[] },
        isAbort: false,
        isError: false
      })
    })

    await waitFor(() => {
      expect(onBranchLiveStateChange).not.toHaveBeenLastCalledWith(null)
    })

    act(() => {
      finish!('provider::model-b', {
        attemptId: 2,
        message: { ...reservedAssistantB, parts: [{ type: 'text', text: 'model b final' }] as CherryMessagePart[] },
        isAbort: false,
        isError: false
      })
    })

    await waitFor(() => {
      expect(onBranchLiveStateChange).toHaveBeenLastCalledWith(null)
    })
  })

  it('regenerate within multi-model group keeps sibling bubbles in the list', async () => {
    // Core bug this refactor addresses. Four siblings share the same
    // parent user; one (gemini) is being regenerated (status=pending,
    // new DB placeholder). The other three (kimi, claude, original gemini)
    // stay SUCCESS. The list must contain all four.
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [
        createUiMessage('u-1', 'user'),
        createUiMessage('gemini-old', 'assistant'),
        createUiMessage('kimi', 'assistant'),
        createUiMessage('claude', 'assistant'),
        createUiMessage('gemini-new-pending', 'assistant')
      ],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'gemini-new-pending'
    })
    mockUseChatWithHistory.mockReturnValue({
      sendMessage: vi.fn(),
      regenerate: vi.fn(),
      stop: vi.fn(),
      error: null,
      activeExecutions: [{ executionId: 'gemini-new-pending', anchorMessageId: 'gemini-new-pending' }] as never
    })

    render(<ChatContent topic={topic} />)

    await waitFor(() => {
      expect(screen.getByTestId('messages')).toHaveTextContent('u-1,gemini-old,kimi,claude,gemini-new-pending')
    })
  })

  it.each([false, true])(
    'scrolls to the end after history settles for a missing anchor or explicit end (%s)',
    async (explicit) => {
      const scrollToBottom = vi.fn()
      const onLocateMessageHandled = vi.fn()
      const history = {
        uiMessages: [createUiMessage('latest', 'assistant')],
        siblingsMap: {},
        isLoading: true,
        isStale: true,
        refresh: vi.fn().mockResolvedValue([]),
        activeNodeId: 'latest',
        loadOlder: vi.fn(),
        hasOlder: false,
        mutate: vi.fn()
      }
      mockUseTopicMessages.mockReturnValue(history)
      const props = {
        topic,
        locateMessageId: explicit ? undefined : 'deleted-anchor',
        locateToEnd: explicit,
        onLocateMessageHandled
      }
      const view = render(<ChatContent {...props} />)
      await act(async () => {
        mockMessageListValue.current.actions.bindRuntime({ scrollToBottom })
      })
      expect(onLocateMessageHandled).not.toHaveBeenCalled()
      mockUseTopicMessages.mockReturnValue({ ...history, isLoading: false, isStale: false })
      view.rerender(<ChatContent {...props} />)
      await waitFor(() => expect(scrollToBottom).toHaveBeenCalledOnce())
      expect(onLocateMessageHandled).toHaveBeenCalledOnce()
      expect(history.loadOlder).not.toHaveBeenCalled()
    }
  )

  it('keeps pending locate requests while target history is still loading', () => {
    const loadOlder = vi.fn()
    const onLocateMessageHandled = vi.fn()
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('history-user', 'user')],
      pathMessages: [],
      siblingsMap: {},
      isLoading: true,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'branch-a',
      loadOlder,
      hasOlder: true,
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    render(
      <ChatContent topic={topic} locateMessageId="target-message" onLocateMessageHandled={onLocateMessageHandled} />
    )

    expect(loadOlder).not.toHaveBeenCalled()
    expect(onLocateMessageHandled).not.toHaveBeenCalled()
    expect(mockEventEmit).not.toHaveBeenCalled()
  })

  it('loads older history for pending locate and clears it only after the target appears', async () => {
    const loadOlder = vi.fn()
    const onLocateMessageHandled = vi.fn()
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('history-user', 'user')],
      pathMessages: [],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'branch-a',
      loadOlder,
      hasOlder: true,
      mutate: vi.fn().mockResolvedValue(undefined)
    })

    const { rerender } = render(
      <ChatContent topic={topic} locateMessageId="target-message" onLocateMessageHandled={onLocateMessageHandled} />
    )

    await waitFor(() => expect(loadOlder).toHaveBeenCalledTimes(1))
    expect(onLocateMessageHandled).not.toHaveBeenCalled()

    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('history-user', 'user'), createUiMessage('target-message', 'assistant')],
      siblingsMap: {},
      isLoading: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'target-message',
      loadOlder,
      hasOlder: false,
      mutate: vi.fn().mockResolvedValue(undefined)
    })
    rerender(
      <ChatContent topic={topic} locateMessageId="target-message" onLocateMessageHandled={onLocateMessageHandled} />
    )

    // Waiting another frame here lets the initial scroll restoration overwrite the requested target.
    expect(mockEventEmit).toHaveBeenCalledWith('LOCATE_MESSAGE:target-message', true)
    expect(onLocateMessageHandled).toHaveBeenCalledTimes(1)
  })

  it('keeps up to 3 recent topics mounted in Activity slots and evicts the least-recently-used topic on the 4th', () => {
    const makeTopic = (id: string) => ({
      ...topic,
      id
    })

    mockUseTopicMessages.mockImplementation((topicId?: string) => ({
      uiMessages: [createUiMessage(`msg-${topicId ?? 'unknown'}`, 'assistant')],
      siblingsMap: {},
      isLoading: false,
      isStale: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: `msg-${topicId ?? 'unknown'}`,
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn()
    }))

    const view = render(<ChatContent topic={makeTopic('topic-a')} />)
    const getRenderedMessageIds = () =>
      Array.from(view.container.querySelectorAll('[data-testid="messages"]')).map((node) => ({
        text: node.textContent,
        hidden: (node as HTMLElement).style.display === 'none'
      }))

    expect(getRenderedMessageIds()).toEqual([{ text: 'msg-topic-a', hidden: false }])

    view.rerender(<ChatContent topic={makeTopic('topic-b')} />)
    expect(getRenderedMessageIds()).toEqual([
      { text: 'msg-topic-a', hidden: true },
      { text: 'msg-topic-b', hidden: false }
    ])

    // Switch back to topic-a to promote it as MRU; sibling DOM order must remain stable
    view.rerender(<ChatContent topic={makeTopic('topic-a')} />)
    expect(getRenderedMessageIds()).toEqual([
      { text: 'msg-topic-a', hidden: false },
      { text: 'msg-topic-b', hidden: true }
    ])

    view.rerender(<ChatContent topic={makeTopic('topic-c')} />)
    expect(getRenderedMessageIds()).toEqual([
      { text: 'msg-topic-a', hidden: true },
      { text: 'msg-topic-b', hidden: true },
      { text: 'msg-topic-c', hidden: false }
    ])

    // 4th distinct topic evicts LRU (topic-b) while preserving topic-a and topic-c
    view.rerender(<ChatContent topic={makeTopic('topic-d')} />)
    expect(getRenderedMessageIds()).toEqual([
      { text: 'msg-topic-a', hidden: true },
      { text: 'msg-topic-c', hidden: true },
      { text: 'msg-topic-d', hidden: false }
    ])
  })

  it('preserves warm slot messages while pagesBelongToTopic is false and updates live during background revalidation', () => {
    const makeTopic = (id: string) => ({ ...topic, id })

    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('msg-a-1', 'assistant')],
      siblingsMap: {},
      isLoading: false,
      isStale: false,
      pagesBelongToTopic: true,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'msg-a-1',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn()
    })
    const view = render(<ChatContent topic={makeTopic('topic-a')} />)

    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('msg-b-1', 'assistant')],
      siblingsMap: {},
      isLoading: false,
      isStale: false,
      pagesBelongToTopic: true,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'msg-b-1',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn()
    })
    view.rerender(<ChatContent topic={makeTopic('topic-b')} />)

    // Pass 1 on revisit: SWR still exposes topic-b's pages (`pagesBelongToTopic: false`).
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('msg-b-1', 'assistant')],
      siblingsMap: {},
      isLoading: true,
      isStale: true,
      pagesBelongToTopic: false,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'msg-b-1',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn()
    })
    view.rerender(<ChatContent topic={makeTopic('topic-a')} />)

    const getVisibleMessagesText = () =>
      Array.from(view.container.querySelectorAll<HTMLElement>('[data-testid="messages"]'))
        .filter((node) => node.style.display !== 'none')
        .map((node) => node.textContent)
    expect(getVisibleMessagesText()).toEqual(['msg-a-1'])

    // Background SQLite revalidation (`isStale: true`, `pagesBelongToTopic: true`) must render live updates.
    mockUseTopicMessages.mockReturnValue({
      uiMessages: [createUiMessage('msg-a-1', 'assistant'), createUiMessage('msg-a-2', 'assistant')],
      siblingsMap: {},
      isLoading: false,
      isStale: true,
      pagesBelongToTopic: true,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: 'msg-a-2',
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn()
    })
    view.rerender(<ChatContent topic={makeTopic('topic-a')} />)
    expect(getVisibleMessagesText()).toEqual(['msg-a-1,msg-a-2'])
  })

  it('evicts a warm inactive topic slot when /topics emits a membership deletion', async () => {
    const makeTopic = (id: string) => ({ ...topic, id })
    mockUseTopicMessages.mockImplementation((topicId?: string) => ({
      uiMessages: [createUiMessage(`msg-${topicId ?? 'unknown'}`, 'assistant')],
      siblingsMap: {},
      isLoading: false,
      isStale: false,
      pagesBelongToTopic: true,
      refresh: vi.fn().mockResolvedValue([]),
      activeNodeId: `msg-${topicId ?? 'unknown'}`,
      loadOlder: vi.fn(),
      hasOlder: false,
      mutate: vi.fn()
    }))

    const view = render(<ChatContent topic={makeTopic('topic-a')} />)
    view.rerender(<ChatContent topic={makeTopic('topic-b')} />)
    expect(view.container.querySelectorAll('[data-testid="messages"]')).toHaveLength(2)

    mockDataApiService.get.mockImplementation(async (path: string) => {
      if (path === '/topics/topic-a') {
        throw DataApiErrorFactory.notFound('Topic', 'topic-a')
      }
      return { id: 'topic-b' } as never
    })

    const topicsListener = mockUseDataChange.mock.calls.findLast(([endpoint]) => endpoint === '/topics')?.[1]
    expect(topicsListener).toBeDefined()
    await act(async () => {
      topicsListener?.([{ endpoint: '/topics', kind: 'membership' }])
    })

    await waitFor(() => {
      const slots = Array.from(view.container.querySelectorAll<HTMLElement>('[data-testid="messages"]'))
      expect(slots.map((node) => node.textContent)).toEqual(['msg-topic-b'])
    })
  })
})
