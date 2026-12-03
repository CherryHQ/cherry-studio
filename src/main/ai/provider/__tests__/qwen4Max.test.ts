import { fileURLToPath } from 'node:url'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { isJSONObject } from '@ai-sdk/provider'
import { assert, describe, expect, it } from 'vitest'

import { RegistryLoader } from '@cherrystudio/provider-registry/node'
import { mergePresetModel, resolveReasoningProfileFromRegistry } from '@data/services/ProviderRegistryService'

import { encodeReasoningInvocation, resolveReasoningInvocation } from '../../utils/reasoningSerializers'

const data = new URL('../../../../../packages/provider-registry/data/', import.meta.url)
const registry = new RegistryLoader({
  models: fileURLToPath(new URL('models.json', data)),
  providers: fileURLToPath(new URL('providers.json', data)),
  providerModels: fileURLToPath(new URL('provider-models.json', data))
})
const modelId = 'qwen4-max'
const endpoint = 'openai-chat-completions'

describe.each(['dashscope', 'qwencloud'])('Qwen4-Max on %s', (providerId) => {
  it.each(['low', 'high', 'xhigh', 'none'] as const)('sends the documented request for %s', async (selection) => {
    const preset = registry.findModel(modelId)
    const override = registry.findOverride(providerId, modelId)
    const config = registry.findProvider(providerId)?.endpointConfigs?.[endpoint]
    assert(preset && override && config?.baseUrl)

    const profile = resolveReasoningProfileFromRegistry({
      endpointType: endpoint,
      format: config.reasoningFormat,
      contract: override.reasoningContracts?.[endpoint]
    })
    const model = mergePresetModel(preset, override, providerId, profile.wire, profile.support)
    expect(model.reasoning?.selectableEfforts).toEqual(['none', 'low', 'high', 'xhigh'])
    expect(model.reasoning?.defaultEffort).toBe('high')

    const invocation = resolveReasoningInvocation({ selection, model, profile: profile.wire })
    const options = encodeReasoningInvocation(invocation)
    assert(isJSONObject(options))

    const fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body.model).toBe(modelId)
      expect(body.enable_thinking).toBe(selection !== 'none')
      expect(body.reasoning_effort).toBe(selection === 'none' ? undefined : selection)
      expect(body).not.toHaveProperty('thinking_budget')
      return Response.json({ choices: [{ message: { role: 'assistant', content: 'Answer' }, finish_reason: 'stop' }] })
    }
    const sdkModel = createOpenAICompatible({ name: providerId, baseURL: config.baseUrl, fetch })(modelId)
    await sdkModel.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
      providerOptions: { [providerId]: options }
    })
  })
})
