import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { providerChatBaseUrl } from '../providerEndpoint'

function providerWithBaseUrl(baseUrl: string): Provider {
  return {
    id: 'test',
    defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
    endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl } }
  } as Provider
}

describe('providerChatBaseUrl', () => {
  it('prepends https to a bare host whose name starts with "http"', () => {
    expect(providerChatBaseUrl(providerWithBaseUrl('httpbin.org/v1'))).toBe('https://httpbin.org/v1')
    expect(providerChatBaseUrl(providerWithBaseUrl('http-api.example.com/v1'))).toBe('https://http-api.example.com/v1')
  })

  it('recognizes an explicit scheme regardless of case', () => {
    expect(providerChatBaseUrl(providerWithBaseUrl('HTTPS://api.example.com/v1'))).toBe('HTTPS://api.example.com/v1')
  })

  it('keeps explicit http/https URLs and bare hosts unchanged in behavior', () => {
    expect(providerChatBaseUrl(providerWithBaseUrl('api.example.com/v1'))).toBe('https://api.example.com/v1')
    expect(providerChatBaseUrl(providerWithBaseUrl('http://localhost:11434/v1'))).toBe('http://localhost:11434/v1')
    expect(providerChatBaseUrl(providerWithBaseUrl('https://api.example.com/v1'))).toBe('https://api.example.com/v1')
  })

  it('returns null when no base URL is configured', () => {
    expect(providerChatBaseUrl({ id: 'test', endpointConfigs: {} } as Provider)).toBeNull()
  })
})
