import { describe, expect, it, vi } from 'vitest'

import { registryImageDescriptor } from '../../../__tests__/imageCatalogFixtures'
import { createDashScopeProvider } from '../../dashscope/dashscopeProvider'
import type { DashScopeProviderParams } from '../../dashscope/dashscopeTransport'
import { createDashScopeTransport } from '../../dashscope/dashscopeTransport'
import type { ImageGenerationSubmitInput } from '../../imageGenerationModel'
import { captureImageWithFetch } from './captureRequest'

const host = 'https://dashscope.aliyuncs.com'
const base = {
  files: undefined,
  mask: undefined
} satisfies Partial<ImageGenerationSubmitInput<DashScopeProviderParams>>

const descriptor = (id: string, hasImages = false) => registryImageDescriptor('dashscope', id, 'generate', hasImages)

describe('DashScope request boundary', () => {
  it('keeps the resolved model and protocol when submit carries a different descriptor', async () => {
    const requests: Request[] = []
    const transport = createDashScopeTransport({
      apiKey: 'key',
      imageBaseURL: host,
      modelDescriptor: descriptor('qwen-image'),
      fetch: async (url, init) => {
        requests.push(new Request(url, init))
        return Response.json({ output: { task_id: 'accepted' } })
      }
    })
    // https://help.aliyun.com/zh/model-studio/qwen-image-api — retrieved 2026-09-09.
    await transport.submit({
      ...base,
      modelId: 'not-the-bound-model',
      modelDescriptor: descriptor('qwen-mt-image', true),
      prompt: 'a fox',

      paramValues: { seed: 0, promptExtend: false, addWatermark: false }
    })
    expect(requests[0].url).toBe(`${host}/api/v1/services/aigc/text2image/image-synthesis`)
    expect(await requests[0].json()).toEqual({
      model: 'qwen-image',
      input: { prompt: 'a fox' },
      parameters: { seed: 0, prompt_extend: false, watermark: false }
    })
  })

  it('honors the injected proxy-aware fetch and provider extra headers', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(
      Response.json({
        output: { choices: [{ message: { content: [{ image: 'https://img.example/result.png' }] } }] }
      })
    )
    const proxiedTransport = createDashScopeTransport({
      modelDescriptor: descriptor('qwen-image-3.0'),
      apiKey: 'ds-key',
      imageBaseURL: host,
      fetch: fetchSpy,
      headers: { 'X-Custom': 'on' }
    })

    const submit = await proxiedTransport.submit({
      ...base,
      modelId: 'qwen-image-3.0',
      prompt: 'a fox',
      modelDescriptor: descriptor('qwen-image-3.0'),
      paramValues: {}
    })

    expect(submit).toEqual({ kind: 'completed', imageUrls: ['https://img.example/result.png'] })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    const [url, init] = fetchSpy.mock.calls[0]
    expect(String(url)).toBe(`${host}${descriptor('qwen-image-3.0').endpoint}`)
    const headers = new Headers(init.headers as HeadersInit)
    expect(headers.get('authorization')).toBe('Bearer ds-key')
    expect(headers.get('x-custom')).toBe('on')
  })

  it.each([
    {
      name: 'cn host',
      baseURL: `${host}/compatible-mode/v1`,
      expectedURL: `${host}/compatible-api/v1/reranks`
    },
    {
      name: 'intl host',
      baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
      expectedURL: 'https://dashscope-intl.aliyuncs.com/compatible-api/v1/reranks'
    },
    {
      name: 'proxy path',
      baseURL: 'https://proxy.example.com/ds/compatible-mode/v1',
      expectedURL: 'https://proxy.example.com/ds/compatible-api/v1/reranks'
    }
  ])(
    'posts rerank requests to the DashScope compatible-api reranks endpoint on $name',
    async ({ baseURL, expectedURL }) => {
      const fetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            results: [{ index: 1, relevance_score: 0.92 }]
          })
        )
      )
      const provider = createDashScopeProvider({
        apiKey: 'ds-key',
        baseURL,
        fetch
      })

      await provider.rerankingModel('gte-rerank-v2').doRerank({
        query: 'hello',
        documents: { type: 'text', values: ['alpha', 'beta'] },
        topN: 1
      })

      expect(fetch).toHaveBeenCalledWith(expectedURL, expect.objectContaining({ method: 'POST' }))
      const init = fetch.mock.calls[0]?.[1] as RequestInit
      expect(JSON.parse(init.body as string)).toEqual({
        model: 'gte-rerank-v2',
        query: 'hello',
        documents: ['alpha', 'beta'],
        top_n: 1
      })
    }
  )
})

