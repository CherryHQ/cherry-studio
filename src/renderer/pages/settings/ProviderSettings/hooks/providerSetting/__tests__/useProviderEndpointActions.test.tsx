import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ConfirmActionPopup, { type ConfirmActionParams } from '@renderer/components/popups/ConfirmActionPopup'
import { toast } from '@renderer/services/toast'
import { DataApiErrorFactory } from '@shared/data/api/errors'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { useProviderEndpointActions } from '../useProviderEndpointActions'
import { useProviderEndpoints } from '../useProviderEndpoints'

const { getProviderMock } = vi.hoisted(() => ({ getProviderMock: vi.fn() }))

vi.mock('@data/DataApiService', async (importOriginal) => ({
  // oxlint-disable-next-line typescript/consistent-type-imports -- Keep the required importOriginal mock shape.
  ...(await importOriginal<typeof import('@data/DataApiService')>()),
  dataApiService: { get: getProviderMock }
}))

const showMock = vi.mocked(ConfirmActionPopup.show)
const patchProviderMock = vi.fn().mockResolvedValue(undefined)
const setApiHostMock = vi.fn()
const setAnthropicApiHostMock = vi.fn()

async function flushEndpointAction() {
  await Promise.resolve()
  await Promise.resolve()
}

function useDraftEndpointActions(provider: Provider | undefined, defaultApiHost = 'https://api.openai.com') {
  const endpoints = useProviderEndpoints(provider)
  const actions = useProviderEndpointActions({
    ...endpoints,
    provider,
    defaultApiHost,
    patchProvider: patchProviderMock
  })
  return { ...endpoints, ...actions }
}

function holdConfirmation() {
  let params!: ConfirmActionParams
  let settle!: (approved: boolean) => void
  const pending = new Promise<boolean>((resolve) => {
    settle = resolve
  })
  showMock.mockImplementation((nextParams) => {
    params = nextParams
    return pending
  })
  return {
    get params() {
      return params
    },
    settle
  }
}

vi.mock('react-i18next', () => ({
  initReactI18next: {
    type: '3rdParty',
    init: vi.fn()
  },
  useTranslation: () => ({
    t: (key: string) => key
  })
}))

