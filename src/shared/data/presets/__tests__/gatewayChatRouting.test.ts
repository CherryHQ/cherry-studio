import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { SystemProviderIds } from '@shared/utils/systemProviderId'

import { isModelRoutedGatewayProvider, resolveGatewayChatRoute } from '../gatewayChatRouting'

const provider = (partial: Record<string, unknown>): Provider => partial as unknown as Provider
const model = (apiModelId: string): Model => ({ id: `test::${apiModelId}`, apiModelId }) as unknown as Model

const endpointConfigs = {
  [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://example.com' }
}

describe('resolveGatewayChatRoute', () => {
  it.each(['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty'])(
    'does not treat inherited provider id %s as a gateway router',
    (id) => {
      expect(resolveGatewayChatRoute(provider({ id, endpointConfigs }), model('gpt-4o'))).toBeUndefined()
    }
  )

  it('does not treat an inherited preset provider id as a gateway router', () => {
    expect(
      resolveGatewayChatRoute(
        provider({ id: 'custom', presetProviderId: '__proto__', endpointConfigs }),
        model('gpt-4o')
      )
    ).toBeUndefined()
  })

  it('still routes a cloned gateway provider through its preset id', () => {
    expect(
      resolveGatewayChatRoute(
        provider({ id: 'custom-aihubmix', presetProviderId: SystemProviderIds.aihubmix, endpointConfigs }),
        model('gpt-4o')
      )
    ).toEqual({ endpointType: ENDPOINT_TYPE.OPENAI_RESPONSES, providerOptionsKey: 'openai' })
  })

  it('routes a mixed-case AiHubMix model id to its native endpoint', () => {
    expect(
      resolveGatewayChatRoute(
        provider({
          id: SystemProviderIds.aihubmix,
          endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://example.com' } }
        }),
        model('Claude-Opus-4-6')
      )
    ).toEqual({ endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES, providerOptionsKey: 'anthropic' })
  })
})

describe('isModelRoutedGatewayProvider', () => {
  it.each([
    ['aihubmix', undefined],
    ['custom-aihubmix', SystemProviderIds.aihubmix],
    ['dmxapi', undefined],
    ['custom-dmxapi', SystemProviderIds.dmxapi]
  ])('recognizes %s (preset %s) as model-routed', (id, presetProviderId) => {
    expect(isModelRoutedGatewayProvider(provider({ id, presetProviderId }))).toBe(true)
  })

  it.each(['openai', 'gateway', '__proto__'])('does not treat %s as a model-routed gateway', (id) => {
    expect(isModelRoutedGatewayProvider(provider({ id }))).toBe(false)
  })
})
