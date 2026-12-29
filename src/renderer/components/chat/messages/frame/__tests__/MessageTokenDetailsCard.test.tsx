import '@testing-library/jest-dom/vitest'
import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { AiUsageRecordEntry } from '@shared/data/types/aiUsageRecord'

import type { MessageListItem } from '../../types'
import { toMessageListItem } from '../../utils/messageListItem'
import MessageTokenDetailsCard from '../MessageTokenDetailsCard'

vi.mock('@renderer/components/Avatar/ModelAvatar', () => ({
  default: ({ model }: { model: { id: string } }) => <span data-model-id={model.id} data-testid="model-avatar" />
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviderDisplayName: () => 'Anthropic'
}))

const preferenceMocks = vi.hoisted(() => ({ showCallDetails: true as boolean | undefined }))

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: () => [preferenceMocks.showCallDetails, vi.fn()]
}))

const translations: Record<string, string> = {
  'chat.message.token_details.assigned_by': 'Assigned by {{model}}',
  'chat.message.token_details.call_breakdown_value': '{{input}} in · {{output}} out · {{total}} total',
  'chat.message.token_details.cost': 'Cost',
  'chat.message.token_details.cost_billed': 'Billed by provider',
  'chat.message.token_details.cost_estimated': 'Estimated',
  'chat.message.token_details.input': 'Input',
  'chat.message.token_details.output': 'Output',
  'chat.message.token_details.tokens': '{{value}} Tokens',
  'chat.message.token_details.unavailable': '—',
  'chat.message.token_details.usage': 'Token usage'
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { resolvedLanguage: 'en-US' },
    t: (key: string, values?: Record<string, string | number>) =>
      (translations[key] ?? key).replace(/{{(\w+)}}/g, (_, name: string) => String(values?.[name] ?? ''))
  })
}))

function formatWith(currency: string, value: number): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency, maximumFractionDigits: 4 }).format(value)
}

function createMessage(stats: MessageListItem['stats']): MessageListItem {
  return {
    id: 'assistant-message-1',
    role: 'assistant',
    topicId: 'topic-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'success',
    stats
  }
}

const usage = { inputTokens: 100, outputTokens: 100, totalTokens: 200 } as const
const cost = (
  currency: 'USD' | 'CNY',
  amount: number,
  source: 'provider' | 'computed'
): NonNullable<MessageListItem['stats']>['costs'] => [
  {
    currency,
    amount,
    providerReportedRequestCount: source === 'provider' ? 1 : 0,
    computedRequestCount: source === 'computed' ? 1 : 0
  }
]

describe('MessageTokenDetailsCard cost', () => {
  it('renders a provider-billed cost in USD', () => {
    render(<MessageTokenDetailsCard message={createMessage({ ...usage, costs: cost('USD', 0.0123, 'provider') })} />)

    const row = screen.getByTestId('message-cost')
    expect(row).toHaveTextContent('Cost')
    expect(row).toHaveTextContent(formatWith('USD', 0.0123))
    expect(row).toHaveTextContent('Billed by provider')
    expect(row).not.toHaveTextContent('Estimated')

    // Mixed-size source and amount text must share a visual center in the cost row.
  })

  it('renders the persisted currency instead of assuming USD', () => {
    render(<MessageTokenDetailsCard message={createMessage({ ...usage, costs: cost('CNY', 1.5, 'computed') })} />)

    const row = screen.getByTestId('message-cost')
    expect(row).toHaveTextContent(formatWith('CNY', 1.5))
    expect(row.textContent).not.toContain('$')
  })

  it('marks a locally computed cost as an estimate', () => {
    render(<MessageTokenDetailsCard message={createMessage({ ...usage, costs: cost('USD', 0.42, 'computed') })} />)

    const row = screen.getByTestId('message-cost')
    expect(row).toHaveTextContent('Estimated')
    expect(row).not.toHaveTextContent('Billed by provider')
  })

  it('renders no cost row when the message has no persisted cost', () => {
    const { container } = render(<MessageTokenDetailsCard message={createMessage(usage)} />)

    expect(screen.queryByTestId('message-cost')).not.toBeInTheDocument()
    expect(container.textContent).not.toMatch(/NaN|\$/)
  })

  it('keeps a sub-cent cost distinguishable from a free request', () => {
    render(<MessageTokenDetailsCard message={createMessage({ ...usage, costs: cost('USD', 0.000012, 'computed') })} />)

    expect(screen.getByTestId('message-cost')).toHaveTextContent(`<${formatWith('USD', 0.0001)}`)
  })
})

