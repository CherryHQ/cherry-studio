import { fileURLToPath } from 'node:url'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { isJSONObject } from '@ai-sdk/provider'
import { assert, describe, expect, it } from 'vitest'

import { RegistryLoader } from '@cherrystudio/provider-registry/node'
import { mergePresetModel, resolveReasoningProfileFromRegistry } from '@data/services/ProviderRegistryService'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { encodeReasoningInvocation, resolveReasoningInvocation } from '../../utils/reasoningSerializers'

const data = new URL('../../../../../packages/provider-registry/data/', import.meta.url)
const registry = new RegistryLoader({
  models: fileURLToPath(new URL('models.json', data)),
  providers: fileURLToPath(new URL('providers.json', data)),
  providerModels: fileURLToPath(new URL('provider-models.json', data))
})

function resolveCysuoModel(apiModelId: string) {
  const provider = registry.findProvider('cysuo')
  const offer = registry.findOverride('cysuo', apiModelId)
  assert(provider)
  assert(offer)
  const preset = registry.findModel(offer.modelId)
  assert(preset)
  const profile = resolveReasoningProfileFromRegistry({
    endpointType: 'openai-chat-completions',
    format: provider.endpointConfigs?.['openai-chat-completions']?.reasoningFormat,
    contract: offer.reasoningContracts?.['openai-chat-completions']
  })
  const support = profile.support ? { ...preset.reasoning, ...profile.support } : preset.reasoning
  return { model: mergePresetModel(preset, offer, 'cysuo', profile.wire, support), profile: profile.wire }
}

describe('Cysuo DeepSeek Chat requests', () => {
  it.each<[string, ReasoningEffortOption, string | undefined]>([
    ['deepseek-v4-pro', 'none', undefined],
    ['deepseek-v4-flash-0731', 'none', undefined],
    ['deepseek-v4-pro', 'medium', 'medium'],
    ['deepseek-v4-flash-0731', 'high', 'high'],
    ['deepseek-v4-flash-0731', 'low', 'high']
  ])('serializes %s with %s without an invalid none effort', async (apiModelId, selection, effort) => {
    const { model, profile } = resolveCysuoModel(apiModelId)
    if (apiModelId === 'deepseek-v4-flash-0731') {
      expect(model.reasoning?.selectableEfforts).toEqual(['none', 'high', 'max'])
    }
    const options = encodeReasoningInvocation(resolveReasoningInvocation({ selection, model, profile }))
    assert(isJSONObject(options))
    let body: Record<string, unknown> = {}
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      body = JSON.parse(String(init?.body))
      return new Response(
        JSON.stringify({
          id: 'chat_test',
          object: 'chat.completion',
          created: 0,
          model: apiModelId,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        }),
        { headers: { 'content-type': 'application/json' } }
      )
    }
    await createOpenAICompatible({ apiKey: 'test', baseURL: 'https://api.cysuo.com/v1', name: 'cysuo', fetch })(
      apiModelId
    ).doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      maxOutputTokens: 128,
      providerOptions: { cysuo: options }
    })

    expect(body.model).toBe(apiModelId)
    if (effort) {
      expect(body.reasoning_effort).toBe(effort)
      expect(body.thinking).toBeUndefined()
    } else {
      expect(body.thinking).toEqual({ type: 'disabled' })
      expect(body.reasoning_effort).toBeUndefined()
    }
  })
})
