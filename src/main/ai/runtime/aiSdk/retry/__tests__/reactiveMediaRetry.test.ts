import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { LLMock } from '@copilotkit/aimock'
import { APICallError, generateText, streamText, wrapLanguageModel } from 'ai'
import { isEqual } from 'es-toolkit'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'

import { getTerminalModelError } from '../../../../utils/retryError'
import { createCherryInImageCompressionMiddleware } from '../../params/features/cherryInImageCompression'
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
  describe('AWS Quick single-frame limit', () => {
    const refusal = 'Image exceeds AWS Quick 50KB single-frame limit and could not be compressed small enough.'
    const rejection = (statusCode?: number) =>
      new APICallError({
        message: refusal,
        statusCode,
        url: 'https://provider.invalid/chat/completions',
        requestBodyValues: {}
      })
    const file = (data: Buffer | string, filename: string, mediaType = 'image/png') => ({
      type: 'file' as const,
      data,
      mediaType,
      filename
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!

    it.each(['bytes', 'base64', 'data-url'] as const)(
      'fits the oversized %s image without dropping its siblings',
      async (format) => {
        const image = await sharp({ create: { width: 132, height: 132, channels: 3, background: 'blue' } })
          .png({ compressionLevel: 0 })
          .toBuffer()
        expect(image.byteLength).toBeGreaterThan(50 * 1024)
        expect(image.byteLength).toBeLessThan(54 * 1024)
        const base64 = image.toString('base64')
        const attachment = file(
          format === 'bytes' ? image : format === 'base64' ? base64 : `data:image/png;base64,${base64}`,
          'large.png'
        )
        const doc = file(Buffer.alloc(60000), 'report.pdf', 'application/pdf')
        const small = file(Buffer.alloc(18120), 'small.png')
        const prompts: LanguageModelV3CallOptions['prompt'][] = []
        const model = wrap(
          makeFakeModel(async ({ prompt }) => {
            prompts.push(prompt)
            if (prompts.length === 1) throw rejection(format === 'bytes' ? 400 : undefined)
            return okResult()
          })
        )

        await model.doGenerate({ prompt: [{ role: 'user', content: [doc, attachment, small] }] })
        expect(prompts).toHaveLength(2)
        const retried = prompts[1][0]
        if (retried.role !== 'user') throw new Error('expected the original user message')
        expect(retried.content[0]).toEqual(doc)
        expect(retried.content[2]).toEqual(small)
        expect(prompts[0][0].content[1]).toEqual(attachment)
        const fitted = retried.content[1]
        if (fitted.type !== 'file' || !(fitted.data instanceof Uint8Array))
          throw new Error('expected inline image bytes')
        expect(fitted.filename).toBe('large.png')
        expect(fitted.data.byteLength).toBeLessThanOrEqual(50000)
        expect((await sharp(fitted.data).metadata()).format).toBe('jpeg')
        expect(fitted.mediaType).toBe('image/jpeg')
      }
    )

    it('names the attachment and limit if it cannot be recompressed', async () => {
      const generate = vi.fn().mockRejectedValue(rejection(400))
      const part = file(Buffer.alloc(52630), 'scan.png')
      await expect(
        wrap(makeFakeModel(generate)).doGenerate({ prompt: [{ role: 'user', content: [part] }] })
      ).rejects.toThrow(/50KB single-frame limit.*scan\.png/)
      expect(generate).toHaveBeenCalledOnce()
    })

    it('does not resize images that need their original coordinates', async () => {
      const generate = vi.fn().mockRejectedValue(rejection(400))
      const part = {
        ...file(Buffer.alloc(52630), 'screen.png'),
        providerOptions: { cherry: { preserveImageGeometry: true } }
      }
      await expect(
        wrap(makeFakeModel(generate)).doGenerate({ prompt: [{ role: 'user', content: [part] }] })
      ).rejects.toThrow(/50KB single-frame limit.*screen\.png/)
      expect(generate).toHaveBeenCalledOnce()
    })

    it('does not retry or omit files when no inline image exceeds the cap', async () => {
      const error = rejection(400)
      const generate = vi.fn().mockRejectedValue(error)
      const part = file(Buffer.alloc(18120), 'small.png')
      await expect(
        wrap(makeFakeModel(generate)).doGenerate({ prompt: [{ role: 'user', content: [part] }] })
      ).rejects.toBe(error)
      expect(generate).toHaveBeenCalledOnce()
    })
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

describe('structured image format rejections', () => {
  const message = 'The provided file has an unsupported MIME type.'
  const code = 'invalid_image_format'
  const historyParam = 'messages[2].content[0].image_url'
  const data = { error: { message, code, param: historyParam, type: 'invalid_request_error' } }
  const png = { type: 'file', data: Buffer.from('png'), mediaType: 'image/png', filename: 'bad.png' } as const
  const pdf = { type: 'file', data: Buffer.from('pdf'), mediaType: 'application/pdf', filename: 'doc.pdf' } as const

  const url = 'data:image/png;base64,' + png.data.toString('base64')
  const image = { type: 'image_url', image_url: { url } }
  const file = {
    type: 'file',
    file: { filename: pdf.filename, file_data: 'data:application/pdf;base64,' + pdf.data.toString('base64') }
  }
  const historyBody = {
    messages: [
      { role: 'user', content: [image] },
      { role: 'assistant', content: 'OK' },
      {
        role: 'user',
        content: [image, file]
      }
    ]
  }

  function request(
    fields: Partial<ConstructorParameters<typeof APICallError>[0]>,
    { persistent = false, images = 1, history = false } = {}
  ) {
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    const model = makeFakeModel(async ({ prompt }) => {
      prompts.push(prompt)
      if (persistent || prompts.length === 1) {
        throw new APICallError({
          url: 'https://provider.invalid/v1/chat/completions',
          requestBodyValues: history ? historyBody : { messages: [{ role: 'user', content: [image, file] }] },
          statusCode: 400,
          message: 'Bad Request',
          ...fields
        })
      }
      return okResult('recovered')
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    const result = generateText({
      model: wrap(model),
      maxRetries: 0,
      messages: [
        ...(history
          ? [
              { role: 'user' as const, content: [{ ...png, filename: 'good.png' }] },
              { role: 'assistant' as const, content: 'OK' }
            ]
          : []),
        { role: 'user', content: [...Array.from({ length: images }, () => png), pdf] }
      ]
    })
    return { prompts, result }
  }

  it.each([
    ['OpenAI', { message, data, responseBody: JSON.stringify(data) }],
    ['flat body', { requestBodyValues: {}, responseBody: JSON.stringify({ code, param: null }) }],
    ['nested body', { responseBody: JSON.stringify({ detail: data }) }],
    ['gateway', { responseBody: JSON.stringify({ error: { code: 400, metadata: { raw: JSON.stringify(data) } } }) }],
    ['SDK data', { data: { errors: [{ type: ' Unsupported_Image_Format ' }] } }],
    ['MIME code', { data: { code: 'unsupported_mime_type', parameter: ['messages', 2, 'content', 0, 'image_url'] } }],
    ['MIME message', { requestBodyValues: {}, data: { type: 'invalid_request_error', param: 'image_url', message } }],
    [
      'fallback message',
      {
        message,
        data: { field: 'input[2].content[0].input_image' },
        requestBodyValues: {
          input: [
            { role: 'user', content: [{ type: 'input_image', image_url: url }] },
            { role: 'assistant', content: 'OK' },
            {
              role: 'user',
              content: [
                { type: 'input_image', image_url: url },
                { type: 'input_file', file_data: 'data:application/pdf;base64,cGRm' }
              ]
            }
          ]
        }
      }
    ],
    [
      'same path in SDK and body',
      {
        message,
        data: { parameter: ['messages', 2, 'content', 0, 'image_url'] },
        responseBody: JSON.stringify({ error: { param: historyParam } })
      }
    ],
    ['qualified format', { data: { param: historyParam, message: 'Invalid file format' } }],
    ['MIME for image_url', { data: { param: historyParam, message: 'Unsupported MIME type for image_url' } }],
    ['text control', { message: 'Invalid image' }]
  ] as const)('recovers from %s and preserves history and the PDF', async (_, fields) => {
    const { prompts, result } = request(fields, { history: true })
    expect((await result).text).toBe('recovered')
    expect(prompts).toHaveLength(2)
    expect(prompts[1][0].content[0]).toMatchObject({ type: 'file', filename: 'good.png' })
    expect(prompts[1][2].content).toMatchObject([
      { type: 'text', text: expect.stringContaining('rejected by provider media validation); "bad.png"') },
      { type: 'file', filename: 'doc.pdf' }
    ])
  })

  it.each([
    [1, 2],
    [4, 3]
  ])('stops persistent rejections with %i images after %i calls', async (images, calls) => {
    const { prompts, result } = request(
      { requestBodyValues: {}, data: { code, param: null } },
      { persistent: true, images }
    )
    await expect(result).rejects.toThrow()
    expect(prompts).toHaveLength(calls)
  })

  const param = 'messages[0].content[0].image_url'
  it.each([
    ['authentication', { statusCode: 401, data }],
    ['rate limit', { statusCode: 429, data }],
    ['conflict', { statusCode: 409, responseHeaders: { 'cherry-error-code': 'REQUEST_IN_PROGRESS' }, data }],
    ['API key', { data: { code: 'invalid_api_key' } }],
    ['quota', { data: { code: 'rate_limit_exceeded' } }],
    ['temperature', { data: { param: 'temperature', message } }],
    ['model capability', { data: { param, message: 'This model does not support image inputs' } }],
    ['URL download', { data: { param, code: 'invalid_image_url' } }],
    ['PDF', { data: { param: 'messages[0].content[1].file', code: 'unsupported_mime_type' } }],
    ['image count', { data: { param: 'image_count', message } }],
    ['separate records', { data: { errors: [{ param }, { code: 'invalid_file_type' }] } }],
    ['malformed JSON', { responseBody: '{"code":"invalid_image_format"' }],
    ['HTML', { responseBody: '<html>invalid_image_format</html>' }],
    ['plain text', { message }],
    ['oversized JSON', { responseBody: JSON.stringify(data) + ' '.repeat(16384) }]
  ] as const)('does not retry %s', async (_, fields) => {
    const { prompts, result } = request(fields)
    await expect(result).rejects.toThrow()
    expect(prompts).toHaveLength(1)
  })

  const colors = ['red', 'green', 'blue'].map((name) => ({ ...png, filename: name + '.png', data: Buffer.from(name) }))
  const urls = colors.map((image) => 'data:image/png;base64,' + image.data.toString('base64'))
  const chat = urls.map((url) => ({ type: 'image_url', image_url: { url } }))
  const chatBody = { messages: [{ role: 'user', content: chat }] }
  const system = { role: 'system', content: 'Inspect images' } as const
  const text = { type: 'text', text: 'Compare' } as const

  function rejection(param: unknown, requestBodyValues: unknown, data: unknown = { error: { code, param } }) {
    return new APICallError({
      url: 'https://provider.invalid',
      statusCode: 400,
      message: 'Invalid image format',
      requestBodyValues,
      data
    })
  }

  function attempt(prompt: LanguageModelV3CallOptions['prompt'], errors: APICallError[]) {
    const prompts: LanguageModelV3CallOptions['prompt'][] = []
    const model = makeFakeModel(async ({ prompt }) => {
      const error = errors[prompts.length]
      prompts.push(prompt)
      if (error) throw error
      return okResult('recovered')
    })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    return { prompts, result: wrap(model).doGenerate({ prompt }) }
  }

  it.each([
    { path: 'messages[0].content[0].image_url', index: 0, body: { messages: [{ content: chat }] } },
    {
      path: 'messages.1.content.2.image_url.url',
      index: 1,
      body: { messages: [system, { content: [text, ...chat] }] },
      prefix: true
    },
    { path: ['messages', 0, 'content', 0], index: 0, body: chatBody },
    { path: ['messages', 0, 'content', 2], index: 2, body: chatBody },
    { path: 'messages/0/content/1', index: 1, body: chatBody, prefixSystem: true },
    {
      path: 'input[1].content[0].input_image',
      index: 0,
      body: {
        input: [{ type: 'function_call' }, { content: urls.map((image_url) => ({ type: 'input_image', image_url })) }]
      }
    },
    {
      path: 'contents[0].parts[1].inline_data',
      index: 1,
      body: {
        contents: [
          {
            parts: colors.map(({ data }) => ({ inlineData: { mimeType: 'image/png', data: data.toString('base64') } }))
          }
        ]
      },
      prefixSystem: true
    },
    { path: 'image_url', index: 2, body: {} },
    { path: null, index: 2, body: {} }
  ])('replaces only image $index for $path', async ({ path, index, body, prefix, prefixSystem }) => {
    const content = [...(prefix ? [text] : []), ...colors]
    const { prompts, result } = attempt(
      [...(prefix || prefixSystem ? [system] : []), { role: 'user', content }],
      [rejection(path, body)]
    )
    expect((await result).content).toEqual(okResult('recovered').content)
    expect(prompts).toHaveLength(2)
    expect(prompts[1].at(-1)?.content).toEqual(
      content.map((part) =>
        part === colors[index] ? { type: 'text', text: expect.stringContaining(colors[index].filename) } : part
      )
    )
  })

  it('uses the main image message and a parameter without a code', async () => {
    const { prompts, result } = attempt(
      [{ role: 'user', content: colors }],
      [rejection(null, chatBody, { field: 'messages[0].content[0]' })]
    )
    await result
    expect(prompts[1][0].content).toEqual([
      { type: 'text', text: expect.stringContaining('red.png') },
      ...colors.slice(1)
    ])
  })

  it.each(['messages[0].content[0].content[0]', 'input[0].output[0]'])(
    'targets a nested tool image at %s',
    async (path) => {
      const value = colors.map((image) => ({
        type: 'image-data' as const,
        mediaType: image.mediaType,
        data: image.data.toString('base64')
      }))
      const content = value.map(({ data }) => ({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data }
      }))
      const output = urls.map((image_url) => ({ type: 'input_image', image_url }))
      const body = path.startsWith('input')
        ? { input: [{ type: 'function_call_output', output }] }
        : { messages: [{ role: 'user', content: [{ type: 'tool_result', content }] }] }
      const { prompts, result } = attempt(
        [
          {
            role: 'tool',
            content: [{ type: 'tool-result', toolName: 'read', toolCallId: '1', output: { type: 'content', value } }]
          }
        ],
        [rejection(path, body)]
      )
      await result
      expect(prompts[1][0].content[0]).toMatchObject({
        output: {
          value: [
            { type: 'text', text: expect.stringContaining('rejected by provider media validation') },
            ...value.slice(1)
          ]
        }
      })
    }
  )

  function redPng() {
    return sharp({ create: { width: 512, height: 512, channels: 3, background: 'red' } })
      .png({ compressionLevel: 0 })
      .toBuffer()
  }

  it('keeps the original PNG for fallback after a compressed request fails without wire data', async () => {
    const original = await redPng()
    const attempts: LanguageModelV3CallOptions['prompt'][] = []
    const primary = makeFakeModel(async ({ prompt }) => {
      attempts.push(prompt)
      throw rejection(param, {})
    })
    const fallback = makeFakeModel(async ({ prompt }) => {
      attempts.push(prompt)
      return okResult('fallback')
    })
    const wrap = createRetryableWrap({
      fallbacks: [
        async () => ({ model: { ...fallback, provider: 'backup', modelId: 'backup' }, providerId: 'backup' })
      ],
      retryPolicy: policy(true, 1),
      requestRepairRetries: 2
    })!
    const model = wrap(
      wrapLanguageModel({ model: primary, middleware: createCherryInImageCompressionMiddleware('full') })
    )
    const result = await model.doGenerate({ prompt: [{ role: 'user', content: [{ ...png, data: original }] }] })
    expect(result.content).toEqual(okResult('fallback').content)
    expect(attempts).toHaveLength(2)
    expect(attempts[0][0].content[0]).toMatchObject({ mediaType: 'image/jpeg' })
    expect(attempts[1][0].content[0]).toMatchObject({ mediaType: 'image/png', data: original })
  })

  it.each([
    { stream: false, count: 1 },
    { stream: true, count: 1 },
    { stream: false, count: 3 },
    { stream: true, count: 3 }
  ])('repairs only the rejected JPEG among $count images (stream=$stream)', async ({ stream, count }) => {
    const original = await redPng()
    const files = await Promise.all(
      ['red', 'green', 'blue'].slice(0, count).map(async (name, i) => ({
        type: 'file' as const,
        filename: name + '.png',
        mediaType: 'image/png',
        data:
          i === 0
            ? original
            : await sharp({ create: { width: 2, height: 2, channels: 3, background: name } })
                .png()
                .toBuffer()
      }))
    )
    const requests: { type: string; image_url?: { url: string }; text?: string }[][] = []
    const model = createOpenAI({
      apiKey: 'test',
      fetch: async (_, init) => {
        const body = JSON.parse(String(init?.body))
        const content = body.messages[0].content
        requests.push(typeof content === 'string' ? [{ type: 'text', text: content }] : content)
        if (requests.length === 1) {
          expect(requests[0][0].image_url?.url).toMatch(/^data:image\/jpeg;base64,/)
          return Response.json(
            {
              error: {
                type: 'invalid_request_error',
                message: 'Invalid image format',
                code: 'invalid_image_format',
                param: 'messages[0].content[0].image_url'
              }
            },
            { status: 400 }
          )
        }
        if (!stream)
          return Response.json({
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
          })
        const chunk = { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }
        return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', {
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
    }).chat('gpt-4o-mini')
    const wrap = createRetryableWrap({
      fallbacks: [],
      retryPolicy: policy(),
      requestRepairRetries: 2
    })!
    const options = {
      model: wrap(wrapLanguageModel({ model, middleware: createCherryInImageCompressionMiddleware('full') })),
      maxRetries: 0,
      messages: [{ role: 'user' as const, content: files }]
    }
    const reply = stream ? await streamText(options).text : (await generateText(options)).text
    expect(reply).toBe('ok')
    expect(requests).toHaveLength(2)
    expect(requests[0]).toHaveLength(count)
    expect(requests[1]).toEqual([{ type: 'text', text: expect.stringContaining('red.png') }, ...requests[0].slice(1)])
    expect(requests[1].slice(1).map((part) => part.image_url?.url)).toEqual(
      files.slice(1).map((file) => 'data:image/png;base64,' + file.data.toString('base64'))
    )
  })

  it.each(['empty', 'missing', 'expanded'])('handles %s wire data after three tool results', async (body) => {
    const ids = ['1', '2', '3']
    const prompt: LanguageModelV3CallOptions['prompt'] = [
      system,
      { role: 'user', content: [text] },
      {
        role: 'assistant',
        content: ids.map((toolCallId) => ({ type: 'tool-call', toolCallId, toolName: 'read', input: {} }))
      },
      {
        role: 'tool',
        content: ids.map((toolCallId) => ({
          type: 'tool-result',
          toolCallId,
          toolName: 'read',
          output: { type: 'text', value: 'ok' }
        }))
      },
      { role: 'assistant', content: [text] },
      { role: 'user', content: [colors[0]] },
      { role: 'assistant', content: [text] },
      { role: 'user', content: [colors[1]] },
      { role: 'assistant', content: [text] },
      { role: 'user', content: [colors[2]] }
    ]
    const messages = [
      system,
      { role: 'user', content: text.text },
      {
        role: 'assistant',
        tool_calls: ids.map((id) => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } }))
      },
      ...ids.map((tool_call_id) => ({ role: 'tool', tool_call_id, content: 'ok' })),
      ...chat.flatMap((part) => [
        { role: 'assistant', content: text.text },
        { role: 'user', content: [part] }
      ])
    ]
    const error = rejection(
      'messages[7].content[0].image_url',
      body === 'expanded' ? { messages } : body === 'empty' ? {} : undefined
    )
    const { prompts, result } = attempt(prompt, [error])
    if (body !== 'expanded') {
      await expect(result).rejects.toBe(error)
      expect(prompts).toHaveLength(1)
    } else {
      expect((await result).content).toEqual(okResult('recovered').content)
      expect(prompts).toHaveLength(2)
      expect(prompts[1][5].content).toEqual([{ type: 'text', text: expect.stringContaining('red.png') }])
    }
    expect(prompts.at(-1)?.[7].content).toEqual([colors[1]])
    expect(prompts.at(-1)?.[9].content).toEqual([colors[2]])
  })

  const toolImages = colors
    .slice(0, 2)
    .map(({ data, mediaType }) => ({ type: 'image-data' as const, mediaType, data: data.toString('base64') }))
  const geminiPrompt: LanguageModelV3CallOptions['prompt'] = [
    { role: 'user', content: [colors[0]] },
    { role: 'assistant', content: [{ type: 'tool-call', toolName: 'read', toolCallId: '1', input: {} }] },
    {
      role: 'tool',
      content: [
        { type: 'tool-result', toolName: 'read', toolCallId: '1', output: { type: 'content', value: toolImages } }
      ]
    }
  ]
  const inlineParts = toolImages.map(({ data, mediaType }) => ({ inlineData: { data, mimeType: mediaType } }))
  function geminiBody(first: unknown, key = 'functionResponse') {
    return {
      contents: [
        { role: 'user', parts: [inlineParts[0]] },
        { role: 'model', parts: [{ functionCall: { name: 'read', args: {} } }] },
        { role: 'user', parts: [{ [key]: { name: 'read', response: {}, parts: [first, inlineParts[1]] } }] }
      ]
    }
  }

  it.each([
    ['contents[2].parts[0].functionResponse.parts[0].inlineData', 'functionResponse'],
    ['contents[2].parts[0].function_response.parts[0].inline_data.data', 'functionResponse'],
    ['contents[2].parts[0].functionResponse.parts[0].inlineData.mimeType', 'function_response'],
    ['contents[0].parts[0].inlineData', 'functionResponse']
  ])('distinguishes identical Gemini user and tool images for %s', async (path, key) => {
    const first =
      key === 'function_response'
        ? { inline_data: { mime_type: 'image/png', data: toolImages[0].data } }
        : inlineParts[0]
    const { prompts, result } = attempt(geminiPrompt, [rejection(path, geminiBody(first, key))])
    expect((await result).content).toEqual(okResult('recovered').content)
    const user = path.startsWith('contents[0]')
    const omitted = { type: 'text', text: expect.stringContaining('rejected by provider media validation') }
    expect(prompts[1][0].content).toEqual([user ? omitted : colors[0]])
    expect(prompts[1][2].content[0]).toMatchObject({
      output: { value: [user ? toolImages[0] : omitted, toolImages[1]] }
    })
  })

  it.each([
    ['inlineData', { inlineData: { mimeType: 'application/pdf', data: toolImages[0].data } }],
    ['fileData', { fileData: { mimeType: 'image/png', fileUri: 'gs://bucket/image.png' } }]
  ] as const)('propagates Gemini non-inline-image %s errors', async (key, part) => {
    const error = rejection('contents[2].parts[0].functionResponse.parts[0].' + key, geminiBody(part))
    const { prompts, result } = attempt(geminiPrompt, [error])
    await expect(result).rejects.toBe(error)
    expect(prompts).toHaveLength(1)
  })

  it.each([0, 1])('distinguishes equal bytes at position %i and ignores unrelated sibling errors', async (index) => {
    const duplicate = { ...colors[0], filename: 'copy.png' }
    const { prompts, result } = attempt(
      [{ role: 'user', content: [colors[0], duplicate] }],
      [
        rejection(
          null,
          { messages: [{ content: [chat[0], chat[0]] }] },
          {
            errors: [
              { code, param: `messages[0].content[${index}]` },
              { code: 'unsupported_file_type', param: 'messages[0].content[1].file' }
            ]
          }
        )
      ]
    )
    await result
    expect(prompts[1][0].content).toEqual(
      [colors[0], duplicate].map((file, i) =>
        i === index ? { type: 'text', text: expect.stringContaining(file.filename) } : file
      )
    )
  })

  it.each([
    ['remote URL', 0],
    ['PDF', 1],
    ['out of bounds', 5]
  ] as const)('propagates an indexed %s rejection unchanged', async (_, index) => {
    const remote = { ...png, data: new URL('https://example.com/image.png') }
    const error = rejection(`messages[0].content[${index}]`, {
      messages: [
        {
          content: [
            { type: 'image_url', image_url: { url: remote.data.href } },
            { type: 'file', file: { file_data: 'data:application/pdf;base64,cGRm' } },
            ...chat
          ]
        }
      ]
    })
    const { prompts, result } = attempt([{ role: 'user', content: [remote, pdf, ...colors] }], [error])
    await expect(result).rejects.toBe(error)
    expect(prompts).toHaveLength(1)
  })

  it('does not remove another image when the provider names a placeholder again', async () => {
    const error = rejection('messages[0].content[0]', {
      messages: [{ role: 'user', content: [text, ...chat.slice(1)] }]
    })
    const { prompts, result } = attempt([{ role: 'user', content: colors }], [rejection(param, chatBody), error])
    await expect(Promise.resolve(result).catch(getTerminalModelError)).resolves.toBe(error)
    expect(prompts).toHaveLength(2)
    expect(prompts[1][0].content).toEqual([
      { type: 'text', text: expect.stringContaining('red.png') },
      ...colors.slice(1)
    ])
  })

  it.each([2, 3])('limits successive indexed rejections of %i images to two repairs', async (count) => {
    const errors = colors.slice(0, count).map((_, index) =>
      rejection(`messages[0].content[${index}]`, {
        messages: [{ role: 'user', content: chat.map((part, i) => (i < index ? text : part)) }]
      })
    )
    const { prompts, result } = attempt([{ role: 'user', content: colors }], errors)
    if (count === 2) expect((await result).content).toEqual(okResult('recovered').content)
    else await expect(Promise.resolve(result).catch(getTerminalModelError)).resolves.toBe(errors[2])
    expect(prompts).toHaveLength(3)
    expect(prompts[2][0].content).toEqual([
      { type: 'text', text: expect.stringContaining('red.png') },
      { type: 'text', text: expect.stringContaining('green.png') },
      colors[2]
    ])
  })

  const inline = {
    ...png,
    filename: 'good.png',
    data: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
      'base64'
    )
  }

  const inlineImage = {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,' + inline.data.toString('base64') }
  }
  async function expectNoRepair(
    body: unknown,
    errorMessage: string,
    prompt: LanguageModelV3CallOptions['prompt'],
    messages: unknown[]
  ) {
    const error = new APICallError({
      url: 'https://provider.invalid/v1/chat/completions',
      requestBodyValues: { messages },
      statusCode: 400,
      message: errorMessage,
      data: body,
      responseBody: JSON.stringify(body)
    })
    const generate = vi.fn<Parameters<typeof makeFakeModel>[0]>().mockRejectedValue(error)
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    await expect(wrap(makeFakeModel(generate)).doGenerate({ prompt })).rejects.toBe(error)
    expect(generate).toHaveBeenCalledTimes(1)
    expect(generate.mock.calls[0][0].prompt[0].content).toContainEqual(inline)
  }

  it.each([
    ['invalid_value', "Invalid value: 'bad-url'. The URL has an invalid format."],
    ['invalid_value', 'Invalid URL format'],
    ['invalid_value', 'Malformed image URL'],
    ['invalid_value', 'Malformed image URL: unsupported file format'],
    ['invalid_image_url', message]
  ])('keeps the inline PNG on %s with "%s"', async (urlCode, urlMessage) => {
    const error = {
      param: 'messages[0].content[1].image_url.url',
      type: 'invalid_request_error',
      code: urlCode,
      message: urlMessage
    }
    const remote = { ...png, data: new URL('https://example.com/bad-url') }
    await expectNoRepair(
      { error },
      urlMessage,
      [{ role: 'user', content: [inline, remote] }],
      [{ role: 'user', content: [inlineImage, { type: 'image_url', image_url: { url: remote.data.href } }] }]
    )
  })

  const pdfError = { param: 'messages[1].content[0].file', code: 'unsupported_mime_type', message }
  const urlError = { param: 'messages[0].content[1].image_url', code: 'invalid_image_url' }

  it.each([
    ['PDF with URL detail', { error: { ...pdfError, details: [urlError] } }],
    ['sibling errors', { errors: [pdfError, { param: urlError.param }] }],
    ['parent with URL detail', { error: { message, details: [urlError] } }],
    ['parent message', { message, detail: { field: urlError.param } }],
    ['array without messages', { errors: [{ param: urlError.param }] }],
    ['multiple parameters', { param: pdfError.param, detail: { param: urlError.param } }]
  ] as const)('does not borrow the SDK MIME message for %s', async (_, body) => {
    await expectNoRepair(
      body,
      message,
      [
        { role: 'user', content: [{ type: 'text', text: 'Compare' }, inline] },
        { role: 'user', content: [pdf] }
      ],
      [
        { role: 'user', content: [text, inlineImage] },
        { role: 'user', content: [file] }
      ]
    )
  })

  it('keeps the existing image budget repair for image size errors even with a bad image code', async () => {
    const { prompts, result } = request({ message: 'Image size is too large', data }, { history: true })
    expect((await result).text).toBe('recovered')
    expect(prompts[1][0].content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('to fit budget') })
    expect(prompts[1][2].content[0]).toMatchObject({ type: 'file', filename: 'bad.png' })
  })

  it.each([400, 413])('prioritizes HTTP %i payload limits over image codes', async (statusCode) => {
    const { prompts, result } = request({ statusCode, message: 'Payload too large', data }, { history: true })
    expect((await result).text).toBe('recovered')
    expect(prompts[1][0].content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('to fit budget') })
    expect(prompts[1][2].content[0]).toMatchObject({ type: 'file', filename: 'bad.png' })
  })
})