describe('native turn observations', () => {
  it('shows the native summary separately without adding it to provider tokens or costs', () => {
    const message = createMessage({ inputTokens: 10, outputTokens: 5, totalTokens: 15 })
    message.localTurnUsage = {
      nativeSessionId: 'native',
      model: null,
      reportedAt: 1,
      correlation: 'gateway',
      usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1000 }
    }
    const { rerender } = render(<MessageTokenDetailsCard message={message} />)
    expect(screen.getByTestId('native-turn-usage')).toHaveTextContent('1,000')
    expect(screen.getByTestId('message-metric-input')).toHaveTextContent('10 Tokens')
    expect(screen.getByTestId('message-metric-output')).toHaveTextContent('5 Tokens')
    expect(screen.queryByTestId('message-cost')).toBeNull()
    rerender(<MessageTokenDetailsCard message={{ ...message, stats: undefined }} />)
    expect(screen.queryByTestId('native-turn-usage')).not.toBeInTheDocument()
    expect(screen.getByTestId('message-metric-input')).toHaveTextContent('700 Tokens')
    expect(screen.getByTestId('message-metric-output')).toHaveTextContent('300 Tokens')
    expect(screen.getByTestId('message-metric-total')).toHaveTextContent('1,000 Tokens')
  })
})

describe('native-only message details', () => {
  it.each([22506, 0])(
    'uses one primary grid for native usage (%i input tokens) and keeps runtime timing',
    (inputTokens) => {
      const message = createMessage({
        requestCount: 0,
        runtimeTiming: { startedAt: 1000, completedAt: 5300, spans: [] }
      })
      message.localTurnUsage = {
        nativeSessionId: 'native',
        model: 'gpt-6-astra',
        reportedAt: 5300,
        correlation: 'unknown',
        usage: { inputTokens, outputTokens: 5, totalTokens: inputTokens + 5, cacheReadTokens: 0, reasoningTokens: 0 }
      }
      render(<MessageTokenDetailsCard message={message} />)
      expect(screen.getByTestId('message-metric-input')).toHaveTextContent(
        `${inputTokens.toLocaleString('en-US')} Tokens`
      )
      expect(screen.getByTestId('message-metric-output')).toHaveTextContent('5 Tokens')
      expect(screen.getByTestId('message-metric-total')).toHaveTextContent(
        `${(inputTokens + 5).toLocaleString('en-US')} Tokens`
      )
      expect(screen.getByText('gpt-6-astra')).toBeInTheDocument()
      expect(screen.queryByTestId('message-metric-speed')).not.toBeInTheDocument()
      expect(screen.queryByTestId('native-turn-usage')).not.toBeInTheDocument()
      expect(screen.queryByTestId('message-cost')).not.toBeInTheDocument()
      expect(screen.queryByText('Anthropic')).not.toBeInTheDocument()
      expect(screen.getByTestId('message-secondary-metrics')).toHaveTextContent(
        'chat.message.token_details.total_duration'
      )
      expect(screen.queryByText('chat.message.token_details.cache_read')).not.toBeInTheDocument()
      expect(screen.queryByText('chat.message.token_details.reasoning')).not.toBeInTheDocument()
    }
  )

  it('keeps provider-only tokens and throughput in their existing primary slots', () => {
    render(<MessageTokenDetailsCard message={createMessage(usage)} />)
    expect(screen.getByTestId('message-metric-input')).toHaveTextContent('100 Tokens')
    expect(screen.getByTestId('message-metric-output')).toHaveTextContent('100 Tokens')
    expect(screen.getByTestId('message-metric-speed')).toBeInTheDocument()
    expect(screen.queryByTestId('message-metric-total')).not.toBeInTheDocument()
  })
})

