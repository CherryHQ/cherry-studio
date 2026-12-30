import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryUi from '@cherrystudio/ui'
import { TabIdContext } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { getCachedMessageUiState, updateCachedMessageUiState } from '@renderer/services/messageUiStateCache'
import { PartOverrides } from '@renderer/utils/message/messagePartRows'
import type { MultiModelMessageStyle } from '@shared/data/preference/preferenceTypes'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'
import { createScheduledRunReportPart } from '@shared/data/types/uiParts'

import type MessageHeaderComponent from '../frame/MessageHeader'
import type MessageMenuBarComponent from '../frame/MessageMenuBar'
import type * as ScrollOwnershipContextModule from '../list/ScrollOwnershipContext'
import { ScheduledRunNavigationContext } from '../ScheduledRunNavigationContext'
import type { MessageGroupRuntime, MessageListItem } from '../types'

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof CherryUi>()
  return {
    ...actual,
    PopoverContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>
  }
})
vi.mock('@renderer/components/SelectionContextMenu', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>
}))

const mocks = vi.hoisted(() => ({
  editMessage: vi.fn(),
  editMessageBlocks: vi.fn(),
  resendUserMessageWithEdit: vi.fn(),
  scrollIntoView: vi.fn(),
  scrollByWheel: vi.fn(() => false),
  setTimeoutTimer: vi.fn(),
  settings: vi.fn().mockReturnValue({
    multiModelMessageStyle: 'horizontal',
    gridColumns: 2,
    gridPopoverTrigger: 'click',
    messageFont: 'system',
    fontSize: 14,
    messageStyle: 'plain',
    showMessageOutline: false
  }),
  EventEmitter: {
    on: vi.fn(() => vi.fn()),
    off: vi.fn(),
    emit: vi.fn()
  },
  MessageGroupMenuBar: vi.fn(() => <div className="group-menu-bar">menu</div>),
  HorizontalScrollContainer: vi.fn(({ children }: { children: ReactNode }) => <div>{children}</div>),
  MessageContent: vi.fn(({ messageId, parts }: { messageId: string; parts: CherryMessagePart[] }) => (
    <div
      data-testid="message-parts-content"
      data-message-id={messageId}
      data-part-text={parts.find((part) => part.type === 'text')?.text ?? ''}
      data-tool-outputs={JSON.stringify(
        parts.filter((part) => part.type === 'dynamic-tool').map((part) => part.output)
      )}
      style={{ minHeight: 600 }}>
      Long message content
    </div>
  )),
  MessageErrorBoundary: vi.fn(({ children }: { children: ReactNode }) => <>{children}</>),
  MessageHeader: vi.fn(
    ({
      message,
      contentSlot,
      footerSlot,
      showHeader = true,
      showAuthor = true,
      showModelIdentity
    }: ComponentProps<typeof MessageHeaderComponent>) => (
      <div className="message-header">
        {showHeader && showAuthor && <div data-testid="message-author" />}
        {showHeader && showModelIdentity && <div data-testid="message-model" />}
        {showHeader && message.delivery && (
          <div data-testid="message-sender">{message.delivery.senderSnapshot?.agentName}</div>
        )}
        <div className="message-body-column">
          {contentSlot && <div className="message-body-content">{contentSlot}</div>}
          {footerSlot && <div className="message-footer-slot">{footerSlot}</div>}
        </div>
      </div>
    )
  ),
  MessageMenuBar: vi.fn((props: ComponentProps<typeof MessageMenuBarComponent>) => (
    <div className="message-menubar" data-message-id={props.message.id}>
      menubar
      {props.showTime && <span data-testid="message-footer-time" />}
      {props.aiDisclaimer && <span>{props.aiDisclaimer}</span>}
    </div>
  )),
  MessageOutline: vi.fn(() => null),
  messageListActions: vi.fn(),
  messageListSelection: vi.fn(),
  messageListEditingId: vi.fn(),
  messageListUiSelectors: vi.fn()
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn()
    })
  }
}))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: () => {
    throw new Error('MessageGroup should consume provider renderConfig instead of usePreference')
  }
}))

vi.mock('@renderer/components/HorizontalScrollContainer', () => ({
  default: mocks.HorizontalScrollContainer
}))

vi.mock('@renderer/utils/style', () => {
  const flattenClassNames = (value: unknown): string[] => {
    if (!value) return []
    if (typeof value === 'string') return [value]
    if (Array.isArray(value)) return value.flatMap(flattenClassNames)
    if (typeof value === 'object') {
      return Object.entries(value as Record<string, boolean>)
        .filter(([, enabled]) => enabled)
        .map(([className]) => className)
    }
    return []
  }

  return {
    classNames: (...values: unknown[]) => flattenClassNames(values).join(' '),
    cn: (...values: unknown[]) => flattenClassNames(values).join(' ')
  }
})

vi.mock('@renderer/utils/naming', () => ({
  isEmoji: () => false
}))

vi.mock('@renderer/hooks/useAssistant', () => ({
  useAssistant: () => ({
    assistant: null,
    setModel: vi.fn()
  })
}))

vi.mock('@renderer/hooks/useMessageOperations', () => ({
  useMessageOperations: () => ({
    editMessage: mocks.editMessage,
    editMessageBlocks: mocks.editMessageBlocks,
    resendUserMessageWithEdit: mocks.resendUserMessageWithEdit
  })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModel: () => null
}))

vi.mock('@renderer/hooks/useTimer', () => ({
  useTimer: () => ({
    setTimeoutTimer: mocks.setTimeoutTimer
  })
}))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: {
    LOCATE_MESSAGE: 'locate-message',
    EDIT_MESSAGE: 'edit-message'
  },
  EventEmitter: mocks.EventEmitter
}))

vi.mock('@renderer/services/TokenService', () => ({
  estimateMessageUsage: vi.fn().mockResolvedValue(0)
}))

vi.mock('@renderer/utils/dom', () => ({
  scrollIntoView: mocks.scrollIntoView
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

vi.mock('../frame/MessageContent', async () => {
  const { useMessageParts } = await import('../blocks/MessagePartsContext')

  function MessageContentMock({ message }: { message: MessageListItem }) {
    const parts = useMessageParts(message.id)
    return mocks.MessageContent({ messageId: message.id, parts })
  }

  return {
    default: MessageContentMock
  }
})

vi.mock('../frame/MessageErrorBoundary', () => ({
  default: mocks.MessageErrorBoundary
}))

vi.mock('../blocks/ImageBlock', () => ({
  default: ({ images }: { images: string[] }) => (
    <div data-testid="hoisted-image-block" data-images={JSON.stringify(images)} />
  )
}))

vi.mock('../frame/MessageAttachments', () => ({
  default: ({ handle, name }: { handle: unknown; name: string }) => (
    <div data-testid="hoisted-attachment" data-handle={JSON.stringify(handle)}>
      {name}
    </div>
  )
}))

vi.mock('../list/MessageGroupMenuBar', () => ({
  default: mocks.MessageGroupMenuBar
}))

vi.mock('../list/ScrollOwnershipContext', async () => {
  const actual = await vi.importActual<typeof ScrollOwnershipContextModule>('../list/ScrollOwnershipContext')
  return {
    ...actual,
    useScrollRuntimeBoundary: () => ({ getScrollContainer: () => null, scrollByWheel: mocks.scrollByWheel }),
    useScrollRuntimeNavigation: () => () => false
  }
})

vi.mock('../MessageListProvider', () => ({
  useMessageListActions: () => mocks.messageListActions(),
  useMessageItemActions: () => mocks.messageListActions(),
  useMessageRenderConfig: () => {
    const settings = mocks.settings()

    return {
      userName: '',
      narrowMode: false,
      messageStyle: settings.messageStyle,
      messageFont: settings.messageFont,
      fontSize: settings.fontSize,
      renderInputMessageAsMarkdown: false,
      codeFancyBlock: true,
      thoughtAutoCollapse: true,
      mathEnableSingleDollar: false,
      showMessageOutline: settings.showMessageOutline,
      showMessageHeader: settings.showMessageHeader ?? true,
      multiModelMessageStyle: settings.multiModelMessageStyle,
      multiModelGridColumns: settings.gridColumns,
      multiModelGridPopoverTrigger: settings.gridPopoverTrigger
    }
  },
  useMessageListSelection: () => mocks.messageListSelection(),
  useMessageListEditingId: () => mocks.messageListEditingId(),
  useMessageListMeta: () => ({
    userProfile: { avatar: '' }
  }),
  useMessageListUi: () => ({}),
  useMessageListUiSelectors: () => mocks.messageListUiSelectors(),
  useMessageListItemActivityState: (message: MessageListItem) =>
    mocks.messageListUiSelectors().getMessageActivityState?.(message) ?? {
      isProcessing: false,
      isStreamTarget: false,
      isApprovalAnchor: false,
      isActiveTurnProcessing: false,
      isStreamLive: false
    },
  useMessageListUiStatic: () => ({})
}))

vi.mock('../frame/MessageHeader', () => ({
  AgentSessionDeliveryBadge: ({ delivery }: { delivery: NonNullable<MessageListItem['delivery']> }) => (
    <div data-testid="agent-session-delivery-badge">{delivery.status}</div>
  ),
  default: mocks.MessageHeader
}))

vi.mock('../frame/MessageMenuBar', () => ({
  default: mocks.MessageMenuBar
}))

vi.mock('../frame/MessageOutline', () => ({
  default: mocks.MessageOutline
}))

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: vi.fn() }
}))

