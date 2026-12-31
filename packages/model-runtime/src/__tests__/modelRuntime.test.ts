import type { LanguageModelV3, ProviderV3 } from '@ai-sdk/provider'
import { describe, expect, it, vi } from 'vitest'

import { ENDPOINT_TYPE } from '@cherrystudio/provider-registry'

import { cloudExtensions } from '../providers-cloud'
import { resolveRoute } from '../route'
import { orderStrategy, type RouteCandidate, type RoutingPlan } from '../routing'
import {
  bearerAuth,
  buildWireFetchPipeline,
  createModelRuntime,
  createRouteFetchPool,
  headerAuth,
  isPrivacyMaskerBlockedError,
  type PrivacyMasker,
  ProviderExtension,
  RUNTIME_CALL_CONTEXT_HEADER,
  type RuntimeFetchInit
} from '../runtime'

function makeOpenAICompatCandidate(providerId: string, modelId = 'gpt-test'): RouteCandidate {
  return {
    seatKey: `seat-${providerId}`,
    credentialRef: `cred-${providerId}`,
    provider: {
      id: providerId,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: `https://${providerId}.example.test/v1`,
          adapterFamily: 'openai-compatible'
        },
        [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]: {
          baseUrl: `https://${providerId}.example.test/v1`,
          adapterFamily: 'openai-compatible'
        }
      }
    },
    model: {
      id: `${providerId}::${modelId}`,
      apiModelId: modelId,
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION]
    }
  }
}

describe('RouteFetchPool & ProviderExtension LRU cache reuse', () => {
  it('strips internal context header and dispatches concurrent calls without race conditions', async () => {
    const pool = createRouteFetchPool()
    const seen: Array<{ tag: string; leakedHeader: string | null }> = []

    const stableFetch = pool.getStableFetch('route-a', async () => new Response('fallback'))
    const cleanup1 = pool.registerCall('call-1', async (_input, init) => {
      const headers = new Headers(init?.headers)
      seen.push({ tag: 'call-1', leakedHeader: headers.get(RUNTIME_CALL_CONTEXT_HEADER) })
      return new Response('resp-1')
    })
    const cleanup2 = pool.registerCall('call-2', async (_input, init) => {
      const headers = new Headers(init?.headers)
      seen.push({ tag: 'call-2', leakedHeader: headers.get(RUNTIME_CALL_CONTEXT_HEADER) })
      return new Response('resp-2')
    })

    try {
      const [r1, r2] = await Promise.all([
        stableFetch('https://example.test/v1', { headers: { [RUNTIME_CALL_CONTEXT_HEADER]: 'call-1' } }),
        stableFetch('https://example.test/v1', { headers: { [RUNTIME_CALL_CONTEXT_HEADER]: 'call-2' } })
      ])
      expect(await r1.text()).toBe('resp-1')
      expect(await r2.text()).toBe('resp-2')
      expect(seen).toEqual([
        { tag: 'call-1', leakedHeader: null },
        { tag: 'call-2', leakedHeader: null }
      ])
    } finally {
      cleanup1()
      cleanup2()
    }
  })

  it('reuses cached ProviderExtension instance across repeated calls on the same route', async () => {
    const createCount = vi.fn()
    const capturedMetas: Array<{ trace: unknown; leakedHeader: string | null }> = []

    const runtime = createModelRuntime({
      resolveAuth: () => ({ apiKey: 'sk-same' }),
      fetch: async (_input, init?: RuntimeFetchInit) => {
        const headers = new Headers(init?.headers)
        capturedMetas.push({
          trace: init?.runtimeMeta?.traceContext,
          leakedHeader: headers.get(RUNTIME_CALL_CONTEXT_HEADER)
        })
        return new Response('{}', { status: 200 })
      }
    })

    runtime.registerExtension(
      ProviderExtension.create({
        name: 'openai-compatible',
        create: (settings: { fetch?: typeof fetch }) => {
          createCount()
          const model: LanguageModelV3 = {
            specificationVersion: 'v3',
            provider: 'openai-compatible',
            modelId: 'm1',
            supportedUrls: {},
            doGenerate: async (opts) => {
              await settings.fetch?.('https://mock-cached.example.test/v1/chat', {
                method: 'POST',
                headers: opts.headers,
                body: '{}'
              })
              return {
                content: [{ type: 'text', text: 'hello' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 1, text: 1, reasoning: 0 }
                },
                warnings: []
              }
            },
            doStream: async () => {
              throw new Error('not used')
            }
          }
          return {
            specificationVersion: 'v3',
            languageModel: () => model,
            embeddingModel: () => {
              throw new Error('unsupported')
            },
            imageModel: () => {
              throw new Error('unsupported')
            }
          } satisfies ProviderV3
        }
      })
    )

    const plan: RoutingPlan = {
      poolId: 'chat',
      strategy: orderStrategy,
      candidates: [makeOpenAICompatCandidate('mock-cached', 'm1')]
    }

    const r1 = await runtime.generateText(plan, {
      messages: [{ role: 'user', content: 'first' }],
      traceContext: { id: 'trace-1' }
    })
    const r2 = await runtime.generateText(plan, {
      messages: [{ role: 'user', content: 'second' }],
      traceContext: { id: 'trace-2' }
    })

    expect(r1.text).toBe('hello')
    expect(r2.text).toBe('hello')
    // ProviderExtension LRU cache must hit on the second call instead of recreating the provider.
    expect(createCount).toHaveBeenCalledTimes(1)
    expect(capturedMetas).toEqual([
      { trace: { id: 'trace-1' }, leakedHeader: null },
      { trace: { id: 'trace-2' }, leakedHeader: null }
    ])
  })
})

