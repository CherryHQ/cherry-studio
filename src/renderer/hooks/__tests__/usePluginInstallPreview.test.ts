import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import type { PluginInstallPreview } from '@shared/ipc/schemas/plugin'

import { usePluginInstallPreview } from '../usePluginInstallPreview'

vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() } }))

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

const preview = (previewId: string) => ({ previewId, isUpgrade: false }) as PluginInstallPreview

describe('usePluginInstallPreview', () => {
  beforeEach(() => {
    vi.mocked(ipcApi.request).mockReset().mockResolvedValue(undefined)
  })

  it('cancels the loading preview by the id it handed the request when discarded', async () => {
    const pending = deferred<PluginInstallPreview>()
    const { result } = renderHook(() => usePluginInstallPreview())
    let loaded!: Promise<PluginInstallPreview | null>
    let requestedId = ''
    act(() => {
      loaded = result.current.load((previewId) => {
        requestedId = previewId
        return pending.promise
      })
    })
    expect(result.current.loading).toBe(true)

    act(() => result.current.discard())
    expect(result.current.loading).toBe(false)
    expect(requestedId).not.toBe('')
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.cancel', { previewId: requestedId })
    await act(async () => pending.reject(new Error('Install preview was cancelled')))

    await expect(loaded).resolves.toBeNull()
  })

  it('cancels the loading preview on unmount', () => {
    const { result, unmount } = renderHook(() => usePluginInstallPreview())
    let requestedId = ''
    act(() => {
      void result.current.load((previewId) => {
        requestedId = previewId
        return deferred<PluginInstallPreview>().promise
      })
    })

    unmount()
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.cancel', { previewId: requestedId })
  })

  it('releases a preview that settles after discard instead of showing it', async () => {
    const pending = deferred<PluginInstallPreview>()
    const { result } = renderHook(() => usePluginInstallPreview())
    let loaded!: Promise<PluginInstallPreview | null>
    act(() => {
      loaded = result.current.load(() => pending.promise)
    })

    act(() => result.current.discard())
    await act(async () => pending.resolve(preview('late')))

    await expect(loaded).resolves.toBeNull()
    expect(result.current.preview).toBeNull()
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'late' })
  })

  it('drops the error of a request that was discarded', async () => {
    const pending = deferred<PluginInstallPreview>()
    const { result } = renderHook(() => usePluginInstallPreview())
    let loaded!: Promise<PluginInstallPreview | null>
    act(() => {
      loaded = result.current.load(() => pending.promise)
    })

    act(() => result.current.discard())
    await act(async () => pending.reject(new Error('clone failed')))

    await expect(loaded).resolves.toBeNull()
  })

  it('releases the held preview on unmount but not one consumed by confirm', async () => {
    const first = renderHook(() => usePluginInstallPreview())
    await act(async () => {
      await first.result.current.load(async () => preview('held'))
    })
    expect(first.result.current.preview?.previewId).toBe('held')
    first.unmount()
    expect(ipcApi.request).toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'held' })

    const second = renderHook(() => usePluginInstallPreview())
    await act(async () => {
      await second.result.current.load(async () => preview('confirmed'))
    })
    act(() => second.result.current.consume())
    second.unmount()
    expect(ipcApi.request).not.toHaveBeenCalledWith('plugin.install.cancel', { previewId: 'confirmed' })
  })
})
