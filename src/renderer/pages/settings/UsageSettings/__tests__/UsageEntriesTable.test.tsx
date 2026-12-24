import { render, screen, within } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// @vitest-environment jsdom
import type * as CherryStudioUi from '@cherrystudio/ui'
import i18n from '@renderer/i18n/resolver'
import type { AiUsageRecordEntry } from '@shared/data/types/aiUsageRecord'

vi.mock('@cherrystudio/ui', async (importOriginal) => importOriginal<typeof CherryStudioUi>())

vi.mock('../UsageSettingsPrimitives', () => ({
  UsageModelAvatar: () => <span data-testid="model-avatar" />,
  UsagePanel: ({ children }: { children: ReactNode }) => <div data-testid="usage-panel">{children}</div>,
  UsagePanelHeader: ({ children }: { children: ReactNode }) => <div data-testid="usage-panel-header">{children}</div>,
  UsagePanelTitle: ({ children }: { children: ReactNode }) => <h3>{children}</h3>,
  UsageSourceLabel: ({ children }: { children: ReactNode }) => <span data-testid="source-label">{children}</span>
}))

import { UsageEntriesTable } from '../UsageEntriesTable'

const entry: AiUsageRecordEntry = {
  id: '019c0800-0000-7000-8000-000000000001',
  requestId: 'request-1',
  recordKind: 'invocation',
  requestCount: 1,
  messageKind: 'chat',
  messageId: 'message-1',
  providerId: 'minimax',
  providerName: 'MiniMax',
  sourceType: 'assistant',
  sourceId: 'assistant-1',
  sourceName: 'Default Assistant',
  sourceIcon: '🙂',
  modelId: 'MiniMax-M3',
  modelName: 'MiniMax M3',
  modality: 'language',
  apiKeyId: 'key-1',
  apiKeyLabel: 'Primary key',
  apiKeyMasked: 'sk-****0001',
  apiKeyAttribution: 'explicit',
  authMethod: null,
  inputTokens: null,
  outputTokens: null,
  totalTokens: null,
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
  createdAt: '2026-07-28T08:23:00.000Z'
}

function formatter(value: string): Intl.DateTimeFormat {
  return { format: () => value } as unknown as Intl.DateTimeFormat
}

