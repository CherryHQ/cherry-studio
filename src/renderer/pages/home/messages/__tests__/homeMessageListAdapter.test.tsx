vi.mock('@renderer/components/cherryCloud/CherryCloudModelSelector', async () => {
  const selector = await import('@renderer/components/ModelSelector')
  return {
    CherryCloudModelSelector: selector.ModelSelector
  }
})

import { mockUseMutation } from '@test-mocks/renderer/useDataApi'
import { act, render, waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { type ReactNode, useEffect } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MessageListProviderValue, MessageListRuntime } from '@renderer/components/chat/messages/types'
import type * as MessageListItemUtils from '@renderer/components/chat/messages/utils/messageListItem'
import enUs from '@renderer/i18n/locales/en-us.json'
import zhCn from '@renderer/i18n/locales/zh-cn.json'
import type * as ErrorUtils from '@renderer/utils/error'
import { isAbortError } from '@renderer/utils/error'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import type { TranslateLanguage } from '@shared/data/types/translate'

const translationMock = vi.hoisted(() => ({ t: (key: string) => key }))
const translateFn = vi.hoisted(() => (key: string) => translationMock.t(key))

const eventMocks = vi.hoisted(() => ({
  emit: vi.fn(),
  on: vi.fn(() => vi.fn())
}))

const exportActionsMock = vi.hoisted(() => ({
  saveTextFile: vi.fn(),
  saveImage: vi.fn()
}))

const leafCapabilitiesMock = vi.hoisted(() => ({
  copyImage: vi.fn(),
  openExternalUrl: vi.fn()
}))

const routeState = vi.hoisted(() => ({
  enabled: false,
  present: true,
  presentationEnabled: true,
  canOpen: true,
  accepted: true,
  owner: true,
  maximized: false
}))
const routeActions = vi.hoisted(() => ({
  canOpen: vi.fn(() => routeState.canOpen),
  isPresentationEnabled: vi.fn(() => routeState.presentationEnabled),
  tryOpen: vi.fn(() => routeState.accepted),
  minimize: vi.fn()
}))
const useOptionalRightPanelStateMock = vi.hoisted(() =>
  vi.fn(() =>
    routeState.present
      ? {
          presentationEnabled: routeState.presentationEnabled,
          maximized: routeState.maximized,
          isActive: () => false
        }
      : undefined
  )
)
const runtimeState = vi.hoisted(() => ({
  resource: {} as { sourceUrl?: string; ready?: boolean; guest?: object | null } | undefined
}))
const runtimeMock = vi.hoisted(() => ({
  openPage: vi.fn(() => (routeState.owner ? 'page-1' : undefined)),
  ensure: vi.fn(),
  get: vi.fn(() => (routeState.owner ? runtimeState.resource : undefined)),
  requestNavigation: vi.fn(() => true)
}))
vi.mock('@renderer/components/chat/panes/Shell', () => ({
  useOptionalRightPanelActions: () => (routeState.present ? routeActions : undefined),
  useOptionalRightPanelState: useOptionalRightPanelStateMock
}))
vi.mock('@renderer/services/AgentBrowserRuntimeService', () => ({ topicBrowserRuntimeService: runtimeMock }))

const chatWriteMock = vi.hoisted(() => ({
  canStartNewContext: true,
  editMessage: vi.fn(),
  regenerate: vi.fn(async () => undefined),
  setActiveNode: vi.fn(),
  startNewContext: vi.fn()
}))

const messageEditingMock = vi.hoisted(() => ({
  editingMessageId: null as string | null,
  editingMessage: null as { message: { id: string; topicId: string } } | null,
  startEditing: vi.fn()
}))

const commandHandlerMock = vi.hoisted(() => vi.fn())
const modelSelectorMock = vi.hoisted(() => ({
  props: [] as any[]
}))
const translationLanguagesMock = vi.hoisted(() => ({
  languages: [] as TranslateLanguage[] | undefined
}))
const { refetchTranslationLanguagesMock, useLanguagesMock } = vi.hoisted(() => {
  const refetchTranslationLanguagesMock = vi.fn(async () => undefined)
  return {
    refetchTranslationLanguagesMock,
    useLanguagesMock: vi.fn(() => ({
      languages: translationLanguagesMock.languages,
      getLabel: vi.fn(() => ''),
      status: 'ready' as const,
      refetch: refetchTranslationLanguagesMock
    }))
  }
})
const errorActionsMock = vi.hoisted(() => ({}))
const useMessageErrorActionsMock = vi.hoisted(() =>
  vi.fn<(options?: unknown) => Record<string, never>>(() => errorActionsMock)
)
const headerCapabilitiesMock = vi.hoisted(() => ({ userProfile: undefined }))
const messageListRenderConfigMock = vi.hoisted(() => ({
  renderConfig: {
    fontSize: 14,
    multiModelMessageStyle: 'horizontal',
    narrowMode: false,
    showMessageOutline: false
  },
  updateRenderConfig: vi.fn()
}))
const messageSelectionControllerMock = vi.hoisted(() => ({
  actions: {},
  selection: {
    isMultiSelectMode: false,
    selectedMessageIds: []
  }
}))
const messageUiStateCacheMock = vi.hoisted(() => ({
  getMessageUiState: vi.fn(() => ({})),
  updateMessageUiState: vi.fn()
}))
const navigateMock = vi.hoisted(() => vi.fn())
const openRouteMock = vi.hoisted(() => vi.fn())
const getMessageActivityStateMock = vi.hoisted(() =>
  vi.fn(() => ({
    isProcessing: false,
    isStreamTarget: false,
    isApprovalAnchor: false,
    isActiveTurnProcessing: false,
    isStreamLive: false
  }))
)
const messageActivityStoreMock = vi.hoisted(() => ({
  getSnapshot: vi.fn(() => ({
    isProcessing: false,
    isStreamTarget: false,
    isApprovalAnchor: false,
    isActiveTurnProcessing: false,
    isStreamLive: false
  })),
  subscribe: vi.fn(() => vi.fn())
}))

