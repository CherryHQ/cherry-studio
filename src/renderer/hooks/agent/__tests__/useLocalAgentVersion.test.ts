import { MockCacheUtils } from '@test-mocks/renderer/CacheService'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { cacheService } from '@data/CacheService'
import { ipcApi, useIpcOn } from '@renderer/ipc'

import { useLocalAgentVersion } from '../useLocalAgentVersion'

vi.unmock('@data/hooks/useCache')
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() }, useIpcOn: vi.fn() }))

const installed = { current: '1.0.0', canUpgrade: false }
const available = { ...installed, latest: '2.0.0', canUpgrade: true }
const miseInstalled = { current: '0.2.2-rc.5', canUpgrade: false }
const miseAvailable = { ...miseInstalled, latest: '0.2.2-rc.6' }

beforeEach(() => {
  MockCacheUtils.resetMocks()
  vi.mocked(ipcApi.request).mockReset()
  vi.mocked(useIpcOn).mockClear()
})

afterEach(() => vi.restoreAllMocks())

it('shows cached upgrades immediately on remount without hiding them during a background version check', async () => {
  vi.mocked(ipcApi.request).mockResolvedValueOnce(installed).mockResolvedValueOnce(available)
  const initial = renderHook(() => useLocalAgentVersion('kilo', '/bin/kilo'))
  await waitFor(() => expect(initial.result.current).toMatchObject(available))
  initial.unmount()

  let finish!: (value: typeof available) => void
  vi.mocked(ipcApi.request)
    .mockResolvedValueOnce(installed)
    .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
  const next = renderHook(() => useLocalAgentVersion('kilo', '/bin/kilo'))
  expect(next.result.current).toMatchObject(available)
  await waitFor(() => expect(finish).toBeDefined())
  expect(next.result.current).toMatchObject(available)
  await act(async () => finish({ ...available, latest: '3.0.0' }))
  expect(next.result.current).toMatchObject({ latest: '3.0.0', canUpgrade: true })
  next.unmount()

  vi.mocked(ipcApi.request).mockRejectedValueOnce(new Error('offline'))
  const offline = renderHook(() => useLocalAgentVersion('kilo', '/bin/kilo'))
  await act(async () => {})
  expect(offline.result.current).toMatchObject({ latest: '3.0.0', canUpgrade: true })
})

it('clears an obsolete upgrade when installation changes, before the new latest-version request completes', async () => {
  vi.mocked(ipcApi.request).mockResolvedValueOnce(installed).mockResolvedValueOnce(available)
  const { result } = renderHook(() => useLocalAgentVersion('kilo', '/bin/kilo'))
  await waitFor(() => expect(result.current).toMatchObject(available))

  let finish!: (value: typeof installed) => void
  vi.mocked(ipcApi.request)
    .mockResolvedValueOnce({ current: '2.0.0', canUpgrade: false })
    .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
  act(() => {
    const listener = vi.mocked(useIpcOn).mock.calls.at(-1)![1]
    listener({})
  })
  await waitFor(() => expect(result.current).toMatchObject({ current: '2.0.0', canUpgrade: false }))
  expect(result.current?.latest).toBeUndefined()
  await act(async () => finish({ current: '2.0.0', canUpgrade: false }))
  expect(result.current).toMatchObject({ current: '2.0.0', canUpgrade: false })
})

it('hides a cached passive DSH update offline and checks for it again when online', async () => {
  const request = vi.mocked(ipcApi.request)
  request.mockResolvedValueOnce(miseInstalled).mockResolvedValueOnce(miseAvailable)
  const { result } = renderHook(() => useLocalAgentVersion('deepseek-harness', '/legacy/dsh'))
  await waitFor(() => expect(result.current).toMatchObject(miseAvailable))

  request.mockClear().mockResolvedValueOnce(miseInstalled)
  await act(async () => cacheService.setShared('network.online', false))
  expect(result.current).toMatchObject({ ...miseInstalled, path: '/legacy/dsh', latest: undefined })
  expect(request).toHaveBeenCalledWith('ai.local_agents.version', { presetId: 'deepseek-harness', latest: false })
  expect(request).not.toHaveBeenCalledWith('ai.local_agents.version', { presetId: 'deepseek-harness', latest: true })

  request.mockResolvedValueOnce(miseInstalled).mockResolvedValueOnce(miseAvailable)
  await act(async () => cacheService.setShared('network.online', true))
  expect(request).toHaveBeenCalledWith('ai.local_agents.version', { presetId: 'deepseek-harness', latest: true })
  expect(result.current).toMatchObject(miseAvailable)
})

