import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import { formatProviderError, normalizeProviderError } from '@earendil-works/pi-ai/utils/error-body'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { APICallError, generateText } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { extractGatewayNetworkCategory, nativeOutcomeTerminal } from '@main/ai/agentSession/nativeSubmission'
import { buildCherryCloudProviderConfig } from '@main/ai/provider/cherryCloud'
import { serializeError } from '@main/ai/utils/serializeError'
import enUS from '@main/i18n/locales/en-us.json'
import zhCN from '@main/i18n/locales/zh-cn.json'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { getSafeProviderErrorMessage } from '@shared/ai/providerError'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { objectGatewayError } from '../errors'

const cloud = vi.hoisted(() => ({
  getApiOrigin: () => 'https://cloud.cherryai.com.cn',
  modelFetch: vi.fn(),
  syncEntitledModelsIfStale: vi.fn()
}))

vi.mock('@application', async () =>
  (await import('@test-mocks/main/application')).mockApplicationFactory({ CherryCloudService: cloud } as never)
)

const MODEL_ID = `${CHERRY_CLOUD_PROVIDER_ID}::cloud-model` as const

function workFailure(gatewayError: Error) {
  const message = formatProviderError(normalizeProviderError(gatewayError))
  const terminal = nativeOutcomeTerminal({
    outcome: 'failed',
    error: { operation: 'input', code: 'model_error', message }
  })
  if (terminal?.status !== 'error') throw new Error('Expected a failed native input')
  expect(terminal.error.message).toBe(message)
  return serializeError(terminal.error)
}

describe.each(['openai', 'anthropic'] as const)('Cherry Cloud Work via %s', (format) => {
  async function refreshFailure(cause: Error) {
    cloud.syncEntitledModelsIfStale.mockRejectedValueOnce(cause)
    const anthropic = format === 'anthropic'
    const endpoint = anthropic ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    const { providerSettings } = buildCherryCloudProviderConfig(endpoint, undefined, MODEL_ID)
    const settings = {
      apiKey: 'test',
      baseURL: 'https://cloud.cherryai.com.cn/v1',
      fetch: providerSettings.fetch
    }
    const model = anthropic
      ? createAnthropic(settings)('cloud-model')
      : createOpenAICompatible({ ...settings, name: 'cloud' }).chatModel('cloud-model')
    const error = await generateText({ model, prompt: 'hello', maxRetries: 0 }).catch((err: unknown) => err)
    expect(cloud.modelFetch).not.toHaveBeenCalled()
    return objectGatewayError(error, serializeError(error), format)
  }

  describe.each([
    ['en-US', enUS],
    ['zh-CN', zhCN]
  ] as const)('%s', (language, locale) => {
    it.each([
      new DOMException('Request timed out', 'TimeoutError'),
      new Error('net::ERR_NAME_NOT_RESOLVED'),
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })
    ])('preserves network diagnosis without leaking $message', async (cause) => {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', language)
      const gatewayError = await refreshFailure(cause)
      expect.soft(gatewayError).toHaveProperty('status', 503)
      expect.soft(gatewayError).toHaveProperty('error.error.providerErrorCategory', 'network')
      expect(gatewayError).not.toHaveProperty('error.providerErrorCategory')
      expect(gatewayError).not.toHaveProperty('error.error.cause')
      const tokens = /net::ERR_|ECONNRESET|TimeoutError|Request timed out|Cannot connect to API/
      expect(JSON.stringify(gatewayError)).not.toMatch(tokens)
      const serialized = workFailure(gatewayError)
      expect.soft(serialized.providerErrorCategory).toBe('network')
      expect(serialized.statusCode).toBeUndefined()
      expect(serialized.message).not.toMatch(tokens)
      expect(toExecutionFailure(serialized, MODEL_ID).failure.reasonCode).toBe('network')
      expect(getSafeProviderErrorMessage({ message: serialized.message })).toBe(locale['chat.cherry_cloud.unreachable'])
    })
  })

  it.each(['net::ERR_CERT_AUTHORITY_INVALID', 'net::ERR_TUNNEL_CONNECTION_FAILED'])(
    'retains %s for proxy diagnosis',
    async (message) => {
      const gatewayError = await refreshFailure(new Error(message))
      expect(gatewayError).toHaveProperty('error.error.cause.message', message)
      expect(gatewayError).not.toHaveProperty('error.error.providerErrorCategory')
      expect(workFailure(gatewayError).providerErrorCategory).toBeUndefined()
    }
  )

  const upstream = { message: 'Upstream failure', providerErrorCategory: 'network' }
  it.each([{ error: upstream }, upstream])('drops an upstream network marker on HTTP 503 (%j)', (body) => {
    const error = new APICallError({
      message: upstream.message,
      statusCode: 503,
      url: 'https://example.com',
      requestBodyValues: {},
      responseBody: JSON.stringify(body)
    })
    const gatewayError = objectGatewayError(error, serializeError(error), format)
    expect(gatewayError).toHaveProperty('status', 503)
    expect.soft(gatewayError).not.toHaveProperty('error.providerErrorCategory')
    expect.soft(gatewayError).not.toHaveProperty('error.error.providerErrorCategory')
    const serialized = workFailure(gatewayError)
    expect.soft(serialized.message).not.toMatch(/providerErrorCategory|network/i)
    expect.soft(serialized.providerErrorCategory).toBeUndefined()
    expect(toExecutionFailure(serialized, MODEL_ID).failure.reasonCode).toBe('provider_unavailable')
  })

  it('preserves a provider authentication failure', () => {
    const message = 'Invalid authentication credentials'
    const error = new APICallError({
      message,
      statusCode: 401,
      url: 'https://example.com',
      requestBodyValues: {},
      responseBody: JSON.stringify({ error: { message } })
    })
    const gatewayError = objectGatewayError(error, serializeError(error), format)
    expect(gatewayError).toHaveProperty('status', 401)
    expect(gatewayError).not.toHaveProperty('error.error.providerErrorCategory')
    const serialized = workFailure(gatewayError)
    expect(serialized.providerErrorCategory).toBeUndefined()
    expect(toExecutionFailure(serialized, MODEL_ID).failure.reasonCode).toBe('auth')
  })
})

it('keeps aborted native inputs paused', () => {
  expect(nativeOutcomeTerminal({ outcome: 'aborted' })).toEqual({ status: 'paused' })
})

const marked = '{"error":{"providerErrorCategory":"network"}}'
it.each([
  `400: ${marked}`,
  `500: ${marked}`,
  `Summarization failed: 503: ${marked}`,
  `API Error: 503: ${marked}`,
  '503: {"providerErrorCategory":"network"}',
  '503: invalid',
  '503: {}',
  '503: {"error":{}}',
  '503: {"error":{"providerErrorCategory":"auth"}}',
  undefined
])('ignores unrecognized gateway messages (%s)', (message) => {
  expect(extractGatewayNetworkCategory(message)).toBeUndefined()
})
