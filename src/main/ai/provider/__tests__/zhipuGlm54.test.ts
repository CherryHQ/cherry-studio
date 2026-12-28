import { fileURLToPath } from 'node:url'

import { isJSONObject, type LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { assert, describe, expect, it } from 'vitest'

import { inferReasoningControls, type EndpointType } from '@cherrystudio/provider-registry'
import { RegistryLoader } from '@cherrystudio/provider-registry/node'
import { mergePresetModel, resolveReasoningProfileFromRegistry } from '@data/services/ProviderRegistryService'
import { deriveThinkingOptions, resolveReasoningEffortForModel } from '@shared/ai/reasoning'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import {
  encodeReasoningInvocation,
  normalizeRequestedSelection,
  resolveReasoningInvocation
} from '../../utils/reasoningSerializers'
import { createZhipuProvider } from '../custom/zhipuProvider'

const data = new URL('../../../../../packages/provider-registry/data/', import.meta.url)
const registry = new RegistryLoader({
  models: fileURLToPath(new URL('models.json', data)),
  providers: fileURLToPath(new URL('providers.json', data)),
  providerModels: fileURLToPath(new URL('provider-models.json', data))
})
const endpoint: EndpointType = 'openai-chat-completions'
const prompt: LanguageModelV3CallOptions['prompt'] = [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }]

function resolveZhipuGlm54(providerId: 'zhipu' | 'zai' = 'zhipu') {
  const preset = registry.findModel('glm-5-4')
  assert(preset, 'Expected glm-5-4 preset in bundled models.json')
  const override = registry.findOverride(providerId, 'glm-5.4')
  assert(override, `Expected ${providerId} override for glm-5.4`)
  const zhipuOverride = registry.findOverride('zhipu', 'glm-5.4')
  const provider = registry.findProvider(providerId)
  assert(provider, `Expected provider ${providerId}`)
  const zhipuProvider = registry.findProvider('zhipu')!
  const format =
    provider.endpointConfigs?.[endpoint]?.reasoningFormat ?? zhipuProvider.endpointConfigs?.[endpoint]?.reasoningFormat
  const contract = override.reasoningContracts?.[endpoint] ?? zhipuOverride?.reasoningContracts?.[endpoint]
  const profile = resolveReasoningProfileFromRegistry({ endpointType: endpoint, format, contract })
  const mergedSupport = profile.support ? { ...preset.reasoning, ...profile.support } : preset.reasoning
  return {
    model: mergePresetModel(preset, override, providerId, profile.wire, mergedSupport),
    profile: profile.wire
  }
}

describe('Zhipu GLM-5.4 reasoning contract (#26415)', () => {
  it('infers always-on low/high/max effort controls without a toggle switch', () => {
    expect(inferReasoningControls('glm-5.4')).toEqual([{ kind: 'effort', values: ['low', 'high', 'max'] }])
    expect(inferReasoningControls('glm-5-4')).toEqual([{ kind: 'effort', values: ['low', 'high', 'max'] }])
  })

  describe.each(['zhipu', 'zai'] as const)('%s provider', (providerId) => {
    it('projects low/high/max selectable efforts with max default and no thinking-off UI choice', () => {
      const { model } = resolveZhipuGlm54(providerId)
      expect(model.apiModelId).toBe('glm-5.4')
      expect(model.reasoning?.selectableEfforts).toEqual(['low', 'high', 'max'])
      expect(model.reasoning?.defaultEffort).toBe('max')
      expect(deriveThinkingOptions(model)).toEqual(['default', 'low', 'high', 'max'])
      expect(deriveThinkingOptions(model)).not.toContain('none')
      expect(resolveReasoningEffortForModel(model, 'none')).toBe('low')
      expect(resolveReasoningEffortForModel(model, 'medium')).toBe('high')
    })

    it.each<[ReasoningEffortOption, 'low' | 'high' | 'max' | undefined]>([
      ['low', 'low'],
      ['high', 'high'],
      ['max', 'max'],
      ['medium', 'high'],
      ['minimal', 'low'],
      ['xhigh', 'max'],
      ['none', undefined],
      ['default', undefined],
      ['auto', undefined]
    ])('serializes %s over the Zhipu wire without ever sending thinking.type=disabled', async (selection, expected) => {
      const { model, profile } = resolveZhipuGlm54(providerId)
      const normalized = normalizeRequestedSelection(selection, model)
      const invocation = resolveReasoningInvocation({ selection: normalized, model, profile })
      const options = encodeReasoningInvocation(invocation)
      assert(isJSONObject(options))

      let body: Record<string, unknown> = {}
      const fetch: typeof globalThis.fetch = async (_input, init) => {
        body = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({
            id: 'chat_1',
            object: 'chat.completion',
            created: 0,
            model: 'glm-5.4',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          }),
          { headers: { 'content-type': 'application/json' } }
        )
      }

      const sdkModel = createZhipuProvider({ apiKey: 'test', baseURL: 'https://example.test/v4', fetch })('glm-5.4')
      await sdkModel.doGenerate({
        prompt,
        maxOutputTokens: 128,
        providerOptions: { zhipu: options }
      })

      expect(body.model).toBe('glm-5.4')
      if (expected) {
        expect(body.thinking).toEqual({ type: 'enabled' })
        expect(body.reasoning_effort).toBe(expected)
      } else {
        expect(body.thinking).toBeUndefined()
        expect(body.reasoning_effort).toBeUndefined()
      }
    })
  })
})
