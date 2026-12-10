import { describe, expect, it, vi } from 'vitest'

import {
  createAihubmix,
  createDashScopeProvider,
  createDmxapiProvider,
  createGatewayWithImageModel,
  createKimiWebSearchToolFor,
  createMinimaxProvider,
  createModelscopeProvider,
  createMoonshotProvider,
  createNewApi,
  createOllamaWithImageModel,
  createOvmsProvider,
  createPpioProvider,
  createSiliconProvider,
  createTokenhubProvider,
  createZhipuProvider
} from '../providers'

describe('@cherrystudio/model-runtime/providers', () => {
  it('constructs all portable custom providers cleanly', () => {
    const moonshot = createMoonshotProvider({ apiKey: 'test-key' })
    expect(moonshot.languageModel('kimi-k2').provider).toBe('moonshot.chat')
    expect(moonshot.embeddingModel('emb').provider).toBe('moonshot.embedding')
    expect(() => moonshot.imageModel('img')).toThrow()

    const zhipu = createZhipuProvider({ apiKey: 'test-key' })
    expect(zhipu.languageModel('glm-4.5').provider).toBe('zhipu.chat')
    expect(zhipu.imageModel('cogview-4').provider).toBe('zhipu.image')

    const minimax = createMinimaxProvider({ apiKey: 'test-key' })
    expect(minimax.imageModel('image-01').provider).toBe('minimax.image')

    const silicon = createSiliconProvider({ apiKey: 'test-key' })
    expect(silicon.imageModel('Kolors').provider).toBe('silicon.image')

    expect(() => createOvmsProvider({})).toThrow()
    const customFetch = vi.fn(
      async () => new Response(JSON.stringify({ data: [{ url: 'https://ovms/out.png' }] }), { status: 200 })
    )
    const ovms = createOvmsProvider({
      baseURL: 'http://localhost:8000/v3',
      imageBaseURL: 'http://localhost:8001',
      fetch: customFetch
    })
    expect(ovms.languageModel('qwen').provider).toBe('ovms.chat')
    expect(ovms.imageModel('sdxl').provider).toBe('ovms')

    const dashscope = createDashScopeProvider({
      apiKey: 'test-key',
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    })
    expect(dashscope.languageModel('qwen-plus').provider).toBe('dashscope.chat')
    expect(dashscope.rerankingModel('gte-rerank-v2').provider).toBe('dashscope.rerank')

    const modelscope = createModelscopeProvider({
      apiKey: 'test-key',
      baseURL: 'https://api-inference.modelscope.cn/v1'
    })
    expect(modelscope.imageModel('flux').provider).toBe('modelscope')

    const ppio = createPpioProvider({ apiKey: 'test-key', baseURL: 'https://api.ppinfra.com/v3/openai' })
    expect(ppio.imageModel('glm-image').provider).toBe('ppio')

    const tokenhub = createTokenhubProvider({ apiKey: 'test-key', baseURL: 'https://tokenhub.tencentmaas.com/v1' })
    expect(tokenhub.imageModel('hy-image-v3').provider).toBe('tokenhub')

    const ollama = createOllamaWithImageModel({ baseURL: 'http://127.0.0.1:11434/api' })
    expect(ollama.imageModel('x/z-image-turbo').provider).toBe('ollama')

    const gateway = createGatewayWithImageModel({ apiKey: 'test-key' })
    expect(gateway.imageModel('google/gemini-2.5-flash-image').provider).toBe('gateway.google.image')

    const newapi = createNewApi({
      apiKey: 'test-key',
      baseURL: 'https://newapi.example.com/v1',
      endpointType: 'anthropic'
    })
    expect(newapi.languageModel('claude-sonnet-4-5').provider).toBe('newapi.anthropic')

    const aihubmix = createAihubmix({ apiKey: 'test-key' })
    expect(aihubmix.languageModel('claude-sonnet-4-5').provider).toBe('aihubmix.anthropic')
    expect(aihubmix.imageModel('gpt-image-1').provider).toBe('aihubmix.image')

    const dmxapi = createDmxapiProvider({ apiKey: 'test-key', baseURL: 'https://www.dmxapi.com/v1' })
    expect(dmxapi.languageModel('claude-sonnet-4-5').provider).toBe('dmxapi.anthropic')
    expect(dmxapi.imageModel('doubao-seedream-4-5').provider).toBe('dmxapi')
  })

  it('executes Kimi formula web search tool through injected fetch', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ status: 'succeeded', context: { encrypted_output: 'opaque-payload' } }), {
          status: 200
        })
    )
    const webSearchTool = createKimiWebSearchToolFor({
      apiKey: 'secret',
      baseURL: 'https://api.moonshot.cn/v1/',
      fetch: fetchMock
    })

    const result = await webSearchTool.execute?.({ query: 'cherry studio' }, { toolCallId: 'c1', messages: [] })
    expect(result).toBe('opaque-payload')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.moonshot.cn/v1/formulas/moonshot/web-search:latest/fibers')
  })
})
