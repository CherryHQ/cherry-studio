import { generateText, streamText } from 'ai'
import { net } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { extensionRegistry } from '@cherrystudio/ai-core/provider'
import { bundledCatalog } from '@cherrystudio/provider-registry/data'
import { resolveWebToolRoutes } from '@shared/utils/provider'

import { makeModel, makeProvider } from '../../__tests__/fixtures'
import { buildProviderBuiltinWebSearchConfig } from '../../utils/websearch'
import { resolveEffectiveEndpoint } from '../endpoint'
import '../factory'
import { normalizePerplexityResponsesResponse } from '../perplexityResponses'
import { resolveSdkConfig } from '../sdkConfig'

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: () => ({ value: 'test-key', apiKeySelection: { attribution: 'unknown' } })
  }
}))

const fetch = vi.mocked(net.fetch)

const preset = bundledCatalog.providers.providers.find(({ id }) => id === 'perplexity')!
const provider = makeProvider({
  id: preset.id,
  defaultChatEndpoint: preset.defaultChatEndpoint ?? undefined,
  endpointConfigs: preset.endpointConfigs,
  serverTools: preset.serverTools
})
const model = makeModel({ id: 'perplexity::perplexity/sonar', apiModelId: 'perplexity/sonar', providerId: provider.id })
const answer = 'The search found an example [1].'
const searchResults = {
  type: 'search_results',
  queries: ['example'],
  results: [{ id: '1', title: 'Example', url: 'https://example.com', source: 'web' }]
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
  model: model.apiModelId,
  created_at: 1,
  status: 'completed',
  usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
  output: [searchResults, message]
}

function streamResponse() {
  const events = [
    { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
    { type: 'response.reasoning.search_results', results: searchResults.results },
    { type: 'response.output_item.added', output_index: 0, item: searchResults },
    { type: 'response.output_item.done', output_index: 0, item: searchResults },
    { type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } },
    { type: 'response.output_text.delta', item_id: message.id, output_index: 1, content_index: 0, delta: answer },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { type: 'response.completed', response }
  ]
  const body = events.map((event) => `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`).join('')
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}

afterEach(() => fetch.mockReset())

describe('Perplexity Responses HTTP boundary', () => {
  it.each(['non-streaming', 'streaming'] as const)('sends a bare web search tool and reads %s text', async (mode) => {
    fetch.mockImplementation(async (url) => {
      if (String(url).endsWith('/chat/completions')) {
        return Response.json(
          { error: { code: 'agent_api_migration_required', message: 'Use /v1/responses' } },
          { status: 403 }
        )
      }
      return mode === 'streaming' ? streamResponse() : Response.json(response)
    })

    const endpoint = resolveEffectiveEndpoint(provider, model)
    const { sdkConfig } = await resolveSdkConfig(provider, model, endpoint)
    const sdkProvider = await extensionRegistry.createProvider(sdkConfig.providerId, sdkConfig.providerSettings)
    const sdkModel = sdkProvider.languageModel(sdkConfig.modelId)
    const routes = resolveWebToolRoutes(model, provider, {
      webSearchEnabled: true,
      clientSearchAvailable: true,
      clientFetchAvailable: false,
      modelToolsPreferred: true,
      endpointType: endpoint.endpointType
    })
    const searchConfig = buildProviderBuiltinWebSearchConfig(
      sdkConfig.providerId,
      { maxResults: 50, excludeDomains: [] },
      model,
      provider
    )
    const capability = await extensionRegistry.resolveToolCapability(
      sdkConfig.providerId,
      'webSearch',
      sdkModel.provider
    )
    const tools =
      routes.webSearch === 'server' && capability && searchConfig
        ? capability.factory(capability.provider)(searchConfig.openai ?? {}).tools
        : undefined
    const options = { model: sdkModel, tools, prompt: 'Search for an example', maxRetries: 0 }

    if (mode === 'streaming') {
      const result = streamText({ ...options, includeRawChunks: true, onError: () => {} })
      const parts = await Array.fromAsync(result.fullStream)
      expect(parts.filter(({ type }) => type === 'error')).toEqual([])
      expect(await result.text).toBe(answer)
      expect(parts.filter(({ type }) => type === 'raw')).not.toEqual([])
    } else {
      await expect(generateText(options)).resolves.toMatchObject({ text: answer })
    }

    expect(fetch).toHaveBeenCalledTimes(1)
    const [url, init] = fetch.mock.calls[0]
    expect(String(url)).toBe('https://api.perplexity.ai/v1/responses')
    expect(init?.method).toBe('POST')
    const body = JSON.parse(String(init?.body))
    expect(body.model).toBe('perplexity/sonar')
    expect(body.tools).toEqual([{ type: 'web_search' }])
  })

  it('returns the original SSE response', async () => {
    const upstream = streamResponse()

    expect(await normalizePerplexityResponsesResponse(upstream)).toBe(upstream)
  })
})
