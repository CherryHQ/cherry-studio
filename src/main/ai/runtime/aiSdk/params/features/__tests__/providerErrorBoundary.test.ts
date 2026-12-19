import { APICallError, wrapLanguageModel } from 'ai'
import { describe, expect, it } from 'vitest'

import { coreExtensions, ExtensionRegistry } from '@cherrystudio/ai-core/provider'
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

describe('permanent request shape rejections', () => {
  const conversion =
    'Claude server-side tool type "web_search_20250305" is not supported by OpenAI-compatible conversion'
  const base = {
    url: 'https://relay.test/v1/messages',
    requestBodyValues: { tools: [{ type: 'web_search_20250305' }] },
    statusCode: 500,
    message: 'Internal Server Error',
    responseHeaders: { 'request-id': 'test' },
    cause: new Error('relay')
  }

  it.each([
    { message: conversion },
    { responseBody: JSON.stringify({ error: { message: conversion } }) },
    { data: { error: { message: conversion } } },
    { responseBody: conversion },
    { data: { message: 'Server error', detail: { error: { message: 'Tool type “web_fetch_20250910” is unknown' } } } },
    { responseBody: JSON.stringify({ detail: 'Unsupported server-side tool type "web_search_20250305"' }) },
    { message: 'content block type "document" is not supported by OpenAI-compatible conversion' },
    { statusCode: 501, message: 'Invalid content block for OpenAI conversion' }
  ])('preserves diagnostics while disabling retries for %j', (details) => {
    const error = new APICallError({ ...base, ...details })
    expect(normalizeProviderError(error)).toMatchObject({ ...base, ...details, isRetryable: false })
  })

  it.each([
    {},
    { message: 'Upstream temporarily unavailable' },
    { message: 'Model overloaded' },
    { responseBody: '' },
    { responseBody: '<html>Internal Server Error</html>' },
    { responseBody: JSON.stringify({ request: { prompt: conversion } }) },
    { statusCode: 503, message: conversion },
    { statusCode: 429, message: conversion, responseHeaders: { 'retry-after': '1.6' } }
  ])('keeps retryable errors unchanged for %j', (details) => {
    const error = new APICallError({ ...base, ...details })
    expect(normalizeProviderError(error)).toBe(error)
    expect(error.isRetryable).toBe(true)
  })
})
