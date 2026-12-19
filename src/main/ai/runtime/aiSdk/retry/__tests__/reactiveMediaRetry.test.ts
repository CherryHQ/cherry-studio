import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { APICallError, generateText, type ModelMessage } from 'ai'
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

  it.each([
    {
      sizes: [2, 3, 4, 15],
      expected: [
        [2, 3, 4, 15],
        [2, 3, 4]
      ]
    },
    {
      sizes: [2, 11, 10],
      expected: [
        [2, 11, 10],
        [2, 10]
      ]
    },
    { sizes: [12, 2, 15], expected: [[12, 2, 15], [12, 2], [2]] },
    { sizes: [12, 13, 15], expected: [[12, 13, 15], [12, 13], [12]] }
  ])('removes only oversized native tool images within the retry cap for $sizes', async ({ sizes, expected }) => {
    const sent: number[][] = []
    const model = makeFakeModel(async ({ prompt }) => {
      const bytes: number[] = []
      for (const message of prompt) {
        if (message.role !== 'tool') continue
        for (const part of message.content) {
          if (part.type !== 'tool-result' || part.output.type !== 'content') continue
          for (const item of part.output.value) {
            if (item.type === 'image-data') bytes.push(Buffer.from(item.data, 'base64').byteLength)
          }
        }
      }
      sent.push(bytes)
      if (bytes.some((size) => size > 10)) {
        throw new APICallError({
          statusCode: 400,
          message: 'Image exceeds 10 bytes',
          url: 'https://provider.invalid',
          requestBodyValues: {}
        })
      }
      return okResult()
    })
    const messages: ModelMessage[] = [{ role: 'user', content: 'Inspect screenshots' }]
    for (const size of sizes) {
      const toolCallId = String(size)
      messages.push(
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: 'read', input: {} }] },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId,
              toolName: 'read',
              output: {
                type: 'content',
                value: [{ type: 'image-data', mediaType: 'image/png', data: Buffer.alloc(size).toString('base64') }]
              }
            }
          ]
        }
      )
    }
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    const result = generateText({ model: wrap(model), messages, maxRetries: 0 })
    if (sizes.every((size) => size > 10)) await expect(result).rejects.toThrow()
    else expect((await result).text).toBe('ok')
    expect(sent).toEqual(expected)
  })

  async function retryToolImages(images: string[][], message: string, exceedsLimit: (sizes: number[]) => boolean) {
    const messages: ModelMessage[] = [{ role: 'user', content: 'Inspect screenshots' }]
    for (const [index, batch] of images.entries()) {
      const toolCallId = String(index)
      messages.push(
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName: 'read', input: {} }] },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId,
              toolName: 'read',
              output: {
                type: 'content',
                value: batch.map((data) => ({ type: 'image-data' as const, mediaType: 'image/png', data }))
              }
            }
          ]
        }
      )
    }

    const sent: number[][] = []
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    const model = makeFakeModel(async ({ prompt }) => {
      prompts.push(prompt)
      const sizes: number[] = []
      for (const entry of prompt) {
        if (entry.role !== 'tool') continue
        for (const part of entry.content) {
          if (part.type !== 'tool-result' || part.output.type !== 'content') continue
          for (const item of part.output.value) {
            if (item.type === 'image-data') sizes.push(Buffer.from(item.data, 'base64').byteLength)
          }
        }
      }
      sent.push(sizes)
      if (exceedsLimit(sizes)) {
        throw new APICallError({ statusCode: 400, message, url: 'https://provider.invalid', requestBodyValues: {} })
      }
      return okResult('recovered')
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
    const result = await generateText({ model: wrap(model), messages, maxRetries: 0 })
    expect(result.text).toBe('recovered')
    return { sent, prompt: prompts[1] }
  }

  it('omits one historical 40 KiB image and keeps the current 100 KiB image under a total limit', async () => {
    const images = [40, 40, 100].map((size, index) => [Buffer.alloc(size * 1024, index).toString('base64')])
    const { sent, prompt } = await retryToolImages(
      images,
      'Total image size is over the 163840 byte limit',
      (sizes) => sizes.reduce((total, size) => total + size, 0) > 160 * 1024
    )
    expect(sent).toEqual([
      [40960, 40960, 102400],
      [40960, 102400]
    ])
    expect(prompt[2].content[0]).toMatchObject({
      output: {
        value: [{ type: 'text', text: expect.stringContaining('media omitted from this request to fit budget') }]
      }
    })
    expect(prompt[4].content[0]).toMatchObject({ output: { value: [{ type: 'image-data', data: images[1][0] }] } })
    expect(prompt[6].content[0]).toMatchObject({ output: { value: [{ type: 'image-data', data: images[2][0] }] } })
  })

  it.each(['trailing CRLF', '76-column MIME wrapping'])(
    'keeps a valid second image with %s on the first retry',
    async (variant) => {
      const oversized = Buffer.alloc(163843).toString('base64')
      const encoded = Buffer.alloc(163840, 1).toString('base64')
      const valid = variant === 'trailing CRLF' ? encoded + '\r\n' : encoded.match(/.{1,76}/g)!.join('\r\n')
      const { sent, prompt } = await retryToolImages([[oversized, valid]], 'Image exceeds 160 KiB', (sizes) =>
        sizes.some((size) => size > 160 * 1024)
      )
      expect(sent).toEqual([[163843, 163840], [163840]])
      expect(prompt[2].content[0]).toMatchObject({
        output: {
          value: [
            { type: 'text', text: expect.stringContaining('exceeds provider image size limit') },
            { type: 'image-data', data: valid }
          ]
        }
      })
    }
  )

  it('compares binary and base64 image bytes without dropping a larger PDF or a valid tool image', async () => {
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    const model = makeFakeModel(async ({ prompt }) => {
      prompts.push(prompt)
      if (prompts.length === 1) {
        throw new APICallError({
          statusCode: 400,
          message: 'Image exceeds 160 KiB',
          url: 'https://provider.invalid',
          requestBodyValues: {}
        })
      }
      return okResult()
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
    await generateText({
      model: wrap(model),
      maxRetries: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'file', mediaType: 'application/pdf', data: Buffer.alloc(200000) },
            { type: 'file', mediaType: 'image/png', data: Buffer.alloc(163841) }
          ]
        },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'read', toolName: 'read', input: {} }] },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'read',
              toolName: 'read',
              output: {
                type: 'content',
                value: [{ type: 'image-data', mediaType: 'image/png', data: Buffer.alloc(163840).toString('base64') }]
              }
            }
          ]
        }
      ]
    })
    expect(prompts[1][0].content).toMatchObject([
      { type: 'file', mediaType: 'application/pdf' },
      { type: 'text', text: expect.stringContaining('exceeds provider image size limit') }
    ])
    expect(prompts[1][2]).toEqual(prompts[0][2])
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
      { statusCode: 400, message: '400: Too many images (at most 2 images allowed)' },
      { statusCode: 400, message: 'Total image size is too large' },
      { statusCode: 400, message: 'Total image size is over the 163840 byte limit' },
      { statusCode: 400, message: 'Combined image size is over the 163840-byte limit' },
      { statusCode: 400, message: 'Combined image size exceeds 5 MB' }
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
