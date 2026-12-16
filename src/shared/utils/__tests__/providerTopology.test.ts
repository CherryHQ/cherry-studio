import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { getProviderHostTopology, isModelRoutedToListingSource, resolveModelListingRoute } from '../providerTopology'

const provider = (endpointConfigs: Provider['endpointConfigs'], defaultChatEndpoint?: string) =>
  ({ endpointConfigs, defaultChatEndpoint }) as unknown as Provider

describe('getProviderHostTopology', () => {
  it('names the endpoint an image-only provider actually declares', () => {
    // ComfyUI declares nothing but its image endpoint, and the settings' API
    // Host field writes to this topology's primary endpoint. Defaulting to a
    // chat endpoint the provider does not have sent the configured host to a
    // key nothing reads, so image generation kept the registry default.
    const topology = getProviderHostTopology(
      provider({ [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'http://localhost:8188' } })
    )

    expect(topology.primaryEndpoint).toBe(ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION)
    expect(topology.primaryBaseUrl).toBe('http://localhost:8188')
  })

  it('prefers a declared chat endpoint over the image one', () => {
    const topology = getProviderHostTopology(
      provider({
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.example.com' },
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://images.example.com' }
      })
    )

    expect(topology.primaryEndpoint).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
  })

  it('still falls back to the chat endpoint when the provider declares none', () => {
    const topology = getProviderHostTopology(provider({}))

    expect(topology.primaryEndpoint).toBe(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS)
    expect(topology.primaryBaseUrl).toBe('')
  })

  it('keeps an explicit defaultChatEndpoint authoritative', () => {
    const topology = getProviderHostTopology(
      provider(
        {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://responses.example.com' },
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://chat.example.com' }
        },
        ENDPOINT_TYPE.OPENAI_RESPONSES
      )
    )

    expect(topology.primaryEndpoint).toBe(ENDPOINT_TYPE.OPENAI_RESPONSES)
  })
})

describe('resolveModelListingRoute', () => {
  it('uses the request fallback order when the default host is empty', () => {
    const relay = provider(
      {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: '' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://responses.example' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://messages.example' }
      },
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    )
    expect(resolveModelListingRoute(relay)).toMatchObject({
      endpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      baseUrl: 'https://messages.example'
    })
  })

  it('has no listing source before provider configuration is available', () => {
    expect(resolveModelListingRoute(undefined)).toBeNull()
    expect(resolveModelListingRoute(provider({}))).toBeNull()
  })
})

describe('isModelRoutedToListingSource', () => {
  const endpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  it.each([
    ['lmstudio', 'http://relay.example/api/v0', 'http://relay.example/v1', false],
    ['perplexity', 'https://api.perplexity.ai', 'https://api.perplexity.ai/v1', false],
    ['custom', 'https://relay.example#', 'https://relay.example', true],
    ['custom', 'https://relay.example', 'https://relay.example', false],
    ['nvidia', 'https://integrate.api.nvidia.com', 'https://integrate.api.nvidia.com/v1/', true]
  ] as const)('checks %s serving URL %s against %s', (id, baseUrl, listing, expected) => {
    const relay = { ...provider({ [endpoint]: { baseUrl } }, endpoint), id }
    const model = { providerId: id, apiModelId: 'saved' } as Model
    expect(isModelRoutedToListingSource(relay, model, { providerId: id, endpoint, baseUrl: listing })).toBe(expected)
  })

  it('requires every saved endpoint to use the listing route', () => {
    const baseUrl = 'https://a.example/v1'
    const relay = {
      ...provider(
        { [endpoint]: { baseUrl }, [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://b.example/v1' } },
        endpoint
      ),
      id: 'custom'
    }
    const source = { providerId: relay.id, endpoint, baseUrl }
    const saved = { providerId: relay.id, apiModelId: 'saved' } as Model
    expect(isModelRoutedToListingSource(relay, saved, source)).toBe(true)
    expect(isModelRoutedToListingSource(relay, { ...saved, endpointTypes: [endpoint] }, source)).toBe(true)
    expect(
      isModelRoutedToListingSource(
        relay,
        { ...saved, endpointTypes: [endpoint, ENDPOINT_TYPE.ANTHROPIC_MESSAGES] },
        source
      )
    ).toBe(false)
  })
})
