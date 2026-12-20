import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { wrapLanguageModel } from 'ai'
import { describe, expect, it } from 'vitest'

import { coreExtensions, ExtensionRegistry } from '@cherrystudio/ai-core/provider'
import { serializeError } from '@main/ai/utils/serializeError'
import { objectGatewayError } from '@main/features/apiGateway/errors'
import { ProviderContextOverflowError } from '@shared/ai/providerError'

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

it.each(['name', ''])('routes a Responses error after output with param %j through the gateway', async (param) => {
  const message = 'Input is too long.'
  const frames = [
    { type: 'response.output_text.delta', item_id: 'msg_1', delta: 'hello', sequence_number: 1 },
    {
      type: 'error',
      sequence_number: 2,
      error: { type: 'invalid_request_error', code: 'validation_error', message, param }
    }
  ]
  const provider = createOpenAI({
    apiKey: 'test',
    fetch: async () =>
      new Response(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {
        headers: { 'content-type': 'text/event-stream' }
      })
  })
  const model = wrapLanguageModel({ model: provider.responses('gpt-4o'), middleware: providerErrorBoundaryMiddleware })
  const { stream } = await model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
  const parts: LanguageModelV3StreamPart[] = []
  await stream.pipeTo(
    new WritableStream({
      write(part) {
        parts.push(part)
      }
    })
  )
  expect(parts).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'hello' }))
  const error = parts.find((part) => part.type === 'error')?.error
  expect(error instanceof ProviderContextOverflowError).toBe(param === '')
  const serialized = serializeError(error)
  expect(serialized.message).toBe(message)
  expect(serialized.providerErrorCategory === 'context_length').toBe(param === '')
  expect(objectGatewayError(error, serialized, 'openai-responses')).toMatchObject({
    status: 400,
    error: { error: { code: param === '' ? 'context_length_exceeded' : 'bad_request' } }
  })
})
