import { setupTestDatabase } from '@test-helpers/db'
import { generateText, streamText } from 'ai'
import { net } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { extensionRegistry } from '@cherrystudio/model-runtime/runtime'
import { userProviderTable } from '@data/db/schemas/userProvider'
import '@data/services/ProviderRegistryService'
import { providerService } from '@data/services/ProviderService'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { resolveWebToolRoutes } from '@shared/utils/provider'

import { makeModel } from '../../__tests__/fixtures'
import { buildCapabilityProviderOptions } from '../../utils/options'
import { resolveAiSdkProviderId, resolveEffectiveEndpoint } from '../endpoint'
import '../factory'
import { resolveSdkConfig } from '../sdkConfig'

const fetch = vi.mocked(net.fetch)
const chatEndpoint = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
const answer = 'The search found an example [1].'
const source = { title: 'Example', url: 'https://example.com' }
const searchResults = {
  type: 'search_results',
  queries: ['example'],
  results: [{ id: 1, ...source, source: 'web' }]
}
const message = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text: answer, annotations: [] }]
}
const response = {
  id: 'resp_1',
  object: 'response',
  model: 'perplexity/sonar',
  created_at: 1,
  status: 'completed',
  usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  output: [searchResults, message]
}

function streamResponse() {
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.reasoning.search_results', results: searchResults.results },
    { type: 'response.output_text.delta', item_id: message.id, output_index: 1, content_index: 0, delta: answer },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { type: 'response.completed', response }
  ]
  const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

afterEach(() => fetch.mockReset())

describe('Perplexity Agent API HTTP boundary', () => {
  const dbh = setupTestDatabase()

  it.each([
    { scenario: 'model probe', modelId: 'perplexity/sonar', probe: true },
    { scenario: 'search disabled', modelId: 'perplexity/sonar' },
    { scenario: 'streaming with search enabled', modelId: 'perplexity/sonar', search: true },
    { scenario: 'Agent preset', modelId: 'low' },
    { scenario: 'bare Sonar ID', modelId: 'sonar-pro' },
    {
      scenario: 'saved proxy host and explicit endpoint pin',
      modelId: 'perplexity/sonar',
      host: 'https://proxy.example'
    }
  ])('uses the native Agent API for $scenario', async ({ modelId, probe, search, host }) => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'perplexity',
        presetProviderId: 'perplexity',
        name: 'Perplexity',
        orderKey: 'a0',
        isEnabled: true,
        apiKeys: [{ id: 'key', key: 'test-key', isEnabled: true }],
        endpointConfigs: host ? { [chatEndpoint]: { baseUrl: host } } : undefined
      })
      .run()
    const provider = providerService.getByProviderId('perplexity')
    const model = makeModel({
      id: `perplexity::${modelId}`,
      apiModelId: modelId,
      providerId: provider.id,
      endpointTypes: host ? [chatEndpoint] : undefined
    })
    fetch.mockImplementation(async (url) => {
      if (String(url).endsWith('/chat/completions')) {
        return Response.json(
          { error: { code: 'agent_api_migration_required', message: 'Use /v1/agent' } },
          { status: 403 }
        )
      }
      return search ? streamResponse() : Response.json(response)
    })

    const endpoint = resolveEffectiveEndpoint(provider, model)
    const { sdkConfig } = await resolveSdkConfig(provider, model, endpoint)
    const sdkProvider = await extensionRegistry.createProvider(sdkConfig.providerId, sdkConfig.providerSettings)
    const sdkModel = sdkProvider.languageModel(sdkConfig.modelId)
    const routes = resolveWebToolRoutes(model, provider, {
      webSearchEnabled: search ?? false,
      clientSearchAvailable: true,
      clientFetchAvailable: false,
      modelToolsPreferred: true,
      endpointType: endpoint.endpointType
    })
    const providerOptions = probe
      ? undefined
      : buildCapabilityProviderOptions(
          model,
          provider,
          { enableReasoning: false, enableGenerateImage: false, enableWebSearch: routes.webSearch === 'server' },
          {
            aiSdkProviderId: resolveAiSdkProviderId(provider, endpoint.endpointType),
            runtimeProviderId: sdkConfig.providerId,
            providerOptionsKey: sdkConfig.providerOptionsKey,
            endpointType: endpoint.endpointType,
            reasoning: { kind: 'omit', selection: 'default', emissions: [] }
          }
        )
    const options = { model: sdkModel, providerOptions, prompt: probe ? 'Hi' : 'Find an example', maxRetries: 0 }
    const result = search ? streamText({ ...options, onError: () => {} }) : generateText(options)
    const output = Promise.resolve(result).then(async (result) => ({
      text: await result.text,
      sources: await result.sources
    }))
    const [completed] = await Promise.allSettled([output])

    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    expect(String(url)).toBe(`${host ?? 'https://api.perplexity.ai'}/v1/agent`)
    expect(String(url)).not.toContain('/chat/completions')
    expect(init?.method).toBe('POST')
    const headers = new Headers(init?.headers)
    expect(headers.get('authorization')).toBe('Bearer test-key')
    expect(headers.get('x-pplx-integration')).toBe('cherry-studio')

    const body = JSON.parse(String(init?.body))
    if (modelId === 'low') {
      expect(body.preset).toBe('low')
      expect(body).not.toHaveProperty('model')
    } else {
      expect(body.model).toBe(modelId)
      expect(body).not.toHaveProperty('preset')
    }
    if (search) {
      expect(body.tools).toEqual([{ type: 'web_search' }])
    } else {
      expect(body).not.toHaveProperty('tools')
    }
    expect(completed).toMatchObject({
      status: 'fulfilled',
      value: { text: answer, sources: [expect.objectContaining({ sourceType: 'url', ...source })] }
    })
  })
})