vi.mock('@data/DataApiService', () => ({
  dataApiService: {
    get: vi.fn(),
    patch: vi.fn()
  }
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => {
    if (key === 'app.browser.open_chat_links_in_right_panel') return [routeState.enabled, vi.fn()]
    if (key === 'chat.message.navigation_mode') return ['anchor', vi.fn()]
    if (key === 'chat.input.translate.target_language') return ['en-us', vi.fn()]
    if (key === 'chat.input.translate.show_confirm') return [false, vi.fn()]
    return [undefined, vi.fn()]
  }
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn(),
      info: vi.fn(),
      warn: vi.fn()
    })
  }
}))

vi.mock('@renderer/components/chat/messages/blocks/MessagePartsContext', () => ({
  resolvePartFromParts: vi.fn(() => undefined)
}))

const actualMessageListItemMock = vi.hoisted(() => ({
  toMessageListItem: null as unknown as (
    message: CherryUIMessage,
    ctx: { topicId: string; assistantId?: string }
  ) => MessageListItem
}))

vi.mock('@renderer/components/chat/messages/utils/messageListItem', async (importOriginal) => {
  const actual = await importOriginal<typeof MessageListItemUtils>()
  actualMessageListItemMock.toMessageListItem = actual.toMessageListItem
  return {
    ...actual,
    toMessageListItem: vi.fn((message) => message)
  }
})

vi.mock('@renderer/components/ModelSelector', () => ({
  ModelSelector: (props: { trigger: ReactNode }) => {
    modelSelectorMock.props.push(props)
    return <>{props.trigger}</>
  }
}))

vi.mock('@renderer/components/chat/editing/MessageEditingContext', () => ({
  useMessageEditing: () => messageEditingMock
}))

vi.mock('@renderer/hooks/chat/ChatWriteContext', () => ({
  useChatWrite: () => chatWriteMock
}))

vi.mock('@renderer/hooks/command', () => ({
  useCommandHandler: commandHandlerMock
}))

vi.mock('@renderer/services/mainWindowNavigation', () => ({
  openRoute: openRouteMock
}))

vi.mock('@renderer/hooks/translate', () => ({
  useLanguages: useLanguagesMock
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageActivityState', () => ({
  useMessageActivityState: () => ({
    getMessageActivityState: getMessageActivityStateMock,
    store: messageActivityStoreMock
  })
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageErrorActions', () => ({
  useMessageErrorActions: useMessageErrorActionsMock
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageExportActions', () => ({
  useMessageExportActions: () => exportActionsMock
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageHeaderCapabilities', () => ({
  useMessageHeaderCapabilities: () => headerCapabilitiesMock
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageLeafCapabilities', () => ({
  useMessageLeafCapabilities: () => leafCapabilitiesMock
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageListRenderConfig', () => ({
  useMessageListRenderConfig: () => messageListRenderConfigMock
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageMenuConfig', () => ({
  useMessageMenuConfig: () => ({})
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageSelectionController', () => ({
  useMessageSelectionController: () => messageSelectionControllerMock
}))

vi.mock('@renderer/components/chat/messages/hooks/useMessageUiStateCache', () => ({
  useMessageUiStateCache: () => messageUiStateCacheMock
}))

vi.mock('@renderer/components/chat/messages/messageListProviderBuilder', () => ({
  pickMessageHeaderActions: vi.fn(() => ({})),
  pickMessageLeafActions: vi.fn(() => ({})),
  pickMessageLeafState: vi.fn(() => ({}))
}))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: {
    COPY_TOPIC_IMAGE: 'COPY_TOPIC_IMAGE',
    EDIT_MESSAGE: 'EDIT_MESSAGE',
    EXPORT_TOPIC_IMAGE: 'EXPORT_TOPIC_IMAGE',
    FOCUS_CHAT_COMPOSER: 'FOCUS_CHAT_COMPOSER',
    LOCATE_MESSAGE: 'LOCATE_MESSAGE',
    SEND_MESSAGE: 'SEND_MESSAGE'
  },
  EventEmitter: eventMocks
}))

vi.mock('@renderer/utils/translate/translateInputText', () => ({
  translateInputText: vi.fn()
}))

vi.mock('@renderer/utils/translate/translateText', () => ({
  translateText: vi.fn()
}))

vi.mock('@renderer/utils/error', async (importOriginal) => ({
  ...(await importOriginal<typeof ErrorUtils>()),
  isAbortError: vi.fn(() => false)
}))

vi.mock('@renderer/utils/file', () => ({
  filterSupportedFiles: vi.fn((files) => files)
}))

vi.mock('@renderer/utils/markdown', () => ({
  updateCodeBlock: vi.fn((content) => content)
}))

vi.mock('@renderer/utils/message/composerTokens', () => ({
  getComposerTextFromParts: vi.fn(() => '')
}))

vi.mock('@shared/utils/model', () => ({
  isNonChatModel: vi.fn(
    (model: { capabilities?: readonly unknown[] }) =>
      model.capabilities?.some((capability) => capability === 'embedding' || capability === 'rerank') ?? false
  ),
  isVisionModel: vi.fn(() => false)
}))

vi.mock('@tanstack/react-router', () => ({
  useNavigate: () => navigateMock
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: translateFn
  })
}))

