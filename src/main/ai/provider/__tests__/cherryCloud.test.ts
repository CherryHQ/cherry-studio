import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { formatProviderError, normalizeProviderError } from '@earendil-works/pi-ai/utils/error-body'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { generateText, streamText } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { recoverableModelTransportFailure } from '@main/ai/runtime/aiSdk/failureFacts'
import { createRetryableWrap } from '@main/ai/runtime/aiSdk/retry/createRetryableWrap'
import { serializeError } from '@main/ai/utils/serializeError'
import { objectGatewayError } from '@main/features/apiGateway/errors'
import enUS from '@main/i18n/locales/en-us.json'
import zhCN from '@main/i18n/locales/zh-cn.json'
// oxlint-disable-next-line no-restricted-imports -- Assert real renderer classification for the gateway/Pi error end-to-end.
import { classifyError } from '@renderer/utils/errorClassifier'
import { getSafeProviderErrorMessage } from '@shared/ai/providerError'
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
  })

  describe('availability refresh failures', () => {
    async function refreshFailure(
      cause: unknown,
      format: 'openai' | 'anthropic' = 'openai',
      language: 'en-US' | 'zh-CN' = 'en-US'
    ) {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', language)
      mocks.syncEntitledModelsIfStale.mockRejectedValueOnce(cause)
      const anthropic = format === 'anthropic'
      const endpoint = anthropic ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      const path = anthropic ? '/v1/messages' : '/v1/chat/completions'
      const config = buildCherryCloudProviderConfig(endpoint, undefined, MODEL_ID)
      const error = await config.providerSettings.fetch!(`https://cloud.cherryai.com.cn${path}`, {
        method: 'POST',
        body: '{}'
      }).catch((err: unknown) => err)
      expect(error).toBeInstanceOf(ModelUnavailableError)
      expect(error).toHaveProperty('cause', cause)
      expect(mocks.modelFetch).not.toHaveBeenCalled()
      return error
    }

    function workFailure(error: unknown, format: 'openai' | 'anthropic') {
      const gatewayError = objectGatewayError(error, serializeError(error), format)
      const message = formatProviderError(normalizeProviderError(gatewayError))
      expect(gatewayError).toHaveProperty('status', 503)
      expect(gatewayError).not.toHaveProperty('error.error.cause')
      const workError = {
        name: 'Error',
        message,
        stack: null,
        reason: 'model-error',
        streamStage: 'response-stream'
      } as const
      return {
        message: getSafeProviderErrorMessage({ message }),
        diagnosis: classifyError(workError, CHERRY_CLOUD_PROVIDER_ID)
      }
    }

    describe.each(['openai', 'anthropic'] as const)('Work via %s', (format) => {
      it.each([
        new Error('net::ERR_SOCKET_NOT_CONNECTED'),
        new Error('net::ERR_CONNECTION_RESET'),
        new Error('net::ERR_NETWORK_IO_SUSPENDED'),
        new DOMException('Request timed out', 'TimeoutError'),
        new TypeError('fetch failed'),
        Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
      ])('offers a network retry for $message', async (cause) => {
        const error = await refreshFailure(cause, format)
        const { message, diagnosis } = workFailure(error, format)
        expect(message).toBe(enUS['chat.cherry_cloud.unreachable'])
        expect(message).toMatch(/Cherry Cloud is unreachable.*retry/)
        expect(diagnosis).toMatchObject({ category: 'network', i18nKey: 'error.diagnosis.network' })
      })
    })

    it('shows the Chinese retry message without diagnosing a stream interruption in Work', async () => {
      const error = await refreshFailure(new Error('net::ERR_CONNECTION_RESET'), 'openai', 'zh-CN')
      const { message, diagnosis } = workFailure(error, 'openai')
      expect(message).toBe(zhCN['chat.cherry_cloud.unreachable'])
      expect(message).toMatch(/Cherry Cloud.*重试/)
      expect(diagnosis.category).not.toBe('stream')
      expect(diagnosis.i18nKey).not.toBe('error.diagnosis.stream')
    })

    it.each([
      ['net::ERR_CONNECTION_RESET', 'interrupted'],
      ['net::ERR_NETWORK_IO_SUSPENDED', 'network-unavailable']
    ])('preserves recovery and directs Chat to network settings for %s', async (message, recovery) => {
      const error = await refreshFailure(new Error(message))
      expect(recoverableModelTransportFailure(error)).toBe(recovery)
      const serialized = serializeError(error)
      expect(serialized).toMatchObject({
        statusCode: 503,
        providerErrorCategory: 'network',
        message: enUS['chat.cherry_cloud.unreachable']
      })
      expect(classifyError({ ...serialized, streamStage: 'response-stream' }, CHERRY_CLOUD_PROVIDER_ID)).toMatchObject({
        category: 'network',
        i18nKey: 'error.diagnosis.network',
        navTarget: '/settings/general'
      })
    })

    it.each([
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