describe('useProviderEndpointActions', () => {
  const provider = {
    id: 'openai',
    name: 'OpenAI',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://api.openai.com'
      }
    },
    settings: {}
  } as any

  beforeEach(() => {
    vi.clearAllMocks()
    showMock.mockReset()
    getProviderMock.mockReset()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('debounces api host persistence without syncing models', async () => {
    renderHook(() =>
      useProviderEndpointActions({
        provider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://proxy.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    await act(async () => {
      vi.advanceTimersByTime(149)
    })
    expect(patchProviderMock).not.toHaveBeenCalled()

    await act(async () => {
      vi.advanceTimersByTime(1)
      await Promise.resolve()
    })

    expect(patchProviderMock).toHaveBeenCalledWith({
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://proxy.example.com'
        }
      }
    })
  })

  it('flushes host persistence on blur without syncing models', async () => {
    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://proxy.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    await act(async () => {
      await result.current.commitApiHost()
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)
  })

  it('does not patch the same host twice when blur happens after the debounced save', async () => {
    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://proxy.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    await act(async () => {
      vi.runAllTimers()
      await Promise.resolve()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      await result.current.commitApiHost()
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)
  })

  it.each(['https://example .com/v1', 'https://exam\tple.test/v1', 'https:////exam\tple.test/v1'])(
    'skips autosave and restores the saved host on blur for %j',
    async (input) => {
      const { result } = renderHook(() => useDraftEndpointActions(provider))
      act(() => result.current.setApiHost(input))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150)
        await result.current.commitApiHost()
      })

      expect(result.current.apiHost).toBe('https://api.openai.com')
      expect(toast.error).toHaveBeenCalledWith('settings.provider.api_host_no_valid')
      expect(patchProviderMock).not.toHaveBeenCalled()
    }
  )

  it('preserves a claimed autosave host when an invalid blur reverts the field', async () => {
    let resolveFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
    patchProviderMock.mockImplementationOnce(() => firstGate)
    getProviderMock.mockResolvedValue({
      ...provider,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://b.example.com' }
      }
    })

    const { result } = renderHook(() => useDraftEndpointActions(provider))

    act(() => {
      result.current.setApiHost('https://b.example.com')
    })
    await act(async () => {
      // The debounced autosave starts and claims host B while its PATCH is
      // still in flight; the provider prop still carries the old host A.
      await vi.advanceTimersByTimeAsync(150)
      await flushEndpointAction()
    })
    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.setApiHost('not-a-url')
    })
    await act(async () => {
      await expect(result.current.commitApiHost()).resolves.toBe(false)
      await flushEndpointAction()
    })

    // The invalid edit is discarded in favour of the claimed host B, not the
    // stale prop host A: reverting to A would make the autosave effect treat
    // the revert as a new edit and PATCH A back over the claimed B save.
    expect(result.current.apiHost).toBe('https://b.example.com')
    expect(toast.error).toHaveBeenCalledWith('settings.provider.api_host_no_valid')

    await act(async () => {
      resolveFirst()
      await vi.advanceTimersByTimeAsync(300)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(result.current.apiHost).toBe('https://b.example.com')
  })

  it('preserves a queued autosave host when an invalid blur reverts the field', async () => {
    let resolveFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
    patchProviderMock.mockImplementationOnce(() => firstGate)
    getProviderMock.mockResolvedValue({
      ...provider,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://x.example.com' }
      }
    })

    const { result } = renderHook(() => useDraftEndpointActions(provider))

    act(() => {
      result.current.setApiHost('https://x.example.com')
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
      await flushEndpointAction()
    })
    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.setApiHost('https://b.example.com')
    })
    await act(async () => {
      // B's autosave queues behind the in-flight X save and claims host B.
      await vi.advanceTimersByTimeAsync(150)
      await flushEndpointAction()
    })
    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.setApiHost('not-a-url')
    })
    await act(async () => {
      await expect(result.current.commitApiHost()).resolves.toBe(false)
      await flushEndpointAction()
    })

    expect(result.current.apiHost).toBe('https://b.example.com')

    await act(async () => {
      resolveFirst()
      await vi.advanceTimersByTimeAsync(300)
      await flushEndpointAction()
    })

    // X lands, then the queued B save; no revert patch for the stale prop
    // host is issued behind it.
    expect(patchProviderMock).toHaveBeenCalledTimes(2)
    expect(patchProviderMock).toHaveBeenNthCalledWith(2, {
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://b.example.com' }
      }
    })
    expect(result.current.apiHost).toBe('https://b.example.com')
  })

  it('collapses overlapping commits with the same host into one mutation (#27843/2)', async () => {
    let resolveFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
    patchProviderMock.mockImplementationOnce(() => firstGate)

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://proxy.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    await act(async () => {
      first = result.current.commitApiHost()
      // Second overlapping commit with the same host adopts the in-flight
      // mutation instead of persisting a stale sibling snapshot.
      second = result.current.commitApiHost()
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirst()
      expect(await first).toBe(true)
      expect(await second).toBe(true)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)
  })

  it('rebases an overlapping host save on the fresh row instead of echoing the stale sibling', async () => {
    const PRESET_HOST = 'https://preset.example.com'
    const staleProvider = {
      id: 'cohost',
      name: 'Cohost',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: PRESET_HOST },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: PRESET_HOST }
      },
      settings: {}
    } as any

    let resolveFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
    patchProviderMock.mockImplementationOnce(() => firstGate)
    // Row after the first write lands: the sibling inherits host A.
    getProviderMock.mockResolvedValue({
      ...staleProvider,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example.com' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://a.example.com' }
      }
    })

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider: staleProvider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://b.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: PRESET_HOST,
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: PRESET_HOST,
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    await act(async () => {
      first = result.current.commitApiHost('https://a.example.com')
      await flushEndpointAction()
      // Blur with a corrected host while the autosave is still in flight.
      // The payload must not echo the stale preset sibling from the
      // pre-edit snapshot, or the row would pin it permanently.
      second = result.current.commitApiHost('https://b.example.com')
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirst()
      await expect(first).resolves.toBe(true)
      await expect(second).resolves.toBe(true)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(2)
    expect(patchProviderMock).toHaveBeenNthCalledWith(1, {
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example.com' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: PRESET_HOST }
      }
    })
    // Rebased on the fresh row: sibling A is a stale echo the write-time
    // delta drops, instead of the stale preset P the snapshot carried.
    expect(patchProviderMock).toHaveBeenNthCalledWith(2, {
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://b.example.com' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://a.example.com' }
      }
    })
  })

  it('adopts a pending autosave failure on blur instead of reporting success', async () => {
    patchProviderMock.mockRejectedValueOnce(
      DataApiErrorFactory.validation({ endpointConfigs: ['Host is not allowed'] }, 'This API host is not allowed')
    )

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://proxy.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    await act(async () => {
      first = result.current.commitApiHost()
      // A blur commit for the same host while the first persist is in flight
      // adopts its outcome instead of reporting success before it settles.
      second = result.current.commitApiHost()
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      await expect(first).resolves.toBe(false)
      await expect(second).resolves.toBe(false)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('This API host is not allowed')
  })

  it('serializes three overlapping host saves instead of racing their fresh reads', async () => {
    const PRESET_HOST = 'https://preset.example.com'
    const staleProvider = {
      id: 'cohost',
      name: 'Cohost',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: PRESET_HOST },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: PRESET_HOST }
      },
      settings: {}
    } as any

    const events: string[] = []
    let resolveFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
    const recordPatch = (payload: any) => {
      const host = payload.endpointConfigs[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS].baseUrl as string
      events.push(`patch:${host}`)
      return events.filter((event) => event.startsWith('patch:')).length === 1 ? firstGate : Promise.resolve(undefined)
    }
    patchProviderMock
      .mockImplementationOnce(recordPatch)
      .mockImplementationOnce(recordPatch)
      .mockImplementationOnce(recordPatch)
    const rowAfter = (host: string) => ({
      ...staleProvider,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: host },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: host }
      }
    })
    getProviderMock
      .mockImplementationOnce(async () => {
        events.push('get')
        return rowAfter('https://a.example.com')
      })
      .mockImplementationOnce(async () => {
        events.push('get')
        return rowAfter('https://b.example.com')
      })

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider: staleProvider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://a.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: PRESET_HOST,
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: PRESET_HOST,
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    let third!: Promise<boolean>
    await act(async () => {
      first = result.current.commitApiHost('https://a.example.com')
      await flushEndpointAction()
      // Both B and C land while A is still in flight; each must wait for the
      // save queued ahead of it, not only for A.
      second = result.current.commitApiHost('https://b.example.com')
      await flushEndpointAction()
      third = result.current.commitApiHost('https://c.example.com')
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirst()
      await expect(first).resolves.toBe(true)
      await expect(second).resolves.toBe(true)
      await expect(third).resolves.toBe(true)
      await flushEndpointAction()
    })

    expect(events).toEqual([
      'patch:https://a.example.com',
      'get',
      'patch:https://b.example.com',
      'get',
      'patch:https://c.example.com'
    ])
    expect(patchProviderMock).toHaveBeenNthCalledWith(2, {
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://b.example.com' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://a.example.com' }
      }
    })
    expect(patchProviderMock).toHaveBeenNthCalledWith(3, {
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://c.example.com' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://b.example.com' }
      }
    })
  })

  it('aborts a queued host save when the fresh row read fails instead of using the stale snapshot', async () => {
    const PRESET_HOST = 'https://preset.example.com'
    const staleProvider = {
      id: 'cohost',
      name: 'Cohost',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: PRESET_HOST },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: PRESET_HOST }
      },
      settings: {}
    } as any

    let resolveFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
    patchProviderMock.mockImplementationOnce(() => firstGate)
    getProviderMock.mockRejectedValueOnce(new Error('boom'))

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider: staleProvider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://a.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: PRESET_HOST,
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: PRESET_HOST,
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    await act(async () => {
      first = result.current.commitApiHost('https://a.example.com')
      await flushEndpointAction()
      second = result.current.commitApiHost('https://b.example.com')
      await flushEndpointAction()
    })

    await act(async () => {
      resolveFirst()
      await expect(first).resolves.toBe(true)
      await expect(second).resolves.toBe(false)
      await flushEndpointAction()
    })

    // No B patch from the stale pre-A snapshot (which would pin preset P).
    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('settings.provider.save_failed: boom')

    // The claim was restored, so an explicit retry of B goes through.
    getProviderMock.mockResolvedValue({
      ...staleProvider,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example.com' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://a.example.com' }
      }
    })
    await act(async () => {
      await expect(result.current.commitApiHost('https://b.example.com')).resolves.toBe(true)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(2)
    expect(patchProviderMock.mock.calls[1][0].endpointConfigs[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS].baseUrl).toBe(
      'https://b.example.com'
    )
  })

  it('does not retry a failed in-flight autosave when blur commits the same host', async () => {
    let rejectFirst!: (error: unknown) => void
    const firstGate = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject
    })
    patchProviderMock.mockImplementationOnce(() => firstGate)

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://proxy.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    await act(async () => {
      first = result.current.commitApiHost()
      await flushEndpointAction()
      // Blur lands after the first patch has started, with the same host.
      second = result.current.commitApiHost()
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      rejectFirst(
        DataApiErrorFactory.validation({ endpointConfigs: ['Host is not allowed'] }, 'This API host is not allowed')
      )
      await expect(first).resolves.toBe(false)
      await expect(second).resolves.toBe(false)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('This API host is not allowed')
  })

  it('shows the save-failure toast when blur adopts a failed debounced autosave (#27843 blocking-adjacent)', async () => {
    let rejectFirst!: (error: unknown) => void
    const firstGate = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject
    })
    patchProviderMock.mockImplementationOnce(() => firstGate)

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://proxy.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    // The 150 ms debounced autosave owns the in-flight persist; its failure
    // is silent (void debounce), so the adopting blur must surface it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150)
      await flushEndpointAction()
    })
    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    let second!: Promise<boolean>
    await act(async () => {
      second = result.current.commitApiHost()
      await flushEndpointAction()
    })

    await act(async () => {
      rejectFirst(
        DataApiErrorFactory.validation({ endpointConfigs: ['Host is not allowed'] }, 'This API host is not allowed')
      )
      await expect(second).resolves.toBe(false)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(toast.error).toHaveBeenCalledWith('This API host is not allowed')
  })

  it('restores the claim past a failed predecessor when a queued save also fails', async () => {
    const PRESET_HOST = 'https://preset.example.com'
    const staleProvider = {
      id: 'cohost',
      name: 'Cohost',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: PRESET_HOST },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: PRESET_HOST }
      },
      settings: {}
    } as any

    let rejectFirst!: (error: unknown) => void
    const firstGate = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject
    })
    patchProviderMock.mockImplementationOnce(() => firstGate)
    patchProviderMock.mockRejectedValueOnce(
      DataApiErrorFactory.validation({ endpointConfigs: ['Host is not allowed'] }, 'This API host is not allowed')
    )
    // A failed, so the fresh row B rebuilds from is still the preset row.
    getProviderMock.mockResolvedValue(staleProvider)

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider: staleProvider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://a.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: PRESET_HOST,
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: PRESET_HOST,
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    let first!: Promise<boolean>
    let second!: Promise<boolean>
    await act(async () => {
      first = result.current.commitApiHost('https://a.example.com')
      await flushEndpointAction()
      second = result.current.commitApiHost('https://b.example.com')
      await flushEndpointAction()
    })

    await act(async () => {
      rejectFirst(
        DataApiErrorFactory.validation({ endpointConfigs: ['Host is not allowed'] }, 'This API host is not allowed')
      )
      await expect(first).resolves.toBe(false)
      await expect(second).resolves.toBe(false)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(2)

    // Neither A nor B persisted, so re-committing A must issue a real PATCH
    // instead of being treated as already saved.
    await act(async () => {
      await expect(result.current.commitApiHost('https://a.example.com')).resolves.toBe(true)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(3)
    expect(patchProviderMock.mock.calls[2][0].endpointConfigs[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS].baseUrl).toBe(
      'https://a.example.com'
    )
  })

  it('fresh-reads for a save that lands after its predecessor settled but before the prop refreshes', async () => {
    const PRESET_HOST = 'https://preset.example.com'
    const staleProvider = {
      id: 'cohost',
      name: 'Cohost',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: PRESET_HOST },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: PRESET_HOST }
      },
      settings: {}
    } as any

    getProviderMock.mockResolvedValue({
      ...staleProvider,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example.com' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://a.example.com' }
      }
    })

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider: staleProvider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://a.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: PRESET_HOST,
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: PRESET_HOST,
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    await act(async () => {
      await expect(result.current.commitApiHost('https://a.example.com')).resolves.toBe(true)
      await flushEndpointAction()
    })
    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(getProviderMock).not.toHaveBeenCalled()

    // The provider prop still carries the pre-A snapshot (SWR refresh has not
    // landed), so B must rebuild from a fresh read: echoing the stale preset
    // sibling would pin it at write time now that the stored primary is A.
    await act(async () => {
      await expect(result.current.commitApiHost('https://b.example.com')).resolves.toBe(true)
      await flushEndpointAction()
    })

    expect(getProviderMock).toHaveBeenCalledTimes(1)
    expect(patchProviderMock).toHaveBeenCalledTimes(2)
    expect(patchProviderMock).toHaveBeenNthCalledWith(2, {
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://b.example.com' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://a.example.com' }
      }
    })
  })

  it('queues a reset behind an in-flight host save instead of racing it', async () => {
    const PRESET_HOST = 'https://preset.example.com'
    const staleProvider = {
      id: 'cohost',
      name: 'Cohost',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: PRESET_HOST },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: PRESET_HOST }
      },
      settings: {}
    } as any

    let resolveFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve
    })
    patchProviderMock.mockImplementationOnce(() => firstGate)
    getProviderMock.mockResolvedValue({
      ...staleProvider,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://a.example.com' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://a.example.com' }
      }
    })
    const dialog = holdConfirmation()

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider: staleProvider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://a.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: PRESET_HOST,
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: PRESET_HOST,
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    let first!: Promise<boolean>
    let reset!: Promise<boolean>
    let actionRun!: Promise<void>
    await act(async () => {
      first = result.current.commitApiHost('https://a.example.com')
      await flushEndpointAction()
      reset = result.current.resetApiHost()
      await flushEndpointAction()
      actionRun = Promise.resolve(dialog.params.action())
      await flushEndpointAction()
    })

    // The reset waits for the in-flight autosave instead of patching past it.
    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveFirst()
      await expect(first).resolves.toBe(true)
      await actionRun
      dialog.settle(true)
      await expect(reset).resolves.toBe(true)
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(2)
    expect(patchProviderMock).toHaveBeenNthCalledWith(2, {
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: PRESET_HOST },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://a.example.com' }
      }
    })
    expect(setApiHostMock).toHaveBeenCalledWith(PRESET_HOST)
  })

  it('resets invalid hosts on blur without persisting or syncing', async () => {
    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'not-a-url',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    await act(async () => {
      await result.current.commitApiHost()
      await flushEndpointAction()
    })

    expect(setApiHostMock).toHaveBeenCalledWith('https://api.openai.com')

    expect(toast.error).toHaveBeenCalledWith('settings.provider.api_host_no_valid')
    expect(patchProviderMock).not.toHaveBeenCalled()
  })

  it('updates only the primary endpoint when committing the main host', async () => {
    const providerWithAnthropicEndpoint = {
      ...provider,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.openai.com'
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://anthropic.example.com'
        }
      }
    }

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider: providerWithAnthropicEndpoint,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://proxy.example.com',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: 'https://anthropic.example.com',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: '',
        patchProvider: patchProviderMock
      })
    )

    await act(async () => {
      await result.current.commitApiHost()
      await flushEndpointAction()
    })

    expect(patchProviderMock).toHaveBeenCalledTimes(1)

    expect(patchProviderMock).toHaveBeenCalledWith({
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://proxy.example.com'
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://anthropic.example.com'
        }
      }
    })
    expect(setAnthropicApiHostMock).not.toHaveBeenCalled()
  })

  const customProvider = {
    ...provider,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
        baseUrl: 'https://proxy.example.com',
        dialect: { developerRole: false }
      },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
        baseUrl: 'https://anthropic.example.com',
        dialect: { streamOptions: false }
      }
    }
  }

  it('keeps the saved custom host while reset is pending and after cancellation', async () => {
    getProviderMock.mockResolvedValue(customProvider)
    const dialog = holdConfirmation()
    const { result } = renderHook(() => useDraftEndpointActions(customProvider))
    let reset!: Promise<boolean>

    await act(async () => {
      reset = result.current.resetApiHost()
      vi.advanceTimersByTime(200)
      await flushEndpointAction()
    })

    expect(result.current.apiHost).toBe('https://proxy.example.com')
    expect(patchProviderMock).not.toHaveBeenCalled()

    await act(async () => {
      dialog.settle(false)
      expect(await reset).toBe(false)
      vi.advanceTimersByTime(200)
      await flushEndpointAction()
    })

    expect(result.current.apiHost).toBe('https://proxy.example.com')
    expect(patchProviderMock).not.toHaveBeenCalled()
  })

  it('resets the primary host to the registry default only after approval and preserves other options', async () => {
    getProviderMock.mockResolvedValue(customProvider)
    const dialog = holdConfirmation()
    const { result } = renderHook(() => useDraftEndpointActions(customProvider))
    let reset!: Promise<boolean>

    await act(async () => {
      reset = result.current.resetApiHost()
      vi.advanceTimersByTime(200)
      await flushEndpointAction()
    })

    expect(result.current.apiHost).toBe('https://proxy.example.com')
    expect(patchProviderMock).not.toHaveBeenCalled()
    expect(dialog.params).toMatchObject({
      title: 'common.reset',
      content: 'settings.provider.api.url.reset_confirm',
      okText: 'common.reset',
      cancelText: 'common.cancel',
      danger: true
    })

    await act(async () => {
      await dialog.params.action()
      dialog.settle(true)
      expect(await reset).toBe(true)
    })

    expect(result.current.apiHost).toBe('https://api.openai.com')
    expect(patchProviderMock).toHaveBeenCalledWith({
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.openai.com',
          dialect: { developerRole: false }
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://anthropic.example.com',
          dialect: { streamOptions: false }
        }
      }
    })
  })

  it('preserves a secondary endpoint saved while the reset confirmation is open', async () => {
    const dialog = holdConfirmation()
    const { result } = renderHook(() => useDraftEndpointActions(customProvider))
    let reset!: Promise<boolean>

    await act(async () => {
      reset = result.current.resetApiHost()
      vi.advanceTimersByTime(200)
      await flushEndpointAction()
    })

    getProviderMock.mockResolvedValue({
      ...customProvider,
      endpointConfigs: {
        ...customProvider.endpointConfigs,
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://new-anthropic.example.com',
          dialect: { streamOptions: false }
        }
      }
    })

    await act(async () => {
      await dialog.params.action()
      dialog.settle(true)
      expect(await reset).toBe(true)
    })

    await act(async () => {
      vi.advanceTimersByTime(300)
      await flushEndpointAction()
    })

    expect(result.current.apiHost).toBe('https://api.openai.com')
    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(patchProviderMock).toHaveBeenCalledWith({
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.openai.com',
          dialect: { developerRole: false }
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://new-anthropic.example.com',
          dialect: { streamOptions: false }
        }
      }
    })
    for (const [payload] of patchProviderMock.mock.calls) {
      expect(payload.endpointConfigs[ENDPOINT_TYPE.ANTHROPIC_MESSAGES].baseUrl).not.toBe(
        'https://anthropic.example.com'
      )
    }
  })

  it('cancels a pending draft autosave when the reset is applied', async () => {
    getProviderMock.mockResolvedValue({
      ...customProvider,
      endpointConfigs: {
        ...customProvider.endpointConfigs,
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://new-anthropic.example.com',
          dialect: { streamOptions: false }
        }
      }
    })
    const dialog = holdConfirmation()
    const { result } = renderHook(() => useDraftEndpointActions(customProvider))
    let reset!: Promise<boolean>

    act(() => {
      result.current.setApiHost('https://second-proxy.example.com')
    })
    await act(async () => {
      reset = result.current.resetApiHost()
      await dialog.params.action()
      dialog.settle(true)
      expect(await reset).toBe(true)
    })

    await act(async () => {
      vi.advanceTimersByTime(300)
      await flushEndpointAction()
    })

    expect(result.current.apiHost).toBe('https://api.openai.com')
    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(patchProviderMock).toHaveBeenCalledWith({
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://api.openai.com',
          dialect: { developerRole: false }
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://new-anthropic.example.com',
          dialect: { streamOptions: false }
        }
      }
    })
    for (const [payload] of patchProviderMock.mock.calls) {
      expect(payload.endpointConfigs[ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS].baseUrl).not.toBe(
        'https://second-proxy.example.com'
      )
    }
  })

  it('rejects an approved reset when the current provider cannot be read', async () => {
    getProviderMock.mockRejectedValueOnce(new Error('boom'))
    const dialog = holdConfirmation()
    const { result } = renderHook(() => useDraftEndpointActions(customProvider))
    let reset!: Promise<boolean>

    await act(async () => {
      reset = result.current.resetApiHost()
      await flushEndpointAction()
    })

    await act(async () => {
      await expect(dialog.params.action()).rejects.toThrow('settings.provider.save_failed: boom')
      await flushEndpointAction()
    })

    expect(patchProviderMock).not.toHaveBeenCalled()

    await act(async () => {
      dialog.settle(false)
      expect(await reset).toBe(false)
    })
  })

  it('saves a pending custom edit normally while reset is open and retains it on cancellation', async () => {
    getProviderMock.mockResolvedValue(customProvider)
    const dialog = holdConfirmation()
    const { result } = renderHook(() => useDraftEndpointActions(customProvider))
    let reset!: Promise<boolean>

    act(() => {
      result.current.setApiHost('https://second-proxy.example.com')
    })
    await act(async () => {
      reset = result.current.resetApiHost()
      vi.advanceTimersByTime(200)
      await flushEndpointAction()
    })

    expect(result.current.apiHost).toBe('https://second-proxy.example.com')
    const customPayload = {
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: 'https://second-proxy.example.com',
          dialect: { developerRole: false }
        },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
          baseUrl: 'https://anthropic.example.com',
          dialect: { streamOptions: false }
        }
      }
    }
    expect(patchProviderMock).toHaveBeenCalledWith(customPayload)
    for (const [payload] of patchProviderMock.mock.calls) {
      expect(payload).toEqual(customPayload)
    }

    await act(async () => {
      dialog.settle(false)
      expect(await reset).toBe(false)
      vi.advanceTimersByTime(200)
      await flushEndpointAction()
    })

    expect(result.current.apiHost).toBe('https://second-proxy.example.com')
    for (const [payload] of patchProviderMock.mock.calls) {
      expect(payload).toEqual(customPayload)
    }
  })

  it.each([
    { name: 'missing provider', value: undefined, defaultApiHost: 'https://api.openai.com' },
    { name: 'empty default', value: customProvider, defaultApiHost: '' },
    { name: 'raw draft equal to default', value: provider, defaultApiHost: 'https://api.openai.com' }
  ])('declines reset without a dialog for $name', async ({ value, defaultApiHost }) => {
    const { result } = renderHook(() => useDraftEndpointActions(value, defaultApiHost))
    const originalHost = result.current.apiHost

    await act(async () => {
      expect(await result.current.resetApiHost()).toBe(false)
      vi.advanceTimersByTime(200)
      await flushEndpointAction()
    })

    expect(showMock).not.toHaveBeenCalled()
    expect(result.current.apiHost).toBe(originalHost)
    expect(patchProviderMock).not.toHaveBeenCalled()
  })

  it('allows resetting a whitespace-padded default draft to the exact default after approval', async () => {
    getProviderMock.mockResolvedValue(provider)
    const dialog = holdConfirmation()
    const { result } = renderHook(() => useDraftEndpointActions(provider))
    let reset!: Promise<boolean>

    act(() => {
      result.current.setApiHost(' https://api.openai.com ')
    })
    await act(async () => {
      reset = result.current.resetApiHost()
      vi.advanceTimersByTime(200)
      await flushEndpointAction()
    })

    expect(result.current.apiHost).toBe(' https://api.openai.com ')
    expect(patchProviderMock).not.toHaveBeenCalled()

    await act(async () => {
      await dialog.params.action()
      dialog.settle(true)
      expect(await reset).toBe(true)
    })

    expect(result.current.apiHost).toBe('https://api.openai.com')
    expect(patchProviderMock).toHaveBeenCalledWith({
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.openai.com' }
      }
    })
  })

  it('rejects an approved reset with the actionable error and leaves feedback to the dialog', async () => {
    getProviderMock.mockResolvedValue(customProvider)
    patchProviderMock.mockRejectedValueOnce(
      DataApiErrorFactory.validation({ endpointConfigs: ['Host is not allowed'] }, 'This API host is not allowed')
    )
    const dialog = holdConfirmation()
    const { result } = renderHook(() => useDraftEndpointActions(customProvider))
    let reset!: Promise<boolean>
    let resetOutcome: boolean | undefined

    await act(async () => {
      reset = result.current.resetApiHost()
      void reset.then((outcome) => {
        resetOutcome = outcome
      })
      await flushEndpointAction()
    })

    await act(async () => {
      await expect(dialog.params.action()).rejects.toThrow(/^This API host is not allowed$/)
      await flushEndpointAction()
    })

    expect(resetOutcome).toBeUndefined()
    expect(toast.error).not.toHaveBeenCalled()

    await act(async () => {
      dialog.settle(false)
      expect(await reset).toBe(false)
    })
  })

  it('shows specific Data API error messages instead of the generic save failure toast', async () => {
    patchProviderMock.mockRejectedValueOnce(
      DataApiErrorFactory.validation({ apiVersion: ['Unsupported version'] }, 'Unsupported API version')
    )

    const { result } = renderHook(() =>
      useProviderEndpointActions({
        provider,
        primaryEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiHost: 'https://api.openai.com',
        setApiHost: setApiHostMock,
        providerApiHost: 'https://api.openai.com',
        anthropicApiHost: '',
        setAnthropicApiHost: setAnthropicApiHostMock,
        defaultApiHost: 'https://api.openai.com',
        apiVersion: 'bad-version',
        patchProvider: patchProviderMock
      })
    )

    await act(async () => {
      await result.current.commitApiVersion()
      await flushEndpointAction()
    })

    expect(toast.error).toHaveBeenCalledWith('Unsupported API version')
  })
})

