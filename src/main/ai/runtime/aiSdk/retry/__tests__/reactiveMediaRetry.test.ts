import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { APICallError, generateText } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { createRetryableWrap } from '../createRetryableWrap'
import type { RetryPolicy } from '../retryPolicy'

function policy(enabled = false, maxAttempts = 2): RetryPolicy {
  return { enabled, maxAttempts, backoffEnabled: false, fallbackModelIds: [] }
}

function makeFakeModel(
  doGenerate: (options: LanguageModelV3CallOptions) => Promise<Awaited<ReturnType<LanguageModelV3['doGenerate']>>>
): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'test',
    modelId: 'test-model',
    supportedUrls: {},
    doGenerate,
    doStream: vi.fn()
  } as unknown as LanguageModelV3
}

function okResult(text = 'ok') {
  return {
    content: [{ type: 'text' as const, text }],
    finishReason: { unified: 'stop' as const, raw: 'stop' },
    usage: {
      inputTokens: { total: 10, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 5, text: undefined, reasoning: undefined }
    },
    warnings: []
  }
}

describe('reactiveMediaRetry', () => {
  const budgetMessage = 'media inputs exceed the remaining encoded media budget after processing'

  it.each(['text', 'attachment'])(
    'leaves a current %s turn intact on success and surfaces a budget refusal without retrying',
    async (kind) => {
      const prompts: LanguageModelV3CallOptions['prompt'][] = []
      const model = makeFakeModel(async ({ prompt }) => {
        prompts.push(prompt)
        if (prompts.length === 1) return okResult()
        throw new APICallError({
          message: budgetMessage,
          statusCode: 400,
          url: 'https://provider.invalid/v1/messages',
          requestBodyValues: {}
        })
      })
      const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
      const content =
        kind === 'text'
          ? 'hello'
          : [{ type: 'file' as const, data: Buffer.from('current'), mediaType: 'image/png', filename: 'current.png' }]
      const send = () => generateText({ model: wrap(model), maxRetries: 0, messages: [{ role: 'user', content }] })
      expect((await send()).text).toBe('ok')
      expect(prompts).toHaveLength(1)
      expect(prompts[0][0].content[0]).toMatchObject(
        kind === 'text' ? { type: 'text', text: 'hello' } : { type: 'file', filename: 'current.png' }
      )
      await expect(send()).rejects.toThrow(budgetMessage)
      expect(prompts).toHaveLength(2)
    }
  )

  it.each([
    { tail: 'synthetic', history: false, retries: 0 },
    { tail: 'synthetic', history: true, retries: 1 },
    { tail: 'merged', history: true, retries: 1 },
    { tail: 'real', history: false, retries: 1 }
  ])(
    'respects the current turn on repeated budget refusals ($tail tail, history: $history)',
    async ({ tail, history, retries }) => {
      const prompts: LanguageModelV3CallOptions['prompt'][] = []
      const refusal = new APICallError({
        message: budgetMessage,
        statusCode: 400,
        url: 'https://provider.invalid/v1/messages',
        requestBodyValues: {}
      })
      const model = makeFakeModel(async ({ prompt }) => {
        prompts.push(prompt)
        throw refusal
      })
      const wrap = createRetryableWrap({
        fallbacks: [],
        retryPolicy: policy(),
        requestRepairRetries: 3,
        hasSyntheticContinuation: tail !== 'real'
      })!
      const file = (filename: string) => ({
        type: 'file' as const,
        data: Buffer.from(filename),
        mediaType: 'image/png',
        filename
      })
      const continuation = { type: 'text' as const, text: 'Continue' }
      const assistant = { role: 'assistant' as const, content: 'Seen' }
      await expect(
        generateText({
          model: wrap(model),
          maxRetries: 0,
          messages: [
            ...(history ? [{ role: 'user' as const, content: [file('old.png')] }, assistant] : []),
            { role: 'user', content: [file('latest.png'), ...(tail === 'merged' ? [continuation] : [])] },
            ...(tail === 'merged' ? [] : [assistant, { role: 'user' as const, content: [continuation] }])
          ]
        })
      ).rejects.toThrow(budgetMessage)
      expect(prompts).toHaveLength(1 + retries)
      if (retries) {
        expect(prompts[1][0].content[0]).toMatchObject({
          type: 'text',
          text: expect.stringContaining(history ? 'old.png' : 'latest.png')
        })
        expect(prompts[1].slice(1)).toEqual(prompts[0].slice(1))
      }
    }
  )

  it('recovers from a gateway budget rejection by dropping only the oldest half of historical media', async () => {
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    const model = makeFakeModel(async ({ prompt }) => {
      prompts.push(prompt)
      if (prompts.length === 1) {
        throw new APICallError({
          statusCode: 400,
          message: 'Bad Request',
          responseBody: JSON.stringify({ error: { message: budgetMessage, code: 'validation_error' } }),
          url: 'https://provider.invalid/v1/messages',
          requestBodyValues: {}
        })
      }
      return okResult('recovered')
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    const result = await generateText({
      model: wrap(model),
      maxRetries: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', data: Buffer.from('old'), mediaType: 'application/pdf', filename: 'old.pdf' },
            { type: 'file', data: Buffer.from('recent'), mediaType: 'image/png', filename: 'recent.png' }
          ]
        },
        { role: 'assistant', content: 'Seen' },
        {
          role: 'user',
          content: [{ type: 'file', data: Buffer.from('current'), mediaType: 'image/png', filename: 'current.png' }]
        }
      ]
    })
    expect(result.text).toBe('recovered')
    expect(prompts).toHaveLength(2)
    expect(prompts[1][0].content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('old.pdf') })
    expect(prompts[1][0].content[1]).toEqual(prompts[0][0].content[1])
    expect(prompts[1][2]).toEqual(prompts[0][2])
  })

  it('halves historical user and tool media on HTTP 413 while keeping current-turn images intact', async () => {
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    let attempt = 0
    const model = makeFakeModel(async (options) => {
      prompts.push(options.prompt)
      attempt++
      if (attempt === 1) {
        throw new APICallError({
          message: 'Request Entity Too Large',
          url: 'https://provider.invalid/v1/messages',
          requestBodyValues: {},
          statusCode: 413
        })
      }
      return okResult('recovered')
    })

    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    const result = await generateText({
      model: wrap(model),
      maxRetries: 0,
      messages: [
        {
          role: 'user',
          content: [{ type: 'file', data: Buffer.from('hist-0'), mediaType: 'image/png', filename: 'u0.png' }]
        },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read', input: {} }] },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c1',
              toolName: 'read',
              output: { type: 'content', value: [{ type: 'image-data', data: 'AAAA', mediaType: 'image/png' }] }
            }
          ]
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Next' }] },
        {
          role: 'user',
          content: [{ type: 'file', data: Buffer.from('curr-0'), mediaType: 'image/png', filename: 'curr.png' }]
        }
      ]
    })

    expect(result.text).toBe('recovered')
    expect(attempt).toBe(2)
    const retriedPrompt = prompts[1]
    // 2 historical media blocks -> halved to 1 omitted (oldest user file)
    expect(retriedPrompt[0].content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"u0.png" (image/png')
    })
    // Current-turn image preserved intact
    expect(retriedPrompt[4].content[0]).toMatchObject({ type: 'file', filename: 'curr.png' })
  })

  it('tightens image count on 400 image-count rejection and recovers', async () => {
    let calls = 0
    const model = makeFakeModel(async () => {
      calls++
      if (calls === 1) {
        throw new APICallError({
          message: '400: At most 1 image(s) may be provided',
          url: 'https://provider.invalid/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400
        })
      }
      return okResult('count-recovered')
    })

    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
    const result = await generateText({
      model: wrap(model),
      maxRetries: 0,
      messages: [
        { role: 'user', content: [{ type: 'file', data: Buffer.from('img-1'), mediaType: 'image/png' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Seen' }] },
        { role: 'user', content: [{ type: 'file', data: Buffer.from('img-2'), mediaType: 'image/png' }] }
      ]
    })

    expect(result.text).toBe('count-recovered')
    expect(calls).toBe(2)
  })

  it('isolates the newest bad media block on 400 corrupt-image rejection', async () => {
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    let calls = 0
    const model = makeFakeModel(async (options) => {
      prompts.push(options.prompt)
      calls++
      if (calls === 1) {
        throw new APICallError({
          message: 'Could not process image in request',
          url: 'https://provider.invalid/v1/messages',
          requestBodyValues: {},
          statusCode: 400
        })
      }
      return okResult('isolated')
    })

    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
    const result = await generateText({
      model: wrap(model),
      maxRetries: 0,
      messages: [
        {
          role: 'user',
          content: [{ type: 'file', data: Buffer.from('good'), mediaType: 'image/png', filename: 'good.png' }]
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Ok' }] },
        {
          role: 'user',
          content: [{ type: 'file', data: Buffer.from('bad'), mediaType: 'image/png', filename: 'bad.png' }]
        }
      ]
    })

    expect(result.text).toBe('isolated')
    expect(calls).toBe(2)
    expect(prompts[1][0].content[0]).toMatchObject({ type: 'file', filename: 'good.png' })
    expect(prompts[1][2].content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(
        '[media omitted because the provider rejected this image payload (rejected by provider media validation); "bad.png"'
      )
    })
  })

  it('stops after 2 reactive retries and refuses unrelated 400, 409 conflict, and text-only prompts', async () => {
    let calls413 = 0
    const persistent413 = makeFakeModel(async () => {
      calls413++
      throw new APICallError({
        message: 'Payload too large',
        url: 'https://provider.invalid/v1/messages',
        requestBodyValues: {},
        statusCode: 413
      })
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    await expect(
      generateText({
        model: wrap(persistent413),
        maxRetries: 0,
        messages: [
          { role: 'user', content: [{ type: 'file', data: Buffer.from('h1'), mediaType: 'image/png' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'Ok' }] },
          { role: 'user', content: [{ type: 'file', data: Buffer.from('c1'), mediaType: 'image/png' }] }
        ]
      })
    ).rejects.toThrow()
    expect(calls413).toBe(3) // 1 initial + 2 reactive retries

    for (const [statusCode, message] of [
      [400, 'Invalid temperature parameter'],
      [409, 'Generation conflict'],
      [413, 'Payload too large']
    ] as const) {
      let count = 0
      const noRetryModel = makeFakeModel(async () => {
        count++
        throw new APICallError({
          message,
          url: 'https://cloud.cherryai.com.cn/v1/chat/completions',
          requestBodyValues: {},
          statusCode
        })
      })
      await expect(
        generateText({
          model: wrap(noRetryModel),
          maxRetries: 0,
          // Text-only for the 413 case; image attached for 400/409 cases
          messages:
            statusCode === 413
              ? [{ role: 'user', content: 'No media here' }]
              : [{ role: 'user', content: [{ type: 'file', data: Buffer.from('x'), mediaType: 'image/png' }] }]
        })
      ).rejects.toThrow()
      expect(count).toBe(1)
    }
  })

  it('targets only image parts on image validation and image-count rejections while preserving unrelated PDFs (Finding #9)', async () => {
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    let calls = 0
    const badImageModel = makeFakeModel(async (options) => {
      prompts.push(options.prompt)
      calls++
      if (calls === 1) {
        throw new APICallError({
          message: '400: Could not process image',
          url: 'https://provider.invalid/v1/messages',
          requestBodyValues: {},
          statusCode: 400
        })
      }
      return okResult('recovered-bad-image')
    })

    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
    const badRes = await generateText({
      model: wrap(badImageModel),
      maxRetries: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', data: Buffer.from('bad-img'), mediaType: 'image/png', filename: 'bad.png' },
            { type: 'file', data: Buffer.from('pdf-1'), mediaType: 'application/pdf', filename: 'doc1.pdf' },
            { type: 'file', data: Buffer.from('pdf-2'), mediaType: 'application/pdf', filename: 'doc2.pdf' }
          ]
        }
      ]
    })
    expect(badRes.text).toBe('recovered-bad-image')
    expect(calls).toBe(2)
    expect(prompts[1][0].content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('"bad.png"') })
    expect(prompts[1][0].content[1]).toMatchObject({ type: 'file', filename: 'doc1.pdf' })
    expect(prompts[1][0].content[2]).toMatchObject({ type: 'file', filename: 'doc2.pdf' })

    const countPrompts: LanguageModelV3CallOptions['prompt'][] = []
    let countCalls = 0
    const imageCountModel = makeFakeModel(async (options) => {
      countPrompts.push(options.prompt)
      countCalls++
      if (countCalls === 1) {
        throw new APICallError({
          message: '400: Too many images (at most 1 image allowed)',
          url: 'https://provider.invalid/v1/chat/completions',
          requestBodyValues: {},
          statusCode: 400
        })
      }
      return okResult('recovered-image-count')
    })
    const countRes = await generateText({
      model: wrap(imageCountModel),
      maxRetries: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', data: Buffer.from('hist-pdf'), mediaType: 'application/pdf', filename: 'hist.pdf' },
            { type: 'file', data: Buffer.from('hist-img'), mediaType: 'image/png', filename: 'hist.png' }
          ]
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Ok' }] },
        {
          role: 'user',
          content: [{ type: 'file', data: Buffer.from('curr-img'), mediaType: 'image/png', filename: 'curr.png' }]
        }
      ]
    })
    expect(countRes.text).toBe('recovered-image-count')
    expect(countCalls).toBe(2)
    expect(countPrompts[1][0].content[0]).toMatchObject({ type: 'file', filename: 'hist.pdf' })
    expect(countPrompts[1][0].content[1]).toMatchObject({ type: 'text', text: expect.stringContaining('"hist.png"') })
    expect(countPrompts[1][2].content[0]).toMatchObject({ type: 'file', filename: 'curr.png' })
  })

  it('halves historical tool media after an initial user message in multi-step tool loops while keeping current-step tool media intact', async () => {
    for (const failure of [
      { statusCode: 413, message: 'Request Entity Too Large' },
      { statusCode: 400, message: '400: Too many images (at most 2 images allowed)' }
    ]) {
      const prompts: LanguageModelV3CallOptions['prompt'][] = []
      let attempt = 0
      const model = makeFakeModel(async (options) => {
        prompts.push(options.prompt)
        attempt++
        if (attempt === 1) {
          throw new APICallError({
            message: failure.message,
            url: 'https://provider.invalid/v1/chat/completions',
            requestBodyValues: {},
            statusCode: failure.statusCode
          })
        }
        return okResult('recovered')
      })

      const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
      const result = await generateText({
        model: wrap(model),
        maxRetries: 0,
        messages: [
          { role: 'user', content: 'Inspect screenshots' },
          { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c0', toolName: 'read', input: {} }] },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'c0',
                toolName: 'read',
                output: {
                  type: 'content',
                  value: [{ type: 'image-data', data: 'A'.repeat(200), mediaType: 'image/png' }]
                }
              }
            ]
          },
          { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'read', input: {} }] },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'c1',
                toolName: 'read',
                output: {
                  type: 'content',
                  value: [{ type: 'image-data', data: 'B'.repeat(200), mediaType: 'image/png' }]
                }
              }
            ]
          },
          { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c2', toolName: 'read', input: {} }] },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'c2',
                toolName: 'read',
                output: {
                  type: 'content',
                  value: [{ type: 'image-data', data: 'C'.repeat(400), mediaType: 'image/png' }]
                }
              }
            ]
          }
        ]
      })

      expect(result.text).toBe('recovered')
      expect(attempt).toBe(2)
      const retriedPrompt = prompts[1]
      expect(retriedPrompt[2].content[0]).toMatchObject({
        type: 'tool-result',
        toolCallId: 'c0',
        output: {
          type: 'content',
          value: [{ type: 'text', text: expect.stringContaining('media omitted from this request to fit budget') }]
        }
      })
      expect(retriedPrompt[4].content[0]).toMatchObject({
        type: 'tool-result',
        toolCallId: 'c1',
        output: {
          type: 'content',
          value: [{ type: 'image-data', data: 'B'.repeat(200), mediaType: 'image/png' }]
        }
      })
      expect(retriedPrompt[6].content[0]).toMatchObject({
        type: 'tool-result',
        toolCallId: 'c2',
        output: {
          type: 'content',
          value: [{ type: 'image-data', data: 'C'.repeat(400), mediaType: 'image/png' }]
        }
      })
    }
  })
})
