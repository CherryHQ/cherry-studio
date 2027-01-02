import { resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import '@data/services/ProviderRegistryService'
import { AiService } from '@main/ai/AiService'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { resetReasoningParamRejectionCache } from '@main/ai/utils/reasoningParamFallback'
import { BaseService } from '@main/core/lifecycle'
import { translateService } from '@main/services/translate/translateService'
import { type CustomParameter, ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

const mocks = vi.hoisted(() => ({
  manager: undefined as AiStreamManager | undefined,
  ai: undefined as AiService | undefined
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory, defaultServiceInstances } = await import('@test-mocks/main/application')
  const overrides = {
    ...defaultServiceInstances,
    AiStreamManager: {
      streamPrompt: (input: Parameters<AiStreamManager['streamPrompt']>[0]) => mocks.manager!.streamPrompt(input),
      abort: (id: string) => mocks.manager!.abort(id, 'client disconnected')
    },
    AiService: {
      streamText: (input: Parameters<AiService['streamText']>[0]) => mocks.ai!.streamText(input)
    }
  }
  return mockApplicationFactory(overrides)
})

function isActiveEffort(value: unknown): boolean {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return normalized !== '' && normalized !== 'none' && normalized !== 'off' && normalized !== 'disabled'
}

function hasActiveReasoningWithSampling(body: Record<string, unknown>): boolean {
  const reasoning = body.reasoning
  const nestedEffort =
    reasoning !== null && typeof reasoning === 'object' && !Array.isArray(reasoning)
      ? (reasoning as { effort?: unknown }).effort
      : undefined
  const activeEffort = isActiveEffort(nestedEffort) || isActiveEffort(body.reasoning_effort)
  return activeEffort && (body.temperature !== undefined || body.top_p !== undefined)
}

describe('OpenAI reasoning sampling parameters end-to-end (@copilotkit/aimock)', () => {
  const dbh = setupTestDatabase()
  let reasoningRejection: { code: string; message: string; param?: string } | undefined
  const ai = setupAiPipeline({
    wireTap: (body) => {
      if (reasoningRejection && body.reasoning_effort) {
        return Response.json({ error: reasoningRejection }, { status: 400 })
      }
      return hasActiveReasoningWithSampling(body)
        ? Response.json(
            {
              error: {
                message: "Unsupported parameter: 'temperature' is not supported with this model.",
                type: 'invalid_request_error',
                param: 'temperature',
                code: 'unsupported_parameter'
              }
            },
            { status: 400 }
          )
        : undefined
    }
  })

  beforeEach(() => {
    reasoningRejection = undefined
    resetReasoningParamRejectionCache()
    MockMainPreferenceServiceUtils.resetMocks()
    BaseService.resetInstances()
    mocks.manager = new AiStreamManager()
    mocks.ai = new AiService()

    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', file ?? '')
        : getPath(key, file)
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function seedCherryInModel(customParameters?: CustomParameter[]) {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'cherryin',
        presetProviderId: 'cherryin',
        name: 'CherryIN',
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'k1', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_RESPONSES]: {
            baseUrl: ai.baseUrl,
            adapterFamily: 'cherryin'
          }
        },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_RESPONSES
      })
      .run()

    dbh.db
      .insert(userModelTable)
      .values({
        id: 'cherryin::openai/gpt-5.6-luna',
        providerId: 'cherryin',
        modelId: 'openai/gpt-5.6-luna',
        name: 'GPT-5.6 Luna',
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high'] }],
          selectableEfforts: ['none', 'low', 'medium', 'high']
        },
        parameters: {
          temperature: { supported: true },
          topP: { supported: true }
        },
        ...(customParameters ? { customParameters } : {}),
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_RESPONSES]
      })
      .run()
  }

  function seedChatModel(providerId: 'cherryin' | 'commandcode') {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        presetProviderId: providerId,
        name: providerId,
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'k1', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: ai.baseUrl,
            adapterFamily: providerId === 'commandcode' ? 'openai-compatible' : 'cherryin'
          }
        },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()

    dbh.db
      .insert(userModelTable)
      .values({
        id: `${providerId}::openai/gpt-5.5`,
        providerId,
        modelId: 'openai/gpt-5.5',
        name: 'GPT-5.5',
        capabilities: [MODEL_CAPABILITY.REASONING],
        reasoning: {
          controls: [{ kind: 'effort', values: ['none', 'low', 'medium', 'high'] }],
          selectableEfforts: ['none', 'low', 'medium', 'high']
        },
        parameters: {
          temperature: { supported: true },
          topP: { supported: true }
        },
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })
      .run()
  }

  it('rejects unstripped temperature alongside active reasoning (negative control)', async () => {
    ai.on({ model: 'openai/gpt-5.6-luna' }, { content: 'Should never arrive' })

    const run = await ai.stream({
      modelId: 'openai/gpt-5.6-luna',
      options: {
        temperature: 0.7,
        providerOptions: {
          openai: { reasoningEffort: 'medium', forceReasoning: true }
        }
      }
    })

    expect(run.error).toBeDefined()
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(400)
    expect(ai.wireRequests[0].body.temperature).toBe(0.7)
  })

  it('strips temperature and top_p on active reasoning and delivers provider output through AiService', async () => {
    seedCherryInModel()
    ai.on({ model: 'openai/gpt-5.6-luna' }, { content: 'Reasoning response OK' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'cherryin::openai/gpt-5.6-luna',
      conversation: { id: 'conv-openai-active-reasoning' },
      prompt: 'Hi',
      reasoningEffort: 'medium',
      callOverrides: { temperature: 0.7, topP: 0.9 }
    })

    expect(result.text).toBe('Reasoning response OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.reasoning).toEqual({ effort: 'medium' })
    expect(ai.wireRequests[0].body).not.toHaveProperty('temperature')
    expect(ai.wireRequests[0].body).not.toHaveProperty('top_p')
  })

  it('preserves temperature when reasoning is explicitly disabled and delivers provider output', async () => {
    seedCherryInModel()
    ai.on({ model: 'openai/gpt-5.6-luna' }, { content: 'Non-reasoning response OK' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'cherryin::openai/gpt-5.6-luna',
      conversation: { id: 'conv-openai-reasoning-off' },
      prompt: 'Hi',
      reasoningEffort: 'none',
      callOverrides: { temperature: 0.7 }
    })

    expect(result.text).toBe('Non-reasoning response OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.reasoning).toEqual({ effort: 'none' })
    expect(ai.wireRequests[0].body.temperature).toBe(0.7)
  })

  it('preserves Translate temperature when custom reasoning_effort disables reasoning', async () => {
    seedCherryInModel([{ name: 'reasoning_effort', type: 'string', value: 'none' }])
    ai.on({ model: 'openai/gpt-5.6-luna' }, { content: 'Translated with temperature' })
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.translate.enable_temperature': true,
      'feature.translate.temperature': 0.7,
      'feature.translate.reasoning_effort': 'medium'
    })

    const model = modelService.getByKey('cherryin', 'openai/gpt-5.6-luna')
    const params = translateService.resolveRequestParameters(model)
    expect(params.callOverrides.temperature).toBe(0.7)

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'cherryin::openai/gpt-5.6-luna',
      conversation: { id: 'conv-translate-reverse-override' },
      prompt: 'Translate: hello',
      reasoningEffort: params.reasoningEffort,
      callOverrides: params.callOverrides
    })

    expect(result.text).toBe('Translated with temperature')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.reasoning).toEqual({ effort: 'none' })
    expect(ai.wireRequests[0].body.temperature).toBe(0.7)
  })

  it('strips Translate temperature inside the pipeline when reasoning stays active', async () => {
    seedCherryInModel()
    ai.on({ model: 'openai/gpt-5.6-luna' }, { content: 'Translated with reasoning' })
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'feature.translate.enable_temperature': true,
      'feature.translate.temperature': 0.7,
      'feature.translate.reasoning_effort': 'medium'
    })

    const model = modelService.getByKey('cherryin', 'openai/gpt-5.6-luna')
    const params = translateService.resolveRequestParameters(model)
    expect(params.callOverrides.temperature).toBe(0.7)

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'cherryin::openai/gpt-5.6-luna',
      conversation: { id: 'conv-translate-active-reasoning' },
      prompt: 'Translate: hello',
      reasoningEffort: params.reasoningEffort,
      callOverrides: params.callOverrides
    })

    expect(result.text).toBe('Translated with reasoning')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.reasoning).toEqual({ effort: 'medium' })
    expect(ai.wireRequests[0].body).not.toHaveProperty('temperature')
  })

  it('ignores unserialized scoped openai.reasoning_effort when flat reasoning controls Responses', async () => {
    seedCherryInModel([
      { name: 'reasoning', type: 'json', value: { effort: 'none' } },
      { name: 'openai', type: 'json', value: { reasoning_effort: 'medium' } }
    ])
    ai.on({ model: 'openai/gpt-5.6-luna' }, { content: 'Flat reasoning off OK' })

    const offResult = await mocks.ai!.generateText({
      uniqueModelId: 'cherryin::openai/gpt-5.6-luna',
      conversation: { id: 'conv-schema-precedence-off' },
      prompt: 'Hi',
      callOverrides: { temperature: 0.7 }
    })

    expect(offResult.text).toBe('Flat reasoning off OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.reasoning).toEqual({ effort: 'none' })
    expect(ai.wireRequests[0].body.temperature).toBe(0.7)
  })

  it('omits temperature when flat reasoning is active even if ignored scoped openai.reasoning_effort is none', async () => {
    seedCherryInModel([
      { name: 'reasoning', type: 'json', value: { effort: 'medium' } },
      { name: 'openai', type: 'json', value: { reasoning_effort: 'none' } }
    ])
    ai.on({ model: 'openai/gpt-5.6-luna' }, { content: 'Flat reasoning medium OK' })

    const activeResult = await mocks.ai!.generateText({
      uniqueModelId: 'cherryin::openai/gpt-5.6-luna',
      conversation: { id: 'conv-schema-precedence-active' },
      prompt: 'Hi',
      callOverrides: { temperature: 0.7 }
    })

    expect(activeResult.text).toBe('Flat reasoning medium OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.reasoning).toEqual({ effort: 'medium' })
    expect(ai.wireRequests[0].body).not.toHaveProperty('temperature')
  })

  it('ignores omitted scoped openai.reasoningEffort on namespaced Responses when flat reasoning disables effort', async () => {
    seedCherryInModel([
      { name: 'reasoning', type: 'json', value: { effort: 'none' } },
      { name: 'openai', type: 'json', value: { reasoningEffort: 'medium' } }
    ])
    ai.on({ model: 'openai/gpt-5.6-luna' }, { content: 'Scoped effort omitted off OK' })

    const offResult = await mocks.ai!.generateText({
      uniqueModelId: 'cherryin::openai/gpt-5.6-luna',
      conversation: { id: 'conv-scoped-camel-omitted-off' },
      prompt: 'Hi',
      callOverrides: { temperature: 0.7 }
    })

    expect(offResult.text).toBe('Scoped effort omitted off OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.reasoning).toEqual({ effort: 'none' })
    expect(ai.wireRequests[0].body.temperature).toBe(0.7)
  })

  it('omits temperature when flat reasoning is active even if omitted scoped openai.reasoningEffort is none', async () => {
    seedCherryInModel([
      { name: 'reasoning', type: 'json', value: { effort: 'medium' } },
      { name: 'openai', type: 'json', value: { reasoningEffort: 'none' } }
    ])
    ai.on({ model: 'openai/gpt-5.6-luna' }, { content: 'Scoped effort omitted active OK' })

    const activeResult = await mocks.ai!.generateText({
      uniqueModelId: 'cherryin::openai/gpt-5.6-luna',
      conversation: { id: 'conv-scoped-camel-omitted-active' },
      prompt: 'Hi',
      callOverrides: { temperature: 0.7 }
    })

    expect(activeResult.text).toBe('Scoped effort omitted active OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.reasoning).toEqual({ effort: 'medium' })
    expect(ai.wireRequests[0].body).not.toHaveProperty('temperature')
  })

  async function streamReasoningChat() {
    seedChatModel('commandcode')
    ai.on({ model: 'openai/gpt-5.5' }, { content: 'Recovered response' })

    const source = await mocks.ai!.streamText({
      uniqueModelId: 'commandcode::openai/gpt-5.5',
      conversation: { id: 'retry-chat', topicId: 'retry-topic' },
      trigger: 'submit-message',
      messages: [{ id: 'msg', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      reasoningEffort: 'high',
      requestOptions: { signal: new AbortController().signal }
    })
    if (source.kind !== 'chunks') throw new Error('Expected a chat stream')
    let text = ''
    for await (const chunk of source.stream) {
      if (chunk.type === 'error') throw new Error(chunk.errorText)
      if (chunk.type === 'text-delta') text += chunk.delta
    }

    return text
  }

  it('delivers the chat stream after an invalid_reasoning_effort rejection without a parameter path', async () => {
    reasoningRejection = { code: 'invalid_reasoning_effort', message: 'Model does not support reasoning effort.' }
    const text = await streamReasoningChat()

    expect(ai.wireRequests.map(({ status }) => status)).toEqual([400, 200])
    const [first, retry] = ai.wireRequests
    expect(first.path).toBe('/v1/chat/completions')
    const { reasoning_effort: effort, ...withoutEffort } = first.body
    expect(effort).toBe('high')
    expect(withoutEffort).toMatchObject({ model: 'openai/gpt-5.5', stream: true })
    expect(retry.path).toBe(first.path)
    expect(retry.body).toEqual(withoutEffort)
    expect(text).toBe('Recovered response')
  })

  it('surfaces an explicit model rejection without retrying the chat stream', async () => {
    reasoningRejection = { code: 'invalid_reasoning_effort', param: 'model', message: 'Invalid model' }

    await expect(streamReasoningChat()).rejects.toThrow('Invalid model')
    expect(ai.wireRequests.map(({ status }) => status)).toEqual([400])
  })

  it('sends off for Command Code Chat Completions and preserves sampling', async () => {
    seedChatModel('commandcode')
    ai.on({ model: 'openai/gpt-5.5' }, { content: 'Ready' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'commandcode::openai/gpt-5.5',
      conversation: { id: 'commandcode-off' },
      prompt: 'Hi',
      reasoningEffort: 'none',
      callOverrides: { temperature: 0.7, topP: 0.9 }
    })

    expect(result.text).toBe('Ready')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].body).toMatchObject({ reasoning_effort: 'off', temperature: 0.7, top_p: 0.9 })
  })

  it('strips blank reasoningEffort and omits conflicting temperature on compatible Chat Completions end-to-end', async () => {
    seedChatModel('cherryin')
    ai.on({ model: 'openai/gpt-5.5' }, { content: 'Compatible chat reasoning OK' })

    const result = await mocks.ai!.generateText({
      uniqueModelId: 'cherryin::openai/gpt-5.5',
      conversation: { id: 'conv-compatible-chat-blank-effort' },
      prompt: 'Hi',
      callOverrides: {
        temperature: 0.7,
        providerOptions: { cherryin: { reasoningEffort: '   ', reasoning_effort: 'medium' } }
      }
    })

    expect(result.text).toBe('Compatible chat reasoning OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].path).toBe('/v1/chat/completions')
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.reasoning_effort).toBe('medium')
    expect(ai.wireRequests[0].body).not.toHaveProperty('temperature')
  })
})
