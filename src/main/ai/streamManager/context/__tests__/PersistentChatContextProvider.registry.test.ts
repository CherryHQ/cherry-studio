import { writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase, withRoot } from '@test-helpers/db'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { bundledCatalog } from '@cherrystudio/provider-registry/data'
import { REGISTRY_SCHEMA_VERSION } from '@cherrystudio/provider-registry/node'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { createUniqueModelId } from '@shared/data/types/model'
import { isGatewayRoutableModel, isNonChatModel } from '@shared/utils/model'

import { PersistentChatContextProvider } from '../PersistentChatContextProvider'

describe('persistent compression with a cached catalog predating realtimeOnly', () => {
  const dbh = setupTestDatabase()
  const ai = setupAiPipeline({ wireTap: true })
  const audio = createUniqueModelId('openrouter', 'openai/gpt-audio')

  beforeEach(() => {
    const cache = dirname(dbh.sqlite.name)
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(app, 'getVersion').mockReturnValue('2.2.11')
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.override' ? resolve(cache, file ?? '') : getPath(key, file)
    )
    const models = bundledCatalog.models.models
      .filter(({ id }) => id === 'gpt-realtime-2' || id === 'gpt-audio')
      .map((model) => ({ ...model, realtimeOnly: undefined }))
    writeFileSync(resolve(cache, 'models.json'), JSON.stringify({ version: 'legacy', models }))
    writeFileSync(resolve(cache, 'provider-models.json'), JSON.stringify(bundledCatalog.providerModels))
    writeFileSync(
      resolve(cache, 'manifest.json'),
      JSON.stringify({
        schemaVersion: REGISTRY_SCHEMA_VERSION,
        revision: 166,
        sourceAppVersion: '2.2.11',
        minAppVersion: '2.0.0',
        files: { 'models.json': 'legacy', 'provider-models.json': bundledCatalog.providerModels.version }
      })
    )
    providerRegistryService.clearCache()
    expect(providerRegistryService.getCatalogVersion('models.json')).toBe('legacy')

    for (const [providerId, presetModelId] of [
      ['gateway', 'gpt-realtime-2'],
      ['openrouter', 'gpt-audio']
    ]) {
      const modelId = `openai/${presetModelId}`
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId,
          presetProviderId: providerId,
          name: providerId,
          isEnabled: true,
          orderKey: providerId,
          endpointConfigs: { 'openai-chat-completions': { baseUrl: ai.baseUrl, adapterFamily: 'openai' } },
          defaultChatEndpoint: 'openai-chat-completions'
        })
        .run()
      dbh.db
        .insert(userModelTable)
        .values({
          id: createUniqueModelId(providerId, modelId),
          providerId,
          modelId,
          presetModelId,
          isEnabled: true,
          orderKey: 'a0',
          contextWindow: 8192
        })
        .run()
    }
    dbh.db.insert(topicTable).values({ id: 'topic-1', activeNodeId: 'reply', orderKey: 'a0' }).run()
    dbh.db
      .insert(messageTable)
      .values(
        withRoot('topic-1', [
          {
            id: 'first',
            topicId: 'topic-1',
            parentId: null,
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'old message '.repeat(1200) }] }
          },
          {
            id: 'reply',
            topicId: 'topic-1',
            parentId: 'first',
            role: 'assistant',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'prior reply' }] }
          }
        ])
      )
      .run()
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.enabled', true)
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.threshold_percent', 30)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    providerRegistryService.clearCache()
    MockMainPreferenceServiceUtils.resetMocks()
  })

  async function dispatch(compressionModel: string) {
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.model_id', compressionModel)
    const prepared = await new PersistentChatContextProvider().prepareDispatch(
      { id: 'wc:1', onChunk: vi.fn(), onDone: vi.fn(), onPaused: vi.fn(), onError: vi.fn(), isAlive: () => true },
      {
        trigger: 'submit-message',
        topicId: 'topic-1',
        parentAnchorId: 'reply',
        mentionedModelIds: [audio],
        userMessageParts: [{ type: 'text', text: 'Continue' }]
      },
      { hasLiveStream: false }
    )
    return prepared.models[0]
  }

  it('excludes realtime models from chat and gateway routing and warns before summarizing', async () => {
    const realtime = modelService.getByKey('gateway', 'openai/gpt-realtime-2')
    expect(isNonChatModel(realtime)).toBe(true)
    expect(isGatewayRoutableModel(realtime)).toBe(false)
    const model = await dispatch(realtime.id)
    expect(model.compactionAnchors).toMatchObject([
      { data: { status: 'failed', phase: 'turn-start', reason: 'model-unavailable' } }
    ])
    expect(ai.wireRequests).toHaveLength(0)
  })

  it('summarizes history using an audio-capable chat model', async () => {
    ai.on({ model: 'openai/gpt-audio' }, { content: 'Saved summary' })
    const model = await dispatch(audio)
    expect(ai.wireRequests[0]).toMatchObject({ body: { model: 'openai/gpt-audio' }, status: 200 })
    expect(model.compactionAnchors).toMatchObject([
      { data: { status: 'done', summary: expect.stringContaining('Saved summary') } }
    ])
    expect(model.request.messages?.[0].parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: expect.stringContaining('Saved summary') })
    )
  })
})
