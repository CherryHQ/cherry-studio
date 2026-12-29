import { writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase, withRoot } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { tool } from 'ai'
import { app } from 'electron'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { bundledCatalog } from '@cherrystudio/provider-registry/data'
import { REGISTRY_SCHEMA_VERSION } from '@cherrystudio/provider-registry/node'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { messageService } from '@data/services/MessageService'
import { modelService } from '@data/services/ModelService'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { AiService } from '@main/ai/AiService'
import { Agent, buildAgentParams } from '@main/ai/runtime/aiSdk'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle'
import { processMessage } from '@main/features/apiGateway/proxyStream'
import { createUniqueModelId } from '@shared/data/types/model'
import { isGatewayRoutableModel, isNonChatModel } from '@shared/utils/model'

import { PersistentChatContextProvider } from '../PersistentChatContextProvider'

describe('persistent compression with a cached catalog predating realtimeOnly', () => {
  const dbh = setupTestDatabase()
  const ai = setupAiPipeline({
    wireTap: (body) =>
      body.model === 'qwen3-omni-flash' && body.stream !== true
        ? Response.json({ error: { message: 'Streaming required' } }, { status: 400 })
        : undefined
  })
  const audio = createUniqueModelId('openrouter', 'openai/gpt-audio')
  const turbo = createUniqueModelId('qwencloud', 'qwen-omni-turbo')

  beforeEach(() => {
    const cache = dirname(dbh.sqlite.name)
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(app, 'getVersion').mockReturnValue('2.2.11')
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.override' ? resolve(cache, file ?? '') : getPath(key, file)
    )
    const models = bundledCatalog.models.models
      .filter(({ id }) => ['gpt-realtime-2', 'gpt-audio', 'qwen3-omni-flash', 'qwen-omni-turbo'].includes(id))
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
      ['openrouter', 'gpt-audio'],
      ['qwencloud', 'qwen3-omni-flash']
    ]) {
      const modelId = providerId === 'qwencloud' ? presetModelId : `openai/${presetModelId}`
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
    dbh.db
      .insert(userModelTable)
      .values({
        id: turbo,
        providerId: 'qwencloud',
        modelId: 'qwen-omni-turbo',
        presetModelId: 'qwen-omni-turbo',
        isEnabled: true,
        orderKey: 'a1'
      })
      .run()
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

  it.each([
    [audio, 'openai/gpt-audio'],
    ['qwencloud::qwen3-omni-flash', 'qwen3-omni-flash']
  ])('summarizes history using %s', async (id, modelId) => {
    ai.on({ model: modelId }, { content: 'Saved summary' })
    const model = await dispatch(id)
    expect(ai.wireRequests[0]).toMatchObject({ body: { model: modelId, stream: true }, status: 200 })
    expect(model.compactionAnchors).toMatchObject([
      { data: { status: 'done', summary: expect.stringContaining('Saved summary') } }
    ])
    expect(model.request.messages?.[0].parts).toContainEqual(
      expect.objectContaining({ type: 'text', text: expect.stringContaining('Saved summary') })
    )
  })

  it('respects a compressor output ceiling below the usual minimum at turn start', async () => {
    ai.on({ model: 'qwen-omni-turbo' }, { content: 'Saved summary' })
    const model = await dispatch(turbo)
    expect(ai.wireRequests[0].body).toMatchObject({ model: 'qwen-omni-turbo', stream: true, max_tokens: 2048 })
    expect(model.compactionAnchors).toMatchObject([{ data: { status: 'done', summary: 'Saved summary' } }])
  })

  it.each(['tool continuation', 'overflow retry', 'failed tool-loop summary'])(
    'caps the streaming summary on %s',
    async (scenario) => {
      await startManager()
      MockMainPreferenceServiceUtils.setPreferenceValue('chat.context_settings.compress.model_id', turbo)
      const failed = scenario === 'failed tool-loop summary'
      ai.on(
        { model: 'qwen-omni-turbo' },
        failed ? { error: { message: 'Unavailable' }, status: 400 } : { content: 'Earlier context' }
      )
      let first = true
      ai.on({ model: 'openai/gpt-audio' }, () => {
        if (!first) return { content: 'Continued answer' }
        first = false
        return scenario === 'overflow retry'
          ? { error: { message: 'context_length_exceeded' }, status: 400 }
          : { toolCalls: [{ name: 'lookup', arguments: '{}' }] }
      })
      const { sdkConfig, plugins, hookParts, options } = await buildAgentParams({
        request: { conversation: { id: 'topic-1', topicId: 'topic-1' }, messageId: 'reply' },
        signal: undefined,
        provider: providerService.getByProviderId('openrouter'),
        model: modelService.getByKey('openrouter', 'openai/gpt-audio')
      })
      const agent = new Agent({
        ...sdkConfig,
        plugins,
        hookParts,
        options,
        tools: { lookup: tool({ inputSchema: z.object({}), execute: async () => 'evidence '.repeat(3000) }) }
      })
      const result = await agent.generate(
        {
          messages: [
            { role: 'user', content: 'old '.repeat(600) },
            { role: 'assistant', content: 'prior reply' },
            { role: 'user', content: 'Continue' }
          ]
        },
        undefined,
        'stream'
      )
      expect(ai.wireRequests[1].body).toMatchObject({ model: 'qwen-omni-turbo', stream: true, max_tokens: 2048 })
      const continued = JSON.stringify(ai.wireRequests[2].body.messages)
      expect(continued).toContain(failed ? 'old old old' : 'Earlier context')
      if (scenario !== 'overflow retry') expect(continued).toContain('evidence')
      expect(result.text).toBe('Continued answer')
    }
  )

  it.each([
    [{ content: 'Truncated summary', finishReason: 'length' }, 'summary-failed'],
    [{ error: { message: 'Model not found' }, status: 404 }, 'model-unavailable']
  ] as const)('keeps the original history when a streaming compressor fails with %j', async (response, reason) => {
    ai.on({ model: 'qwen3-omni-flash' }, response)
    const model = await dispatch('qwencloud::qwen3-omni-flash')
    expect(model.compactionAnchors).toMatchObject([{ data: { status: 'failed', reason } }])
    expect(model.request.messages?.[0].id).toBe('first')
    expect(messageService.getById('reply').compactionSummary).toBeNull()
  })

  async function startManager() {
    BaseService.resetInstances()
    const manager = new AiStreamManager()
    MockApplicationUtils.setService('AiStreamManager', manager)
    MockApplicationUtils.setService('AiService', new AiService())
    onTestFinished(async () => {
      await manager._doDestroy()
      MockApplicationUtils.resetServices()
    })
    await manager._doInit()
    return manager
  }

  it('rejects realtime gateway requests locally and forwards audio chat to the provider', async () => {
    await startManager()
    const chat = (model: string) =>
      processMessage({
        params: { model, messages: [{ role: 'user', content: 'Hi' }], stream: false },
        inputFormat: 'openai',
        outputFormat: 'openai'
      })
    await expect(chat('gateway:openai/gpt-realtime-2')).rejects.toMatchObject({ status: 400 })
    expect(ai.wireRequests).toHaveLength(0)
    ai.on({ model: 'openai/gpt-audio' }, { content: 'Gateway reply' })
    const response = await chat('openrouter:openai/gpt-audio')
    expect(await response.json()).toMatchObject({ choices: [{ message: { content: 'Gateway reply' } }] })
    expect(ai.wireRequests).toMatchObject([{ body: { model: 'openai/gpt-audio' } }])
  })

  it('continues with full history and persists one unavailable-compressor warning with the reply', async () => {
    const manager = await startManager()
    MockMainPreferenceServiceUtils.setPreferenceValue(
      'chat.context_settings.compress.model_id',
      'gateway::openai/gpt-realtime-2'
    )
    ai.on({ model: 'openai/gpt-audio' }, { content: 'Continued reply' })
    await manager.dispatchCommand({
      trigger: 'submit-message',
      topicId: 'topic-1',
      parentAnchorId: 'reply',
      mentionedModelIds: [audio],
      userMessageParts: [{ type: 'text', text: 'Continue' }]
    })
    const [user] = messageService.getChildrenByParentId('reply')
    await vi.waitFor(() => {
      const [reply] = messageService.getChildrenByParentId(user.id)
      expect(reply.status).toBe('success')
      expect(
        reply.data.parts?.filter((part) => part.type === 'data-compaction-anchor' || part.type === 'text')
      ).toMatchObject([
        { type: 'data-compaction-anchor', data: { status: 'failed', reason: 'model-unavailable' } },
        { type: 'text', text: 'Continued reply' }
      ])
    })
    expect(ai.wireRequests).toMatchObject([
      {
        body: {
          model: 'openai/gpt-audio',
          messages: expect.arrayContaining([expect.objectContaining({ role: 'assistant', content: 'prior reply' })])
        }
      }
    ])
  })
})
