import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { preferenceService } from '@data/PreferenceService'
import { useApiGatewayProvider } from '@renderer/hooks/useApiGatewayProvider'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import type { ApiGatewayRuntimeAddress } from '@shared/types/apiGateway'

const mocks = vi.hoisted(() => ({
  apiGatewayConfig: { host: '127.0.0.1', port: 23333, apiKey: 'cs-sk-old', enabled: false },
  apiGatewayRunning: false,
  apiGatewayEndpoint: null as ApiGatewayRuntimeAddress | null,
  getApiGatewayRuntimeAddress: vi.fn<() => Promise<ApiGatewayRuntimeAddress | null>>(),
  startApiGateway: vi.fn<() => Promise<ApiGatewayRuntimeAddress | null>>()
}))

vi.mock('@renderer/hooks/useApiGateway', () => ({
  useApiGateway: () => ({
    apiGatewayConfig: mocks.apiGatewayConfig,
    apiGatewayRunning: mocks.apiGatewayRunning,
    apiGatewayEndpoint: mocks.apiGatewayEndpoint,
    getApiGatewayRuntimeAddress: mocks.getApiGatewayRuntimeAddress,
    startApiGateway: mocks.startApiGateway
  })
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

describe('useApiGatewayProvider gateway lifecycle', () => {
  beforeEach(() => {
    mocks.apiGatewayConfig = { host: '127.0.0.1', port: 23333, apiKey: 'cs-sk-old', enabled: false }
    mocks.apiGatewayRunning = false
    mocks.apiGatewayEndpoint = null
    mocks.getApiGatewayRuntimeAddress.mockReset()
    mocks.startApiGateway.mockReset()
    vi.mocked(preferenceService.get).mockReset()
    vi.stubGlobal('api', { preference: { get: vi.fn() } })
  })

  afterEach(() => vi.unstubAllGlobals())

  it('rejects when a non-running gateway fails to start', async () => {
    mocks.startApiGateway.mockResolvedValue(null)
    const { result } = renderHook(() => useApiGatewayProvider())
    await expect(result.current!.ensureRunning()).rejects.toThrow('Unified Gateway failed to start')
  })

  it('uses the bound runtime address instead of a stale cached preference after startup', async () => {
    mocks.apiGatewayRunning = false
    mocks.startApiGateway.mockResolvedValue({ host: '127.0.0.1', port: 24444 })
    vi.mocked(preferenceService.get).mockResolvedValueOnce('127.0.0.1').mockResolvedValueOnce(23333)

    const { result } = renderHook(() => useApiGatewayProvider())

    let provider: Provider | undefined
    await act(async () => {
      provider = await result.current!.ensureRunning()
    })
    expect(provider!.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl).toBe('http://127.0.0.1:24444')
    expect(preferenceService.get).not.toHaveBeenCalled()
  })

  it('updates the exposed provider to the bound runtime address after startup', async () => {
    mocks.apiGatewayRunning = false
    mocks.startApiGateway.mockResolvedValue({ host: '127.0.0.1', port: 24444 })
    const { result } = renderHook(() => useApiGatewayProvider())

    expect(result.current!.provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl).toBe(
      'http://127.0.0.1:23333'
    )
    await act(async () => {
      await result.current!.ensureRunning()
    })

    expect(result.current!.provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl).toBe(
      'http://127.0.0.1:24444'
    )
  })

  it('queries the bound address without restarting a running gateway', async () => {
    mocks.apiGatewayRunning = true
    mocks.apiGatewayConfig = { host: '127.0.0.1', port: 23333, apiKey: 'cs-sk-live', enabled: true }
    mocks.getApiGatewayRuntimeAddress.mockResolvedValue({ host: '127.0.0.1', port: 24444 })

    const { result } = renderHook(() => useApiGatewayProvider())

    let provider: Provider | undefined
    await act(async () => {
      provider = await result.current!.ensureRunning()
    })
    expect(provider!.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl).toBe('http://127.0.0.1:24444')
    expect(mocks.getApiGatewayRuntimeAddress).toHaveBeenCalledOnce()
    expect(mocks.startApiGateway).not.toHaveBeenCalled()
    expect(preferenceService.get).not.toHaveBeenCalled()
  })

  it('updates to the bound address when another consumer starts the gateway', async () => {
    mocks.getApiGatewayRuntimeAddress.mockResolvedValue({ host: '127.0.0.1', port: 24444 })
    const { result, rerender } = renderHook(() => useApiGatewayProvider())

    expect(result.current!.provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl).toBe(
      'http://127.0.0.1:23333'
    )

    mocks.apiGatewayRunning = true
    rerender()

    await waitFor(() =>
      expect(result.current!.provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES]?.baseUrl).toBe(
        'http://127.0.0.1:24444'
      )
    )
  })

  it.each([null, 'cs-sk-old'])(
    'reads the persisted key even when the renderer cache contains %s',
    async (cachedKey) => {
      vi.mocked(preferenceService.get).mockResolvedValue(cachedKey)
      vi.mocked(window.api.preference.get)
        .mockResolvedValueOnce('cs-sk-generated')
        .mockResolvedValueOnce('cs-sk-rotated')
      const { result } = renderHook(() => useApiGatewayProvider())

      await expect(result.current!.getApiKey()).resolves.toBe('cs-sk-generated')
      await expect(result.current!.getApiKey()).resolves.toBe('cs-sk-rotated')
    }
  )

  it('rejects a missing persisted key rather than using the old displayed key', async () => {
    vi.mocked(window.api.preference.get).mockResolvedValue(null)
    const { result } = renderHook(() => useApiGatewayProvider())
    await expect(result.current!.getApiKey()).rejects.toThrow('Unified Gateway did not provide a key')
  })

  it('propagates a failed persisted read rather than falling back to the renderer cache', async () => {
    vi.mocked(preferenceService.get).mockResolvedValue('cs-sk-old')
    vi.mocked(window.api.preference.get).mockRejectedValue(new Error('IPC unavailable'))
    const { result } = renderHook(() => useApiGatewayProvider())
    await expect(result.current!.getApiKey()).rejects.toThrow('IPC unavailable')
  })
})
