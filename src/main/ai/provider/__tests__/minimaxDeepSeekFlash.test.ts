import { fileURLToPath } from 'node:url'

import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import type { LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { assert, describe, expect, it } from 'vitest'

import { RegistryLoader } from '@cherrystudio/provider-registry/node'
import { mergePresetModel, resolveReasoningProfileFromRegistry } from '@data/services/ProviderRegistryService'
import { deriveThinkingOptions } from '@shared/ai/reasoning'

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
const prompt: LanguageModelV3CallOptions['prompt'] = [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }]
const efforts = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const

describe.each(['minimax', 'minimax-global'])('MiniMax DeepSeek-Flash on %s', (providerId) => {
  it.each(['openai-chat-completions', 'anthropic-messages'] as const)(
    'sends the documented model and reasoning payload over %s',
    async (endpointType) => {
      const preset = registry.findModel('minimax-deepseek-flash')
      const offer = registry.findOverride(providerId, 'minimax-deepseek-flash')
      const providerPreset = registry.findProvider(providerId)
      assert(preset && offer && providerPreset)

      const provider = makeProvider({ id: providerId, endpointConfigs: providerPreset.endpointConfigs })
      const profile = resolveReasoningProfileFromRegistry({
        endpointType,
        format: providerPreset.endpointConfigs?.[endpointType]?.reasoningFormat,
        contract: offer.reasoningContracts?.[endpointType]
      })
      const model = mergePresetModel(preset, offer, providerId, profile.wire, profile.support)
      expect.soft(model.reasoning?.selectableEfforts).toEqual(efforts)
      expect.soft(deriveThinkingOptions(model)).toEqual(['default', ...efforts])
      const endpoint = resolveEffectiveEndpoint(provider, model, endpointType)
      expect(endpoint.endpointType).toBe(endpointType)
      const aiSdkProviderId = resolveAiSdkProviderId(provider, endpointType)
      const providerOptionsKey = resolveEndpointProviderOptionsKey(provider, endpoint)
      const modelId = resolveWireModelId(model, endpointType)
      const anthropic = endpointType === 'anthropic-messages'

      for (const selection of ['default', ...efforts] as const) {
        const reasoning = resolveReasoningInvocation({ selection, model, profile: profile.wire })
        if (selection === 'none') expect.soft(reasoning.kind).toBe('off')
        const providerOptions = buildCapabilityProviderOptions(
          model,
          provider,
          { enableReasoning: true, enableGenerateImage: false, enableWebSearch: false },
          {
            aiSdkProviderId,
            runtimeProviderId: aiSdkProviderId,
            providerOptionsKey,
            endpointType,
            reasoning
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
        expect(request.body).toHaveProperty('model', 'DeepSeek-Flash')
        if (selection === 'default') {
          expect(request.body).not.toHaveProperty('thinking')
          expect(request.body).not.toHaveProperty('reasoning_effort')
          expect(request.body).not.toHaveProperty('output_config')
        } else if (anthropic && selection === 'none') {
          expect(request.body).toHaveProperty('thinking', { type: 'disabled' })
          expect(request.body).not.toHaveProperty('output_config')
        } else {
          expect(request.body).toHaveProperty(anthropic ? 'output_config.effort' : 'reasoning_effort', selection)
          expect(request.body).not.toHaveProperty('thinking')
        }
      }
    }
  )
})