const { default: MessageGroup } = await import('../list/MessageGroup')

const createMessage = (id: string, index: number, multiModelMessageStyle: MultiModelMessageStyle) =>
  ({
    id,
    parentId: 'ask-1',
    role: 'assistant',
    topicId: 'topic-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'success',
    multiModelMessageStyle,
    index
  }) as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const setElementSize = (
  element: Element,
  dimensions: Partial<{
    clientHeight: number
    clientWidth: number
    scrollHeight: number
    scrollLeft: number
    scrollTop: number
    scrollWidth: number
  }>
) => {
  for (const [key, value] of Object.entries(dimensions)) {
    Object.defineProperty(element, key, {
      configurable: true,
      value,
      writable: true
    })
  }
}

interface HeaderCase {
  messageStyle?: 'bubble' | 'plain'
  replies: number
  layout?: 'fold' | 'horizontal'
  selecting?: boolean
  authors: number
  models: number
  /** Times moved to the footer because no header carries them. */
  times: number
}

describe('MessageGroup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    MockCacheUtils.resetMocks()
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'horizontal',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'plain',
      showMessageOutline: false
    })
    mocks.messageListActions.mockReturnValue({
      setActiveBranch: vi.fn(),
      deleteMessageGroup: vi.fn(),
      regenerateMessage: vi.fn(),
      updateMessageUiState: vi.fn()
    })
    mocks.messageListSelection.mockReturnValue(undefined)
    mocks.messageListEditingId.mockReturnValue(null)
    mocks.messageListUiSelectors.mockReturnValue({})
    mocks.scrollByWheel.mockReturnValue(false)
  })

  it('renders one process body while preserving member lookup, multi-selection and capture', () => {
    const messages = ['call', 'result'].map((id, index) => ({
      ...createMessage(id, index, 'vertical'),
      isImportedHistory: true,
      historicalProcessGroupId: 'result'
    }))
    const parts = Object.fromEntries(
      messages.map((message) => [
        message.id,
        [
          {
            type: 'dynamic-tool' as const,
            toolName: 'historical_tool',
            toolCallId: message.id,
            state: 'output-available' as const,
            input: {},
            output: message.id
          }
        ]
      ])
    )
    const elements = new Map<string, HTMLElement | null>()
    const sparse = new PartOverrides(
      parts,
      new Map([['result', [...parts.result, { type: 'text', text: 'Final answer' }]]])
    )
    const registerMessageElement = (id: string, element: HTMLElement | null) => {
      elements.set(id, element)
    }
    const { rerender } = render(
      <MessageGroup
        messages={messages.map((message) => ({ ...message }))}
        partsByMessageId={sparse}
        isLatestAssistantGroup
        aiDisclaimer="AI-generated content"
        registerMessageElement={registerMessageElement}
      />
    )
    expect(screen.getAllByTestId('message-parts-content')).toHaveLength(1)
    expect(screen.getByTestId('message-parts-content')).toHaveAttribute('data-tool-outputs', '["call","result"]')
    expect(screen.getByTestId('message-parts-content')).toHaveAttribute('data-part-text', 'Final answer')
    expect(screen.getByText('AI-generated content')).toBeVisible()
    expect(screen.getByText('menubar')).toBeVisible()
    expect(elements.get('call')).toBeInstanceOf(HTMLElement)
    expect(elements.get('result')).toBe(elements.get('call'))
    mocks.messageListSelection.mockReturnValue({ isMultiSelectMode: true, selectedMessageIds: [] })
    rerender(
      <MessageGroup
        messages={messages.map((message) => ({ ...message }))}
        partsByMessageId={parts}
        registerMessageElement={registerMessageElement}
      />
    )
    expect(screen.getAllByTestId('message-parts-content')).toHaveLength(2)
    expect(elements.get('result')).not.toBe(elements.get('call'))
    mocks.messageListSelection.mockReturnValue(undefined)
    rerender(<MessageGroup messages={messages} partsByMessageId={parts} captureMode />)
    expect(screen.getAllByTestId('message-parts-content')).toHaveLength(2)
  })

  it.each<[string, HeaderCase]>([
    ['a single reply', { replies: 1, authors: 0, models: 0, times: 1 }],
    ['a plain-style reply', { messageStyle: 'plain', replies: 1, authors: 1, models: 1, times: 0 }],
    ['folded model replies', { replies: 2, layout: 'fold', authors: 0, models: 0, times: 2 }],
    ['side-by-side model replies', { replies: 2, authors: 0, models: 2, times: 0 }],
    ['a selectable reply', { replies: 1, selecting: true, authors: 0, models: 1, times: 0 }]
  ])('with message headers off, identifies %s', (_name, headerCase) => {
    const {
      messageStyle = 'bubble',
      replies,
      layout = 'horizontal',
      selecting = false,
      authors,
      models,
      times
    } = headerCase
    mocks.settings.mockReturnValue({
      ...mocks.settings(),
      messageStyle,
      multiModelMessageStyle: layout,
      showMessageHeader: false
    })
    mocks.messageListSelection.mockReturnValue({ isMultiSelectMode: selecting, selectedMessageIds: [] })

    render(
      <MessageGroup
        messages={Array.from({ length: replies }, (_, index) => createMessage(`reply-${index}`, index, layout))}
      />
    )

    expect(screen.getAllByTestId('message-parts-content')).toHaveLength(replies)
    expect(screen.queryAllByTestId('message-author')).toHaveLength(authors)
    expect(screen.queryAllByTestId('message-model')).toHaveLength(models)
    expect(screen.queryAllByTestId('message-footer-time')).toHaveLength(times)
  })

  it.each([1, 2])('while selecting, marks the context reply only among %s replies', (replies) => {
    mocks.messageListSelection.mockReturnValue({ isMultiSelectMode: true, selectedMessageIds: [] })
    const messages = Array.from({ length: replies }, (_, index) => ({
      ...createMessage(`reply-${index}`, index, 'horizontal'),
      isActiveBranch: index === replies - 1
    }))

    render(<MessageGroup messages={messages} />)

    expect(screen.getAllByTestId('message-parts-content')).toHaveLength(replies)
    const marked = mocks.MessageHeader.mock.calls.filter(([props]) => props.isGroupContextMessage)
    expect([...new Set(marked.map(([props]) => props.message.id))]).toEqual(replies > 1 ? ['reply-1'] : [])
  })

  it('with message headers off, keeps the sender of a delivered message while selecting', () => {
    mocks.settings.mockReturnValue({ ...mocks.settings(), messageStyle: 'bubble', showMessageHeader: false })
    mocks.messageListSelection.mockReturnValue({ isMultiSelectMode: true, selectedMessageIds: [] })
    const delivered = {
      ...createMessage('delivered', 0, 'fold'),
      role: 'user',
      delivery: {
        version: 1,
        sender: { agentId: 'agent-a', sessionId: 'sender' },
        receiver: { agentId: 'agent-b', sessionId: 'target' },
        senderSnapshot: { agentName: 'Agent A', sessionName: 'Sender' },
        receiverSnapshot: { agentName: 'Agent B', sessionName: 'Target' },
        replyPolicy: 'none',
        turnRef: null,
        sourceMessageId: null,
        outcome: 'success',
        error: null,
        statusAt: '2026-01-01T00:00:00.000Z',
        status: 'consumed',
        inReplyTo: null
      }
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }

    render(<MessageGroup messages={[delivered]} />)

    expect(screen.getByTestId('message-sender')).toHaveTextContent('Agent A')
    expect(screen.queryByTestId('message-author')).not.toBeInTheDocument()
  })

  it('renders a clear-context divider and routes clicks through the injected action', () => {
    const startNewContext = vi.fn()
    mocks.messageListActions.mockReturnValue({
      setActiveBranch: vi.fn(),
      deleteMessageGroup: vi.fn(),
      regenerateMessage: vi.fn(),
      updateMessageUiState: vi.fn(),
      startNewContext
    })
    const message = {
      id: 'clear-1',
      parentId: 'message-1',
      role: 'user',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      isContextBoundary: true
    } as MessageListItem

    render(<MessageGroup messages={[message]} />)

    fireEvent.click(screen.getByText('chat.message.new.context'))
    expect(startNewContext).toHaveBeenCalledOnce()
    expect(mocks.MessageContent).not.toHaveBeenCalled()
  })

  it('renders the clear-context divider as disabled when its action is unavailable', () => {
    const message = {
      id: 'clear-1',
      parentId: 'message-1',
      role: 'user',
      topicId: 'topic-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      status: 'success',
      isContextBoundary: true
    } as MessageListItem

    render(<MessageGroup messages={[message]} />)

    const divider = screen.getByText('chat.message.new.context').closest('.clear-context-divider')
    expect(divider).toHaveAttribute('aria-disabled', 'true')
  })

  it('passes updated parts when only the parts map changes', () => {
    const messages = [createMessage('msg-1', 0, 'vertical')]
    const initialParts = [{ type: 'text', text: 'initial' }] as CherryMessagePart[]
    const updatedParts = [{ type: 'text', text: 'updated' }] as CherryMessagePart[]

    const { getByTestId, rerender } = render(
      <MessageGroup messages={messages} partsByMessageId={{ 'msg-1': initialParts }} />
    )

    expect(getByTestId('message-parts-content')).toHaveAttribute('data-part-text', 'initial')

    rerender(<MessageGroup messages={messages} partsByMessageId={{ 'msg-1': updatedParts }} />)

    expect(getByTestId('message-parts-content')).toHaveAttribute('data-part-text', 'updated')
  })

  it('keeps duplicate conversation tabs scoped to their own message element', () => {
    const messages = [createMessage('msg-1', 0, 'vertical')]
    const groupRuntimes: MessageGroupRuntime[] = []
    let firstRegisteredElement: HTMLElement | null = null
    let secondRegisteredElement: HTMLElement | null = null
    mocks.messageListActions.mockReturnValue({
      setActiveBranch: vi.fn(),
      updateMessageUiState: vi.fn(),
      bindMessageGroupRuntime: (_messageIds: string[], runtime: MessageGroupRuntime) => {
        groupRuntimes.push(runtime)
        return vi.fn()
      }
    })

    const { container } = render(
      <>
        <TabIdContext value="tab-a">
          <MessageGroup
            messages={messages}
            registerMessageElement={(_messageId, element) => {
              firstRegisteredElement = element
            }}
          />
        </TabIdContext>
        <TabIdContext value="tab-b">
          <MessageGroup
            messages={messages}
            registerMessageElement={(_messageId, element) => {
              secondRegisteredElement = element
            }}
          />
        </TabIdContext>
      </>
    )

    const messageElements = container.querySelectorAll<HTMLElement>(
      '[data-ui~="chat.message"][data-message-id="msg-1"]'
    )
    expect(messageElements).toHaveLength(2)
    expect(messageElements[0].id).not.toBe(messageElements[1].id)
    expect(firstRegisteredElement).toBe(messageElements[0])
    expect(secondRegisteredElement).toBe(messageElements[1])
    expect(groupRuntimes).toHaveLength(2)

    act(() => groupRuntimes.at(1)!.locateMessage('msg-1'))

    expect(mocks.scrollIntoView).toHaveBeenCalledWith(messageElements[1], {
      behavior: 'smooth',
      block: 'start',
      container: 'nearest'
    })
  })

  it('uses the injected runtime for grouped message navigation', () => {
    let runtime: { locateMessage: (messageId: string) => void } | undefined
    const bindMessageGroupRuntime = vi.fn(
      (_messageIds: string[], nextRuntime: { locateMessage: (messageId: string) => void }) => {
        runtime = nextRuntime
        return vi.fn()
      }
    )
    mocks.messageListActions.mockReturnValue({ bindMessageGroupRuntime })
    const addEventListenerSpy = vi.spyOn(document, 'addEventListener')
    const messages = [createMessage('msg-1', 0, 'fold'), createMessage('msg-2', 1, 'fold')]

    try {
      render(<MessageGroup messages={messages} />)

      expect(addEventListenerSpy).not.toHaveBeenCalledWith('flow-navigate-to-message', expect.any(Function))
      expect(bindMessageGroupRuntime).toHaveBeenCalledWith(
        ['msg-1', 'msg-2'],
        expect.objectContaining({ locateMessage: expect.any(Function) })
      )
      expect(runtime).toBeDefined()

      act(() => {
        runtime?.locateMessage('msg-1')
      })

      expect(mocks.scrollIntoView).toHaveBeenCalledWith(document.getElementById('message-msg-1'), {
        behavior: 'smooth',
        block: 'start',
        container: 'nearest'
      })
    } finally {
      addEventListenerSpy.mockRestore()
    }
  })

  it('makes every grid popover scroll owner keyboard-focusable', () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'grid',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'plain',
      showMessageOutline: false
    })
    const messages = [createMessage('msg-1', 0, 'grid'), createMessage('msg-2', 1, 'grid')]

    const { container } = render(<MessageGroup messages={messages} />)

    const popoverScrollOwners = container.querySelectorAll('.in-popover')
    expect(popoverScrollOwners).toHaveLength(2)
    popoverScrollOwners.forEach((scrollOwner) => expect(scrollOwner).toHaveAttribute('tabindex', '0'))
  })

  it('keeps ordinary message content out of the keyboard tab order', () => {
    const messages = [createMessage('msg-1', 0, 'vertical')]

    const { container } = render(<MessageGroup messages={messages} />)

    const contentContainer = container.querySelector('#message-msg-1 .message-content-container')
    expect(contentContainer).not.toHaveAttribute('tabindex')
  })

  it.each(['bubble', 'plain'])('keeps a user message footer visible in %s mode', (messageStyle) => {
    mocks.settings.mockReturnValue({ ...mocks.settings(), messageStyle })
    const messages = [{ ...createMessage('msg-1', 0, 'vertical'), role: 'user' as const }]
    render(<MessageGroup messages={messages} messageFooter={{ messageId: 'msg-1', content: 'Workspace ready' }} />)
    expect(screen.getByText('Workspace ready')).toBeVisible()
  })

  it('keeps bubble-style user message content out of the keyboard tab order', () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'fold',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const messages = [{ ...createMessage('msg-1', 0, 'vertical'), role: 'user' as const }]

    const { container } = render(<MessageGroup messages={messages} />)

    expect(container.querySelector('#message-msg-1 .message-content-container')).not.toHaveAttribute('tabindex')
  })

  it('renders sent images outside the user bubble without hoisting non-image files', () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'fold',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const messages = [{ ...createMessage('msg-1', 0, 'vertical'), role: 'user' as const }]

    const { container } = render(
      <MessageGroup
        messages={messages}
        partsByMessageId={{
          'msg-1': [
            {
              type: 'text',
              text: 'look at this',
              providerMetadata: {
                cherry: {
                  composer: {
                    version: 1,
                    tokens: [
                      {
                        id: 'file:doc-1',
                        kind: 'file',
                        label: 'report.pdf',
                        index: 0,
                        textOffset: 0,
                        payload: { origin_name: 'report.pdf', ext: '.pdf', size: 2048 }
                      }
                    ]
                  }
                }
              }
            },
            { type: 'file', url: 'file:///tmp/photo.png', mediaType: 'image/png', filename: 'photo.png' },
            {
              type: 'file',
              url: 'file:///tmp/Application%20Support/report.pdf',
              mediaType: 'application/pdf',
              filename: 'report.pdf',
              providerMetadata: { cherry: { fileTokenSourceId: 'doc-1' } }
            }
          ] as CherryMessagePart[]
        }}
      />
    )

    const bubble = container.querySelector('#message-msg-1 .message-content-container')
    const imageBlock = screen.getByTestId('hoisted-image-block')
    expect(imageBlock).toHaveAttribute('data-images', '["file:///tmp/photo.png"]')
    expect(bubble?.contains(imageBlock)).toBe(false)
    expect(screen.queryByTestId('hoisted-attachment')).toBeNull()
  })

  // Stop withdrew the second message before the agent received it; it must not read as sent.
  it('marks a withdrawn user message as not sent and offers to resend or edit it', () => {
    const resendUnsentMessage = vi.fn()
    const editUnsentMessage = vi.fn()
    mocks.messageListActions.mockReturnValue({ resendUnsentMessage, editUnsentMessage })
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'fold',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const sent = { ...createMessage('msg-1', 0, 'vertical'), role: 'user' as const }
    const withdrawn = { ...createMessage('msg-2', 1, 'vertical'), role: 'user' as const, status: 'paused' as const }

    render(<MessageGroup messages={[sent, withdrawn]} />)

    expect(screen.getAllByText('agent.unsent_message.label')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'agent.unsent_message.resend' }))
    fireEvent.click(screen.getByRole('button', { name: 'agent.unsent_message.edit' }))
    expect(resendUnsentMessage).toHaveBeenCalledWith(withdrawn)
    expect(editUnsentMessage).toHaveBeenCalledWith(withdrawn)
  })

  it('restores the outside file card when preview or open exists without a right-pane file preview', () => {
    const previewFile = vi.fn()
    mocks.messageListActions.mockReturnValue({
      previewFile,
      openFile: vi.fn()
    })
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'fold',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const messages = [{ ...createMessage('msg-1', 0, 'vertical'), role: 'user' as const }]

    const { container } = render(
      <MessageGroup
        messages={messages}
        partsByMessageId={{
          'msg-1': [
            {
              type: 'text',
              text: 'look at this',
              providerMetadata: {
                cherry: {
                  composer: {
                    version: 1,
                    tokens: [
                      {
                        id: 'file:doc-1',
                        kind: 'file',
                        label: 'report.pdf',
                        index: 0,
                        textOffset: 0,
                        payload: { origin_name: 'report.pdf', ext: '.pdf', size: 2048 }
                      }
                    ]
                  }
                }
              }
            },
            {
              type: 'file',
              url: 'file:///tmp/Application%20Support/report.pdf',
              mediaType: 'application/pdf',
              filename: 'report.pdf',
              providerMetadata: { cherry: { fileTokenSourceId: 'doc-1' } }
            }
          ] as CherryMessagePart[]
        }}
      />
    )

    const bubble = container.querySelector('#message-msg-1 .message-content-container')
    const attachment = screen.getByTestId('hoisted-attachment')
    expect(attachment).toHaveTextContent('report.pdf')
    expect(attachment.getAttribute('data-handle')).toContain('report.pdf')
    expect(bubble?.contains(attachment)).toBe(false)
  })

  it('keeps the file card outside the bubble when right-pane preview is available', () => {
    mocks.messageListActions.mockReturnValue({
      previewInputFile: vi.fn()
    })
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'fold',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const messages = [{ ...createMessage('msg-1', 0, 'vertical'), role: 'user' as const }]

    render(
      <MessageGroup
        messages={messages}
        partsByMessageId={{
          'msg-1': [
            {
              type: 'text',
              text: 'look at this',
              providerMetadata: {
                cherry: {
                  composer: {
                    version: 1,
                    tokens: [
                      {
                        id: 'file:doc-1',
                        kind: 'file',
                        label: 'report.pdf',
                        index: 0,
                        textOffset: 0
                      }
                    ]
                  }
                }
              }
            },
            {
              type: 'file',
              url: 'file:///tmp/report.pdf',
              mediaType: 'application/pdf',
              filename: 'report.pdf',
              providerMetadata: { cherry: { fileTokenSourceId: 'doc-1' } }
            }
          ] as CherryMessagePart[]
        }}
      />
    )

    const attachment = screen.getByTestId('hoisted-attachment')
    expect(attachment).toHaveTextContent('report.pdf')
    const bubble = document.querySelector('[data-ui~="part:message-content"]')
    expect(bubble).not.toBeNull()
    expect(bubble?.contains(attachment)).toBe(false)
  })

  it('renders adapter-owned tail content only after its target assistant message', () => {
    const messages = [createMessage('msg-1', 0, 'vertical'), createMessage('msg-2', 1, 'vertical')]

    const { container } = render(
      <MessageGroup
        messages={messages}
        messageTail={{ messageId: 'msg-2', content: <div data-testid="message-tail">background tasks</div> }}
      />
    )

    expect(container.querySelector('#message-msg-1 [data-testid="message-tail"]')).toBeNull()
    expect(container.querySelector('#message-msg-2 [data-testid="message-tail"]')).toHaveTextContent('background tasks')
  })

  it('moves adapter-owned tail content without leaving the previous message memoized', () => {
    const messages = [createMessage('msg-1', 0, 'vertical'), createMessage('msg-2', 1, 'vertical')]
    const tailContent = <div data-testid="message-tail">background tasks</div>
    const { container, rerender } = render(
      <MessageGroup messages={messages} messageTail={{ messageId: 'msg-1', content: tailContent }} />
    )

    rerender(<MessageGroup messages={messages} messageTail={{ messageId: 'msg-2', content: tailContent }} />)

    expect(container.querySelector('#message-msg-1 [data-testid="message-tail"]')).toBeNull()
    expect(container.querySelector('#message-msg-2 [data-testid="message-tail"]')).toHaveTextContent('background tasks')
    expect(container.querySelectorAll('[data-testid="message-tail"]')).toHaveLength(1)
  })

  it('places the disclaimer only in the selected reply footer and clears it when a newer turn starts', () => {
    const messages = [
      { ...createMessage('model-a', 0, 'horizontal'), isActiveBranch: true },
      createMessage('model-b', 1, 'horizontal')
    ]
    const { container, rerender } = render(<MessageGroup messages={messages} isLatestAssistantGroup />)
    rerender(<MessageGroup messages={messages} isLatestAssistantGroup aiDisclaimer="AI-generated content" />)
    expect(container.querySelector('#message-model-a .message-footer-slot')).toContainElement(
      screen.getByText('AI-generated content')
    )

    rerender(<MessageGroup messages={messages} />)
    expect(screen.queryByText('AI-generated content')).not.toBeInTheDocument()
  })

  it('makes horizontal message content keyboard focusable', () => {
    const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]

    const { container } = render(<MessageGroup messages={messages} />)

    const contentContainer = container.querySelector(
      '#message-msg-1 .message-content-container [data-slot=scroll-area-viewport]'
    )
    expect(contentContainer).not.toBeNull()
    expect(contentContainer).toHaveAttribute('tabindex', '0')
  })

  it('lets vertical wheel input on non-content areas bubble to the outer chat scroll in horizontal layout', () => {
    const parentWheel = vi.fn()
    const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]

    const { container } = render(
      <div onWheel={parentWheel}>
        <MessageGroup messages={messages} />
      </div>
    )

    const outerWrapper = container.querySelector('#message-msg-1') as HTMLElement
    const horizontalGroup = outerWrapper.closest('[data-slot=scroll-area-viewport]') as HTMLElement
    const contentContainers = container.querySelectorAll('.message-content-container [data-slot=scroll-area-viewport]')

    expect(horizontalGroup).not.toBeNull()
    expect(contentContainers).toHaveLength(2)

    contentContainers.forEach((contentContainer) => {
      setElementSize(contentContainer, {
        clientHeight: 300,
        scrollHeight: 600
      })
    })

    const wheelEvent = createEvent.wheel(horizontalGroup, { deltaY: 120 })
    fireEvent(horizontalGroup, wheelEvent)

    expect(wheelEvent.defaultPrevented).toBe(false)
    expect(parentWheel).toHaveBeenCalledOnce()
  })

  it('forwards dominant vertical trackpad input with a small horizontal delta to the outer scroll runtime', () => {
    const parentWheel = vi.fn()
    mocks.scrollByWheel.mockReturnValue(true)
    const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]

    const { container } = render(
      <div onWheel={parentWheel}>
        <MessageGroup messages={messages} />
      </div>
    )

    const outerWrapper = container.querySelector('#message-msg-1') as HTMLElement
    const horizontalGroup = outerWrapper.closest('[data-slot=scroll-area-viewport]') as HTMLElement
    setElementSize(horizontalGroup, {
      clientWidth: 500,
      scrollLeft: 0,
      scrollWidth: 1000
    })

    const wheelEvent = createEvent.wheel(horizontalGroup, { deltaX: 2, deltaY: -120 })
    fireEvent(horizontalGroup, wheelEvent)

    expect(mocks.scrollByWheel).toHaveBeenCalledWith(-120)
    expect(wheelEvent.defaultPrevented).toBe(true)
    expect(parentWheel).not.toHaveBeenCalled()
    expect(horizontalGroup.scrollLeft).toBe(0)
  })

  // #20090: nested column top + overflow-y:hidden group must not trap upward wheel.
  it('forwards upward wheel from a top-boundary message column to the outer scroll runtime', () => {
    const parentWheel = vi.fn()
    mocks.scrollByWheel.mockReturnValue(true)
    const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]

    const { container } = render(
      <div onWheel={parentWheel}>
        <MessageGroup messages={messages} />
      </div>
    )

    const contentContainer = container.querySelector(
      '#message-msg-1 .message-content-container [data-slot=scroll-area-viewport]'
    ) as HTMLElement
    setElementSize(contentContainer, {
      clientHeight: 300,
      scrollHeight: 600,
      scrollTop: 0
    })

    const wheelEvent = createEvent.wheel(contentContainer, { deltaX: 0, deltaY: -120 })
    fireEvent(contentContainer, wheelEvent)

    expect(mocks.scrollByWheel).toHaveBeenCalledWith(-120)
    expect(wheelEvent.defaultPrevented).toBe(true)
    expect(parentWheel).not.toHaveBeenCalled()
  })

  it('pans the horizontal model row for dominant-horizontal wheels at a column boundary', () => {
    mocks.scrollByWheel.mockReturnValue(true)
    const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]

    const { container } = render(<MessageGroup messages={messages} />)

    const outerWrapper = container.querySelector('#message-msg-1') as HTMLElement
    const horizontalGroup = outerWrapper.closest('[data-slot=scroll-area-viewport]') as HTMLElement
    const contentContainer = container.querySelector(
      '#message-msg-1 .message-content-container [data-slot=scroll-area-viewport]'
    ) as HTMLElement
    setElementSize(horizontalGroup, {
      clientWidth: 500,
      scrollLeft: 0,
      scrollWidth: 1000
    })
    setElementSize(contentContainer, {
      clientHeight: 300,
      scrollHeight: 600,
      scrollTop: 0
    })

    const wheelEvent = createEvent.wheel(contentContainer, { deltaX: 160, deltaY: -4 })
    fireEvent(contentContainer, wheelEvent)

    expect(mocks.scrollByWheel).not.toHaveBeenCalled()
    expect(wheelEvent.defaultPrevented).toBe(true)
    expect(horizontalGroup.scrollLeft).toBe(160)
  })

  it.each([
    { wheel: { deltaX: 120 }, direction: 'ltr', start: 0, edge: 200, rowAfter: 280, manual: false },
    { wheel: { deltaY: 120, shiftKey: true }, direction: 'ltr', start: 0, edge: 200, rowAfter: 280, manual: true },
    { wheel: { deltaX: -120 }, direction: 'rtl', start: 0, edge: -200, rowAfter: 40, manual: false }
  ])(
    'scrolls overflowing math first for $direction wheel $wheel',
    ({ wheel, direction, start, edge, rowAfter, manual }) => {
      const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]
      const { container } = render(<MessageGroup messages={messages} />)
      const column = container.querySelector('#message-msg-1 .message-content-container') as HTMLElement
      const row = container.querySelector('#message-msg-1')?.closest('[data-slot=scroll-area-viewport]') as HTMLElement
      const viewport = column.querySelector('[data-slot=scroll-area-viewport]') as HTMLElement
      setElementSize(viewport, { clientHeight: 300, scrollHeight: 600, scrollTop: 140 })
      viewport.style.overflowY = 'auto'
      const formula = document.createElement('span')
      formula.style.overflowX = 'auto'
      formula.style.direction = direction
      const formulaBody = document.createElement('span')
      formula.append(formulaBody)
      viewport.append(formula)
      setElementSize(row, { clientWidth: 500, scrollLeft: 160, scrollWidth: 1000 })
      setElementSize(formula, { clientWidth: 200, scrollLeft: start, scrollWidth: 400 })

      const innerWheel = createEvent.wheel(formulaBody, wheel)
      fireEvent(formulaBody, innerWheel)

      expect(innerWheel.defaultPrevented).toBe(manual)
      expect(row.scrollLeft).toBe(160)
      expect(formula.scrollLeft).toBe(manual ? 120 : start)

      formula.scrollLeft = edge
      const boundaryWheel = createEvent.wheel(formulaBody, wheel)
      fireEvent(formulaBody, boundaryWheel)

      expect(boundaryWheel.defaultPrevented).toBe(true)
      expect(row.scrollLeft).toBe(rowAfter)
    }
  )

  it('keeps upward wheel inside a message column while that column can still scroll', () => {
    const parentWheel = vi.fn()
    mocks.scrollByWheel.mockReturnValue(true)
    const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]

    const { container } = render(
      <div onWheel={parentWheel}>
        <MessageGroup messages={messages} />
      </div>
    )

    const contentContainer = container.querySelector(
      '#message-msg-1 .message-content-container [data-slot=scroll-area-viewport]'
    ) as HTMLElement
    setElementSize(contentContainer, {
      clientHeight: 300,
      scrollHeight: 600,
      scrollTop: 140
    })

    const wheelEvent = createEvent.wheel(contentContainer, { deltaX: 0, deltaY: -120 })
    fireEvent(contentContainer, wheelEvent)

    expect(mocks.scrollByWheel).not.toHaveBeenCalled()
    expect(wheelEvent.defaultPrevented).toBe(false)
  })

  it('normalizes Windows line-mode wheel deltas before forwarding from a column boundary', () => {
    mocks.scrollByWheel.mockReturnValue(true)
    const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]

    const { container } = render(<MessageGroup messages={messages} />)

    const contentContainer = container.querySelector(
      '#message-msg-1 .message-content-container [data-slot=scroll-area-viewport]'
    ) as HTMLElement
    setElementSize(contentContainer, {
      clientHeight: 300,
      scrollHeight: 600,
      scrollTop: 0
    })

    const wheelEvent = createEvent.wheel(contentContainer, {
      deltaMode: WheelEvent.DOM_DELTA_LINE,
      deltaX: 0,
      deltaY: -3
    })
    fireEvent(contentContainer, wheelEvent)

    expect(mocks.scrollByWheel).toHaveBeenCalledWith(-48)
    expect(wheelEvent.defaultPrevented).toBe(true)
  })

  it('supports horizontal wheel scrolling on non-content areas in horizontal layout', () => {
    const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]

    const { container } = render(<MessageGroup messages={messages} />)

    const outerWrapper = container.querySelector('#message-msg-1') as HTMLElement
    const horizontalGroup = outerWrapper.closest('[data-slot=scroll-area-viewport]') as HTMLElement
    expect(horizontalGroup).not.toBeNull()

    setElementSize(horizontalGroup, {
      clientWidth: 500,
      scrollLeft: 0,
      scrollWidth: 1000
    })

    const wheelEvent = createEvent.wheel(horizontalGroup, { deltaX: 160 })
    fireEvent(horizontalGroup, wheelEvent)

    expect(horizontalGroup.scrollLeft).toBe(160)
  })

  it('contains Shift+wheel input at the horizontal scroll boundary', () => {
    const parentWheel = vi.fn()
    const messages = [createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]

    const { container } = render(
      <div onWheel={parentWheel}>
        <MessageGroup messages={messages} />
      </div>
    )

    const outerWrapper = container.querySelector('#message-msg-1') as HTMLElement
    const horizontalGroup = outerWrapper.closest('[data-slot=scroll-area-viewport]') as HTMLElement
    setElementSize(horizontalGroup, {
      clientWidth: 500,
      scrollLeft: 500,
      scrollWidth: 1000
    })

    const wheelEvent = createEvent.wheel(horizontalGroup, { deltaY: 120, shiftKey: true })
    fireEvent(horizontalGroup, wheelEvent)

    expect(wheelEvent.defaultPrevented).toBe(true)
    expect(parentWheel).not.toHaveBeenCalled()
    expect(horizontalGroup.scrollLeft).toBe(500)
    expect(mocks.scrollByWheel).not.toHaveBeenCalled()
  })

  it('registers horizontal wheel handling as a native non-passive listener', () => {
    const addEventListenerSpy = vi.spyOn(HTMLElement.prototype, 'addEventListener')

    try {
      render(
        <MessageGroup messages={[createMessage('msg-1', 0, 'horizontal'), createMessage('msg-2', 1, 'horizontal')]} />
      )

      expect(addEventListenerSpy).toHaveBeenCalledWith('wheel', expect.any(Function), {
        capture: true,
        passive: false
      })
    } finally {
      addEventListenerSpy.mockRestore()
    }
  })

  it('does not update message UI state from capture mode renders', async () => {
    const updateMessageUiState = vi.fn()
    mocks.messageListActions.mockReturnValue({
      setActiveBranch: vi.fn(),
      deleteMessageGroup: vi.fn(),
      regenerateMessage: vi.fn(),
      updateMessageUiState
    })
    const firstMessage = createMessage('msg-1', 0, 'fold')
    const secondMessage = createMessage('msg-2', 1, 'fold')

    const { rerender } = render(<MessageGroup captureMode messages={[firstMessage]} />)
    rerender(<MessageGroup captureMode messages={[firstMessage, secondMessage]} />)

    await waitFor(() => {
      expect(updateMessageUiState).not.toHaveBeenCalled()
    })
  })

  it('wraps the edited plain user message region with an editing outline', () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'vertical',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'plain',
      showMessageOutline: false
    })
    const message = {
      ...createMessage('user-editing-1', 0, 'vertical'),
      role: 'user'
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }
    mocks.messageListEditingId.mockReturnValue('user-editing-1')

    const { container } = render(<MessageGroup messages={[message]} />)

    const messageElement = container.querySelector('#message-user-editing-1 .message')

    expect(messageElement).toHaveAttribute('aria-disabled', 'true')

    expect(container.querySelector('#message-user-editing-1 .message-menubar')).toBeNull()
  })

  it.each([1, 2])('passes the historical models into the editing snapshot (count %i)', async (count) => {
    const startEditing = vi.fn()
    let runtime: { startEditing: () => void } | undefined
    mocks.messageListActions.mockReturnValue({
      setActiveBranch: vi.fn(),
      deleteMessageGroup: vi.fn(),
      editMessage: vi.fn(),
      startEditing,
      regenerateMessage: vi.fn(),
      updateMessageUiState: vi.fn(),
      bindMessageRuntime: vi.fn((_id, nextRuntime) => {
        runtime = nextRuntime as { startEditing: () => void }
        return vi.fn()
      })
    })
    const userMessage = {
      ...createMessage('user-1', 0, 'vertical'),
      parentId: 'root',
      role: 'user'
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }
    const lockedMentionedModels = [
      {
        id: 'provider-a::model-a',
        name: 'Model A',
        providerId: 'provider-a',
        apiModelId: 'model-a',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false
      },
      {
        id: 'provider-b::model-b',
        name: 'Model B',
        providerId: 'provider-b',
        apiModelId: 'model-b',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        isHidden: false
      }
    ] satisfies Model[]

    render(
      <MessageGroup
        directAssistantModelsByUserId={new Map([['user-1', lockedMentionedModels.slice(0, count)]])}
        messages={[userMessage]}
      />
    )
    await waitFor(() => expect(runtime).toBeDefined())

    act(() => {
      runtime?.startEditing()
    })

    expect(startEditing).toHaveBeenCalledWith(
      userMessage,
      expect.any(Array),
      expect.objectContaining({
        lockedMentionedModels: [
          expect.objectContaining({ id: 'provider-a::model-a', name: 'Model A', providerId: 'provider-a' }),
          expect.objectContaining({ id: 'provider-b::model-b', name: 'Model B', providerId: 'provider-b' })
        ].slice(0, count)
      })
    )
    expect(startEditing.mock.calls[0][2].lockedMentionedModels).toHaveLength(count)
  })

  // Catches a single direct assistant model being dropped from the editing snapshot.
  it('passes a single direct assistant model into the editing snapshot', async () => {
    const startEditing = vi.fn()
    let runtime: { startEditing: () => void } | undefined
    mocks.messageListActions.mockReturnValue({
      setActiveBranch: vi.fn(),
      deleteMessageGroup: vi.fn(),
      editMessage: vi.fn(),
      startEditing,
      regenerateMessage: vi.fn(),
      updateMessageUiState: vi.fn(),
      bindMessageRuntime: vi.fn((_id, nextRuntime) => {
        runtime = nextRuntime as { startEditing: () => void }
        return vi.fn()
      })
    })
    const userMessage = {
      ...createMessage('user-1', 0, 'vertical'),
      parentId: 'root',
      role: 'user'
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }
    const directModel = {
      id: 'provider-a::model-a',
      name: 'Model A',
      providerId: 'provider-a',
      apiModelId: 'model-a',
      capabilities: [],
      supportsStreaming: true,
      isEnabled: true,
      isHidden: false
    } satisfies Model

    render(
      <MessageGroup directAssistantModelsByUserId={new Map([['user-1', [directModel]]])} messages={[userMessage]} />
    )
    await waitFor(() => expect(runtime).toBeDefined())
    act(() => runtime?.startEditing())

    expect(startEditing).toHaveBeenCalledWith(
      userMessage,
      expect.any(Array),
      expect.objectContaining({ lockedMentionedModels: [directModel] })
    )
  })

  it('does not start editing an assistant reply while its translation is active', async () => {
    const startEditing = vi.fn()
    let runtime: { startEditing: () => void } | undefined
    mocks.messageListActions.mockReturnValue({
      editMessage: vi.fn(),
      startEditing,
      bindMessageRuntime: vi.fn((_id, nextRuntime) => {
        runtime = nextRuntime as { startEditing: () => void }
        return vi.fn()
      })
    })
    mocks.messageListUiSelectors.mockReturnValue({
      isMessageTranslating: (messageId: string) => messageId === 'assistant-1'
    })
    const assistantMessage = createMessage('assistant-1', 0, 'vertical')

    render(
      <MessageGroup
        messages={[assistantMessage]}
        partsByMessageId={{ 'assistant-1': [{ type: 'text', text: 'answer' }] as CherryMessagePart[] }}
      />
    )
    await waitFor(() => expect(runtime).toBeDefined())

    act(() => {
      runtime?.startEditing()
    })

    expect(startEditing).not.toHaveBeenCalled()
  })

  it('wraps the edited bubble user message region with an editing outline', () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'vertical',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const message = {
      ...createMessage('user-bubble-editing-1', 0, 'vertical'),
      role: 'user'
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }
    mocks.messageListEditingId.mockReturnValue('user-bubble-editing-1')

    const { container } = render(<MessageGroup messages={[message]} />)
    const messageElement = container.querySelector('#message-user-bubble-editing-1 .message')

    expect(messageElement).toHaveAttribute('aria-disabled', 'true')

    expect(container.querySelector('#message-user-bubble-editing-1 .message-menubar')).toBeNull()
  })

  it('renders delivered user messages as left-aligned collapsible IncomingAgentMessage in bubble mode', () => {
    const navigateToRoute = vi.fn()
    mocks.messageListActions.mockReturnValue({
      navigateToRoute,
      updateMessageUiState: vi.fn()
    })
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'vertical',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const sender = { agentId: 'agent-a', sessionId: 'sender' }
    const message = {
      ...createMessage('delivered-user-1', 0, 'vertical'),
      role: 'user',
      delivery: {
        version: 1,
        sender,
        receiver: { agentId: 'agent-b', sessionId: 'target' },
        senderSnapshot: { agentName: 'Agent A', sessionName: 'Sender' },
        receiverSnapshot: { agentName: 'Agent B', sessionName: 'Target' },
        replyPolicy: 'none',
        turnRef: null,
        sourceMessageId: null,
        outcome: 'success',
        error: null,
        statusAt: new Date().toISOString(),
        status: 'consumed',
        inReplyTo: null
      }
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }

    const { container } = render(<MessageGroup messages={[message]} />)

    const messageElement = container.querySelector('#message-delivered-user-1 .message')
    expect(messageElement).toHaveClass('message-delivered')
    expect(messageElement).not.toHaveClass('message-user')

    const card = screen.getByTestId('delivered-agent-message')
    expect(screen.queryByTestId('agent-session-delivery-badge')).not.toBeInTheDocument()
    const trigger = within(card).getByRole('button', { expanded: false })
    const titleButton = within(card).getByRole('button', { name: 'agent.session_delivery.from' })
    expect(titleButton).toBeVisible()
    expect(screen.queryByTestId('message-parts-content')).not.toBeInTheDocument()

    fireEvent.click(titleButton)
    expect(navigateToRoute).toHaveBeenCalledWith({ path: '/app/agents', query: { sessionId: 'sender' } })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByTestId('message-parts-content')).toBeVisible()
  })

  // AC4: a run's report is written for the Agent; the user sees a collapsed marker linked to the run record and can expand it.
  it.each([
    ['consumed', 'success', false, false],
    ['failed', 'failed', true, false],
    ['consumed', 'success', false, true]
  ] as const)(
    'renders a %s/%s scheduled run report collapsed by default and expands on click (failed: %s, multi-select: %s)',
    (status, outcome, failed, multiSelect) => {
      if (multiSelect) mocks.messageListSelection.mockReturnValue({ isMultiSelectMode: true, selectedMessageIds: [] })
      const navigateToRoute = vi.fn()
      mocks.messageListActions.mockReturnValue({ navigateToRoute, updateMessageUiState: vi.fn() })
      mocks.settings.mockReturnValue({
        multiModelMessageStyle: 'vertical',
        gridColumns: 2,
        gridPopoverTrigger: 'click',
        messageFont: 'system',
        fontSize: 14,
        messageStyle: 'bubble',
        showMessageOutline: false
      })
      const scheduledRun = {
        taskId: 'task-1',
        taskName: 'Digest',
        runId: 'run-1',
        firedAt: '2026-12-14T08:00:00.000Z'
      }
      const message = {
        ...createMessage('report-1', 0, 'vertical'),
        role: 'user',
        presentation: 'marker',
        delivery: {
          version: 1,
          scheduledRun,
          sender: { agentId: 'agent-a', sessionId: 'run-session' },
          receiver: { agentId: 'agent-a', sessionId: 'bound' },
          // A runtime can retitle the run session during the run; the marker names the task.
          senderSnapshot: { agentName: 'Agent A', sessionName: 'Checking open PRs' },
          receiverSnapshot: { agentName: 'Agent A', sessionName: 'Bound' },
          replyPolicy: 'none',
          turnRef: null,
          sourceMessageId: null,
          outcome,
          error: failed ? { code: 'TARGET_UNAVAILABLE', message: 'No model' } : null,
          statusAt: new Date().toISOString(),
          status,
          inReplyTo: null
        }
      } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }

      render(
        <MessageGroup
          messages={[message]}
          partsByMessageId={{
            'report-1': [createScheduledRunReportPart({ ...scheduledRun, report: 'PR #12 needs your review.' })]
          }}
        />
      )

      expect(screen.queryByText(/PR #12 needs your review/)).not.toBeInTheDocument()
      const marker = screen.getByTestId('scheduled-run-report-marker')
      expect(marker).toHaveTextContent('agent.session_delivery.scheduled_run.label Digest')
      expect(screen.queryByTestId('delivered-agent-message')).not.toBeInTheDocument()
      expect(screen.queryByTestId('message-parts-content')).not.toBeInTheDocument()
      expect(within(marker).queryByText('agent.session_delivery.status.failed') !== null).toBe(failed)

      // Multi-select mode takes clicks for selection.
      if (multiSelect) return

      const trigger = within(marker).getByRole('button', { expanded: false })
      fireEvent.click(trigger)
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      const content = screen.getByTestId('scheduled-run-report-content')
      expect(content).toBeVisible()
      expect(within(content).getByText(/PR #12 needs your review/)).toBeInTheDocument()
      if (failed) {
        expect(within(content).getByText('No model')).toBeInTheDocument()
      }

      fireEvent.click(within(marker).getByRole('button', { name: 'agent.session_delivery.scheduled_run.open' }))
      expect(navigateToRoute).toHaveBeenCalledWith({
        path: '/app/scheduled-tasks',
        query: { taskId: 'task-1', runId: 'run-1' }
      })
    }
  )

  it.each([428, 690])('offers the full report task name only when clipped at %i px', (width) => {
    const taskName = 'Operations Review · '.repeat(5) + 'Pacific'
    using clientWidth = vi.spyOn(Element.prototype, 'clientWidth', 'get')
    using scrollWidth = vi.spyOn(Element.prototype, 'scrollWidth', 'get')
    clientWidth.mockReturnValue(width)
    scrollWidth.mockReturnValue(690)
    const scheduledRun = { taskId: 'task-1', taskName, runId: 'run-1', firedAt: '2026-12-14T08:00:00.000Z' }
    const message = {
      ...createMessage('report', 0, 'vertical'),
      role: 'user' as const,
      presentation: 'marker' as const,
      scheduledRunReport: scheduledRun
    }
    render(
      <MessageGroup
        messages={[message]}
        partsByMessageId={{ report: [createScheduledRunReportPart({ ...scheduledRun, report: 'Review complete' })] }}
      />
    )

    const label = within(screen.getByTestId('scheduled-run-report-marker')).getByText(taskName)
    expect(label.getAttribute('title')).toBe(width < 690 ? taskName : null)
  })

  // Catches a forked copy of a report, which has no delivery, falling back to showing the report text.
  it('renders a forked copy of a scheduled run report collapsed and expands on click', () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'vertical',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const scheduledRun = { taskId: 'task-1', taskName: 'Digest', runId: 'run-1', firedAt: '2026-12-14T08:00:00.000Z' }
    const message = {
      ...createMessage('report-copy', 0, 'vertical'),
      role: 'user',
      presentation: 'marker',
      scheduledRunReport: scheduledRun
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }

    const navigateToRoute = vi.fn()
    const viewRun = vi.fn()
    mocks.messageListActions.mockReturnValue({ navigateToRoute, updateMessageUiState: vi.fn() })
    render(
      <ScheduledRunNavigationContext value={viewRun}>
        <MessageGroup
          messages={[message]}
          partsByMessageId={{
            'report-copy': [createScheduledRunReportPart({ ...scheduledRun, report: 'PR #12 needs your review.' })]
          }}
        />
      </ScheduledRunNavigationContext>
    )

    expect(screen.queryByText(/PR #12 needs your review/)).not.toBeInTheDocument()
    const marker = screen.getByTestId('scheduled-run-report-marker')
    expect(marker).toHaveTextContent('agent.session_delivery.scheduled_run.label Digest')
    fireEvent.click(within(marker).getByRole('button', { expanded: false }))
    expect(screen.getByTestId('scheduled-run-report-content')).toHaveTextContent('PR #12 needs your review.')
    fireEvent.click(within(marker).getByRole('button', { name: 'agent.session_delivery.scheduled_run.open' }))
    expect(viewRun).toHaveBeenCalledWith('task-1', 'run-1')
    expect(navigateToRoute).not.toHaveBeenCalled()
  })

  it.each([
    ['failed', 'failed', 'agent.session_delivery.status.failed'],
    ['consumed', 'failed', 'agent.session_delivery.execution_failed'],
    ['consumed', 'interrupted', 'agent.session_delivery.execution_interrupted']
  ] as const)('distinguishes %s delivery from %s execution in the expanded message', (status, outcome, label) => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'vertical',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const message = {
      ...createMessage('delivered-user-failed', 0, 'vertical'),
      role: 'user',
      delivery: {
        version: 1,
        sender: { agentId: 'agent-a', sessionId: 'sender-2' },
        receiver: { agentId: 'agent-b', sessionId: 'target' },
        senderSnapshot: { agentName: 'Agent A', sessionName: 'Sender' },
        receiverSnapshot: { agentName: 'Agent B', sessionName: 'Target' },
        replyPolicy: 'none',
        turnRef: null,
        sourceMessageId: null,
        outcome,
        error: { message: 'Delivery timed out' },
        statusAt: new Date().toISOString(),
        status,
        inReplyTo: null
      }
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }

    const { container } = render(<MessageGroup messages={[message]} />)

    const messageElement = container.querySelector('#message-delivered-user-failed .message')
    expect(messageElement).toHaveClass('message-delivered')
    expect(messageElement).not.toHaveClass('message-user')

    const card = screen.getByTestId('delivered-agent-message')
    const trigger = within(card).getByRole('button', { expanded: true })
    expect(within(trigger).getByText(label)).toBeVisible()
    expect(screen.getByTestId('message-parts-content')).toBeVisible()
  })

  it('surfaces the delivery failure notice with retry through the delivered branch', async () => {
    vi.mocked(ipcApi.request).mockResolvedValue(true)
    mocks.messageListActions.mockReturnValue({
      navigateToRoute: vi.fn(),
      updateMessageUiState: vi.fn()
    })
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'vertical',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const message = {
      ...createMessage('delivered-user-retry', 0, 'vertical'),
      role: 'user',
      topicId: 'agent-session:target',
      delivery: {
        version: 1,
        sender: { agentId: 'agent-a', sessionId: 'sender' },
        receiver: { agentId: 'agent-b', sessionId: 'target' },
        senderSnapshot: { agentName: 'Agent A', sessionName: 'Sender' },
        receiverSnapshot: { agentName: 'Agent B', sessionName: 'Target' },
        replyPolicy: 'none',
        turnRef: null,
        sourceMessageId: null,
        outcome: 'failed',
        error: { code: 'TARGET_UNAVAILABLE', message: 'No model available' },
        statusAt: new Date().toISOString(),
        status: 'failed',
        inReplyTo: null
      }
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }

    const { container } = render(<MessageGroup messages={[message]} />)

    const messageElement = container.querySelector('#message-delivered-user-retry .message')
    expect(messageElement).toHaveClass('message-delivered')

    const card = screen.getByTestId('delivered-agent-message')
    const notice = within(card).getByRole('alert')
    expect(notice).toHaveTextContent('agent.session_delivery.failed.message')
    expect(notice).toHaveTextContent('agent.session_delivery.error.target_unavailable')

    fireEvent.click(within(notice).getByRole('button', { name: 'agent.session_delivery.retry' }))
    await waitFor(() =>
      expect(ipcApi.request).toHaveBeenCalledWith('ai.agent.delivery.retry', {
        sessionId: 'target',
        messageId: 'delivered-user-retry'
      })
    )
  })

  it('expands unopened multiline delivered messages and attachments in capture mode without altering interactive state', () => {
    mocks.messageListActions.mockReturnValue({
      openFile: vi.fn(),
      updateMessageUiState: vi.fn()
    })
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'vertical',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const message = {
      ...createMessage('delivered-capture-1', 0, 'vertical'),
      role: 'user',
      delivery: {
        version: 1,
        sender: { agentId: 'agent-a', sessionId: 'sender' },
        receiver: { agentId: 'agent-b', sessionId: 'target' },
        senderSnapshot: { agentName: 'Agent A', sessionName: 'Sender' },
        receiverSnapshot: { agentName: 'Agent B', sessionName: 'Target' },
        replyPolicy: 'none',
        turnRef: null,
        sourceMessageId: null,
        outcome: 'success',
        error: null,
        statusAt: new Date().toISOString(),
        status: 'consumed',
        inReplyTo: null
      }
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }
    const parts: Record<string, CherryMessagePart[]> = {
      'delivered-capture-1': [
        { type: 'text', text: 'First line preview\nSecond line details\nThird line details' },
        { type: 'file', url: 'file:///tmp/report.pdf', mediaType: 'application/pdf', filename: 'report.pdf' }
      ]
    }

    render(
      <>
        <MessageGroup messages={[message]} partsByMessageId={parts} />
        <MessageGroup captureMode messages={[message]} partsByMessageId={parts} />
      </>
    )

    const cards = screen.getAllByTestId('delivered-agent-message')
    expect(cards).toHaveLength(2)

    const [interactiveCard, captureCard] = cards
    expect(within(interactiveCard).getByRole('button', { expanded: false })).toHaveAttribute('aria-expanded', 'false')
    expect(within(interactiveCard).queryByTestId('message-parts-content')).not.toBeInTheDocument()
    expect(within(interactiveCard).queryByTestId('hoisted-attachment')).not.toBeInTheDocument()

    expect(within(captureCard).getByRole('button', { expanded: true })).toHaveAttribute('aria-expanded', 'true')
    expect(within(captureCard).getByTestId('message-parts-content')).toHaveAttribute(
      'data-part-text',
      'First line preview\nSecond line details\nThird line details'
    )
    expect(within(captureCard).getByTestId('hoisted-attachment')).toHaveTextContent('report.pdf')
  })

  it('keeps component-owned user bubble surface classes without leaking message-user onto delivered messages', () => {
    mocks.messageListActions.mockReturnValue({
      updateMessageUiState: vi.fn()
    })
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'vertical',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'bubble',
      showMessageOutline: false
    })
    const userMessage = {
      ...createMessage('plain-bubble-user-1', 0, 'vertical'),
      role: 'user'
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }

    const { container } = render(<MessageGroup messages={[userMessage]} />)
    const messageElement = container.querySelector('#message-plain-bubble-user-1 .message')
    const bubbleContainer = container.querySelector('#message-plain-bubble-user-1 .message-content-container')

    expect(messageElement).toHaveClass('message-user')
    expect(messageElement).not.toHaveClass('message-delivered')
    expect(bubbleContainer).toHaveClass('bg-[var(--chat-user)]', 'self-end')
  })

  it('selects a message when clicking message content in multi-select mode', () => {
    const selectMessage = vi.fn()
    mocks.messageListActions.mockReturnValue({
      selectMessage,
      updateMessageUiState: vi.fn()
    })
    mocks.messageListSelection.mockReturnValue({
      enabled: true,
      isMultiSelectMode: true,
      selectedMessageIds: []
    })

    const messages = [createMessage('msg-1', 0, 'vertical')]

    const { container } = render(<MessageGroup messages={messages} />)

    const contentContainer = container.querySelector('#message-msg-1 .message-content-container') as HTMLElement
    fireEvent.click(contentContainer)

    expect(selectMessage).toHaveBeenCalledWith('msg-1', true)
  })

  it('notifies parent layout when multi-model group style changes', () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'fold',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'plain',
      showMessageOutline: false
    })
    const onMultiModelMessageStyleChange = vi.fn()
    const updateMessageUiState = vi.fn()
    mocks.messageListActions.mockReturnValue({
      updateMessageUiState
    })
    const messages = [createMessage('msg-1', 0, 'fold'), createMessage('msg-2', 1, 'fold')]

    render(<MessageGroup messages={messages} onMultiModelMessageStyleChange={onMultiModelMessageStyleChange} />)

    const lastMenuCall = mocks.MessageGroupMenuBar.mock.calls.at(-1) as unknown as [
      {
        setMultiModelMessageStyle: (style: MultiModelMessageStyle) => void
      }
    ]
    const menuProps = lastMenuCall[0]
    act(() => {
      menuProps.setMultiModelMessageStyle('horizontal')
    })

    expect(onMultiModelMessageStyleChange).toHaveBeenCalledWith('horizontal')
    expect(updateMessageUiState).toHaveBeenCalledWith('msg-1', { multiModelMessageStyle: 'horizontal' })
    expect(updateMessageUiState).toHaveBeenCalledWith('msg-2', { multiModelMessageStyle: 'horizontal' })
  })

  it('selects a newly added assistant sibling in fold layout', async () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'fold',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'plain',
      showMessageOutline: false
    })
    const updateMessageUiState = vi.fn()
    mocks.messageListActions.mockReturnValue({
      setActiveBranch: vi.fn(),
      updateMessageUiState
    })

    const messages = [createMessage('msg-1', 0, 'fold'), createMessage('msg-2', 1, 'fold')]
    const newModelMessage = {
      ...createMessage('msg-3', 2, 'fold'),
      createdAt: '2026-01-01T00:00:01.000Z',
      status: 'pending'
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }

    const { rerender } = render(<MessageGroup messages={messages} />)

    rerender(<MessageGroup messages={[...messages, newModelMessage]} />)

    await waitFor(() => {
      expect(mocks.MessageGroupMenuBar).toHaveBeenLastCalledWith(
        expect.objectContaining({
          selectMessageId: 'msg-3'
        }),
        undefined
      )
    })
    expect(updateMessageUiState).toHaveBeenCalledWith('msg-3', expect.objectContaining({ foldSelected: true }))
  })

  it('follows the active branch message when a multi-model group keeps the same columns', async () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'fold',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'plain',
      showMessageOutline: false
    })
    const updateMessageUiState = vi.fn()
    mocks.messageListActions.mockReturnValue({
      setActiveBranch: vi.fn(),
      updateMessageUiState
    })

    const messages = [
      { ...createMessage('model-a', 0, 'fold'), isActiveBranch: true },
      { ...createMessage('model-b', 1, 'fold'), isActiveBranch: false }
    ]

    const { rerender } = render(<MessageGroup messages={messages} />)

    rerender(
      <MessageGroup
        messages={[
          { ...messages[0], isActiveBranch: false },
          { ...messages[1], isActiveBranch: true }
        ]}
      />
    )

    await waitFor(() => {
      expect(mocks.MessageGroupMenuBar).toHaveBeenLastCalledWith(
        expect.objectContaining({
          selectMessageId: 'model-b'
        }),
        undefined
      )
    })
  })

  it('browses another reply without changing context while the active reply continues streaming', async () => {
    mocks.settings.mockReturnValue({
      multiModelMessageStyle: 'fold',
      gridColumns: 2,
      gridPopoverTrigger: 'click',
      messageFont: 'system',
      fontSize: 14,
      messageStyle: 'plain',
      showMessageOutline: false
    })
    const setActiveBranch = vi.fn().mockResolvedValue(undefined)
    const updateMessageUiState = vi.fn()
    mocks.messageListActions.mockReturnValue({
      setActiveBranch,
      updateMessageUiState
    })
    const streamingMessage = {
      ...createMessage('model-a', 0, 'fold'),
      isActiveBranch: true,
      status: 'pending'
    } as MessageListItem & { index: number; multiModelMessageStyle: MultiModelMessageStyle }
    const otherMessage = {
      ...createMessage('model-b', 1, 'fold'),
      isActiveBranch: false
    }

    const { container, rerender } = render(<MessageGroup messages={[streamingMessage, otherMessage]} />)
    const lastMenuCall = mocks.MessageGroupMenuBar.mock.calls.at(-1) as unknown as [
      {
        setSelectedMessage: (message: MessageListItem) => void
      }
    ]
    const menuProps = lastMenuCall[0]

    act(() => {
      menuProps.setSelectedMessage(otherMessage)
    })

    await waitFor(() => expect(container.querySelector('#message-model-b')).toHaveClass('selected'))

    rerender(<MessageGroup messages={[{ ...streamingMessage }, { ...otherMessage }]} />)

    expect(container.querySelector('#message-model-b')).toHaveClass('selected')
    expect(container.querySelector('#message-model-a')).not.toHaveClass('selected')
    const contextByMessageId = new Map(
      mocks.MessageHeader.mock.calls.map(([props]) => [props.message.id, props.isGroupContextMessage])
    )
    expect(contextByMessageId.get('model-a')).toBe(true)
    expect(contextByMessageId.get('model-b')).toBe(false)
    expect(setActiveBranch).not.toHaveBeenCalled()
  })

  it.each([
    { activeId: 'model-a', visibleId: 'model-b', scenario: 'restores browsing on the same branch' },
    { activeId: 'model-c', visibleId: 'model-c', scenario: 'follows a branch changed while unmounted' }
  ])('$scenario after remounting', ({ activeId, visibleId }) => {
    mocks.settings.mockReturnValue({ ...mocks.settings(), multiModelMessageStyle: 'fold' })
    const setActiveBranch = vi.fn()
    mocks.messageListActions.mockReturnValue({
      setActiveBranch,
      updateMessageUiState: updateCachedMessageUiState
    })
    mocks.messageListUiSelectors.mockReturnValue({ getMessageUiState: getCachedMessageUiState })
    const messages = ['model-a', 'model-b', 'model-c'].map((id, index) => ({
      ...createMessage(id, index, 'fold'),
      isActiveBranch: id === 'model-a'
    }))
    const firstRender = render(<MessageGroup messages={messages} />)
    const [menuProps] = mocks.MessageGroupMenuBar.mock.calls.at(-1) as unknown as [
      { setSelectedMessage: (message: MessageListItem) => void }
    ]

    act(() => menuProps.setSelectedMessage(messages[1]))
    expect(firstRender.container.querySelector('#message-model-b')).toHaveClass('selected')
    firstRender.unmount()

    const { container } = render(
      <MessageGroup messages={messages.map((message) => ({ ...message, isActiveBranch: message.id === activeId }))} />
    )

    expect(container.querySelector(`#message-${visibleId}`)).toHaveClass('selected')
    expect(container.querySelectorAll('.selected')).toHaveLength(1)
    const contextByMessageId = new Map(
      mocks.MessageHeader.mock.calls.map(([props]) => [props.message.id, props.isGroupContextMessage])
    )
    expect(contextByMessageId.get(activeId)).toBe(true)
    expect(setActiveBranch).not.toHaveBeenCalled()
  })

  it.each(['mounted', 'unmounted'])('follows navigation after the active reply changes while %s', (scenario) => {
    mocks.settings.mockReturnValue({ ...mocks.settings(), multiModelMessageStyle: 'fold' })
    const setActiveBranch = vi.fn()
    mocks.messageListActions.mockReturnValue({
      setActiveBranch,
      updateMessageUiState: updateCachedMessageUiState
    })
    mocks.messageListUiSelectors.mockReturnValue({ getMessageUiState: getCachedMessageUiState })
    const messages = ['model-a', 'model-b'].map((id, index) => ({
      ...createMessage(id, index, 'fold'),
      isActiveBranch: id === 'model-a'
    }))
    const firstRender = render(<MessageGroup messages={messages} />)
    const [menuProps] = mocks.MessageGroupMenuBar.mock.calls.at(-1) as unknown as [
      { setSelectedMessage: (message: MessageListItem) => void }
    ]

    act(() => menuProps.setSelectedMessage(messages[1]))
    const activeB = (
      <MessageGroup messages={messages.map((message) => ({ ...message, isActiveBranch: message.id === 'model-b' }))} />
    )
    if (scenario === 'mounted') {
      firstRender.rerender(activeB)
      firstRender.unmount()
    } else {
      firstRender.unmount()
      render(activeB).unmount()
    }

    const { container } = render(
      <MessageGroup messages={messages.map((message) => ({ ...message, isActiveBranch: message.id === 'model-a' }))} />
    )

    // Fold layout shows only the reply whose wrapper has the selected class.
    expect(container.querySelector('#message-model-a')).toHaveClass('selected')
    expect(container.querySelector('#message-model-b')).not.toHaveClass('selected')
  })

  it('changes the active branch when a grouped reply is selected for context', async () => {
    const setActiveBranch = vi.fn()
    mocks.messageListActions.mockReturnValue({
      setActiveBranch,
      updateMessageUiState: vi.fn()
    })
    const messages = [createMessage('model-a', 0, 'grid'), createMessage('model-b', 1, 'grid')]

    render(<MessageGroup messages={messages} />)

    const modelBMenuProps = mocks.MessageMenuBar.mock.calls
      .map(([props]) => props)
      .find((props) => props.message.id === 'model-b')
    expect(modelBMenuProps).toBeDefined()

    act(() => modelBMenuProps?.onSelectContext?.('model-b'))

    await waitFor(() => {
      expect(setActiveBranch).toHaveBeenCalledWith('model-b')
    })
  })

  it('applies rapid context selections in click order so the last selection wins', async () => {
    const firstSelection = createDeferred()
    const setActiveBranch = vi.fn((messageId: string) =>
      messageId === 'model-b' ? firstSelection.promise : Promise.resolve()
    )
    mocks.messageListActions.mockReturnValue({
      setActiveBranch,
      updateMessageUiState: vi.fn()
    })
    const messages = [
      { ...createMessage('model-a', 0, 'grid'), isActiveBranch: true },
      { ...createMessage('model-b', 1, 'grid'), isActiveBranch: false }
    ]

    render(<MessageGroup messages={messages} />)

    const menuPropsByMessageId = new Map(
      mocks.MessageMenuBar.mock.calls.map(([props]) => [props.message.id, props] as const)
    )
    act(() => menuPropsByMessageId.get('model-b')?.onSelectContext?.('model-b'))
    act(() => menuPropsByMessageId.get('model-a')?.onSelectContext?.('model-a'))

    await waitFor(() => {
      expect(setActiveBranch).toHaveBeenCalledTimes(1)
      expect(setActiveBranch).toHaveBeenLastCalledWith('model-b')
    })

    await act(async () => firstSelection.resolve())

    await waitFor(() => {
      expect(setActiveBranch).toHaveBeenNthCalledWith(2, 'model-a')
    })
  })
})
