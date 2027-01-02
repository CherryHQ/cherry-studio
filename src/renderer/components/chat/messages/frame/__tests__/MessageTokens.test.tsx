import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, type RenderOptions, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUi from '@cherrystudio/ui'
import { Popover, PopoverContent, PopoverTrigger } from '@cherrystudio/ui'
import { toAgentSessionUIMessage } from '@renderer/hooks/useAgentSessionParts'
import type { Topic } from '@renderer/types/topic'
import type { AgentSessionMessageEntity } from '@shared/data/types/agent'
import type { CherryMessagePart } from '@shared/data/types/message'

import { MessageListProvider } from '../../MessageListProvider'
import { defaultMessageRenderConfig, type MessageListItem, type MessageListProviderValue } from '../../types'
import { toMessageListItem } from '../../utils/messageListItem'
import MessageTokens from '../MessageTokens'

const dataApiMocks = vi.hoisted(() => ({
  useInfiniteQuery: vi.fn(() => ({
    pages: [] as Array<{ items: unknown[]; nextCursor?: string }>,
    isLoading: false,
    isRefreshing: false,
    hasNext: false,
    loadNext: vi.fn()
  })),
  useInfiniteFlatItems: vi.fn(() => [])
}))

vi.mock('@renderer/data/hooks/useDataApi', () => dataApiMocks)

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: ({ model }: { model: { id: string } }) => <span data-model-id={model.id} data-testid="model-avatar" />
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderDisplayName: () => 'Anthropic'
}))

const translations: Record<string, string> = {
  'chat.message.token_details.cache_read': 'Cache read',
  'chat.message.token_details.cache_write': 'Cache write',
  'chat.message.token_details.cost': 'Cost',
  'chat.message.token_details.cost_billed': 'Billed by provider',
  'chat.message.token_details.cost_estimated': 'Estimated',
  'chat.message.token_details.end_to_end_throughput': 'End-to-end throughput',
  'chat.message.token_details.input': 'Input',
  'chat.message.token_details.input_breakdown': 'Input breakdown',
  'chat.message.token_details.lane_approval': 'Approval',
  'chat.message.token_details.lane_model': 'Model',
  'chat.message.token_details.lane_other': 'Other',
  'chat.message.token_details.lane_tool': 'Tool',
  'chat.message.token_details.less_details': 'Less details',
  'chat.message.token_details.model_throughput': 'Model generation TPS',
  'chat.message.token_details.more_details': 'More details',
  'chat.message.token_details.output': 'Output',
  'chat.message.token_details.reasoning': 'Reasoning',
  'chat.message.token_details.reasoning_time': 'Reasoning',
  'chat.message.token_details.request_duration': 'Generation timing',
  'chat.message.token_details.runtime_breakdown': 'Runtime breakdown',
  'chat.message.token_details.text_generation': 'Text generation',
  'chat.message.token_details.text_output': 'Text output',
  'chat.message.token_details.time_to_first_token': 'Time to first token',
  'chat.message.token_details.tokens': '{{value}} Tokens',
  'chat.message.token_details.tokens_per_second_value': '{{value}} Tokens/s',
  'chat.message.token_details.total_duration': 'End-to-end duration',
  'chat.message.token_details.uncached': 'Uncached',
  'chat.message.token_details.unavailable': 'Not available',
  'chat.message.token_details.usage': 'Token usage',
  'chat.message.token_details.waiting_first_token': 'Waiting',
  'common.loading': 'Loading...'
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { resolvedLanguage: 'en-US' },
    t: (key: string, values?: Record<string, string | number>) =>
      (translations[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) => String(values?.[name] ?? ''))
  })
}))

const topic = {
  id: 'topic-1',
  assistantId: 'assistant-1',
  name: 'Topic',
  lastActivityAt: '2026-01-01T00:00:00.000Z',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  messages: []
} as Topic

function createMessage(
  role: 'user' | 'assistant',
  stats: MessageListItem['stats'],
  overrides: Partial<MessageListItem> = {}
): MessageListItem {
  return {
    id: `${role}-message-1`,
    role,
    topicId: topic.id,
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'success',
    stats,
    ...overrides
  }
}

