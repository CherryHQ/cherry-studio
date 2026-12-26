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

  function makeProvider(baseUrl: string, id = 'custom'): Provider {
    return {
      id,
      name: 'Custom',
      authType: 'api-key',
      apiKeys: [],
      isEnabled: true,
      reportsActualCost: false,
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { baseUrl, dialect } },
      settings: {}
    }
  }

  function setup(baseUrl: string, id = 'custom') {
    return renderHook((provider: Provider) => useDraftEndpointActions(provider, ''), {
      initialProps: makeProvider(baseUrl, id)
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  const preset = 'https://api.anthropic.com'
  const nextHost = 'https://b.example.com'

  it.each([
    { id: 'anthropic', initial: preset, effective: preset, changed: false },
    { id: 'anthropic', initial: savedHost, effective: preset, changed: true },
    { id: 'custom', initial: savedHost, effective: '', changed: true }
  ])(
    'restores "$effective" after clearing $id from "$initial" and entering an invalid host',
    async ({ id, initial, effective, changed }) => {
      const { result } = setup(initial, id)
      const updated = makeProvider(effective, id)
      patchProviderMock.mockResolvedValueOnce(effective ? updated : { ...updated, endpointConfigs: undefined })
      act(() => result.current.setAnthropicApiHost(''))
      await act(async () => {
        expect.soft(await result.current.commitAnthropicApiHost()).toBe(changed)
      })
      expect(patchProviderMock).toHaveBeenCalledWith({ endpointConfigs: {} })
      expect.soft(result.current.anthropicApiHost).toBe(effective)
      act(() => result.current.setAnthropicApiHost('ftp://invalid'))
      await act(async () => {
        expect(await result.current.commitAnthropicApiHost()).toBe(false)
      })
      expect(result.current.anthropicApiHost).toBe(effective)
      await act(async () => {
        expect(await result.current.commitAnthropicApiHost()).toBe(false)
      })
      expect(patchProviderMock).toHaveBeenCalledTimes(1)
    }
  )

  function startSave(initial = savedHost) {
    const { result, rerender } = setup(initial)
    const pending = Promise.withResolvers<Provider>()
    patchProviderMock.mockReturnValueOnce(pending.promise)
    act(() => result.current.setAnthropicApiHost(nextHost))
    const first = result.current.commitAnthropicApiHost()
    return { result, rerender, pending, first }
  }

  it('saves a reversal after the pending host using the returned endpoint configuration', async () => {
    const { result, pending, first } = startSave()
    act(() => result.current.setAnthropicApiHost(savedHost))
    const second = result.current.commitAnthropicApiHost()
    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(patchProviderMock).toHaveBeenCalledWith({ endpointConfigs: makeProvider(nextHost).endpointConfigs })
    const other = { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://other.example.com' } }
    await act(async () => {
      pending.resolve({
        ...makeProvider(nextHost),
        endpointConfigs: { ...other, ...makeProvider(nextHost).endpointConfigs }
      })
      expect(await first).toBe(true)
      expect.soft(await second).toBe(true)
    })
    expect.soft(result.current.anthropicApiHost).toBe(savedHost)
    expect(patchProviderMock).toHaveBeenCalledTimes(2)
    expect(patchProviderMock).toHaveBeenLastCalledWith({
      endpointConfigs: { ...other, ...makeProvider(savedHost).endpointConfigs }
    })
  })

  it('skips a redundant reversal if the pending save fails', async () => {
    const { result, pending, first } = startSave()
    act(() => result.current.setAnthropicApiHost(savedHost))
    const second = result.current.commitAnthropicApiHost()
    await act(async () => {
      pending.reject(new Error('save failed'))
      expect(await first).toBe(false)
      expect(await second).toBe(false)
    })
    expect(patchProviderMock).toHaveBeenCalledTimes(1)
    expect(result.current.anthropicApiHost).toBe(savedHost)
  })

  it.each([savedHost, ''])('saves the unblurred reversal to "%s" after refresh and completion', async (initial) => {
    const { result, rerender, pending, first } = startSave(initial)
    act(() => result.current.setAnthropicApiHost(initial))
    const updated = makeProvider(nextHost)
    rerender(updated)
    expect.soft(result.current.anthropicApiHost).toBe(initial)
    await act(async () => {
      pending.resolve(updated)
      expect(await first).toBe(true)
    })
    expect.soft(result.current.anthropicApiHost).toBe(initial)
    await act(async () => {
      expect.soft(await result.current.commitAnthropicApiHost()).toBe(true)
    })
    expect.soft(patchProviderMock).toHaveBeenCalledTimes(2)
    expect(patchProviderMock).toHaveBeenLastCalledWith({
      endpointConfigs: initial ? makeProvider(initial).endpointConfigs : {}
    })
  })

  it('accepts external changes after re-entering the saved host and blurring', async () => {
    const { result, rerender } = setup(savedHost)
    act(() => result.current.setAnthropicApiHost(''))
    act(() => result.current.setAnthropicApiHost(savedHost))
    await act(async () => {
      expect(await result.current.commitAnthropicApiHost()).toBe(false)
    })
    expect(patchProviderMock).not.toHaveBeenCalled()
    rerender(makeProvider('https://d.example.com'))
    expect(result.current.anthropicApiHost).toBe('https://d.example.com')
  })

  it('keeps a newer unsubmitted draft when a save completes', async () => {
    const { result, pending, first } = startSave()
    const draft = 'https://c.example.com'
    act(() => result.current.setAnthropicApiHost(draft))
    await act(async () => {
      pending.resolve(makeProvider(nextHost))
      expect(await first).toBe(true)
    })
    expect(result.current.anthropicApiHost).toBe(draft)
  })

  it.each([
    ['ftp://invalid', savedHost],
    ['  ftp://invalid  ', savedHost],
    ['not-a-url', savedHost],
    ['javascript:alert(1)', savedHost],
    ['ftp://invalid', '']
  ])('rejects "%s" and restores "%s" without saving', async (draft, previous) => {
    const { result } = setup(previous)
    act(() => result.current.setAnthropicApiHost(draft))
    await act(async () => {
      expect(await result.current.commitAnthropicApiHost()).toBe(false)
    })
    expect(patchProviderMock).not.toHaveBeenCalled()
    expect(result.current.anthropicApiHost).toBe(previous)
    expect(toast.error).toHaveBeenCalledWith('settings.provider.api_host_no_valid')

    await act(async () => {
      expect(await result.current.commitAnthropicApiHost()).toBe(false)
    })
    expect(patchProviderMock).not.toHaveBeenCalled()
    expect(toast.error).toHaveBeenCalledTimes(1)
  })

  it.each([
    [savedHost, ` ${savedHost} `],
    ['', '']
  ])('keeps the existing endpoint for unchanged "%s" with draft "%s"', async (previous, draft) => {
    const { result } = setup(previous)
    act(() => result.current.setAnthropicApiHost(draft))
    await act(async () => {
      expect(await result.current.commitAnthropicApiHost()).toBe(false)
    })
    expect(result.current.anthropicApiHost).toBe(previous)
    expect(patchProviderMock).not.toHaveBeenCalled()
  })

  it.each([' https://new.example.com ', 'http://localhost:8080', 'https://proxy.example.com/#', '', '   '])(
    'saves "%s" preserving dialect or removes the cleared endpoint',
    async (draft) => {
      const { result } = setup(savedHost)
      await act(async () => {
        expect(await result.current.commitAnthropicApiHost(draft)).toBe(true)
      })
      const baseUrl = draft.trim()
      expect(patchProviderMock).toHaveBeenCalledWith({
        endpointConfigs: baseUrl ? { [endpoint]: { baseUrl, dialect } } : {}
      })
      expect(result.current.anthropicApiHost).toBe(baseUrl)

      await act(async () => {
        expect(await result.current.commitAnthropicApiHost()).toBe(false)
      })
      expect(patchProviderMock).toHaveBeenCalledTimes(1)
    }
  )
})