import { dataApiService } from '@data/DataApiService'
import { resolvePartFromParts } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import type { MessageListItem } from '@renderer/components/chat/messages/types'
import { toMessageListItem as mockedToMessageListItem } from '@renderer/components/chat/messages/utils/messageListItem'
import { toast } from '@renderer/services/toast'
import type { Topic } from '@renderer/types/topic'
import { updateCodeBlock } from '@renderer/utils/markdown'
import { translateText } from '@renderer/utils/translate'

import { useHomeMessageListProviderValue } from '../homeMessageListAdapter'
import {
  clearPendingTopicImageActionsForTest,
  consumePendingTopicImageActions,
  requestTopicImageAction
} from '../topicImageActionBus'

const createTopic = (id: string): Topic => ({
  id,
  assistantId: 'assistant-1',
  name: `Topic ${id}`,
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  messages: []
})

function MessageListAdapterHarness({
  imageActionConsumer,
  streamingLayers,
  messages = [],
  onBindRuntime,
  onStartBranchDraft,
  addGeneratedImageToComposer,
  onValue,
  partsByMessageId = {},
  topic
}: {
  imageActionConsumer?: 'capture'
  streamingLayers?: MessageListProviderValue['state']['streamingLayers']
  messages?: CherryUIMessage[]
  onBindRuntime?: MessageListProviderValue['actions']['bindRuntime']
  onStartBranchDraft?: MessageListProviderValue['actions']['startMessageBranch']
  addGeneratedImageToComposer?: MessageListProviderValue['actions']['addGeneratedImageToComposer']
  onValue?: (value: MessageListProviderValue) => void
  partsByMessageId?: Record<string, CherryMessagePart[]>
  topic: Topic
}) {
  const value = useHomeMessageListProviderValue({
    topic,
    assistant: { id: 'assistant-1', name: 'Assistant', emoji: '🤖' } as any,
    messages,
    partsByMessageId,
    streamingLayers,
    imageActionConsumer,
    onBindRuntime,
    onStartBranchDraft,
    addGeneratedImageToComposer
  })

  useEffect(() => {
    onValue?.(value)
  }, [onValue, value])

  return null
}