function renderWithProvider(
  message: MessageListItem,
  aiUsageMessageKind?: MessageListProviderValue['meta']['aiUsageMessageKind'],
  parts: CherryMessagePart[] = [{ type: 'text', text: 'Example reply' }],
  wrapper?: RenderOptions['wrapper']
) {
  const locateMessage = vi.fn()
  const value: MessageListProviderValue = {
    state: {
      topic,
      messages: [message],
      partsByMessageId: {
        [message.id]: parts
      },
      hasOlder: false,
      messageNavigation: 'none',
      estimateSize: 0,
      overscan: 0,
      loadOlderDelayMs: 0,
      loadingResetDelayMs: 0,
      renderConfig: defaultMessageRenderConfig,
      selection: {
        enabled: false,
        isMultiSelectMode: false,
        selectedMessageIds: []
      },
      translationLanguages: []
    },
    actions: {
      locateMessage
    },
    meta: {
      selectionLayer: false,
      aiUsageMessageKind
    }
  }

  return {
    locateMessage,
    ...render(
      <MessageListProvider value={value}>
        <MessageTokens message={message} />
      </MessageListProvider>,
      { wrapper }
    )
  }
}

function openDetails() {
  const trigger = document.querySelector<HTMLButtonElement>('button.message-tokens')
  if (!trigger) throw new Error('Message token trigger was not rendered')

  fireEvent.pointerEnter(trigger)
  void act(() => vi.advanceTimersByTime(200))
  return trigger
}

function getDetailsCard() {
  return screen.getByRole('dialog', { name: 'Token usage' })
}

function expandMoreDetails() {
  fireEvent.click(screen.getByRole('button', { name: 'More details' }))
}

