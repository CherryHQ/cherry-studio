import { APICallError, wrapLanguageModel } from 'ai'
import { describe, expect, it } from 'vitest'

import { coreExtensions, ExtensionRegistry } from '@cherrystudio/model-runtime/runtime'
import { serializeError } from '@main/ai/utils/serializeError'

import { normalizeProviderError, providerErrorBoundaryMiddleware } from '../providerErrorBoundary'

function headerConversionError(): TypeError {
  try {
    new Headers({ 'X-Custom-Header': 'prefix 错' })
  } catch (error) {
    if (error instanceof TypeError) return error
    throw error
  }
  throw new Error('Expected Headers to reject a non-ByteString value')
}

describe('provider request header errors', () => {
  it.each(['cherry-error-code', 'Cherry-Error-Code'])(
    'marks a 409 conflict declared by the %s header non-retryable',
    (headerName) => {
      const error = new APICallError({
        message: 'The idempotent request cannot be accepted.',
        url: 'https://cloud.invalid/v1/messages',
        requestBodyValues: {},
        statusCode: 409,
        responseHeaders: { [headerName]: 'REQUEST_IN_PROGRESS' }
      })

      expect(normalizeProviderError(error)).toMatchObject({ statusCode: 409, isRetryable: false })
    }
  )

  it('gives a real Headers ByteString failure a localized request-header explanation across IPC', () => {
    const original = headerConversionError()
    expect(original.message).toMatch(/index 7.*38169.*greater than 255/)
    expect(serializeError(normalizeProviderError(original))).toMatchObject({
      i18nKey: 'provider_request_headers_invalid'
    })
  })

  it.each(['doGenerate', 'doStream'] as const)(
    'maps SDK %s header conversion before transport is called',
    async (method) => {
      let sent = false
      const registry = new ExtensionRegistry()
      registry.registerAll(coreExtensions)
      const provider = await registry.createProvider('deepseek', {
        baseURL: 'https://example.test/v1',
        apiKey: 'test-key',
        headers: { 'X-Custom-Header': 'prefix 错' },
        fetch: async () => {
          sent = true
          throw new Error('Invalid headers must be rejected before transport')
        }
      })
      const model = wrapLanguageModel({
        model: provider.languageModel('deepseek-v4-flash'),
        middleware: providerErrorBoundaryMiddleware
      })
      const error = await Promise.resolve(
        model[method]({ prompt: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] })
      ).catch((error: unknown) => error)
      expect(serializeError(error)).toMatchObject({ i18nKey: 'provider_request_headers_invalid' })
      expect(sent).toBe(false)
    }
  )

  it('preserves unrelated TypeErrors and provider text that quotes the conversion exception', () => {
    const errors = [
      new TypeError('fetch failed'),
      new Error(headerConversionError().message),
      new TypeError('ByteString')
    ]
    for (const error of errors) expect(normalizeProviderError(error)).toBe(error)
  })

  it('sends Chinese conversation content and Latin-1 header values normally', async () => {
    let body = ''
    const registry = new ExtensionRegistry()
    registry.registerAll(coreExtensions)
    const provider = await registry.createProvider('deepseek', {
      baseURL: 'https://example.test/v1',
      apiKey: 'test-key',
      headers: { 'X-Custom-Header': 'café' },
      fetch: async (_input, init) => {
        body = String(init?.body)
        return Response.json({
          id: 'test',
          model: 'deepseek-v4-flash',
          created: 1,
          choices: [{ index: 0, message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
        })
      }
    })
    const model = wrapLanguageModel({
      model: provider.languageModel('deepseek-v4-flash'),
      middleware: providerErrorBoundaryMiddleware
    })
    const result = await model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }] })
    expect(JSON.parse(body).messages).toEqual([{ role: 'user', content: '你好' }])
    expect(result.content).toContainEqual({ type: 'text', text: '你好' })
  })
})
