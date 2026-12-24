import { fileURLToPath } from 'node:url'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { assert, describe, expect, it, vi } from 'vitest'

import type { ReasoningEffort } from '@cherrystudio/provider-registry'
import { RegistryLoader } from '@cherrystudio/provider-registry/node'
import { mergePresetModel, resolveReasoningProfileFromRegistry } from '@data/services/ProviderRegistryService'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { makeProvider } from '../../__tests__/fixtures/provider'
import { buildCapabilityProviderOptions } from '../../utils/options'
import { resolveReasoningInvocation } from '../../utils/reasoningSerializers'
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
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const

describe('StepFun Step 5', () => {
  it.each([
    ...efforts.map((selection) => ({ selection, userDefault: undefined })),
    { selection: 'default', userDefault: undefined },
    { selection: 'default', userDefault: 'xhigh' }
  ] satisfies { selection: ReasoningEffortOption; userDefault?: ReasoningEffort }[])(
    'streams a tool call with $selection and user default $userDefault',
    async ({ selection, userDefault }) => {
      const preset = registry.findModel('step-5')
      const offer = registry.findOverride('stepfun', 'step-5')
      const providerPreset = registry.findProvider('stepfun')
      assert(preset && offer && providerPreset, 'Expected the built-in StepFun Step 5 model and offer')

      const provider = makeProvider({
        id: providerPreset.id,
        defaultChatEndpoint: providerPreset.defaultChatEndpoint ?? undefined,
        endpointConfigs: providerPreset.endpointConfigs
      })
      const endpointType = 'openai-chat-completions'
      const profile = resolveReasoningProfileFromRegistry({
        endpointType,
        format: providerPreset.endpointConfigs?.[endpointType]?.reasoningFormat,
        contract: offer.reasoningContracts?.[endpointType],
        wireDialect: preset.reasoning?.wireDialect
      })
      const model = {
        ...mergePresetModel(preset, offer, provider.id, profile.wire, profile.support ?? preset.reasoning),
        userDefaultReasoningEffort: userDefault
      }
      expect(model.reasoning?.selectableEfforts).toEqual(efforts)

      const endpoint = resolveEffectiveEndpoint(provider, model)
      expect(endpoint.endpointType).toBe(endpointType)
      const aiSdkProviderId = resolveAiSdkProviderId(provider, endpoint.endpointType)
      const providerOptions = buildCapabilityProviderOptions(
        model,
        provider,
        { enableReasoning: true, enableGenerateImage: false, enableWebSearch: false },
        {
          aiSdkProviderId,
          runtimeProviderId: aiSdkProviderId,
          providerOptionsKey: resolveEndpointProviderOptionsKey(provider, endpoint),
          endpointType: endpoint.endpointType,
          reasoning: resolveReasoningInvocation({ selection, model, profile: profile.wire })
        }
      )
      const chunk = {
        id: 'completion-1',
        model: 'step-5',
        choices: [
          {
            index: 0,
            delta: {
              reasoning_content: 'I need the current temperature.',
              tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'weather', arguments: '{}' } }]
            },
            finish_reason: 'tool_calls'
          }
        ]
      }
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' }
        })
      )
      const sdkModel = createOpenAICompatible({ name: provider.id, baseURL: endpoint.baseUrl, fetch })(
        resolveWireModelId(model, endpoint.endpointType)
      )
      const inputSchema = { type: 'object', properties: {} } as const
      const { stream } = await sdkModel.doStream({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'What is the temperature?' }] }],
        tools: [{ type: 'function', name: 'weather', inputSchema }],
        providerOptions
      })
      const parts = await Array.fromAsync(stream)

      expect(fetch).toHaveBeenCalledTimes(1)
      const body = JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))
      expect(body).toMatchObject({
        model: 'step-5',
        stream: true,
        tools: [{ type: 'function', function: { name: 'weather', parameters: inputSchema } }]
      })
      const expectedEffort = selection === 'default' ? userDefault : selection
      if (expectedEffort) {
        expect(body).toHaveProperty('reasoning_effort', expectedEffort)
      } else {
        expect(body).not.toHaveProperty('reasoning_effort')
      }
      expect(parts.filter((part) => part.type === 'error')).toEqual([])
      expect(parts).toContainEqual(
        expect.objectContaining({ type: 'reasoning-delta', delta: chunk.choices[0].delta.reasoning_content })
      )
      expect(parts).toContainEqual(
        expect.objectContaining({ type: 'tool-call', toolCallId: 'call-1', toolName: 'weather' })
      )
      expect(parts).toContainEqual(
        expect.objectContaining({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' } })
      )
    }
  )
})
