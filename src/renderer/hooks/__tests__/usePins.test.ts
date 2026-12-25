import { MockDataApiUtils } from '@test-mocks/renderer/DataApiService'
import { MockUseDataApiUtils, mockUseMutation, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Pin } from '@shared/data/types/pin'

import { usePins } from '../usePins'

const ASSISTANT_PIN: Pin = {
  id: '11111111-1111-4111-8111-111111111111',
  entityType: 'assistant',
  entityId: '22222222-2222-4222-8222-222222222222',
  orderKey: 'a0',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const MODEL_PIN_A: Pin = {
  id: '33333333-3333-4333-8333-333333333333',
  entityType: 'model',
  entityId: 'openai::gpt-4',
  orderKey: 'a0',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

const MODEL_PIN_B: Pin = {
  id: '44444444-4444-4444-8444-444444444444',
  entityType: 'model',
  entityId: 'anthropic::claude-3-opus',
  orderKey: 'a1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

function wirePins(pins: Pin[], options: { isLoading?: boolean; isRefreshing?: boolean; error?: Error } = {}) {
  const refetch = vi.fn()
  mockUseQuery.mockImplementation((path: string, queryOptions?: { enabled?: boolean }) => {
    if (path === '/pins') {
      return {
        data: queryOptions?.enabled === false ? undefined : pins,
        isLoading: options.isLoading ?? false,
        isRefreshing: options.isRefreshing ?? false,
        error: options.error,
        refetch,
        mutate: vi.fn()
      }
    }

    return {
      data: undefined,
      isLoading: false,
      isRefreshing: false,
      error: undefined,
      refetch: vi.fn().mockResolvedValue(undefined),
      mutate: vi.fn()
    }
  })

  return refetch
}

function wireMutations(overrides?: {
  postTrigger?: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  deleteTrigger?: ReturnType<typeof vi.fn<(...args: any[]) => any>>
  postError?: Error
  deleteError?: Error
  isCreating?: boolean
  isDeleting?: boolean
  isReordering?: boolean
  reorderError?: Error
}) {
  const patchTrigger = vi.fn()
  const postTrigger = overrides?.postTrigger ?? vi.fn(async () => MODEL_PIN_A)
  const deleteTrigger = overrides?.deleteTrigger ?? vi.fn(async () => undefined)

  mockUseMutation.mockImplementation((method: string, path: string, options?: { refresh?: unknown }) => {
    if (method === 'PATCH' && path === '/pins/:id/order') {
      expect(options?.refresh).toEqual(['/pins'])
      return { trigger: patchTrigger, isLoading: overrides?.isReordering ?? false, error: overrides?.reorderError }
    }
    if (method === 'POST' && path === '/pins') {
      expect(options?.refresh).toEqual(['/pins'])
      return {
        trigger: postTrigger,
        isLoading: overrides?.isCreating ?? false,
        error: overrides?.postError
      }
    }
    if (method === 'DELETE' && path === '/pins/:id') {
      expect(options?.refresh).toEqual(['/pins'])
      return {
        trigger: deleteTrigger,
        isLoading: overrides?.isDeleting ?? false,
        error: overrides?.deleteError
      }
    }
    return { trigger: vi.fn(), isLoading: false, error: undefined }
  })

  return { postTrigger, deleteTrigger, patchTrigger }
}

describe('usePins', () => {
  beforeEach(() => {
    MockUseDataApiUtils.resetMocks()
    MockDataApiUtils.resetMocks()
  })

  it('patches only known model pins by row id and keeps the relative pin anchor', async () => {
    wirePins([MODEL_PIN_A, MODEL_PIN_B])
    const { patchTrigger } = wireMutations()
    const { result, rerender } = renderHook((enabled: boolean) => usePins('model', { enabled }), { initialProps: true })
    const anchor = { after: MODEL_PIN_B.id }
    await result.current.reorderPin('unknown', anchor)
    await result.current.reorderPin(MODEL_PIN_A.entityId, anchor)
    rerender(false)
    await result.current.reorderPin(MODEL_PIN_A.entityId, anchor)
    expect(patchTrigger).toHaveBeenCalledExactlyOnceWith({ params: { id: MODEL_PIN_A.id }, body: anchor })
  })

  it('blocks unpin while reordering and exposes reorder errors', async () => {
    wirePins([MODEL_PIN_A])
    const { deleteTrigger } = wireMutations({ isReordering: true })
    const { result, rerender } = renderHook(() => usePins('model'))
    await result.current.togglePin(MODEL_PIN_A.entityId)
    expect(deleteTrigger).not.toHaveBeenCalled()
    expect(result.current.isMutating).toBe(true)
    const reorderError = new Error('write failed')
    wireMutations({ reorderError })
    rerender()
    expect(result.current.error).toBe(reorderError)
    expect(result.current.isMutating).toBe(false)
  })

  it('refetches mounted pins when another window changes pin data', () => {
    const refetch = wirePins([MODEL_PIN_A])
    wireMutations()
    renderHook(() => usePins('model'))

    act(() => {
      MockUseDataApiUtils.emitDataChange([{ endpoint: '/pins', kind: 'membership' }])
    })

    expect(refetch).toHaveBeenCalledTimes(1)
  })

  it('disables the /pins query, subscription, and toggle when enabled is false', async () => {
    const consoleDebugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    wirePins([MODEL_PIN_A])
    const { postTrigger, deleteTrigger } = wireMutations()

    const { result } = renderHook(() => usePins('model', { enabled: false }))
    expect(MockDataApiUtils.getCurrentState().dataChangeListeners.has('/pins')).toBe(false)
    expect(result.current.pinnedIds).toEqual([])

    await act(async () => {
      await result.current.togglePin('openai::gpt-4')
    })

    expect(postTrigger).not.toHaveBeenCalled()
    expect(deleteTrigger).not.toHaveBeenCalled()
    consoleDebugSpy.mockRestore()
  })

  it('narrows returned pins to the requested entityType and preserves API order', () => {
    wirePins([ASSISTANT_PIN, MODEL_PIN_B, MODEL_PIN_A])
    wireMutations()

    const { result } = renderHook(() => usePins('model'))

    expect(result.current.pinnedIds).toEqual(['anthropic::claude-3-opus', 'openai::gpt-4'])
  })

  it('creates a pin with the configured entityType literal in the POST body', async () => {
    wirePins([])
    const { postTrigger } = wireMutations()

    const { result } = renderHook(() => usePins('model'))

    await act(async () => {
      await result.current.togglePin('anthropic::claude-3-opus')
    })

    expect(postTrigger).toHaveBeenCalledWith({
      body: { entityType: 'model', entityId: 'anthropic::claude-3-opus' }
    })
  })

  it('unpins an existing entity through DELETE /pins/:id with the pin row id', async () => {
    wirePins([MODEL_PIN_A, MODEL_PIN_B])
    const { deleteTrigger } = wireMutations()

    const { result } = renderHook(() => usePins('model'))

    await act(async () => {
      await result.current.togglePin('openai::gpt-4')
    })

    expect(deleteTrigger).toHaveBeenCalledWith({ params: { id: MODEL_PIN_A.id } })
  })

  it('blocks toggling while a background refresh is running to avoid stale-snapshot races', async () => {
    const consoleDebugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    wirePins([], { isRefreshing: true })
    const { postTrigger, deleteTrigger } = wireMutations()

    const { result } = renderHook(() => usePins('model'))

    await act(async () => {
      await result.current.togglePin('openai::gpt-4')
    })

    expect(postTrigger).not.toHaveBeenCalled()
    expect(deleteTrigger).not.toHaveBeenCalled()
    expect(result.current.isRefreshing).toBe(true)
    consoleDebugSpy.mockRestore()
  })

  it('rejects mutation errors so callers can log and show feedback', async () => {
    wirePins([])
    const postTrigger = vi.fn(async () => {
      throw new Error('backend down')
    })
    wireMutations({ postTrigger })

    const { result } = renderHook(() => usePins('model'))

    await expect(result.current.togglePin('openai::gpt-4')).rejects.toThrow('backend down')
  })

  it('surfaces query and mutation loading/error states separately', () => {
    const queryError = new Error('query failed')
    wirePins([], { isLoading: true, isRefreshing: true, error: queryError })
    wireMutations({ isCreating: true, postError: new Error('create failed') })

    const { result } = renderHook(() => usePins('model'))

    expect(result.current.isLoading).toBe(true)
    expect(result.current.isRefreshing).toBe(true)
    expect(result.current.isMutating).toBe(true)
    expect(result.current.error).toBe(queryError)
  })
})
