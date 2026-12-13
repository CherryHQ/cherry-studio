import { fileURLToPath } from 'node:url'

import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { assert, describe, expect, it } from 'vitest'

import { RegistryLoader } from '@cherrystudio/provider-registry/node'
import { mergePresetModel, resolveReasoningProfileFromRegistry } from '@data/services/ProviderRegistryService'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { makeProvider } from '../../__tests__/fixtures/provider'
import { buildCapabilityProviderOptions } from '../../utils/options'
import { resolveReasoningInvocation } from '../../utils/reasoningSerializers'
import { captureWithFetch } from '../custom/__tests__/boundary/captureRequest'
import {
  resolveAiSdkProviderId,
  resolveEffectiveEndpoint,
  resolveEndpointProviderOptionsKey,
  resolveWireModelId
} from '../endpoint'

const data = new URL('../../../../../packages/provider-registry/data/', import.meta.url)
const registry = new RegistryLoader({
  models: fileURLToPath(new URL('models.json', data)),
  providers: fileURLToPath(new URL('providers.json', data)),
  providerModels: fileURLToPath(new URL('provider-models.json', data))
})
const prompt: LanguageModelV3CallOptions['prompt'] = [
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Hello' },
      { type: 'file', mediaType: 'image/png', data: new Uint8Array([1]) }
    ]
  }
]

describe.each(['minimax', 'minimax-global'])('MiniMax M4 on %s', (providerId) => {
  it.each(['openai-chat-completions', 'anthropic-messages'] as const)(
    'sends the documented model and reasoning payload over %s',
    async (endpointType) => {
      const preset = registry.findModel('minimax-m4')
      const offer = registry.findOverride(providerId, 'minimax-m4')
      const providerPreset = registry.findProvider(providerId)
      assert(preset && offer && providerPreset)

      const provider = makeProvider({ id: providerId, endpointConfigs: providerPreset.endpointConfigs })
      const profile = resolveReasoningProfileFromRegistry({
        endpointType,
        format: providerPreset.endpointConfigs?.[endpointType]?.reasoningFormat,
        contract: offer.reasoningContracts?.[endpointType]
      })
      const model = mergePresetModel(preset, offer, providerId, profile.wire, profile.support)
      expect(model.reasoning?.selectableEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
      const endpoint = resolveEffectiveEndpoint(provider, model, endpointType)
      expect(endpoint.endpointType).toBe(endpointType)
      const aiSdkProviderId = resolveAiSdkProviderId(provider, endpointType)
      const providerOptionsKey = resolveEndpointProviderOptionsKey(provider, endpoint)
      const modelId = resolveWireModelId(model, endpointType)
      const anthropic = endpointType === 'anthropic-messages'

      for (const selection of ['xhigh', 'none'] satisfies ReasoningEffortOption[]) {
        const providerOptions = buildCapabilityProviderOptions(
          model,
          provider,
          { enableReasoning: true, enableGenerateImage: false, enableWebSearch: false },
          {
            aiSdkProviderId,
            runtimeProviderId: aiSdkProviderId,
            providerOptionsKey,
            endpointType,
            reasoning: resolveReasoningInvocation({ selection, model, profile: profile.wire })
          }
        )
        const request = await captureWithFetch((fetch) => {
          const sdkModel = anthropic
            ? createAnthropic({ apiKey: 'test', baseURL: `${endpoint.baseUrl}/v1`, fetch })(modelId)
            : createOpenAICompatible({ name: providerId, apiKey: 'test', baseURL: endpoint.baseUrl, fetch })(modelId)
          return sdkModel.doGenerate({ prompt, maxOutputTokens: 128, providerOptions })
        })
        expect(request.url).toBe(
          `${endpoint.baseUrl.replace(/\/$/, '')}${anthropic ? '/v1/messages' : '/chat/completions'}`
        )
        expect(request.body).toMatchObject({
          model: 'MiniMax-M4',
          messages: [
            { content: expect.arrayContaining([expect.objectContaining({ type: anthropic ? 'image' : 'image_url' })]) }
          ]
        })
        expect(request.body).not.toHaveProperty('thinking')
        const effortField = anthropic ? 'output_config.effort' : 'reasoning_effort'
        if (selection === 'none') {
          expect(request.body).not.toHaveProperty(effortField)
        } else {
          expect(request.body).toHaveProperty(effortField, selection)
        }
      }
    }
  )
})
