import { describe, expect, it } from 'vitest'

import type { Provider } from '@shared/data/types/provider'
import { CLI_API_GATEWAY_PROVIDER_ID } from '@shared/types/codeCli'

import {
  resolveGeminiBaseUrl,
  resolveHermesProviderInfo,
  resolveMinimaxProviderInfo,
  resolveOmpProviderInfo,
  resolvePiProviderInfo
} from '../resolvers'

const provider = (partial: Record<string, unknown>): Provider => partial as unknown as Provider

describe('resolveGeminiBaseUrl', () => {
  it('uses a dedicated google-generate-content baseUrl verbatim', () => {
    expect(
      resolveGeminiBaseUrl(
        provider({
          id: 'gemini',
          endpointConfigs: { 'google-generate-content': { baseUrl: 'https://generativelanguage.googleapis.com' } }
        })
      )
    ).toBe('https://generativelanguage.googleapis.com')
  })

  it('prefers a dedicated endpoint over the aggregator derivation', () => {
    expect(
      resolveGeminiBaseUrl(
        provider({
          id: 'aihubmix',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: {
            'google-generate-content': { baseUrl: 'https://direct.example.com' },
            'openai-chat-completions': { baseUrl: 'https://aihubmix.com/v1' }
          }
        })
      )
    ).toBe('https://direct.example.com')
  })

  // Must follow the configured baseUrl (not the static aihubmix.com host) and
  // drop a trailing /v1 before appending /gemini.
  it('derives the aihubmix Gemini URL from the configured chat baseUrl, stripping a trailing /v1', () => {
    expect(
      resolveGeminiBaseUrl(
        provider({
          id: 'aihubmix',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://custom.example.com/v1' } }
        })
      )
    ).toBe('https://custom.example.com/gemini')
  })

  it('tolerates a trailing slash on the configured chat baseUrl', () => {
    expect(
      resolveGeminiBaseUrl(
        provider({
          id: 'aihubmix',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://custom.example.com/v1/' } }
        })
      )
    ).toBe('https://custom.example.com/gemini')
  })

  it('falls back to the static aggregator host only when nothing is configured', () => {
    expect(resolveGeminiBaseUrl(provider({ id: 'aihubmix' }))).toBe('https://aihubmix.com/gemini')
  })

  it('uses the default-chat-endpoint host as-is for aggregators without a /gemini sub-path (CherryIN)', () => {
    expect(
      resolveGeminiBaseUrl(
        provider({
          id: 'cherryin',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://open.cherryin.net' } }
        })
      )
    ).toBe('https://open.cherryin.net')
  })

  it('returns empty for a provider with no resolvable endpoint', () => {
    expect(resolveGeminiBaseUrl(provider({ id: 'noendpoint' }))).toBe('')
  })

  it('does not treat inherited object property names as aggregator ids', () => {
    expect(resolveGeminiBaseUrl(provider({ id: 'constructor' }))).toBe('')
    expect(
      resolveGeminiBaseUrl(
        provider({
          id: 'toString',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://custom.example.com/v1' } }
        })
      )
    ).toBe('https://custom.example.com/v1')
  })

  // The synthetic gateway provider declares no google endpoint (adding one would flip
  // OpenCode+gateway to the google dialect), so gemini reads its shared bare host —
  // @google/genai appends /v1beta itself.
  it('returns the bare gateway host for the synthetic API-gateway provider', () => {
    expect(
      resolveGeminiBaseUrl(
        provider({
          id: CLI_API_GATEWAY_PROVIDER_ID,
          endpointConfigs: {
            'anthropic-messages': { baseUrl: 'http://127.0.0.1:23333' },
            'openai-chat-completions': { baseUrl: 'http://127.0.0.1:23333' },
            'openai-responses': { baseUrl: 'http://127.0.0.1:23333' }
          }
        })
      )
    ).toBe('http://127.0.0.1:23333')
  })
})