describe('useHomeMessageListProviderValue topic image actions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    translationMock.t = (key: string) => key
    runtimeState.resource = {}
    Object.assign(routeState, {
      enabled: false,
      present: true,
      presentationEnabled: true,
      canOpen: true,
      accepted: true,
      owner: true,
      maximized: false
    })
    useOptionalRightPanelStateMock.mockClear()
    runtimeMock.openPage.mockClear()
    chatWriteMock.canStartNewContext = true
    messageEditingMock.editingMessageId = null
    messageEditingMock.editingMessage = null
    modelSelectorMock.props = []
    translationLanguagesMock.languages = []
    clearPendingTopicImageActionsForTest()
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        file: {
          select: vi.fn()
        },
        mcp: {
          abortTool: vi.fn()
        }
      }
    })
  })

  it('routes eligible Chat links via openPage docked and delegates all declined activations once', () => {
    Object.assign(routeState, {
      enabled: true,
      present: true,
      presentationEnabled: true,
      canOpen: true,
      accepted: true,
      owner: true,
      maximized: true
    })
    let value: MessageListProviderValue | undefined
    const onValue = (next: MessageListProviderValue) => {
      value = next
    }
    const view = render(<MessageListAdapterHarness topic={createTopic('topic-a')} onValue={onValue} />)
    const url = 'https://example.com/page'
    act(() => {
      void value?.actions.openExternalUrl?.(url)
    })
    expect(runtimeMock.openPage).toHaveBeenCalledExactlyOnceWith('topic-a', url)
    expect(runtimeMock.ensure).not.toHaveBeenCalled()
    expect(runtimeMock.requestNavigation).not.toHaveBeenCalled()
    expect(routeActions.tryOpen).toHaveBeenCalledExactlyOnceWith('browser', { userInitiated: true, dock: true })
    expect(routeActions.minimize).not.toHaveBeenCalled()
    expect(leafCapabilitiesMock.openExternalUrl).not.toHaveBeenCalled()

    const fallback = (target: string, options?: { preserveDefaultRouting?: boolean }) => {
      leafCapabilitiesMock.openExternalUrl.mockClear()
      act(() => {
        void value?.actions.openExternalUrl?.(target, options)
      })
      expect(leafCapabilitiesMock.openExternalUrl).toHaveBeenCalledExactlyOnceWith(target)
    }
    for (const target of ['mailto:a@example.com', '#anchor', '/app/chat', 'http://file/attachment']) fallback(target)
    fallback(url, { preserveDefaultRouting: true })
    for (const change of [
      { enabled: false },
      { present: false },
      { presentationEnabled: false },
      { canOpen: false },
      { owner: false },
      { accepted: false }
    ]) {
      Object.assign(
        routeState,
        { enabled: true, present: true, presentationEnabled: true, canOpen: true, owner: true, accepted: true },
        change
      )
      routeActions.tryOpen.mockClear()
      view.rerender(<MessageListAdapterHarness topic={createTopic('topic-a')} onValue={onValue} />)
      fallback(url)
      if ('owner' in change) {
        expect(routeActions.tryOpen).not.toHaveBeenCalled()
      }
    }
    Object.assign(routeState, {
      enabled: true,
      present: true,
      presentationEnabled: true,
      canOpen: true,
      owner: true,
      accepted: true
    })
    view.rerender(
      <MessageListAdapterHarness topic={createTopic('topic-a')} imageActionConsumer="capture" onValue={onValue} />
    )
    fallback(url)
    routeState.enabled = false
  })

  it('keeps actions stable across panel state changes without adding a RightPanelStateContext subscription', () => {
    const topic = createTopic('topic-a')
    const trigger = vi.fn()
    let value: MessageListProviderValue | undefined
    const onValue = (next: MessageListProviderValue) => {
      value = next
    }

    mockUseMutation.withImplementation(
      () => ({
        trigger,
        isLoading: false,
        error: undefined
      }),
      () => {
        // useProfilePaneToggle() already makes one pre-existing useOptionalRightPanelState() call per render.
        routeState.enabled = false
        const view = render(<MessageListAdapterHarness topic={topic} onValue={onValue} />)
        expect(useOptionalRightPanelStateMock).toHaveBeenCalledTimes(1)
        const disabledActions = value?.actions

        useOptionalRightPanelStateMock.mockClear()
        routeState.presentationEnabled = false
        routeState.maximized = true
        view.rerender(<MessageListAdapterHarness topic={topic} onValue={onValue} />)
        expect(useOptionalRightPanelStateMock).toHaveBeenCalledTimes(1)
        expect(value?.actions).toBe(disabledActions)

        useOptionalRightPanelStateMock.mockClear()
        routeState.enabled = true
        routeState.presentationEnabled = true
        routeState.maximized = false
        view.rerender(<MessageListAdapterHarness topic={topic} onValue={onValue} />)
        expect(useOptionalRightPanelStateMock).toHaveBeenCalledTimes(1)
        const enabledActions = value?.actions

        useOptionalRightPanelStateMock.mockClear()
        routeState.presentationEnabled = false
        routeState.maximized = true
        view.rerender(<MessageListAdapterHarness topic={topic} onValue={onValue} />)
        expect(useOptionalRightPanelStateMock).toHaveBeenCalledTimes(1)
        expect(value?.actions).toBe(enabledActions)
      }
    )
  })

  it('exposes generated image reference actions only to normal message interactions', () => {
    const addGeneratedImageToComposer = vi.fn()
    let value: MessageListProviderValue | undefined
    const onValue = (nextValue: MessageListProviderValue) => (value = nextValue)
    const { rerender } = render(
      <MessageListAdapterHarness
        addGeneratedImageToComposer={addGeneratedImageToComposer}
        topic={createTopic('topic-a')}
        onValue={onValue}
      />
    )

    expect(value?.actions.addGeneratedImageToComposer).toBe(addGeneratedImageToComposer)

    rerender(
      <MessageListAdapterHarness
        imageActionConsumer="capture"
        addGeneratedImageToComposer={addGeneratedImageToComposer}
        topic={createTopic('topic-a')}
        onValue={onValue}
      />
    )

    expect(value?.actions.addGeneratedImageToComposer).toBeUndefined()
  })

  it('exposes the language load status and retries through the shared refetch', () => {
    let value: MessageListProviderValue | undefined

    render(<MessageListAdapterHarness topic={createTopic('topic-a')} onValue={(nextValue) => (value = nextValue)} />)

    expect(value?.state.translationLanguagesStatus).toBe('ready')

    act(() => value?.actions.retryTranslationLanguages?.())

    expect(refetchTranslationLanguagesMock).toHaveBeenCalledOnce()
  })

  it('opens navigation entries in an application tab', () => {
    let value: MessageListProviderValue | undefined

    render(<MessageListAdapterHarness topic={createTopic('topic-a')} onValue={(nextValue) => (value = nextValue)} />)

    act(() => void value?.actions.navigateToRoute?.({ path: '/app/paintings', query: { source: 'assistant' } }))

    expect(openRouteMock).toHaveBeenCalledWith('/app/paintings', { source: 'assistant' })
  })

  it('diagnoses the message model without falling back to the current selection', () => {
    render(<MessageListAdapterHarness topic={createTopic('topic-a')} />)
    const options = useMessageErrorActionsMock.mock.calls.at(-1)?.[0] as {
      getDoctorSubject: (message: MessageListItem) => unknown
    }
    expect(
      options.getDoctorSubject({
        id: 'm1',
        role: 'assistant',
        topicId: 'topic-a',
        createdAt: '',
        status: 'error',
        modelId: 'openai::historical-model'
      })
    ).toEqual({ kind: 'chat', providerId: 'openai', modelId: 'historical-model' })
    expect(
      options.getDoctorSubject({ id: 'm2', role: 'assistant', topicId: 'topic-a', createdAt: '', status: 'error' })
    ).toBeUndefined()
  })

  const retryUserMessage = {
    id: 'message-user',
    role: 'user',
    parts: [{ type: 'text', text: 'prompt' }]
  } as unknown as CherryUIMessage

  it('retries a failed reply with its recorded model instead of the composer selection', async () => {
    let value: MessageListProviderValue | undefined
    const failedMessage = {
      id: 'message-a',
      role: 'assistant',
      topicId: 'topic-a',
      parentId: 'message-user',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'error',
      modelId: 'openai::historical-model',
      recordedModelId: 'openai::historical-model',
      parts: [{ type: 'data-error', data: { message: 'failed' } }]
    } as unknown as CherryUIMessage
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        messages={[retryUserMessage, failedMessage]}
        partsByMessageId={{ 'message-a': [{ type: 'data-error', data: { message: 'failed' } }] as any }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await act(async () => value?.actions.retryFailedMessage?.('message-a'))

    expect(chatWriteMock.regenerate).toHaveBeenCalledWith('message-a', { modelId: 'openai::historical-model' })
  })

  it('falls back to plain regenerate when the failed reply has no recorded model', async () => {
    let value: MessageListProviderValue | undefined
    const failedMessage = {
      id: 'message-b',
      role: 'assistant',
      topicId: 'topic-a',
      parentId: 'message-user',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'error',
      parts: []
    } as unknown as CherryUIMessage
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        messages={[retryUserMessage, failedMessage]}
        partsByMessageId={{ 'message-b': [] }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await act(async () => value?.actions.retryFailedMessage?.('message-b'))

    expect(chatWriteMock.regenerate).toHaveBeenCalledWith('message-b')
    expect(chatWriteMock.regenerate).not.toHaveBeenCalledWith('message-b', expect.anything())
  })

  it('prefers the persisted row model over a diverging snapshot model when retrying', async () => {
    let value: MessageListProviderValue | undefined
    const failedMessage = {
      id: 'message-c',
      role: 'assistant',
      topicId: 'topic-a',
      parentId: 'message-user',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'error',
      modelId: 'openai::row-model',
      recordedModelId: 'openai::row-model',
      model: { id: 'snapshot-model', name: 'Snapshot Model', provider: 'anthropic' },
      parts: []
    } as unknown as CherryUIMessage
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        messages={[retryUserMessage, failedMessage]}
        partsByMessageId={{ 'message-c': [] }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await act(async () => value?.actions.retryFailedMessage?.('message-c'))

    expect(chatWriteMock.regenerate).toHaveBeenCalledWith('message-c', { modelId: 'openai::row-model' })
  })

  it('coalesces concurrent retries of the same message into one dispatch', async () => {
    let finishRetry: (() => void) | undefined
    chatWriteMock.regenerate.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finishRetry = () => resolve(undefined)
        })
    )
    let value: MessageListProviderValue | undefined
    const failedMessage = {
      id: 'message-d',
      role: 'assistant',
      topicId: 'topic-a',
      parentId: 'message-user',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'error',
      modelId: 'openai::historical-model',
      recordedModelId: 'openai::historical-model',
      parts: []
    } as unknown as CherryUIMessage
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        messages={[retryUserMessage, failedMessage]}
        partsByMessageId={{ 'message-d': [] }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    const first = value?.actions.retryFailedMessage?.('message-d')
    const second = value?.actions.retryFailedMessage?.('message-d')
    await second

    expect(chatWriteMock.regenerate).toHaveBeenCalledOnce()

    finishRetry?.()
    await first

    await act(async () => value?.actions.retryFailedMessage?.('message-d'))
    expect(chatWriteMock.regenerate).toHaveBeenCalledTimes(2)
  })

  it('falls back to plain regenerate when only a snapshot-reconstructed model id exists', async () => {
    let value: MessageListProviderValue | undefined
    // The row lost its model foreign key (model deleted, then re-added): display modelId is
    // reconstructed from the frozen snapshot, but there is no persisted recordedModelId, so
    // forcing that id would fail Main's exact check and silently branch instead of retrying.
    const failedMessage = {
      id: 'message-e',
      role: 'assistant',
      topicId: 'topic-a',
      parentId: 'message-user',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'error',
      modelId: 'openai::historical-model',
      model: { id: 'historical-model', name: 'Historical Model', provider: 'openai' },
      parts: []
    } as unknown as CherryUIMessage
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        messages={[retryUserMessage, failedMessage]}
        partsByMessageId={{ 'message-e': [] }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await act(async () => value?.actions.retryFailedMessage?.('message-e'))

    expect(chatWriteMock.regenerate).toHaveBeenCalledWith('message-e')
    expect(chatWriteMock.regenerate).not.toHaveBeenCalledWith('message-e', expect.anything())
  })

  it('falls back to plain regenerate for a paused partial reply so a model switch preserves it', async () => {
    let value: MessageListProviderValue | undefined
    const pausedMessage = {
      id: 'message-f',
      role: 'assistant',
      topicId: 'topic-a',
      parentId: 'message-user',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'paused',
      modelId: 'openai::model-a',
      recordedModelId: 'openai::model-a',
      parts: [{ type: 'text', text: 'Partial answer' }]
    } as unknown as CherryUIMessage
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        messages={[retryUserMessage, pausedMessage]}
        partsByMessageId={{ 'message-f': [{ type: 'text', text: 'Partial answer' }] as any }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await act(async () => value?.actions.retryFailedMessage?.('message-f'))

    expect(chatWriteMock.regenerate).toHaveBeenCalledWith('message-f')
    expect(chatWriteMock.regenerate).not.toHaveBeenCalledWith('message-f', expect.anything())
  })

  it('falls back to plain regenerate for an error reply with partial output so a model switch preserves it', async () => {
    let value: MessageListProviderValue | undefined
    const failedMessage = {
      id: 'message-g',
      role: 'assistant',
      topicId: 'topic-a',
      parentId: 'message-user',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'error',
      modelId: 'openai::model-a',
      recordedModelId: 'openai::model-a',
      parts: [{ type: 'text', text: 'Partial answer' }]
    } as unknown as CherryUIMessage
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        messages={[retryUserMessage, failedMessage]}
        partsByMessageId={{
          'message-g': [
            { type: 'text', text: 'Partial answer' },
            { type: 'data-error', data: { message: 'failed' } }
          ] as any
        }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await act(async () => value?.actions.retryFailedMessage?.('message-g'))

    expect(chatWriteMock.regenerate).toHaveBeenCalledWith('message-g')
    expect(chatWriteMock.regenerate).not.toHaveBeenCalledWith('message-g', expect.anything())
  })

  it('falls back to plain regenerate when the original prompt is gone', async () => {
    let value: MessageListProviderValue | undefined
    // The user prompt was deleted and the reply reparented to the previous assistant reply:
    // Main necessarily rejects an in-place retry whose anchor is not a user message.
    const previousAssistant = {
      id: 'message-prev',
      role: 'assistant',
      topicId: 'topic-a',
      parentId: 'message-earlier-user',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      parts: [{ type: 'text', text: 'Earlier answer' }]
    } as unknown as CherryUIMessage
    const failedMessage = {
      id: 'message-h',
      role: 'assistant',
      topicId: 'topic-a',
      parentId: 'message-prev',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'error',
      modelId: 'openai::historical-model',
      recordedModelId: 'openai::historical-model',
      parts: []
    } as unknown as CherryUIMessage
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        messages={[previousAssistant, failedMessage]}
        partsByMessageId={{ 'message-h': [] }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await act(async () => value?.actions.retryFailedMessage?.('message-h'))

    expect(chatWriteMock.regenerate).toHaveBeenCalledWith('message-h')
    expect(chatWriteMock.regenerate).not.toHaveBeenCalledWith('message-h', expect.anything())
  })

  it('retries through the production message projection (metadata.modelId, not a cast fixture)', async () => {
    let value: MessageListProviderValue | undefined
    const projectedToMessageListItem = vi.mocked(mockedToMessageListItem)
    projectedToMessageListItem.mockImplementation(actualMessageListItemMock.toMessageListItem)
    try {
      const userMessage = {
        id: 'message-user',
        role: 'user',
        parts: [{ type: 'text', text: 'prompt' }],
        metadata: { status: 'success', parentId: null, createdAt: '2026-01-01T00:00:00.000Z' }
      } as unknown as CherryUIMessage
      const failedMessage = {
        id: 'message-projected',
        role: 'assistant',
        parts: [{ type: 'data-error', data: { message: 'failed' } }],
        metadata: {
          status: 'error',
          parentId: 'message-user',
          modelId: 'openai::historical-model',
          createdAt: '2026-01-01T00:00:00.000Z'
        }
      } as unknown as CherryUIMessage
      render(
        <MessageListAdapterHarness
          topic={createTopic('topic-a')}
          messages={[userMessage, failedMessage]}
          partsByMessageId={{ 'message-projected': [{ type: 'data-error', data: { message: 'failed' } }] as any }}
          onValue={(nextValue) => (value = nextValue)}
        />
      )

      await act(async () => value?.actions.retryFailedMessage?.('message-projected'))

      expect(chatWriteMock.regenerate).toHaveBeenCalledWith('message-projected', {
        modelId: 'openai::historical-model'
      })
    } finally {
      projectedToMessageListItem.mockImplementation(((message: unknown) => message) as any)
    }
  })

  it('rejects pending requests for its topic when unmounted before runtime binding', async () => {
    const requestA = requestTopicImageAction('export', createTopic('topic-a'))
    const requestB = requestTopicImageAction('export', createTopic('topic-b'))
    requestA.promise.catch(() => undefined)
    requestB.promise.catch(() => undefined)

    const view = render(<MessageListAdapterHarness topic={createTopic('topic-a')} />)

    view.unmount()

    expect(consumePendingTopicImageActions('topic-a')).toEqual([])
    await expect(requestA.promise).rejects.toThrow('Topic image export was cancelled')
    expect(consumePendingTopicImageActions('topic-b')).toEqual([
      expect.objectContaining({ id: requestB.id, topic: expect.objectContaining({ id: 'topic-b' }) })
    ])
  })

  it.each(['embedding', 'rerank'])('filters %s models from the regenerate model picker', (capability) => {
    let value: MessageListProviderValue | undefined
    render(<MessageListAdapterHarness topic={createTopic('topic-a')} onValue={(nextValue) => (value = nextValue)} />)

    render(
      <>
        {value?.actions.renderRegenerateModelPicker?.({
          message: { id: 'message-a' } as any,
          messageParts: [],
          trigger: <button type="button">pick model</button>,
          onOpenChange: vi.fn()
        })}
      </>
    )

    const filter = modelSelectorMock.props.at(-1)?.filter
    expect(filter?.({ capabilities: [capability] })).toBe(false)
    expect(filter?.({ capabilities: [] })).toBe(true)
  })

  it('capture consumer consumes pending topic image requests without binding visible image events', async () => {
    const request = requestTopicImageAction('copy', createTopic('topic-a'), { emit: false })
    let value: MessageListProviderValue | undefined
    render(
      <MessageListAdapterHarness
        imageActionConsumer="capture"
        topic={createTopic('topic-a')}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    const runtime: MessageListRuntime = {
      copyTopicImage: vi.fn().mockResolvedValue(undefined),
      exportTopicImage: vi.fn(),
      locateMessage: vi.fn(),
      scrollToBottom: vi.fn()
    }

    value?.actions.bindRuntime?.(runtime)

    await expect(request.promise).resolves.toBeUndefined()
    expect(runtime.copyTopicImage).toHaveBeenCalledTimes(1)

    expect(eventMocks.on).not.toHaveBeenCalledWith('COPY_TOPIC_IMAGE', expect.any(Function))
    expect(eventMocks.on).not.toHaveBeenCalledWith('EXPORT_TOPIC_IMAGE', expect.any(Function))
    expect(value?.actions.getMessageDeleteAvailability).toBeUndefined()
    expect(value?.actions.deleteMessage).toBeUndefined()
    expect(consumePendingTopicImageActions('topic-a')).toEqual([])
  })

  it('routes the clear-context divider action through ChatWrite and restores composer focus', async () => {
    chatWriteMock.startNewContext.mockResolvedValueOnce(undefined)
    let value: MessageListProviderValue | undefined
    render(<MessageListAdapterHarness topic={createTopic('topic-a')} onValue={(nextValue) => (value = nextValue)} />)

    value?.actions.startNewContext?.()

    await waitFor(() => expect(chatWriteMock.startNewContext).toHaveBeenCalledOnce())
    expect(eventMocks.emit).toHaveBeenCalledWith('FOCUS_CHAT_COMPOSER', { topicId: 'topic-a' })
  })

  it('does not expose the clear-context divider action while ChatWrite is unavailable', () => {
    chatWriteMock.canStartNewContext = false
    let value: MessageListProviderValue | undefined

    render(<MessageListAdapterHarness topic={createTopic('topic-a')} onValue={(nextValue) => (value = nextValue)} />)

    expect(value?.actions.startNewContext).toBeUndefined()
  })

  it('does not expose the clear-context divider action while editing the current topic', () => {
    messageEditingMock.editingMessageId = 'message-a'
    messageEditingMock.editingMessage = { message: { id: 'message-a', topicId: 'topic-a' } }
    let value: MessageListProviderValue | undefined

    render(<MessageListAdapterHarness topic={createTopic('topic-a')} onValue={(nextValue) => (value = nextValue)} />)

    expect(value?.actions.startNewContext).toBeUndefined()
  })

  it('capture consumer does not bind message-level global listeners', () => {
    let value: MessageListProviderValue | undefined
    render(
      <MessageListAdapterHarness
        imageActionConsumer="capture"
        topic={createTopic('topic-a')}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    value?.actions.bindMessageRuntime?.('message-a', {
      locateMessage: vi.fn(),
      startEditing: vi.fn()
    })
    value?.actions.bindMessageGroupRuntime?.(['message-a'], {
      locateMessage: vi.fn()
    })

    expect(eventMocks.on).not.toHaveBeenCalledWith('LOCATE_MESSAGE:message-a', expect.any(Function))
    expect(eventMocks.on).not.toHaveBeenCalledWith('EDIT_MESSAGE', expect.any(Function))
  })

  it('saves code block edits through chat write', async () => {
    const textPart = {
      type: 'text',
      text: '```ts\nconst value = "old"\n```'
    } as CherryMessagePart
    const updatedText = '```ts\nconst value = "new"\n```'
    const updatedPart = {
      ...textPart,
      text: updatedText
    } as CherryMessagePart
    const partsByMessageId = {
      'message-1': [textPart]
    }
    let value: MessageListProviderValue | undefined

    vi.mocked(resolvePartFromParts).mockReturnValue({
      index: 0,
      messageId: 'message-1',
      part: textPart
    })
    vi.mocked(updateCodeBlock).mockReturnValue(updatedText)

    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        partsByMessageId={partsByMessageId}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await waitFor(() => expect(value).toBeDefined())
    await value?.actions.saveCodeBlock?.({
      msgBlockId: 'block-1',
      originalContent: 'const value = "old"',
      newContent: 'const value = "new"'
    })

    expect(chatWriteMock.editMessage).toHaveBeenCalledWith('message-1', [updatedPart])
    expect(dataApiService.patch).not.toHaveBeenCalled()
    expect(toast.success).toHaveBeenCalledWith('code_block.edit.save.success')
  })

  it('starts message branches through the injected branch draft handler', async () => {
    const onStartBranchDraft = vi.fn().mockResolvedValue(undefined)
    let value: MessageListProviderValue | undefined

    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        onStartBranchDraft={onStartBranchDraft}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await waitFor(() => expect(value).toBeDefined())
    await value?.actions.startMessageBranch?.('assistant-old')

    expect(onStartBranchDraft).toHaveBeenCalledWith('assistant-old')
    expect(chatWriteMock.setActiveNode).not.toHaveBeenCalled()
  })

  it('copies a message path into a new topic through the topic duplicate endpoint', async () => {
    const copyBranchToNewTopicTrigger = vi.fn().mockResolvedValue(createTopic('copied-topic'))
    let value: MessageListProviderValue | undefined

    await mockUseMutation.withImplementation(
      () => ({
        trigger: copyBranchToNewTopicTrigger,
        isLoading: false,
        error: undefined
      }),
      async () => {
        render(
          <MessageListAdapterHarness topic={createTopic('topic-a')} onValue={(nextValue) => (value = nextValue)} />
        )

        await waitFor(() => expect(value).toBeDefined())
        await value?.actions.copyBranchToNewTopic?.('assistant-old')
      }
    )

    expect(copyBranchToNewTopicTrigger).toHaveBeenCalledWith({
      params: { id: 'topic-a' },
      body: { nodeId: 'assistant-old' }
    })
  })

  it.each([
    ['en-us', enUs],
    ['zh-cn', zhCn]
  ] as const)('localizes the unavailable translation model prompt in %s', async (language, catalog) => {
    const i18n = createInstance()
    await i18n.init({
      lng: language,
      resources: { [language]: { translation: catalog } },
      keySeparator: false,
      lowerCaseLng: true
    })
    translationMock.t = (key: string) => i18n.t(key)
    vi.mocked(translateText).mockRejectedValueOnce(new Error('translate.error.not_configured'))
    let value: MessageListProviderValue | undefined
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        partsByMessageId={{ 'message-1': [{ type: 'text', text: 'reply' }] }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await act(async () => {
      await value?.actions.translateMessage?.('message-1', { langCode: 'en-us' } as TranslateLanguage, 'reply')
    })

    expect(toast.error).toHaveBeenCalledWith(
      `${catalog['translate.error.failed']}: ${catalog['translate.error.not_configured']}`
    )
  })

  it('preserves ordinary translation failure details', async () => {
    vi.mocked(translateText).mockRejectedValueOnce(new Error('Provider unavailable'))
    let value: MessageListProviderValue | undefined
    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        partsByMessageId={{ 'message-1': [{ type: 'text', text: 'reply' }] }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await act(async () => {
      await value?.actions.translateMessage?.('message-1', { langCode: 'en-us' } as TranslateLanguage, 'reply')
    })

    expect(toast.error).toHaveBeenCalledWith('translate.error.failed: Provider unavailable')
  })

  it('keeps a message translation active until its final update is persisted', async () => {
    let finishPersistingTranslation: (() => void) | undefined
    let value: MessageListProviderValue | undefined
    const persistTranslationPromise = new Promise<void>((resolve) => {
      finishPersistingTranslation = resolve
    })
    chatWriteMock.editMessage.mockResolvedValueOnce(undefined).mockReturnValueOnce(persistTranslationPromise)
    vi.mocked(translateText).mockImplementationOnce(async (_text, _language, onResponse) => {
      onResponse?.('translated reply', true)
      return 'translated reply'
    })

    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        partsByMessageId={{ 'message-1': [{ type: 'text', text: 'reply' }] as CherryMessagePart[] }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await waitFor(() => expect(value).toBeDefined())

    let translateAction: Promise<void> | undefined
    act(() => {
      translateAction = value?.actions.translateMessage?.(
        'message-1',
        { langCode: 'en-us' } as any,
        'reply'
      ) as Promise<void>
    })

    await waitFor(() => expect(value?.state.isMessageTranslating?.('message-1')).toBe(true))
    await waitFor(() => expect(chatWriteMock.editMessage).toHaveBeenCalledTimes(2))
    expect(value?.state.isMessageTranslating?.('message-1')).toBe(true)

    await act(async () => {
      finishPersistingTranslation?.()
      await translateAction
    })

    await waitFor(() => expect(value?.state.isMessageTranslating?.('message-1')).toBe(false))
  })

  it.each(['', 'Partial translation'])(
    'stops inline translation with output %j before the query refreshes',
    async (partial) => {
      const sourcePart: CherryMessagePart = { type: 'text', text: 'Original reply' }
      let value: MessageListProviderValue | undefined
      vi.mocked(isAbortError).mockReturnValueOnce(true)
      vi.mocked(translateText).mockImplementationOnce(
        async (_text, _language, onResponse, signal) =>
          new Promise<string>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true })
            if (partial) onResponse?.(partial, false)
          })
      )

      render(
        <MessageListAdapterHarness
          topic={createTopic('topic-a')}
          partsByMessageId={{ 'message-1': [sourcePart] }}
          onValue={(nextValue) => (value = nextValue)}
        />
      )

      let translating: void | Promise<void>
      act(() => {
        translating = value?.actions.translateMessage?.(
          'message-1',
          { langCode: 'en-us' } as TranslateLanguage,
          'Original reply'
        )
      })
      await waitFor(() => expect(translateText).toHaveBeenCalled())

      await act(async () => {
        await value?.actions.abortMessageTranslation?.('message-1')
        await translating
      })

      const expected = partial
        ? [sourcePart, { type: 'data-translation', data: { content: partial, targetLanguage: 'en-us' } }]
        : [sourcePart]
      expect(chatWriteMock.editMessage).toHaveBeenLastCalledWith('message-1', expected)
      expect(value?.state.isMessageTranslating?.('message-1')).toBe(false)
    }
  )

  it('reports a failure without writing when the edited code block cannot be located', async () => {
    const textPart = {
      type: 'text',
      text: '```ts\nconst value = "old"\n```'
    } as CherryMessagePart
    let value: MessageListProviderValue | undefined

    vi.mocked(resolvePartFromParts).mockReturnValue({
      index: 0,
      messageId: 'message-1',
      part: textPart
    })
    vi.mocked(updateCodeBlock).mockReturnValue(null)

    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        partsByMessageId={{ 'message-1': [textPart] }}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await waitFor(() => expect(value).toBeDefined())
    await value?.actions.saveCodeBlock?.({
      msgBlockId: 'block-1',
      originalContent: 'const value = "missing"',
      newContent: 'const value = "new"'
    })

    expect(chatWriteMock.editMessage).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('code_block.edit.save.failed.label')
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('shows an error when saving code block edits through chat write fails', async () => {
    const textPart = {
      type: 'text',
      text: '```ts\nconst value = "old"\n```'
    } as CherryMessagePart
    const partsByMessageId = {
      'message-1': [textPart]
    }
    let value: MessageListProviderValue | undefined

    vi.mocked(resolvePartFromParts).mockReturnValue({
      index: 0,
      messageId: 'message-1',
      part: textPart
    })
    vi.mocked(updateCodeBlock).mockReturnValue('```ts\nconst value = "new"\n```')
    chatWriteMock.editMessage.mockRejectedValueOnce(new Error('edit failed'))

    render(
      <MessageListAdapterHarness
        topic={createTopic('topic-a')}
        partsByMessageId={partsByMessageId}
        onValue={(nextValue) => (value = nextValue)}
      />
    )

    await waitFor(() => expect(value).toBeDefined())
    await value?.actions.saveCodeBlock?.({
      msgBlockId: 'block-1',
      originalContent: 'const value = "old"',
      newContent: 'const value = "new"'
    })

    expect(chatWriteMock.editMessage).toHaveBeenCalledWith('message-1', [
      {
        ...textPart,
        text: '```ts\nconst value = "new"\n```'
      }
    ])
    expect(dataApiService.patch).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledWith('code_block.edit.save.failed.label: edit failed')
    expect(toast.success).not.toHaveBeenCalled()
  })
})
