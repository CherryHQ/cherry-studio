import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { APICallError, generateText, type ModelMessage } from 'ai'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'

import { expectWhiteOnTransparent, whiteOnTransparent } from '@main/ai/__tests__/fixtures/oversizedTransparentPng'
import {
  ALL_MEDIA,
  resolveToolResultMediaCapabilities,
  routeToolResultMedia
} from '@main/ai/messages/messageCapabilities'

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

function toolContinuation(steps: number, routed: boolean, webp?: Buffer): ModelMessage[] {
  const messages: ModelMessage[] = [
    {
      role: 'user',
      content: [{ type: 'file', data: Buffer.from('upload'), mediaType: 'image/png', filename: 'upload.png' }]
    }
  ]
  for (let i = 0; i < steps; i++) {
    const toolCallId = String(i)
    const data = (webp ?? Buffer.from('shot' + i)).toString('base64')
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
              value: [{ type: 'image-data', data, mediaType: webp ? 'image/webp' : 'image/png' }]
            }
          }
        ]
      }
    )
  }
  return routed
    ? routeToolResultMedia(messages, ALL_MEDIA, resolveToolResultMediaCapabilities(ALL_MEDIA, 'openai'))
    : messages
}

function rejectContinuation(messages: ModelMessage[], statusCode: number, message: string, failures: number) {
  const prompts: LanguageModelV3CallOptions['prompt'][] = []
  const model = makeFakeModel(async ({ prompt }) => {
    prompts.push(prompt)
    if (prompts.length > failures) return okResult()
    throw new APICallError({ message, statusCode, url: 'https://provider.invalid', requestBodyValues: {} })
  })
  const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
  return { prompts, result: generateText({ model: wrap(model), maxRetries: 0, messages }) }
}

it('repairs a rejected oversized transparent WebP without losing white artwork', async () => {
  const data = await whiteOnTransparent(1400).webp({ lossless: true }).toBuffer()
  expect(data.toString('base64').length).toBeGreaterThan(1.5 * 1024 * 1024)
  const { prompts, result } = rejectContinuation(
    [{ role: 'user', content: [{ type: 'file', data, mediaType: 'image/webp' }] }],
    400,
    'Unsupported image',
    1
  )
  await result
  expect(prompts).toHaveLength(2)
  const part = prompts[1][0].content[0]
  if (typeof part === 'string' || part.type !== 'file' || !(part.data instanceof Uint8Array))
    throw new Error('Expected image bytes')
  expect(part.mediaType).toBe('image/png')
  await expectWhiteOnTransparent(part.data, 1400)
})