describe('DashScope poll resume (restart-safe response family)', () => {
  const succeeded = (output: Record<string, unknown>) =>
    new Response(JSON.stringify({ output: { task_status: 'SUCCEEDED', ...output } }), { status: 200 })

  it('uses the persisted modelDescriptor to pick the response family after restart', async () => {
    const transport = createDashScopeTransport({
      apiKey: 'ds-key',
      imageBaseURL: host,
      modelDescriptor: descriptor('qwen-mt-image', true)
    })
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(succeeded({ image_url: 'https://img.example/x.png' }))
    try {
      if (transport.task.kind !== 'supported') throw new Error('expected task transport')
      const state = await transport.task.query('task-resumed', {
        signal: new AbortController().signal,
        modelDescriptor: descriptor('qwen-mt-image', true),
        headers: undefined,
        paramValues: {}
      })
      expect(state).toEqual({ kind: 'completed', imageUrls: ['https://img.example/x.png'] })
    } finally {
      fetchSpy.mockRestore()
    }
  })

  it('fails loudly when the persisted descriptor is unavailable', async () => {
    const transport = createDashScopeTransport({
      apiKey: 'ds-key',
      imageBaseURL: host,
      modelDescriptor: descriptor('qwen-mt-image', true)
    })
    if (transport.task.kind !== 'supported') throw new Error('expected task transport')
    await expect(
      transport.task.query('task-resumed', {
        signal: new AbortController().signal,
        modelDescriptor: undefined,
        headers: undefined,
        paramValues: {}
      })
    ).rejects.toThrow(/persisted modelDescriptor/)
  })

  it('rejects a missing or unknown task status instead of assuming pending', async () => {
    for (const output of [{}, { task_status: 'UNKNOWN' }]) {
      const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ output }), { status: 200 }))
      const transport = createDashScopeTransport({
        apiKey: 'ds-key',
        imageBaseURL: host,
        fetch,
        modelDescriptor: descriptor('qwen-mt-image', true)
      })
      if (transport.task.kind !== 'supported') throw new Error('expected task transport')

      await expect(
        transport.task.query('task-resumed', {
          signal: new AbortController().signal,
          modelDescriptor: descriptor('qwen-mt-image', true),
          headers: undefined,
          paramValues: {}
        })
      ).rejects.toThrow('Invalid JSON response')
    }
  })

  it('POSTs the documented remote cancel endpoint with resolved headers', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response('', { status: 200 }))
    const transport = createDashScopeTransport({
      modelDescriptor: descriptor('qwen-image'),
      apiKey: 'ds-key',
      imageBaseURL: host,
      headers: { 'x-provider': 'one' },
      fetch
    })
    if (transport.task.kind !== 'supported' || transport.task.cancel.kind !== 'supported') {
      throw new Error('expected cancellable task transport')
    }

    // Contract source: https://help.aliyun.com/en/model-studio/manage-asynchronous-tasks
    // Retrieved 2026-07-27. Only PENDING tasks can be cancelled.
    await transport.task.cancel.cancelRemote('task-1', {
      signal: undefined,
      modelDescriptor: descriptor('qwen-mt-image', true),
      headers: { 'x-request': 'two' },
      paramValues: {}
    })

    expect(fetch).toHaveBeenCalledWith(
      `${host}/api/v1/tasks/task-1/cancel`,
      expect.objectContaining({ method: 'POST' })
    )
    const init = fetch.mock.calls[0][1] as RequestInit
    expect(Object.fromEntries(new Headers(init.headers).entries())).toMatchObject({
      authorization: 'Bearer ds-key',
      'x-provider': 'one',
      'x-request': 'two'
    })
  })
})

