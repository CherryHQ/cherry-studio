import { net } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE } from '@cherrystudio/provider-registry'

import { createDesktopModelRuntime, desktopRuntimeFetch } from '../createDesktopModelRuntime'

describe('createDesktopModelRuntime', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('registers core, portable custom, portable cloud, heavy cloud, and Desktop-only extensions', () => {
    const runtime = createDesktopModelRuntime()
    for (const id of [
      'openai',
      'anthropic',
      'google',
      'openai-compatible',
      'perplexity',
      'mistral',
      'open-responses',
      'groq',
      'bedrock',
      'google-vertex',
      'google-vertex-anthropic',
      'google-vertex-maas',
      'github-copilot-openai-compatible',
      'comfyui',
      'local-llm',
      'local-embedding'
    ]) {
      expect(runtime.registry.has(id), `expected Desktop runtime to register "${id}"`).toBe(true)
    }
  })

  it('dispatches standard requests via Electron net.fetch and longRunning requests via undici Agent', async () => {
    const netSpy = vi.mocked(net.fetch).mockResolvedValueOnce(new Response('via-net'))
    const globalSpy = vi.fn<typeof globalThis.fetch>(async () => new Response('via-undici'))
    vi.stubGlobal('fetch', globalSpy)

    const dummyRoute = {
      providerId: 'dashscope',
      modelId: 'dashscope::wan',
      wireModelId: 'wan',
      endpointType: ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION,
      wireDialect: 'openai-chat' as const,
      tokenDialect: 'openai' as const,
      usesAnthropicMessages: false,
      adapterId: 'dashscope',
      baseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      endpointPath: '',
      providerOptionsKey: 'dashscope',
      replayRouteId: 'r1',
      dialect: { streamOptions: true, developerRole: false, reasoningSummary: true },
      modalities: { input: ['text' as const], output: ['image' as const] }
    }

    const r1 = await desktopRuntimeFetch('https://example.test/chat', {
      method: 'POST',
      runtimeMeta: { route: dummyRoute, attemptIndex: 0 }
    })
    expect(await r1.text()).toBe('via-net')
    expect(netSpy).toHaveBeenCalledTimes(1)
    expect(globalSpy).not.toHaveBeenCalled()

    const r2 = await desktopRuntimeFetch('https://example.test/image', {
      method: 'POST',
      runtimeMeta: { route: dummyRoute, attemptIndex: 0, longRunning: true }
    })
    expect(await r2.text()).toBe('via-undici')
    expect(globalSpy).toHaveBeenCalledTimes(1)
    const passedInit = globalSpy.mock.calls[0]?.[1] as { dispatcher?: unknown }
    expect(passedInit?.dispatcher).toBeDefined()
  })
})
