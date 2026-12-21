import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeProvider } from '../../__tests__/fixtures'
import { getBaseUrl, getExtraHeaders, routeToEndpoint, setProviderQueryParam, withBaseQueryParams } from '../provider'

function relayProvider() {
  return makeProvider({
    id: 'relay',
    name: 'Relay',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: {
      [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example/openai' },
      [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://relay.example/anthropic' }
    }
  })
}

describe('getBaseUrl', () => {
  it('keeps ZhiPu images on the configured OpenAI host unless an image host is specified', () => {
    const provider = makeProvider({
      ...relayProvider(),
      presetProviderId: 'zhipu',
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    })
    expect(getBaseUrl(provider)).toBe('https://relay.example/anthropic')
    expect(getBaseUrl(provider, ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION)).toBe('https://relay.example/openai')
    const imageOverride = {
      ...provider,
      endpointConfigs: {
        ...provider.endpointConfigs,
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://images.example/v4' }
      }
    }
    expect(getBaseUrl(imageOverride, ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION)).toBe('https://images.example/v4')
  })

  it('prefers preferredEndpoint over defaultChatEndpoint when both have baseUrl', () => {
    expect(getBaseUrl(relayProvider(), ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('https://relay.example/anthropic')
  })

  it('falls back to defaultChatEndpoint when preferredEndpoint has no baseUrl', () => {
    const provider = makeProvider({
      id: 'relay',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example/openai' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {}
      }
    })
    expect(getBaseUrl(provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('https://relay.example/openai')
  })

  it('uses legacy behavior when preferredEndpoint is omitted', () => {
    expect(getBaseUrl(relayProvider())).toBe('https://relay.example/openai')
  })

  it('returns empty string when endpointConfigs is undefined', () => {
    const provider = makeProvider({ id: 'relay', endpointConfigs: undefined })
    expect(getBaseUrl(provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('')
    expect(getBaseUrl(provider)).toBe('')
  })

  it('treats null preferredEndpoint the same as omitted', () => {
    expect(getBaseUrl(relayProvider(), null)).toBe('https://relay.example/openai')
  })

  it('falls back to defaultChatEndpoint when preferredEndpoint key is absent from configs', () => {
    const provider = makeProvider({
      id: 'relay',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example/openai' }
      }
    })
    expect(getBaseUrl(provider, ENDPOINT_TYPE.ANTHROPIC_MESSAGES)).toBe('https://relay.example/openai')
  })

  it('walks ENDPOINT_FALLBACK_ORDER when defaultChatEndpoint has no baseUrl, preferring earlier entries', () => {
    const provider = makeProvider({
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {},
        [ENDPOINT_TYPE.OLLAMA_CHAT]: { baseUrl: 'https://relay.example/ollama' },
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://relay.example/anthropic' }
      }
    })
    // ANTHROPIC_MESSAGES precedes OLLAMA_CHAT in the fallback order
    expect(getBaseUrl(provider)).toBe('https://relay.example/anthropic')
  })

  it('uses fallback order when defaultChatEndpoint is undefined', () => {
    const provider = makeProvider({
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://relay.example/responses' }
      }
    })
    expect(getBaseUrl(provider)).toBe('https://relay.example/responses')
  })

  it('falls through to any-remaining-config when no fallback-order endpoint has a baseUrl', () => {
    const provider = makeProvider({
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: 'https://relay.example/image' }
      }
    })
    expect(getBaseUrl(provider)).toBe('https://relay.example/image')
  })

  it('returns empty string when no endpoint config has a baseUrl', () => {
    const provider = makeProvider({
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {},
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: '' }
      }
    })
    expect(getBaseUrl(provider)).toBe('')
  })
})

describe('getExtraHeaders', () => {
  it('adds stable TokenDance attribution and replaces case-insensitive user overrides', () => {
    const provider = makeProvider({
      id: 'tokendance',
      settings: { extraHeaders: { 'x-app-url': 'https://wrong.example', 'X-Custom': 'keep' } }
    })

    expect(getExtraHeaders(provider)).toEqual({
      'X-Custom': 'keep',
      'X-App-URL': 'app://cherryai.com.cn'
    })
  })

  it('adds TokenDance attribution to providers copied from the preset', () => {
    const provider = makeProvider({ id: 'custom-tokendance', presetProviderId: 'tokendance' })

    expect(getExtraHeaders(provider)).toEqual({ 'X-App-URL': 'app://cherryai.com.cn' })
  })

  it('adds the Cherry source to the Radeon Cloud preset', () => {
    const provider = makeProvider({
      id: 'radeon-cloud',
      settings: { extraHeaders: { 'X-Custom': 'keep' } }
    })

    expect(getExtraHeaders(provider)).toEqual({ 'X-Custom': 'keep', 'X-Source': 'cherry-studio' })
  })

  it('adds the Cherry source to providers copied from the Radeon Cloud preset', () => {
    const provider = makeProvider({ id: 'custom-radeon', presetProviderId: 'radeon-cloud' })

    expect(getExtraHeaders(provider)).toEqual({ 'X-Source': 'cherry-studio' })
  })

  it('adds the Cherry source to the AMD Token Lab preset', () => {
    const provider = makeProvider({
      id: 'amd-tokenlab',
      settings: { extraHeaders: { 'X-Custom': 'keep' } }
    })

    expect(getExtraHeaders(provider)).toEqual({ 'X-Custom': 'keep', 'X-Source': 'cherry-studio' })
  })

  it('adds the Cherry source to providers copied from the AMD Token Lab preset', () => {
    const provider = makeProvider({ id: 'custom-tokenlab', presetProviderId: 'amd-tokenlab' })

    expect(getExtraHeaders(provider)).toEqual({ 'X-Source': 'cherry-studio' })
  })

  it('replaces case-insensitive user X-Source overrides with the stable source', () => {
    const provider = makeProvider({
      id: 'radeon-cloud',
      settings: { extraHeaders: { 'x-source': 'other-client', 'X-Custom': 'keep' } }
    })

    expect(getExtraHeaders(provider)).toEqual({ 'X-Custom': 'keep', 'X-Source': 'cherry-studio' })
  })

  it('adds Perplexity attribution while preserving case-insensitive user overrides', () => {
    expect(getExtraHeaders(makeProvider({ id: 'perplexity' }))).toEqual({
      'X-Pplx-Integration': 'cherry-studio'
    })

    const provider = makeProvider({
      id: 'perplexity',
      settings: { extraHeaders: { 'x-pplx-integration': 'custom-client' } }
    })

    expect(getExtraHeaders(provider)).toEqual({ 'x-pplx-integration': 'custom-client' })
  })

  it('does not add the Radeon source to other providers', () => {
    const provider = makeProvider({ id: 'openai', settings: { extraHeaders: { 'X-Custom': 'keep' } } })

    expect(getExtraHeaders(provider)).toEqual({ 'X-Custom': 'keep' })
  })
})

