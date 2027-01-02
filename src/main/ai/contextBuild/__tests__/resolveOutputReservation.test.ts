import { describe, expect, it, vi } from 'vitest'

import type { Assistant } from '@shared/data/types/assistant'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

const { mockGetAssistantById, mockGetProvider, mockResolveEndpoint } = vi.hoisted(() => ({
  mockGetAssistantById: vi.fn(),
  mockGetProvider: vi.fn(),
  mockResolveEndpoint: vi.fn()
}))

vi.mock('@data/services/AssistantService', () => ({ assistantDataService: { getById: mockGetAssistantById } }))
vi.mock('@main/data/services/ProviderService', () => ({ providerService: { getByProviderId: mockGetProvider } }))
vi.mock('../../provider/endpoint', () => ({ resolveEffectiveEndpoint: mockResolveEndpoint }))

const { boundAnthropicDefaultMaxOutputTokens, resolveOutputReservation, resolveRequestedMaxOutputTokens } =
  await import('../resolveOutputReservation')

function makeModel(overrides: Partial<Model> = {}): Model {
  return { id: 'p::m', providerId: 'p', maxOutputTokens: 64_000, ...overrides } as Model
}

function makeAssistant(settings: Partial<Assistant['settings']>): Assistant {
  return { id: 'a1', settings: { ...DEFAULT_ASSISTANT_SETTINGS, ...settings } } as Assistant
}

function makeProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: 'custom-relay',
    endpointConfigs: {
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
        baseUrl: 'https://relay.example.com/v1',
        adapterFamily: 'anthropic'
      }
    },
    ...overrides
  } as Provider
}

