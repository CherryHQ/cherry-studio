import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { setupAiPipeline } from '@test-helpers/ai'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils as preferences } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { defineServerPlugin, type ServerPluginContext } from '@cherrystudio/plugin-sdk/server'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { redactionAuditService } from '@data/services/RedactionAuditService'
import { AiService } from '@main/ai/AiService'
import { redactionService } from '@main/ai/redaction/RedactionService'
import { modelRouterRegistry } from '@main/ai/routing'
import { BaseService } from '@main/core/lifecycle'
import { officialAccess } from '@main/features/plugins/package/official/access'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'
import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

import { PluginRegistryService } from '../PluginRegistryService'

describe('official plugin model calls through Cherry', () => {
  const dbh = setupTestDatabase()
  const ai = setupAiPipeline({ wireTap: true })
  const providerId = 'plugin-test'
  const chat = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
  const image = ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION
  const model = 'quick-text'
  const uniqueModelId = `${providerId}::${model}` as const
  let api: ServerPluginContext['model']
  let staged: Awaited<ReturnType<PluginRegistryService['preparePlugin']>>
  let root: string

  beforeEach(async () => {
    BaseService.resetInstances()
    preferences.resetMocks()
    redactionService.sessions.clearAll()
    root = mkdtempSync(join(tmpdir(), 'plugin-model-'))
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', file ?? '')
        : join(root, key, file ?? '')
    )
    MockApplicationUtils.setService('AiService', new AiService())
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId,
        name: providerId,
        isEnabled: true,
        orderKey: 'a0',
        apiKeys: [{ id: 'key', key: 'aimock-key', isEnabled: true }],
        endpointConfigs: {
          [chat]: { baseUrl: ai.baseUrl, adapterFamily: 'openai' },
          [image]: { baseUrl: ai.rawBaseUrl, adapterFamily: 'openai' }
        },
        defaultChatEndpoint: chat
      })
      .run()
    for (const [modelId, endpoint, capability] of [
      [model, chat, MODEL_CAPABILITY.FUNCTION_CALL],
      ['painting', image, MODEL_CAPABILITY.IMAGE_GENERATION]
    ] as const) {
      dbh.db
        .insert(userModelTable)
        .values({
          id: `${providerId}::${modelId}`,
          providerId,
          modelId,
          name: modelId,
          capabilities: [capability],
          isEnabled: true,
          supportsStreaming: false,
          orderKey: 'a0',
          endpointTypes: [endpoint]
        })
        .run()
    }
    preferences.setPreferenceValue('chat.default_model_id', uniqueModelId)
    preferences.setPreferenceValue('feature.quick_assistant.model_id', null)
    preferences.setPreferenceValue('feature.paintings.default_model_id', 'plugin-test::painting')
    const registry = new PluginRegistryService()
    registry.registerProtectedDataPathsProvider(() => [])
    const id = 'cherry.writer'
    const access = { ...officialAccess(id, ['model.generate', 'model.image.generate']), displayName: 'Writer' }
    staged = await registry.preparePlugin(
      defineServerPlugin({
        id,
        setup(ctx) {
          api = ctx.model
        }
      }),
      1,
      new AbortController().signal,
      undefined,
      undefined,
      access
    )
    staged.publish(new Map())
  })

  afterEach(async () => {
    await staged?.dispose()
    modelRouterRegistry.clearForTest()
    MockApplicationUtils.clearService('AiService')
    MockApplicationUtils.clearService('FileManager')
    preferences.resetMocks()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })

  it.each(['default', 'quick'] as const)(
    'resolves Auto in the %s slot before sending a single tool-free request',
    async (slot) => {
      preferences.setPreferenceValue(
        slot === 'quick' ? 'feature.quick_assistant.model_id' : 'chat.default_model_id',
        CHERRY_CLOUD_AUTO_MODEL_ID
      )
      modelRouterRegistry.register({
        modelId: CHERRY_CLOUD_AUTO_MODEL_ID,
        agentConversationId: (id) => id,
        route: async () => ({
          uniqueModelId,
          fallbackModelIds: [],
          shouldSwitchModel: () => false,
          answeredModelId: () => uniqueModelId,
          commit: () => {},
          wrapAttempt: (base) => base
        })
      })
      ai.on({ model }, { content: 'fix: restore the title' })
      await expect(api.generateText({ model: slot, prompt: 'Summarize changes' })).resolves.toBe(
        'fix: restore the title'
      )
      expect(ai.wireRequests).toHaveLength(1)
      expect(ai.wireRequests[0].body.model).toBe(model)
      expect(ai.wireRequests[0].body.tools).toBeUndefined()
    }
  )

  it('redacts a concrete-model prompt and identifies the calling plugin in the audit', async () => {
    vi.spyOn(redactionService, 'getSettings').mockReturnValue({
      ...DEFAULT_REDACTION_SETTINGS,
      enabled: true,
      exemptLocalModels: false,
      failureMode: 'fail-closed'
    })
    const audit = vi.spyOn(redactionAuditService, 'enqueueRequestAudit').mockImplementation(() => {})
    ai.on({ model }, { content: 'Updated metadata' })
    await expect(api.generateText({ model: 'default', prompt: 'Change owner@example.test' })).resolves.toBe(
      'Updated metadata'
    )
    expect(JSON.stringify(ai.wireRequests[0].body)).not.toContain('owner@example.test')
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ sourceName: 'Writer', sourceType: 'chat', status: 'redacted' })
    )
  })

  it('does not retry or disclose a rejected provider response', async () => {
    ai.nextRequestError(401, { message: 'sensitive details' })
    await expect(api.generateText({ model: 'quick', prompt: 'Summarize changes' })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
      message: expect.not.stringContaining('sensitive details')
    })
    expect(ai.wireRequests).toHaveLength(1)
  })

  it('discards the reply if the request is cancelled during generation', async () => {
    const controller = new AbortController()
    ai.on(
      {
        model,
        predicate: () => {
          controller.abort()
          return true
        }
      },
      { content: 'late' }
    )
    await expect(
      api.generateText({ model: 'quick', prompt: 'Summarize changes', signal: controller.signal })
    ).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(controller.signal.aborted).toBe(true)
  })

  it.each([
    {
      result: 'returns a valid PNG',
      payload: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      valid: true
    },
    { result: 'rejects non-image data', payload: Buffer.from('invalid raster').toString('base64'), valid: false }
  ])('$result from a successful image endpoint', async ({ payload, valid }) => {
    ai.onRawJson('painting', { created: 1, data: [{ b64_json: payload }] })
    let saved = ''
    const read = vi.fn(async () => ({ content: saved, mime: 'image/png' }))
    MockApplicationUtils.setService('FileManager', {
      createInternalEntry: async ({ data }: { data: string }) => {
        saved = data.split(',')[1]
        return { id: 'generated', origin: 'internal', size: Buffer.byteLength(saved, 'base64') }
      },
      read
    })
    const result = api.generateImage({ prompt: 'A lake' })
    if (valid) await expect(result).resolves.toEqual([{ mimeType: 'image/png', base64: payload }])
    else await expect(result).rejects.toMatchObject({ code: 'UNAVAILABLE' })
    expect(saved).toBe(payload)
    expect(read).toHaveBeenCalledOnce()
  })
})
