import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import type { ModelSelectorModelItem } from '../types'
import { useModelSelectorData } from '../useModelSelectorData'

const mockUseModels = vi.fn()
const mockUseProviders = vi.fn()
const mockUsePins = vi.fn()
vi.mock('@renderer/hooks/useModel', () => ({
  useModels: (...args: unknown[]) => mockUseModels(...args)
}))

vi.mock('@renderer/hooks/useProvider', () => ({
  useProviders: (...args: unknown[]) => mockUseProviders(...args)
}))

vi.mock('@renderer/hooks/usePins', () => ({
  usePins: (...args: unknown[]) => mockUsePins(...args)
}))
vi.mock('@renderer/i18n/label', () => ({
  getProviderLabelKey: (id: string) => `label(${id})`
}))

function makeProvider(id: string, overrides: Partial<Provider> = {}): Provider {
  return {
    id,
    name: `name(${id})`,
    apiKeys: [],
    authType: 'apiKey',
    reportsActualCost: false,
    settings: {} as Provider['settings'],
    isEnabled: true,
    ...overrides
  } as Provider
}

function makeModel(id: string, providerId: string, overrides: Partial<Model> = {}): Model {
  return {
    id: `${providerId}::${id}`,
    providerId,
    name: id,
    capabilities: [],
    supportsStreaming: true,
    isEnabled: true,
    isHidden: false,
    ...overrides
  }
}

function wireDeps({
  providers,
  models,
  pinnedIds = [],
  isModelsLoading = false,
  isPinsLoading = false,
  isPinsRefreshing = false,
  isPinsMutating = false
}: {
  providers: Provider[]
  models: Model[]
  pinnedIds?: string[]
  isModelsLoading?: boolean
  isPinsLoading?: boolean
  isPinsRefreshing?: boolean
  isPinsMutating?: boolean
}) {
  mockUseProviders.mockReturnValue({
    providers,
    isLoading: false,
    refetch: vi.fn(),
    createProvider: vi.fn(),
    isCreating: false,
    createError: undefined
  })
  mockUseModels.mockReturnValue({
    models,
    isLoading: isModelsLoading,
    refetch: vi.fn()
  })
  const reorderPin = vi.fn()
  mockUsePins.mockReturnValue({
    reorderPin,
    pinIdByEntityId: new Map(pinnedIds.map((id) => [id, 'pin-' + id])),
    isLoading: isPinsLoading,
    isRefreshing: isPinsRefreshing,
    isMutating: isPinsMutating,
    error: undefined,
    pinnedIds,
    refetch: vi.fn(),
    togglePin: vi.fn()
  })
  return reorderPin
}

beforeEach(() => {
  MockUseCacheUtils.resetMocks()
  mockUseModels.mockReset()
  mockUseProviders.mockReset()
  mockUsePins.mockReset()
})