describe('resolveRequestedMaxOutputTokens', () => {
  const model = makeModel()

  it('uses the model limit for Anthropic Messages when assistant max tokens are disabled', () => {
    const assistant = makeAssistant({ enableMaxTokens: false, maxTokens: 4_096 })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).toBe(64_000)
  })

  it('uses an enabled assistant limit before the Anthropic model default', () => {
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: 16_000 })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).toBe(16_000)
  })

  it('uses a custom parameter before the assistant limit', () => {
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: 16_000 })

    expect(resolveRequestedMaxOutputTokens(undefined, 24_000, assistant, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe(
      24_000
    )
  })

  it('gives the per-request override highest precedence', () => {
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: 16_000 })

    expect(resolveRequestedMaxOutputTokens(32_000, 24_000, assistant, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe(
      32_000
    )
  })

  // The distinction the whole input-room calculation rests on: no max_tokens on
  // the wire means nothing is billed against the window, so nothing is reserved.
  it('does not use the model limit as an automatic cap for non-Anthropic endpoints', () => {
    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, undefined, model, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    ).toBeUndefined()
  })

  it('bounds a window-sized Anthropic default so input keeps room (#25536)', () => {
    const windowSized = makeModel({ contextWindow: 65_536, maxOutputTokens: 65_536 })
    const assistant = makeAssistant({ enableMaxTokens: false, maxTokens: 4_096 })

    expect(boundAnthropicDefaultMaxOutputTokens(windowSized)).toBe(52_428)
    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, windowSized, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).toBe(52_428)
  })

  it('leaves a non-window-sized Anthropic default untouched', () => {
    const roomy = makeModel({ contextWindow: 200_000, maxOutputTokens: 65_536 })

    expect(boundAnthropicDefaultMaxOutputTokens(roomy)).toBe(65_536)
  })

  it('lets an explicit assistant limit bypass the window bound', () => {
    const windowSized = makeModel({ contextWindow: 8_000, maxOutputTokens: 8_000 })
    const assistant = makeAssistant({ enableMaxTokens: true, maxTokens: 16_000 })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, windowSized, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    ).toBe(16_000)
  })

  it('falls back to 8192 for undeclared claude-* models on a custom Anthropic-compatible relay (#31738)', () => {
    const relayModel = makeModel({
      id: 'custom-relay::[ant]claude-opus-5-5',
      providerId: 'custom-relay',
      apiModelId: '[ant]claude-opus-5-5',
      contextWindow: undefined,
      maxOutputTokens: undefined
    })
    const assistant = makeAssistant({ enableMaxTokens: false, maxTokens: 4_096 })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, relayModel, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, {
        provider: makeProvider()
      })
    ).toBe(8_192)
  })

  it.each([
    {
      name: 'new-api preset',
      provider: makeProvider({
        id: 'new-api',
        presetProviderId: 'new-api',
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://relay.example.com/v1',
            adapterFamily: 'newapi'
          }
        }
      })
    },
    {
      name: 'cloned anthropic preset pointing to custom relay URL',
      provider: makeProvider({
        id: 'anthropic-clone',
        presetProviderId: 'anthropic',
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: 'https://relay.example.com/v1#',
            adapterFamily: 'anthropic'
          }
        }
      })
    }
  ])('falls back to 8192 for undeclared claude-* models on $name (#31738)', ({ provider }) => {
    const relayModel = makeModel({
      id: `${provider.id}::[ant]claude-opus-5-5`,
      providerId: provider.id,
      apiModelId: '[ant]claude-opus-5-5',
      contextWindow: undefined,
      maxOutputTokens: undefined
    })
    const assistant = makeAssistant({ enableMaxTokens: false })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, relayModel, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, {
        provider
      })
    ).toBe(8_192)
  })

  it.each([8_192, 32_000])(
    'keeps declared maxOutputTokens (%i) for claude-* models on a custom relay (#31738)',
    (declared) => {
      const relayModel = makeModel({
        id: 'custom-relay::[ant]claude-opus-5-5',
        providerId: 'custom-relay',
        apiModelId: '[ant]claude-opus-5-5',
        contextWindow: 200_000,
        maxOutputTokens: declared
      })
      const assistant = makeAssistant({ enableMaxTokens: false })

      expect(
        resolveRequestedMaxOutputTokens(undefined, undefined, assistant, relayModel, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, {
          provider: makeProvider()
        })
      ).toBe(declared)
    }
  )

  it('window-clamps the undeclared relay fallback when a small contextWindow is declared (#31738)', () => {
    const relayModel = makeModel({
      id: 'custom-relay::[ant]claude-opus-5-5',
      providerId: 'custom-relay',
      apiModelId: '[ant]claude-opus-5-5',
      contextWindow: 4_096,
      maxOutputTokens: undefined
    })
    const assistant = makeAssistant({ enableMaxTokens: false })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, relayModel, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, {
        provider: makeProvider()
      })
    ).toBe(3_276)
  })

  it('leaves caller-owned (Work/Agent/Gateway) requests unset for undeclared relay claude-* models', () => {
    const relayModel = makeModel({
      id: 'custom-relay::[ant]claude-opus-5-5',
      providerId: 'custom-relay',
      apiModelId: '[ant]claude-opus-5-5',
      contextWindow: undefined,
      maxOutputTokens: undefined
    })
    const assistant = makeAssistant({ enableMaxTokens: false })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, assistant, relayModel, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, {
        provider: makeProvider(),
        contextOwner: 'caller'
      })
    ).toBeUndefined()
  })

  it.each([
    {
      name: 'official anthropic with empty baseUrl',
      provider: makeProvider({
        id: 'anthropic',
        presetProviderId: 'anthropic',
        endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: '', adapterFamily: 'anthropic' } }
      })
    },
    {
      name: 'official anthropic with https://api.anthropic.com',
      provider: makeProvider({
        id: 'anthropic',
        presetProviderId: 'anthropic',
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com', adapterFamily: 'anthropic' }
        }
      })
    },
    {
      name: 'official anthropic with https://api.anthropic.com/v1#',
      provider: makeProvider({
        id: 'anthropic',
        presetProviderId: 'anthropic',
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com/v1#', adapterFamily: 'anthropic' }
        }
      })
    },
    {
      name: 'aws-bedrock preset',
      provider: makeProvider({ id: 'aws-bedrock', presetProviderId: 'aws-bedrock' })
    },
    {
      name: 'vertexai preset',
      provider: makeProvider({ id: 'vertexai', presetProviderId: 'vertexai' })
    }
  ])('leaves undeclared claude-* models unset on $name', ({ provider }) => {
    const model = makeModel({
      id: `${provider.id}::[ant]claude-opus-5-5`,
      providerId: provider.id,
      apiModelId: '[ant]claude-opus-5-5',
      contextWindow: undefined,
      maxOutputTokens: undefined
    })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, undefined, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, {
        provider
      })
    ).toBeUndefined()
  })

  it('leaves non-Claude models unset on a custom Anthropic relay', () => {
    const model = makeModel({
      id: 'custom-relay::qwen3.5-plus',
      providerId: 'custom-relay',
      apiModelId: 'qwen3.5-plus',
      contextWindow: undefined,
      maxOutputTokens: undefined
    })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, undefined, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, {
        provider: makeProvider()
      })
    ).toBeUndefined()
  })

  it.each(['[ant]claude-3-haiku', 'claude-2.1', 'claude-instant-1.2'])(
    'leaves legacy 4K Claude model %s unset on a custom Anthropic relay',
    (apiModelId) => {
      const model = makeModel({
        id: `custom-relay::${apiModelId}`,
        providerId: 'custom-relay',
        apiModelId,
        contextWindow: undefined,
        maxOutputTokens: undefined
      })

      expect(
        resolveRequestedMaxOutputTokens(undefined, undefined, undefined, model, ENDPOINT_TYPE.ANTHROPIC_MESSAGES, {
          provider: makeProvider()
        })
      ).toBeUndefined()
    }
  )

  it('leaves undeclared claude-* models unset on non-Anthropic endpoints', () => {
    const model = makeModel({
      id: 'custom-relay::[ant]claude-opus-5-5',
      providerId: 'custom-relay',
      apiModelId: '[ant]claude-opus-5-5',
      contextWindow: undefined,
      maxOutputTokens: undefined
    })

    expect(
      resolveRequestedMaxOutputTokens(undefined, undefined, undefined, model, ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, {
        provider: makeProvider()
      })
    ).toBeUndefined()
  })
})