describe('resolveHermesProviderInfo', () => {
  // anthropic-messages is configured AND first in HERMES_ENDPOINTS, so a catalog-order
  // fallback would pick it; the model supports only openai-responses (a later catalog
  // entry), so selecting it proves model preference beats catalog order rather than
  // coinciding with it.
  it('prefers the model-supported endpoint over an earlier one in catalog order', () => {
    expect(
      resolveHermesProviderInfo(
        provider({
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: {
            'anthropic-messages': { baseUrl: 'https://anthropic.example/v1' },
            'openai-responses': { baseUrl: 'https://openai.example' }
          }
        }),
        ['openai-responses']
      )
    ).toEqual({
      apiMode: 'codex_responses',
      baseUrl: 'https://openai.example/v1',
      endpointType: 'openai-responses'
    })
  })

  it('maps a selected anthropic-messages endpoint to its mode and strips the trailing API version', () => {
    expect(
      resolveHermesProviderInfo(
        provider({ endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example/v1' } } }),
        ['anthropic-messages']
      )
    ).toEqual({
      apiMode: 'anthropic_messages',
      baseUrl: 'https://anthropic.example',
      endpointType: 'anthropic-messages'
    })
  })

  it('maps an OpenAI Responses endpoint to the Codex transport', () => {
    expect(
      resolveHermesProviderInfo(
        provider({ endpointConfigs: { 'openai-responses': { baseUrl: 'https://openai.example' } } })
      )
    ).toEqual({
      apiMode: 'codex_responses',
      baseUrl: 'https://openai.example/v1',
      endpointType: 'openai-responses'
    })
  })
})

describe('resolvePiProviderInfo', () => {
  it('prefers a model-supported endpoint and maps it to Pi API names', () => {
    expect(
      resolvePiProviderInfo(
        provider({
          id: 'minimax',
          presetProviderId: 'minimax',
          defaultChatEndpoint: 'anthropic-messages',
          endpointConfigs: {
            'anthropic-messages': { baseUrl: 'https://anthropic.example' },
            'openai-responses': { baseUrl: 'https://openai.example' }
          }
        }),
        ['openai-responses']
      )
    ).toEqual({
      api: 'openai-responses',
      baseUrl: 'https://openai.example/v1',
      endpointType: 'openai-responses'
    })
  })

  it('normalizes the Google endpoint to the v1beta API required by Pi', () => {
    expect(
      resolvePiProviderInfo(
        provider({
          defaultChatEndpoint: 'google-generate-content',
          endpointConfigs: { 'google-generate-content': { baseUrl: 'https://generativelanguage.googleapis.com' } }
        })
      )
    ).toEqual({
      api: 'google-generative-ai',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      endpointType: 'google-generate-content'
    })
  })
})

describe('resolveMinimaxProviderInfo', () => {
  it('prefers a model-supported endpoint and maps it to MiniMax Code api names', () => {
    expect(
      resolveMinimaxProviderInfo(
        provider({
          id: 'minimax',
          presetProviderId: 'minimax',
          defaultChatEndpoint: 'anthropic-messages',
          endpointConfigs: {
            'anthropic-messages': { baseUrl: 'https://anthropic.example/v1' },
            'openai-responses': { baseUrl: 'https://openai.example' }
          }
        }),
        ['openai-responses']
      )
    ).toEqual({
      api: 'openai-responses',
      baseUrl: 'https://openai.example/v1',
      endpointType: 'openai-responses'
    })
  })

  it('maps a chat-completions endpoint to the openai-completions transport', () => {
    expect(
      resolveMinimaxProviderInfo(
        provider({ endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://openai.example/v1' } } })
      )
    ).toEqual({
      api: 'openai-completions',
      baseUrl: 'https://openai.example/v1',
      endpointType: 'openai-chat-completions'
    })
  })

  it('strips the trailing API version from an Anthropic-compatible endpoint', () => {
    expect(
      resolveMinimaxProviderInfo(
        provider({ endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example/v1' } } }),
        ['anthropic-messages']
      )
    ).toEqual({
      api: 'anthropic-messages',
      baseUrl: 'https://anthropic.example',
      endpointType: 'anthropic-messages'
    })
  })
})

describe('resolveOmpProviderInfo', () => {
  it('prefers a model-supported endpoint and maps it to OMP API names', () => {
    expect(
      resolveOmpProviderInfo(
        provider({
          id: 'minimax',
          presetProviderId: 'minimax',
          defaultChatEndpoint: 'anthropic-messages',
          endpointConfigs: {
            'anthropic-messages': { baseUrl: 'https://anthropic.example' },
            'openai-responses': { baseUrl: 'https://openai.example' }
          }
        }),
        ['openai-responses']
      )
    ).toEqual({
      api: 'openai-responses',
      baseUrl: 'https://openai.example/v1',
      endpointType: 'openai-responses'
    })
  })
  it('normalizes the Google endpoint to the v1beta API required by OMP', () => {
    expect(
      resolveOmpProviderInfo(
        provider({
          defaultChatEndpoint: 'google-generate-content',
          endpointConfigs: { 'google-generate-content': { baseUrl: 'https://generativelanguage.googleapis.com' } }
        })
      )
    ).toEqual({
      api: 'google-generative-ai',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      endpointType: 'google-generate-content'
    })
  })
})

describe('relay-station default override (#25759)', () => {
  it('routes a Gemini model through the edited OpenAI default for a duplicated relay', () => {
    expect(
      resolvePiProviderInfo(
        provider({
          id: 'my-relay',
          presetProviderId: 'gemini',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: {
            'openai-chat-completions': { baseUrl: 'https://relay.example.com/v1' },
            'google-generate-content': { baseUrl: 'https://generativelanguage.googleapis.com' }
          }
        }),
        ['google-generate-content']
      )
    ).toEqual({
      api: 'openai-completions',
      baseUrl: 'https://relay.example.com/v1',
      endpointType: 'openai-chat-completions'
    })
  })

  it('keeps native multi-protocol providers on the model endpoint', () => {
    expect(
      resolvePiProviderInfo(
        provider({
          id: 'minimax',
          presetProviderId: 'minimax',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: {
            'openai-chat-completions': { baseUrl: 'https://api.minimax.io/v1/' },
            'anthropic-messages': { baseUrl: 'https://api.minimax.io/anthropic' }
          }
        }),
        ['anthropic-messages']
      ).endpointType
    ).toBe('anthropic-messages')
  })

  it('preserves new-api multi-protocol routing when each protocol is configured', () => {
    expect(
      resolvePiProviderInfo(
        provider({
          id: 'new-api',
          presetProviderId: 'new-api',
          defaultChatEndpoint: 'openai-chat-completions',
          endpointConfigs: {
            'openai-chat-completions': { baseUrl: 'https://api.newapi.com/v1', adapterFamily: 'newapi' },
            'google-generate-content': { baseUrl: 'https://api.newapi.com/v1beta', adapterFamily: 'newapi' }
          }
        }),
        ['google-generate-content']
      ).endpointType
    ).toBe('google-generate-content')
  })
})