describe('tool continuation media', () => {
  const rejections = [
    [400, 'Unsupported image'],
    [400, 'Too many images'],
    [413, 'Payload too large']
  ] as const

  it.each(rejections)('surfaces %s %s without dropping the upload for a routed screenshot', async (status, message) => {
    const { prompts, result } = rejectContinuation(toolContinuation(1, true), status, message, 1)
    await expect(result).rejects.toThrow(message)
    expect(prompts).toHaveLength(1)
  })

  it('repairs a routed WebP while preserving its tool marker and the upload', async () => {
    const webp = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } })
      .webp()
      .toBuffer()
    const { prompts, result } = rejectContinuation(toolContinuation(1, true, webp), 400, 'Unsupported image', 1)
    await result
    expect(prompts).toHaveLength(2)
    expect(prompts[1][0]).toEqual(prompts[0][0])
    expect(prompts[1][3]).toMatchObject({
      role: 'user',
      providerOptions: { cherry: { toolResultMedia: true } },
      content: [expect.anything(), { type: 'file', mediaType: 'image/jpeg' }]
    })
  })

  describe.each([true, false])('routed = %s', (routed) => {
    it.each(rejections)('omits only the older screenshot before surfacing %s %s', async (status, message) => {
      const { prompts, result } = rejectContinuation(toolContinuation(2, routed), status, message, 2)
      await expect(result).rejects.toThrow(message)
      expect(prompts).toHaveLength(2)
      expect(prompts[1][0]).toEqual(prompts[0][0])
      expect(prompts[1].at(-1)).toEqual(prompts[0].at(-1))
      if (routed) {
        expect(prompts[1][3].content[1]).toMatchObject({ type: 'text' })
      } else {
        expect(prompts[1][2].content[0]).toMatchObject({ output: { value: [{ type: 'text' }] } })
      }
    })
  })
})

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

  it('isolates the newest historical image block on 400 corrupt-image rejection', async () => {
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
          content: [{ type: 'file', data: Buffer.from('bad'), mediaType: 'image/png', filename: 'bad.png' }]
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Ok' }] },
        {
          role: 'user',
          content: [{ type: 'file', data: Buffer.from('good'), mediaType: 'image/png', filename: 'good.png' }]
        }
      ]
    })

    expect(result.text).toBe('isolated')
    expect(calls).toBe(2)
    expect(prompts[1][2].content[0]).toMatchObject({ type: 'file', filename: 'good.png' })
    expect(prompts[1][0].content[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining(
        '[media omitted because the provider rejected this image payload (rejected by provider media validation); "bad.png"'
      )
    })
  })

  it('repairs user and tool WebP together without changing filenames or dropping images', async () => {
    const webp = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } })
      .webp()
      .toBuffer()
    const base64 = webp.toString('base64')
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    const model = makeFakeModel(async ({ prompt }) => {
      prompts.push(prompt)
      if (prompts.length === 1)
        throw new APICallError({
          message: 'Unsupported image',
          statusCode: 400,
          url: 'https://provider.invalid',
          requestBodyValues: {}
        })
      return okResult()
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
    await generateText({
      model: wrap(model),
      maxRetries: 0,
      messages: [
        { role: 'user', content: [{ type: 'file', data: webp, mediaType: 'image/webp', filename: 'shot.webp' }] },
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c', toolName: 'read', input: {} }] },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'c',
              toolName: 'read',
              output: {
                type: 'content',
                value: [
                  { type: 'image-data', data: base64, mediaType: 'image/webp' },
                  {
                    type: 'file-data',
                    data: `data:image/webp;base64,${base64}`,
                    mediaType: 'image/webp',
                    filename: 'tool.webp'
                  }
                ]
              }
            }
          ]
        }
      ]
    })
    expect(prompts).toHaveLength(2)
    expect(prompts[1][0].content[0]).toMatchObject({
      type: 'file',
      filename: 'shot.webp',
      mediaType: 'image/jpeg',
      data: expect.any(Uint8Array)
    })
    expect(prompts[1][2].content[0]).toMatchObject({
      output: {
        value: [
          { type: 'image-data', data: expect.stringMatching(/^\/9j\//), mediaType: 'image/jpeg' },
          {
            type: 'file-data',
            data: expect.stringMatching(/^data:image\/jpeg;base64,\/9j\//),
            mediaType: 'image/jpeg',
            filename: 'tool.webp'
          }
        ]
      }
    })
  })

  it.each([
    [400, 'Unsupported image'],
    [400, 'Too many images'],
    [413, 'Payload too large']
  ] as const)('surfaces %s %s without removing current user or tool images', async (statusCode, message) => {
    let calls = 0
    const model = makeFakeModel(async () => {
      if (++calls > 1) return okResult()
      throw new APICallError({ message, statusCode, url: 'https://provider.invalid', requestBodyValues: {} })
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
    await expect(
      generateText({
        model: wrap(model),
        maxRetries: 0,
        messages: [
          {
            role: 'user',
            content: [{ type: 'file', data: Buffer.from('bad'), mediaType: 'image/png', filename: 'bad.png' }]
          },
          { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c', toolName: 'read', input: {} }] },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'c',
                toolName: 'read',
                output: { type: 'content', value: [{ type: 'image-data', data: 'AAAA', mediaType: 'image/webp' }] }
              }
            ]
          }
        ]
      })
    ).rejects.toThrow(message)
    expect(calls).toBe(1)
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
          {
            role: 'user',
            content: [
              { type: 'file', data: Buffer.from('h1'), mediaType: 'image/png' },
              { type: 'file', data: Buffer.from('h2'), mediaType: 'image/png' },
              { type: 'file', data: Buffer.from('h3'), mediaType: 'image/png' },
              { type: 'file', data: Buffer.from('h4'), mediaType: 'image/png' }
            ]
          },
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
        },
        { role: 'assistant', content: 'OK' },
        { role: 'user', content: 'Continue' }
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
