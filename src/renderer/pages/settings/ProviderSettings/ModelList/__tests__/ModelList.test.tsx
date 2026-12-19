import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useProviderModelList } from '../useProviderModelList'

const useModelsMock = vi.fn()
const deleteModelMock = vi.fn()
const deleteModelsMock = vi.fn()
const refetchModelsMock = vi.fn()
const completedModelStatusesMock = vi.fn<() => any[]>(() => [])

const models = [
  {
    id: 'openai::reasoning-alpha',
    name: 'Alpha',
    capabilities: ['reasoning'],
    isEnabled: true,
    providerId: 'openai'
  },
  {
    id: 'openai::model-beta',
    name: 'Beta',
    capabilities: ['embedding'],
    isEnabled: false,
    providerId: 'openai'
  }
] as any

vi.mock('../modelListHealthContext', () => ({
  useModelListHealthRun: () => ({ completedModelStatuses: completedModelStatusesMock() })
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: (...args: any[]) => useModelsMock(...args),
  useModelMutations: () => ({
    deleteModel: deleteModelMock,
    deleteModels: deleteModelsMock
  })
}))

describe('useProviderModelList', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    completedModelStatusesMock.mockReturnValue([])
    MockUsePreferenceUtils.resetMocks()

    refetchModelsMock.mockResolvedValue(models)
    useModelsMock.mockReturnValue({ models, isLoading: false, refetch: refetchModelsMock })
    deleteModelMock.mockResolvedValue(undefined)
    deleteModelsMock.mockResolvedValue(undefined)
  })

  it('excludes unpriced models until Free is cleared or the provider changes', () => {
    const { result, rerender } = renderHook((providerId: string) => useProviderModelList({ providerId }), {
      initialProps: 'openai'
    })
    expect(result.current.header.modelCount).toBe(2)
    act(() => result.current.header.setFreeOnly(true))
    expect(result.current.header.modelCount).toBe(0)
    act(() => result.current.header.setFreeOnly(false))
    expect(result.current.header.modelCount).toBe(2)
    act(() => result.current.header.setFreeOnly(true))
    rerender('other')
    expect(result.current.header.freeOnly).toBe(false)
  })

  it('opens local edit drawer state when editing a model', () => {
    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    expect(result.current.editDrawer.open).toBe(false)
    expect(
      result.current.sections.enabledSections.flatMap((section) => section.items).map((item) => item.model.name)
    ).toContain('Alpha')

    act(() => {
      result.current.sections.onEditModel(models[0])
    })

    expect(result.current.editDrawer.open).toBe(true)
    expect(result.current.editDrawer.model?.name).toBe('Alpha')
  })

  it('exposes only completely inaccessible models in the failed filter', () => {
    const failedStatus = {
      kind: 'failed',
      model: models[0],
      status: 'failed',
      checking: false,
      keyResults: [
        {
          kind: 'failed',
          credential: { kind: 'provider-auth', id: 'provider-auth', key: '' },
          status: 'failed',
          checking: false
        }
      ]
    }
    const partialStatus = {
      ...failedStatus,
      model: models[1],
      keyResults: [
        ...failedStatus.keyResults,
        {
          kind: 'ok',
          credential: { kind: 'provider-auth', id: 'provider-auth', key: '' },
          status: 'success',
          checking: false,
          latency: 10
        }
      ]
    }
    completedModelStatusesMock.mockReturnValue([failedStatus, partialStatus])

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    expect(result.current.header.failedModelCount).toBe(1)
    act(() => result.current.header.setSelectedFilter('failed'))
    expect(result.current.sections.enabledSections.flatMap((section) => section.items)).toEqual([{ model: models[0] }])
  })

  it('keeps Failed selected across an empty Free intersection', () => {
    const paid = { ...models[0], pricing: { input: { perMillionTokens: 1 }, output: { perMillionTokens: 2 } } }
    const free = {
      ...models[1],
      isEnabled: true,
      pricing: { input: { perMillionTokens: 0 }, output: { perMillionTokens: 0 } }
    }
    useModelsMock.mockReturnValue({ models: [paid, free], isLoading: false, refetch: refetchModelsMock })
    completedModelStatusesMock.mockReturnValue([
      {
        kind: 'failed',
        model: paid,
        status: 'failed',
        checking: false,
        keyResults: [
          {
            kind: 'failed',
            credential: { kind: 'provider-auth', id: 'provider-auth', key: '' },
            status: 'failed',
            checking: false
          }
        ]
      }
    ])
    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))
    const visible = () => result.current.sections.enabledSections.flatMap((section) => section.items)
    act(() => result.current.header.setSelectedFilter('failed'))
    expect(visible()).toEqual([{ model: paid }])
    act(() => result.current.header.setFreeOnly(true))
    expect(result.current.header.selectedFilter).toBe('failed')
    expect(result.current.header.failedModelCount).toBe(0)
    expect(visible()).toEqual([])
    act(() => result.current.header.setFreeOnly(false))
    expect(result.current.header.selectedFilter).toBe('failed')
    expect(visible()).toEqual([{ model: paid }])
  })

  it('returns to all models when a rerun invalidates the failed filter', async () => {
    const failedStatus = {
      kind: 'failed',
      model: models[0],
      status: 'failed',
      checking: false,
      keyResults: [
        {
          kind: 'failed',
          credential: { kind: 'provider-auth', id: 'provider-auth', key: '' },
          status: 'failed',
          checking: false
        }
      ]
    }
    completedModelStatusesMock.mockReturnValue([failedStatus])

    const { result, rerender } = renderHook(() => useProviderModelList({ providerId: 'openai' }))
    act(() => result.current.header.setSelectedFilter('failed'))
    expect(result.current.header.selectedFilter).toBe('failed')

    completedModelStatusesMock.mockReturnValue([])
    rerender()

    await waitFor(() => expect(result.current.header.selectedFilter).toBe('all'))
  })

  it('returns to all models when search hides every failed model', async () => {
    const failedStatus = {
      kind: 'failed',
      model: models[0],
      status: 'failed',
      checking: false,
      keyResults: [
        {
          kind: 'failed',
          credential: { kind: 'provider-auth', id: 'provider-auth', key: '' },
          status: 'failed',
          checking: false
        }
      ]
    }
    completedModelStatusesMock.mockReturnValue([failedStatus])

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))
    act(() => result.current.header.setSelectedFilter('failed'))
    expect(result.current.header.selectedFilter).toBe('failed')

    act(() => result.current.header.setSearchText('Beta'))

    await waitFor(() => expect(result.current.header.failedModelCount).toBe(0))
    await waitFor(() => expect(result.current.header.selectedFilter).toBe('all'))
    expect(result.current.sections.enabledSections.flatMap((section) => section.items)).toEqual([{ model: models[1] }])
  })

  it('keeps the failed filter exact for a provider with 100+ models', () => {
    const scaledModels = Array.from({ length: 120 }, (_, index) => ({
      id: `openai::model-${index}`,
      name: `Model ${index}`,
      group: `group-${index % 4}`,
      capabilities: ['reasoning'],
      isEnabled: true,
      providerId: 'openai'
    })) as any[]

    useModelsMock.mockReturnValue({ models: scaledModels, isLoading: false, refetch: refetchModelsMock })

    const failedKey = {
      kind: 'failed',
      credential: { kind: 'provider-auth', id: 'provider-auth', key: '' },
      status: 'failed',
      checking: false
    }
    const okKey = {
      kind: 'ok',
      credential: { kind: 'provider-auth', id: 'provider-auth', key: '' },
      status: 'success',
      checking: false,
      latency: 10
    }

    const fullyFailed = scaledModels.slice(0, 30)
    const partiallyFailed = scaledModels.slice(30, 45)

    completedModelStatusesMock.mockReturnValue([
      ...fullyFailed.map((model) => ({
        kind: 'failed',
        model,
        status: 'failed',
        checking: false,
        keyResults: [failedKey]
      })),
      ...partiallyFailed.map((model) => ({
        kind: 'failed',
        model,
        status: 'failed',
        checking: false,
        keyResults: [failedKey, okKey]
      })),
      ...scaledModels.slice(45).map((model) => ({
        kind: 'ok',
        model,
        status: 'success',
        checking: false,
        keyResults: [okKey],
        latency: 10
      }))
    ])

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    // Partially working models are not completely failed, so they stay out of the count.
    expect(result.current.header.failedModelCount).toBe(30)

    act(() => result.current.header.setSelectedFilter('failed'))

    const filtered = result.current.sections.enabledSections.flatMap((section) => section.items)
    expect(filtered).toHaveLength(30)
    expect(filtered.map((item) => item.model.id).sort()).toEqual(fullyFailed.map((model) => model.id).sort())

    // The filter is a read-only view: clearing it brings every model back.
    act(() => result.current.header.setSelectedFilter('all'))
    expect(result.current.sections.enabledSections.flatMap((section) => section.items)).toHaveLength(120)
  })

  it('guards edit and delete commands while model checks are running', async () => {
    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai', disabled: true }))

    act(() => {
      result.current.sections.onEditModel(models[0])
    })
    await act(async () => {
      await result.current.sections.onDeleteModel(models[0])
      await result.current.sections.onDeleteModels(models)
    })

    expect(result.current.editDrawer.open).toBe(false)
    expect(deleteModelMock).not.toHaveBeenCalled()
    expect(deleteModelsMock).not.toHaveBeenCalled()
  })

  it('does not delete a model used as a default', async () => {
    MockUsePreferenceUtils.setMultiplePreferenceValues({
      'chat.default_model_id': models[0].id,
      'feature.quick_assistant.model_id': models[1].id
    })
    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    expect(result.current.sections.defaultModelIds).toEqual(new Set([models[0].id, models[1].id]))

    await act(async () => {
      await result.current.sections.onDeleteModel(models[0])
    })

    expect(deleteModelMock).not.toHaveBeenCalled()
  })

  it('skips default models when deleting multiple models', async () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.default_model_id', models[0].id)
    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    await act(async () => {
      await result.current.sections.onDeleteModels(models)
    })

    expect(deleteModelsMock).toHaveBeenCalledWith([models[1].id])
  })

  it('uses saved model group names in the provider model list', () => {
    useModelsMock.mockReturnValue({
      models: [
        {
          id: 'openai::deepseek-v3',
          name: 'DeepSeek V3',
          group: 'Custom Group',
          capabilities: [],
          isEnabled: true,
          providerId: 'openai'
        }
      ],
      isLoading: false
    })

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    expect(result.current.sections.enabledSections.map((section) => section.groupName)).toEqual(['Custom Group'])
  })

  it('keeps numeric group names in model order while a search filter is active', async () => {
    // A search filter is what turns on `preserveGroupOrder`, i.e. group order
    // follows model order rather than the group name. Group names come from
    // `model.group`, which is free text, so they can look like array indices.
    // JavaScript enumerates integer-like keys in ascending numeric order ahead
    // of insertion order, so a plain record silently reorders them and `10`
    // lands after `2` no matter which order the models arrived in.
    useModelsMock.mockReturnValue({
      models: [
        { id: 'openai::a10', name: 'A10', group: '10', capabilities: [], isEnabled: true, providerId: 'openai' },
        { id: 'openai::a2', name: 'A2', group: '2', capabilities: [], isEnabled: true, providerId: 'openai' },
        { id: 'openai::a1', name: 'A1', group: '1', capabilities: [], isEnabled: true, providerId: 'openai' }
      ] as any,
      isLoading: false
    })

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))
    act(() => {
      result.current.header.setSearchText('A')
    })

    await waitFor(() => {
      expect(result.current.sections.enabledSections.map((section) => section.groupName)).toEqual(['10', '2', '1'])
    })
  })

  it('does not surface local search filtering as a loading state for larger model sets', async () => {
    const largeModelSet = Array.from({ length: 12 }, (_, index) => ({
      id: `openai::model-${index}`,
      name: `Model ${index}`,
      capabilities: index % 2 === 0 ? ['reasoning'] : ['embedding'],
      isEnabled: true,
      providerId: 'openai'
    })) as any

    useModelsMock.mockReturnValue({ models: largeModelSet, isLoading: false })

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    expect(result.current.sections.isLoading).toBe(false)

    act(() => {
      result.current.header.setSearchText('Model 1')
    })

    await waitFor(() => {
      expect(result.current.header.modelCount).toBe(3)
    })

    expect(result.current.sections.isLoading).toBe(false)
  })

  it('deletes a model and removes it from the list immediately', async () => {
    let resolveDelete!: () => void
    const deletePromise = new Promise<void>((resolve) => {
      resolveDelete = resolve
    })

    useModelsMock.mockReturnValue({ models, isLoading: false })
    deleteModelMock.mockReturnValueOnce(deletePromise)

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))
    let deleteTask!: Promise<void>

    act(() => {
      deleteTask = result.current.sections.onDeleteModel(models[1])
    })

    expect(deleteModelMock).toHaveBeenCalledWith('openai', 'model-beta')
    expect(result.current.sections.pendingModelIds.has('openai::model-beta')).toBe(true)
    expect(result.current.header.modelCount).toBe(1)
    expect(result.current.sections.displayEnabledModelCount).toBe(1)
    expect(
      result.current.sections.enabledSections.flatMap((section) => section.items).map((item) => item.model.id)
    ).toEqual(['openai::reasoning-alpha'])

    await act(async () => {
      resolveDelete()
      await deleteTask
    })

    expect(result.current.sections.pendingModelIds.has('openai::model-beta')).toBe(false)
  })

  it('rolls a failed model delete back to the unified model list', async () => {
    const error = new Error('delete failed')
    let rejectDelete!: (reason?: unknown) => void
    const deletePromise = new Promise<void>((_, reject) => {
      rejectDelete = reject
    })

    useModelsMock.mockReturnValue({ models, isLoading: false, refetch: refetchModelsMock })
    deleteModelMock.mockReturnValueOnce(deletePromise)

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))
    let deleteTask!: Promise<void>

    act(() => {
      deleteTask = result.current.sections.onDeleteModel(models[1])
    })

    expect(deleteModelMock).toHaveBeenCalledWith('openai', 'model-beta')
    expect(result.current.sections.pendingModelIds.has('openai::model-beta')).toBe(true)
    expect(result.current.header.modelCount).toBe(1)

    await act(async () => {
      rejectDelete(error)
      await expect(deleteTask).rejects.toThrow('delete failed')
    })

    expect(result.current.sections.pendingModelIds.has('openai::model-beta')).toBe(false)
    expect(refetchModelsMock).toHaveBeenCalledOnce()
    expect(result.current.header.modelCount).toBe(2)
    expect(result.current.sections.displayEnabledModelCount).toBe(2)
    expect(
      result.current.sections.enabledSections.flatMap((section) => section.items).map((item) => item.model.id)
    ).toContain('openai::model-beta')
  })

  it('keeps a model removed when refresh confirms a rejected delete was committed', async () => {
    const error = new Error('delete failed')
    let latestModels = models

    deleteModelMock.mockRejectedValueOnce(error)
    refetchModelsMock.mockImplementationOnce(async () => {
      latestModels = models.filter((model) => model.id !== 'openai::model-beta')
      return latestModels
    })
    useModelsMock.mockImplementation(() => ({ models: latestModels, isLoading: false, refetch: refetchModelsMock }))

    const { result, rerender } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    await act(async () => {
      await expect(result.current.sections.onDeleteModel(models[1])).resolves.toBeUndefined()
    })
    rerender()

    expect(refetchModelsMock).toHaveBeenCalledOnce()
    expect(
      result.current.sections.enabledSections.flatMap((section) => section.items).map((item) => item.model.id)
    ).not.toContain('openai::model-beta')
  })

  it('deletes all selected group models and removes them immediately', async () => {
    const groupedModels = [
      {
        id: 'openai::chat-alpha',
        name: 'Alpha',
        group: 'chat',
        capabilities: ['reasoning'],
        isEnabled: true,
        providerId: 'openai'
      },
      {
        id: 'openai::chat-beta',
        name: 'Beta',
        group: 'chat',
        capabilities: ['embedding'],
        isEnabled: true,
        providerId: 'openai'
      },
      {
        id: 'openai::vision-gamma',
        name: 'Gamma',
        group: 'vision',
        capabilities: ['reasoning'],
        isEnabled: true,
        providerId: 'openai'
      }
    ] as any

    useModelsMock.mockReturnValue({ models: groupedModels, isLoading: false })

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))
    const chatSection = result.current.sections.enabledSections.find((section) => section.groupName === 'chat')

    await act(async () => {
      await result.current.sections.onDeleteModels(chatSection?.items.map((item) => item.model) ?? [])
    })

    expect(deleteModelsMock).toHaveBeenCalledTimes(1)
    expect(deleteModelsMock).toHaveBeenCalledWith(['openai::chat-alpha', 'openai::chat-beta'])
    expect(deleteModelMock).not.toHaveBeenCalled()
    expect(result.current.header.modelCount).toBe(1)
    expect(result.current.sections.displayEnabledModelCount).toBe(1)
    expect(
      result.current.sections.enabledSections.flatMap((section) => section.items).map((item) => item.model.id)
    ).toEqual(['openai::vision-gamma'])
  })

  it('deletes only the searched visible models in a selected group', async () => {
    const groupedModels = [
      {
        id: 'openai::chat-alpha',
        name: 'Alpha',
        group: 'chat',
        capabilities: ['reasoning'],
        isEnabled: true,
        providerId: 'openai'
      },
      {
        id: 'openai::chat-beta',
        name: 'Beta',
        group: 'chat',
        capabilities: ['embedding'],
        isEnabled: true,
        providerId: 'openai'
      },
      {
        id: 'openai::vision-gamma',
        name: 'Gamma',
        group: 'vision',
        capabilities: ['reasoning'],
        isEnabled: true,
        providerId: 'openai'
      }
    ] as any

    useModelsMock.mockReturnValue({ models: groupedModels, isLoading: false })

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    act(() => {
      result.current.header.setSearchText('Beta')
    })

    await waitFor(() => {
      expect(result.current.header.modelCount).toBe(1)
    })

    const chatSection = result.current.sections.enabledSections.find((section) => section.groupName === 'chat')

    await act(async () => {
      await result.current.sections.onDeleteModels(chatSection?.items.map((item) => item.model) ?? [])
    })

    expect(deleteModelsMock).toHaveBeenCalledTimes(1)
    expect(deleteModelsMock).toHaveBeenCalledWith(['openai::chat-beta'])

    act(() => {
      result.current.header.setSearchText('')
    })

    await waitFor(() => {
      expect(result.current.header.modelCount).toBe(2)
    })
    expect(
      result.current.sections.enabledSections.flatMap((section) => section.items).map((item) => item.model.id)
    ).toEqual(['openai::chat-alpha', 'openai::vision-gamma'])
  })

  it('rolls back all group models when the batch delete fails', async () => {
    const error = new Error('delete group failed')
    const groupedModels = [
      {
        id: 'openai::chat-alpha',
        name: 'Alpha',
        group: 'chat',
        capabilities: ['reasoning'],
        isEnabled: true,
        providerId: 'openai'
      },
      {
        id: 'openai::chat-beta',
        name: 'Beta',
        group: 'chat',
        capabilities: ['embedding'],
        isEnabled: true,
        providerId: 'openai'
      }
    ] as any

    deleteModelsMock.mockRejectedValueOnce(error)
    refetchModelsMock.mockResolvedValueOnce(groupedModels)
    useModelsMock.mockReturnValue({ models: groupedModels, isLoading: false, refetch: refetchModelsMock })

    const { result } = renderHook(() => useProviderModelList({ providerId: 'openai' }))

    await act(async () => {
      await expect(result.current.sections.onDeleteModels(groupedModels)).rejects.toThrow('delete group failed')
    })

    expect(deleteModelsMock).toHaveBeenCalledWith(['openai::chat-alpha', 'openai::chat-beta'])
    expect(deleteModelMock).not.toHaveBeenCalled()
    expect(refetchModelsMock).toHaveBeenCalledOnce()
    expect(result.current.header.modelCount).toBe(2)
    expect(
      result.current.sections.enabledSections.flatMap((section) => section.items).map((item) => item.model.id)
    ).toEqual(['openai::chat-alpha', 'openai::chat-beta'])
  })
})
