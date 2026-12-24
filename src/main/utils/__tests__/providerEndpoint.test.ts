import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@cherrystudio/provider-registry'
import type { Provider } from '@shared/data/types/provider'

import { providerChatBaseUrl } from '../providerEndpoint'

const providerWithBaseUrl = (baseUrl: string): Provider => ({
  id: 'custom',
  name: 'Custom',
  endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl } },
  defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
  reportsActualCost: false,
  apiKeys: [],
  authType: 'api-key',
  settings: {},
  isEnabled: true
})

describe('providerChatBaseUrl', () => {
  it('keeps explicit http and https base URLs unchanged', () => {
    expect(providerChatBaseUrl(providerWithBaseUrl('http://localhost:11434/v1'))).toBe('http://localhost:11434/v1')
    expect(providerChatBaseUrl(providerWithBaseUrl('https://api.example.com/v1'))).toBe('https://api.example.com/v1')
  })

  it('adds https to a scheme-less host whose name starts with http', () => {
    expect(providerChatBaseUrl(providerWithBaseUrl('httpbin.org/v1'))).toBe('https://httpbin.org/v1')
  })

  it('recognizes uppercase schemes instead of prefixing them again', () => {
    expect(providerChatBaseUrl(providerWithBaseUrl('HTTP://example.com/v1'))).toBe('HTTP://example.com/v1')
    expect(providerChatBaseUrl(providerWithBaseUrl('HTTPS://example.com/v1'))).toBe('HTTPS://example.com/v1')
  })
})
