import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { APICallError, generateText, RetryError, streamText, wrapLanguageModel } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { recoverableModelTransportFailure } from '@main/ai/runtime/aiSdk/failureFacts'
import { providerErrorBoundaryMiddleware } from '@main/ai/runtime/aiSdk/params/features/providerErrorBoundary'
import { createRetryableWrap } from '@main/ai/runtime/aiSdk/retry/createRetryableWrap'
import { getTerminalModelError } from '@main/ai/utils/retryError'
import { serializeError } from '@main/ai/utils/serializeError'
import enUS from '@main/i18n/locales/en-us.json'
import zhCN from '@main/i18n/locales/zh-cn.json'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

const mocks = vi.hoisted(() => ({
  modelFetch: vi.fn(),
  getApiOrigin: vi.fn(),
  syncEntitledModelsIfStale: vi.fn()
}))

vi.mock('@application', async () =>
  (await import('@test-mocks/main/application')).mockApplicationFactory({ CherryCloudService: mocks } as never)
)

const { buildCherryCloudProviderConfig, ModelUnavailableError } = await import('../cherryCloud')

const MODEL_ID = `${CHERRY_CLOUD_PROVIDER_ID}::cloud-model` as const

describe('Cherry Cloud provider transport', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getApiOrigin.mockReturnValue('https://cloud.cherryai.com.cn')
    mocks.modelFetch.mockResolvedValue(new Response('{}', { status: 200 }))
    mocks.syncEntitledModelsIfStale.mockResolvedValue({
      entitledModelIds: [MODEL_ID],
      freeModelIds: [MODEL_ID],
      availableModelIds: { agent: [MODEL_ID], general: [MODEL_ID] },
      quotaExhaustedModelIds: []
    })
  })

  it.each([
    {
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      providerId: 'anthropic',
      path: '/v1/messages'
    },
    {
      endpointType: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      providerId: 'openai-compatible',
      path: '/v1/chat/completions'
    }
  ])('routes $endpointType through $path and strips caller credentials', async ({ endpointType, providerId, path }) => {
    const config = buildCherryCloudProviderConfig(endpointType, 'messages', MODEL_ID)
    const settings = config.providerSettings as {
      apiKey?: string
      baseURL?: string
      fetch?: typeof globalThis.fetch
      includeUsage?: boolean
      name?: string
    }
    const controller = new AbortController()

    expect(config.providerId).toBe(providerId)
    expect(config.endpoint).toBe('messages')
    expect(settings.baseURL).toBe('https://cloud.cherryai.com.cn/v1')
    expect(settings.apiKey).toBeTruthy()
    if (endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS) {
      expect(settings.name).toBe(CHERRY_CLOUD_PROVIDER_ID)
      expect(settings.includeUsage).toBe(true)
    }

    const response = await settings.fetch!(new URL(`https://cloud.cherryai.com.cn${path}?beta=true`), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer caller-token',
        'Content-Encoding': 'gzip',
        'Content-Type': 'application/json',
        'Idempotency-Key': 'request-1',
        'anthropic-beta': 'prompt-caching-2024-07-31',
        'anthropic-version': '2023-06-01',
        'sec-fetch-mode': 'cors',
        'x-api-key': 'sdk-placeholder',
        'x-cherry-agent-session-id': 'agent-session',
        'x-cherry-internal-usage-token': 'usage-token'
      },
      body: '{"model":"claude"}',
      signal: controller.signal
    })

    expect(response.status).toBe(200)
    expect(mocks.modelFetch).toHaveBeenCalledOnce()
    const [requestPath, init] = mocks.modelFetch.mock.calls[0]
    const headers = new Headers(init.headers)
    expect(requestPath).toBe(`${path}?beta=true`)
    expect(init).toMatchObject({ method: 'POST', body: '{"model":"claude"}' })
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('idempotency-key')).toBe('request-1')
    expect(headers.get('anthropic-beta')).toBe('prompt-caching-2024-07-31')
    expect(headers.get('anthropic-version')).toBe('2023-06-01')
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('content-encoding')).toBeNull()
    expect(headers.get('sec-fetch-mode')).toBeNull()
    expect(headers.get('x-api-key')).toBeNull()
    expect(headers.get('x-cherry-agent-session-id')).toBeNull()
    expect(headers.get('x-cherry-internal-usage-token')).toBeNull()

    controller.abort()
    expect(init.signal?.aborted).toBe(true)
  })

  it.each([
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, '/v1/chat/completions'],
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, '/v1/messages']
  ])('rejects requests outside the configured %s route', async (endpointType, mismatchedPath) => {
    const config = buildCherryCloudProviderConfig(endpointType, undefined, MODEL_ID)
    const fetch = config.providerSettings.fetch!

    await expect(fetch(`https://example.com${mismatchedPath}`, { method: 'POST', body: '{}' })).rejects.toThrow(
      'configured Cherry Cloud API origin'
    )
    await expect(
      fetch(`https://cloud.cherryai.com.cn${mismatchedPath}`, { method: 'POST', body: '{}' })
    ).rejects.toThrow('configured Cherry Cloud API origin')
    expect(mocks.modelFetch).not.toHaveBeenCalled()
  })

  it('rejects models outside the current entitlement before sending a provider request', async () => {
    mocks.syncEntitledModelsIfStale.mockResolvedValueOnce({
      entitledModelIds: [],
      freeModelIds: [],
      availableModelIds: { agent: [], general: [] },
      quotaExhaustedModelIds: []
    })

    const config = buildCherryCloudProviderConfig(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, undefined, MODEL_ID)
    await expect(
      config.providerSettings.fetch!('https://cloud.cherryai.com.cn/v1/chat/completions', {
        method: 'POST',
        body: '{}'
      })
    ).rejects.toBeInstanceOf(ModelUnavailableError)
    expect(mocks.modelFetch).not.toHaveBeenCalled()
  })

  it('lets the server refuse a quota-exhausted model so the plan wording reaches the caller', async () => {
    mocks.syncEntitledModelsIfStale.mockResolvedValueOnce({
      entitledModelIds: [MODEL_ID],
      freeModelIds: [MODEL_ID],
      availableModelIds: { agent: [], general: [MODEL_ID] },
      quotaExhaustedModelIds: [MODEL_ID]
    })
    const refusal = { error: { code: 'QUOTA_EXHAUSTED', type: 'quota_error', message: 'Cherry Plus quota is used up' } }
    mocks.modelFetch.mockResolvedValueOnce(Response.json(refusal, { status: 429 }))

    const config = buildCherryCloudProviderConfig(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, undefined, MODEL_ID)
    const response = await config.providerSettings.fetch!('https://cloud.cherryai.com.cn/v1/chat/completions', {
      method: 'POST',
      body: '{}'
    })
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual(refusal)
  })

  it('fails closed when model availability cannot be refreshed', async () => {
    const cause = new Error('cloud unavailable')
    mocks.syncEntitledModelsIfStale.mockRejectedValueOnce(cause)

    const config = buildCherryCloudProviderConfig(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, undefined, MODEL_ID)
    await expect(
      config.providerSettings.fetch!('https://cloud.cherryai.com.cn/v1/chat/completions', {
        method: 'POST',
        body: '{}'
      })
    ).rejects.toMatchObject({ name: 'ModelUnavailableError', cause })
    expect(mocks.modelFetch).not.toHaveBeenCalled()
  })

  describe('availability refresh failures', () => {
    beforeEach(() => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'en-US')
    })

    function sdkModel(format: 'openai' | 'anthropic') {
      const anthropic = format === 'anthropic'
      const endpoint = anthropic ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      const { providerSettings } = buildCherryCloudProviderConfig(endpoint, undefined, MODEL_ID)
      const settings = {
        apiKey: 'test',
        baseURL: 'https://cloud.cherryai.com.cn/v1',
        fetch: providerSettings.fetch
      }
      return anthropic
        ? createAnthropic(settings)('cloud-model')
        : createOpenAICompatible({ ...settings, name: 'cloud' }).chatModel('cloud-model')
    }

    async function refreshFailure(cause: Error) {
      mocks.syncEntitledModelsIfStale.mockRejectedValueOnce(cause)
      const { providerSettings } = buildCherryCloudProviderConfig(
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        undefined,
        MODEL_ID
      )
      const error = await providerSettings.fetch!('https://cloud.cherryai.com.cn/v1/chat/completions').catch(
        (err: unknown) => err
      )
      expect(mocks.modelFetch).not.toHaveBeenCalled()
      expect(error).toBeInstanceOf(ModelUnavailableError)
      expect(error).toHaveProperty('cause', cause)
      return error
    }

    it.each(['openai', 'anthropic'] as const)('unwraps the %s SDK refresh error for Chat', async (format) => {
      const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
      mocks.syncEntitledModelsIfStale.mockRejectedValueOnce(cause)
      const model = sdkModel(format)
      const wrapped = await generateText({ model, prompt: 'hello', maxRetries: 0 }).catch((err: unknown) => err)
      expect(mocks.modelFetch).not.toHaveBeenCalled()
      expect(APICallError.isInstance(wrapped)).toBe(true)
      expect(wrapped).toMatchObject({
        statusCode: undefined,
        isRetryable: true,
        cause: expect.any(ModelUnavailableError)
      })

      const terminal = getTerminalModelError(wrapped)
      expect(terminal).toBeInstanceOf(ModelUnavailableError)
      expect(terminal).toHaveProperty('cause', cause)
      expect(serializeError(terminal)).toMatchObject({
        statusCode: 503,
        providerErrorCategory: 'network',
        message: enUS['chat.cherry_cloud.unreachable']
      })
      expect(recoverableModelTransportFailure(terminal)).toBe('interrupted')
    })

    it.each([
      [503, { statusCode: 503, providerErrorCategory: 'network' }],
      [undefined, { statusCode: 500, providerErrorCategory: 'network' }],
      [undefined, { statusCode: 503, providerErrorCategory: 'auth' }]
    ] as const)('preserves an unrelated API error (case %#)', (statusCode, fields) => {
      const error = new APICallError({
        message: 'API failure',
        url: 'https://example.com',
        requestBodyValues: {},
        statusCode,
        cause: Object.assign(new ModelUnavailableError('Unavailable'), fields)
      })
      expect(getTerminalModelError(error)).toBe(error)
    })

    it.each(['recovered', 'exhausted'])('preserves enabled retries before terminal handling (%s)', async (outcome) => {
      const cause = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
      mocks.syncEntitledModelsIfStale.mockRejectedValueOnce(cause)
      if (outcome === 'exhausted') mocks.syncEntitledModelsIfStale.mockRejectedValue(cause)
      else
        mocks.modelFetch.mockResolvedValueOnce(
          Response.json({
            id: 'reply',
            object: 'chat.completion',
            created: 1,
            model: 'cloud-model',
            choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered' }, finish_reason: 'stop' }]
          })
        )
      const wrap = createRetryableWrap({
        retryPolicy: { enabled: true, maxAttempts: 1, backoffEnabled: false, fallbackModelIds: [] },
        fallbacks: []
      })!
      const model = wrap(wrapLanguageModel({ model: sdkModel('openai'), middleware: providerErrorBoundaryMiddleware }))
      vi.useFakeTimers()
      try {
        const result = generateText({ model, prompt: 'hello', maxRetries: 0 }).catch((err: unknown) => err)
        await vi.advanceTimersByTimeAsync(2_000)
        const value = await result
        expect(mocks.syncEntitledModelsIfStale).toHaveBeenCalledTimes(2)
        if (outcome === 'recovered') {
          expect(value).toMatchObject({ text: 'Recovered' })
          expect(mocks.modelFetch).toHaveBeenCalledOnce()
        } else {
          expect(RetryError.isInstance(value)).toBe(true)
          const terminal = getTerminalModelError(value)
          expect(terminal).toBeInstanceOf(ModelUnavailableError)
          expect(terminal).toMatchObject({ statusCode: 503, providerErrorCategory: 'network', cause })
          expect(mocks.modelFetch).not.toHaveBeenCalled()
        }
      } finally {
        vi.useRealTimers()
      }
    })

    describe.each([
      ['en-US', enUS['chat.cherry_cloud.unreachable']],
      ['zh-CN', zhCN['chat.cherry_cloud.unreachable']]
    ] as const)('%s', (language, message) => {
      it.each([
        new Error('net::ERR_NAME_NOT_RESOLVED'),
        new Error('net::ERR_SOCKET_NOT_CONNECTED'),
        new DOMException('Request timed out', 'TimeoutError'),
        new TypeError('fetch failed')
      ])('localizes $message', async (cause) => {
        MockMainPreferenceServiceUtils.setPreferenceValue('app.language', language)
        expect(await refreshFailure(cause)).toMatchObject({
          statusCode: 503,
          providerErrorCategory: 'network',
          message
        })
      })
    })

    it.each([
      ['net::ERR_CONNECTION_RESET', 'interrupted'],
      ['net::ERR_NETWORK_IO_SUSPENDED', 'network-unavailable']
    ])('preserves Chat recovery and network classification for %s', async (message, recovery) => {
      const error = await refreshFailure(new Error(message))
      expect(recoverableModelTransportFailure(error)).toBe(recovery)
      const serialized = serializeError(error)
      expect(serialized).toMatchObject({
        statusCode: 503,
        providerErrorCategory: 'network',
        message: enUS['chat.cherry_cloud.unreachable']
      })
    })

    it.each([
      new Error('net::ERR_CERT_AUTHORITY_INVALID'),
      new Error('net::ERR_SSL_PROTOCOL_ERROR'),
      new Error('net::ERR_PROXY_CONNECTION_FAILED'),
      new Error('net::ERR_TUNNEL_CONNECTION_FAILED'),
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('unable to verify the first certificate'), {
          code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
        })
      }),
      new TypeError('fetch failed', { cause: Object.assign(new Error('TLS'), { code: 'CERT_HAS_EXPIRED' }) }),
      new TypeError('fetch failed', { cause: new DOMException('Cancelled', 'AbortError') }),
      new TypeError('fetch failed', { cause: new Error('net::ERR_ABORTED') }),
      new TypeError('fetch failed', { cause: Object.assign(new Error('Unauthorized'), { status: 401 }) }),
      new Error('Cherry Cloud request failed (401)'),
      Object.assign(new Error('Unauthorized'), { status: 401 }),
      Object.assign(new Error('Unauthorized'), { statusCode: 401 }),
      Object.assign(new Error('Cherry Cloud session refresh failed (401)'), {
        response: new Response('', { status: 401 })
      }),
      new Error('Cherry Cloud request failed (403)'),
      new DOMException('Cherry Cloud model sync was superseded', 'AbortError'),
      new Error('net::ERR_ABORTED')
    ])('keeps the original refresh failure for $message (case %#)', async (cause) => {
      const error = await refreshFailure(cause)
      expect(error).toHaveProperty('message', 'Cherry Cloud model availability could not be refreshed')
      expect(error).not.toHaveProperty('statusCode', 503)
      expect(error).not.toHaveProperty('providerErrorCategory', 'network')
    })
  })

  it.each(['generate', 'stream'] as const)(
    'uses a configured fallback after cloud admission fails during %s',
    async (mode) => {
      mocks.syncEntitledModelsIfStale.mockResolvedValue({
        entitledModelIds: [],
        freeModelIds: [],
        availableModelIds: { agent: [], general: [] },
        quotaExhaustedModelIds: []
      })
      const config = buildCherryCloudProviderConfig(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, undefined, MODEL_ID)
      const primary = createOpenAICompatible({
        name: 'cloud',
        baseURL: 'https://cloud.cherryai.com.cn/v1',
        fetch: config.providerSettings.fetch
      }).chatModel('cloud-model')
      const fallback = createOpenAICompatible({
        name: 'fallback',
        baseURL: 'https://fallback.example/v1',
        fetch: async () =>
          mode === 'generate'
            ? Response.json({
                id: 'reply',
                object: 'chat.completion',
                created: 1,
                model: 'fallback',
                choices: [{ index: 0, message: { role: 'assistant', content: 'Recovered' }, finish_reason: 'stop' }]
              })
            : new Response(
                'data: ' +
                  JSON.stringify({
                    id: 'reply',
                    object: 'chat.completion.chunk',
                    created: 1,
                    model: 'fallback',
                    choices: [{ index: 0, delta: { content: 'Recovered' }, finish_reason: null }]
                  }) +
                  '\n\ndata: [DONE]\n\n',
                { headers: { 'content-type': 'text/event-stream' } }
              )
      }).chatModel('fallback')
      const wrap = createRetryableWrap({
        retryPolicy: { enabled: true, maxAttempts: 1, backoffEnabled: false, fallbackModelIds: [] },
        fallbacks: [async () => ({ model: fallback })]
      })!
      const model = wrap(primary)
      const result =
        mode === 'generate'
          ? await generateText({ model, prompt: 'hello', maxRetries: 0 })
          : streamText({ model, prompt: 'hello', maxRetries: 0 })
      expect(await result.text).toBe('Recovered')
      expect(mocks.modelFetch).not.toHaveBeenCalled()
    }
  )
})
