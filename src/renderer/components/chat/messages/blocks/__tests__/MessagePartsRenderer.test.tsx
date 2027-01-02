import { projectionIpc } from '@test-mocks/renderer/ProjectionIpc'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ProjectionReaderProvider } from '@renderer/hooks/agent/ProjectionReaderProvider'
import { toAgentSessionUIMessage } from '@renderer/hooks/useAgentSessionParts'
import { projectAgentTimeline } from '@renderer/pages/agents/messages/agentTimeline'
import { MessageProjectionService } from '@renderer/services/aiTransport/MessageProjectionService'
import {
  getCachedMessageUiState,
  invalidateCachedMessageUiStates,
  updateCachedMessageUiState
} from '@renderer/services/messageUiStateCache'
import { readComposerFileTokenIdSuffix } from '@renderer/utils/message/composerFileTokenSource'
import type { ChildPartPlacement, LivePartPatch } from '@shared/ai/messageProjection'
import { UpdateAgentSessionMessageSchema } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionMessageEntity } from '@shared/data/types/agent'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { CherryMessagePart } from '@shared/data/types/message'
import { CherryTextMetaSchema } from '@shared/data/types/uiParts'

import { KeyedMessageActivityStore } from '../../hooks/useMessageActivityState'
import { MessageListProvider } from '../../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListItem, type MessageListProviderValue } from '../../types'
import { MessagePartsScopeProvider, PartsProvider } from '../MessagePartsContext'
import type * as PlaceholderBlockModule from '../PlaceholderBlock'
import type * as ToolBlockGroupModule from '../ToolBlockGroup'

const mockThinkingBlockMounted = vi.hoisted(() => vi.fn())
const mockMainTextRender = vi.hoisted(() => vi.fn())
const mockReadText = vi.hoisted(() => vi.fn())
const mockUsePlaceholderElapsedMs = vi.hoisted(() => vi.fn(() => 1000))
const mockMessageToolsRender = vi.hoisted(() => vi.fn())

type MainTextBlockModule = {
  buildUserMessagePreview: (content: string) => { content: string; isTruncated: boolean }
  default: React.ComponentType<any>
}

vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }) }
}))
vi.mock('@data/hooks/usePreference', () => ({ usePreference: vi.fn(() => [false, vi.fn()]) }))

// Mocked as a real external store, so a renderer that re-subscribes to topic
// stream state re-renders from this source alone — the #19716 fan-out.
const topicStreamStore = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  let snapshot = {
    status: undefined as string | undefined,
    activeExecutions: [] as unknown[],
    awaitingApprovalAnchors: [] as unknown[],
    isPending: false,
    isFulfilled: false,
    markSeen: () => {}
  }
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getSnapshot: () => snapshot,
    setStatus: (status: string | undefined) => {
      snapshot = { ...snapshot, status }
      listeners.forEach((listener) => listener())
    }
  }
})
vi.mock('@renderer/hooks/useTopicStreamStatus', async () => {
  const { useSyncExternalStore } = await import('react')
  return {
    useTopicStreamStatus: () => useSyncExternalStore(topicStreamStore.subscribe, topicStreamStore.getSnapshot)
  }
})
vi.mock('@renderer/types/file', () => ({
  COMPOSER_FILE_KIND: { PASTED_TEXT: 'pasted-text' }
}))

vi.mock('motion/react', () => {
  const Div = ({ ref, children, variants, initial, animate, style, ...props }: any) => {
    const target = typeof animate === 'string' ? variants?.[animate] : animate
    const opacity = target?.opacity
    const x = target?.x
    const duration = target?.transition?.duration
    return (
      <div
        ref={ref}
        data-motion-state={typeof animate === 'string' ? animate : undefined}
        data-motion-duration={duration}
        style={{
          ...style,
          ...(opacity === undefined ? {} : { opacity }),
          ...(x === undefined ? {} : { transform: x === 0 ? 'none' : `translateX(${x}px)` })
        }}
        {...props}>
        {children}
      </div>
    )
  }
  const proxy = new Proxy(
    { div: Div, create: (Component: any) => Component },
    { get: (target, key) => (target as any)[key] ?? Div }
  )
  return { AnimatePresence: ({ children }: any) => <>{children}</>, motion: proxy }
})

vi.mock('@renderer/components/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: any) => <>{children}</>
}))

vi.mock('@renderer/components/icons/FallbackFavicon', () => ({
  __esModule: true,
  default: ({ hostname }: { hostname: string }) => <span data-hostname={hostname} />
}))

vi.mock('react-i18next', () => {
  const translation = {
    t: (key: string, params?: Record<string, number | string>) => {
      const count = Number(params?.count ?? 0)
      if (key === 'message.tools.placeholder.prompt_progress')
        return `Reading the conversation… ${params?.percent} (~${params?.eta} left)`
      if (key === 'message.tools.placeholder.elapsed.seconds') return `${params?.seconds} seconds`
      if (key === 'message.tools.groupHeader') return `${count} tool calls`
      if (key === 'message.tools.digest.readFiles') return count === 1 ? 'Read 1 file' : `Read ${count} files`
      if (key === 'message.tools.digest.searches') return count === 1 ? '1 search' : `${count} searches`
      if (key === 'message.tools.digest.webLookups') return count === 1 ? '1 web lookup' : `${count} web lookups`
      if (key === 'message.tools.digest.exploredFiles')
        return count === 1 ? 'Explored 1 file' : `Explored ${count} files`
      if (key === 'message.tools.digest.failedCount') return `${count} failed`
      if (key === 'message.tools.digest.waitingApproval') return 'Waiting for approval'
      if (key === 'message.tools.digest.waitingApprovalCount') return `Waiting for approval (${count})`
      if (key === 'message.tools.digest.separator') return ', '
      if (key === 'message.processing') return 'Processing'
      if (key === 'agent_session_fork.continue_in_source') return 'Continue in the original chat'
      if (key === 'message.tools.processed') return 'Processed'
      if (key === 'message.tools.error') return 'Error'
      if (key === 'message.tools.sessionCreate.created') return 'Session created'
      if (key === 'message.tools.sessionCreate.open') return 'Open session'
      if (key === 'message.tools.sessionCreate.untitled') return 'Untitled session'
      if (key === 'message.tools.sessionSend.sent') return 'Sent to'
      if (key === 'chat.artifacts.file_changes') return 'File changes'
      if (key === 'chat.profile_pane.tabs.outputs') return 'Outputs'
      if (key === 'common.preview') return 'Preview'
      if (key === 'common.close') return 'Close'
      if (key === 'message.message.user_content.expand') return 'Expand'
      if (key === 'message.message.user_content.collapse') return 'Collapse'
      if (key === 'common.expand') return 'Expand'
      if (key === 'common.collapse') return 'Collapse'
      if (key === 'common.reasoning_content') return 'Reasoning content'
      if (key === 'message.tools.collapse') return '收起'
      if (key === 'chat.input.tools.open_file') return 'Open File'
      if (key === 'chat.input.tools.open_with') return 'Open with'
      if (key === 'chat.input.tools.open_file_error') return 'Failed to open file'
      return key
    }
  }
  return { initReactI18next: { type: '3rdParty', init: vi.fn() }, useTranslation: () => translation }
})

vi.mock('@iconify/react', () => ({
  addCollection: vi.fn(),
  Icon: ({ icon }: { icon: string }) => <span data-icon={icon} />
}))

vi.mock('@renderer/components/chat/messages/markdown/ChatMarkdown', () => ({
  __esModule: true,
  default: ({ block, postProcess }: any) => (
    <div data-testid="mock-markdown" data-status={block.status}>
      {postProcess ? postProcess(block.content) : block.content}
    </div>
  ),
  MarkdownBlockContext: React.createContext(null)
}))

vi.mock('../MainTextBlock', async (importOriginal) => {
  const actual = await importOriginal<MainTextBlockModule>()
  const ActualMainTextBlock = actual.default

  return {
    ...actual,
    default: function MainTextBlockMock(props: any) {
      mockMainTextRender(props)
      return <ActualMainTextBlock {...props} />
    }
  }
})

vi.mock('../ImageBlock', () => ({
  __esModule: true,
  default: ({ images, isSingle }: any) => (
    <div data-testid="mock-image-block" data-images={JSON.stringify(images)} data-single={String(isSingle)} />
  )
}))

vi.mock('../../tools/registry/resolveToolRoute', async (importOriginal) => {
  const actual = await importOriginal<Record<string, any>>()
  return {
    ...actual,
    canRenderToolCall: (view: any) =>
      view?.identity?.displayName !== 'unknown_provider_tool' && actual.canRenderToolCall(view)
  }
})

vi.mock('../../tools/frame/ToolPartRenderer', async () => {
  const { getToolCallRawOutput } = await import('../../tools/model/toolCallView')
  const { toolPhaseToStatus } = await import('../../tools/shared/GenericTools')
  return {
    __esModule: true,
    default: ({ view }: any) => {
      mockMessageToolsRender(view)
      const name = view?.identity?.displayName ?? ''
      const status = toolPhaseToStatus(view.execution.phase)
      const canRender =
        name !== 'report_artifacts' && !name.endsWith('__report_artifacts') && name !== 'unknown_provider_tool'
      const rawOutput = getToolCallRawOutput(view) as Record<string, unknown> | undefined
      const answers =
        (view?.input as Record<string, unknown> | undefined)?.answers ??
        (rawOutput && typeof rawOutput === 'object' ? rawOutput.answers : undefined)
      const isTransientUnansweredAskUserQuestion =
        name === 'AskUserQuestion' &&
        ['pending', 'invoking', 'streaming'].includes(status) &&
        Object.keys((answers as Record<string, unknown>) ?? {}).length === 0

      return canRender && !isTransientUnansweredAskUserQuestion ? (
        <div
          data-testid="mock-message-tools"
          data-status={status}
          data-tool-type={view.identity.toolType}
          data-tool-name={name}
          data-description={(view.input as Record<string, unknown> | undefined)?.description}
          data-server-name={view.identity.mcp?.serverName ?? ''}
        />
      ) : null
    }
  }
})

vi.mock('../../frame/MessageVideo', () => ({
  __esModule: true,
  default: ({ url, filePath }: any) => (
    <div data-testid="mock-message-video" data-url={url ?? ''} data-file-path={filePath ?? ''} />
  )
}))

vi.mock('../ErrorBlock', () => ({
  __esModule: true,
  default: ({ error }: any) => <div data-testid="mock-error-block" data-error-message={error?.message ?? ''} />
}))

// The mock keeps the real disclosure hook (same leaf key and scope resolution
// as production) so turn-end resets of the inner reasoning choice are actually
// exercised; content stays in the DOM like the real hidden panel.
vi.mock('../ThinkingBlock', async () => {
  const { CompactLivePreviewContext, useMessageDisclosureState } = await import('../../hooks/useMessageDisclosureState')
  const { useMessageRenderConfig } = await import('../../MessageListProvider')
  return {
    __esModule: true,
    ThinkingBlockContent: ({ content, isStreaming }: any) => (
      <div data-testid="mock-thinking-content" data-streaming={String(!!isStreaming)}>
        {content}
      </div>
    ),
    default: function ThinkingBlockMock({ id, content, isStreaming }: any) {
      const { thoughtAutoCollapse } = useMessageRenderConfig()
      const compactPreview = React.use(CompactLivePreviewContext)
      const [isExpanded, setIsExpanded] = useMessageDisclosureState(
        `reasoning:${id}`,
        !compactPreview && !thoughtAutoCollapse
      )
      React.useEffect(() => {
        mockThinkingBlockMounted()
      }, [])
      return (
        <div
          data-testid="mock-thinking-block"
          data-streaming={String(!!isStreaming)}
          data-expanded={String(isExpanded)}
          aria-expanded={isExpanded}
          onClick={() => setIsExpanded((expanded: boolean) => !expanded)}>
          {content}
        </div>
      )
    }
  }
})

vi.mock('../../frame/MessageAttachments', () => ({
  __esModule: true,
  default: ({ name, handle }: any) => (
    <div data-testid="mock-attachments" data-file-name={name ?? ''} data-handle={JSON.stringify(handle)} />
  )
}))

vi.mock('../ToolBlockGroup', async (importOriginal) => {
  const original = await importOriginal<typeof ToolBlockGroupModule>()
  const { toolPhaseToStatus } = await import('../../tools/shared/GenericTools')
  return {
    ...original,
    ToolBlockGroupContent: ({ items }: any) => (
      <div data-testid="mock-tool-group-content" data-count={items?.length ?? 0}>
        {items?.map((item: any) => (
          <div
            key={item.id}
            data-testid="mock-message-tools"
            data-status={toolPhaseToStatus(item.view.execution.phase)}
            data-tool-name={item.view.identity.displayName}
          />
        ))}
      </div>
    )
  }
})

vi.mock('../CompactBlock', () => ({
  __esModule: true,
  default: ({ content, compactedContent }: any) => (
    <div data-testid="mock-compact-block">
      {content}|{compactedContent}
    </div>
  )
}))

vi.mock('../TranslationBlock', () => ({
  __esModule: true,
  default: ({ content, isStreaming, onDelete }: any) => (
    <div
      data-testid="mock-translation-block"
      data-streaming={String(!!isStreaming)}
      data-has-delete={String(!!onDelete)}
      onClick={onDelete}>
      {content}
    </div>
  )
}))

vi.mock('../BlockErrorFallback', () => ({ __esModule: true, default: () => null }))
vi.mock('../PlaceholderBlock', async (importOriginal) => ({
  ...(await importOriginal<typeof PlaceholderBlockModule>()),
  formatPlaceholderElapsed: () => '1 second',
  usePlaceholderElapsedMs: mockUsePlaceholderElapsedMs
}))

import MessagePartsRenderer, { getHoistedAttachments } from '../MessagePartsRenderer'

const msg = (overrides: Partial<MessageListItem> = {}): MessageListItem => ({
  id: 'msg-1',
  role: 'assistant',
  assistantId: 'a',
  topicId: 't',
  createdAt: '2026-01-01T00:00:00Z',
  status: 'success',
  ...overrides
})

const preloadApi = window.api
let activityStore: KeyedMessageActivityStore

const renderPartsTree = (
  parts: CherryMessagePart[],
  message: MessageListItem = msg(),
  actions: MessageListProviderValue['actions'] = {},
  renderConfig: MessageListProviderValue['state']['renderConfig'] = defaultMessageRenderConfig,
  history: Array<{ message: MessageListItem; parts: CherryMessagePart[] }> = [],
  hoistAttachments = false
) => {
  const value: MessageListProviderValue = {
    state: {
      topic: { id: message.topicId, name: 'Topic' } as MessageListProviderValue['state']['topic'],
      messages: [...history.map((entry) => entry.message), message],
      partsByMessageId: Object.fromEntries([
        ...history.map((entry) => [entry.message.id, entry.parts]),
        [message.id, parts]
      ]),
      messageNavigation: 'none',
      estimateSize: 400,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig,
      messageActivityStore: activityStore,
      getMessageActivityState: activityStore.getSnapshot
    },
    actions,
    meta: { selectionLayer: false }
  }

  return (
    <MessageListProvider value={value}>
      <PartsProvider value={{ [message.id]: parts }}>
        <MessagePartsRenderer message={message} hoistAttachments={hoistAttachments} />
      </PartsProvider>
    </MessageListProvider>
  )
}

const renderParts = (
  parts: CherryMessagePart[],
  message: MessageListItem = msg(),
  actions: MessageListProviderValue['actions'] = {},
  renderConfig: MessageListProviderValue['state']['renderConfig'] = defaultMessageRenderConfig,
  history: Array<{ message: MessageListItem; parts: CherryMessagePart[] }> = [],
  hoistAttachments = false
) => render(renderPartsTree(parts, message, actions, renderConfig, history, hoistAttachments))

function activateTurn(status?: Parameters<KeyedMessageActivityStore['update']>[2]): void {
  act(() => {
    activityStore.update(['msg-1'], status === 'awaiting-approval' ? ['msg-1'] : [], status)
  })
}

function finishTurn(status: Parameters<KeyedMessageActivityStore['update']>[2]): void {
  act(() => {
    activityStore.update([], [], status)
  })
}

function expandCollapsedLiveToolGroups(): void {
  for (const group of screen.getAllByTestId('live-tool-group')) {
    const trigger = group.querySelector<HTMLButtonElement>('button[aria-expanded="false"]')
    if (trigger) fireEvent.click(trigger)
  }
}

function expandClosedProcesses(): void {
  for (const trigger of screen.queryAllByTestId('live-tool-group-header')) {
    if (trigger.getAttribute('aria-expanded') === 'false') fireEvent.click(trigger)
  }
}