describe('useModelSelectorData', () => {
  it('reorders visible tag matches against the pin row and accepts a refreshed order', async () => {
    const models = ['a', 'hidden', 'b'].map((id) => makeModel(id, 'p'))
    const [a, hidden, b] = models.map((model) => model.id)
    const providers = [makeProvider('p')]
    const write = wireDeps({ providers, models, pinnedIds: [a, hidden, b] })
    const { result, rerender } = renderHook(
      ({ searchText }) =>
        useModelSelectorData({
          searchText,
          composition: {
            getModelPresentation: (model) => ({ tags: model.id === hidden ? ['reasoning'] : ['free'] })
          }
        }),
      { initialProps: { searchText: '' } }
    )
    act(() => result.current.toggleTag('free'))
    expect(result.current.canReorderPinned).toBe(true)
    const pending = Promise.withResolvers<void>()
    write.mockReturnValueOnce(pending.promise)
    let move!: Promise<boolean>
    act(() => {
      move = result.current.reorderPinnedModel(a, b, 'after')
    })
    expect(write).toHaveBeenCalledExactlyOnceWith(a, { after: 'pin-' + b })
    expect(result.current.modelItems.filter((row) => row.groupKind === 'pinned').map((row) => row.modelId)).toEqual([
      b,
      a
    ])
    act(() => result.current.resetTags())
    expect(result.current.modelItems.filter((row) => row.groupKind === 'pinned').map((row) => row.modelId)).toEqual([
      hidden,
      b,
      a
    ])
    wireDeps({ providers, models, pinnedIds: [b, hidden, a] })
    await act(async () => {
      pending.resolve()
      expect(await move).toBe(true)
    })
    rerender({ searchText: '' })
    expect(result.current.modelItems.filter((row) => row.groupKind === 'pinned').map((row) => row.modelId)).toEqual([
      b,
      hidden,
      a
    ])
    act(() => result.current.toggleTag('reasoning'))
    expect(result.current.canReorderPinned).toBe(false)
    act(() => result.current.resetTags())
    rerender({ searchText: 'a' })
    expect(result.current.canReorderPinned).toBe(false)
  })

  it('accepts the original server order when another window undoes the move before refresh', async () => {
    const models = ['a', 'b', 'c'].map((id) => makeModel(id, 'p'))
    const pinnedIds = models.map((model) => model.id)
    const [a, b, c] = pinnedIds
    const pending = Promise.withResolvers<void>()
    const write = wireDeps({ providers: [makeProvider('p')], models, pinnedIds })
    write.mockReturnValueOnce(pending.promise)
    const { result, rerender } = renderHook(() => useModelSelectorData({ searchText: '' }))
    let move!: Promise<boolean>
    act(() => {
      move = result.current.reorderPinnedModel(c, a, 'before')
    })
    expect(result.current.modelItems.filter((row) => row.groupKind === 'pinned').map((row) => row.modelId)).toEqual([
      c,
      a,
      b
    ])
    await act(async () => {
      pending.resolve()
      expect(await move).toBe(true)
    })
    rerender()
    expect(result.current.modelItems.filter((row) => row.groupKind === 'pinned').map((row) => row.modelId)).toEqual(
      pinnedIds
    )
  })

  it.each(['isPinsRefreshing', 'isPinsMutating'] as const)('blocks a reorder during %s', async (flag) => {
    const models = ['a', 'b'].map((id) => makeModel(id, 'p'))
    const [a, b] = models.map((model) => model.id)
    const write = wireDeps({ providers: [makeProvider('p')], models, pinnedIds: [a, b], [flag]: true })
    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))
    expect(result.current.canReorderPinned).toBe(true)
    expect(await result.current.reorderPinnedModel(b, a, 'before')).toBe(false)
    expect(write).not.toHaveBeenCalled()
  })

  it('skips redundant writes and rolls back an optimistic move on rejection', async () => {
    const models = ['a', 'b'].map((id) => makeModel(id, 'p'))
    const [a, b] = models.map((model) => model.id)
    const write = wireDeps({ providers: [makeProvider('p')], models, pinnedIds: [a, b] })
    const pending = Promise.withResolvers<void>()
    write.mockReturnValue(pending.promise)
    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))
    expect(await result.current.reorderPinnedModel(a, b, 'before')).toBe(false)
    expect(write).not.toHaveBeenCalled()
    let move!: Promise<boolean>
    act(() => {
      move = result.current.reorderPinnedModel(b, a, 'before')
    })
    expect(result.current.modelItems.filter((row) => row.groupKind === 'pinned').map((row) => row.modelId)).toEqual([
      b,
      a
    ])
    await act(async () => {
      pending.reject(new Error('failed'))
      await expect(move).rejects.toThrow('failed')
    })
    expect(result.current.modelItems.filter((row) => row.groupKind === 'pinned').map((row) => row.modelId)).toEqual([
      a,
      b
    ])
  })

  it('uses projected tags for available filters and tag matching', () => {
    const model = makeModel('gpt-5', 'provider')
    wireDeps({ providers: [makeProvider('provider')], models: [model] })
    const { result } = renderHook(() =>
      useModelSelectorData({ searchText: '', composition: { getModelPresentation: () => ({ tags: ['free'] }) } })
    )
    expect(result.current.availableTags).toContain('free')
    act(() => result.current.toggleTag('free'))
    expect(result.current.modelItems.map((item) => item.modelId)).toEqual([model.id])
  })

  it('keeps command rows searchable and keyboard-navigable without making them selectable models', () => {
    wireDeps({ providers: [makeProvider('provider')], models: [], pinnedIds: ['provider::unavailable'] })
    const action = {
      type: 'action' as const,
      key: 'open-command',
      providerId: 'provider',
      label: 'Open premium',
      searchId: 'premium',
      tags: ['reasoning' as const],
      onAction: vi.fn()
    }
    const { result, rerender } = renderHook(
      ({ searchText }) => useModelSelectorData({ searchText, composition: { actions: [action] } }),
      { initialProps: { searchText: '' } }
    )
    expect(result.current.navigableItems).toEqual([action])
    expect(result.current.modelItems).toEqual([])
    expect(result.current.selectableModelsById.size).toBe(0)
    act(() => result.current.toggleTag('reasoning'))
    expect(result.current.navigableItems).toEqual([action])
    rerender({ searchText: 'unrelated' })
    expect(result.current.navigableItems).toEqual([])
  })

  it('groups models under known providers and drops orphan models', () => {
    wireDeps({
      providers: [makeProvider('openai'), makeProvider('anthropic')],
      models: [makeModel('gpt-4', 'openai'), makeModel('claude-3', 'anthropic'), makeModel('gemini-pro', 'google')]
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))

    expect(result.current.listItems.filter((item) => item.type === 'group').map((item) => item.key)).toEqual([
      'provider-openai',
      'provider-anthropic'
    ])
    expect(result.current.modelItems.map((item) => item.modelId)).toEqual(['openai::gpt-4', 'anthropic::claude-3'])
    expect(result.current.selectableModelsById.has('google::gemini-pro')).toBe(false)
  })

  it('places prioritized providers first and preserves the remaining order', () => {
    wireDeps({
      providers: [makeProvider('openai'), makeProvider('anthropic'), makeProvider('google')],
      models: [makeModel('gpt-4', 'openai'), makeModel('claude-3', 'anthropic'), makeModel('gemini-pro', 'google')]
    })

    const { result } = renderHook(() =>
      useModelSelectorData({ searchText: '', prioritizedProviderIds: ['google', 'anthropic'] })
    )

    expect(result.current.sortedProviders.map((provider) => provider.id)).toEqual(['google', 'anthropic', 'openai'])
  })

  it('does not synthesize a prioritized provider when it is not registered', () => {
    wireDeps({
      providers: [makeProvider('openai')],
      models: [makeModel('gpt-4', 'openai')]
    })

    const { result } = renderHook(() =>
      useModelSelectorData({ searchText: '', prioritizedProviderIds: ['local-embedding'] })
    )

    expect(result.current.sortedProviders.map((provider) => provider.id)).toEqual(['openai'])
    expect(result.current.listItems.some((item) => item.key.includes('local-embedding'))).toBe(false)
  })

  it('renders pinned rows first in pin order while keeping them in provider groups', () => {
    wireDeps({
      providers: [makeProvider('openai'), makeProvider('anthropic')],
      models: [makeModel('gpt-4', 'openai'), makeModel('gpt-3.5', 'openai'), makeModel('claude-3', 'anthropic')],
      pinnedIds: ['anthropic::claude-3', 'openai::gpt-4']
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))
    const pinnedRows = result.current.modelItems.filter((item) => item.groupKind === 'pinned')
    const providerRows = result.current.modelItems.filter((item) => item.groupKind === 'provider')

    expect(result.current.listItems[0].key).toBe('pinned-group')
    expect(pinnedRows.map((item) => item.modelId)).toEqual(['anthropic::claude-3', 'openai::gpt-4'])
    expect(providerRows.map((item) => ({ id: item.modelId, isPinned: item.isPinned }))).toEqual([
      { id: 'openai::gpt-3.5', isPinned: false },
      { id: 'openai::gpt-4', isPinned: true },
      { id: 'anthropic::claude-3', isPinned: true }
    ])
  })

  it('uses declared display-group duplicates for pinned models', () => {
    wireDeps({
      providers: [makeProvider('vendor-two'), makeProvider('vendor-one')],
      models: [
        makeModel('qwen', 'vendor-one', { name: 'Shared name' }),
        makeModel('second-model', 'vendor-two', { name: 'Shared name' })
      ],
      pinnedIds: [`${'vendor-one'}::qwen`]
    })

    const { result } = renderHook(() =>
      useModelSelectorData({
        searchText: '',
        composition: { providerGroups: [{ id: 'combined', providerIds: ['vendor-one', 'vendor-two'] }] }
      })
    )

    expect(result.current.modelItems.find((item) => item.isPinned)?.showIdentifier).toBe(true)
    expect(result.current.modelItems.find((item) => !item.isPinned)?.showIdentifier).toBe(true)
  })

  it('keeps loading and pin-action readiness as separate states', () => {
    wireDeps({
      providers: [makeProvider('openai')],
      models: [makeModel('gpt-4', 'openai')],
      isPinsRefreshing: true,
      isPinsMutating: true
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))

    expect(result.current.isLoading).toBe(false)
    expect(result.current.isPinActionDisabled).toBe(true)
  })

  it('keeps the selector loading until pin data is ready', () => {
    wireDeps({
      providers: [makeProvider('openai')],
      models: [makeModel('gpt-4', 'openai')],
      isPinsLoading: true
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))

    expect(result.current.isLoading).toBe(true)
    expect(result.current.isPinActionDisabled).toBe(true)
  })

  it('drops malformed pin values before creating pinned rows', () => {
    wireDeps({
      providers: [makeProvider('openai')],
      models: [makeModel('gpt-4', 'openai')],
      pinnedIds: ['not-a-model-id', 'openai::gpt-4']
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))

    expect(result.current.pinnedIds).toEqual(['openai::gpt-4'])
    expect(result.current.modelItems.filter((item) => item.groupKind === 'pinned').map((item) => item.modelId)).toEqual(
      ['openai::gpt-4']
    )
  })

  it('searches the combined model data and collapses pinned rows into provider groups', () => {
    wireDeps({
      providers: [makeProvider('openai'), makeProvider('anthropic')],
      models: [makeModel('gpt-4', 'openai'), makeModel('claude-3', 'anthropic', { name: 'Claude 3' })],
      pinnedIds: ['anthropic::claude-3']
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: 'claude' }))

    expect(result.current.listItems.some((item) => item.key === 'pinned-group')).toBe(false)
    expect(result.current.modelItems).toHaveLength(1)
    expect(result.current.modelItems[0]).toMatchObject({
      modelId: 'anthropic::claude-3',
      isPinned: true,
      groupKind: 'provider'
    })
  })

  it('deduplicates selectable ids while applying the selection cap only to row state', () => {
    wireDeps({
      providers: [makeProvider('openai')],
      models: [makeModel('gpt-4', 'openai'), makeModel('gpt-3.5', 'openai')]
    })

    const { result } = renderHook(() =>
      useModelSelectorData({
        searchText: '',
        maxSelectedCount: 1,
        selectedModelIds: ['openai::gpt-4', 'openai::gpt-4', 'openai::gpt-3.5', 'anthropic::stale']
      })
    )

    expect(result.current.resolvedSelectedModelIds).toEqual(['openai::gpt-4', 'openai::gpt-3.5'])
    expect([...result.current.visibleSelectedModelIdSet]).toEqual(['openai::gpt-4'])
  })

  it('limits recovery rows, pins and tags without losing unrelated valid selections', () => {
    const first = makeModel('gpt-4', 'openai')
    const other = makeModel('claude', 'anthropic', { capabilities: [MODEL_CAPABILITY.REASONING] })
    const embedding = makeModel('embed', 'openai', { capabilities: [MODEL_CAPABILITY.EMBEDDING] })
    wireDeps({
      providers: [makeProvider('openai'), makeProvider('anthropic')],
      models: [first, other, embedding],
      pinnedIds: [other.id, first.id]
    })
    const { result } = renderHook(() =>
      useModelSelectorData({
        searchText: '',
        selectedModelIds: [first.id, other.id, embedding.id, 'anthropic::missing'],
        filter: (model) => !model.capabilities.includes(MODEL_CAPABILITY.EMBEDDING),
        visibilityFilter: (model) => model.providerId === 'openai'
      })
    )

    expect([...new Set(result.current.modelItems.map((item) => item.modelId))]).toEqual([first.id])
    expect(result.current.modelItems.filter((item) => item.groupKind === 'pinned').map((item) => item.modelId)).toEqual(
      [first.id]
    )
    expect(result.current.availableTags).not.toContain(MODEL_CAPABILITY.REASONING)
    expect(result.current.resolvedSelectedModelIds).toEqual([first.id, other.id])
  })

  it('hides Agent-only providers generally and includes them when explicitly requested', () => {
    wireDeps({
      providers: [makeProvider('openai'), makeProvider('claude-code', { authMethods: ['external-cli'] })],
      models: [makeModel('gpt-4', 'openai'), makeModel('claude-sonnet', 'claude-code')]
    })

    const general = renderHook(() => useModelSelectorData({ searchText: '' }))
    expect(general.result.current.modelItems.map((item) => item.modelId)).toEqual(['openai::gpt-4'])
    general.unmount()

    const agent = renderHook(() => useModelSelectorData({ searchText: '', includeAgentOnlyModels: true }))

    expect(agent.result.current.modelItems.map((item) => item.modelId).sort()).toEqual([
      'claude-code::claude-sonnet',
      'openai::gpt-4'
    ])
    expect(mockUseModels).toHaveBeenLastCalledWith({ enabled: true }, { fetchEnabled: true })
  })

  it('applies the caller filter before deriving available tags', () => {
    wireDeps({
      providers: [makeProvider('openai')],
      models: [
        makeModel('gpt-4', 'openai', { capabilities: [MODEL_CAPABILITY.REASONING] }),
        makeModel('embed', 'openai', { capabilities: [MODEL_CAPABILITY.EMBEDDING] })
      ]
    })

    const { result } = renderHook(() =>
      useModelSelectorData({
        searchText: '',
        filter: (model) => model.capabilities.includes(MODEL_CAPABILITY.REASONING)
      })
    )

    expect(result.current.modelItems.map((item) => item.modelId)).toEqual(['openai::gpt-4'])
    expect(result.current.availableTags).toContain(MODEL_CAPABILITY.REASONING)
    expect(result.current.availableTags).not.toContain(MODEL_CAPABILITY.EMBEDDING)
  })

  it('marks duplicate model names with identifiers for disambiguation', () => {
    wireDeps({
      providers: [makeProvider('openai')],
      models: [
        makeModel('variant-a', 'openai', { name: 'GPT-4', apiModelId: 'gpt-4-variant-a' }),
        makeModel('variant-b', 'openai', { name: 'GPT-4', apiModelId: 'gpt-4-variant-b' }),
        makeModel('unique', 'openai', { name: 'GPT-3.5' })
      ]
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))
    const byModelId = new Map<string, ModelSelectorModelItem>(
      result.current.modelItems.map((item) => [item.modelId, item])
    )

    expect(byModelId.get('openai::variant-a')?.showIdentifier).toBe(true)
    expect(byModelId.get('openai::variant-b')?.showIdentifier).toBe(true)
    expect(byModelId.get('openai::unique')?.showIdentifier).toBe(false)
  })

  it('flags matching names from different providers for disambiguation', () => {
    wireDeps({
      providers: [makeProvider('openai'), makeProvider('anthropic')],
      models: [
        makeModel('gpt-4', 'openai', { name: 'Shared model' }),
        makeModel('claude-alias', 'anthropic', { name: 'Shared model' })
      ]
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))
    const byModelId = new Map<string, ModelSelectorModelItem>(
      result.current.modelItems.map((item) => [item.modelId, item])
    )

    expect(byModelId.get('openai::gpt-4')?.showIdentifier).toBe(true)
    expect(byModelId.get('anthropic::claude-alias')?.showIdentifier).toBe(true)
  })

  it('flags identical model ids served by different providers for disambiguation', () => {
    wireDeps({
      providers: [makeProvider('gemini'), makeProvider('aggregator')],
      models: [
        makeModel('gemini-2.5-flash-image', 'gemini', { name: 'Gemini Flash Image' }),
        makeModel('gemini-2.5-flash-image', 'aggregator', { name: 'Gemini Flash Image' })
      ]
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))
    const byModelId = new Map<string, ModelSelectorModelItem>(
      result.current.modelItems.map((item) => [item.modelId, item])
    )

    expect(byModelId.get('gemini::gemini-2.5-flash-image')?.showIdentifier).toBe(true)
    expect(byModelId.get('aggregator::gemini-2.5-flash-image')?.showIdentifier).toBe(true)
  })

  it('keeps list item keys unique when model ids overlap with legacy pinned suffixes', () => {
    wireDeps({
      providers: [makeProvider('p')],
      models: [makeModel('alpha', 'p'), makeModel('alpha_pinned', 'p')],
      pinnedIds: ['p::alpha', 'p::alpha_pinned']
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '' }))
    const keys = result.current.listItems.map((item) => item.key)

    expect(new Set(keys).size).toBe(keys.length)
    expect(keys).toContain('pinned:p::alpha')
    expect(keys).toContain('provider:p::alpha')
    expect(keys).toContain('pinned:p::alpha_pinned')
    expect(keys).toContain('provider:p::alpha_pinned')
  })

  it('matches provider display names without whitespace via the normalized search pass', () => {
    wireDeps({
      providers: [makeProvider('p', { name: '千问 AI 平台' }), makeProvider('openai')],
      models: [makeModel('qwen3', 'p'), makeModel('gpt-4o', 'openai')]
    })

    const { result } = renderHook(() => useModelSelectorData({ searchText: '千问AI平台' }))

    expect(result.current.modelItems.map((item) => item.modelId)).toEqual(['p::qwen3'])
  })

  it('matches provider aliases and orders models by score within a provider group', () => {
    wireDeps({
      providers: [
        makeProvider('dashscope', { presetProviderId: 'dashscope', name: 'Qianwen AI platform - CN' }),
        makeProvider('openai')
      ],
      models: [
        makeModel('deepseek-v3', 'dashscope', { name: 'DeepSeek V3' }),
        makeModel('qwen3', 'dashscope', { name: 'Qwen3' }),
        makeModel('gpt-4o', 'openai', { name: 'GPT-4o' })
      ]
    })

    const { result, rerender } = renderHook(({ searchText }) => useModelSelectorData({ searchText }), {
      initialProps: { searchText: '阿里云百炼' }
    })
    expect(result.current.modelItems.map((item) => item.modelId).sort()).toEqual([
      'dashscope::deepseek-v3',
      'dashscope::qwen3'
    ])

    rerender({ searchText: 'qwen' })
    expect(result.current.modelItems.map((item) => item.modelId)).toEqual([
      'dashscope::qwen3',
      'dashscope::deepseek-v3'
    ])

    rerender({ searchText: 'Bai-lian' })
    expect(result.current.modelItems).toEqual([])
  })

  it('ranks matching provider groups by strongest result while preserving group order without search', () => {
    wireDeps({
      providers: [
        makeProvider('dashscope', { presetProviderId: 'dashscope', name: 'Qianwen AI platform - CN' }),
        makeProvider('doubao', { presetProviderId: 'doubao', name: 'Doubao' })
      ],
      models: [
        makeModel('deepseek-v4-pro', 'dashscope', { name: 'DeepSeek V4 Pro' }),
        makeModel('qwen3-14b', 'doubao', { name: 'Qwen3 14B' })
      ]
    })
    const { result, rerender } = renderHook(({ searchText }) => useModelSelectorData({ searchText }), {
      initialProps: { searchText: 'qwen' }
    })

    expect(result.current.modelItems.map((item) => item.modelId)).toEqual([
      'doubao::qwen3-14b',
      'dashscope::deepseek-v4-pro'
    ])
    expect(result.current.listItems.filter((item) => item.type === 'group').map((item) => item.key)).toEqual([
      'provider-doubao',
      'provider-dashscope'
    ])
    expect(result.current.navigableItems[0]).toMatchObject({ type: 'model', modelId: 'doubao::qwen3-14b' })

    rerender({ searchText: '' })
    expect(result.current.listItems.filter((item) => item.type === 'group').map((item) => item.key)).toEqual([
      'provider-dashscope',
      'provider-doubao'
    ])
  })

  it('preserves provider priority for equal search scores', () => {
    wireDeps({
      providers: [makeProvider('alpha'), makeProvider('beta')],
      models: [makeModel('shared', 'alpha', { name: 'Shared' }), makeModel('shared', 'beta', { name: 'Shared' })]
    })
    const { result } = renderHook(() =>
      useModelSelectorData({ searchText: 'shared', prioritizedProviderIds: ['beta'] })
    )

    expect(result.current.modelItems.map((item) => item.modelId)).toEqual(['beta::shared', 'alpha::shared'])
  })

  it('orders rows inside a merged display group by score during search', () => {
    wireDeps({
      providers: [
        makeProvider('dashscope', { presetProviderId: 'dashscope', name: 'Qianwen AI platform - CN' }),
        makeProvider('doubao', { presetProviderId: 'doubao', name: 'Doubao' })
      ],
      models: [
        makeModel('deepseek-v4-pro', 'dashscope', { name: 'DeepSeek V4 Pro' }),
        makeModel('qwen3-14b', 'doubao', { name: 'Qwen3 14B' })
      ]
    })
    const { result } = renderHook(() =>
      useModelSelectorData({
        searchText: 'qwen',
        composition: { providerGroups: [{ id: 'combined', providerIds: ['dashscope', 'doubao'] }] }
      })
    )

    expect(result.current.modelItems.map((item) => item.modelId)).toEqual([
      'doubao::qwen3-14b',
      'dashscope::deepseek-v4-pro'
    ])
  })

  it('keeps existing score tiers: raw alias hits can outrank normalized-only model names', () => {
    wireDeps({
      providers: [
        makeProvider('dashscope', { presetProviderId: 'dashscope', name: 'Qianwen AI platform - CN' }),
        makeProvider('openai')
      ],
      models: [
        makeModel('deepseek-v4-pro', 'dashscope', { name: 'DeepSeek V4 Pro' }),
        makeModel('spaced-name', 'openai', { name: 'Q w e n 3' })
      ]
    })
    const { result } = renderHook(() => useModelSelectorData({ searchText: 'qwen' }))

    expect(result.current.modelItems.map((item) => item.modelId)).toEqual([
      'dashscope::deepseek-v4-pro',
      'openai::spaced-name'
    ])
  })

  it('matches command rows by provider aliases', () => {
    wireDeps({
      providers: [makeProvider('dashscope', { presetProviderId: 'dashscope' }), makeProvider('openai')],
      models: []
    })
    const dashscopeAction = {
      type: 'action' as const,
      key: 'dashscope-action',
      providerId: 'dashscope',
      label: 'Open billing',
      searchId: 'billing',
      tags: [],
      onAction: vi.fn()
    }
    const openaiAction = {
      ...dashscopeAction,
      key: 'openai-action',
      providerId: 'openai',
      label: 'Other action',
      searchId: 'other'
    }
    const { result, rerender } = renderHook(
      ({ searchText }) =>
        useModelSelectorData({ searchText, composition: { actions: [dashscopeAction, openaiAction] } }),
      { initialProps: { searchText: 'Bailian' } }
    )

    expect(result.current.navigableItems).toEqual([dashscopeAction])
    rerender({ searchText: 'unrelated' })
    expect(result.current.navigableItems).toEqual([])
  })
})