describe('commitAnthropicApiHost', () => {
  const endpoint = ENDPOINT_TYPE.ANTHROPIC_MESSAGES
  const savedHost = 'https://anthropic.example.com'
  const dialect = { streamOptions: false }

  function setup(baseUrl: string) {
    const provider: Provider = {
      id: 'custom',
      name: 'Custom',
      authType: 'api-key',
      apiKeys: [],
      isEnabled: true,
      reportsActualCost: false,
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { baseUrl, dialect } },
      settings: {}
    }
    return renderHook(() => useDraftEndpointActions(provider, '')).result
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['ftp://invalid', savedHost],
    ['  ftp://invalid  ', savedHost],
    ['not-a-url', savedHost],
    ['javascript:alert(1)', savedHost],
    ['ftp://invalid', '']
  ])('rejects "%s" and restores "%s" without saving', async (draft, previous) => {
    const result = setup(previous)
    act(() => result.current.setAnthropicApiHost(draft))
    await act(async () => {
      expect(await result.current.commitAnthropicApiHost()).toBe(false)
    })
    expect(patchProviderMock).not.toHaveBeenCalled()
    expect(result.current.anthropicApiHost).toBe(previous)
    expect(toast.error).toHaveBeenCalledWith('settings.provider.api_host_no_valid')
  })

  it.each([' https://new.example.com ', 'http://localhost:8080', 'https://proxy.example.com/#', '', '   '])(
    'saves "%s" preserving dialect or removes the cleared endpoint',
    async (draft) => {
      const result = setup(savedHost)
      await act(async () => {
        expect(await result.current.commitAnthropicApiHost(draft)).toBe(true)
      })
      const baseUrl = draft.trim()
      expect(patchProviderMock).toHaveBeenCalledWith({
        endpointConfigs: baseUrl ? { [endpoint]: { baseUrl, dialect } } : {}
      })
      expect(result.current.anthropicApiHost).toBe(baseUrl)
    }
  )
})
