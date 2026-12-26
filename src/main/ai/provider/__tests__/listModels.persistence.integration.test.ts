import { createServer, type Server } from 'node:http'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Use bundled registry data rather than the application mock's /mock paths.
vi.mock('@main/data/services/utils/registryDataPaths', () => ({
  resolveRegistryPaths: () => ({
    models: `${process.cwd()}/packages/provider-registry/data/models.json`,
    providers: `${process.cwd()}/packages/provider-registry/data/providers.json`,
    providerModels: `${process.cwd()}/packages/provider-registry/data/provider-models.json`
  })
}))

vi.mock('@data/dataApiDataChange', () => ({
  notifyDataApiDataChange: vi.fn()
}))

vi.mock('@main/services/VertexAiService', () => ({
  vertexAiService: {
    getAuthHeaders: vi.fn()
  }
}))

vi.mock('@main/services/CopilotService', () => ({
  copilotService: {
    getToken: vi.fn()
  }
}))

import type * as CustomFetchModule from '@main/ai/utils/customFetch'

// Listing issues its HTTP through `customFetch` (Electron `net.fetch`, the Chromium stack),
// which has no Chromium behind it under Vitest. Delegate to Node's fetch so the real
// loopback server below stays reachable; the transport is not what this suite exercises.
vi.mock('@main/ai/utils/customFetch', async () => {
  const actual = await vi.importActual<typeof CustomFetchModule>('@main/ai/utils/customFetch')
  return {
    ...actual,
    customFetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init)
  }
})

import { modelService } from '@data/services/ModelService'
import '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { isAgentModelSelectable } from '@shared/ai/agentRuntimeCapabilities'
import { CreateModelSchema } from '@shared/data/api/schemas/models'
import { ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY, type Model, parseUniqueModelId } from '@shared/data/types/model'
import { isEditImageModel, isNonChatModel } from '@shared/utils/model'

const { listModels } = await import('../listModels')

const servers: Server[] = []

async function listen(server: Server): Promise<number> {
  servers.push(server)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server did not expose a TCP port')
  return address.port
}

function toValidatedCreateModelDto(providerId: string, model: Partial<Model>) {
  const modelId = model.apiModelId ?? (model.id ? parseUniqueModelId(model.id).modelId : '')
  return CreateModelSchema.parse({
    providerId,
    modelId,
    name: model.name,
    ...(model.group !== undefined ? { group: model.group } : {}),
    ...(model.capabilities?.length ? { capabilities: [...model.capabilities] } : {}),
    ...(model.inputModalities?.length ? { inputModalities: [...model.inputModalities] } : {}),
    ...(model.outputModalities?.length ? { outputModalities: [...model.outputModalities] } : {}),
    ...(model.endpointTypes?.length ? { endpointTypes: [...model.endpointTypes] } : {}),
    ...(model.contextWindow ? { contextWindow: model.contextWindow } : {})
  })
}

describe('listModels — OpenAI-compatible persistence integration', () => {
  setupTestDatabase()

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()))
          })
      )
    )
  })

  it('decodes raw HTTP /v2/models JSON, persists via SQLite ModelService, and enforces chat/edit/generation flags on read-back', async () => {
    const requestedUrls: string[] = []
    const port = await listen(
      createServer((request, response) => {
        requestedUrls.push(request.url ?? '')
        response.setHeader('content-type', 'application/json')
        if (request.url !== '/v2/models') {
          response.writeHead(404)
          response.end(JSON.stringify({ error: { message: 'unexpected route' } }))
          return
        }
        response.end(
          JSON.stringify({
            data: [
              { id: 'agnes-chat-2.5' },
              { id: 'custom-omni', supported_endpoints: ['/v2/chat/completions'] },
              { id: 'custom-omni', supported_endpoints: ['/v1/videos'] },
              { id: 'custom-mixed', type: 'chat' },
              { id: 'custom-mixed', supported_endpoints: ['/v1/videos'] },
              { id: 'agnes-video-2.5-flash', supported_endpoints: ['/v1/videos'] },
              { id: 'agnes-image-2.5-flash', supported_endpoints: ['/v1/images/generations'] },
              { id: 'custom-media', output_modalities: ['video'] },
              { id: 'custom-media', output_modalities: ['image'] },
              { id: 'custom-editor', task: 'image-edit' },
              { id: 'custom-editor', output_modalities: ['image'] },
              { id: 'agnes-image-edit', supported_endpoints: ['/v1/images/edits'] }
            ]
          })
        )
      })
    )

    const provider = providerService.create({
      providerId: 'agnes-custom',
      name: 'Agnes Custom',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: `http://127.0.0.1:${port}/v2` }
      }
    })

    const { models: listed } = await listModels(provider, undefined, { throwOnError: true })
    expect(requestedUrls).toEqual(['/v2/models'])

    const dtos = listed.map((model) => toValidatedCreateModelDto(provider.id, model))
    modelService.create(dtos.map((dto) => ({ dto })))

    const savedById = new Map(modelService.list({ providerId: provider.id }).map((model) => [model.apiModelId, model]))

    for (const id of ['agnes-chat-2.5', 'custom-omni', 'custom-mixed']) {
      const saved = savedById.get(id)
      expect(saved, `expected ${id} to be persisted`).toBeDefined()
      expect(isNonChatModel(saved!), `expected ${id} to remain chat-capable`).toBe(false)
      expect(isAgentModelSelectable('pi-durable', saved!, provider), `expected ${id} selectable in pi-durable`).toBe(
        true
      )
      expect(isAgentModelSelectable('claude-code', saved!, provider), `expected ${id} selectable in claude-code`).toBe(
        true
      )
    }

    for (const id of ['agnes-video-2.5-flash', 'agnes-image-2.5-flash', 'custom-media']) {
      const saved = savedById.get(id)
      expect(saved, `expected ${id} to be persisted`).toBeDefined()
      expect(isNonChatModel(saved!), `expected ${id} to be non-chat`).toBe(true)
      expect(isAgentModelSelectable('pi-durable', saved!, provider), `expected ${id} blocked in pi-durable`).toBe(false)
      expect(isAgentModelSelectable('claude-code', saved!, provider), `expected ${id} blocked in claude-code`).toBe(
        false
      )
    }

    expect(savedById.get('custom-media')).toMatchObject({
      endpointTypes: [ENDPOINT_TYPE.OPENAI_VIDEO_GENERATION],
      capabilities: [MODEL_CAPABILITY.VIDEO_GENERATION],
      outputModalities: [MODALITY.VIDEO]
    })

    for (const id of ['custom-editor', 'agnes-image-edit']) {
      const saved = savedById.get(id)
      expect(saved, `expected ${id} to be persisted`).toBeDefined()
      expect(saved).toMatchObject({
        endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT],
        capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
        inputModalities: [MODALITY.IMAGE],
        outputModalities: [MODALITY.IMAGE]
      })
      expect(isEditImageModel(saved!), `expected ${id} to be an image-edit model`).toBe(true)
      expect(isNonChatModel(saved!), `expected ${id} to be non-chat`).toBe(true)
      expect(isAgentModelSelectable('pi-durable', saved!, provider), `expected ${id} blocked in pi-durable`).toBe(false)
      expect(isAgentModelSelectable('claude-code', saved!, provider), `expected ${id} blocked in claude-code`).toBe(
        false
      )
    }
  })
})
