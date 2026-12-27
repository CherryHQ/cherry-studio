import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { createOpenAICompatible, type OpenAICompatibleProviderSettings } from '@ai-sdk/openai-compatible'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CustomFetchModule from '@main/ai/utils/customFetch'
import { ENDPOINT_TYPE, MODEL_CAPABILITY } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { resolveImageEndpoint, resolveWireModelId } from '../endpoint'
import { resolveSdkConfig } from '../sdkConfig'

const { resolveApiKeyMock, getRotatedApiKeyMock } = vi.hoisted(() => ({
  resolveApiKeyMock: vi.fn(),
  getRotatedApiKeyMock: vi.fn<() => string>()
}))

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: resolveApiKeyMock,
    getRotatedApiKey: getRotatedApiKeyMock,
    getAuthConfig: vi.fn(() => null)
  }
}))

vi.mock('@main/data/services/ProviderRegistryService', () => ({
  providerRegistryService: {
    isRegistryProvider: vi.fn(() => false)
  }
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

vi.mock('@main/ai/utils/customFetch', async () => {
  const actual = await vi.importActual<typeof CustomFetchModule>('@main/ai/utils/customFetch')
  return {
    ...actual,
    customFetch: (input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init)
  }
})

const { listModels } = await import('../listModels')

const servers: Server[] = []
const hits: Array<{ host: string; path: string }> = []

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

function readBody(request: IncomingMessage): Promise<void> {
  return new Promise((resolve, reject) => {
    request.on('data', () => undefined)
    request.on('end', () => resolve())
    request.on('error', reject)
  })
}

async function serveImageHost(label: string, catalog?: unknown): Promise<string> {
  const port = await listen(
    createServer((request: IncomingMessage, response: ServerResponse) => {
      void readBody(request).then(() => {
        const path = request.url ?? ''
        hits.push({ host: label, path })
        response.setHeader('content-type', 'application/json')
        if (request.method === 'GET' && path.endsWith('/models') && catalog) {
          response.end(JSON.stringify(catalog))
          return
        }
        if (request.method === 'POST' && (path.endsWith('/images/generations') || path.endsWith('/images/edits'))) {
          response.end(JSON.stringify({ data: [{ b64_json: 'QUJD' }] }))
          return
        }
        response.statusCode = 404
        response.end(JSON.stringify({ error: { message: `unexpected ${request.method} ${path}` } }))
      })
    })
  )
  return `http://127.0.0.1:${port}/v1`
}

async function importDiscoveredImageModel(provider: ReturnType<typeof makeProvider>) {
  const { models } = await listModels(provider, undefined, { throwOnError: true })
  const discovered = models.find((model) => model.apiModelId === 'qwen-image-3.0')
  if (!discovered?.apiModelId) throw new Error('Discovery did not return qwen-image-3.0')
  // Persist the same routing fields import writes onto the user model row.
  return makeModel({
    id: `${provider.id}::${discovered.apiModelId}`,
    providerId: provider.id,
    apiModelId: discovered.apiModelId,
    name: discovered.name ?? discovered.apiModelId,
    capabilities: discovered.capabilities ?? [MODEL_CAPABILITY.IMAGE_GENERATION],
    endpointTypes: discovered.endpointTypes,
    supportsChat: discovered.supportsChat,
    supportsStreaming: discovered.supportsStreaming ?? false
  })
}

async function requestImage(
  provider: ReturnType<typeof makeProvider>,
  model: ReturnType<typeof makeModel>,
  operation: 'generate' | 'edit'
) {
  const endpoint = resolveImageEndpoint(provider, model, operation)
  const { sdkConfig } = await resolveSdkConfig(provider, model, endpoint)
  const result = await createOpenAICompatible({
    ...(sdkConfig.providerSettings as OpenAICompatibleProviderSettings),
    fetch: globalThis.fetch
  })
    .imageModel(resolveWireModelId(model, endpoint.endpointType))
    .doGenerate({
      prompt: operation === 'edit' ? 'make it blue' : 'a red circle',
      n: 1,
      size: undefined,
      aspectRatio: undefined,
      seed: undefined,
      files: operation === 'edit' ? [{ type: 'file', mediaType: 'image/png', data: 'QUJD' }] : undefined,
      mask: undefined,
      providerOptions: {}
    })
  expect(result.images).toEqual(['QUJD'])
}

beforeEach(() => {
  vi.clearAllMocks()
  hits.length = 0
  resolveApiKeyMock.mockImplementation((_providerId: string, override?: string) => ({
    value: override ?? 'sk-test-key',
    apiKeySelection: override
      ? { attribution: 'unknown' }
      : { attribution: 'explicit', id: 'test-key', masked: 'sk-t****-key' }
  }))
  getRotatedApiKeyMock.mockReturnValue('sk-test-key')
})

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

describe('imported image transport routing', () => {
  const catalog = {
    data: [
      { id: 'glm-5.4', modalities: ['chat'] },
      { id: 'qwen-image-3.0', modalities: ['image'] }
    ]
  }

  it('sends prompt-only generation to the generation host and blank-override edits to the chat host', async () => {
    const chatHost = await serveImageHost('chat', catalog)
    const generationHost = await serveImageHost('generation')
    const provider = makeProvider({
      id: 'custom-compatible',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: chatHost },
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: generationHost }
      }
    })

    const model = await importDiscoveredImageModel(provider)
    expect(model).toMatchObject({
      capabilities: [MODEL_CAPABILITY.IMAGE_GENERATION],
      endpointTypes: [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION],
      supportsChat: false
    })

    await requestImage(provider, model, 'generate')
    await requestImage(provider, model, 'edit')

    expect(hits.filter((hit) => hit.path.includes('/images/'))).toEqual([
      { host: 'generation', path: '/v1/images/generations' },
      { host: 'chat', path: '/v1/images/edits' }
    ])
  })

  it('sends reference-image edits to an explicit edit host', async () => {
    const chatHost = await serveImageHost('chat', catalog)
    const generationHost = await serveImageHost('generation')
    const editHost = await serveImageHost('edit')
    const provider = makeProvider({
      id: 'custom-compatible',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: chatHost },
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: { baseUrl: generationHost },
        [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { baseUrl: editHost }
      }
    })

    const model = await importDiscoveredImageModel(provider)
    await requestImage(provider, model, 'generate')
    await requestImage(provider, model, 'edit')

    expect(hits.filter((hit) => hit.path.includes('/images/'))).toEqual([
      { host: 'generation', path: '/v1/images/generations' },
      { host: 'edit', path: '/v1/images/edits' }
    ])
  })
})
