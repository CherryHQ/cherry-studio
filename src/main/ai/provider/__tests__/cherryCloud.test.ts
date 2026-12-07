import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'

import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { generateText, streamText } from 'ai'
import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { modelService } from '@data/services/ModelService'
import { createRetryableWrap } from '@main/ai/runtime/aiSdk/retry/createRetryableWrap'
import {
  type CherryAccountCredentials,
  cherryAccountCredentialStore
} from '@main/services/cherryCloud/CherryAccountCredentialStore'
import { CherryCloudService } from '@main/services/cherryCloud/CherryCloudService'
import { createDeviceKeyPair } from '@main/services/cherryCloud/crypto'
import { CHERRYAI_API_BASE_URL, CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { makeModel } from '../../__tests__/fixtures/model'
import { makeProvider } from '../../__tests__/fixtures/provider'
import { providerToAiSdkConfig } from '../config'

const mocks = vi.hoisted(() => ({
  modelFetch: vi.fn(),
  getApiOrigin: vi.fn(),
  syncEntitledModelsIfStale: vi.fn()
}))

const desktopRegion = vi.hoisted(() => ({
  getEdition: () => 'cn' as const,
  takeStartupCredentials: vi.fn<() => CherryAccountCredentials | null>()
}))

vi.mock('@application', async () =>
  (await import('@test-mocks/main/application')).mockApplicationFactory({ CherryCloudService: mocks } as never)
)

vi.mock('@main/services/DesktopRegionService', () => ({ desktopRegionService: desktopRegion }))

vi.mock('systeminformation', () => ({
  uuid: vi.fn(async () => ({ os: 'abcdef12123456789abc1234567890ab', hardware: '', macs: [] }))
}))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange: vi.fn() }))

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

  it.each([
    { cause: Object.assign(new Error('rejected account request'), { statusCode: 401 }), auth: true },
    { cause: Object.assign(new Error('cloud unavailable'), { statusCode: 503 }), auth: false },
    { cause: new TypeError('network failure'), auth: false },
    { cause: new DOMException('sync canceled', 'AbortError'), auth: false }
  ])('fails before sending a model POST when preflight throws $cause', async ({ cause, auth }) => {
    mocks.syncEntitledModelsIfStale.mockRejectedValueOnce(cause)

    const config = buildCherryCloudProviderConfig(ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, undefined, MODEL_ID)
    const error = await config.providerSettings.fetch!('https://cloud.cherryai.com.cn/v1/chat/completions', {
      method: 'POST',
      body: '{}'
    }).catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(ModelUnavailableError)
    expect(error).toMatchObject({ name: 'ModelUnavailableError', cause })
    if (auth) expect(error).toMatchObject({ statusCode: 401, providerErrorCategory: 'auth' })
    else expect(error).not.toHaveProperty('providerErrorCategory')
    expect(mocks.modelFetch).not.toHaveBeenCalled()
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

describe('Cherry Cloud provider at the Electron HTTP boundary', () => {
  const origin = 'https://cloud.cherryai.com.cn'
  const accountPath = '/api/v1/account'
  const refreshPath = '/api/v1/product-sessions/refresh'
  const catalogPath = '/v1/models?limit=1000&catalog=full'
  const modelPath = '/v1/chat/completions'
  const body = '{"model":"cloud-model","messages":[{"role":"user","content":"Hello"}]}'
  const sessionId = randomUUID()
  const deviceId = randomUUID()
  const accountId = randomUUID()
  const expiresAt = '2030-02-01T03:04:05Z'
  const device = createDeviceKeyPair()
  const token = (character: string) => character.repeat(42) + 'A'
  const netFetch = vi.mocked(net.fetch)
  let service: CherryCloudService

  const refresh = (character: string) =>
    Response.json({
      token_set: {
        token_type: 'Bearer',
        access_token: token(character),
        refresh_token: token('R'),
        expires_in: 600,
        session_id: sessionId,
        session_expires_at: expiresAt
      }
    })
  const account = () =>
    Response.json({
      account: { id: accountId },
      session: { id: sessionId, expires_at: expiresAt },
      device: { id: deviceId },
      entitlements: [
        { plan_id: randomUUID(), plan_name: 'Plus', is_free: false, status: 'active', model_ids: ['cloud-model'] }
      ]
    })
  const catalog = (guest = false) =>
    Response.json({
      data: [
        {
          id: 'cloud-model',
          display_name: 'Cloud model',
          endpoint_type: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          context_window: 128_000,
          max_output_tokens: 8_192,
          capabilities: [],
          available_features: ['chat', 'translate'],
          standalone: guest,
          requires_login: !guest
        }
      ]
    })

  beforeEach(async () => {
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_API_ORIGIN', '')
    vi.stubEnv('MAIN_VITE_CHERRY_CLOUD_CLIENT_SECRET', 'fixture-cloud-client-secret')
    netFetch.mockReset().mockRejectedValue(new Error('Unexpected HTTP request'))
    desktopRegion.takeStartupCredentials.mockReset().mockReturnValue(null)
    // The PR head still resolves this service through the container.
    MockApplicationUtils.setService('DesktopRegionService', desktopRegion)
    vi.spyOn(cherryAccountCredentialStore, 'replace').mockImplementation(() => undefined)
    vi.spyOn(modelService, 'list').mockReturnValue([])
    vi.spyOn(modelService, 'create').mockReturnValue([])
    CherryCloudService.resetInstances()
    service = new CherryCloudService()
    MockApplicationUtils.setService('CherryCloudService', service)
    await service._doInit()
  })

  afterEach(async () => {
    await service._doStop()
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    netFetch.mockReset()
  })

  async function restoreAccount() {
    await service._doStop()
    desktopRegion.takeStartupCredentials.mockReturnValue({
      version: 1,
      devicePublicKey: device.publicKey,
      devicePrivateKey: device.privateKey,
      session: {
        apiOrigin: origin,
        refreshToken: token('R'),
        sessionId,
        deviceId,
        accountId,
        displayName: null,
        sessionExpiresAt: Date.parse(expiresAt)
      }
    })
    await service._doInit()
    // Let the startup model sync finish against the default HTTP rejection before scheduling diagnostic replies.
    await service.syncEntitledModelsIfStale().catch(() => undefined)
    netFetch.mockClear()
    netFetch.mockResolvedValueOnce(refresh('A')).mockResolvedValueOnce(account())
    await expect(service.diagnoseSession()).resolves.toMatchObject({ status: 'ok', hasActivePaidSubscription: true })
    netFetch.mockClear()
  }

  function paths() {
    return netFetch.mock.calls.map(([url, init]) => [init?.method, String(url)])
  }

  async function postModel() {
    const provider = makeProvider({
      id: CHERRY_CLOUD_PROVIDER_ID,
      apiKeys: [],
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: CHERRYAI_API_BASE_URL } }
    })
    const model = makeModel({
      id: MODEL_ID,
      providerId: CHERRY_CLOUD_PROVIDER_ID,
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    const config = await providerToAiSdkConfig(provider, model)
    expect(config.providerSettings).toMatchObject({ baseURL: `${origin}/v1` })
    return config.providerSettings.fetch!(origin + modelPath, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'caller-model-operation' },
      body
    })
  }

  it('serves a paid model via a signed POST, real refresh and one re-signed retry', async () => {
    await restoreAccount()
    const reply = { choices: [{ message: { role: 'assistant', content: 'Hello from Cloud' } }] }
    netFetch
      .mockResolvedValueOnce(account())
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(new Response(null, { status: 401, headers: { 'Cherry-Error-Code': 'AUTH_REQUIRED' } }))
      .mockResolvedValueOnce(refresh('B'))
      .mockResolvedValueOnce(Response.json(reply))

    const response = await postModel()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(reply)
    expect(paths()).toEqual([
      ['GET', origin + accountPath],
      ['GET', origin + catalogPath],
      ['POST', origin + modelPath],
      ['POST', origin + refreshPath],
      ['POST', origin + modelPath]
    ])

    const first = netFetch.mock.calls[2][1]!
    const retried = netFetch.mock.calls[4][1]!
    const firstHeaders = new Headers(first.headers)
    const retriedHeaders = new Headers(retried.headers)
    expect(firstHeaders.get('Authorization')).toBe(`Bearer ${token('A')}`)
    expect(retriedHeaders.get('Authorization')).toBe(`Bearer ${token('B')}`)
    expect(new Headers(netFetch.mock.calls[3][1]?.headers).get('Authorization')).toBeNull()
    expect(retriedHeaders.get('Cherry-Request-ID')).not.toBe(firstHeaders.get('Cherry-Request-ID'))
    expect(retriedHeaders.get('Cherry-Signature')).not.toBe(firstHeaders.get('Cherry-Signature'))

    const publicKey = createPublicKey({
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(device.publicKey, 'base64url')]),
      format: 'der',
      type: 'spki'
    })
    for (const [init, headers] of [
      [first, firstHeaders],
      [retried, retriedHeaders]
    ] as const) {
      expect(String(init.body)).toBe(body)
      expect(headers.get('Idempotency-Key')).toBe('caller-model-operation')
      expect(headers.get('Cherry-Signature-Version')).toBe('2')
      const canonical = [
        'cherry-device-signature-v2',
        'POST',
        modelPath,
        headers.get('Cherry-Timestamp'),
        headers.get('Cherry-Request-ID'),
        createHash('sha256').update(body).digest('hex'),
        'caller-model-operation',
        headers.get('Cherry-Machine-Code')
      ].join('\n')
      expect(
        verify(null, Buffer.from(canonical), publicKey, Buffer.from(headers.get('Cherry-Signature')!, 'base64url'))
      ).toBe(true)
    }
  })

  it('surfaces persistent account preflight 401 without sending the model POST', async () => {
    await restoreAccount()
    const refused = () => new Response(null, { status: 401, headers: { 'Cherry-Error-Code': 'AUTH_REQUIRED' } })
    netFetch
      .mockResolvedValueOnce(refused())
      .mockResolvedValueOnce(catalog())
      .mockResolvedValueOnce(refresh('B'))
      .mockResolvedValueOnce(refused())

    const failure = await postModel().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ModelUnavailableError)
    expect(failure).toMatchObject({
      statusCode: 401,
      providerErrorCategory: 'auth',
      cause: { statusCode: 401, message: 'Cherry Cloud request failed (401)' }
    })
    expect(paths()).toEqual([
      ['GET', origin + accountPath],
      ['GET', origin + catalogPath],
      ['POST', origin + refreshPath],
      ['GET', origin + accountPath]
    ])
    expect((await service.getStatus()).phase).toBe('signed-in')
  })

  it('surfaces a refresh 401 during account preflight without sending the model POST', async () => {
    await restoreAccount()
    netFetch.mockImplementation(async (url) => {
      switch (String(url)) {
        case origin + accountPath:
        case origin + refreshPath:
          return new Response(null, { status: 401, headers: { 'Cherry-Error-Code': 'AUTH_REQUIRED' } })
        case origin + catalogPath:
          return catalog()
        default:
          throw new Error('Unexpected HTTP request')
      }
    })

    const failure = await postModel().catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ModelUnavailableError)
    expect(failure).toMatchObject({ statusCode: 401, providerErrorCategory: 'auth' })
    expect(paths().filter(([method, url]) => method === 'POST' && url === origin + refreshPath)).toHaveLength(1)
    expect(paths()).not.toContainEqual(['POST', origin + modelPath])
    expect((await service.getStatus()).phase).toBe('signed-out')
  })

  it('serves a signed-out standalone guest model without a session Bearer', async () => {
    netFetch.mockResolvedValueOnce(catalog(true)).mockResolvedValueOnce(Response.json({ reply: 'guest response' }))
    expect(await (await postModel()).json()).toEqual({ reply: 'guest response' })
    expect(paths()).toEqual([
      ['GET', origin + catalogPath],
      ['POST', origin + modelPath]
    ])
    const headers = new Headers(netFetch.mock.calls[1][1]?.headers)
    expect(headers.get('Authorization')).toBeNull()
    expect(headers.get('X-Client-ID')).toBe('cherry-studio')
    expect(headers.get('X-Signature')).toBeTruthy()
  })
})