it('sends only green and blue to OpenAI after aimock rejects red (#29151)', async () => {
  const mock = new LLMock({ port: 0, host: '127.0.0.1', strict: true, logLevel: 'silent' })
  await mock.start()
  try {
    const files = await Promise.all(
      ['red', 'green', 'blue'].map(async (name) => ({
        type: 'file' as const,
        filename: name + '.png',
        mediaType: 'image/png',
        data: await sharp({ create: { width: 2, height: 2, channels: 3, background: name } })
          .png()
          .toBuffer()
      }))
    )
    const urls = files.map((file) => 'data:image/png;base64,' + file.data.toString('base64'))
    const images = (body: unknown) => {
      const { messages } = body as { messages: { content: { image_url?: { url: string } }[] }[] }
      return messages.flatMap((message) =>
        message.content.flatMap((part) => (part.image_url ? [part.image_url.url] : []))
      )
    }
    mock.on(
      { predicate: (req) => images(req).includes(urls[0]) },
      {
        status: 400,
        error: {
          message: 'Invalid image format',
          type: 'invalid_request_error',
          code: 'invalid_image_format',
          param: 'messages[0].content[0].image_url'
        }
      }
    )
    mock.on({ predicate: (req) => isEqual(images(req), urls.slice(1)) }, { content: 'Green and blue' })
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 2 })!
    const model = wrap(createOpenAI({ baseURL: mock.url + '/v1', apiKey: 'aimock-key' }).chat('gpt-4o-mini'))
    const result = await generateText({ model, maxRetries: 0, messages: [{ role: 'user', content: files }] }).finally(
      () => {
        expect(
          mock
            .getRequests()
            .map(({ response, body }) => [
              response.status,
              images(body).map((url) => files[urls.indexOf(url)]?.filename)
            ])
        ).toEqual([
          [400, ['red.png', 'green.png', 'blue.png']],
          [200, ['green.png', 'blue.png']]
        ])
      }
    )
    expect(mock.getRequests()[1].body).toMatchObject({
      messages: [
        {
          content: [
            { type: 'text', text: expect.stringContaining('rejected by provider media validation); "red.png"') },
            ...urls.slice(1).map((url) => ({ type: 'image_url', image_url: { url } }))
          ]
        }
      ]
    })
    expect(result.text).toBe('Green and blue')
  } finally {
    await mock.stop()
  }
})