describe('UsageEntriesTable', () => {
  beforeAll(async () => {
    await i18n.changeLanguage('zh-cn')
    if (!HTMLElement.prototype.hasPointerCapture) HTMLElement.prototype.hasPointerCapture = () => false
    if (!HTMLElement.prototype.releasePointerCapture) HTMLElement.prototype.releasePointerCapture = () => {}
    if (!HTMLElement.prototype.setPointerCapture) HTMLElement.prototype.setPointerCapture = () => {}
    HTMLElement.prototype.scrollIntoView = () => {}
  })

  it('distinguishes zero cache hits from missing data and legacy aggregates', () => {
    const entries: AiUsageRecordEntry[] = [
      { ...entry, id: 'zero', modelName: 'Zero', inputTokens: 10, cacheReadTokens: 0 },
      { ...entry, id: 'missing', modelName: 'Missing', inputTokens: 10 },
      {
        ...entry,
        id: 'legacy',
        modelName: 'Legacy',
        recordKind: 'legacy-aggregate',
        inputTokens: 10,
        cacheReadTokens: 0
      }
    ]
    render(
      <UsageEntriesTable
        entries={entries}
        entryTotal={3}
        isLoading={false}
        isRefreshing={false}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
        dateFormatter={formatter('date')}
        timeFormatter={formatter('time')}
      />
    )
    expect(within(screen.getByText('Zero').closest('tr')!).getByText('0%')).toBeInTheDocument()
    expect(within(screen.getByText('Missing').closest('tr')!).getByText('—')).toBeInTheDocument()
    expect(within(screen.getByText('Legacy').closest('tr')!).getByText('—')).toBeInTheDocument()
  })

  it('labels computed positive and zero costs while keeping provider and unpriced amounts distinct', () => {
    const entries = [
      {
        ...entry,
        id: 'computed',
        modelName: 'Computed cost',
        cost: 0.389416,
        costCurrency: 'USD',
        costSource: 'computed'
      },
      {
        ...entry,
        id: 'computed-zero',
        modelName: 'Zero estimate',
        cost: 0,
        costCurrency: 'USD',
        costSource: 'computed'
      },
      { ...entry, id: 'provider', modelName: 'Provider bill', cost: 0.42, costCurrency: 'USD', costSource: 'provider' },
      { ...entry, id: 'unpriced', modelName: 'Unpriced' }
    ] satisfies AiUsageRecordEntry[]
    render(
      <UsageEntriesTable
        entries={entries}
        entryTotal={entries.length}
        isLoading={false}
        isRefreshing={false}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
      />
    )

    const computed = within(screen.getByRole('row', { name: /Computed cost/ }))
    expect(computed.getByText('本地估算')).toBeVisible()
    expect(computed.getByText('$0.3894')).toBeVisible()
    const zero = within(screen.getByRole('row', { name: /Zero estimate/ }))
    expect(zero.getByText('本地估算')).toBeVisible()
    expect(zero.getByText('$0.00')).toBeVisible()
    const provider = within(screen.getByRole('row', { name: /Provider bill/ }))
    expect(provider.queryByText('本地估算')).not.toBeInTheDocument()
    expect(provider.getByText('$0.4200')).toBeVisible()
    const unpriced = within(screen.getByRole('row', { name: /Unpriced/ }))
    expect(unpriced.getByText('无法估算')).toBeVisible()
    expect(unpriced.queryByText('本地估算')).not.toBeInTheDocument()
  })

  it('distinguishes unpriced costs from missing metrics', () => {
    render(
      <UsageEntriesTable
        entries={[entry]}
        entryTotal={1}
        isLoading={false}
        isRefreshing={false}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
      />
    )

    const row = screen.getByText('MiniMax M3').closest('tr')
    expect(row).not.toBeNull()
    const entryRow = within(row!)

    expect(entryRow.getAllByText('-')).toHaveLength(3)
    expect(entryRow.getByText(/Cannot estimate|无法估算/)).toBeInTheDocument()
  })

  it('exposes precision for abbreviated counts and skips the title for exact counts', () => {
    const entries = [
      { ...entry, id: 'small', totalTokens: 668 },
      { ...entry, id: 'large', totalTokens: 12543 }
    ]
    render(
      <UsageEntriesTable
        entries={entries}
        entryTotal={entries.length}
        isLoading={false}
        isRefreshing={false}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
      />
    )

    expect(screen.getByText('668')).toBeVisible()
    expect(screen.queryByTitle('668')).not.toBeInTheDocument()
    expect(screen.getByTitle('12,543')).toBeInTheDocument()
  })

  it('uses the request modality as the display source for unattributed entries', () => {
    const entries = (
      [
        { modality: 'language', modelName: 'Language model' },
        { modality: 'embedding', modelName: 'Embedding model' },
        { modality: 'image', modelName: 'Image model' },
        { modality: 'rerank', modelName: 'Rerank model' }
      ] as const
    ).map((overrides, index) => ({
      ...entry,
      ...overrides,
      id: `019c0800-0000-7000-8000-${String(index + 2).padStart(12, '0')}`,
      requestId: `request-${index + 2}`,
      sourceType: null,
      sourceId: null,
      sourceName: null,
      sourceIcon: null,
      messageKind: null,
      messageId: null,
      imageCount: overrides.modality === 'image' ? 1 : null
    })) satisfies AiUsageRecordEntry[]

    render(
      <UsageEntriesTable
        entries={entries}
        entryTotal={entries.length}
        isLoading={false}
        isRefreshing={false}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
      />
    )

    for (const { modelName, expectedSource } of [
      { modelName: 'Language model', expectedSource: /Language|语言/ },
      { modelName: 'Embedding model', expectedSource: /Embedding|嵌入/ },
      { modelName: 'Image model', expectedSource: /Image|图片/ },
      { modelName: 'Rerank model', expectedSource: /Reranker|重排/ }
    ]) {
      const row = screen.getByText(modelName).closest('tr')
      expect(row).not.toBeNull()
      expect(within(row!.cells[1]).getByText(expectedSource)).toBeInTheDocument()
      expect(within(row!).queryByTestId('source-label')).not.toBeInTheDocument()
    }

    expect(screen.queryByText(/Unattributed source|未归因来源/)).not.toBeInTheDocument()
  })

  it('keeps existing rows mounted while a new sort is loading', () => {
    render(
      <UsageEntriesTable
        entries={[entry]}
        entryTotal={1}
        isLoading
        isRefreshing
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
      />
    )

    expect(screen.getByText('MiniMax M3')).toBeInTheDocument()
    expect(screen.getByRole('table').closest('[aria-busy]')).toHaveAttribute('aria-busy', 'true')
  })

  it('shows an error alert instead of empty state when loading entries fails', () => {
    render(
      <UsageEntriesTable
        entries={[]}
        entryTotal={0}
        isLoading={false}
        isRefreshing={false}
        error={new Error('Entries unavailable')}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
      />
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText('暂无记录')).not.toBeInTheDocument()
  })

  it('displays the active chart filter and clears it on button click', async () => {
    const user = userEvent.setup()
    const onClearFilter = vi.fn()

    render(
      <UsageEntriesTable
        entries={[]}
        entryTotal={0}
        isLoading={false}
        isRefreshing={false}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
        activeFilterLabel="2026年7月28日 · MiniMax M3"
        onClearFilter={onClearFilter}
      />
    )

    expect(screen.getByText('2026年7月28日 · MiniMax M3')).toBeVisible()
    await user.click(screen.getByRole('button', { name: '清除' }))
    expect(onClearFilter).toHaveBeenCalledTimes(1)
  })

  it('displays free quota records as free and folds local estimates into details', async () => {
    const user = userEvent.setup()
    const entries = [
      {
        ...entry,
        id: '019c0800-0000-7000-8000-000000000010',
        providerId: 'cherryai-subscription',
        providerName: 'CherryAI',
        modelId: 'deepseek-v4.1-flash-1017-free',
        modelName: 'DeepSeek V4.1 Flash 1017 Free',
        totalTokens: 668,
        cost: 0.0002,
        costCurrency: 'USD',
        costSource: 'computed'
      },
      {
        ...entry,
        id: '019c0800-0000-7000-8000-000000000011',
        providerId: 'cherryai-subscription',
        providerName: 'CherryAI',
        modelId: 'amd/kimi-k2.5',
        modelName: 'Kimi K2.5',
        totalTokens: 1200,
        cost: 0.0008,
        costCurrency: 'USD',
        costSource: 'computed',
        pricingSnapshot: {
          currency: 'USD',
          inputPerMillionTokens: 0.3,
          outputPerMillionTokens: 1.2,
          isFreeQuota: true,
          capturedAt: '2026-07-28T08:23:00.000Z'
        }
      },
      {
        ...entry,
        id: '019c0800-0000-7000-8000-000000000012',
        providerId: 'cherryai-subscription',
        providerName: 'CherryAI',
        modelId: 'amd/qwen3-free-live',
        modelName: 'Qwen3',
        totalTokens: 500,
        cost: 0.0003,
        costCurrency: 'USD',
        costSource: 'computed'
      }
    ] satisfies AiUsageRecordEntry[]

    render(
      <UsageEntriesTable
        entries={entries}
        entryTotal={entries.length}
        isLoading={false}
        isRefreshing={false}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={(_id, snapshotName) => ({ id: 'cherryai-subscription', name: snapshotName ?? 'CherryAI' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
        isCherryCloudModelFree={(uniqueId) =>
          uniqueId === 'cherryai-subscription::amd/qwen3-free-live' ? true : undefined
        }
      />
    )

    const freeRow = screen.getByRole('row', { name: /DeepSeek V4\.1 Flash 1017 Free/ })
    expect(within(freeRow).getByText('免费')).toBeVisible()
    expect(within(freeRow).queryByText('$0.0002')).not.toBeInTheDocument()
    expect(within(freeRow).queryByText('本地估算')).not.toBeInTheDocument()

    const snapshotFreeRow = screen.getByRole('row', { name: /Kimi K2\.5/ })
    expect(within(snapshotFreeRow).getByText('免费')).toBeVisible()
    expect(within(snapshotFreeRow).queryByText('$0.0008')).not.toBeInTheDocument()

    const liveFreeRow = screen.getByRole('row', { name: /Qwen3/ })
    expect(within(liveFreeRow).getByText('免费')).toBeVisible()
    expect(within(liveFreeRow).queryByText('$0.0003')).not.toBeInTheDocument()

    await user.click(within(freeRow).getByRole('button', { name: '本地估算详情' }))
    const dialog = await screen.findByText('免费额度 · 未实际扣费')
    expect(dialog).toBeVisible()
    expect(screen.getByText('本地估算')).toBeVisible()
    expect(screen.getByText('$0.0002')).toBeVisible()
    expect(screen.getByText('基于公开模型定价 × Token 用量在本地估算，仅供参考，不代表实际扣费。')).toBeVisible()
  })

  it('keeps provider-billed, paid-entitlement, and non-variant substring rows on regular cost display', () => {
    const entries = [
      {
        ...entry,
        id: '019c0800-0000-7000-8000-000000000020',
        providerId: 'cherryai-subscription',
        providerName: 'CherryAI',
        modelId: 'deepseek-v4.1-flash-1017-free',
        modelName: 'Provider billed free name',
        cost: 0.015,
        costCurrency: 'USD',
        costSource: 'provider'
      },
      {
        ...entry,
        id: '019c0800-0000-7000-8000-000000000021',
        providerId: 'cherryai-subscription',
        providerName: 'CherryAI',
        modelId: 'deepseek-free',
        modelName: 'Paid Cloud Plan Model',
        cost: 0.0042,
        costCurrency: 'USD',
        costSource: 'computed'
      },
      {
        ...entry,
        id: '019c0800-0000-7000-8000-000000000022',
        providerId: 'openai',
        providerName: 'OpenAI',
        modelId: 'freedom-70b',
        modelName: 'Freedom 70B',
        cost: 0.0123,
        costCurrency: 'USD',
        costSource: 'computed'
      }
    ] satisfies AiUsageRecordEntry[]

    render(
      <UsageEntriesTable
        entries={entries}
        entryTotal={entries.length}
        isLoading={false}
        isRefreshing={false}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={(id, snapshotName) => ({ id, name: snapshotName ?? id })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
        isCherryCloudModelFree={(uniqueId) => (uniqueId === 'cherryai-subscription::deepseek-free' ? false : undefined)}
      />
    )

    const providerRow = within(screen.getByRole('row', { name: /Provider billed free name/ }))
    expect(providerRow.getByText('$0.0150')).toBeVisible()
    expect(providerRow.queryByText('免费')).not.toBeInTheDocument()

    const paidCloudRow = within(screen.getByRole('row', { name: /Paid Cloud Plan Model/ }))
    expect(paidCloudRow.getByText('本地估算')).toBeVisible()
    expect(paidCloudRow.getByText('$0.0042')).toBeVisible()
    expect(paidCloudRow.queryByText('免费')).not.toBeInTheDocument()

    const freedomRow = within(screen.getByRole('row', { name: /Freedom 70B/ }))
    expect(freedomRow.getByText('本地估算')).toBeVisible()
    expect(freedomRow.getByText('$0.0123')).toBeVisible()
    expect(freedomRow.queryByText('免费')).not.toBeInTheDocument()
  })

  it('auto-loads the next page when the bottom sentinel intersects', () => {
    let intersect: IntersectionObserverCallback | undefined
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: IntersectionObserverCallback) {
          intersect = callback
        }
        observe() {}
        disconnect() {}
        unobserve() {}
      }
    )
    try {
      const onLoadNext = vi.fn()
      render(
        <UsageEntriesTable
          entries={[entry]}
          entryTotal={50}
          isLoading={false}
          isRefreshing={false}
          hasNextPage
          sortBy="createdAt"
          sortOrder="desc"
          onSort={vi.fn()}
          onLoadNext={onLoadNext}
          getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
          dateFormatter={formatter('Jul 28, 2026')}
          timeFormatter={formatter('16:23')}
        />
      )
      expect(screen.queryByRole('button', { name: '加载更多' })).not.toBeInTheDocument()
      intersect?.([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver)
      expect(onLoadNext).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('renders a local-turn badge and shows retry button when later-page loading fails', async () => {
    const user = userEvent.setup()
    const onRetryLoadMore = vi.fn()
    render(
      <UsageEntriesTable
        entries={[{ ...entry, recordKind: 'local-turn', requestCount: 0 }]}
        entryTotal={2}
        isLoading={false}
        isRefreshing={false}
        error={new Error('Page 2 failed')}
        hasNextPage
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        onRetryLoadMore={onRetryLoadMore}
        getProviderInfo={() => ({ id: 'local-agent:codex', name: 'Codex' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
      />
    )

    expect(screen.getByText('智能体轮次汇总')).toBeInTheDocument()
    expect(screen.getByText('MiniMax M3')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: '重试' }))
    expect(onRetryLoadMore).toHaveBeenCalledTimes(1)
  })

  it('invokes onExport for Excel and CSV from the export dropdown menu', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn()
    render(
      <UsageEntriesTable
        entries={[entry]}
        entryTotal={1}
        isLoading={false}
        isRefreshing={false}
        hasNextPage={false}
        sortBy="createdAt"
        sortOrder="desc"
        onSort={vi.fn()}
        onLoadNext={vi.fn()}
        getProviderInfo={() => ({ id: 'minimax', name: 'MiniMax' })}
        dateFormatter={formatter('Jul 28, 2026')}
        timeFormatter={formatter('16:23')}
        hideTitle
        onExport={onExport}
      />
    )

    await user.click(screen.getByRole('button', { name: '导出' }))
    await user.click(screen.getByRole('menuitem', { name: '导出为 Excel (.xlsx)' }))
    expect(onExport).toHaveBeenLastCalledWith('xlsx')

    await user.click(screen.getByRole('button', { name: '导出' }))
    await user.click(screen.getByRole('menuitem', { name: '导出为 CSV (.csv)' }))
    expect(onExport).toHaveBeenLastCalledWith('csv')
  })
})