describe('routeToEndpoint', () => {
  it('returns host without endpoint when not using hash suffix', () => {
    expect(routeToEndpoint(' https://api.example.com/v1 ')).toEqual({
      baseURL: 'https://api.example.com/v1',
      endpoint: ''
    })
  })

  it('extracts known endpoint and base url when using hash suffix', () => {
    expect(routeToEndpoint('https://api.example.com/v1/chat/completions#')).toEqual({
      baseURL: 'https://api.example.com/v1',
      endpoint: 'chat/completions'
    })
  })

  it('strips every trailing slash when not using hash suffix', () => {
    expect(routeToEndpoint('https://api.example.com/v1//')).toEqual({
      baseURL: 'https://api.example.com/v1',
      endpoint: ''
    })
  })

  it('returns empty endpoint when unsupported endpoint fragment is provided', () => {
    expect(routeToEndpoint('https://api.example.com/v1/custom#')).toEqual({
      baseURL: 'https://api.example.com/v1/custom',
      endpoint: ''
    })
  })

  it('prefers the most specific endpoint match when multiple matches exist', () => {
    expect(routeToEndpoint('https://api.example.com/v1/streamGenerateContent#')).toEqual({
      baseURL: 'https://api.example.com/v1',
      endpoint: 'streamGenerateContent'
    })
  })

  it('extract OpenAI images generations endpoint', () => {
    expect(routeToEndpoint('https://open.cherryin.net/v1/images/generations#')).toEqual({
      baseURL: 'https://open.cherryin.net/v1',
      endpoint: 'images/generations'
    })
  })

  it('extract Gemini images generation endpoint', () => {
    expect(routeToEndpoint('https://open.cherryin.net/v1beta/models/imagen-4.0-generate-001:predict#')).toEqual({
      baseURL: 'https://open.cherryin.net/v1beta/models/imagen-4.0-generate-001',
      endpoint: 'predict'
    })
  })
})

it('recognizes a full endpoint before a gateway query and override marker', () => {
  expect(routeToEndpoint('https://example.com/v1/chat/completions?qa=1#')).toEqual({
    baseURL: 'https://example.com/v1?qa=1',
    endpoint: 'chat/completions'
  })
})

it('preserves SDK parameters, repeated values and request bodies across retries', async () => {
  const base = 'https://gateway.test/v1'
  const send = withBaseQueryParams(
    async (input) => {
      const request = input instanceof Request ? input : new Request(input)
      return Response.json({ url: request.url, body: await request.text() })
    },
    'tag=a+b&tag=b%20c&alt=other&api%2Dversion=old',
    base
  )
  const url = new URL(base + '/messages?alt=sse&api-version=new')
  const expected = url.href + '&tag=a+b&tag=b%20c'
  expect(await (await send(url)).json()).toEqual({ url: expected, body: '' })
  expect(await (await send(expected)).json()).toEqual({ url: expected, body: '' })
  expect(await (await send(new Request(url, { method: 'POST', body: 'hello' }))).json()).toEqual({
    url: expected,
    body: 'hello'
  })
  expect(await (await send('https://other.test/path')).json()).toEqual({ url: 'https://other.test/path', body: '' })
})

it('preserves empty query segments when merging gateway and SDK parameters', async () => {
  const base = 'https://relay.test/team'
  const query = 'tag=x&&sig=foo&'
  const send = withBaseQueryParams(async (input) => new Response(String(input)), query, base + '/')
  expect(await (await send(base)).text()).toBe(base + '?' + query)
  expect(await (await send(base + '/chat?tag=y')).text()).toBe(base + '/chat?tag=y&&sig=foo&')
  const url = new URL(base + '?' + query)
  setProviderQueryParam(url, 'page', '2')
  expect(url.search).toBe('?' + query + '&page=2')
})
it('keeps gateway parameters inside the configured path', async () => {
  const send = withBaseQueryParams(async (input) => new Response(String(input)), 'tenant=a', 'https://relay.test/team')
  const other = 'https://relay.test/team-b/chat'
  expect(await (await send(other)).text()).toBe(other)
})
