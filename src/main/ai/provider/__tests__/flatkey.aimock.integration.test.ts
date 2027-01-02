import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest'

import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { AiService } from '@main/ai/AiService'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isEditImageModel } from '@shared/utils/model'

const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

/** Rows of Flatkey's public `/v1/models`, one for each way the list describes a model. */
const LISTED = [
  { id: 'glm-5.4', supported_endpoint_types: ['anthropic'] },
  { id: 'qwen3.8-flash', supported_endpoint_types: ['openai'] },
  { id: 'gpt-image-2.6-flare', supported_endpoint_types: ['image-generation'] },
  { id: 'seedream-4-5', supported_endpoint_types: ['image-generation'] },
  { id: 'seedream-5-0', supported_endpoint_types: ['image-generation'] },
  { id: 'seedream-5-0-flash', supported_endpoint_types: ['image-generation'] },
  { id: 'seedream-5-0-pro', supported_endpoint_types: ['image-generation'] },
  { id: 'gemini-3-pro-image', supported_endpoint_types: ['gemini', 'openai'] },
  { id: 'gemini-2.5-flash-image', supported_endpoint_types: ['openai'] },
  { id: 'typesafe/jev-1.13', supported_endpoint_types: ['openai'] },
  { id: 'seedance-2.5', supported_endpoint_types: ['openai-video'] },
  { id: 'sonilo-video-to-music', supported_endpoint_types: ['video-to-music'] }
]

const json = (body: unknown) => Response.json(body)

describe('Flatkey', () => {
  const dbh = setupTestDatabase()
  const ai = setupAiPipeline({
    wireTap: (_body, path) => {
      if (path.endsWith('/models')) return json({ object: 'list', data: LISTED })
      if (path.includes('/images/')) return json({ created: 1, data: [{ b64_json: PIXEL }] })
      if (path.includes(':generateContent')) {
        return json({
          candidates: [
            {
              content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: PIXEL } }] },
              finishReason: 'STOP'
            }
          ]
        })
      }
      return undefined
    }
  })
  let service: AiService | undefined

  beforeEach(() => {
    const preset = { adapterFamily: 'newapi' as const }
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'flatkey',
        presetProviderId: 'flatkey',
        name: 'Flatkey',
        isEnabled: true,
        orderKey: 'a0',
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { ...preset, baseUrl: ai.url },
          [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: preset,
          [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: preset,
          [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: preset,
          [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: preset
        },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()
    MockApplicationUtils.setService('FileManager', { createInternalEntry: async () => ({ id: 'picture' }) })
    onTestFinished(() => MockApplicationUtils.clearService('FileManager'))
    service ??= new AiService()
  })

  /** Lists the models and stores them with their catalog data, like "Sync models" does. */
  async function sync(): Promise<Map<string, Model>> {
    const { models: listed } = await service!.listModels({ providerId: 'flatkey', throwOnError: true })
    const provider = providerRegistryService.getEffectiveProviderContext('flatkey')
    const stored = modelService.create(
      listed.map(({ apiModelId = '', endpointTypes }) => ({
        dto: { providerId: 'flatkey', modelId: apiModelId, endpointTypes },
        registryData: providerRegistryService.resolveModel(provider, apiModelId)
      }))
    )
    return new Map(stored.map((model) => [model.apiModelId ?? '', model]))
  }

  const sentTo = () => ai.wireRequests.map(({ path }) => path).filter((path) => !path.endsWith('/models'))

  it('syncs only models that a Cherry request can reach', async () => {
    const models = await sync()

    expect([...models.keys()].sort()).toEqual([
      'gemini-3-pro-image',
      'glm-5.4',
      'gpt-image-2.6-flare',
      'qwen3.8-flash',
      'seedream-4-5',
      'seedream-5-0',
      'seedream-5-0-flash',
      'seedream-5-0-pro'
    ])
  })

  it('offers picture editing for GPT Image and Gemini, not for Seedream', async () => {
    const models = await sync()

    const editable = [...models.values()].filter(isEditImageModel).map(({ apiModelId }) => apiModelId)
    expect(editable.sort()).toEqual(['gemini-3-pro-image', 'gpt-image-2.6-flare'])
  })

  it.each([
    ['seedream-5-0', '/v1/images/generations', undefined],
    ['seedream-5-0-pro', '/v1/images/generations', undefined],
    ['gpt-image-2.6-flare', '/v1/images/generations', undefined],
    ['gpt-image-2.6-flare', '/v1/images/edits', [`data:image/png;base64,${PIXEL}`]],
    ['gemini-3-pro-image', '/v1beta/models/gemini-3-pro-image:generateContent', undefined]
  ])('sends a picture request for %s to %s', async (modelId, path, inputImages) => {
    const model = (await sync()).get(modelId)!

    const { files } = await service!.generateImage({
      uniqueModelId: model.id,
      prompt: 'a lighthouse',
      paramValues: {},
      ...(inputImages ? { inputImages } : {}),
      requestOptions: { maxRetries: 0 }
    } as Parameters<AiService['generateImage']>[0])

    expect(files).toEqual([{ id: 'picture' }])
    expect(sentTo()).toEqual([path])
  })

  it.each([
    ['glm-5.4', '/v1/messages'],
    ['qwen3.8-flash', '/v1/chat/completions']
  ])('streams a chat with %s over %s', async (modelId, path) => {
    const model = (await sync()).get(modelId)!
    ai.on({ model: modelId }, { content: 'Hello from the relay' })

    const result = await service!.streamText({
      uniqueModelId: model.id,
      conversation: { id: 'flatkey', topicId: 'flatkey' },
      trigger: 'submit-message',
      requestOptions: { maxRetries: 0, signal: new AbortController().signal },
      messages: [{ id: 'm1', role: 'user', parts: [{ type: 'text', text: 'Say hello' }] }]
    })
    if (result.kind !== 'chunks') throw new Error('Expected stream chunks')
    let text = ''
    for await (const chunk of result.stream) {
      if (chunk.type === 'error') throw new Error(chunk.errorText)
      if (chunk.type === 'text-delta') text += chunk.delta
    }

    expect(text).toBe('Hello from the relay')
    expect(sentTo()).toEqual([path])
  })
})
