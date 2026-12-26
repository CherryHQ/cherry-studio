import { describe, expect, it } from 'vitest'

import type { Provider } from '@shared/data/types/provider'
import { CLI_API_GATEWAY_PROVIDER_ID } from '@shared/types/codeCli'

import {
  openCodeNpmInfoFromPackage,
  resolveGeminiBaseUrl,
  resolveHermesProviderInfo,
  resolveMinimaxProviderInfo,
  resolveOmpProviderInfo,
  resolvePiProviderInfo
} from '../resolvers'

describe('openCodeNpmInfoFromPackage', () => {
  it('passes native V2 builtin packages through unchanged', () => {
    expect(openCodeNpmInfoFromPackage('@opencode/ai/providers/anthropic')).toEqual({
      package: '@opencode/ai/providers/anthropic',
      providerType: 'anthropic',
      endpointType: 'anthropic-messages'
    })
  })

  it('normalizes a V1 `npm` AI SDK package to the V2 `aisdk:` form with the right providerType', () => {
    expect(openCodeNpmInfoFromPackage('@ai-sdk/anthropic')).toEqual({
      package: 'aisdk:@ai-sdk/anthropic',
      providerType: 'anthropic',
      endpointType: 'anthropic-messages'
    })
    expect(openCodeNpmInfoFromPackage('@ai-sdk/google')).toEqual({
      package: 'aisdk:@ai-sdk/google',
      providerType: 'google',
      endpointType: 'google-generate-content'
    })
  })

  it('normalizes the V1 openai package with the responses endpoint', () => {
    expect(openCodeNpmInfoFromPackage('@ai-sdk/openai')).toEqual({
      package: 'aisdk:@ai-sdk/openai',
      providerType: 'openai',
      endpointType: 'openai-responses'
    })
  })

  it('normalizes an unrecognized V1 AI SDK package as openai-compatible', () => {
    expect(openCodeNpmInfoFromPackage('@ai-sdk/openai-compatible')).toEqual({
      package: 'aisdk:@ai-sdk/openai-compatible',
      providerType: 'openai-compatible',
      endpointType: 'openai-chat-completions'
    })
  })

  it('passes unknown packages through with the openai-compatible default', () => {
    expect(openCodeNpmInfoFromPackage('custom-provider-package')).toEqual({
      package: 'custom-provider-package',
      providerType: 'openai-compatible',
      endpointType: 'openai-chat-completions'
    })
  })
})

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

describe('openCodeNpmInfoFromPackage normalized alias round-trip', () => {
  // A config-only edit rewrites a V1 `npm` value to its `aisdk:` form; the next edit reads that
  // value back and must recognize it, not fall through to the openai-compatible default.
  it.each([
    ['aisdk:@ai-sdk/anthropic', 'anthropic', 'anthropic-messages'],
    ['aisdk:@ai-sdk/google', 'google', 'google-generate-content'],
    ['aisdk:@ai-sdk/openai', 'openai', 'openai-responses'],
    ['aisdk:@ai-sdk/openai-compatible', 'openai-compatible', 'openai-chat-completions']
  ])('recognizes %s as %s/%s', (pkg, providerType, endpointType) => {
    expect(openCodeNpmInfoFromPackage(pkg)).toEqual({ package: pkg, providerType, endpointType })
  })
})

describe('resolveOmpProviderInfo', () => {
  it('prefers a model-supported endpoint and maps it to OMP API names', () => {
    expect(
      resolveOmpProviderInfo(
        provider({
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