describe('MessageTokens', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('opens token details without expanding the enclosing grid reply', () => {
    renderWithProvider(
      createMessage('assistant', { totalTokens: 160, requestCount: 1 }),
      undefined,
      undefined,
      ({ children }) => (
        <Popover>
          <PopoverTrigger asChild>
            <div>{children}</div>
          </PopoverTrigger>
          <PopoverContent aria-label="Full reply" />
        </Popover>
      )
    )

    fireEvent.click(screen.getByRole('button', { name: '160 Tokens' }))
    expect(getDetailsCard()).toBeVisible()
    expect(screen.queryByRole('dialog', { name: 'Full reply' })).not.toBeInTheDocument()
  })

  it('opens the exact user message total without navigating to the message', () => {
    const { locateMessage } = renderWithProvider(createMessage('user', { totalTokens: 12345 }))
    const trigger = screen.getByRole('button', { name: '12.3K Tokens' })

    fireEvent.click(trigger)

    expect(locateMessage).not.toHaveBeenCalled()
    expect(getDetailsCard()).toHaveTextContent('12,345 Tokens')
    expect(screen.queryByTestId('message-metric-speed')).not.toBeInTheDocument()
  })

  it('shows the compact total when throughput is unavailable', () => {
    renderWithProvider(
      createMessage('assistant', {
        inputTokens: 1234,
        outputTokens: 2048
      })
    )

    expect(screen.getByRole('button', { name: '3.3K Tokens' })).toBeInTheDocument()
  })

  it.each([
    ['marker-only reply', [{ type: 'step-start' }]],
    ['reasoning-only reply', [{ type: 'reasoning', text: 'I should check the source.', state: 'done' }]]
  ] as const)('retains billed usage without showing generation speed for a %s', (_scenario, parts) => {
    const message = createMessage('assistant', {
      inputTokens: 36_430,
      outputTokens: 8192,
      totalTokens: 44_622,
      costs: [{ currency: 'USD', amount: 0.30956, computedRequestCount: 0, providerReportedRequestCount: 1 }],
      providerPerformance: { measuredOutputTokens: 8192, generationDurationMs: 142 },
      runtimeTiming: { startedAt: 1_000, completedAt: 81_800, spans: [] }
    })
    renderWithProvider(message, 'chat', [...parts])

    expect(screen.getByRole('button', { name: '44.6K Tokens' })).toBeInTheDocument()
    openDetails()
    expect(screen.getByTestId('message-metric-output')).toHaveTextContent('8,192 Tokens')
    expect(screen.getByText('Billed by provider')).toBeInTheDocument()
    expect(screen.queryByText(/Tokens\/s/)).not.toBeInTheDocument()
  })

  it('hides unknown token counters while retaining measured performance details', () => {
    renderWithProvider(
      createMessage('assistant', {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        providerPerformance: { measuredOutputTokens: 0, generationDurationMs: 1_000 },
        runtimeTiming: { startedAt: 1_000, completedAt: 2_000, spans: [] }
      })
    )

    expect(screen.queryByRole('button', { name: /Tokens/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'More details' })).toBeEnabled()
  })

  it('retains known historical timing when token counts are absent', () => {
    renderWithProvider(createMessage('assistant', { timeCompletionMs: 1000 }))
    expect(screen.getByRole('button', { name: 'More details' })).toBeEnabled()
    expect(screen.queryByRole('button', { name: /Tokens/ })).not.toBeInTheDocument()
  })

  it('retains known cost details after reloading a message without token counts', () => {
    const row = {
      id: 'agent-message-1',
      sessionId: 'agent-session-1',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'Completed' }] },
      searchableText: 'Completed',
      status: 'success',
      modelId: 'claude-code::claude-sonnet-4-5',
      messageSnapshot: null,
      stats: {
        requestCount: 1,
        costs: [
          {
            currency: 'USD',
            amount: 0.0123,
            providerReportedRequestCount: 1,
            computedRequestCount: 0
          }
        ],
        runtimeTiming: { startedAt: 1_000, completedAt: 2_000, spans: [] }
      },
      runtimeResumeToken: 'claude-session-1',
      delivery: null,
      createdAt: '2026-09-04T00:00:00.000Z',
      updatedAt: '2026-09-04T00:00:01.000Z'
    } as AgentSessionMessageEntity
    const reloadedMessage = toMessageListItem(toAgentSessionUIMessage(row), { topicId: row.sessionId })

    renderWithProvider(reloadedMessage, 'agent-session')

    expect(screen.queryByRole('button', { name: /Tokens/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cost' })).toBeEnabled()
  })

  it('shows an exact total for replies with no input or output breakdown', () => {
    const { locateMessage } = renderWithProvider(createMessage('assistant', { totalTokens: 12345 }))

    fireEvent.click(screen.getByRole('button', { name: '12.3K Tokens' }))

    expect(getDetailsCard()).toHaveTextContent('12,345 Tokens')
    expect(locateMessage).not.toHaveBeenCalled()
  })

  it('shows the frozen model identity, provider display name, and a full local creation time', () => {
    const message = createMessage(
      'assistant',
      { totalTokens: 1 },
      {
        createdAt: '2026-07-22T12:21:08.000Z',
        model: { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', provider: 'anthropic' }
      }
    )
    renderWithProvider(message)
    openDetails()

    const expectedLocalTime = new Intl.DateTimeFormat('en-US', {
      year: 'numeric',
      month: 'long',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).format(new Date(message.createdAt))

    expect(screen.getByTestId('model-avatar')).toHaveAttribute('data-model-id', 'claude-sonnet-5')
    expect(screen.getByText('Claude Sonnet 5')).toBeInTheDocument()
    expect(screen.getByText('Anthropic')).toBeInTheDocument()
    expect(screen.getByText(expectedLocalTime)).toHaveAttribute('dateTime', message.createdAt)
  })

  it('includes the initial wait in the footer and labels both rates in the preview', () => {
    renderWithProvider(
      createMessage('assistant', {
        inputTokens: 5401,
        outputTokens: 191,
        providerPerformance: { measuredOutputTokens: 191, generationDurationMs: 291 },
        runtimeTiming: { startedAt: 1000, completedAt: 7000, spans: [] }
      })
    )

    const trigger = screen.getByRole('button', { name: '5.6K Tokens · 31.8 Tokens/s' })
    expect(trigger).toHaveTextContent('31.8 Tokens/s')
    openDetails()
    expect(screen.getByTestId('message-metric-speed')).toHaveTextContent('Model generation TPS656.4 Tokens/s')
    expect(screen.getByTestId('message-secondary-metrics')).toHaveTextContent('End-to-end throughput31.8 Tokens/s')
  })

  it('shows retry throughput alongside cumulative output and generation speed', () => {
    renderWithProvider(
      createMessage('assistant', {
        inputTokens: 100,
        outputTokens: 120,
        priorAttemptOutputTokens: 100,
        providerPerformance: { measuredOutputTokens: 120, generationDurationMs: 500 },
        runtimeTiming: { startedAt: 10000, completedAt: 12000, spans: [] }
      })
    )
    expect.soft(screen.getByRole('button')).toHaveAccessibleName('220 Tokens · 10 Tokens/s')
    openDetails()
    expect(screen.getByTestId('message-metric-output')).toHaveTextContent('120 Tokens')
    expect(screen.getByTestId('message-metric-speed')).toHaveTextContent('240 Tokens/s')
    expect(screen.getByTestId('message-secondary-metrics')).toHaveTextContent('End-to-end throughput10 Tokens/s')
  })

  it.each<[string, NonNullable<MessageListItem['stats']>, string]>([
    [
      'no measured retry output',
      {
        outputTokens: 100,
        priorAttemptOutputTokens: 100,
        runtimeTiming: { startedAt: 10000, completedAt: 12000, spans: [] }
      },
      '200 Tokens'
    ],
    ['missing completion', { outputTokens: 20, runtimeTiming: { startedAt: 1000, spans: [] } }, '120 Tokens'],
    ['provider timing only', { outputTokens: 20 }, '120 Tokens'],
    ['zero output', { outputTokens: 0, runtimeTiming: { startedAt: 1000, completedAt: 2000, spans: [] } }, '100 Tokens']
  ])('keeps usage and billing without a footer rate for %s', (_, stats, label) => {
    renderWithProvider(
      createMessage('assistant', {
        ...stats,
        inputTokens: 100,
        providerPerformance: { measuredOutputTokens: 20, generationDurationMs: 500 },
        costs: [{ currency: 'USD', amount: 0.0123, computedRequestCount: 0, providerReportedRequestCount: 1 }]
      })
    )
    expect(screen.getByRole('button', { name: label })).toBeVisible()
    openDetails()
    expect(getDetailsCard()).toHaveTextContent('Billed by provider')
    expect(getDetailsCard()).not.toHaveTextContent('End-to-end throughput')
  })

  it('keeps the local agent total without using local output for throughput', () => {
    renderWithProvider(
      createMessage(
        'assistant',
        {
          runtimeTiming: { startedAt: 1000, completedAt: 2000, spans: [] }
        },
        {
          localTurnUsage: {
            nativeSessionId: 'session-1',
            model: null,
            reportedAt: 2000,
            correlation: 'gateway',
            usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }
          }
        }
      ),
      'agent-session'
    )
    expect(screen.getByRole('button', { name: '120 Tokens' })).toBeVisible()
  })

  it('hides the footer rate while pending even with legacy timing', () => {
    renderWithProvider(createMessage('assistant', { outputTokens: 100, timeCompletionMs: 5000 }, { status: 'pending' }))
    expect(screen.getByRole('button', { name: '100 Tokens' })).toBeVisible()
  })

  it('shows legacy end-to-end throughput in the footer and generation speed in details', () => {
    renderWithProvider(
      createMessage('assistant', {
        inputTokens: 100,
        outputTokens: 100,
        totalTokens: 200,
        timeFirstTokenMs: 4000,
        timeCompletionMs: 14000
      })
    )
    expect(screen.getByRole('button', { name: '200 Tokens · 7.1 Tokens/s' })).toBeVisible()
    openDetails()

    expect(screen.getByTestId('message-metric-input')).toHaveTextContent('Input100 Tokens')
    expect(screen.getByTestId('message-metric-output')).toHaveTextContent('Output100 Tokens')
    expect(screen.getByTestId('message-metric-speed')).toHaveTextContent('Model generation TPS10 Tokens/s')
    expect(screen.getByTestId('message-secondary-metrics')).toHaveTextContent('Time to first token4s')
    expect(screen.getByTestId('message-secondary-metrics')).toHaveTextContent('End-to-end throughput7.1 Tokens/s')
    expect(screen.getByTestId('message-secondary-metrics')).toHaveTextContent('End-to-end duration14s')
    expect(screen.queryByTestId('message-performance-breakdown')).not.toBeInTheDocument()

    expandMoreDetails()
    expect(screen.getByTestId('message-performance-breakdown')).toHaveTextContent('Waiting4s')
    expect(screen.getByTestId('message-performance-breakdown')).toHaveTextContent('Text generation10s')

    fireEvent.click(screen.getByRole('button', { name: 'Less details' }))
    expect(screen.queryByTestId('message-performance-breakdown')).not.toBeInTheDocument()
    expect(getDetailsCard()).toBeVisible()
  })

  it('keeps reasoning and input composition available as secondary metrics', () => {
    renderWithProvider(
      createMessage('assistant', {
        inputTokens: 100,
        outputTokens: 100,
        outputTokenDetails: { reasoningTokens: 25 },
        totalTokens: 200,
        inputTokenDetails: { noCacheTokens: 10, cacheReadTokens: 70, cacheWriteTokens: 20 }
      })
    )
    openDetails()

    const details = screen.getByTestId('message-secondary-metrics')
    expect(details).toHaveTextContent('Reasoning25 Tokens')
    expect(details).toHaveTextContent('Cache read70 Tokens')
    expect(details).toHaveTextContent('Cache write20 Tokens')
    expect(details).toHaveTextContent('Uncached10 Tokens')
  })

  it('omits unavailable performance measurements instead of rendering zero values', () => {
    renderWithProvider(createMessage('assistant', { inputTokens: 10, outputTokens: 2, totalTokens: 12 }))
    openDetails()

    expect(screen.getByTestId('message-metric-speed')).toHaveTextContent('Model generation TPSNot available')
    expect(getDetailsCard()).not.toHaveTextContent(/Tokens\/s/)
  })

  it('exposes exact read-only values when the token count receives keyboard focus', () => {
    renderWithProvider(
      createMessage('assistant', {
        inputTokens: 100,
        outputTokens: 100,
        outputTokenDetails: { reasoningTokens: 25 },
        totalTokens: 200
      })
    )

    const trigger = screen.getByRole('button', { name: '200 Tokens' })
    fireEvent.focus(trigger)
    void act(() => vi.advanceTimersByTime(200))

    const card = getDetailsCard()
    expect(trigger).toHaveAttribute('aria-controls', card.id)
    expect(screen.getByTestId('message-secondary-metrics')).toHaveTextContent('Reasoning25 Tokens')
    expect(within(card).queryByRole('button', { name: 'More details' })).not.toBeInTheDocument()
  })

  it('opens details immediately on click and toggles them off without navigating', () => {
    const { locateMessage } = renderWithProvider(createMessage('assistant', { inputTokens: 35, outputTokens: 7 }))
    const trigger = screen.getByRole('button', { name: '42 Tokens' })

    fireEvent.pointerEnter(trigger)
    fireEvent.click(trigger)
    expect(locateMessage).not.toHaveBeenCalled()
    expect(getDetailsCard()).toHaveTextContent('Input35 Tokens')
    expect(getDetailsCard()).toHaveTextContent('Output7 Tokens')

    fireEvent.pointerLeave(trigger)
    void act(() => vi.advanceTimersByTime(300))
    expect(getDetailsCard()).toBeVisible()
    fireEvent.click(trigger)
    void act(() => vi.advanceTimersByTime(300))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(locateMessage).not.toHaveBeenCalled()
  })

  it('keeps the preview open after a click until the user clicks outside', async () => {
    vi.useRealTimers()
    const user = userEvent.setup()
    const { locateMessage } = renderWithProvider(createMessage('assistant', { inputTokens: 42 }))
    const trigger = screen.getByRole('button', { name: '42 Tokens' })
    await user.hover(trigger)
    expect(await screen.findByRole('dialog', { name: 'Token usage' })).toBeVisible()

    await user.click(trigger)
    await user.unhover(trigger)
    expect(getDetailsCard()).toBeVisible()
    expect(locateMessage).not.toHaveBeenCalled()

    await user.click(document.body)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('dismisses the preview when the pointer leaves without clicking', () => {
    renderWithProvider(createMessage('assistant', { inputTokens: 42 }))
    const trigger = openDetails()
    expect(getDetailsCard()).toBeVisible()

    fireEvent.pointerLeave(trigger)
    void act(() => vi.advanceTimersByTime(100))

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it.each(['{Enter}', ' '])('opens details with %s and dismisses with Escape without navigating', async (key) => {
    vi.useRealTimers()
    const user = userEvent.setup()
    const { locateMessage } = renderWithProvider(createMessage('assistant', { inputTokens: 42 }))
    const trigger = screen.getByRole('button', { name: '42 Tokens' })

    await user.tab()
    await user.keyboard(key)
    expect(locateMessage).not.toHaveBeenCalled()
    expect(getDetailsCard()).toBeVisible()

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(trigger).toHaveFocus())
  })
})