it('hides a passive DSH update on browser disconnect and checks again on reconnect', async () => {
  const browserOnline = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
  cacheService.setShared('network.online', true)
  const request = vi.mocked(ipcApi.request)
  request.mockResolvedValueOnce(miseInstalled).mockResolvedValueOnce(miseAvailable)
  const { result } = renderHook(() => useLocalAgentVersion('deepseek-harness', '/legacy/dsh'))
  await waitFor(() => expect(result.current).toMatchObject(miseAvailable))

  request.mockClear().mockResolvedValueOnce(miseInstalled)
  act(() => {
    browserOnline.mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
  })
  expect(result.current).toMatchObject({ ...miseInstalled, path: '/legacy/dsh', latest: undefined })
  await act(async () => {})
  expect(request).not.toHaveBeenCalledWith('ai.local_agents.version', { presetId: 'deepseek-harness', latest: true })

  const refreshed = { ...miseAvailable, latest: '0.2.2-rc.7' }
  request.mockResolvedValueOnce(miseInstalled).mockResolvedValueOnce(refreshed)
  act(() => {
    browserOnline.mockReturnValue(true)
    window.dispatchEvent(new Event('online'))
  })
  await waitFor(() => expect(result.current).toMatchObject(refreshed))
  expect(request).toHaveBeenCalledWith('ai.local_agents.version', { presetId: 'deepseek-harness', latest: true })
})

it('keeps a cached system CLI upgrade on browser disconnect', async () => {
  const browserOnline = vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
  const request = vi.mocked(ipcApi.request)
  request.mockResolvedValueOnce(installed).mockResolvedValueOnce(available)
  const { result } = renderHook(() => useLocalAgentVersion('kilo', '/bin/kilo'))
  await waitFor(() => expect(result.current).toMatchObject(available))

  request.mockResolvedValueOnce(installed)
  await act(async () => {
    browserOnline.mockReturnValue(false)
    window.dispatchEvent(new Event('offline'))
  })
  expect(result.current).toMatchObject(available)
})

it.each(['current-only', 'rejected'])('clears a cached passive update after a %s online refresh', async (outcome) => {
  const request = vi.mocked(ipcApi.request)
  request.mockResolvedValueOnce(miseInstalled).mockResolvedValueOnce(miseAvailable)
  const { result } = renderHook(() => useLocalAgentVersion('deepseek-harness', '/legacy/dsh'))
  await waitFor(() => expect(result.current).toMatchObject(miseAvailable))

  request.mockResolvedValueOnce(miseInstalled)
  if (outcome === 'rejected') request.mockRejectedValueOnce(new Error('Registry unavailable'))
  else request.mockResolvedValueOnce(miseInstalled)
  act(() => vi.mocked(useIpcOn).mock.calls.at(-1)![1]({}))

  await waitFor(() => expect(result.current).toEqual({ ...miseInstalled, path: '/legacy/dsh' }))
})

it('separates executable paths and ignores a late response from the previous installation', async () => {
  let finishOld!: (value: typeof available) => void
  vi.mocked(ipcApi.request)
    .mockResolvedValueOnce(installed)
    .mockImplementationOnce(() => new Promise((resolve) => (finishOld = resolve)))
  const { result, rerender } = renderHook(({ path }) => useLocalAgentVersion('kilo', path), {
    initialProps: { path: '/old/kilo' }
  })
  await waitFor(() => expect(finishOld).toBeDefined())

  vi.mocked(ipcApi.request)
    .mockResolvedValueOnce({ current: '3.0.0', canUpgrade: false })
    .mockResolvedValueOnce({ current: '3.0.0', latest: '3.0.0', canUpgrade: false })
  rerender({ path: '/new/kilo' })
  expect(result.current).toBeUndefined()
  await waitFor(() => expect(result.current?.latest).toBe('3.0.0'))
  await act(async () => finishOld(available))
  expect(result.current).toMatchObject({ current: '3.0.0', canUpgrade: false })
})
