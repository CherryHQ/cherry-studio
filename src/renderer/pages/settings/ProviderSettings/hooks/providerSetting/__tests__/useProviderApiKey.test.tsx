import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { toast } from '@renderer/services/toast'

import { useProviderApiKey } from '../useProviderApiKey'

const updateApiKeysMock = vi.fn().mockResolvedValue(undefined)
const useProviderMock = vi.fn()
const useProviderApiKeysMock = vi.fn()
const useProviderMutationsMock = vi.fn()

let apiKeysData:
  | {
      keys: Array<{ id: string; key: string; isEnabled: boolean; label?: string }>
    }
  | undefined

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: (...args: any[]) => useProviderMock(...args),
  useProviderApiKeys: (...args: any[]) => useProviderApiKeysMock(...args),
  useProviderMutations: (...args: any[]) => useProviderMutationsMock(...args)
}))

describe('useProviderApiKey', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    apiKeysData = {
      keys: []
    }
    useProviderMock.mockReturnValue({
      provider: { id: 'openai', isEnabled: true }
    })
    useProviderApiKeysMock.mockImplementation(() => ({
      data: { keys: apiKeysData?.keys.map(({ key, ...item }) => ({ ...item, hasKey: true, maskedKey: key })) }
    }))
    useProviderMutationsMock.mockReturnValue({
      updateApiKeys: updateApiKeysMock
    })
  })

  it.each([false, true])('acknowledges only the submitted draft (edited=%s)', async (edited) => {
    const pending = Promise.withResolvers<void>()
    updateApiKeysMock.mockReturnValueOnce(pending.promise)
    const { result, rerender } = renderHook(() => useProviderApiKey('openai'))
    act(() => result.current.setInputApiKey('sk-original'))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
    })
    if (edited) act(() => result.current.setInputApiKey('sk-new'))
    apiKeysData = { keys: [{ id: 'one', key: '••••••••', isEnabled: true }] }
    rerender()
    expect(result.current.hasPendingSync).toBe(true)
    await act(async () => {
      pending.resolve()
      await pending.promise
    })
    expect(result.current.inputApiKey).toBe(edited ? 'sk-new' : '')
    expect(result.current.hasPendingSync).toBe(edited)
  })

  it('preserves disabled keys and labels when inline edits update enabled keys', async () => {
    apiKeysData = {
      keys: [
        { id: 'k1', key: '••••••••1111', isEnabled: true, label: 'Primary' },
        { id: 'k2', key: '••••••••2222', isEnabled: false, label: 'Backup' }
      ]
    }

    const { result } = renderHook(() => useProviderApiKey('openai'))

    act(() => {
      result.current.setInputApiKey('sk-updated')
    })

    await act(async () => {
      vi.runAllTimers()
    })

    expect(updateApiKeysMock).toHaveBeenCalledTimes(1)
    expect(updateApiKeysMock.mock.calls[0][0]).toEqual([
      { id: 'k1', key: 'sk-updated', isEnabled: true, label: 'Primary' },
      { id: 'k2', key: '••••••••2222', isEnabled: false, label: 'Backup' }
    ])
  })

  it('preserves other enabled rotation keys when inline editing replaces the primary key', async () => {
    apiKeysData = {
      keys: [
        { id: 'k1', key: '••••••••1111', isEnabled: true, label: 'Primary' },
        { id: 'k2', key: '••••••••2222', isEnabled: true, label: 'Secondary' },
        { id: 'k3', key: '••••••••3333', isEnabled: false, label: 'Disabled' }
      ]
    }

    const { result } = renderHook(() => useProviderApiKey('openai'))

    act(() => {
      result.current.setInputApiKey('sk-replacement')
    })

    await act(async () => {
      vi.runAllTimers()
    })

    expect(updateApiKeysMock).toHaveBeenCalledTimes(1)
    expect(updateApiKeysMock.mock.calls[0][0]).toEqual([
      { id: 'k1', key: 'sk-replacement', isEnabled: true, label: 'Primary' },
      { id: 'k2', key: '••••••••2222', isEnabled: true, label: 'Secondary' },
      { id: 'k3', key: '••••••••3333', isEnabled: false, label: 'Disabled' }
    ])
  })

  it('filters blank and duplicate inline keys before persisting', async () => {
    apiKeysData = {
      keys: [{ id: 'k1', key: '••••••••3333', isEnabled: true, label: 'Primary' }]
    }

    const { result } = renderHook(() => useProviderApiKey('openai'))

    act(() => {
      result.current.setInputApiKey(' sk-next ,, sk-next ,   ')
    })

    await act(async () => {
      vi.runAllTimers()
    })

    expect(updateApiKeysMock).toHaveBeenCalledTimes(1)
    expect(updateApiKeysMock.mock.calls[0][0]).toEqual([
      { id: 'k1', key: 'sk-next', isEnabled: true, label: 'Primary' }
    ])
  })

  it('reports autosave failures without clearing pending sync state', async () => {
    updateApiKeysMock.mockRejectedValueOnce(new Error('network down'))
    const { result } = renderHook(() => useProviderApiKey('openai'))

    act(() => {
      result.current.setInputApiKey('sk-failing')
    })

    await act(async () => {
      vi.runAllTimers()
      await Promise.resolve()
    })

    expect(toast.error).toHaveBeenCalled()
    expect(result.current.inputApiKey).toBe('sk-failing')
    expect(result.current.hasPendingSync).toBe(true)
  })

  it('does not persist API keys that cannot be used in HTTP headers', async () => {
    const { result } = renderHook(() => useProviderApiKey('openai'))

    act(() => {
      result.current.setInputApiKey('sk-密钥')
    })

    await act(async () => {
      vi.runAllTimers()
      await Promise.resolve()
    })

    expect(updateApiKeysMock).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalled()
    expect(result.current.hasPendingSync).toBe(true)
  })

  it('commits the current input immediately when requested', async () => {
    const { result } = renderHook(() => useProviderApiKey('openai'))

    act(() => {
      result.current.setInputApiKey('sk-now')
    })

    await act(async () => {
      await result.current.commitInputApiKeyNow()
    })

    expect(updateApiKeysMock).toHaveBeenCalledWith([{ id: expect.any(String), key: 'sk-now', isEnabled: true }])
  })

  it('retains the saved key when the edit is blank', async () => {
    apiKeysData = { keys: [{ id: 'one', key: '••••••••', isEnabled: true }] }
    const { result } = renderHook(() => useProviderApiKey('openai'))
    act(() => result.current.setInputApiKey('  '))
    await act(async () => result.current.commitInputApiKeyNow())
    expect(updateApiKeysMock).not.toHaveBeenCalled()
  })
  it('reports immediate commit failures without clearing pending sync state', async () => {
    updateApiKeysMock.mockRejectedValueOnce(new Error('network down'))
    const { result } = renderHook(() => useProviderApiKey('openai'))

    act(() => {
      result.current.setInputApiKey('sk-failing-now')
    })

    await act(async () => {
      await expect(result.current.commitInputApiKeyNow()).rejects.toThrow('network down')
    })

    expect(toast.error).toHaveBeenCalled()
    expect(result.current.inputApiKey).toBe('sk-failing-now')
    expect(result.current.hasPendingSync).toBe(true)
  })

  it('keeps api key input local to each store', () => {
    const first = renderHook(() => useProviderApiKey('openai'))
    const second = renderHook(() => useProviderApiKey('openai'))

    act(() => {
      first.result.current.setInputApiKey('sk-shared')
    })

    expect(second.result.current.inputApiKey).toBe('')
  })
})