describe('call breakdown visibility', () => {
  const records: AiUsageRecordEntry[] = [
    {
      id: '01970000-0000-7000-8000-000000000001',
      requestId: 'req-1',
      recordKind: 'invocation',
      requestCount: 1,
      messageKind: 'chat',
      messageId: 'assistant-message-1',
      providerId: 'anthropic',
      providerName: 'Anthropic',
      sourceType: 'assistant',
      sourceId: null,
      sourceName: null,
      sourceIcon: null,
      modelId: 'claude-sonnet-4-6',
      modelName: 'test-model',
      modality: 'language',
      apiKeyId: null,
      apiKeyLabel: null,
      apiKeyMasked: null,
      apiKeyAttribution: 'unknown',
      authMethod: null,
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      reasoningTokens: null,
      noCacheTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      imageCount: null,
      cost: null,
      costCurrency: null,
      costSource: null,
      costBreakdown: null,
      pricingSnapshot: null,
      timeFirstTokenMs: null,
      timeCompletionMs: null,
      timeThinkingMs: null,
      createdAt: '2026-01-01T00:00:00.000Z'
    }
  ]

  it('renders the per-call breakdown by default', () => {
    preferenceMocks.showCallDetails = true
    render(<MessageTokenDetailsCard message={createMessage(usage)} records={records} />)
    expect(screen.getByTestId('message-call-breakdown')).toBeInTheDocument()
  })

  it('hides the per-call breakdown when the preference is disabled', () => {
    preferenceMocks.showCallDetails = false
    try {
      render(<MessageTokenDetailsCard message={createMessage(usage)} records={records} />)
      expect(screen.queryByTestId('message-call-breakdown')).not.toBeInTheDocument()
      // The summary metrics stay visible; only the breakdown is gated.
      expect(screen.getByTestId('message-primary-metrics')).toBeInTheDocument()
    } finally {
      preferenceMocks.showCallDetails = true
    }
  })

  it('renders unknown per-call usage as unavailable instead of zero', () => {
    preferenceMocks.showCallDetails = true
    const unknown = [{ ...records[0], id: 'unknown-record', inputTokens: null, outputTokens: null, totalTokens: null }]
    render(<MessageTokenDetailsCard message={createMessage(usage)} records={unknown} />)

    const breakdown = screen.getByTestId('message-call-breakdown')
    expect(breakdown).toHaveTextContent('— in · — out · — total')
    expect(breakdown.textContent).not.toMatch(/0 in · 0 out · 0 total/)
  })

  it('renders partial per-call usage without presenting a partial sum as measured', () => {
    preferenceMocks.showCallDetails = true
    const partial = [{ ...records[0], id: 'partial-record', inputTokens: 10, outputTokens: null, totalTokens: null }]
    render(<MessageTokenDetailsCard message={createMessage(usage)} records={partial} />)

    // The known input still shows; the unknown output is unavailable, not
    // zero, and the partial input+0 sum is not presented as the total.
    expect(screen.getByTestId('message-call-breakdown')).toHaveTextContent('10 in · — out · — total')
  })

  it('derives the per-call total when both components are known but total is unreported', () => {
    preferenceMocks.showCallDetails = true
    const derived = [{ ...records[0], id: 'derived-record', inputTokens: 10, outputTokens: 5, totalTokens: null }]
    render(<MessageTokenDetailsCard message={createMessage(usage)} records={derived} />)

    expect(screen.getByTestId('message-call-breakdown')).toHaveTextContent('10 in · 5 out · 15 total')
  })

  it('keeps measured per-call zeros distinguishable from unknown usage', () => {
    preferenceMocks.showCallDetails = true
    const zeros = [{ ...records[0], id: 'zero-record', inputTokens: 0, outputTokens: 0, totalTokens: 0 }]
    render(<MessageTokenDetailsCard message={createMessage(usage)} records={zeros} />)

    expect(screen.getByTestId('message-call-breakdown')).toHaveTextContent('0 in · 0 out · 0 total')
  })
})

describe('Cherry Cloud Auto replies', () => {
  const routed = (
    model: NonNullable<MessageListItem['model']>,
    answeredModel?: NonNullable<MessageListItem['model']>
  ) =>
    toMessageListItem(
      {
        id: 'assistant-message-1',
        role: 'assistant',
        parts: [],
        metadata: {
          modelId: 'cherryai-subscription::auto',
          messageSnapshot: { id: 'agent', name: 'Cherry Assistant', model, answeredModel },
          status: 'success',
          createdAt: '2026-01-01T00:00:00.000Z',
          stats: usage
        }
      },
      { topicId: 'topic-1' }
    )

  it('names the model that answered and the Auto name it was assigned by', () => {
    render(
      <MessageTokenDetailsCard
        message={routed(
          { id: 'auto', name: 'Default', provider: 'cherryai-subscription' },
          { id: 'glm-4.6', name: 'GLM 4.6', provider: 'cherryai-subscription' }
        )}
      />
    )

    expect(screen.getByTitle('GLM 4.6')).toHaveTextContent('GLM 4.6')
    expect(screen.getByTestId('model-avatar')).toHaveAttribute('data-model-id', 'glm-4.6')
    // The provider and the Auto assignment share one line.
    expect(screen.getByText(/^.+ · Assigned by Default$/)).toBeInTheDocument()
  })

  it('keeps the Auto name alone when no model answered', () => {
    render(
      <MessageTokenDetailsCard message={routed({ id: 'auto', name: 'Default', provider: 'cherryai-subscription' })} />
    )

    expect(screen.getByTitle('Default')).toHaveTextContent('Default')
    expect(screen.queryByText(/Assigned by/)).not.toBeInTheDocument()
  })
})