describe('resolveOutputReservation', () => {
  const endpoint = (endpointType: string | undefined) => mockResolveEndpoint.mockReturnValue({ endpointType })

  it('reserves nothing when no model would send max_tokens', () => {
    endpoint(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    mockGetAssistantById.mockReturnValue(makeAssistant({ enableMaxTokens: false }))

    expect(resolveOutputReservation('a1', [makeModel()])).toBeUndefined()
  })

  // Window is taken as the MIN across compared models, so the reservation has to
  // be the MAX or the derived room would exceed what the smallest model allows.
  it('takes the largest reservation across compared models', () => {
    endpoint(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    mockGetAssistantById.mockReturnValue(makeAssistant({ enableMaxTokens: false }))

    const reservation = resolveOutputReservation('a1', [
      makeModel({ maxOutputTokens: 8_000 }),
      makeModel({ maxOutputTokens: 64_000 })
    ])

    expect(reservation).toBe(64_000)
  })

  it('still reserves when only some of the compared models declare one', () => {
    mockGetAssistantById.mockReturnValue(makeAssistant({ enableMaxTokens: false }))
    mockResolveEndpoint
      .mockReturnValueOnce({ endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS })
      .mockReturnValueOnce({ endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES })

    expect(resolveOutputReservation('a1', [makeModel(), makeModel({ maxOutputTokens: 32_000 })])).toBe(32_000)
  })

  it('reserves 8192 for an undeclared claude-* model on a custom Anthropic relay (#31738)', () => {
    mockGetAssistantById.mockReturnValue(makeAssistant({ enableMaxTokens: false }))
    mockGetProvider.mockReturnValueOnce(makeProvider())
    endpoint(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)

    const relayModel = makeModel({
      id: 'custom-relay::[ant]claude-opus-5-5',
      providerId: 'custom-relay',
      apiModelId: '[ant]claude-opus-5-5',
      contextWindow: undefined,
      maxOutputTokens: undefined
    })

    expect(resolveOutputReservation('a1', [relayModel])).toBe(8_192)
  })

  // A deleted assistant or an unreachable provider row must not fail the turn —
  // this runs on the durable compaction path, before the model stream opens.
  it('degrades to the assistant-less answer when the lookups throw', () => {
    endpoint(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    mockGetAssistantById.mockImplementation(() => {
      throw new Error('deleted')
    })
    mockGetProvider.mockImplementation(() => {
      throw new Error('no row')
    })

    expect(() => resolveOutputReservation('gone', [makeModel()])).not.toThrow()
    expect(resolveOutputReservation('gone', [makeModel()])).toBeUndefined()
  })
})
