import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import sharp from 'sharp'
import { describe, expect, it, onTestFinished } from 'vitest'

import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import { AiService } from '@main/ai/AiService'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { isVisionModel } from '@shared/utils/model'

describe('Ollama vision sync', () => {
  const dbh = setupTestDatabase()
  const ai = setupAiPipeline({ wireTap: true })

  it('sends the attached PNG after syncing and reloading an existing custom tag', async () => {
    const tag = 'custom:latest'
    const endpoint = ENDPOINT_TYPE.OLLAMA_CHAT
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'ollama',
        name: 'Ollama',
        isEnabled: true,
        orderKey: 'a0',
        endpointConfigs: { [endpoint]: { baseUrl: ai.url, adapterFamily: 'ollama' } },
        defaultChatEndpoint: endpoint
      })
      .run()
    const [saved] = modelService.create([{ dto: { providerId: 'ollama', modelId: tag } }])
    expect(isVisionModel(saved)).toBe(false)
    modelService.reconcileForProvider('ollama', { toAdd: [], toRemove: [], ollamaVisionIds: [saved.id] })

    const image = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } })
      .png()
      .toBuffer()
    const png = image.toString('base64')
    MockApplicationUtils.setService('FileManager', {
      getById: async () => ({ ext: 'png' }),
      read: async () => ({ content: png, mime: 'image/png' })
    })
    onTestFinished(() => MockApplicationUtils.clearService('FileManager'))
    ai.on({ model: tag }, { content: 'A red square' })

    // Pass only the saved ID so AiService has to reload the model before routing the attachment.
    const result = await new AiService().streamText({
      uniqueModelId: saved.id,
      conversation: { id: 'ollama-vision', topicId: 'ollama-vision' },
      trigger: 'submit-message',
      requestOptions: { maxRetries: 0, signal: new AbortController().signal },
      messages: [
        {
          id: 'm1',
          role: 'user',
          parts: [
            { type: 'text', text: 'Describe this image' },
            {
              type: 'file',
              filename: 'shot.png',
              mediaType: 'image/png',
              url: 'file:///mock/shot.png',
              providerMetadata: { cherry: { fileEntryId: 'shot' } }
            }
          ]
        }
      ]
    })
    if (result.kind !== 'chunks') throw new Error('Expected Ollama stream chunks')
    let text = ''
    for await (const chunk of result.stream) {
      if (chunk.type === 'error') throw new Error(chunk.errorText)
      if (chunk.type === 'text-delta') text += chunk.delta
    }
    const request = ai.wireRequests.find((request) => request.path === '/api/chat')
    expect(request?.body).toMatchObject({
      model: tag,
      messages: expect.arrayContaining([expect.objectContaining({ role: 'user', images: [png] })])
    })
    expect(text).toBe('A red square')
  })
})