describe('DashScope newly registered and dated image models', () => {
  const capture = (input: ImageGenerationSubmitInput<DashScopeProviderParams>) => {
    const descriptor = input.modelDescriptor
    if (!descriptor) throw new Error('Expected a bound image descriptor')
    const output = descriptor.isSync
      ? { choices: [{ message: { content: [{ image: 'https://img.example/result.png' }] } }] }
      : { task_id: 'expected-task' }
    return captureImageWithFetch({ output }, (fetch) =>
      createDashScopeTransport({ apiKey: 'ds-key', imageBaseURL: host, modelDescriptor: descriptor, fetch }).submit(
        input
      )
    )
  }
  const file = (bytes: number[]): NonNullable<ImageGenerationSubmitInput['files']> => [
    {
      type: 'file',
      mediaType: 'image/png',
      data: new Uint8Array(bytes)
    }
  ]
  const syncEndpoint = '/api/v1/services/aigc/multimodal-generation/generation'
  const syncDescriptor = (id: string, _mode: 'generate' | 'edit', endpoint = syncEndpoint) => ({
    id,
    endpoint,
    isSync: true
  })

  it('routes dated qwen-image-max-2025-12-30 with size and seed via multimodal-generation', async () => {
    const req = await capture({
      ...base,
      modelId: 'qwen-image-max-2025-12-30',
      prompt: 'a mountain sunrise',

      modelDescriptor: syncDescriptor('qwen-image-max-2025-12-30', 'generate'),
      paramValues: { size: '1664x928', seed: 42, promptExtend: true, addWatermark: false }
    })

    expect(req.url).toBe(`${host}${syncEndpoint}`)
    expect(req.body).toEqual({
      model: 'qwen-image-max-2025-12-30',
      input: { messages: [{ role: 'user', content: [{ text: 'a mountain sunrise' }] }] },
      parameters: { size: '1664*928', seed: 42, prompt_extend: true, watermark: false }
    })
  })

  it('routes dated qwen-image-plus-2026-01-09 on multimodal-generation with size and seed', async () => {
    const req = await capture({
      ...base,
      modelId: 'qwen-image-plus-2026-01-09',
      prompt: 'a lantern street',

      modelDescriptor: syncDescriptor('qwen-image-plus-2026-01-09', 'generate'),
      paramValues: { size: '1472x1140', seed: 19, promptExtend: true, addWatermark: false }
    })

    expect(req.url).toBe(`${host}${syncEndpoint}`)
    expect(req.body).toEqual({
      model: 'qwen-image-plus-2026-01-09',
      input: { messages: [{ role: 'user', content: [{ text: 'a lantern street' }] }] },
      parameters: { size: '1472*1140', seed: 19, prompt_extend: true, watermark: false }
    })
  })

  it('routes dated qwen-image-2.0-pro-2026-03-03 with 2688x1536, n=3, and seed=7', async () => {
    const req = await capture({
      ...base,
      modelId: 'qwen-image-2.0-pro-2026-03-03',
      prompt: 'a glass greenhouse',

      modelDescriptor: syncDescriptor('qwen-image-2.0-pro-2026-03-03', 'generate'),
      paramValues: {
        numImages: 3,
        size: '2688x1536',
        seed: 7,
        negativePrompt: 'blurry',
        promptExtend: true,
        addWatermark: false
      }
    })

    expect(req.url).toBe(`${host}${syncEndpoint}`)
    expect(req.body).toEqual({
      model: 'qwen-image-2.0-pro-2026-03-03',
      input: { messages: [{ role: 'user', content: [{ text: 'a glass greenhouse' }] }] },
      parameters: {
        size: '2688*1536',
        n: 3,
        seed: 7,
        negative_prompt: 'blurry',
        prompt_extend: true,
        watermark: false
      }
    })
  })

  it('routes qwen-image-2.1-pro edit with reference images, n=2, seed=11, and no explicit size', async () => {
    const req = await capture({
      ...base,
      modelId: 'qwen-image-2.1-pro',
      prompt: 'add warm rim light',

      files: file([1, 2]),
      modelDescriptor: syncDescriptor('qwen-image-2.1-pro', 'edit'),
      paramValues: { numImages: 2, seed: 11, promptExtend: true, addWatermark: false }
    })

    expect(req.url).toBe(`${host}${syncEndpoint}`)
    expect(req.body).toEqual({
      model: 'qwen-image-2.1-pro',
      input: {
        messages: [
          {
            role: 'user',
            content: [{ text: 'add warm rim light' }, { image: 'data:image/png;base64,AQI=' }]
          }
        ]
      },
      parameters: { n: 2, seed: 11, prompt_extend: true, watermark: false }
    })
  })

  it.each(['qwen-image-edit-max-2026-01-16', 'qwen-image-edit-plus-2025-12-15'])(
    'routes dated edit model %s with input image, size=2048x2048, n=4, and seed=99',
    async (modelId) => {
      const req = await capture({
        ...base,
        modelId,
        prompt: 'replace sky with dusk',

        files: file([4, 5]),
        modelDescriptor: syncDescriptor(modelId, 'edit'),
        paramValues: { numImages: 4, size: '2048x2048', seed: 99, promptExtend: true, addWatermark: false }
      })

      expect(req.url).toBe(`${host}${syncEndpoint}`)
      expect(req.body).toEqual({
        model: modelId,
        input: {
          messages: [
            {
              role: 'user',
              content: [{ text: 'replace sky with dusk' }, { image: 'data:image/png;base64,BAU=' }]
            }
          ]
        },
        parameters: { size: '2048*2048', n: 4, seed: 99, prompt_extend: true, watermark: false }
      })
    }
  )

  it('routes z-image-turbo with 1024x1536, seed=123, and prompt_extend=false', async () => {
    const req = await capture({
      ...base,
      modelId: 'z-image-turbo',
      prompt: 'editorial portrait',

      modelDescriptor: syncDescriptor('z-image-turbo', 'generate'),
      paramValues: { numImages: 1, size: '1024x1536', seed: 123, promptExtend: false }
    })

    expect(req.url).toBe(`${host}${syncEndpoint}`)
    expect(req.body).toEqual({
      model: 'z-image-turbo',
      input: { messages: [{ role: 'user', content: [{ text: 'editorial portrait' }] }] },
      parameters: { size: '1024*1536', seed: 123, prompt_extend: false }
    })
  })

  it('normalizes U+00D7 dimension separator (1536×1024) on z-image-turbo to 1536*1024', async () => {
    const req = await capture({
      ...base,
      modelId: 'z-image-turbo',
      prompt: 'landscape scene',

      modelDescriptor: syncDescriptor('z-image-turbo', 'generate'),
      paramValues: { numImages: 1, size: '1536×1024' }
    })

    expect(req.body).toMatchObject({
      model: 'z-image-turbo',
      parameters: { size: '1536*1024' }
    })
  })

  it('routes catalog-declared qwen-image-plus via multimodal-generation, and preserves the bound legacy text2image route', async () => {
    const catalogTransport = descriptor('qwen-image-plus')
    expect(catalogTransport).toMatchObject({ endpoint: syncEndpoint, isSync: true })

    const sharedInput = {
      ...base,
      modelId: 'qwen-image-plus',
      prompt: 'a lantern street',

      paramValues: { size: '1664x928', seed: 19, negativePrompt: 'blurry', promptExtend: true, addWatermark: false }
    } satisfies ImageGenerationSubmitInput

    const catalogReq = await capture({
      ...sharedInput,
      modelDescriptor: {
        id: 'qwen-image-plus',
        endpoint: catalogTransport!.endpoint,
        isSync: catalogTransport!.isSync
      }
    })
    expect(catalogReq.url).toBe(`${host}${syncEndpoint}`)
    expect(catalogReq.headers.get('X-DashScope-Async')).toBeNull()
    expect(catalogReq.body).toEqual({
      model: 'qwen-image-plus',
      input: { messages: [{ role: 'user', content: [{ text: 'a lantern street' }] }] },
      parameters: { size: '1664*928', seed: 19, negative_prompt: 'blurry', prompt_extend: true, watermark: false }
    })

    const legacyEndpoint = '/api/v1/services/aigc/text2image/image-synthesis'
    const legacyReq = await capture({
      ...sharedInput,
      modelDescriptor: { id: 'qwen-image-plus', endpoint: legacyEndpoint, isSync: false }
    })
    expect(legacyReq.url).toBe(`${host}${legacyEndpoint}`)
    expect(legacyReq.headers.get('X-DashScope-Async')).toBe('enable')
    expect(legacyReq.body).toEqual({
      model: 'qwen-image-plus',
      input: { prompt: 'a lantern street', negative_prompt: 'blurry' },
      parameters: { size: '1664*928', seed: 19, prompt_extend: true, watermark: false }
    })
  })
})