function expectNodeBefore(node: Element, followingNode: Element): void {
  expect(node.compareDocumentPosition(followingNode) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
}

function latestMainTextProps(partIndex: number): any {
  const partId = `msg-1-part-${partIndex}`
  return [...mockMainTextRender.mock.calls].reverse().find(([props]) => props.id === partId)?.[0]
}

function toolPart(toolCallId: string, state = 'output-available', toolName = toolCallId) {
  return {
    type: 'dynamic-tool',
    toolCallId,
    toolName,
    state,
    input: { path: `${toolCallId}.txt` },
    output: state === 'output-available' ? {} : undefined
  }
}

describe('MessagePartsRenderer', () => {
  beforeEach(() => {
    invalidateCachedMessageUiStates(['msg-1'])
    activityStore = new KeyedMessageActivityStore()
    topicStreamStore.setStatus(undefined)
    mockThinkingBlockMounted.mockClear()
    mockMainTextRender.mockClear()
    mockReadText.mockReset()
    mockReadText.mockResolvedValue('Pasted text preview')
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        ...preloadApi,
        ...window.api,
        ipcApi: {
          ...preloadApi.ipcApi,
          request: async (route: string, input: { path: string }) =>
            route === 'file.read_text'
              ? { ok: true, data: await mockReadText(input.path) }
              : preloadApi.ipcApi.request(route, input)
        }
      }
    })
    mockUsePlaceholderElapsedMs.mockClear()
    mockMessageToolsRender.mockClear()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shows the reply and file in a simplified list alongside a list with process details', () => {
    const parts = [
      { type: 'reasoning', text: 'Internal thinking', state: 'done' },
      toolPart('read'),
      { type: 'file', mediaType: 'image/png', url: 'https://example.test/result.png' },
      { type: 'text', text: '…' },
      toolPart('write'),
      { type: 'text', text: 'Here is your result.' }
    ] as CherryMessagePart[]
    render(
      <>
        <section aria-label="Reply">
          {renderPartsTree(parts, msg(), {}, { ...defaultMessageRenderConfig, presentation: 'simplified' })}
        </section>
        <section aria-label="Details">
          {renderPartsTree(parts, msg({ id: 'child-message', topicId: 'child-topic' }))}
        </section>
      </>
    )

    const reply = within(screen.getByRole('region', { name: 'Reply' }))
    expect(reply.getByText('Here is your result.')).toBeVisible()
    expect(reply.getByTestId('mock-image-block')).toBeVisible()
    expect(reply.queryByText('…')).not.toBeInTheDocument()
    expect(reply.queryByTestId('completed-process-trigger')).not.toBeInTheDocument()
    expect(
      within(screen.getByRole('region', { name: 'Details' })).getByTestId('completed-process-trigger')
    ).toBeVisible()
  })

  it('shows the final failure without the failed tool trace', () => {
    renderParts(
      [
        toolPart('read', 'output-error'),
        { type: 'data-error', data: { name: 'AgentRuntimeError', message: 'Could not open this file' } }
      ] as CherryMessagePart[],
      msg({ status: 'error' }),
      {},
      { ...defaultMessageRenderConfig, presentation: 'simplified' }
    )

    expect(screen.getByTestId('mock-error-block')).toHaveAttribute('data-error-message', 'Could not open this file')
    expect(screen.queryByTestId('completed-process-trigger')).not.toBeInTheDocument()
  })

  it('shows a plain waiting state for addressed tool work and keeps a later approval actionable', async () => {
    const ipc = projectionIpc()
    const store = new MessageProjectionService()
    const target = { kind: 'topic', topicId: 't' } as const
    const stop = store.subscribe(target, () => {})
    const attachment = ipc.attachments[0]
    const part = {
      type: 'dynamic-tool',
      toolName: 'Bash',
      toolCallId: 'command',
      state: 'input-available',
      input: { command: 'pwd' }
    } as const
    const row = { id: 'msg-1', role: 'assistant' as const, partIds: ['command-part'], parts: [part] }
    try {
      await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [row] }))
      activateTurn('streaming')
      render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(
            row.parts,
            msg({ status: 'pending', partIds: row.partIds }),
            {},
            {
              ...defaultMessageRenderConfig,
              presentation: 'simplified'
            }
          )}
        </ProjectionReaderProvider>
      )
      expect(await screen.findByRole('status')).toBeVisible()
      expect(screen.queryByTestId('live-tool-group')).not.toBeInTheDocument()

      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'topic',
          type: 'parts',
          revision: 1,
          patches: [
            {
              type: 'part-put',
              partId: 'command-part',
              part: { ...part, state: 'approval-requested', approval: { id: 'approval-1' } }
            }
          ]
        })
      )
      activateTurn('awaiting-approval')
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-tool-name', 'Bash')
      expect(screen.queryByTestId('live-tool-group')).not.toBeInTheDocument()
      expect(screen.queryByRole('status')).not.toBeInTheDocument()
    } finally {
      cleanup()
      stop()
    }
  })

  describe('leaf rendering', () => {
    it('does not rerender unrelated message content when another message becomes active', () => {
      const firstMessage = msg({ id: 'msg-1' })
      const secondMessage = msg({ id: 'msg-2' })
      const messages = [firstMessage, secondMessage]
      const partsByMessageId = {
        'msg-1': [{ type: 'text', text: 'First' }] as CherryMessagePart[],
        'msg-2': [{ type: 'text', text: 'Second' }] as CherryMessagePart[]
      }
      const store = new KeyedMessageActivityStore()
      const updateCommits = new Map<string, number>()
      const value: MessageListProviderValue = {
        state: {
          topic: { id: 't', name: 'Topic' } as MessageListProviderValue['state']['topic'],
          messages,
          partsByMessageId,
          messageNavigation: 'none',
          estimateSize: 400,
          overscan: 0,
          loadOlderDelayMs: 0,
          loadingResetDelayMs: 0,
          renderConfig: defaultMessageRenderConfig,
          messageActivityStore: store,
          getMessageActivityState: store.getSnapshot
        },
        actions: {},
        meta: { selectionLayer: false }
      }

      render(
        <MessageListProvider value={value}>
          {messages.map((message) => (
            <React.Profiler
              key={message.id}
              id={message.id}
              onRender={(id, phase) => {
                if (phase === 'update') updateCommits.set(id, (updateCommits.get(id) ?? 0) + 1)
              }}>
              <MessagePartsRenderer message={message} />
            </React.Profiler>
          ))}
        </MessageListProvider>
      )

      // A topic-level change must reach no leaf at all: renderers read activity
      // only through the keyed store.
      act(() => {
        topicStreamStore.setStatus('streaming')
      })

      expect(updateCommits.get('msg-1') ?? 0).toBe(0)
      expect(updateCommits.get('msg-2') ?? 0).toBe(0)

      act(() => {
        store.update(['msg-1'], [], 'streaming')
      })

      expect(updateCommits.get('msg-1') ?? 0).toBeGreaterThan(0)
      expect(updateCommits.get('msg-2') ?? 0).toBe(0)
    })

    it('lets the provider activeTurnStatus renderer replace the processing placeholder', async () => {
      const message = msg({ status: 'pending' })
      const treeWith = (activeTurnStatus: MessageListProviderValue['state']['activeTurnStatus']) => (
        <MessageListProvider
          value={{
            state: {
              topic: { id: message.topicId, name: 'Topic' } as MessageListProviderValue['state']['topic'],
              messages: [message],
              partsByMessageId: { [message.id]: [] },
              messageNavigation: 'none',
              estimateSize: 400,
              overscan: 0,
              loadOlderDelayMs: 0,
              loadingResetDelayMs: 0,
              renderConfig: defaultMessageRenderConfig,
              activeTurnStatus,
              messageActivityStore: activityStore,
              getMessageActivityState: activityStore.getSnapshot
            },
            actions: {},
            meta: { selectionLayer: false }
          }}>
          <PartsProvider value={{ [message.id]: [] }}>
            <MessagePartsRenderer message={message} />
          </PartsProvider>
        </MessageListProvider>
      )

      // Not processing → renderer is not invoked at all.
      finishTurn('done')
      const idle = render(treeWith(() => <div data-testid="active-turn-status">Retrying 3/10</div>))
      expect(screen.queryByTestId('active-turn-status')).toBeNull()
      expect(screen.queryByRole('status')).toBeNull()
      idle.unmount()

      // Active + renderer returns its own node → it replaces the placeholder.
      activateTurn()
      const replaced = render(treeWith(() => <div data-testid="active-turn-status">Retrying 3/10</div>))
      expect(screen.getByTestId('active-turn-status')).toBeInTheDocument()
      expect(screen.queryByRole('status')).toBeNull()
      replaced.unmount()

      // Active + renderer falls back to the placeholder → the placeholder shows.
      render(treeWith((placeholder) => <>{placeholder}</>))
      expect(await screen.findByRole('status')).toBeInTheDocument()
    })

    it('retires the wait once the answer starts, including after an approval', async () => {
      activateTurn('streaming')
      renderParts([{ type: 'text', text: 'Partial reply ', state: 'streaming' }], msg({ status: 'pending' }))

      expect(await screen.findByText('Partial reply')).toBeVisible()
      expect(screen.queryByRole('status')).toBeNull()

      activateTurn('awaiting-approval')
      expect(screen.queryByRole('status')).toBeNull()

      activateTurn('streaming')
      expect(screen.queryByRole('status')).toBeNull()

      finishTurn('done')
      expect(screen.queryByRole('status')).toBeNull()
    })

    it.each([false, true])(
      'hands off the reply placeholder with intermediate prose set to %s',
      async (keepIntermediateAssistantText) => {
        activateTurn('streaming')
        const message = msg({ status: 'pending' })
        const config = { ...defaultMessageRenderConfig, keepIntermediateAssistantText }
        const reasoning: CherryMessagePart = { type: 'reasoning', text: 'Checking options', state: 'streaming' }
        const prose: CherryMessagePart = { type: 'text', text: 'I will check the result.', state: 'done' }
        const tool: CherryMessagePart = {
          type: 'dynamic-tool',
          toolName: 'Read',
          toolCallId: 'read',
          state: 'input-streaming',
          input: undefined
        }
        const { rerender } = renderParts([reasoning], message, {}, config)
        expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'false')
        expect(screen.getByTestId('process-header')).toHaveTextContent('stream.thinking')
        expect(screen.getByTestId('live-process-latest-row')).toHaveTextContent('Checking options')
        expect(screen.queryByRole('status')).toBeNull()

        const settledReasoning = { ...reasoning, state: 'done' } satisfies CherryMessagePart
        rerender(renderPartsTree([settledReasoning, prose], message, {}, config))
        expect(screen.getByText(prose.text)).toBeInTheDocument()
        expect(screen.queryByRole('status')).toBeNull()

        const process = [settledReasoning, prose, tool]
        rerender(renderPartsTree([...process, { type: 'text', text: '', state: 'streaming' }], message, {}, config))
        expect(screen.queryByRole('status')).toBeNull()

        rerender(
          renderPartsTree(
            [...process, { type: 'text', text: 'Here is the result. ', state: 'streaming' }],
            message,
            {},
            config
          )
        )
        expect(await screen.findByText('Here is the result.')).toBeVisible()
        expect(screen.queryByRole('status')).toBeNull()
      }
    )

    it('folds settled process groups before a steer and keeps prose and the focused tool in place', async () => {
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'topic', topicId: 't' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const call = {
        type: 'dynamic-tool',
        toolName: 'Read',
        toolCallId: 'held',
        input: { path: '/a' },
        state: 'input-available'
      } as const
      const source: CherryUIMessage = {
        id: 'msg-1',
        role: 'assistant',
        parts: [
          { ...call, toolCallId: 'settled', state: 'output-available', output: 'Earlier result' },
          { type: 'text', text: 'I will check the log.', state: 'done' },
          call
        ],
        partIds: ['settled', 'narration', 'held'],
        partPositions: [1, 2, 3]
      }
      const steer: CherryUIMessage = {
        id: 'steer',
        role: 'user',
        parts: [{ type: 'text', text: 'Steer now' }],
        timeline: { pos: 4, replyId: source.id }
      }
      await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [source] }))
      activateTurn('streaming')
      const display = (messages: CherryUIMessage[]) => {
        const rows = projectAgentTimeline(messages, (message) => store.readMessage(target, message))
        return (
          <ProjectionReaderProvider reader={store.partsFor(target)}>
            {rows.map((row) => (
              <React.Fragment key={row.id}>
                {row.message.role === 'user' ? (
                  <div>Steer now</div>
                ) : (
                  renderPartsTree(
                    row.parts,
                    msg({
                      id: row.id,
                      sourceMessageId: row.sourceMessageId,
                      isFilteredSlice: row.isFilteredSlice,
                      isBeforeLatestRunInput: row.isBeforeLatestRunInput,
                      partIds: row.partIds,
                      status: 'pending'
                    }),
                    {},
                    { ...defaultMessageRenderConfig, keepIntermediateAssistantText: true, expandLiveToolSteps: true }
                  )
                )}
              </React.Fragment>
            ))}
          </ProjectionReaderProvider>
        )
      }
      const tree = render(display([source]))
      expandCollapsedLiveToolGroups()
      const trigger = screen.getAllByRole('button', { expanded: true }).at(-1)!
      trigger.focus()
      tree.rerender(display([source, { ...steer, timeline: { replyId: source.id } }]))
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
      tree.rerender(display([source, steer]))
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expectNodeBefore(screen.getByText('I will check the log.'), screen.getByText('Steer now'))
      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'topic',
          type: 'parts',
          revision: 1,
          patches: [
            { type: 'part-open', messageId: 'msg-1', partId: 'after', kind: 'text', pos: 5 },
            { type: 'part-append', partId: 'after', text: 'Answer after steer ' }
          ]
        })
      )
      tree.rerender(display([source, steer]))
      expect(trigger).toHaveFocus()
      expect(trigger).toHaveAttribute('aria-expanded', 'true')
      expectNodeBefore(trigger, screen.getByText('Steer now'))
      expectNodeBefore(screen.getByText('Steer now'), await screen.findByText('Answer after steer'))
      act(() => trigger.blur())
      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'topic',
          type: 'parts',
          revision: 2,
          patches: [
            {
              type: 'part-put',
              partId: 'held',
              part: { ...call, state: 'output-available', output: 'Partial', preliminary: true }
            }
          ]
        })
      )
      expect(screen.getAllByTestId('completed-process-trigger')).toHaveLength(1)
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-status', 'invoking')
      trigger.focus()
      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'topic',
          type: 'parts',
          revision: 3,
          patches: [{ type: 'part-put', partId: 'held', part: { ...call, state: 'output-available', output: 'Done' } }]
        })
      )
      expect(trigger).toHaveFocus()
      expect(trigger.isConnected).toBe(true)
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-status', 'done')
      act(() => trigger.blur())
      expect(screen.getAllByTestId('completed-process-trigger')).toHaveLength(2)
      expect(screen.getByText('I will check the log.')).toBeVisible()
      tree.unmount()
      stop()
    })

    it('updates the mounted Agent tool card when only its streamed arguments change', async () => {
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'topic', topicId: 't' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const call = {
        type: 'dynamic-tool',
        toolName: 'Agent',
        toolCallId: 'agent',
        state: 'input-streaming',
        input: { description: 'Read' }
      } as const
      const row = { id: 'msg-1', role: 'assistant' as const, partIds: ['agent-part'], parts: [call] }
      await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [row] }))
      activateTurn('streaming')
      const tree = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(row.parts, msg({ status: 'pending', partIds: row.partIds }), { openAgentToolFlow: vi.fn() })}
        </ProjectionReaderProvider>
      )
      const card = screen.getByTestId('mock-message-tools')
      expect(card).toHaveAttribute('data-description', 'Read')
      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'topic',
          type: 'parts',
          revision: 1,
          patches: [{ type: 'part-put', partId: 'agent-part', part: { ...call, input: { description: 'Read file' } } }]
        })
      )
      expect(card).toHaveAttribute('data-description', 'Read file')
      tree.unmount()
      stop()
    })

    it.each([20, 20_000])(
      'finishes reasoning and opens the next addressed block without revisiting %i settled siblings',
      async (count) => {
        const ipc = projectionIpc()
        const store = new MessageProjectionService()
        const target = { kind: 'topic', topicId: 't' } as const
        const stop = store.subscribe(target, () => {})
        const attachment = ipc.attachments[0]
        let settledReads = 0
        const parts: CherryMessagePart[] = Array.from({ length: count }, () => ({
          get type() {
            settledReads++
            return 'step-start' as const
          }
        }))
        parts.push({ type: 'reasoning', text: 'First', state: 'streaming' })
        const partIds = [...Array.from({ length: count }, (_, index) => String(index)), 'active']
        await act(async () =>
          attachment.resolve({
            ...target,
            executions: [],
            revision: 0,
            messages: [{ id: 'msg-1', role: 'assistant', parts, partIds }]
          })
        )
        activateTurn('streaming')
        const reader = store.partsFor(target)
        const subscribe = (fn: () => void) => store.subscribe(target, fn)
        function MountedRow() {
          const view = React.useSyncExternalStore(subscribe, () => store.getSnapshot(target)).view!
          const row = view.messages[0]
          return (
            <ProjectionReaderProvider reader={reader}>
              {renderPartsTree(row.parts, msg({ partIds: row.partIds, status: 'pending' }))}
            </ProjectionReaderProvider>
          )
        }
        const tree = render(<MountedRow />)
        expect(settledReads).toBeGreaterThan(0)
        settledReads = 0
        act(() =>
          ipc.emit(attachment.subscriptionId, {
            kind: 'topic',
            type: 'parts',
            revision: 1,
            patches: [
              { type: 'part-append', partId: 'active', text: ' thought' },
              { type: 'part-finish', partId: 'active' }
            ]
          })
        )
        expect(reader.read('active')).toMatchObject({ state: 'done', text: 'First thought' })
        expect(settledReads).toBe(0)
        act(() =>
          ipc.emit(attachment.subscriptionId, {
            kind: 'topic',
            type: 'parts',
            revision: 2,
            patches: [
              { type: 'part-open', kind: 'text', messageId: 'msg-1', pos: count + 2, partId: 'answer' },
              { type: 'part-append', partId: 'answer', text: 'Result ' }
            ]
          })
        )
        await waitFor(() => expect(screen.getByTestId('mock-markdown')).toHaveTextContent('Result'))
        expect(settledReads).toBe(0)
        tree.unmount()
        stop()
      }
    )

    it.each([20, 20_000])(
      'inserts between two sources while keeping %i settled tools grouped and readable',
      async (count) => {
        const ipc = projectionIpc()
        const store = new MessageProjectionService()
        const target = { kind: 'child', sessionId: 's', toolCallId: 'parent' } as const
        const stop = store.subscribe(target, () => {})
        const attachment = ipc.attachments[0]
        let oldReads = 0
        const tools = Array.from({ length: count }, (_, i) => ({
          ...toolPart(String(i), 'output-available', 'Read'),
          get type() {
            oldReads++
            return 'dynamic-tool' as const
          }
        })) as CherryMessagePart[]
        const parts: CherryMessagePart[] = [
          ...tools,
          { type: 'text', text: 'A1', state: 'done' },
          { type: 'text', text: 'B1', state: 'done' }
        ]
        const ids = [...tools.map((_, i) => String(i)), 'a', 'b']
        const row = { id: 'msg-1', role: 'assistant' as const, parts, partIds: ids }
        await act(async () =>
          attachment.resolve({
            ...target,
            active: true,
            available: true,
            canSubmit: true,
            contextId: 'c',
            revision: 0,
            messages: [row]
          })
        )
        activateTurn('streaming')
        const reader = store.partsFor(target)
        const mount = () =>
          render(
            <ProjectionReaderProvider reader={reader}>
              {renderPartsTree(parts, msg({ status: 'pending', partIds: ids }))}
            </ProjectionReaderProvider>
          )
        const before = mount()
        expect(screen.getAllByTestId('live-tool-group-header')).toHaveLength(1)
        oldReads = 0
        const publish = (revision: number, patches: LivePartPatch<ChildPartPlacement>[]) =>
          act(() => ipc.emit(attachment.subscriptionId, { kind: 'child', type: 'parts', revision, patches }))
        publish(1, [
          { type: 'part-open', messageId: row.id, afterPartId: 'a', partId: 'a2', kind: 'text' },
          { type: 'part-append', partId: 'a2', text: 'A2' }
        ])
        expect(screen.getAllByTestId('mock-markdown').map((node) => node.textContent)).toEqual(['A1', 'A2', 'B1'])
        expect(oldReads).toBe(0)
        publish(2, [
          {
            type: 'part-add',
            placement: { messageId: row.id, afterPartId: String(count - 1) },
            partId: 'next-tool',
            part: { type: 'dynamic-tool', state: 'input-available', toolCallId: 'next', toolName: 'Write', input: {} }
          }
        ])
        expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'false')
        expect(screen.getByTestId('live-tool-group-header')).not.toHaveTextContent('message.tools.labels.edit')
        expect(within(screen.getByTestId('live-process-latest-row')).getByTestId('mock-message-tools')).toHaveAttribute(
          'data-tool-name',
          'Write'
        )
        expect(oldReads).toBe(0)
        expect(
          store
            .readParts(parts)
            .slice(-3)
            .map((part) => part.type === 'text' && part.text)
        ).toEqual(['A1', 'A2', 'B1'])
        before.unmount()
        const late = mount()
        expect(screen.getAllByTestId('mock-markdown').map((node) => node.textContent)).toEqual(['A1', 'A2', 'B1'])
        expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'false')
        expect(within(screen.getByTestId('live-process-latest-row')).getByTestId('mock-message-tools')).toHaveAttribute(
          'data-tool-name',
          'Write'
        )
        late.unmount()
        stop()
      }
    )

    it('preserves mounted markdown when another text block opens inside its result lane', async () => {
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'child', sessionId: 's', toolCallId: 'call' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const ids = Array.from({ length: 70 }, (_, i) => String(i))
      const parts = ids.map((id) => ({ type: 'text' as const, text: 'settled ' + id, state: 'done' as const }))
      const row = { id: 'msg-1', role: 'assistant' as const, parts, partIds: ids }
      await act(async () =>
        attachment.resolve({
          ...target,
          active: true,
          available: true,
          canSubmit: true,
          contextId: 'c',
          revision: 0,
          messages: [row]
        })
      )
      activateTurn('streaming')
      const mounted = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(parts, msg({ status: 'pending', partIds: ids }))}
        </ProjectionReaderProvider>
      )
      const settled = screen.getAllByTestId('mock-markdown')
      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'child',
          type: 'parts',
          revision: 1,
          patches: [
            { type: 'part-open', messageId: row.id, afterPartId: '65', partId: 'new', kind: 'text' },
            { type: 'part-append', partId: 'new', text: 'inserted' }
          ]
        })
      )
      const result = screen.getAllByTestId('mock-markdown')
      expect(result[66]).toHaveTextContent('inserted')
      expect(settled.filter((node) => !node.isConnected)).toHaveLength(0)
      mounted.unmount()
      stop()
    })

    it.each([
      { count: 70, withProcess: true, images: 0 },
      { count: 70, withProcess: false, images: 0 },
      { count: 31, withProcess: false, images: 2 }
    ])(
      'keeps selected text mounted through a committed correction ($count texts, $images images, process $withProcess)',
      async ({ count, withProcess, images }) => {
        const ipc = projectionIpc()
        const store = new MessageProjectionService()
        const target = { kind: 'topic', topicId: 'agent-session:s' } as const
        const stop = store.subscribe(target, () => {})
        const parts: CherryMessagePart[] = [
          ...(withProcess ? [toolPart('read') as CherryMessagePart] : []),
          ...Array.from({ length: count }, (_, i) => ({ type: 'text' as const, text: 'line ' + i })),
          ...Array.from({ length: images }, (_, i) => ({
            type: 'file' as const,
            url: 'https://example.org/' + i + '.png',
            mediaType: 'image/png'
          }))
        ]
        const ids = parts.map(() => crypto.randomUUID())
        await act(async () =>
          ipc.attachments[0].resolve({
            ...target,
            revision: 0,
            executions: [],
            messages: [{ id: 'msg-1', role: 'assistant', parts, partIds: ids }]
          })
        )
        const reader = store.partsFor(target)
        const display = (body: CherryMessagePart[], message: MessageListItem) => (
          <ProjectionReaderProvider reader={reader}>{renderPartsTree(body, message)}</ProjectionReaderProvider>
        )
        activateTurn('streaming')
        const mounted = render(display(parts, msg({ status: 'pending', partIds: ids })))
        const selected = screen.getByText('line 0')
        const selection = window.getSelection()!
        selection.selectAllChildren(selected)
        const lastText = parts.length - images - 1
        const last = screen.getByText('line ' + (count - 1))
        const committed = toAgentSessionUIMessage({
          id: 'msg-1',
          role: 'assistant',
          status: 'success',
          partIds: ids,
          data: { parts: parts.with(lastText, { type: 'text', text: 'committed line' }) }
        } as AgentSessionMessageEntity)
        finishTurn('done')
        mounted.rerender(display(committed.parts, msg({ partIds: committed.partIds })))
        if (withProcess) expect(screen.getByTestId('completed-process-trigger')).toBeInTheDocument()
        if (images) expect(screen.getByTestId('mock-image-block')).toHaveAttribute('data-single', 'false')
        expect(screen.getByText('committed line')).toBe(last)
        expect(screen.getByText('line 0')).toBe(selected)
        expect(selection.toString()).toBe('line 0')
        expect(last.closest('[data-message-part-id]')).toHaveAttribute('data-message-part-id', ids[lastText])
        mounted.unmount()
        stop()
      }
    )

    it('keeps the addressed placeholder until the first complete word is presented', async () => {
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'topic', topicId: 't' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const parts: CherryMessagePart[] = [{ type: 'text', text: '', state: 'streaming' }]
      await act(async () => {
        attachment.resolve({
          ...target,
          executions: [],
          revision: 0,
          messages: [{ id: 'msg-1', role: 'assistant', partIds: ['answer'], parts }]
        })
      })
      activateTurn('streaming')
      const tree = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(parts, msg({ partIds: ['answer'], status: 'pending' }))}
        </ProjectionReaderProvider>
      )
      expect(await screen.findByRole('status')).toBeVisible()
      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'topic',
          type: 'parts',
          revision: 1,
          patches: [{ type: 'part-append', partId: 'answer', text: 'Hello' }]
        })
      )
      expect(screen.getByRole('status')).toBeVisible()
      expect(screen.queryByText('Hello')).toBeNull()
      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'topic',
          type: 'parts',
          revision: 2,
          patches: [{ type: 'part-append', partId: 'answer', text: ' world' }]
        })
      )
      await waitFor(() => expect(screen.getByTestId('mock-markdown')).toHaveTextContent('Hello'))
      expect(screen.queryByRole('status')).toBeNull()
      tree.unmount()
      stop()
    })

    it('renders text and data-code through markdown', () => {
      renderParts([
        { type: 'text', text: 'hello world' },
        { type: 'data-code', data: { content: 'console.log(1)', language: 'js' } }
      ] as unknown as CherryMessagePart[])

      const markdown = screen.getAllByTestId('mock-markdown').map((node) => node.textContent)
      expect(markdown[0]).toContain('hello world')
      expect(markdown[1]).toContain('```js')
      expect(markdown[1]).toContain('console.log(1)')
    })

    it('renders single and grouped images while skipping image parts without a URL', () => {
      const single = renderParts([
        { type: 'file', url: 'https://img.test/single.png', mediaType: 'image/png' }
      ] as unknown as CherryMessagePart[])

      single.unmount()

      renderParts([
        { type: 'file', url: 'https://img.test/a.png', mediaType: 'image/png' },
        { type: 'file', url: 'https://img.test/b.jpg', mediaType: 'image/jpeg' },
        { type: 'file', mediaType: 'image/png' }
      ] as unknown as CherryMessagePart[])

      const block = screen.getByTestId('mock-image-block')

      expect(block).toHaveAttribute('data-images', '["https://img.test/a.png","https://img.test/b.jpg"]')
    })

    it('renders a sent user image instead of its composer file token', () => {
      const persisted = UpdateAgentSessionMessageSchema.parse({
        data: {
          parts: [
            {
              type: 'text',
              text: 'Look ',
              providerMetadata: {
                cherry: {
                  composer: {
                    version: 1,
                    tokens: [
                      {
                        id: 'file:source-image',
                        kind: 'file',
                        label: 'photo.png',
                        index: 0,
                        textOffset: 5
                      }
                    ]
                  }
                }
              }
            } as unknown as CherryMessagePart,
            {
              type: 'file',
              url: 'file:///tmp/photo.png',
              mediaType: 'image/png',
              filename: 'photo.png',
              providerMetadata: { cherry: { fileTokenSourceId: 'source-image' } }
            } as unknown as CherryMessagePart
          ]
        }
      })

      renderParts(persisted.data.parts as CherryMessagePart[], msg({ role: 'user' }))

      expect(document.querySelector('[data-composer-token-kind="file"]')).toBeNull()
      expect(screen.getByTestId('mock-image-block')).toHaveAttribute('data-images', '["file:///tmp/photo.png"]')
    })

    it('groups sent user images with the same filename by composer file token identity', () => {
      renderParts(
        [
          {
            type: 'text',
            text: 'Compare ',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:source-image-1',
                      kind: 'file',
                      label: 'photo.png',
                      index: 0,
                      textOffset: 8
                    },
                    {
                      id: 'file:source-image-2',
                      kind: 'file',
                      label: 'photo.png',
                      index: 1,
                      textOffset: 8
                    }
                  ]
                }
              }
            }
          } as unknown as CherryMessagePart,
          {
            type: 'file',
            url: 'file:///tmp/first/photo.png',
            mediaType: 'image/png',
            filename: 'photo.png',
            providerMetadata: { cherry: { fileTokenSourceId: 'source-image-1' } }
          } as unknown as CherryMessagePart,
          {
            type: 'file',
            url: 'file:///tmp/second/photo.png',
            mediaType: 'image/png',
            filename: 'photo.png',
            providerMetadata: { cherry: { fileTokenSourceId: 'source-image-2' } }
          } as unknown as CherryMessagePart
        ],
        msg({ role: 'user' })
      )

      expect(document.querySelectorAll('[data-composer-token-kind="file"]')).toHaveLength(0)
      expect(screen.getByTestId('mock-image-block')).toHaveAttribute(
        'data-images',
        '["file:///tmp/first/photo.png","file:///tmp/second/photo.png"]'
      )
      expect(latestMainTextProps(0)?.readOnlyFilePreviews.get('source-image-1')).toEqual({
        url: 'file:///tmp/first/photo.png',
        mediaType: 'image/png'
      })
      expect(latestMainTextProps(0)?.readOnlyFilePreviews.get('source-image-2')).toEqual({
        url: 'file:///tmp/second/photo.png',
        mediaType: 'image/png'
      })
    })

    it('renders a legacy sent image without its unique matching file token', () => {
      renderParts(
        [
          {
            type: 'text',
            text: '',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [{ id: 'file:legacy-image', kind: 'file', label: 'legacy.png', index: 0, textOffset: 0 }]
                }
              }
            }
          },
          { type: 'file', url: 'file:///tmp/legacy.png', mediaType: 'image/png', filename: 'legacy.png' }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' })
      )

      expect(document.querySelector('[data-composer-token-kind="file"]')).toBeNull()
      expect(screen.getByTestId('mock-image-block')).toHaveAttribute('data-images', '["file:///tmp/legacy.png"]')
    })

    it('keeps the sent image token when its matching file part has no renderable URL', () => {
      renderParts(
        [
          {
            type: 'text',
            text: '',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [{ id: 'file:missing-image', kind: 'file', label: 'missing.png', index: 0, textOffset: 0 }]
                }
              }
            }
          },
          {
            type: 'file',
            mediaType: 'image/png',
            filename: 'missing.png',
            providerMetadata: { cherry: { fileTokenSourceId: 'missing-image' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' })
      )

      expect(document.querySelector('[data-composer-token-kind="file"]')).toHaveTextContent('missing.png')
      expect(screen.queryByTestId('mock-image-block')).toBeNull()
    })

    it('consumes hidden image token prompt text instead of exposing it as message text', () => {
      renderParts(
        [
          {
            type: 'text',
            text: 'before internal image context after',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:prompt-image',
                      kind: 'file',
                      label: 'photo.png',
                      index: 0,
                      textOffset: 7,
                      promptText: 'internal image context'
                    }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///tmp/photo.png',
            mediaType: 'image/png',
            filename: 'photo.png',
            providerMetadata: { cherry: { fileTokenSourceId: 'prompt-image' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' })
      )

      expect(screen.getByText('before after')).toBeInTheDocument()
      expect(screen.queryByText(/internal image context/)).toBeNull()
      expect(document.querySelector('[data-composer-token-kind="file"]')).toBeNull()
    })

    it('renders sent images while keeping non-image files as tokens', () => {
      renderParts(
        [
          {
            type: 'text',
            text: '',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    { id: 'file:mixed-image', kind: 'file', label: 'photo.png', index: 0, textOffset: 0 },
                    { id: 'file:mixed-pdf', kind: 'file', label: 'report.pdf', index: 1, textOffset: 0 }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///tmp/photo.png',
            mediaType: 'image/png',
            filename: 'photo.png',
            providerMetadata: { cherry: { fileTokenSourceId: 'mixed-image' } }
          },
          {
            type: 'file',
            url: 'file:///tmp/report.pdf',
            mediaType: 'application/pdf',
            filename: 'report.pdf',
            providerMetadata: { cherry: { fileTokenSourceId: 'mixed-pdf' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' })
      )

      expect(screen.getByTestId('mock-image-block')).toHaveAttribute('data-images', '["file:///tmp/photo.png"]')
      expect(document.querySelectorAll('[data-composer-token-kind="file"]')).toHaveLength(1)
      expect(document.querySelector('[data-composer-token-kind="file"]')).toHaveTextContent('report.pdf')
      expect(screen.queryByTestId('mock-attachments')).toBeNull()
    })

    it('retains manual user-text expansion across virtualized remounts without sharing it with another message', async () => {
      const user = userEvent.setup()
      const parts: CherryMessagePart[] = [{ type: 'text', text: 'one\ntwo\nthree\nfour\nfive\nsix' }]
      const toggle = () => screen.getByRole('button', { name: /Expand|Collapse/ })
      const message = msg({ role: 'user', partIds: ['stored-user-text'] })
      const first = renderParts(parts, message)
      await user.click(toggle())
      expect(toggle()).toHaveAttribute('aria-expanded', 'true')
      first.unmount()
      const restored = renderParts(parts, message)
      expect(toggle()).toHaveAttribute('aria-expanded', 'true')
      await user.click(toggle())
      restored.unmount()
      const collapsed = renderParts(parts, message)
      expect(toggle()).toHaveAttribute('aria-expanded', 'false')
      await user.click(toggle())
      collapsed.unmount()
      renderParts(parts, msg({ id: 'another-user-message', role: 'user' }))
      expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    })

    it('clears retained expansion when a still-mounted message is invalidated', async () => {
      const user = userEvent.setup()
      renderParts([{ type: 'text', text: 'one\ntwo\nthree\nfour\nfive\nsix' }], msg({ role: 'user' }))
      await user.click(screen.getByRole('button', { name: 'Expand' }))
      expect(screen.getByRole('button', { name: 'Collapse' })).toHaveAttribute('aria-expanded', 'true')
      act(() => invalidateCachedMessageUiStates(['msg-1']))
      expect(screen.getByRole('button', { name: 'Expand' })).toHaveAttribute('aria-expanded', 'false')
    })

    it('applies the default expansion preference live to untouched user messages', () => {
      const parts: CherryMessagePart[] = [{ type: 'text', text: 'one\ntwo\nthree\nfour\nfive\nsix' }]
      const message = msg({ role: 'user' })
      const { rerender } = renderParts(parts, message)
      expect(screen.getByRole('button', { name: 'Expand' })).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText(/six/)).toBeNull()

      rerender(renderPartsTree(parts, message, {}, { ...defaultMessageRenderConfig, userMessageDefaultExpanded: true }))
      expect(screen.getByRole('button', { name: 'Collapse' })).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText(/six/)).toBeInTheDocument()

      rerender(renderPartsTree(parts, message))
      expect(screen.getByRole('button', { name: 'Expand' })).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText(/six/)).toBeNull()
    })

    it('retains manual collapse across remounts without collapsing other messages when default expansion is on', async () => {
      const user = userEvent.setup()
      const parts: CherryMessagePart[] = [{ type: 'text', text: 'one\ntwo\nthree\nfour\nfive\nsix' }]
      const config = { ...defaultMessageRenderConfig, userMessageDefaultExpanded: true }
      const first = renderParts(parts, msg({ role: 'user' }), {}, config)
      await user.click(screen.getByRole('button', { name: 'Collapse' }))
      expect(screen.queryByText(/six/)).toBeNull()
      first.unmount()

      const restored = renderParts(parts, msg({ role: 'user' }), {}, config)
      expect(screen.getByRole('button', { name: 'Expand' })).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText(/six/)).toBeNull()
      restored.unmount()

      renderParts(parts, msg({ id: 'untouched-user-message', role: 'user' }), {}, config)
      expect(screen.getByRole('button', { name: 'Collapse' })).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText(/six/)).toBeInTheDocument()
    })

    it('uses the preference when short user content becomes long without a manual disclosure choice', () => {
      const message = msg({ role: 'user' })
      const config = { ...defaultMessageRenderConfig, userMessageDefaultExpanded: true }
      const { rerender } = renderParts([{ type: 'text', text: 'one' }], message, {}, config)
      expect(screen.queryByRole('button', { name: /Expand|Collapse/ })).toBeNull()

      rerender(renderPartsTree([{ type: 'text', text: 'one\ntwo\nthree\nfour\nfive\nsix' }], message, {}, config))
      expect(screen.getByRole('button', { name: 'Collapse' })).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText(/six/)).toBeInTheDocument()
    })

    it('keeps sent images rendered when the user text is collapsed', () => {
      renderParts(
        [
          {
            type: 'text',
            text: 'one\ntwo\nthree\nfour\nfive\nsix',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [{ id: 'file:collapsed-image', kind: 'file', label: 'photo.png', index: 0, textOffset: 0 }]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///tmp/photo.png',
            mediaType: 'image/png',
            filename: 'photo.png',
            providerMetadata: { cherry: { fileTokenSourceId: 'collapsed-image' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' })
      )

      expect(document.querySelector('[data-user-message-content-toggle]')).toBeInTheDocument()
      expect(document.querySelector('[data-composer-token-kind="file"]')).toBeNull()
      expect(screen.getByTestId('mock-image-block')).toHaveAttribute('data-images', '["file:///tmp/photo.png"]')
    })

    it('drops hoisted sent images from the inline flow and keeps their token chips hidden', () => {
      renderParts(
        [
          {
            type: 'text',
            text: 'look at this',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [{ id: 'file:hoisted-image', kind: 'file', label: 'photo.png', index: 0, textOffset: 0 }]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///tmp/photo.png',
            mediaType: 'image/png',
            filename: 'photo.png',
            providerMetadata: { cherry: { fileTokenSourceId: 'hoisted-image' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        {},
        defaultMessageRenderConfig,
        [],
        true
      )

      expect(screen.getByText('look at this')).toBeInTheDocument()
      expect(screen.queryByTestId('mock-image-block')).toBeNull()
      expect(document.querySelector('[data-composer-token-kind="file"]')).toBeNull()
    })

    it('opens uniquely named sent files from their read-only tokens when parts omit fileTokenSourceId', () => {
      const previewInputFile = vi.fn()

      renderParts(
        [
          {
            type: 'text',
            text: 'Review report.pdf and notes.md',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:legacy-report-token',
                      kind: 'file',
                      label: 'report.pdf',
                      index: 0,
                      textOffset: 7,
                      promptText: 'report.pdf',
                      payload: { name: 'report.pdf', origin_name: 'report.pdf' }
                    },
                    {
                      id: 'file:legacy-notes-token',
                      kind: 'file',
                      label: 'notes.md',
                      index: 1,
                      textOffset: 22,
                      promptText: 'notes.md',
                      payload: { name: 'notes.md', origin_name: 'notes.md' }
                    }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/report.pdf',
            mediaType: 'application/pdf',
            filename: 'report.pdf',
            providerMetadata: {
              cherry: {
                fileEntryId: 'entry-report',
                originalPath: '/Users/alice/report.pdf'
              }
            }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/notes.md',
            mediaType: 'text/markdown',
            filename: 'notes.md',
            providerMetadata: {
              cherry: {
                fileEntryId: 'entry-notes',
                originalPath: '/Users/alice/notes.md'
              }
            }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        { previewInputFile },
        defaultMessageRenderConfig,
        [],
        false
      )

      expect(screen.queryByTestId('mock-attachments')).toBeNull()

      fireEvent.click(screen.getByRole('button', { name: 'report.pdf' }))
      fireEvent.click(screen.getByRole('button', { name: 'notes.md' }))

      expect(previewInputFile).toHaveBeenNthCalledWith(1, {
        displayName: 'report.pdf',
        previewPath: '/internal/message-files/report.pdf',
        fileEntryId: 'entry-report',
        originalPath: '/Users/alice/report.pdf',
        mediaType: 'application/pdf'
      })
      expect(previewInputFile).toHaveBeenNthCalledWith(2, {
        displayName: 'notes.md',
        previewPath: '/internal/message-files/notes.md',
        fileEntryId: 'entry-notes',
        originalPath: '/Users/alice/notes.md',
        mediaType: 'text/markdown'
      })
    })

    it('lets an explicit fileTokenSourceId own the token when a same-name part appears first', () => {
      const previewInputFile = vi.fn()

      renderParts(
        [
          {
            type: 'text',
            text: 'Review report.pdf',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:target',
                      kind: 'file',
                      label: 'report.pdf',
                      index: 0,
                      textOffset: 7,
                      promptText: 'report.pdf',
                      payload: { name: 'report.pdf', origin_name: 'report.pdf' }
                    }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/fallback/report.pdf',
            mediaType: 'application/pdf',
            filename: 'report.pdf',
            providerMetadata: { cherry: { fileEntryId: 'entry-fallback' } }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/explicit/stored-report.pdf',
            mediaType: 'application/pdf',
            filename: 'stored-report.pdf',
            providerMetadata: {
              cherry: {
                fileEntryId: 'entry-explicit',
                fileTokenSourceId: 'target',
                originalPath: '/Users/alice/stored-report.pdf'
              }
            }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        { previewInputFile },
        defaultMessageRenderConfig,
        [],
        false
      )

      expect(screen.getByTestId('mock-attachments')).toHaveAttribute(
        'data-handle',
        JSON.stringify({ kind: 'entry', entryId: 'entry-fallback' })
      )
      fireEvent.click(screen.getByRole('button', { name: 'report.pdf' }))
      expect(previewInputFile).toHaveBeenCalledTimes(1)
      expect(previewInputFile).toHaveBeenCalledWith({
        displayName: 'report.pdf',
        previewPath: '/internal/message-files/explicit/stored-report.pdf',
        fileEntryId: 'entry-explicit',
        originalPath: '/Users/alice/stored-report.pdf',
        mediaType: 'application/pdf'
      })
    })

    it('keeps the inline card when the matched token id has no preview key', () => {
      const token = {
        id: 'file:',
        kind: 'file' as const,
        label: 'report.pdf',
        index: 0,
        textOffset: 7,
        promptText: 'report.pdf',
        payload: { name: 'report.pdf', origin_name: 'report.pdf' }
      }
      expect(CherryTextMetaSchema.safeParse({ composer: { version: 1, tokens: [token] } }).success).toBe(true)
      expect(readComposerFileTokenIdSuffix(token.id)).toBeUndefined()

      const previewInputFile = vi.fn()
      renderParts(
        [
          {
            type: 'text',
            text: 'Review report.pdf',
            providerMetadata: { cherry: { composer: { version: 1, tokens: [token] } } }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/report.pdf',
            mediaType: 'application/pdf',
            filename: 'report.pdf',
            providerMetadata: { cherry: { fileEntryId: 'entry-report' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        { previewInputFile },
        defaultMessageRenderConfig,
        [],
        false
      )

      expect(screen.getByTestId('mock-attachments')).toHaveAttribute(
        'data-handle',
        JSON.stringify({ kind: 'entry', entryId: 'entry-report' })
      )
      expect(screen.queryByRole('button', { name: 'report.pdf' })).toBeNull()
      fireEvent.click(document.querySelector('[data-composer-token-kind="file"]') as Element)
      expect(previewInputFile).not.toHaveBeenCalled()
    })

    it('keeps every same-name file card and does not open one from the shared token', () => {
      const previewInputFile = vi.fn()

      renderParts(
        [
          {
            type: 'text',
            text: 'Review report.pdf',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:shared-report-token',
                      kind: 'file',
                      label: 'report.pdf',
                      index: 0,
                      textOffset: 7,
                      promptText: 'report.pdf',
                      payload: { name: 'report.pdf', origin_name: 'report.pdf' }
                    }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/a/report.pdf',
            mediaType: 'application/pdf',
            filename: 'report.pdf',
            providerMetadata: { cherry: { fileEntryId: 'entry-report-a' } }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/b/report.pdf',
            mediaType: 'application/pdf',
            filename: 'report.pdf',
            providerMetadata: { cherry: { fileEntryId: 'entry-report-b' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        { previewInputFile },
        defaultMessageRenderConfig,
        [],
        false
      )

      const cards = screen.getAllByTestId('mock-attachments')
      expect(cards.map((card) => card.getAttribute('data-handle'))).toEqual([
        JSON.stringify({ kind: 'entry', entryId: 'entry-report-a' }),
        JSON.stringify({ kind: 'entry', entryId: 'entry-report-b' })
      ])
      expect(screen.queryByRole('button', { name: 'report.pdf' })).toBeNull()
      fireEvent.click(document.querySelector('[data-composer-token-kind="file"]') as Element)
      expect(previewInputFile).not.toHaveBeenCalled()
    })

    it('keeps the file card when two visible tokens share its filename', () => {
      const previewInputFile = vi.fn()

      renderParts(
        [
          {
            type: 'text',
            text: 'Review report.pdf report.pdf',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:report-token-a',
                      kind: 'file',
                      label: 'report.pdf',
                      index: 0,
                      textOffset: 7,
                      promptText: 'report.pdf',
                      payload: { name: 'report.pdf', origin_name: 'report.pdf' }
                    },
                    {
                      id: 'file:report-token-b',
                      kind: 'file',
                      label: 'report.pdf',
                      index: 1,
                      textOffset: 18,
                      promptText: 'report.pdf',
                      payload: { name: 'report.pdf', origin_name: 'report.pdf' }
                    }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/report.pdf',
            mediaType: 'application/pdf',
            filename: 'report.pdf',
            providerMetadata: { cherry: { fileEntryId: 'entry-report' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        { previewInputFile },
        defaultMessageRenderConfig,
        [],
        false
      )

      expect(screen.getByTestId('mock-attachments')).toHaveAttribute(
        'data-handle',
        JSON.stringify({ kind: 'entry', entryId: 'entry-report' })
      )
      expect(document.querySelectorAll('[data-composer-token-kind="file"]')).toHaveLength(2)
      expect(screen.queryByRole('button', { name: 'report.pdf' })).toBeNull()
      for (const chip of document.querySelectorAll('[data-composer-token-kind="file"]')) {
        fireEvent.click(chip)
      }
      expect(previewInputFile).not.toHaveBeenCalled()
    })

    it('keeps non-image attachments without composer tokens in the inline flow when attachments are hoisted', () => {
      renderParts(
        [
          { type: 'text', text: 'see the doc' },
          { type: 'file', url: 'file:///tmp/report.pdf', mediaType: 'application/pdf', filename: 'report.pdf' }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        {},
        defaultMessageRenderConfig,
        [],
        true
      )

      expect(screen.getByText('see the doc')).toBeInTheDocument()
      expect(screen.getByTestId('mock-attachments')).toHaveAttribute('data-file-name', 'report.pdf')
    })

    // A blank text part stays "substantive" while it carries a token chip, so hoisting every
    // token away must drop it too — otherwise the bubble renders an empty line.
    it('renders nothing when hoisted attachments are the only content', () => {
      const { container } = renderParts(
        [
          {
            type: 'text',
            text: '',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [{ id: 'file:only-image', kind: 'file', label: 'photo.png', index: 0, textOffset: 0 }]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///tmp/photo.png',
            mediaType: 'image/png',
            filename: 'photo.png',
            providerMetadata: { cherry: { fileTokenSourceId: 'only-image' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        {},
        defaultMessageRenderConfig,
        [],
        true
      )

      expect(container).toBeEmptyDOMElement()
    })

    it('links pasted-text token previews through fileTokenSourceId without rendering a duplicate attachment', () => {
      renderParts(
        [
          {
            type: 'text',
            text: 'Read ',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:source-pasted-text',
                      kind: 'file',
                      label: 'Pasted text.txt',
                      index: 0,
                      textOffset: 5,
                      payload: {
                        type: 'text',
                        ext: '.txt',
                        name: 'pasted_text.txt',
                        origin_name: 'Pasted text.txt',
                        size: 1024
                      }
                    }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/pasted-text.txt',
            mediaType: 'text/plain',
            filename: 'Pasted text.txt',
            providerMetadata: {
              cherry: {
                fileEntryId: 'entry-pasted-text',
                fileTokenSourceId: 'source-pasted-text',
                originalPath: '/Users/alice/Notes/Pasted text.txt',
                composerFileKind: 'pasted-text'
              }
            }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' })
      )

      expect(latestMainTextProps(0)?.readOnlyFilePreviews.get('source-pasted-text')).toEqual({
        url: 'file:///internal/message-files/pasted-text.txt',
        fileEntryId: 'entry-pasted-text',
        mediaType: 'text/plain',
        originalPath: '/Users/alice/Notes/Pasted text.txt',
        composerFileKind: 'pasted-text'
      })
      expect(document.querySelector('[data-composer-token-kind="file"]')).toBeInTheDocument()
      expect(screen.queryByTestId('mock-attachments')).toBeNull()
    })

    it('maps a sent composer file token preview to the injected preview action', () => {
      const previewInputFile = vi.fn()

      renderParts(
        [
          {
            type: 'text',
            text: 'Review ',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:source-report',
                      kind: 'file',
                      label: 'report.md',
                      index: 0,
                      textOffset: 7
                    }
                  ]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/report.md',
            mediaType: 'text/markdown',
            filename: 'report.md',
            providerMetadata: {
              cherry: {
                fileEntryId: 'entry-report',
                fileTokenSourceId: 'source-report',
                originalPath: '/Users/alice/report.md'
              }
            }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        { previewInputFile }
      )

      const preview = latestMainTextProps(0)?.readOnlyFilePreviews.get('source-report')
      latestMainTextProps(0)?.onReadOnlyFilePreviewActivate(preview, {
        id: 'file:source-report',
        kind: 'file',
        label: 'report.md'
      })

      expect(previewInputFile).toHaveBeenCalledWith({
        displayName: 'report.md',
        previewPath: '/internal/message-files/report.md',
        fileEntryId: 'entry-report',
        originalPath: '/Users/alice/report.md',
        mediaType: 'text/markdown'
      })
    })

    it('keeps a user image when no composer file token is visible', () => {
      renderParts(
        [
          { type: 'text', text: 'Look at this' } as unknown as CherryMessagePart,
          {
            type: 'file',
            url: 'file:///tmp/photo.png',
            mediaType: 'image/png',
            filename: 'photo.png'
          } as unknown as CherryMessagePart
        ],
        msg({ role: 'user' })
      )

      expect(screen.getByTestId('mock-image-block')).toHaveAttribute('data-images', '["file:///tmp/photo.png"]')
    })

    it('renders non-image file attachments', () => {
      renderParts([
        { type: 'file', url: 'file:///doc.pdf', mediaType: 'application/pdf', filename: 'doc.pdf' }
      ] as unknown as CherryMessagePart[])

      expect(screen.queryByTestId('mock-image-block')).toBeNull()
      expect(screen.getByTestId('mock-attachments')).toHaveAttribute('data-file-name', 'doc.pdf')
    })

    it('renders a composer file token when it is the only user message content', () => {
      renderParts(
        [
          {
            type: 'text',
            text: '',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [{ id: 'file:license', kind: 'file', label: 'LICENSE', index: 0, textOffset: 0 }]
                }
              }
            }
          },
          {
            type: 'file',
            url: 'file:///internal/message-files/LICENSE',
            mediaType: 'text/plain',
            filename: 'LICENSE',
            providerMetadata: { cherry: { fileTokenSourceId: 'license' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' })
      )

      expect(document.querySelector('[data-composer-token-kind="file"]')).toHaveTextContent('LICENSE')
      expect(screen.queryByTestId('mock-attachments')).toBeNull()
    })

    it('hides the composer file chip when the bubble hoists a file with preview or open', () => {
      renderParts(
        [
          {
            type: 'text',
            text: 'Open ',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:source-report',
                      kind: 'file',
                      label: 'report.pdf',
                      index: 0,
                      textOffset: 5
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
            providerMetadata: { cherry: { fileTokenSourceId: 'source-report' } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        { previewFile: vi.fn(), openFile: vi.fn() },
        defaultMessageRenderConfig,
        [],
        true
      )

      expect(document.querySelector('[data-composer-token-kind="file"]')).toBeNull()
      expect(screen.queryByTestId('mock-attachments')).toBeNull()
      expect(screen.getByText('Open')).toBeInTheDocument()
    })

    it('keeps entry-only managed file parts visible on desktop while hiding retired hidden slots', () => {
      renderParts(
        [
          {
            type: 'file',
            url: '',
            mediaType: 'text/markdown',
            filename: 'notes.md',
            providerMetadata: { cherry: { fileEntryId: 'entry-1' } }
          },
          {
            type: 'file',
            url: '',
            mediaType: 'application/octet-stream',
            filename: 'retired.bin',
            providerMetadata: { cherry: { hidden: true } }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'assistant' }),
        {},
        defaultMessageRenderConfig,
        [],
        true
      )

      const attachmentNames = screen.getAllByTestId('mock-attachments').map((el) => el.getAttribute('data-file-name'))
      expect(attachmentNames).toContain('notes.md')
      expect(attachmentNames).not.toContain('retired.bin')
    })

    it('preserves original file identity when moving a managed attachment outside the bubble', () => {
      const { files } = getHoistedAttachments(
        [
          {
            type: 'file',
            url: 'file:///managed/report%20copy.pdf',
            mediaType: 'application/pdf',
            filename: 'report.pdf',
            providerMetadata: { cherry: { fileEntryId: 'entry-report', originalPath: '/original/report.pdf' } }
          }
        ] as CherryMessagePart[],
        'message-1',
        true
      )

      expect(files).toHaveLength(1)
      expect(files[0].inputFilePreview).toEqual({
        displayName: 'report.pdf',
        previewPath: '/managed/report copy.pdf',
        fileEntryId: 'entry-report',
        originalPath: '/original/report.pdf',
        mediaType: 'application/pdf'
      })
    })

    it('hides the inline file token when its external card supports right-pane preview', () => {
      const previewInputFile = vi.fn()
      renderParts(
        [
          {
            type: 'text',
            text: 'Open ',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:source-report',
                      kind: 'file',
                      label: 'report.pdf',
                      index: 0,
                      textOffset: 5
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
            providerMetadata: {
              cherry: { fileEntryId: 'entry-report', fileTokenSourceId: 'source-report' }
            }
          }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' }),
        { previewFile: vi.fn(), openFile: vi.fn(), previewInputFile },
        defaultMessageRenderConfig,
        [],
        true
      )

      expect(document.querySelector('[data-composer-token-kind="file"]')).toBeNull()
      expect(screen.queryByTestId('mock-attachments')).toBeNull()
      expect(screen.getByText('Open')).toBeInTheDocument()
    })

    it('hides a duplicate attachment when its composer file token is visible', () => {
      renderParts(
        [
          {
            type: 'text',
            text: 'Open ',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [{ id: 'file:doc.pdf', kind: 'file', label: 'doc.pdf', index: 0, textOffset: 5 }]
                }
              }
            }
          },
          { type: 'file', url: 'file:///doc.pdf', mediaType: 'application/pdf', filename: 'doc.pdf' }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' })
      )

      expect(document.querySelector('[data-composer-token-kind="file"]')).toHaveTextContent('doc.pdf')
      expect(screen.queryByTestId('mock-attachments')).toBeNull()
    })

    it('keeps an attachment when composer prompt metadata is stale', () => {
      renderParts(
        [
          {
            type: 'text',
            text: 'Open latest',
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [
                    {
                      id: 'file:doc.pdf',
                      kind: 'file',
                      label: 'doc.pdf',
                      index: 0,
                      textOffset: 5,
                      promptText: 'doc.pdf'
                    }
                  ]
                }
              }
            }
          },
          { type: 'file', url: 'file:///doc.pdf', mediaType: 'application/pdf', filename: 'doc.pdf' }
        ] as unknown as CherryMessagePart[],
        msg({ role: 'user' })
      )

      expect(document.querySelector('[data-composer-token-kind="file"]')).toBeNull()
      expect(screen.getByTestId('mock-attachments')).toHaveAttribute('data-file-name', 'doc.pdf')
    })

    it('passes citation references through the text renderer', () => {
      renderParts([
        {
          type: 'text',
          text: 'cited [1]',
          providerMetadata: {
            cherry: {
              references: [
                {
                  category: 'citation',
                  citationType: 'web',
                  content: { source: 'websearch', results: [{ url: 'https://ex.com', title: 'Ex' }] }
                }
              ]
            }
          }
        } as unknown as CherryMessagePart
      ])

      expect(screen.getByTestId('mock-markdown').textContent).toContain('data-citation')
      expect(screen.getByTestId('mock-markdown').textContent).toContain('https://ex.com')
    })

    it('shares citation display numbers across multiple text parts', () => {
      renderParts([
        {
          type: 'tool-web_search',
          toolCallId: 'search-1',
          state: 'output-available',
          input: { query: 'q' },
          output: [
            { id: 'call-1', title: 'First', url: 'https://first.example', content: 'first' },
            { id: 'call-2', title: 'Second', url: 'https://second.example', content: 'second' }
          ]
        },
        { type: 'text', text: 'Later source first. [cite:call-2]' },
        { type: 'text', text: 'Earlier source second. [cite:call-1]' }
      ] as unknown as CherryMessagePart[])

      const [first, second] = screen.getAllByTestId('mock-markdown').map((node) => node.textContent ?? '')
      expect(first).toContain("data-citation='1'")
      expect(first).toContain('https://second.example')
      expect(second).toContain("data-citation='2'")
      expect(second).toContain('https://first.example')
    })

    it('renders citations from a deferred agent lookup skeleton', () => {
      renderParts([
        {
          type: 'dynamic-tool',
          toolName: 'mcp__cherry-tools__web_search',
          toolCallId: 'search-1',
          state: 'output-available',
          input: { query: 'q' },
          output: {
            $deferredToolResult: { topicId: 'agent-session:s1', messageId: 'm1', toolCallId: 'search-1' },
            skeleton: {
              content: [
                {
                  id: '70536f0b-1',
                  title: 'Entertainment news',
                  url: 'https://example.com/news',
                  content: 'summary'
                }
              ],
              metadata: {
                type: 'mcp',
                serverName: 'cherry-tools',
                serverId: 'cherry-tools'
              }
            }
          }
        },
        { type: 'text', text: 'Entertainment update. [cite:70536f0b-1]' }
      ] as unknown as CherryMessagePart[])

      const content = screen.getByTestId('mock-markdown').textContent ?? ''
      expect(content).toContain("data-citation='1'")
      expect(content).toContain('https://example.com/news')
      expect(content).not.toContain('[cite:70536f0b-1]')
    })

    // #19771: the follow-up turn re-cites a kb_search result from the previous turn.
    it('renders a [cite:id] re-cited from an earlier turn as a badge', () => {
      const earlierTurn = {
        message: msg({ id: 'msg-0' }),
        parts: [
          {
            type: 'tool-kb_search',
            toolCallId: 'search-0',
            state: 'output-available',
            input: { query: '审计内容', baseIds: ['b'] },
            output: [
              {
                id: '2598d0ab-1',
                baseId: 'b',
                conceptId: 'audit/plan.md',
                title: '审计方案.md',
                type: 'file',
                content: '工程立项与审批合规性审计',
                score: 0.9
              }
            ]
          }
        ] as unknown as CherryMessagePart[]
      }

      renderParts(
        [{ type: 'text', text: '1. 工程立项审计；[cite:2598d0ab-1]' }] as unknown as CherryMessagePart[],
        msg({ id: 'msg-1' }),
        {},
        defaultMessageRenderConfig,
        [earlierTurn]
      )

      const content = screen.getByTestId('mock-markdown').textContent ?? ''
      expect(content).toContain("data-citation='1'")
      expect(content).not.toContain('[cite:')
    })

    it('renders video and error value parts', async () => {
      renderParts([
        { type: 'data-video', data: { filePath: '/tmp/v.mp4' } },
        { type: 'data-video', data: { url: 'https://v.test/v.mp4' } },
        { type: 'data-error', data: { name: 'Err', message: 'boom' } }
      ] as unknown as CherryMessagePart[])

      const videos = await screen.findAllByTestId('mock-message-video')
      expect(videos[0]).toHaveAttribute('data-file-path', '/tmp/v.mp4')
      expect(videos[1]).toHaveAttribute('data-url', 'https://v.test/v.mp4')
      expect(screen.getByTestId('mock-error-block')).toHaveAttribute('data-error-message', 'boom')
    })

    it('shows one card for an error persisted twice but keeps distinct errors', () => {
      const failure = { name: 'AI_APICallError', message: "Unknown parameter: 'response_format'." }
      renderParts([
        { type: 'data-error', data: failure },
        { type: 'data-error', data: { ...failure } },
        { type: 'data-error', data: { name: 'AI_APICallError', message: 'Rate limit reached' } }
      ] as unknown as CherryMessagePart[])

      expect(
        screen.getAllByTestId('mock-error-block').map((block) => block.getAttribute('data-error-message'))
      ).toEqual(["Unknown parameter: 'response_format'.", 'Rate limit reached'])
    })

    it('does not move non-consecutive updates for the same video ahead of intervening content', async () => {
      const { container } = renderParts([
        { type: 'data-video', data: { filePath: '/tmp/same.mp4', url: 'https://v.test/first.mp4' } },
        { type: 'text', text: 'between videos' },
        { type: 'data-video', data: { filePath: '/tmp/same.mp4', url: 'https://v.test/second.mp4' } }
      ] as unknown as CherryMessagePart[])

      expect(await screen.findAllByTestId('mock-message-video')).toHaveLength(2)
      const html = container.innerHTML
      expect(html.indexOf('first.mp4')).toBeLessThan(html.indexOf('between videos'))
      expect(html.indexOf('between videos')).toBeLessThan(html.indexOf('second.mp4'))
    })

    it.each(['pending', 'success'] as const)('keeps subagent entries after the reply while %s', (status) => {
      const { container } = renderParts(
        [
          { type: 'text', text: 'Delegating review' },
          {
            type: 'tool-Agent',
            toolCallId: 'reviewer',
            state: 'output-available',
            input: { description: 'Review database' },
            output: { status: 'async_launched', taskId: 'child' }
          },
          { type: 'text', text: 'Current summary' },
          { type: 'text', text: 'Private child output', providerMetadata: { cherry: { parentToolCallId: 'reviewer' } } }
        ] as CherryMessagePart[],
        msg({ status }),
        { openAgentToolFlow: vi.fn() }
      )
      if (status === 'success') fireEvent.click(screen.getByRole('button', { expanded: false }))
      const summary = screen.getByText('Current summary')
      const child = screen.getByTestId('mock-message-tools')
      expect(summary.compareDocumentPosition(child) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect(container.querySelectorAll('[data-tool-name="Agent"]')).toHaveLength(1)
      expect(screen.queryByText('Private child output')).toBeNull()
    })

    it('collapses successful subtasks only after the parent turn finishes and preserves manual expansion', () => {
      const parts = [toolPart('reviewer', 'output-available', 'Agent')] as CherryMessagePart[]
      const actions = { openAgentToolFlow: vi.fn() }
      activateTurn('streaming')
      const { rerender } = renderParts(parts, msg({ status: 'pending' }), actions)
      expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
      finishTurn('done')
      rerender(renderPartsTree(parts, msg(), actions))
      expect(screen.getByRole('button', { expanded: false })).toBeInTheDocument()
      expect(screen.queryByTestId('mock-message-tools')).toBeNull()
      fireEvent.click(screen.getByRole('button', { expanded: false }))
      rerender(renderPartsTree([...parts, { type: 'text', text: 'Final answer' }], msg(), actions))
      expect(screen.getByTestId('mock-message-tools')).toBeInTheDocument()
    })

    it.each(['error', 'stopped', 'in_progress'] as const)(
      'keeps %s subtasks visible after the parent response',
      (status) => {
        const parts = [
          toolPart('reviewer', 'output-available', 'Agent'),
          {
            type: 'data-agent-task-event',
            data: { taskId: 'child', toolUseId: 'reviewer', status }
          }
        ] as CherryMessagePart[]
        renderParts(parts, msg(), { openAgentToolFlow: vi.fn() })
        expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
        expect(screen.getByTestId('mock-message-tools')).toBeInTheDocument()
      }
    )

    it('keeps the list open when the user is reading a subtask as the turn finishes', () => {
      const parts = [toolPart('reviewer', 'output-available', 'Agent')] as CherryMessagePart[]
      const actions = { openAgentToolFlow: vi.fn(), isAgentToolFlowActive: () => true }
      activateTurn('streaming')
      const { rerender } = renderParts(parts, msg({ status: 'pending' }), actions)
      finishTurn('done')
      rerender(renderPartsTree(parts, msg(), { ...actions, isAgentToolFlowActive: () => false }))
      expect(screen.getByRole('button', { expanded: true })).toBeInTheDocument()
      expect(screen.getByTestId('mock-message-tools')).toBeInTheDocument()
    })

    it('keeps parent agent-flow parts out of the top-level message', () => {
      renderParts([
        toolPart('parent', 'output-available', 'Agent'),
        {
          ...toolPart('child', 'output-available', 'Read'),
          callProviderMetadata: { 'claude-code': { parentToolCallId: 'parent' } }
        },
        {
          type: 'text',
          text: 'child text',
          providerMetadata: { 'claude-code': { parentToolCallId: 'parent' } }
        }
      ] as unknown as CherryMessagePart[])

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expandClosedProcesses()

      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(1)
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-tool-name', 'Agent')
      expect(screen.queryByText('child text')).toBeNull()
    })

    it.each(['standard', 'simplified'] as const)(
      'renders report artifacts as results with %s presentation',
      (presentation) => {
        const openArtifactFile = vi.fn()
        renderParts(
          [
            { type: 'text', text: 'before tool' },
            {
              type: 'dynamic-tool',
              toolCallId: 'report',
              toolName: 'mcp__cherry-tools__report_artifacts',
              state: 'output-available',
              input: {
                summary: 'Created final outputs',
                artifacts: [{ path: 'dist/report.md', description: 'Report' }]
              },
              output: {}
            },
            { type: 'text', text: 'final answer' }
          ] as unknown as CherryMessagePart[],
          msg(),
          { openArtifactFile },
          { ...defaultMessageRenderConfig, presentation }
        )

        expect(screen.getByText('report.md')).toBeInTheDocument()
        expect(screen.queryByTestId('mock-message-tools')).toBeNull()
        expect(
          screen.getByText('final answer').compareDocumentPosition(screen.getByText('report.md')) &
            Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: 'Preview report.md' }))
        expect(openArtifactFile).toHaveBeenCalledWith('dist/report.md')
      }
    )

    it('shows a previewable file change after a local write', () => {
      const openArtifactFile = vi.fn()
      renderParts(
        [
          {
            type: 'dynamic-tool',
            toolCallId: 'write-1',
            toolName: 'Write',
            state: 'output-available',
            input: { path: 'pelican-bicycle.html', content: '<html></html>' },
            output: { ok: true },
            callProviderMetadata: {
              cherry: {
                canonicalTool: {
                  kind: 'write',
                  filePath: 'pelican-bicycle.html',
                  content: '<html></html>',
                  status: 'completed'
                }
              }
            }
          },
          { type: 'text', text: 'Created pelican-bicycle.html', state: 'done' }
        ] as unknown as CherryMessagePart[],
        msg(),
        { openArtifactFile }
      )

      const changes = screen.getByRole('region', { name: 'File changes' })
      expect(screen.queryByRole('region', { name: 'Outputs' })).not.toBeInTheDocument()
      fireEvent.click(within(changes).getByRole('button', { name: 'Preview pelican-bicycle.html' }))
      expect(openArtifactFile).toHaveBeenCalledWith('pelican-bicycle.html')
    })

    it('shows reported outputs and other file changes in separate groups', () => {
      const openArtifactFile = vi.fn()
      renderParts(
        [
          {
            type: 'dynamic-tool',
            toolCallId: 'write-1',
            toolName: 'Write',
            state: 'output-available',
            input: { path: 'temp-draft.html', content: '<html></html>' },
            output: { ok: true },
            callProviderMetadata: {
              cherry: {
                canonicalTool: {
                  kind: 'write',
                  filePath: 'temp-draft.html',
                  content: '<html></html>',
                  status: 'completed'
                }
              }
            }
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'write-2',
            toolName: 'Write',
            state: 'output-available',
            input: { path: 'dist/final.html', content: '<html></html>' },
            output: { ok: true },
            callProviderMetadata: {
              cherry: {
                canonicalTool: {
                  kind: 'write',
                  filePath: 'dist/final.html',
                  content: '<html></html>',
                  status: 'completed'
                }
              }
            }
          },
          {
            type: 'dynamic-tool',
            toolCallId: 'report-1',
            toolName: 'mcp__cherry-tools__report_artifacts',
            state: 'output-available',
            input: { artifacts: [{ path: 'dist/final.html' }] },
            output: { ok: true }
          },
          { type: 'text', text: 'Done', state: 'done' }
        ] as unknown as CherryMessagePart[],
        msg(),
        { openArtifactFile }
      )

      const outputs = screen.getByRole('region', { name: 'Outputs' })
      const changes = screen.getByRole('region', { name: 'File changes' })
      expect(within(outputs).getByRole('button', { name: 'Preview final.html' })).toBeInTheDocument()
      expect(within(changes).getByRole('button', { name: 'Preview temp-draft.html' })).toBeInTheDocument()
      expect(within(changes).queryByRole('button', { name: 'Preview final.html' })).not.toBeInTheDocument()
    })
  })

  describe('active layout', () => {
    it('keeps narration before its own tool when addressed parts arrive incrementally', async () => {
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'topic', topicId: 't' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const first = { type: 'text', text: 'First update', state: 'done' } as const
      const firstCall = toolPart('read') as CherryMessagePart
      const second = { type: 'text', text: 'Second update', state: 'done' } as const
      const row = {
        id: 'msg-1',
        role: 'assistant' as const,
        parts: [first, firstCall, second],
        partIds: ['first-text', 'first-tool', 'second-text']
      }
      await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [row] }))
      activateTurn('streaming')
      const config = { ...defaultMessageRenderConfig, keepIntermediateAssistantText: true, expandLiveToolSteps: true }
      const tree = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(row.parts, msg({ status: 'pending', partIds: row.partIds }), {}, config)}
        </ProjectionReaderProvider>
      )
      try {
        act(() =>
          ipc.emit(attachment.subscriptionId, {
            kind: 'topic',
            type: 'parts',
            revision: 1,
            patches: [
              {
                type: 'part-add',
                placement: { messageId: 'msg-1', pos: 20 },
                partId: 'second-tool',
                part: {
                  type: 'dynamic-tool',
                  toolName: 'edit',
                  toolCallId: 'edit',
                  state: 'input-available',
                  input: {}
                }
              }
            ]
          })
        )
        const [readHeader, editHeader] = screen.getAllByTestId('process-header')
        expect(screen.queryByTestId('child-tool-group')).toBeNull()
        expect(readHeader).toHaveTextContent('Processed')
        expect(editHeader).toHaveTextContent('Processing')
        // Settled earlier group collapses automatically when the next group starts.
        expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
        expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
        fireEvent.click(screen.getByTestId('completed-process-trigger'))
        const [read, edit] = screen.getAllByTestId('mock-message-tools')
        expect(read).toHaveAttribute('data-tool-name', 'read')
        expect(edit).toHaveAttribute('data-tool-name', 'edit')
        expectNodeBefore(screen.getByText('First update'), read)
        expectNodeBefore(read, screen.getByText('Second update'))
        expectNodeBefore(screen.getByText('Second update'), edit)
      } finally {
        tree.unmount()
        stop()
      }
    })

    it('preserves the order of narration and tools during streaming and after Stop', () => {
      activateTurn('streaming')
      const parts = [
        { type: 'text', text: 'Before the search' },
        toolPart('search'),
        { type: 'text', text: 'Before the screenshot' },
        toolPart('screenshot', 'output-error')
      ] as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, keepIntermediateAssistantText: true, expandToolSteps: true }
      const { rerender } = renderParts(parts, msg({ status: 'pending' }), {}, config)
      const expectInOrder = () => {
        expandClosedProcesses()
        const [beforeSearch, search, beforeScreenshot, screenshot] = [
          screen.getByText('Before the search'),
          screen.getAllByTestId('mock-message-tools').find((tool) => tool.dataset.toolName === 'search')!,
          screen.getByText('Before the screenshot'),
          screen.getAllByTestId('mock-message-tools').find((tool) => tool.dataset.toolName === 'screenshot')!
        ]
        expectNodeBefore(beforeSearch, search)
        expectNodeBefore(search, beforeScreenshot)
        expectNodeBefore(beforeScreenshot, screenshot)
      }
      expectInOrder()
      finishTurn('aborted')
      rerender(renderPartsTree(parts, msg({ status: 'paused' }), {}, config))
      expectInOrder()
    })

    it('shows intermediate prose between live tool folds', async () => {
      activateTurn('streaming')
      renderParts(
        [
          { type: 'text', text: 'First update' },
          toolPart('read'),
          { type: 'text', text: 'Second update' },
          { type: 'reasoning', text: 'Checking result', state: 'done' },
          toolPart('edit'),
          { type: 'text', text: 'Final answer ', state: 'streaming' }
        ] as unknown as CherryMessagePart[],
        msg({ status: 'pending' }),
        {},
        { ...defaultMessageRenderConfig, keepIntermediateAssistantText: true }
      )

      for (const text of ['First update', 'Second update', 'Final answer']) {
        expect((await screen.findByText(text)).closest('[data-testid="live-tool-group"]')).toBeNull()
      }
      expect(
        screen.getByText('First update').compareDocumentPosition(screen.getByText('Second update')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      expect(
        screen.getByText('Second update').compareDocumentPosition(screen.getByText('Final answer')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      expect(screen.getAllByTestId('live-tool-group')).toHaveLength(1)
      expect(screen.getAllByTestId('completed-process-trigger')).toHaveLength(1)
      expect(latestMainTextProps(5)?.isStreaming).toBe(true)
      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expandCollapsedLiveToolGroups()
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Checking result')
      expect(screen.getAllByText('First update')).toHaveLength(1)
    })

    it('keeps streamed prose between the tools when a second process group opens', () => {
      activateTurn()
      const pendingMessage = msg({ status: 'pending' })
      const agentConfig = {
        ...defaultMessageRenderConfig,
        expandToolSteps: false,
        expandLiveToolSteps: true,
        keepIntermediateAssistantText: true
      }
      const initialParts = [
        toolPart('read'),
        { type: 'text', text: 'answer in progress' }
      ] as unknown as CherryMessagePart[]
      const { rerender } = renderParts(initialParts, pendingMessage, {}, agentConfig)

      const answer = screen.getByText('answer in progress')
      expect(answer.closest('[data-live-process-run]')).toBeNull()
      expect(document.querySelector('[data-live-process-run]')).toBeNull()
      expect(screen.getByTestId('process-header')).toHaveTextContent('Processing · 1 second')
      // Agent live turns stay expanded while running so earlier steps remain visible.
      expect(screen.getByTestId('mock-tool-group-content')).toHaveAttribute('data-count', '1')

      const laterParts = [...initialParts, toolPart('edit', 'input-available')] as CherryMessagePart[]
      rerender(renderPartsTree(laterParts, pendingMessage, {}, agentConfig))

      expect(document.querySelector('[data-live-process-run]')).toBeNull()
      // Earlier settled group collapses cleanly while the newly opened group stays expanded.
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      const [firstTool, secondTool] = screen.getAllByTestId('mock-message-tools')
      expectNodeBefore(firstTool, screen.getByText('answer in progress'))
      expectNodeBefore(screen.getByText('answer in progress'), secondTool)
      expect(screen.getByText('answer in progress')).toBeInTheDocument()
      expect(screen.queryByTestId('tool-history-divider')).toBeNull()
    })

    it('keeps regular chat live steps folded behind the group header until clicked', () => {
      activateTurn()
      const pendingMessage = msg({ status: 'pending' })
      const initialParts = [
        toolPart('read'),
        { type: 'text', text: 'answer in progress' }
      ] as unknown as CherryMessagePart[]
      renderParts(initialParts, pendingMessage)

      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByTestId('process-header')).toHaveTextContent('Processing · 1 second')
      expect(within(screen.getByTestId('live-process-latest-row')).getByTestId('mock-message-tools')).toHaveAttribute(
        'data-tool-name',
        'read'
      )
      expect(screen.getByText('answer in progress')).toBeInTheDocument()

      expandClosedProcesses()
      expect(screen.queryByTestId('live-process-latest-row')).toBeNull()
      expect(screen.getByTestId('mock-tool-group-content')).toHaveAttribute('data-count', '1')
    })

    it('renders DeepSeek provider webSearch parts as tools instead of reasoning-only rows', () => {
      activateTurn('streaming')
      renderParts(
        [
          { type: 'reasoning', text: 'Finding current sources', state: 'done' },
          {
            type: 'tool-webSearch',
            toolCallId: 'provider-search',
            state: 'output-available',
            input: {},
            output: { action: { type: 'search' } },
            providerExecuted: true
          }
        ] as unknown as CherryMessagePart[],
        msg({ status: 'pending' }),
        {},
        {
          ...defaultMessageRenderConfig,
          expandToolSteps: false,
          expandLiveToolSteps: true,
          keepIntermediateAssistantText: true
        }
      )

      expect(screen.getByTestId('process-header')).toHaveTextContent('Processing · 1 second')
      expect(screen.queryByTestId('child-tool-group')).toBeNull()
      // Agent live nested groups unwrap a sole process run so the running step is visible without a click.
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-tool-name', 'webSearch')
    })

    it('keeps regular chat live webSearch steps folded until clicked', () => {
      activateTurn('streaming')
      renderParts(
        [
          { type: 'reasoning', text: 'Finding current sources', state: 'done' },
          {
            type: 'tool-webSearch',
            toolCallId: 'provider-search',
            state: 'output-available',
            input: {},
            output: { action: { type: 'search' } },
            providerExecuted: true
          }
        ] as unknown as CherryMessagePart[],
        msg({ status: 'pending' })
      )

      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()
      expect(within(screen.getByTestId('live-process-latest-row')).getByTestId('mock-message-tools')).toHaveAttribute(
        'data-tool-name',
        'webSearch'
      )

      expandClosedProcesses()
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Finding current sources')
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-tool-name', 'webSearch')
    })

    it('does not render provider ellipsis fillers or let them split live tools', () => {
      activateTurn('streaming')
      renderParts(
        [
          toolPart('read'),
          { type: 'text', text: '...' },
          toolPart('edit', 'input-available')
        ] as unknown as CherryMessagePart[],
        msg({ status: 'pending' })
      )

      expect(screen.queryByText('...')).toBeNull()
      expect(screen.getAllByTestId('live-tool-group')).toHaveLength(1)
      expandCollapsedLiveToolGroups()
      expect(screen.getByTestId('mock-tool-group-content')).toHaveAttribute('data-count', '2')
    })

    it('renders the latest running tool after an earlier tool failure', () => {
      activateTurn('streaming')
      renderParts(
        [toolPart('failed', 'output-error'), toolPart('cleanup', 'input-available')] as unknown as CherryMessagePart[],
        msg({ status: 'pending' })
      )

      expandCollapsedLiveToolGroups()
      const tools = screen.getAllByTestId('mock-message-tools')
      expect(tools).toHaveLength(2)
      expect(tools[0]).toHaveAttribute('data-status', 'error')
      expect(tools[1]).toHaveAttribute('data-status', 'invoking')
      expect(tools[1]).toHaveAttribute('data-tool-name', 'cleanup')
      expect(screen.getByTestId('process-header')).toHaveTextContent('Processing · 1 second')
    })

    it('resumes progress after an inline question is answered, before the tool returns', () => {
      const message = msg({ status: 'pending' })
      const parts = (answered: boolean) =>
        [
          toolPart('read'),
          {
            ...toolPart('question', answered ? 'approval-responded' : 'approval-requested', 'AskUserQuestion'),
            approval: answered ? { id: 'ask', approved: true } : { id: 'ask' }
          }
        ] as CherryMessagePart[]
      activateTurn('awaiting-approval')
      const { rerender } = renderParts(parts(false), message)
      expect(screen.getByTestId('process-header')).toHaveAttribute('data-live-progress', 'false')
      expect(screen.getByTestId('process-header')).toHaveTextContent('chat.message.flow.status.awaiting_input')

      activateTurn('streaming')
      rerender(renderPartsTree(parts(true), message))
      expect(screen.getByTestId('process-header')).toHaveAttribute('data-live-progress', 'true')
      expect(screen.getByTestId('process-header')).toHaveTextContent('Processing · 1 second')
    })

    it('renders live reasoning after an earlier tool failure', () => {
      activateTurn('streaming')
      renderParts(
        [
          toolPart('failed', 'output-error'),
          { type: 'reasoning', text: 'Recovering', state: 'streaming' }
        ] as unknown as CherryMessagePart[],
        msg({ status: 'pending' })
      )

      expandCollapsedLiveToolGroups()
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-status', 'error')
      expect(screen.getByTestId('process-header')).toHaveTextContent('stream.thinking')
      expect(screen.getByTestId('process-header')).not.toHaveTextContent('1 failed')
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Recovering')
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('data-streaming', 'true')
      expect(screen.queryByTestId('mock-thinking-content')).toBeNull()
    })

    it('consolidates live intermediate commentary into one completed Processed group on settlement', () => {
      activateTurn('streaming')
      const agentConfig = {
        ...defaultMessageRenderConfig,
        expandLiveToolSteps: true,
        keepLiveIntermediateAssistantText: true,
        keepIntermediateAssistantText: false
      }
      const parts = [
        { type: 'text', text: 'Inspecting files first.' },
        toolPart('read-1', 'output-available', 'Read'),
        { type: 'text', text: 'Applying the fix now.' },
        toolPart('edit-1', 'input-available', 'Edit')
      ] as unknown as CherryMessagePart[]

      const { rerender } = renderParts(parts, msg({ status: 'pending' }), {}, agentConfig)

      expect(screen.getByText('Inspecting files first.')).toBeVisible()
      expect(screen.getByText('Applying the fix now.')).toBeVisible()
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')

      finishTurn('done')
      const settledParts = [
        { type: 'text', text: 'Inspecting files first.' },
        toolPart('read-1', 'output-available', 'Read'),
        { type: 'text', text: 'Applying the fix now.' },
        toolPart('edit-1', 'output-available', 'Edit'),
        { type: 'text', text: 'Final verified answer.' }
      ] as unknown as CherryMessagePart[]

      rerender(renderPartsTree(settledParts, msg({ status: 'success' }), {}, agentConfig))

      expect(screen.getAllByTestId('completed-process-trigger')).toHaveLength(1)
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByTestId('completed-process-trigger')).toHaveTextContent('Processed')
      expect(screen.getByText('Final verified answer.')).toBeVisible()
      expect(screen.queryByText('Inspecting files first.')).toBeNull()
      expect(screen.queryByText('Applying the fix now.')).toBeNull()
    })

    it('folds phase=commentary before phase=final_answer on settlement even without intervening tools', () => {
      activateTurn('streaming')
      const agentConfig = {
        ...defaultMessageRenderConfig,
        keepLiveIntermediateAssistantText: true,
        keepIntermediateAssistantText: false
      }
      const parts = [
        {
          type: 'text',
          text: 'Checking the workflow first.',
          providerMetadata: { codex: { itemId: 'a', kind: 'agentMessage', phase: 'commentary' } }
        },
        {
          type: 'text',
          text: 'All checks passed.',
          providerMetadata: { codex: { itemId: 'b', kind: 'agentMessage', phase: 'final_answer' } }
        }
      ] as unknown as CherryMessagePart[]

      const { rerender } = renderParts(parts, msg({ status: 'pending' }), {}, agentConfig)
      expect(screen.getByText('Checking the workflow first.')).toBeVisible()
      expect(screen.getByText('All checks passed.')).toBeVisible()

      finishTurn('done')
      rerender(renderPartsTree(parts, msg({ status: 'success' }), {}, agentConfig))

      expect(screen.getAllByTestId('completed-process-trigger')).toHaveLength(1)
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByText('All checks passed.')).toBeVisible()
      expect(screen.queryByText('Checking the workflow first.')).toBeNull()
    })

    it('keeps a consolidated completed group open when the user expanded a child step inside a later live group', () => {
      activateTurn('streaming')
      const agentConfig = {
        ...defaultMessageRenderConfig,
        expandLiveToolSteps: true,
        keepLiveIntermediateAssistantText: true,
        keepIntermediateAssistantText: false
      }
      const liveParts = [
        { type: 'text', text: 'Inspecting files first.' },
        toolPart('read-1', 'output-available', 'Read'),
        { type: 'text', text: 'Checking tests next.' },
        { type: 'reasoning', text: 'Inspecting failing test', state: 'done' },
        toolPart('edit-1', 'input-available', 'Edit')
      ] as unknown as CherryMessagePart[]

      const { rerender } = renderParts(
        liveParts,
        msg({ status: 'pending', partIds: ['p0', 'p1', 'p2', 'p3', 'p4'] }),
        {},
        agentConfig
      )

      // Simulate the user actively opening a child tool step in the second
      // live group before completion. A reasoning child would fold at turn
      // end under thought auto-collapse; the tool step is the descendant the
      // consolidated group must stay open for.
      updateCachedMessageUiState('msg-1', (current) => ({
        ...current,
        disclosures: { ...current.disclosures, 'completed-process:p3\0tool-subfold:edit-1': true }
      }))

      finishTurn('done')
      const settledParts = [
        { type: 'text', text: 'Inspecting files first.' },
        toolPart('read-1', 'output-available', 'Read'),
        { type: 'text', text: 'Checking tests next.' },
        { type: 'reasoning', text: 'Inspecting failing test', state: 'done' },
        toolPart('edit-1', 'output-available', 'Edit'),
        { type: 'text', text: 'Final verified answer.' }
      ] as unknown as CherryMessagePart[]

      rerender(
        renderPartsTree(
          settledParts,
          msg({ status: 'success', partIds: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'] }),
          {},
          agentConfig
        )
      )

      expect(screen.getAllByTestId('completed-process-trigger')).toHaveLength(1)
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Inspecting failing test')
    })

    it('unifies mid-turn model retries into the active process group header without duplicating RetryStatusBlock', () => {
      activateTurn('streaming')
      const retryPart = {
        type: 'data-retry',
        data: { state: 'retrying', modelId: 'claude-sonnet', attempt: 2, reason: 'http 503: overloaded' }
      }
      const parts = [toolPart('read-1', 'output-available', 'Read'), retryPart] as unknown as CherryMessagePart[]

      const { rerender } = renderParts(parts, msg({ status: 'pending' }))

      expect(screen.getByTestId('process-header')).toHaveTextContent('message.retry.status')
      expect(screen.getByTestId('process-retry-reason')).toHaveTextContent('http 503: overloaded')
      expect(screen.queryByTestId('retry-status')).toBeNull()

      rerender(
        renderPartsTree(
          [
            toolPart('read-1', 'output-available', 'Read'),
            { type: 'data-retry', data: { state: 'settled' } }
          ] as unknown as CherryMessagePart[],
          msg({ status: 'pending' })
        )
      )

      expect(screen.getByTestId('process-header')).toHaveTextContent('Processing')
      expect(screen.queryByTestId('process-retry-reason')).toBeNull()
    })

    it('renders standalone RetryStatusBlock with visible reason when a retry happens before any process step', () => {
      activateTurn('streaming')
      renderParts(
        [
          {
            type: 'data-retry',
            data: { state: 'retrying', modelId: 'gpt-5', attempt: 1, reason: 'http 429: rate limit' }
          }
        ] as unknown as CherryMessagePart[],
        msg({ status: 'pending' })
      )

      expect(screen.getByTestId('retry-status')).toBeInTheDocument()
      expect(screen.getByTestId('retry-status-reason')).toHaveTextContent('http 429: rate limit')
    })

    it('treats awaiting approval as live even when the persisted message is success', () => {
      activateTurn('awaiting-approval')
      renderParts(
        [
          toolPart('read'),
          {
            ...toolPart('approval', 'approval-requested', 'Bash'),
            approval: { id: 'approval-1' }
          }
        ] as unknown as CherryMessagePart[],
        msg({ status: 'success' })
      )

      expect(document.querySelector('[data-live-process-run]')).toBeNull()
      expect(screen.queryByTestId('tool-history-divider')).toBeNull()
      expandCollapsedLiveToolGroups()
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
    })
  })

  describe('terminal layout', () => {
    it('keeps the fork link below the copied answer across new messages and reloads, and blocks repeat clicks', async () => {
      const user = userEvent.setup()
      const lookup = Promise.withResolvers<void>()
      const actions = { openForkSourceSession: vi.fn(() => lookup.promise) }
      const parts: CherryMessagePart[] = [
        { type: 'reasoning', text: 'Thinking', state: 'done' },
        { type: 'text', text: 'Copied answer' },
        { type: 'data-agent-session-fork', data: { sourceSessionId: 'parent' } }
      ]
      const { rerender, unmount } = renderParts(parts, msg(), actions)
      const link = screen.getByRole('button', { name: 'Continue in the original chat' })
      expectNodeBefore(screen.getByText('Copied answer'), link)
      await user.click(link)
      expect(link).toBeDisabled()
      await user.click(link)
      expect(actions.openForkSourceSession.mock.calls).toEqual([['parent']])
      await act(async () => lookup.resolve())
      expect(link).toBeEnabled()
      const history = () => (
        <>
          {renderPartsTree(JSON.parse(JSON.stringify(parts)), msg(), actions)}
          {renderPartsTree([{ type: 'text', text: 'New answer' }], msg({ id: 'msg-2' }), actions)}
        </>
      )
      rerender(history())
      expectNodeBefore(
        screen.getByText('Copied answer'),
        screen.getByRole('button', { name: 'Continue in the original chat' })
      )
      expectNodeBefore(
        screen.getByRole('button', { name: 'Continue in the original chat' }),
        screen.getByText('New answer')
      )
      unmount()
      render(history())
      expectNodeBefore(
        screen.getByText('Copied answer'),
        screen.getByRole('button', { name: 'Continue in the original chat' })
      )
      expectNodeBefore(
        screen.getByRole('button', { name: 'Continue in the original chat' }),
        screen.getByText('New answer')
      )
    })

    it('keeps completed session tools inside the process fold instead of rendering shortcuts outside it', () => {
      renderParts(
        [
          {
            ...toolPart('create-session', 'output-available', 'session_create'),
            input: { title: 'Research session' },
            output: {
              content: JSON.stringify({ ok: true, sessionId: 'session-research' }),
              metadata: { type: 'mcp', serverId: 'cherry-tools', serverName: 'cherry-tools' }
            }
          },
          {
            ...toolPart('read-session', 'output-available', 'session_read'),
            callProviderMetadata: {
              cherry: {
                tool: { name: 'session_read', type: 'mcp', serverId: 'cherry-tools', serverName: 'cherry-tools' }
              }
            },
            output: {
              content: JSON.stringify({ source: 'agent', sessionId: 'read-session', sessionName: 'Read title' }),
              metadata: { type: 'mcp', serverId: 'cherry-tools', serverName: 'cherry-tools' }
            }
          },
          { type: 'text', text: 'The new session is ready.' }
        ] as unknown as CherryMessagePart[],
        msg()
      )

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryAllByTestId('mock-message-tools')).toHaveLength(0)

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getAllByTestId('mock-message-tools').map((tool) => tool.dataset.toolName)).toEqual([
        'session_create',
        'session_read'
      ])
    })

    it('preserves completed process expansion when the same message metadata updates', () => {
      const parts = [toolPart('read'), { type: 'text', text: 'final answer' }] as unknown as CherryMessagePart[]
      const { rerender } = renderParts(parts, msg({ updatedAt: '2026-01-01T00:00:01Z' }))

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')

      rerender(renderPartsTree(parts, msg({ updatedAt: '2026-01-01T00:00:02Z' })))

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByTestId('tool-history-content')).toBeInTheDocument()
    })

    it('folds process narration with its provider tool while keeping the final answer outside', () => {
      renderParts([
        { type: 'text', text: 'Searching provider sources' },
        { ...toolPart('search', 'output-available', 'web_search'), toolType: 'provider' },
        { type: 'text', text: 'Provider-backed final answer' }
      ] as unknown as CherryMessagePart[])

      expect(screen.queryByText('Searching provider sources')).toBeNull()
      expect(screen.getByText('Provider-backed final answer')).toBeInTheDocument()
      const historyTrigger = screen.getByTestId('completed-process-trigger')
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')

      fireEvent.click(historyTrigger)
      expect(screen.getByText('Searching provider sources')).toBeInTheDocument()
    })

    it('shows each completed prose part inline and leaves tools and reasoning in the fold', () => {
      renderParts(
        [
          { type: 'text', text: 'First update' },
          toolPart('read'),
          { type: 'text', text: 'Second update' },
          { type: 'reasoning', text: 'Checking result', state: 'done' },
          toolPart('edit'),
          { type: 'text', text: 'Final answer' }
        ] as unknown as CherryMessagePart[],
        msg(),
        {},
        { ...defaultMessageRenderConfig, keepIntermediateAssistantText: true }
      )

      for (const text of ['First update', 'Second update', 'Final answer']) {
        expect(screen.getByText(text).closest('[data-testid="tool-history-content"]')).toBeNull()
      }
      expect(
        screen.getByText('First update').compareDocumentPosition(screen.getByText('Second update')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      expect(
        screen.getByText('Second update').compareDocumentPosition(screen.getByText('Final answer')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy()
      for (const trigger of screen.getAllByTestId('completed-process-trigger')) fireEvent.click(trigger)
      expandClosedProcesses()
      const [read, edit] = screen.getAllByTestId('mock-message-tools')
      expectNodeBefore(read, screen.getByText('Second update'))
      expectNodeBefore(screen.getByText('Second update'), edit)
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Checking result')
      expect(screen.getAllByText('First update')).toHaveLength(1)
    })

    it('does not show an empty completed process group for a non-renderable provider tool', () => {
      renderParts([
        { ...toolPart('search', 'output-available', 'unknown_provider_tool'), toolType: 'provider' },
        { type: 'text', text: 'Provider-backed final answer' }
      ] as unknown as CherryMessagePart[])

      expect(screen.getByText('Provider-backed final answer')).toBeInTheDocument()
      expect(screen.queryByTestId('completed-process-trigger')).toBeNull()
    })

    it('omits tool-bound ellipsis fillers from completed history details', () => {
      renderParts([
        toolPart('read'),
        { type: 'text', text: '...' },
        toolPart('edit'),
        { type: 'text', text: 'Final answer' }
      ] as unknown as CherryMessagePart[])

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expandClosedProcesses()

      expect(screen.queryByText('...')).toBeNull()
      expect(screen.getByTestId('mock-tool-group-content')).toHaveAttribute('data-count', '2')
      expect(screen.getByText('Final answer')).toBeInTheDocument()
    })

    it('preserves a standalone awaiting AskUser tool in a terminal snapshot', () => {
      renderParts([
        {
          ...toolPart('ask', 'approval-requested', 'AskUserQuestion'),
          approval: { id: 'ask-approval' }
        }
      ] as unknown as CherryMessagePart[])

      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-status', 'waiting')
    })

    it('keeps completed reasoning visible when thinking auto-collapse is disabled', () => {
      renderParts(
        [
          { type: 'reasoning', text: 'Deep thought', state: 'done' },
          { type: 'text', text: 'final answer' }
        ],
        msg(),
        {},
        { ...defaultMessageRenderConfig, thoughtAutoCollapse: false }
      )
      expect(screen.getByRole('button', { name: /Processed/ })).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Deep thought')
      expect(screen.getByText('final answer')).toBeVisible()
    })

    it('keeps tool-only history collapsed when thinking auto-collapse is disabled', () => {
      renderParts(
        [toolPart('read')] as unknown as CherryMessagePart[],
        msg(),
        {},
        {
          ...defaultMessageRenderConfig,
          thoughtAutoCollapse: false
        }
      )
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
    })

    it('resets a manual pure-reasoning choice on preference changes without disturbing tool history', () => {
      const parts = [
        { type: 'reasoning', text: 'Check inputs', state: 'done' },
        { type: 'text', text: 'Progress' },
        toolPart('edit')
      ] as CherryMessagePart[]
      const message = msg()
      const show = (auto: boolean) =>
        renderPartsTree(
          parts,
          message,
          {},
          { ...defaultMessageRenderConfig, keepIntermediateAssistantText: true, thoughtAutoCollapse: auto }
        )
      const { rerender } = render(show(true))
      const [thought, tools] = screen.getAllByTestId('completed-process-trigger')
      fireEvent.click(tools)
      fireEvent.click(thought)
      fireEvent.click(thought)
      rerender(show(false))
      expect(thought).toHaveAttribute('aria-expanded', 'true')
      rerender(show(true))
      expect(thought).toHaveAttribute('aria-expanded', 'false')
      expect(tools).toHaveAttribute('aria-expanded', 'true')
    })

    it('expands a collapsed reasoning group when thinking auto-collapse is disabled while mounted', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'final answer' }
      ] as unknown as CherryMessagePart[]
      const message = msg()
      const { rerender } = render(
        renderPartsTree(parts, message, {}, { ...defaultMessageRenderConfig, thoughtAutoCollapse: true })
      )
      expect(screen.getByRole('button', { name: /Processed/ })).toHaveAttribute('aria-expanded', 'false')

      rerender(renderPartsTree(parts, message, {}, { ...defaultMessageRenderConfig, thoughtAutoCollapse: false }))
      expect(screen.getByRole('button', { name: /Processed/ })).toHaveAttribute('aria-expanded', 'true')
    })

    it('collapses an expanded reasoning group when thinking auto-collapse is enabled while mounted', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'final answer' }
      ] as unknown as CherryMessagePart[]
      const message = msg()
      const { rerender } = render(
        renderPartsTree(parts, message, {}, { ...defaultMessageRenderConfig, thoughtAutoCollapse: false })
      )
      expect(screen.getByRole('button', { name: /Processed/ })).toHaveAttribute('aria-expanded', 'true')

      rerender(renderPartsTree(parts, message, {}, { ...defaultMessageRenderConfig, thoughtAutoCollapse: true }))
      expect(screen.getByRole('button', { name: /Processed/ })).toHaveAttribute('aria-expanded', 'false')
    })

    it('expands oversized reasoning history when thinking auto-collapse is disabled', () => {
      renderParts(
        [
          { type: 'reasoning', text: 'x'.repeat(120_000), state: 'done' },
          { type: 'text', text: 'final answer' }
        ] as unknown as CherryMessagePart[],
        msg(),
        {},
        { ...defaultMessageRenderConfig, thoughtAutoCollapse: false }
      )
      expect(screen.getByRole('button', { name: /Processed/ })).toHaveAttribute('aria-expanded', 'true')
    })

    it('lists every step of a running turn without a click when tool steps expand', () => {
      activateTurn()
      renderParts(
        [toolPart('read'), toolPart('edit', 'input-available')] as unknown as CherryMessagePart[],
        msg({ status: 'pending' }),
        {},
        { ...defaultMessageRenderConfig, expandToolSteps: true, expandLiveToolSteps: true }
      )

      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
    })

    it('lists every step of a running Agent turn without a click when completed steps stay collapsed', () => {
      activateTurn()
      renderParts(
        [toolPart('read'), toolPart('edit', 'input-available')] as unknown as CherryMessagePart[],
        msg({ status: 'pending' }),
        {},
        {
          ...defaultMessageRenderConfig,
          expandToolSteps: false,
          expandLiveToolSteps: true,
          keepIntermediateAssistantText: true
        }
      )

      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
    })

    it('keeps regular chat running steps folded when completed steps stay collapsed', () => {
      activateTurn()
      renderParts(
        [toolPart('read'), toolPart('edit', 'input-available')] as unknown as CherryMessagePart[],
        msg({ status: 'pending' }),
        {},
        { ...defaultMessageRenderConfig, expandToolSteps: false, expandLiveToolSteps: false }
      )

      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByTestId('process-header')).toBeInTheDocument()
      const previewTools = within(screen.getByTestId('live-process-latest-row')).getAllByTestId('mock-message-tools')
      expect(previewTools).toHaveLength(1)
      expect(previewTools[0]).toHaveAttribute('data-tool-name', 'edit')

      expandClosedProcesses()
      expect(screen.queryByTestId('live-process-latest-row')).toBeNull()
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
    })

    it('keeps mixed reasoning + tool groups auto-collapsed even when thinking auto-collapse is disabled', () => {
      renderParts(
        [
          { type: 'reasoning', text: 'Deep thought', state: 'done' },
          toolPart('read'),
          { type: 'text', text: 'done' }
        ] as unknown as CherryMessagePart[],
        msg(),
        {},
        { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: false }
      )

      const trigger = screen.getByTestId('completed-process-trigger')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(trigger)
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Deep thought')
    })

    it('does not let thoughtAutoCollapse reopen a mixed tool group carrying legacy intent', () => {
      const withIntent = (id: string) => ({ ...toolPart(id), input: { path: `${id}.txt`, intent: `check ${id}` } })
      const reasoning = { type: 'reasoning', text: 'Weighing the next step', state: 'done' }
      const parts = [
        reasoning,
        withIntent('read'),
        reasoning,
        withIntent('grep'),
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const message = msg()
      const config = (thoughtAutoCollapse: boolean) => ({
        ...defaultMessageRenderConfig,
        expandToolSteps: true,
        thoughtAutoCollapse
      })

      const { rerender } = render(renderPartsTree(parts, message, {}, config(true)))
      expect(screen.getAllByTestId('mock-thinking-block')).toHaveLength(2)
      expect(screen.queryByText(/check read|check grep/)).toBeNull()
      const historyTrigger = screen.getByTestId('completed-process-trigger')
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')

      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')

      rerender(renderPartsTree(parts, message, {}, config(false)))
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
    })

    it('collapses a manually opened pure-reasoning group and its inner thought when the turn finishes', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const historyTrigger = screen.getByTestId('completed-process-trigger')
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')

      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')
      // Open the inner thought before settlement, through the real disclosure.
      fireEvent.click(screen.getByTestId('mock-thinking-block'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'true')

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()

      // Reopening the parent must show the inner thought folded, not the
      // manual expand from before the turn ended.
      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'false')
    })

    it('folds the inner thought of a pure-reasoning group closed before turn end when the turn finishes', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const historyTrigger = screen.getByTestId('completed-process-trigger')
      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(screen.getByTestId('mock-thinking-block'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'true')

      // Closing the group unmounts the thought, so its streaming-end fold
      // cannot run; the turn-end reset must still fold the inner choice.
      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'false')
    })

    it('folds only the inner reasoning of a mixed group closed before turn end when the turn finishes', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        toolPart('read-1', 'output-available', 'Read'),
        toolPart('read-2', 'output-available', 'Read'),
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const historyTrigger = screen.getByTestId('completed-process-trigger')
      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(screen.getByTestId('mock-thinking-block'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'true')

      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      // Reopening after the turn shows the tool steps again, with only the
      // inner reasoning folded.
      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'false')
    })

    it('folds a pure-reasoning group closed before turn end when live grouping splits it apart', () => {
      const parts = [
        { type: 'reasoning', text: 'First thought', state: 'done' },
        { type: 'text', text: 'Moving on.' },
        { type: 'reasoning', text: 'Second thought', state: 'done' },
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      // Agent sessions keep intermediate text inline only while live, so the
      // two thoughts mount in separate live groups but one settled group.
      const config = {
        ...defaultMessageRenderConfig,
        expandToolSteps: false,
        thoughtAutoCollapse: true,
        keepLiveIntermediateAssistantText: true,
        keepIntermediateAssistantText: false
      }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const liveTriggers = screen.getAllByTestId('completed-process-trigger')
      expect(liveTriggers).toHaveLength(2)
      const secondTrigger = liveTriggers[1]
      fireEvent.click(secondTrigger)
      expect(secondTrigger).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(screen.getByTestId('mock-thinking-block'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'true')

      // Closing the live group unmounts its thought; the settled group has a
      // different key, so the fold must reach the live outer choice.
      fireEvent.click(secondTrigger)
      expect(secondTrigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const settledTrigger = screen.getByTestId('completed-process-trigger')
      expect(settledTrigger).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(settledTrigger)
      for (const block of screen.getAllByTestId('mock-thinking-block')) {
        expect(block).toHaveAttribute('aria-expanded', 'false')
      }
    })

    it('folds only inner reasoning of a mixed group closed before turn end when live grouping splits it apart', () => {
      const parts = [
        { type: 'reasoning', text: 'First thought', state: 'done' },
        toolPart('read-1', 'output-available', 'Read'),
        { type: 'text', text: 'Moving on.' },
        { type: 'reasoning', text: 'Second thought', state: 'done' },
        toolPart('read-2', 'output-available', 'Read'),
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = {
        ...defaultMessageRenderConfig,
        expandToolSteps: false,
        thoughtAutoCollapse: true,
        keepLiveIntermediateAssistantText: true,
        keepIntermediateAssistantText: false
      }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const liveTriggers = screen.getAllByTestId('completed-process-trigger')
      expect(liveTriggers).toHaveLength(2)
      const secondTrigger = liveTriggers[1]
      fireEvent.click(secondTrigger)
      expect(secondTrigger).toHaveAttribute('aria-expanded', 'true')
      fireEvent.click(screen.getByTestId('mock-thinking-block'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'true')

      fireEvent.click(secondTrigger)
      expect(secondTrigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const settledTrigger = screen.getByTestId('completed-process-trigger')
      expect(settledTrigger).toHaveAttribute('aria-expanded', 'false')
      // Reopening shows both tool steps again, with only reasoning folded.
      fireEvent.click(settledTrigger)
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
      for (const block of screen.getAllByTestId('mock-thinking-block')) {
        expect(block).toHaveAttribute('aria-expanded', 'false')
      }
    })

    it('collapses a pure-reasoning thought opened from the live preview when the turn finishes', () => {
      const liveParts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'Answer streaming', state: 'streaming' }
      ] as unknown as CherryMessagePart[]
      const settledParts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'Answer streaming' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const activeMessage = msg({ status: 'pending' })
      const finishedMessage = msg()

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={liveParts}>
          {renderPartsTree(liveParts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      // The finished thought shows in the collapsed live group's preview row.
      // Opening it records no outer choice; the group opens through the
      // descendant rule in useMessageDisclosureState.
      const previewThought = within(screen.getByTestId('live-process-latest-row')).getByTestId('mock-thinking-block')
      fireEvent.click(previewThought)
      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'true')

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={settledParts}>
          {renderPartsTree(settledParts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const settledTrigger = screen.getByTestId('completed-process-trigger')
      expect(settledTrigger).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(settledTrigger)
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'false')
    })

    it('collapses a mixed-group thought opened from the live preview when the turn finishes', () => {
      const liveParts = [
        { type: 'reasoning', text: 'First thought', state: 'done' },
        toolPart('read-1', 'output-available', 'Read'),
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'Answer streaming', state: 'streaming' }
      ] as unknown as CherryMessagePart[]
      const settledParts = [
        { type: 'reasoning', text: 'First thought', state: 'done' },
        toolPart('read-1', 'output-available', 'Read'),
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'Answer streaming' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const activeMessage = msg({ status: 'pending' })
      const finishedMessage = msg()

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={liveParts}>
          {renderPartsTree(liveParts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      // The finished thought shows in the collapsed live group's preview row.
      // Opening it records no outer choice; the group opens through the
      // descendant rule in useMessageDisclosureState.
      const previewThought = within(screen.getByTestId('live-process-latest-row')).getByTestId('mock-thinking-block')
      fireEvent.click(previewThought)
      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
      const openedThought = screen
        .getAllByTestId('mock-thinking-block')
        .find((block) => block.textContent === 'Deep thought')
      expect(openedThought).toHaveAttribute('aria-expanded', 'true')

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={settledParts}>
          {renderPartsTree(settledParts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      // The mixed group never got an explicit outer choice, so folding the
      // inner thought also releases the implicit parent to its default.
      const settledTrigger = screen.getByTestId('completed-process-trigger')
      expect(settledTrigger).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(settledTrigger)
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(1)
      for (const block of screen.getAllByTestId('mock-thinking-block')) {
        expect(block).toHaveAttribute('aria-expanded', 'false')
      }
    })

    it('keeps a manually opened mixed intent-bearing group open at turn end but folds its inner reasoning', () => {
      const withIntent = (id: string) => ({ ...toolPart(id), input: { path: `${id}.txt`, intent: `check ${id}` } })
      const parts = [
        { type: 'reasoning', text: 'Weighing the next step', state: 'done' },
        withIntent('read'),
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      // The settled group mounts collapsed even while the turn is still running.
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()
      const historyTrigger = screen.getByTestId('completed-process-trigger')
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')

      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')
      // Tool intents no longer hide reasoning, so the opened group shows it.
      expect(screen.queryByTestId('mock-thinking-block')).not.toBeNull()
      fireEvent.click(screen.getByTestId('mock-thinking-block'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'true')

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      // Mixed tool groups own their folding lifecycle: the outer group (and
      // its tool steps) stay open, only the inner reasoning folds.
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(1)
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'false')
    })

    it('does not close a mixed reasoning-plus-tools group at turn end while its tool steps are open', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        toolPart('read-1', 'output-available', 'Read'),
        toolPart('read-2', 'output-available', 'Read'),
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const historyTrigger = screen.getByTestId('completed-process-trigger')
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')
      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
      const subfold = screen.queryByTestId('tool-subfold-trigger')
      if (subfold) {
        fireEvent.click(subfold)
        expect(subfold).toHaveAttribute('aria-expanded', 'true')
      }
      fireEvent.click(screen.getByTestId('mock-thinking-block'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'true')

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      // The user is inspecting tool results: the outer group stays open and
      // the tools stay visible; only the inner reasoning folds.
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
      if (subfold) {
        expect(screen.getByTestId('tool-subfold-trigger')).toHaveAttribute('aria-expanded', 'true')
      }
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('aria-expanded', 'false')
    })

    it('collapses a manually opened pure-reasoning group when the turn finishes while the row is unmounted', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const mounted = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')

      // Topic switch unmounts the row, then the background turn finishes.
      mounted.unmount()
      finishTurn('done')

      render(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
    })

    it('preserves a post-turn manual open across remounts with auto-collapse on', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        toolPart('read'),
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      finishTurn('done')
      const mounted = render(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')

      // Manual toggle made after the turn ends must survive remounts.
      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
      mounted.unmount()

      render(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
    })

    it('does not write explicit disclosure state for never-opened reasoning keys on turn end', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      const disclosures = getCachedMessageUiState(finishedMessage.id).disclosures ?? {}
      expect(disclosures['reasoning:msg-1-part-0']).toBeUndefined()
      expect(Object.keys(disclosures).some((key) => key.endsWith('reasoning:msg-1-part-0'))).toBe(false)
      expect(disclosures['thought-auto-collapse-armed']).toBeUndefined()
    })

    it('collapses a manually opened pure-reasoning group after the turn finishes while simplified presentation hides reasoning', () => {
      const parts = [
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'done' }
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandToolSteps: false, thoughtAutoCollapse: true }
      const simplifiedConfig = { ...config, presentation: 'simplified' as const }
      const activeMessage = msg({ status: 'pending', isBeforeLatestRunInput: true })
      const finishedMessage = msg({ isBeforeLatestRunInput: true })

      activateTurn('streaming')
      const { rerender } = render(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')

      // Simplified presentation filters reasoning out, and the turn finishes
      // there; the pending collapse must survive until reasoning renders again.
      rerender(
        <MessagePartsScopeProvider messageId={activeMessage.id} parts={parts}>
          {renderPartsTree(parts, activeMessage, {}, simplifiedConfig)}
        </MessagePartsScopeProvider>
      )
      finishTurn('done')
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, simplifiedConfig)}
        </MessagePartsScopeProvider>
      )
      rerender(
        <MessagePartsScopeProvider messageId={finishedMessage.id} parts={parts}>
          {renderPartsTree(parts, finishedMessage, {}, config)}
        </MessagePartsScopeProvider>
      )

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
    })

    it('auto-collapses an earlier settled mixed group when a new live group starts, even with thoughtAutoCollapse disabled', () => {
      activateTurn('streaming')
      const pendingMessage = msg({ id: 'msg-mixed-handoff', status: 'pending' })
      const agentConfig = {
        ...defaultMessageRenderConfig,
        expandToolSteps: false,
        expandLiveToolSteps: true,
        keepLiveIntermediateAssistantText: true,
        thoughtAutoCollapse: false
      }
      const firstGroupParts = [
        { type: 'reasoning', text: 'Checking files', state: 'done' },
        toolPart('read', 'output-available'),
        { type: 'text', text: 'Moving to edit.' }
      ] as unknown as CherryMessagePart[]

      const { rerender } = renderParts(firstGroupParts, pendingMessage, {}, agentConfig)
      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')

      const secondGroupParts = [
        ...firstGroupParts,
        toolPart('edit', 'input-available')
      ] as unknown as CherryMessagePart[]
      rerender(renderPartsTree(secondGroupParts, pendingMessage, {}, agentConfig))

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
    })

    it('keeps live Chat mixed reasoning + tool groups compact even when thoughtAutoCollapse is disabled', () => {
      activateTurn('streaming')
      renderParts(
        [
          { type: 'reasoning', text: 'Checking tools', state: 'done' },
          toolPart('read', 'input-available')
        ] as unknown as CherryMessagePart[],
        msg({ id: 'msg-chat-mixed', status: 'pending' }),
        {},
        { ...defaultMessageRenderConfig, expandLiveToolSteps: false, thoughtAutoCollapse: false }
      )

      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'false')
    })

    it('auto-expands a settled data-error group without trailing answer in the addressed live layout', async () => {
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'child', sessionId: 's-err', toolCallId: 'parent-err' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const parts = [
        toolPart('read', 'output-available'),
        { type: 'data-error', data: { message: 'Stream aborted' } },
        toolPart('edit', 'output-available')
      ] as unknown as CherryMessagePart[]
      const partIds = ['p0', 'p1', 'p2']
      const row = { id: 'msg-addr-err', role: 'assistant' as const, parts, partIds }
      await act(async () =>
        attachment.resolve({
          ...target,
          active: true,
          available: true,
          canSubmit: true,
          contextId: 'c-err',
          revision: 0,
          messages: [row]
        })
      )
      activateTurn('streaming')

      const rendered = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(
            parts,
            msg({ id: 'msg-addr-err', status: 'pending', partIds, isBeforeLatestRunInput: true }),
            {},
            { ...defaultMessageRenderConfig, expandToolSteps: false, expandLiveToolSteps: false }
          )}
        </ProjectionReaderProvider>
      )

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByTestId('process-header')).toHaveTextContent('Error')
      rendered.unmount()
      stop()
    })

    it('keeps a finished turn’s steps open when tool steps expand, until the user closes them', () => {
      renderParts(
        [toolPart('read'), toolPart('edit'), { type: 'text', text: 'done' }] as unknown as CherryMessagePart[],
        msg(),
        {},
        { ...defaultMessageRenderConfig, expandToolSteps: true }
      )

      const historyTrigger = screen.getByTestId('completed-process-trigger')
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)

      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')
    })

    it('starts a long completed history collapsed even when tool steps expand', () => {
      const parts = Array.from({ length: 81 }, (_, index) => toolPart(`read-${index}`))
      renderParts(
        parts as unknown as CherryMessagePart[],
        msg(),
        {},
        {
          ...defaultMessageRenderConfig,
          expandToolSteps: true
        }
      )

      const historyTrigger = screen.getByTestId('completed-process-trigger')
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryAllByTestId('mock-message-tools')).toHaveLength(0)

      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')
      expect(screen.queryAllByTestId('mock-message-tools').length).toBeGreaterThan(0)
    })

    it('starts a text-heavy completed history collapsed even when tool steps expand', () => {
      renderParts(
        [{ ...toolPart('read'), output: { content: 'x'.repeat(120_000) } }] as unknown as CherryMessagePart[],
        msg(),
        {},
        { ...defaultMessageRenderConfig, expandToolSteps: true }
      )

      const historyTrigger = screen.getByTestId('completed-process-trigger')
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryAllByTestId('mock-message-tools')).toHaveLength(0)

      fireEvent.click(historyTrigger)
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')
    })

    it('stops walking a wide payload once the budget is exhausted', () => {
      let reads = 0
      const wide: Record<string, unknown> = {}
      Object.defineProperty(wide, 'content', { enumerable: true, get: () => 'x'.repeat(120_000) })
      for (let index = 0; index < 500; index += 1) {
        Object.defineProperty(wide, `rest-${index}`, {
          enumerable: true,
          get: () => {
            reads += 1
            return 'y'
          }
        })
      }

      renderParts(
        [{ ...toolPart('read'), output: wide }] as unknown as CherryMessagePart[],
        msg(),
        {},
        {
          ...defaultMessageRenderConfig,
          expandToolSteps: true
        }
      )

      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(reads).toBe(0)
    })

    it('reveals completed thinking behind the process summary for a reasoning-and-answer message', () => {
      renderParts([
        { type: 'reasoning', text: 'Deep thought', state: 'done' },
        { type: 'text', text: 'final answer' }
      ] as unknown as CherryMessagePart[])

      expect(screen.getByText('final answer')).toBeInTheDocument()
      const historyTrigger = screen.getByTestId('completed-process-trigger')
      expect(historyTrigger).not.toHaveTextContent('Deep thought')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()

      fireEvent.click(historyTrigger)
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Deep thought')
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('data-streaming', 'false')
    })

    it('collapses a successful retry while keeping the original failure available', () => {
      const lookup = toolPart('failed', 'output-error', 'lookup')
      renderParts([
        lookup,
        { ...toolPart('retry', 'output-available', 'lookup'), input: lookup.input },
        { type: 'text', text: 'Recovered answer' }
      ] as unknown as CherryMessagePart[])
      const trigger = screen.getByTestId('completed-process-trigger')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveTextContent('Processed')
      fireEvent.click(trigger)
      expect(screen.getAllByTestId('mock-message-tools')[0]).toHaveAttribute('data-status', 'error')
    })

    it('keeps an unrelated failure visible without eagerly mounting oversized history', () => {
      renderParts([
        toolPart('missing', 'output-error', 'lookup'),
        { ...toolPart('other', 'output-available', 'lookup'), output: 'x'.repeat(120_000) }
      ] as unknown as CherryMessagePart[])
      const trigger = screen.getByTestId('completed-process-trigger')
      expect(trigger).toHaveTextContent('1 failed')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByTestId('mock-message-tools')).toBeNull()
    })

    it('keeps the failure visible when a different tool succeeds', () => {
      renderParts(
        [
          toolPart('failed', 'output-error'),
          toolPart('cleanup'),
          { type: 'text', text: 'Recovered answer' }
        ] as unknown as CherryMessagePart[],
        msg({ updatedAt: '2026-01-01T00:00:01Z' })
      )

      const trigger = screen.getByTestId('completed-process-trigger')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveTextContent('1 failed')
      expect(screen.getByText('Recovered answer')).toBeVisible()
      fireEvent.click(trigger)

      const failedTool = screen
        .getAllByTestId('mock-message-tools')
        .find((node) => node.getAttribute('data-tool-name') === 'failed')
      expect(failedTool).toHaveAttribute('data-status', 'error')
    })

    it('auto-collapses reasoning and intermediate tool failures once a final answer is given', () => {
      renderParts(
        [
          { type: 'reasoning', text: 'Planning search', state: 'done' },
          toolPart('search-1', 'output-error'),
          toolPart('search-2', 'output-error'),
          { type: 'text', text: 'Final answer' }
        ] as unknown as CherryMessagePart[],
        msg({ updatedAt: '2026-01-01T00:00:01Z' })
      )

      expect(screen.getByText('Final answer')).toBeVisible()
      const trigger = screen.getByTestId('completed-process-trigger')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveTextContent('2 failed')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()
      expect(screen.queryByTestId('mock-message-tools')).toBeNull()

      fireEvent.click(trigger)
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Planning search')
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
    })

    it('shows one warning when turn-start and in-loop automatic compaction fail alike', async () => {
      const user = userEvent.setup()
      renderParts([
        { type: 'data-compaction-anchor', data: { status: 'failed', phase: 'turn-start', reason: 'summary-failed' } },
        { type: 'reasoning', text: 'Continuing the reply', state: 'done' },
        { type: 'data-compaction-anchor', data: { status: 'failed', phase: 'in-loop', reason: 'summary-failed' } },
        { type: 'text', text: 'Reply still completed' }
      ])

      expect(screen.getAllByRole('alert')).toHaveLength(1)
      await user.click(screen.getByRole('button', { name: /Processed/ }))
      expect(screen.getByText('Reply still completed')).toBeVisible()
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Continuing the reply')
      expect(screen.getAllByRole('alert')).toHaveLength(1)
    })

    it.each([
      { status: 'failed', phase: 'in-loop', reason: 'rate-limited' },
      { status: 'failed', phase: 'in-loop', reason: 'summary-failed', trigger: 'manual' },
      { status: 'failed', phase: 'agent-session', reason: 'summary-failed' },
      { status: 'failed', phase: 'in-loop' }
    ] as const)('retains a separate compaction failure for %j', async (data) => {
      const user = userEvent.setup()
      renderParts([
        { type: 'data-compaction-anchor', data: { status: 'failed', phase: 'turn-start', reason: 'summary-failed' } },
        { type: 'reasoning', text: 'Continuing the reply', state: 'done' },
        { type: 'data-compaction-anchor', data },
        { type: 'text', text: 'Reply still completed' }
      ])
      await user.click(screen.getByRole('button', { name: /Processed/ }))
      expect(screen.getAllByRole('alert')).toHaveLength(2)
    })

    it('shows a later failure after compaction recovered within the reply', async () => {
      const user = userEvent.setup()
      renderParts([
        { type: 'data-compaction-anchor', data: { status: 'failed', phase: 'turn-start', reason: 'summary-failed' } },
        {
          type: 'data-compaction-anchor',
          data: { status: 'done', phase: 'in-loop', preTokens: 9000, postTokens: 3000 }
        },
        { type: 'data-compaction-anchor', data: { status: 'failed', phase: 'in-loop', reason: 'summary-failed' } },
        { type: 'text', text: 'Reply still completed' }
      ])
      await user.click(screen.getByRole('button', { name: /Processed/ }))
      expect(screen.getAllByRole('alert')).toHaveLength(2)
    })

    it('keeps matching compaction failures visible during a live reply and coalesces them after settling', async () => {
      const user = userEvent.setup()
      const initialParts: CherryMessagePart[] = [
        { type: 'data-compaction-anchor', data: { status: 'failed', phase: 'turn-start', reason: 'summary-failed' } },
        { type: 'reasoning', text: 'Continuing the reply', state: 'streaming' },
        { type: 'data-compaction-anchor', data: { status: 'compacting', phase: 'in-loop' } }
      ]
      const config = { ...defaultMessageRenderConfig, expandLiveToolSteps: true }
      activateTurn('streaming')
      const { rerender } = renderParts(initialParts, msg({ status: 'pending' }), {}, config)
      expect(screen.getByText('chat.compaction.compacting')).toBeVisible()
      expect(screen.getAllByRole('alert')).toHaveLength(1)
      const failedParts: CherryMessagePart[] = [
        ...initialParts.slice(0, 2),
        { type: 'data-compaction-anchor', data: { status: 'failed', phase: 'in-loop', reason: 'summary-failed' } }
      ]
      rerender(renderPartsTree(failedParts, msg({ status: 'pending' }), {}, config))
      expect(screen.queryByText('chat.compaction.compacting')).not.toBeInTheDocument()
      expect(screen.getAllByRole('alert')).toHaveLength(2)
      finishTurn('done')
      const completedParts: CherryMessagePart[] = [...failedParts, { type: 'text', text: 'Reply still completed' }]
      rerender(renderPartsTree(completedParts, msg(), {}, config))
      await user.click(screen.getByRole('button', { name: /Processed/ }))
      expect(screen.getByText('Reply still completed')).toBeVisible()
      expect(screen.getAllByRole('alert')).toHaveLength(1)
    })

    it('auto-collapses a data-error inside process history when a final answer follows', () => {
      renderParts([
        { type: 'reasoning', text: 'Trying first path', state: 'done' },
        { type: 'data-error', data: { name: 'Err', message: 'transient failure' } },
        { type: 'text', text: 'Final answer after recovery' }
      ] as unknown as CherryMessagePart[])

      expect(screen.getByText('Final answer after recovery')).toBeVisible()
      const trigger = screen.getByTestId('completed-process-trigger')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveTextContent('Error')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()

      fireEvent.click(trigger)
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Trying first path')
      expect(screen.getByTestId('mock-error-block')).toHaveAttribute('data-error-message', 'transient failure')
    })

    it('keeps a live turn with tool failures open and auto-collapses once settled with a final answer', () => {
      const liveParts = [
        { type: 'reasoning', text: 'Checking PRs', state: 'streaming' },
        toolPart('gh-1', 'output-error')
      ] as unknown as CherryMessagePart[]
      const config = { ...defaultMessageRenderConfig, expandLiveToolSteps: true }

      activateTurn('streaming')
      const { rerender } = render(renderPartsTree(liveParts, msg({ status: 'pending' }), {}, config))
      expect(screen.getByTestId('live-tool-group-header')).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-status', 'error')

      finishTurn('done')
      const completedParts = [
        { type: 'reasoning', text: 'Checking PRs', state: 'done' },
        toolPart('gh-1', 'output-error'),
        { type: 'text', text: 'Done with summary' }
      ] as unknown as CherryMessagePart[]
      rerender(renderPartsTree(completedParts, msg({ status: 'success' }), {}, config))

      expect(screen.getByText('Done with summary')).toBeVisible()
      const trigger = screen.getByTestId('completed-process-trigger')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveTextContent('1 failed')
      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()
    })

    it('shows an imported OpenCode tool failure in the collapsed summary and expanded tool row', () => {
      renderParts([
        {
          type: 'dynamic-tool',
          toolCallId: 'history:message:0',
          toolName: 'historical_tool',
          state: 'output-error',
          input: { filePath: 'notes.md' },
          errorText: 'File not found',
          callProviderMetadata: {
            cherry: { tool: { type: 'mcp', name: 'read', serverId: 'history-import', serverName: 'opencode' } }
          }
        }
      ])

      const trigger = screen.getByTestId('completed-process-trigger')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveTextContent('1 failed')
      fireEvent.click(trigger)
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-status', 'error')
    })

    it.each([false, true])('shows output truncation outside collapsed reasoning (partial answer: %s)', (hasAnswer) => {
      const answer = { type: 'text', text: 'partial answer' } as const
      const data = { message: 'Output limit reached', i18nKey: 'output_token_limit_reached' }
      renderParts([
        ...(hasAnswer ? [answer] : []),
        { type: 'reasoning', text: 'Investigating', state: 'done' },
        { type: 'data-error', data }
      ])

      expect(screen.queryByTestId('mock-thinking-block')).toBeNull()
      if (hasAnswer) expect(screen.getByText(answer.text)).toBeVisible()
      expect(screen.getByTestId('mock-error-block')).toBeVisible()
    })

    it('keeps terminal reasoning alongside the process error', () => {
      renderParts([
        { type: 'text', text: 'partial answer' },
        { type: 'reasoning', text: 'Investigating', state: 'done' },
        { type: 'data-error', data: { name: 'Err', message: 'failed after reasoning' } }
      ] as unknown as CherryMessagePart[])

      const historyTrigger = screen.getByRole('button', { name: 'Error' })
      expect(historyTrigger).toHaveAttribute('aria-expanded', 'true')
      expectNodeBefore(screen.getByText('partial answer'), screen.getByTestId('mock-thinking-block'))
      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Investigating')
      expect(screen.getByTestId('mock-error-block')).toHaveAttribute('data-error-message', 'failed after reasoning')
    })

    it('shows the final answer before collapsed trailing reasoning in a completed reply', () => {
      renderParts([
        { type: 'step-start' },
        { type: 'text', text: 'The draft is ready to review.', state: 'done' },
        { type: 'reasoning', text: 'Final verification', state: 'done' }
      ])

      expect(screen.getByText('The draft is ready to review.')).toBeVisible()
      expect(screen.getByTestId('completed-process-trigger')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByText('Final verification')).toBeNull()
    })

    it('shows consecutive final text parts before trailing reasoning without exposing earlier narration', () => {
      renderParts([
        { type: 'text', text: 'I will look up the draft.', state: 'done' },
        { ...toolPart('read'), type: 'dynamic-tool', state: 'output-available', output: {} },
        { type: 'text', text: 'The draft is ready.', state: 'done' },
        { type: 'text', text: 'Please review section two.', state: 'done' },
        { type: 'reasoning', text: 'Final verification', state: 'done' }
      ])

      expect(screen.getByText('The draft is ready.')).toBeVisible()
      expect(screen.getByText('Please review section two.')).toBeVisible()
      expect(screen.queryByText('I will look up the draft.')).toBeNull()
      expect(screen.queryByText('Final verification')).toBeNull()
    })

    it('keeps prose between tools inside their expandable history when intermediate text is off', () => {
      renderParts([
        toolPart('read'),
        { type: 'text', text: 'stable final answer' },
        toolPart('cleanup')
      ] as unknown as CherryMessagePart[])

      expect(screen.queryByText('stable final answer')).toBeNull()
      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expandClosedProcesses()
      const [read, cleanup] = screen.getAllByTestId('mock-message-tools')
      expectNodeBefore(read, screen.getByText('stable final answer'))
      expectNodeBefore(screen.getByText('stable final answer'), cleanup)
    })

    it('keeps non-process value parts visible beside collapsed tools', () => {
      renderParts([
        { type: 'file', url: 'file:///process.pdf', mediaType: 'application/pdf', filename: 'process.pdf' },
        toolPart('read'),
        { type: 'text', text: 'final answer' }
      ] as unknown as CherryMessagePart[])

      expect(screen.queryByTestId('mock-attachments')).toBeNull()
      expect(screen.getByText('final answer')).toBeInTheDocument()

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.getByTestId('mock-attachments')).toHaveAttribute('data-file-name', 'process.pdf')
    })

    it('keeps adjacent reasoning blocks inside the completed tool group', () => {
      renderParts([
        toolPart('read'),
        ...Array.from({ length: 4 }, (_, index) => ({
          type: 'reasoning',
          text: `thought ${index + 1}`,
          state: 'done'
        })),
        { type: 'text', text: 'final answer' }
      ] as unknown as CherryMessagePart[])

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expandClosedProcesses()

      expect(screen.getAllByTestId('mock-thinking-block')).toHaveLength(4)
      expect(screen.getByText('thought 4')).toBeInTheDocument()
      expect(screen.getByText('final answer')).toBeInTheDocument()
    })

    it('seals unfinished reasoning and tools when a terminal snapshot lacks end chunks', () => {
      renderParts([
        { type: 'reasoning', text: 'Interrupted thought', state: 'streaming' },
        toolPart('unfinished', 'input-streaming'),
        { type: 'text', text: 'partial answer' }
      ] as unknown as CherryMessagePart[])

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expandClosedProcesses()

      expect(screen.getByTestId('mock-thinking-block')).toHaveTextContent('Interrupted thought')
      expect(screen.getByTestId('mock-thinking-block')).toHaveAttribute('data-streaming', 'false')
      expect(screen.getByTestId('mock-message-tools')).toHaveAttribute('data-status', 'cancelled')
    })

    it('does not lose special value parts around completed process history', async () => {
      renderParts([
        toolPart('read'),
        { type: 'data-code', data: { content: 'answer()', language: 'ts' } },
        { type: 'data-compact', data: { content: 'summary', compactedContent: 'compacted source' } },
        { type: 'data-translation', data: { content: 'translated answer' } },
        { type: 'data-compaction-anchor', data: { trigger: 'auto', completedAt: '2026-01-01' } },
        { type: 'data-error', data: { name: 'Err', message: 'visible error' } },
        { type: 'file', url: 'https://img.test/result.png', mediaType: 'image/png' },
        { type: 'file', url: 'file:///result.pdf', mediaType: 'application/pdf', filename: 'result.pdf' },
        { type: 'data-video', data: { filePath: '/tmp/result.mp4' } },
        toolPart('cleanup')
      ] as unknown as CherryMessagePart[])

      expect(screen.getByTestId('mock-markdown').textContent).toContain('answer()')
      expect(screen.getByTestId('mock-compact-block')).toHaveTextContent('summary|compacted source')
      expect(screen.getByTestId('mock-translation-block')).toHaveTextContent('translated answer')
      expect(screen.getByRole('separator')).toBeInTheDocument()
      expect(screen.getByTestId('mock-error-block')).toHaveAttribute('data-error-message', 'visible error')
      expect(screen.getByTestId('mock-image-block')).toBeInTheDocument()
      expect(screen.getByTestId('mock-attachments')).toHaveAttribute('data-file-name', 'result.pdf')
      expect(await screen.findByTestId('mock-message-video')).toHaveAttribute('data-file-path', '/tmp/result.mp4')
      expect(screen.getAllByTestId('completed-process-trigger')).toHaveLength(2)
    })

    it('removes this message translation through the inline delete when the action is available', () => {
      const removeMessageTranslation = vi.fn()
      renderParts(
        [{ type: 'data-translation', data: { content: 'translated answer' } }] as unknown as CherryMessagePart[],
        msg({ id: 'msg-translated' }),
        { removeMessageTranslation }
      )

      const block = screen.getByTestId('mock-translation-block')
      expect(block).toHaveAttribute('data-has-delete', 'true')
      fireEvent.click(block)
      expect(removeMessageTranslation).toHaveBeenCalledWith('msg-translated')
    })

    it('treats data-handoff as a hidden frame-level part without rendering an inline block', () => {
      renderParts(
        [
          {
            type: 'data-handoff',
            data: {
              mode: 'full',
              fromAgent: { name: 'Agent A' },
              toAgent: { id: 'agent-b', name: 'Agent B' }
            }
          },
          { type: 'text', text: 'User prompt after switch' }
        ] as unknown as CherryMessagePart[],
        msg({ id: 'msg-user-handoff', role: 'user' })
      )

      expect(screen.getByText('User prompt after switch')).toBeInTheDocument()
      expect(screen.queryByTestId('mock-error-block')).not.toBeInTheDocument()
    })

    it('absorbs same-turn subagent_control into bottom subtasks while keeping failed and cross-turn fallbacks visible', () => {
      const openAgentToolFlow = vi.fn()
      const parts = [
        toolPart('read-1', 'output-available', 'Read'),
        {
          type: 'dynamic-tool',
          toolCallId: 'spawn-1',
          toolName: 'Agent',
          state: 'output-available',
          input: { description: 'Inspect module', prompt: 'Inspect module' },
          output: { sessionId: 'worker-1' },
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent',
                rawName: 'Agent',
                title: 'Inspect module',
                description: 'Inspect module',
                sessionId: 'worker-1'
              }
            }
          }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'ctrl-wait-same',
          toolName: 'wait',
          state: 'output-available',
          input: { ids: ['worker-1'] },
          output: { 'worker-1': { status: 'completed' } },
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent_control',
                rawName: 'wait',
                action: 'wait',
                targetIds: ['worker-1'],
                output: { 'worker-1': { status: 'completed' } }
              }
            }
          }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'ctrl-list',
          toolName: 'manage_subagents',
          state: 'output-available',
          input: { Action: 'list' },
          output: [],
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent_control',
                rawName: 'manage_subagents',
                action: 'list'
              }
            }
          }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'ctrl-stop-err',
          toolName: 'stop_subagent',
          state: 'output-error',
          input: { targetId: 'worker-1' },
          errorText: 'Worker already exited',
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent_control',
                rawName: 'stop_subagent',
                action: 'stop',
                targetIds: ['worker-1'],
                status: 'failed'
              }
            }
          }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'ctrl-wait-cross',
          toolName: 'wait',
          state: 'output-available',
          input: { ids: ['other-turn-worker'] },
          output: { 'other-turn-worker': { status: 'completed' } },
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent_control',
                rawName: 'wait',
                action: 'wait',
                targetIds: ['other-turn-worker'],
                output: { 'other-turn-worker': { status: 'completed' } }
              }
            }
          }
        },
        { type: 'text', text: 'Summary ready.' }
      ] as unknown as CherryMessagePart[]

      renderParts(parts, msg({ id: 'msg-subagent-absorb' }), { openAgentToolFlow })

      const trigger = screen.getByTestId('completed-process-trigger')
      expect(trigger).toHaveAttribute('aria-expanded', 'false')
      expect(trigger).toHaveTextContent('1 failed')
      fireEvent.click(trigger)

      const renderedToolNames = screen
        .getAllByTestId('mock-message-tools')
        .map((node) => node.getAttribute('data-tool-name'))
      expect(renderedToolNames).toEqual(['Read', 'stop_subagent', 'wait'])
    })

    it('folds subagent summary into process history as a collapsed Message from <sender> disclosure when a main answer follows', () => {
      const openAgentToolFlow = vi.fn()
      const parts = [
        toolPart('read-1', 'output-available', 'Read'),
        {
          type: 'dynamic-tool',
          toolCallId: 'spawn-1',
          toolName: 'Agent',
          state: 'output-available',
          input: { description: 'Audit runtime', prompt: 'Audit runtime' },
          output: { sessionId: 'worker-1' },
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent',
                rawName: 'Agent',
                title: 'Audit runtime',
                description: 'Audit runtime',
                sessionId: 'worker-1'
              }
            }
          }
        },
        {
          type: 'text',
          text: '# Findings\nAll 38 renderer tests passed without regressions.',
          state: 'done',
          providerMetadata: {
            cherry: {
              subagentMessage: {
                messageId: 'msg-child-summary',
                direction: 'incoming',
                senderSessionId: 'worker-1',
                recipientSessionId: 'root-session'
              }
            }
          }
        },
        toolPart('read-2', 'output-available', 'Read'),
        { type: 'text', text: 'Final synthesis ready.', state: 'done' }
      ] as unknown as CherryMessagePart[]

      renderParts(parts, msg({ id: 'msg-subagent-msg-folded' }), { openAgentToolFlow })

      expect(screen.getByText('Final synthesis ready.')).toBeInTheDocument()
      expect(screen.queryByTestId('subagent-session-message')).not.toBeInTheDocument()

      fireEvent.click(screen.getByTestId('completed-process-trigger'))

      const messageFrame = screen.getByTestId('subagent-session-message')
      const toggle = within(messageFrame).getByRole('button', { expanded: false })
      expect(toggle).toHaveTextContent('local_agents.session_message_from')
      expect(toggle).toHaveTextContent('Findings')
      expect(screen.queryByText(/All 38 renderer tests passed without regressions\./)).not.toBeInTheDocument()

      fireEvent.click(within(messageFrame).getByRole('button', { name: 'message.tools.subagentControl.openSubagent' }))
      expect(openAgentToolFlow).toHaveBeenCalledWith({ toolCallId: 'spawn-1', title: 'Audit runtime' })

      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(screen.getByText(/All 38 renderer tests passed without regressions\./)).toBeInTheDocument()
    })

    it('keeps trailing subagent summary visible outside the fold as collapsed Message from <sender> when no main answer follows', () => {
      const parts = [
        toolPart('read-1', 'output-available', 'Read'),
        {
          type: 'text',
          text: 'Completed audit report for worker-1.',
          state: 'done',
          providerMetadata: {
            cherry: {
              subagentMessage: {
                messageId: 'msg-trailing-summary',
                direction: 'incoming',
                senderSessionId: 'worker-1',
                senderTitle: 'Audit worker',
                recipientSessionId: 'root-session'
              }
            }
          }
        }
      ] as unknown as CherryMessagePart[]

      renderParts(parts, msg({ id: 'msg-subagent-msg-trailing' }))

      const messageFrame = screen.getByTestId('subagent-session-message')
      const toggle = within(messageFrame).getByRole('button', { expanded: false })
      expect(toggle).toHaveTextContent('local_agents.session_message_from')
      expect(toggle).toHaveTextContent('Completed audit report for worker-1.')

      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
    })

    it('renders outgoing and peer subagent message headers distinctly without nesting open buttons', () => {
      const parts = [
        {
          type: 'text',
          text: 'Focus on renderer tests.',
          state: 'done',
          providerMetadata: {
            cherry: {
              subagentMessage: {
                messageId: 'msg-out',
                direction: 'outgoing',
                senderSessionId: 'root-session',
                recipientSessionId: 'worker-1',
                recipientTitle: 'Worker One'
              }
            }
          }
        },
        {
          type: 'text',
          text: 'Peer handoff payload.',
          state: 'done',
          providerMetadata: {
            cherry: {
              subagentMessage: {
                messageId: 'msg-peer',
                direction: 'peer',
                senderSessionId: 'worker-1',
                senderTitle: 'Worker One',
                recipientSessionId: 'worker-2',
                recipientTitle: 'Worker Two'
              }
            }
          }
        }
      ] as unknown as CherryMessagePart[]

      renderParts(parts, msg({ id: 'msg-subagent-msg-directions' }))

      const frames = screen.getAllByTestId('subagent-session-message')
      expect(frames).toHaveLength(2)
      expect(within(frames[0]).getByRole('button', { expanded: false })).toHaveTextContent(
        'local_agents.session_message_to'
      )
      expect(within(frames[1]).getByRole('button', { expanded: false })).toHaveTextContent('Worker OneWorker Two')
    })

    it('aggregates live addressed process digest and folds consecutive reads inside mixed runs', async () => {
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'topic', topicId: 'topic-1' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const liveParts = [
        toolPart('r1', 'output-available', 'Read'),
        toolPart('r2', 'output-available', 'Read'),
        toolPart('e1', 'input-available', 'Edit')
      ] as unknown as CherryMessagePart[]
      const partIds = ['p0', 'p1', 'p2']
      const row = { id: 'msg-1', role: 'assistant' as const, partIds, parts: liveParts }
      await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [row] }))
      activateTurn('streaming')

      const tree = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(
            liveParts,
            msg({ status: 'pending', partIds }),
            {},
            { ...defaultMessageRenderConfig, expandLiveToolSteps: true }
          )}
        </ProjectionReaderProvider>
      )

      expect(screen.getByTestId('process-header')).toHaveTextContent('Processing · 1 second')
      expect(screen.queryByTestId('child-tool-group')).toBeNull()
      const subfold = screen.getByTestId('tool-subfold-trigger')
      expect(subfold).toHaveAttribute('aria-expanded', 'false')
      expect(screen.getAllByTestId('mock-message-tools').map((n) => n.getAttribute('data-tool-name'))).toEqual(['Edit'])

      fireEvent.click(subfold)
      expect(screen.getAllByTestId('mock-message-tools').map((n) => n.getAttribute('data-tool-name'))).toEqual([
        'Read',
        'Read',
        'Edit'
      ])

      tree.unmount()
      stop()
    })

    it('breaks addressed same-type sub-folds at commentary text boundaries inside a process group', async () => {
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'topic', topicId: 'topic-commentary-fold' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const parts = [
        { type: 'text', text: 'Inspecting first module', providerMetadata: { cherry: { phase: 'commentary' } } },
        toolPart('r1', 'output-available', 'Read'),
        toolPart('r2', 'output-available', 'Read'),
        { type: 'text', text: 'Inspecting second module', providerMetadata: { cherry: { phase: 'commentary' } } },
        toolPart('r3', 'output-available', 'Read'),
        toolPart('r4', 'output-available', 'Read')
      ] as unknown as CherryMessagePart[]
      const partIds = parts.map((_, index) => `p${index}`)
      const row = { id: 'msg-commentary-fold', role: 'assistant' as const, partIds, parts }
      await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [row] }))
      activateTurn('streaming')

      const tree = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(
            parts,
            msg({ id: 'msg-commentary-fold', status: 'pending', partIds }),
            {},
            { ...defaultMessageRenderConfig, keepIntermediateAssistantText: false, expandLiveToolSteps: true }
          )}
        </ProjectionReaderProvider>
      )

      expect(screen.getAllByTestId('tool-subfold-trigger')).toHaveLength(2)
      expect(screen.getByText('Inspecting first module')).toBeVisible()
      expect(screen.getByText('Inspecting second module')).toBeVisible()

      tree.unmount()
      invalidateCachedMessageUiStates(['msg-commentary-fold'])
      stop()
    })

    it('shows both single and separated tool runs without an extra generic disclosure', () => {
      const { unmount } = renderParts([
        toolPart('read-1', 'output-available', 'Read'),
        toolPart('edit-1', 'output-available', 'Edit'),
        { type: 'text', text: 'Single group answer' }
      ] as unknown as CherryMessagePart[])

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.queryByTestId('child-tool-group')).toBeNull()
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
      unmount()
      invalidateCachedMessageUiStates(['msg-1'])

      renderParts([
        toolPart('read-1', 'output-available', 'Read'),
        { type: 'text', text: 'Intermediate prose' },
        toolPart('edit-1', 'output-available', 'Edit'),
        { type: 'text', text: 'Multi group answer' }
      ] as unknown as CherryMessagePart[])

      fireEvent.click(screen.getByTestId('completed-process-trigger'))
      expect(screen.queryByTestId('child-tool-group')).toBeNull()
      expect(screen.getAllByTestId('mock-message-tools')).toHaveLength(2)
    })

    it('absorbs same-turn wait/message subagent_control in live addressed layout while keeping failed and cross-turn controls', async () => {
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'topic', topicId: 'topic-1' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const openAgentToolFlow = vi.fn()
      const liveParts = [
        toolPart('read-1', 'output-available', 'Read'),
        {
          type: 'dynamic-tool',
          toolCallId: 'spawn-1',
          toolName: 'Agent',
          state: 'output-available',
          input: { description: 'Inspect module', prompt: 'Inspect module' },
          output: { sessionId: 'worker-1' },
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent',
                rawName: 'Agent',
                title: 'Inspect module',
                description: 'Inspect module',
                sessionId: 'worker-1'
              }
            }
          }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'ctrl-wait-same',
          toolName: 'wait',
          state: 'output-available',
          input: { ids: ['worker-1'] },
          output: { 'worker-1': { status: 'completed' } },
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent_control',
                rawName: 'wait',
                action: 'wait',
                targetIds: ['worker-1']
              }
            }
          }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'ctrl-msg-same',
          toolName: 'SendMessage',
          state: 'output-available',
          input: { to: 'worker-1', message: 'ping' },
          output: 'ok',
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent_control',
                rawName: 'SendMessage',
                action: 'message',
                targetIds: ['worker-1']
              }
            }
          }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'ctrl-stop-err',
          toolName: 'stop_subagent',
          state: 'output-error',
          input: { targetId: 'worker-1' },
          errorText: 'Worker exited',
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent_control',
                rawName: 'stop_subagent',
                action: 'stop',
                targetIds: ['worker-1'],
                status: 'failed'
              }
            }
          }
        },
        {
          type: 'dynamic-tool',
          toolCallId: 'ctrl-wait-cross',
          toolName: 'wait',
          state: 'output-available',
          input: { ids: ['other-turn-worker'] },
          output: { 'other-turn-worker': { status: 'completed' } },
          callProviderMetadata: {
            cherry: {
              canonicalTool: {
                kind: 'subagent_control',
                rawName: 'wait',
                action: 'wait',
                targetIds: ['other-turn-worker']
              }
            }
          }
        }
      ] as unknown as CherryMessagePart[]
      const partIds = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']
      const row = { id: 'msg-live-absorb', role: 'assistant' as const, partIds, parts: liveParts }
      await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [row] }))
      activateTurn('streaming')

      const rendered = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(
            liveParts,
            msg({ id: 'msg-live-absorb', status: 'pending', partIds }),
            { openAgentToolFlow },
            { ...defaultMessageRenderConfig, expandLiveToolSteps: true }
          )}
        </ProjectionReaderProvider>
      )

      expect(screen.getAllByTestId('mock-message-tools').map((n) => n.getAttribute('data-tool-name'))).toEqual([
        'Read',
        'stop_subagent',
        'wait',
        'Task'
      ])

      rendered.unmount()
      stop()
    })
  })

  describe('prompt progress placeholder wiring', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('renders prompt progress percent and ETA in PlaceholderBlock on the chat path', async () => {
      vi.useFakeTimers()
      activateTurn('streaming')
      const progressPart: CherryMessagePart = {
        type: 'data-prompt-progress',
        id: 'prompt-progress',
        data: { percent: 62, etaMs: 6129 }
      }
      renderParts([progressPart], msg({ status: 'pending' }))
      await act(async () => {
        vi.advanceTimersByTime(300)
      })
      expect(screen.getByTestId('message-status-text')).toHaveTextContent('62% (~6 seconds left)')
    })

    it('replaces the progress placeholder when text, reasoning, or tool output arrives', async () => {
      vi.useFakeTimers()
      activateTurn('streaming')
      const message = msg({ status: 'pending' })
      const progressPart: CherryMessagePart = {
        type: 'data-prompt-progress',
        id: 'prompt-progress',
        data: { percent: 62, etaMs: 6129 }
      }
      const { rerender } = renderParts([progressPart], message)
      await act(async () => {
        vi.advanceTimersByTime(300)
      })
      expect(screen.getByTestId('message-status-text')).toHaveTextContent('62% (~6 seconds left)')

      rerender(renderPartsTree([progressPart, { type: 'text', text: 'Hello', state: 'done' }], message))
      expect(screen.getByText('Hello')).toBeVisible()
      expect(screen.queryByRole('status')).toBeNull()

      rerender(renderPartsTree([progressPart, { type: 'reasoning', text: 'Thinking...', state: 'streaming' }], message))
      expect(screen.queryByRole('status')).toBeNull()

      rerender(
        renderPartsTree(
          [progressPart, toolPart('read-1', 'input-streaming', 'Read') as unknown as CherryMessagePart],
          message
        )
      )
      expect(screen.queryByRole('status')).toBeNull()
    })

    it('falls back cleanly when data-prompt-progress payload is null', async () => {
      vi.useFakeTimers()
      activateTurn('streaming')
      const nullProgress: CherryMessagePart = {
        type: 'data-prompt-progress',
        id: 'prompt-progress',
        data: null
      }
      renderParts([nullProgress], msg({ status: 'pending' }))
      await act(async () => {
        vi.advanceTimersByTime(300)
      })
      const statusText = screen.getByTestId('message-status-text')
      expect(statusText).not.toHaveTextContent('%')
      expect(statusText).not.toHaveTextContent('left')
    })

    it('does not render prompt progress on the agent-session liveLayout path', async () => {
      vi.useFakeTimers()
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'topic', topicId: 't' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const progressPart: CherryMessagePart = {
        type: 'data-prompt-progress',
        id: 'prompt-progress',
        data: { percent: 62, etaMs: 6129 }
      }
      const row = {
        id: 'msg-1',
        role: 'assistant' as const,
        partIds: ['p-progress'],
        parts: [progressPart]
      }
      await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [row] }))
      activateTurn('streaming')
      const rendered = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(row.parts, msg({ status: 'pending', partIds: row.partIds }))}
        </ProjectionReaderProvider>
      )
      await act(async () => {
        vi.advanceTimersByTime(300)
      })
      const statusText = screen.queryByTestId('message-status-text')
      expect(statusText?.textContent ?? '').not.toContain('62%')
      rendered.unmount()
      stop()
    })

    it('renders and clears data-runtime-status on the agent-session liveLayout path', async () => {
      vi.useFakeTimers()
      const ipc = projectionIpc()
      const store = new MessageProjectionService()
      const target = { kind: 'topic', topicId: 't-runtime' } as const
      const stop = store.subscribe(target, () => {})
      const attachment = ipc.attachments[0]
      const statusPart: CherryMessagePart = {
        type: 'data-runtime-status',
        id: 'runtime-status',
        data: { phase: 'handshaking', startedAt: Date.now(), agentName: 'Mock ACP' }
      }
      const row = {
        id: 'msg-1',
        role: 'assistant' as const,
        partIds: ['p-runtime'],
        parts: [statusPart]
      }
      await act(async () => attachment.resolve({ ...target, revision: 0, executions: [], messages: [row] }))
      activateTurn('streaming')
      const rendered = render(
        <ProjectionReaderProvider reader={store.partsFor(target)}>
          {renderPartsTree(row.parts, msg({ status: 'pending', partIds: row.partIds }))}
        </ProjectionReaderProvider>
      )
      await act(async () => {
        vi.advanceTimersByTime(150)
      })
      const placeholder = screen.getByTestId('message-status-placeholder')
      expect(placeholder).toHaveAttribute('data-runtime-phase', 'handshaking')
      expect(screen.getByTestId('message-status-text')).toHaveTextContent(
        'message.tools.placeholder.runtime.handshaking'
      )

      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'topic',
          type: 'parts',
          revision: 1,
          patches: [
            {
              type: 'part-put',
              partId: 'p-runtime',
              part: {
                type: 'data-runtime-status',
                id: 'runtime-status',
                data: { phase: 'creating', startedAt: Date.now(), agentName: 'Mock ACP' }
              }
            }
          ]
        })
      )
      expect(screen.getByTestId('message-status-placeholder')).toHaveAttribute('data-runtime-phase', 'creating')
      expect(screen.getByTestId('message-status-text')).toHaveTextContent('message.tools.placeholder.runtime.creating')

      act(() =>
        ipc.emit(attachment.subscriptionId, {
          kind: 'topic',
          type: 'parts',
          revision: 2,
          patches: [
            {
              type: 'part-put',
              partId: 'p-runtime',
              part: {
                type: 'data-runtime-status',
                id: 'runtime-status',
                data: null
              }
            }
          ]
        })
      )
      expect(screen.getByTestId('message-status-placeholder')).not.toHaveAttribute('data-runtime-phase')
      expect(screen.getByTestId('message-status-text')).not.toHaveTextContent(
        'message.tools.placeholder.runtime.creating'
      )
      rendered.unmount()
      stop()
    })

    it('keeps prompt progress visible beneath RetryStatusBlock during an active retry and hides it when progress clears', async () => {
      vi.useFakeTimers()
      activateTurn('streaming')
      const message = msg({ status: 'pending' })
      const retryPart = {
        type: 'data-retry',
        id: 'retry',
        data: { state: 'retrying', modelId: 'llama-fallback', attempt: 2, reason: 'http 503: overloaded' }
      } as unknown as CherryMessagePart
      const progressPart: CherryMessagePart = {
        type: 'data-prompt-progress',
        id: 'prompt-progress',
        data: { percent: 62, etaMs: 6129 }
      }

      const { rerender } = renderParts([retryPart, progressPart], message)
      await act(async () => {
        vi.advanceTimersByTime(300)
      })
      expect(screen.getByTestId('retry-status')).toBeVisible()
      expect(screen.getByTestId('message-status-text')).toHaveTextContent('62% (~6 seconds left)')

      rerender(
        renderPartsTree([retryPart, { type: 'data-prompt-progress', id: 'prompt-progress', data: null }], message)
      )
      expect(screen.getByTestId('retry-status')).toBeVisible()
      expect(screen.queryByTestId('message-status-text')).toBeNull()

      rerender(
        renderPartsTree([retryPart, progressPart, { type: 'text', text: 'Fallback answer', state: 'done' }], message)
      )
      expect(screen.getByText('Fallback answer')).toBeVisible()
      expect(screen.queryByTestId('message-status-text')).toBeNull()
    })
  })
})