describe('buildWireFetchPipeline & PrivacyMasker', () => {
  it('applies auth strategy, SSE keepalive filtering, body limit guard, and RequestMeta.longRunning', async () => {
    const candidate = makeOpenAICompatCandidate('custom-relay')
    const route = resolveRoute(candidate.provider, candidate.model)
    const observedHeaders: Array<Record<string, string>> = []
    let observedLongRunning: boolean | undefined

    const wireFetch = buildWireFetchPipeline({
      route,
      meta: { route, attemptIndex: 0, longRunning: true },
      auth: headerAuth('x-custom-auth', 'secret-token'),
      bodyLimitBytes: 64,
      baseFetch: async (_input, init) => {
        observedLongRunning = init?.runtimeMeta?.longRunning
        const h: Record<string, string> = {}
        new Headers(init?.headers).forEach((v, k) => {
          h[k] = v
        })
        observedHeaders.push(h)
        return new Response('data: : keepalive\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        })
      }
    })

    const okResp = await wireFetch('https://custom-relay.example.test/v1/chat/completions', {
      method: 'POST',
      body: JSON.stringify({ model: 'gpt-test', messages: [] })
    })
    expect(observedLongRunning).toBe(true)
    expect(observedHeaders[0]?.['x-custom-auth']).toBe('secret-token')
    expect(await okResp.text()).toBe(': <omitted keepalive>\n')

    await expect(
      wireFetch('https://custom-relay.example.test/v1/chat/completions', {
        method: 'POST',
        body: 'x'.repeat(128)
      })
    ).rejects.toThrow(/request body/i)
  })

  it('halts failover immediately when PrivacyMasker fails in fail-closed mode', async () => {
    const invokedProviders: string[] = []
    const failingMasker: PrivacyMasker = {
      mode: 'fail-closed',
      begin: async () => {
        throw new Error('masker engine down')
      }
    }

    const runtime = createModelRuntime({
      privacyMasker: failingMasker,
      resolveAuth: () => ({ auth: bearerAuth('sk-test') })
    })
    runtime.registerExtension(
      ProviderExtension.create({
        name: 'openai-compatible',
        create: () =>
          ({
            specificationVersion: 'v3',
            languageModel: (modelId: string) => ({
              specificationVersion: 'v3',
              provider: 'openai-compatible',
              modelId,
              supportedUrls: {},
              doGenerate: async () => {
                invokedProviders.push(modelId)
                return {
                  content: [{ type: 'text', text: 'should not run' }],
                  finishReason: { unified: 'stop', raw: 'stop' },
                  usage: {
                    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
                    outputTokens: { total: 0, text: 0, reasoning: 0 }
                  },
                  warnings: []
                }
              },
              doStream: async () => {
                throw new Error('unused')
              }
            }),
            embeddingModel: () => {
              throw new Error('unused')
            },
            imageModel: () => {
              throw new Error('unused')
            }
          }) satisfies ProviderV3
      })
    )

    const plan: RoutingPlan = {
      poolId: 'chat',
      strategy: orderStrategy,
      candidates: [makeOpenAICompatCandidate('p1', 'm1'), makeOpenAICompatCandidate('p2', 'm2')]
    }

    let caught: unknown
    try {
      await runtime.generateText(plan, { messages: [{ role: 'user', content: 'secret' }] })
    } catch (error) {
      caught = error
    }

    expect(isPrivacyMaskerBlockedError(caught)).toBe(true)
    expect(invokedProviders).toEqual([])
  })

  it('degrades and continues when PrivacyMasker fails in fail-open mode', async () => {
    const degraded = vi.fn()
    const failOpenMasker: PrivacyMasker = {
      mode: 'fail-open',
      begin: async () => {
        throw new Error('temporary masker hiccup')
      },
      onDegraded: degraded
    }

    const runtime = createModelRuntime({
      privacyMasker: failOpenMasker,
      resolveAuth: () => ({ auth: bearerAuth('sk-test') })
    })
    runtime.registerExtension(
      ProviderExtension.create({
        name: 'openai-compatible',
        create: () =>
          ({
            specificationVersion: 'v3',
            languageModel: (modelId: string) => ({
              specificationVersion: 'v3',
              provider: 'openai-compatible',
              modelId,
              supportedUrls: {},
              doGenerate: async () => ({
                content: [{ type: 'text', text: 'continued-after-degrade' }],
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: {
                  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
                  outputTokens: { total: 1, text: 1, reasoning: 0 }
                },
                warnings: []
              }),
              doStream: async () => {
                throw new Error('unused')
              }
            }),
            embeddingModel: () => {
              throw new Error('unused')
            },
            imageModel: () => {
              throw new Error('unused')
            }
          }) satisfies ProviderV3
      })
    )

    const plan: RoutingPlan = {
      poolId: 'chat',
      strategy: orderStrategy,
      candidates: [makeOpenAICompatCandidate('p1', 'm1')]
    }

    const result = await runtime.generateText(plan, { messages: [{ role: 'user', content: 'hello' }] })
    expect(result.text).toBe('continued-after-degrade')
    expect(degraded).toHaveBeenCalledTimes(1)
  })

  it('registers all portable cloud extensions by default and accepts optional cloudExtensions', () => {
    const runtime = createModelRuntime({ extensions: cloudExtensions })
    for (const id of [
      'perplexity',
      'mistral',
      'open-responses',
      'huggingface',
      'cerebras',
      'groq',
      'togetherai',
      'doubao',
      'voyage',
      'bedrock',
      'google-vertex',
      'google-vertex-anthropic',
      'google-vertex-maas',
      'github-copilot-openai-compatible'
    ]) {
      expect(runtime.registry.has(id), `expected registry to have ${id}`).toBe(true)
    }
  })
})
