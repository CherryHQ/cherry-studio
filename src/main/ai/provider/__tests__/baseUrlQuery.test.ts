import { once } from 'node:events'
import { createServer } from 'node:http'

import { createAnthropic } from '@ai-sdk/anthropic'
import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { net } from 'electron'
import { expect, it, vi } from 'vitest'

import { inferAdapterFamily } from '@cherrystudio/provider-registry'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { providerToAiSdkConfig } from '../config'
import { createOllamaWithImageModel } from '../custom/ollama/ollamaProvider'
import { listModels } from '../listModels'

vi.mock('@main/data/services/ProviderService', () => ({
  providerService: {
    resolveApiKey: () => ({ value: 'fixture', apiKeySelection: { attribution: 'unknown' } }),
    getRotatedApiKey: () => 'fixture'
  }
}))

const chat = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
it.each([
  [chat, 'custom', '/query/v1?qa=1', '/query/v1/chat/completions?qa=1', '/query/v1/models?qa=1'],
  [chat, 'custom', '', '/v1/chat/completions', '/v1/models'],
  [chat, 'custom', '/query/v1', '/query/v1/chat/completions', '/query/v1/models'],
  [chat, 'custom', '/query/v1/', '/query/v1/chat/completions', '/query/v1/models'],
  [chat, 'custom', '/query#', '/query/chat/completions', '/query/models'],
  [ENDPOINT_TYPE.OPENAI_RESPONSES, 'custom', '/query/v1?qa=1', '/query/v1/responses?qa=1', '/query/v1/models?qa=1'],
  [
    ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
    'anthropic',
    '/query/v1?qa=1',
    '/query/v1/messages?qa=1',
    '/query/v1/models?qa=1&limit=1000'
  ],
  [
    ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT,
    'gemini',
    '/query?qa=1',
    '/query/v1beta/models/test:streamGenerateContent?alt=sse&qa=1',
    '/query/v1beta/models?qa=1'
  ],
  [ENDPOINT_TYPE.OLLAMA_CHAT, 'ollama', '/prefix/api/v1', '/prefix/api/chat', '/prefix/api/tags'],
  [ENDPOINT_TYPE.OLLAMA_CHAT, 'ollama', '/prefix/api/v1?qa=1', '/prefix/api/chat?qa=1', '/prefix/api/tags?qa=1'],
  [ENDPOINT_TYPE.OLLAMA_CHAT, 'ollama', '/prefix/api/v1#', '/prefix/api/v1/chat', '/prefix/api/tags'],
  [ENDPOINT_TYPE.OLLAMA_CHAT, 'ollama', '/api/chat#', '/api/chat', '/api/tags'],
  [ENDPOINT_TYPE.OLLAMA_CHAT, 'ollama', '/api/chat?qa=1#', '/api/chat?qa=1', '/api/tags?qa=1'],
  [ENDPOINT_TYPE.OLLAMA_CHAT, 'ollama', '/query/v1?qa=1', '/query/api/chat?qa=1', '/query/api/tags?qa=1']
] as const)('sends %s and lists models at %s %s', async (endpoint, id, base, post, get) => {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    req.resume()
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ models: [], data: [] }))
    } else if (endpoint === chat) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
        })
      )
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end()
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener')
  vi.mocked(net.fetch).mockImplementation((input, init) => fetch(input, init))
  try {
    const baseUrl = `http://127.0.0.1:${address.port}${base}`
    const provider = makeProvider({
      id,
      defaultChatEndpoint: endpoint,
      endpointConfigs: { [endpoint]: { baseUrl, adapterFamily: inferAdapterFamily(endpoint) } }
    })
    const config = await providerToAiSdkConfig(provider, makeModel({ providerId: id, endpointTypes: [endpoint] }))
    expect(config.providerId).toBe(
      {
        [chat]: 'openai-compatible',
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: 'openai',
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: 'anthropic',
        [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: 'google',
        [ENDPOINT_TYPE.OLLAMA_CHAT]: 'ollama'
      }[endpoint]
    )
    const settings = config.providerSettings
    const options = { prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hello' }] }] }
    if (config.providerId === 'openai-compatible') {
      const result = await createOpenAICompatible(settings as Parameters<typeof createOpenAICompatible>[0])(
        'test'
      ).doGenerate(options)
      expect(result.content).toContainEqual(expect.objectContaining({ text: 'ok' }))
    } else {
      const model =
        config.providerId === 'openai'
          ? createOpenAI(settings as Parameters<typeof createOpenAI>[0]).responses('test')
          : config.providerId === 'anthropic'
            ? createAnthropic(settings as Parameters<typeof createAnthropic>[0])('test')
            : config.providerId === 'google'
              ? createGoogleGenerativeAI(settings as Parameters<typeof createGoogleGenerativeAI>[0])('test')
              : createOllamaWithImageModel(settings as Parameters<typeof createOllamaWithImageModel>[0])('test')
      const { stream } = await model.doStream(options)
      await stream.cancel()
    }
    await listModels(provider, undefined, { throwOnError: true })
    expect(requests).toEqual(['POST ' + post, 'GET ' + get])
  } finally {
    vi.mocked(net.fetch).mockReset()
    server.close()
    server.closeAllConnections()
  }
})

it('does not apply the gateway query again on redirect', async () => {
  const provider = makeProvider({ endpointConfigs: { [chat]: { baseUrl: 'https://gateway.test/v1?qa=1' } } })
  const config = await providerToAiSdkConfig(provider, makeModel({ providerId: provider.id, endpointTypes: [chat] }))
  const transport = vi.mocked(net.fetch)
  transport
    .mockResolvedValueOnce(Response.redirect('https://other.test/path', 307))
    .mockResolvedValueOnce(new Response('ok'))
  try {
    await config.providerSettings.fetch!('https://gateway.test/v1/chat/completions')
    expect(transport.mock.calls.map(([target]) => target)).toEqual([
      'https://gateway.test/v1/chat/completions?qa=1',
      'https://other.test/path'
    ])
  } finally {
    transport.mockReset()
  }
})

it('preserves raw gateway parameters when following Gemini pagination', async () => {
  const endpoint = ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
  const provider = makeProvider({
    id: 'gemini',
    defaultChatEndpoint: endpoint,
    endpointConfigs: { [endpoint]: { baseUrl: 'https://gateway.test/v1beta/?tag=a%20b&tag=c+d' } }
  })
  const transport = vi.mocked(net.fetch)
  transport
    .mockResolvedValueOnce(Response.json({ models: [], nextPageToken: 'a/2+=' }))
    .mockResolvedValueOnce(Response.json({ models: [] }))
  try {
    await listModels(provider, undefined, { throwOnError: true })
    expect(transport.mock.calls.map(([target]) => target)).toEqual([
      'https://gateway.test/v1beta/models?tag=a%20b&tag=c+d',
      'https://gateway.test/v1beta/models?tag=a%20b&tag=c+d&pageToken=a%2F2%2B%3D'
    ])
  } finally {
    transport.mockReset()
  }
})
