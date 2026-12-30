import { resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { AiService } from '@main/ai/AiService'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle'
import { type CustomParameter, ENDPOINT_TYPE, MODEL_CAPABILITY, type UniqueModelId } from '@shared/data/types/model'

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasAdaptiveWithoutEffort(body: Record<string, unknown>, path: string): boolean {
  if (path.split('?')[0] !== '/v1/messages' || body.model !== 'claude-fable-5-2') return false
  if (!isPlainObject(body.thinking) || body.thinking.type !== 'adaptive') return false
  return (
    !isPlainObject(body.output_config) ||
    typeof body.output_config.effort !== 'string' ||
    body.output_config.effort.trim().length === 0
  )
}

describe('Anthropic adaptive thinking default effort end-to-end (@copilotkit/aimock)', () => {
  const dbh = setupTestDatabase()
  const ai = setupAiPipeline({
    wireTap: (body, path) =>
      hasAdaptiveWithoutEffort(body, path)
        ? Response.json(
            {
              type: 'error',
              error: {
                type: 'invalid_request_error',
                message:
                  'claude-fable-5-2 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort'
              }
            },
            { status: 400 }
          )
        : undefined
  })

  beforeEach(() => {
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

  function seedCustomAnthropicModel(modelId: string, customParameters?: CustomParameter[]) {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'custom-anthropic',
        presetProviderId: null,
        name: 'Custom Anthropic',
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'k1', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: {
            baseUrl: ai.baseUrl,
            adapterFamily: 'anthropic'
          }
        },
        defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      })
      .run()

    dbh.db
      .insert(userModelTable)
      .values({
        id: `custom-anthropic::${modelId}`,
        providerId: 'custom-anthropic',
        modelId,
        presetModelId: null,
        name: modelId,
        capabilities: [MODEL_CAPABILITY.REASONING, MODEL_CAPABILITY.FUNCTION_CALL],
        reasoning: {
          controls: [{ kind: 'effort', values: ['low', 'medium', 'high', 'xhigh', 'max'] }],
          selectableEfforts: ['low', 'medium', 'high', 'xhigh', 'max']
        },
        ...(customParameters ? { customParameters } : {}),
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
      })
      .run()
  }

  async function streamOrdinaryChat(uniqueModelId: UniqueModelId, conversationId: string): Promise<string> {
    const source = await mocks.ai!.streamText({
      uniqueModelId,
      conversation: { id: conversationId, topicId: `${conversationId}-topic` },
      trigger: 'submit-message',
      messages: [{ id: 'msg-1', role: 'user', parts: [{ type: 'text', text: 'Hi' }] }],
      reasoningEffort: 'default',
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

  it('rejects adaptive thinking without output_config.effort for claude-fable-5-2 (negative control)', async () => {
    ai.on({ model: 'claude-fable-5-2' }, { content: 'Should never arrive' })

    const run = await ai.stream({
      modelId: 'claude-fable-5-2',
      endpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      adapterFamily: 'anthropic',
      providerId: 'custom-anthropic',
      options: {
        providerOptions: {
          anthropic: { thinking: { type: 'adaptive', display: 'summarized' } }
        }
      }
    })

    expect(run.error).toBeDefined()
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].path).toBe('/v1/messages')
    expect(ai.wireRequests[0].status).toBe(400)
    expect(ai.wireRequests[0].body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(ai.wireRequests[0].body).not.toHaveProperty('output_config')
  })

  it('sends adaptive thinking with output_config.effort=high for claude-fable-5-2 at default tier', async () => {
    seedCustomAnthropicModel('claude-fable-5-2')
    ai.on({ model: 'claude-fable-5-2' }, { content: 'Fable adaptive response OK' })

    const text = await streamOrdinaryChat('custom-anthropic::claude-fable-5-2', 'conv-fable-default')

    expect(text).toBe('Fable adaptive response OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].path).toBe('/v1/messages')
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(ai.wireRequests[0].body.output_config).toEqual({ effort: 'high' })
  })

  it('omits thinking and output_config for claude-fable-5-2-fast at default tier', async () => {
    seedCustomAnthropicModel('claude-fable-5-2-fast')
    ai.on({ model: 'claude-fable-5-2-fast' }, { content: 'Fast default response OK' })

    const text = await streamOrdinaryChat('custom-anthropic::claude-fable-5-2-fast', 'conv-fable-fast-default')

    expect(text).toBe('Fast default response OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].path).toBe('/v1/messages')
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body).not.toHaveProperty('thinking')
    expect(ai.wireRequests[0].body).not.toHaveProperty('output_config')
  })

  it('preserves custom output_config.format alongside default effort on claude-fable-5-2', async () => {
    const format = { type: 'json_schema', schema: { type: 'object' } }
    seedCustomAnthropicModel('claude-fable-5-2', [
      { name: 'output_config', type: 'json', value: JSON.stringify({ format }) }
    ])
    ai.on({ model: 'claude-fable-5-2' }, { content: 'Structured adaptive response OK' })

    const text = await streamOrdinaryChat('custom-anthropic::claude-fable-5-2', 'conv-fable-output-config')

    expect(text).toBe('Structured adaptive response OK')
    expect(ai.wireRequests).toHaveLength(1)
    expect(ai.wireRequests[0].path).toBe('/v1/messages')
    expect(ai.wireRequests[0].status).toBe(200)
    expect(ai.wireRequests[0].body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
    expect(ai.wireRequests[0].body.output_config).toEqual({ format, effort: 'high' })
  })
})
