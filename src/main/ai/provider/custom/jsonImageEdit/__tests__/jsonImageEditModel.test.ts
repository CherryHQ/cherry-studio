import type { ImageModelV3CallOptions } from '@ai-sdk/provider'
import { APICallError } from '@ai-sdk/provider'
import { describe, expect, it } from 'vitest'

import { JsonImageEditModel } from '../jsonImageEditModel'

function opts(partial: Partial<ImageModelV3CallOptions> = {}): ImageModelV3CallOptions {
  return {
    prompt: 'a fox',
    n: 1,
    providerOptions: {},
    headers: undefined,
    abortSignal: undefined,
    files: undefined,
    mask: undefined,
    ...partial
  } as ImageModelV3CallOptions
}

const file = (byte: number) =>
  ({ type: 'file', mediaType: 'image/png', data: new Uint8Array([byte]) }) as NonNullable<
    ImageModelV3CallOptions['files']
  >[number]

function model(fetch: typeof globalThis.fetch, provider = 'custom') {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  const wrappedFetch = (async (input: unknown, init?: RequestInit) => {
    requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
    return fetch(input as RequestInfo | URL, init)
  }) as typeof globalThis.fetch
  const image = new JsonImageEditModel('sensenova-u1.5-fast', {
    provider,
    url: ({ path }) => `https://token.sensenova.cn/v1${path}`,
    headers: () => ({ Authorization: 'Bearer sk' }),
    fetch: wrappedFetch
  })
  return { image, requests }
}

const ok = (payload: unknown) =>
  new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
const fail = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { 'content-type': 'application/json' }
  })

describe('JsonImageEditModel (SenseNova dialect, #21316)', () => {
  it('POSTs JSON images:[{image_url}] to /images/edits for edits', async () => {
    const { image, requests } = model(async () => ok({ data: [{ b64_json: 'QUJD' }] }))
    const result = await image.doGenerate(opts({ files: [file(1)], providerOptions: { custom: {} } }))

    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('https://token.sensenova.cn/v1/images/edits')
    expect(requests[0].body).toMatchObject({
      model: 'sensenova-u1.5-fast',
      prompt: 'a fox',
      images: [{ image_url: 'data:image/png;base64,AQ==' }],
      response_format: 'b64_json'
    })
    expect(result.images).toEqual(['QUJD'])
  })

  it('POSTs JSON to /images/generations for text-to-image (no files)', async () => {
    const { image, requests } = model(async () => ok({ data: [{ b64_json: 'QUJD' }] }))
    await image.doGenerate(opts())

    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('https://token.sensenova.cn/v1/images/generations')
    expect(requests[0].body).not.toHaveProperty('images')

    // The edit-only `n=1` limit does not block text-to-image counts.
    await image.doGenerate(opts({ n: 2 }))
    expect(requests[1].body).toMatchObject({ n: 2 })
  })

  it('maps canonical vendor extras to wire names in the JSON body', async () => {
    const { image, requests } = model(async () => ok({ data: [{ b64_json: 'QUJD' }] }), 'sensenova')
    // Canonical `paramValues` keys as AiService forwards them (passthrough bag):
    // `addWatermark`/`promptExtend` must not leak camelCase onto the wire.
    await image.doGenerate(
      opts({
        files: [file(1), file(2)],
        size: '1024x1024',
        providerOptions: { sensenova: { addWatermark: true, promptExtend: true } }
      })
    )

    expect(requests[0].body).toMatchObject({
      images: [{ image_url: 'data:image/png;base64,AQ==' }, { image_url: 'data:image/png;base64,Ag==' }],
      watermark: true,
      prompt_extend: true,
      size: '1024x1024'
    })
    expect(requests[0].body).not.toHaveProperty('addWatermark')
    expect(requests[0].body).not.toHaveProperty('promptExtend')

    // Wire-ready keys keep passing through untouched.
    await image.doGenerate(
      opts({ files: [file(1)], providerOptions: { sensenova: { watermark: false, prompt_extend: false } } })
    )
    expect(requests[1].body).toMatchObject({ watermark: false, prompt_extend: false })

    // Every other catalog key renames through the single canonical→wire
    // mapping, and an explicit wire-ready key wins over its canonical alias.
    await image.doGenerate(
      opts({
        files: [file(1)],
        providerOptions: {
          sensenova: { negativePrompt: 'blurry', outputFormat: 'png', addWatermark: true, watermark: false }
        }
      })
    )
    expect(requests[2].body).toMatchObject({ negative_prompt: 'blurry', output_format: 'png', watermark: false })
    expect(requests[2].body).not.toHaveProperty('negativePrompt')
    expect(requests[2].body).not.toHaveProperty('outputFormat')
    expect(requests[2].body).not.toHaveProperty('addWatermark')
  })

  it('honours an explicit response_format and never retries it away, even when the rejection names it', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const capturing = new JsonImageEditModel('sensenova-u1.5-fast', {
      provider: 'custom',
      url: ({ path }) => `https://token.sensenova.cn/v1${path}`,
      headers: () => ({}),
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return fail(400, "Unknown parameter: 'response_format'")
      }
    })

    await expect(
      capturing.doGenerate(opts({ files: [file(1)], providerOptions: { custom: { response_format: 'url' } } }))
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toHaveProperty('response_format', 'url')
  })

  it('rejects masked edits before any request instead of dropping the mask', async () => {
    const { image, requests } = model(async () => ok({ data: [{ b64_json: 'QUJD' }] }))
    const mask = file(9) as unknown as ImageModelV3CallOptions['mask']
    await expect(image.doGenerate(opts({ files: [file(1)], mask }))).rejects.toThrow(/do not support masked/)
    expect(requests).toHaveLength(0)
  })

  it('extracts the provider error message without leaking an echoed image_url into logs', async () => {
    const echo = JSON.stringify({
      error: { message: 'invalid arguments', type: 'invalid_request_error', code: '3' },
      image_url: 'data:image/png;base64,QUJDREVGRw=='
    })
    const { image } = model(async () => new Response(echo, { status: 400 }))
    const error = await image.doGenerate(opts({ files: [file(1)] })).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(APICallError)
    expect((error as Error).message).toContain('invalid arguments')
    expect((error as Error).message).not.toContain('data:image')
    expect((error as Error).message).not.toContain('QUJDREVGRw')
    expect((error as Error).stack ?? '').not.toContain('data:image')
  })

  it('retries without response_format when the 400 rejection names response_format, surfacing the original error when the retry also fails', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const rejecting = "Unknown parameter: 'response_format'"
    const { image } = model(async () => fail(400, rejecting))
    // capture bodies via second wrapper
    const capturing = new JsonImageEditModel('sensenova-u1.5-fast', {
      provider: 'custom',
      url: ({ path }) => `https://token.sensenova.cn/v1${path}`,
      headers: () => ({}),
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return fail(400, rejecting)
      }
    })

    await expect(capturing.doGenerate(opts({ files: [file(1)] }))).rejects.toMatchObject({
      statusCode: 400
    })
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toHaveProperty('response_format', 'b64_json')
    expect(bodies[1]).not.toHaveProperty('response_format')
    await expect(image.doGenerate(opts({ files: [file(1)] }))).rejects.toBeInstanceOf(APICallError)
  })

  it('retries a generation that merely names response_format, unlike edits', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const capturing = new JsonImageEditModel('sensenova-u1.5-fast', {
      provider: 'custom',
      url: ({ path }) => `https://token.sensenova.cn/v1${path}`,
      headers: () => ({}),
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return bodies.length === 1
          ? fail(422, 'Unprocessable Entity: response_format')
          : ok({ data: [{ b64_json: 'QUJD' }] })
      }
    })

    const result = await capturing.doGenerate(opts())
    expect(result.images).toEqual(['QUJD'])
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).not.toHaveProperty('response_format')
  })

  it.each([
    // A bare 400/422 with no `response_format` in the provider message must not
    // resubmit the same paid edit in a second shape.
    [400, 'invalid size'],
    [422, 'image too large'],
    [400, 'invalid arguments'],
    // Merely mentioning `response_format` is not an unknown-parameter
    // rejection: an invalid-value refusal may really be a safety block, and
    // an echoed `image_url` proves nothing about the cause.
    [400, "Invalid value for 'response_format': 'blocked by safety policy'"],
    [422, 'Unprocessable Entity: response_format'],
    [400, "Unknown parameter: 'response_format' data:image/png;base64,QUJD"],
    // An unrelated "unsupported"/"unknown" elsewhere in the message must not
    // qualify either: the qualifier has to be tied to the parameter itself.
    [400, "Unsupported content: 'response_format' blocked by safety policy"],
    [422, "'response_format' was rejected: unknown image size"],
    // The qualifier belongs to a sibling field; `response_format` is only
    // mentioned afterwards (e.g. as the received value), so the tie is broken
    // by the intervening field name either way around.
    [400, "Unsupported field 'watermark' (received response_format=b64_json)"],
    [400, "response_format=b64_json was set, but unknown parameter: 'watermark'"]
  ])('does not retry a paid edit on a generic %s rejection', async (status, message) => {
    const bodies: Array<Record<string, unknown>> = []
    const capturing = new JsonImageEditModel('sensenova-u1.5-fast', {
      provider: 'custom',
      url: ({ path }) => `https://token.sensenova.cn/v1${path}`,
      headers: () => ({}),
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return fail(status, message)
      }
    })

    await expect(capturing.doGenerate(opts({ files: [file(1)] }))).rejects.toMatchObject({ statusCode: status })
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toHaveProperty('response_format', 'b64_json')
  })

  it.each([
    "'response_format' is an unknown parameter",
    'response_format is not supported',
    'Unknown parameter named response_format',
    'response_format: unknown parameter',
    'Unsupported response_format'
  ])('retries without response_format when the rejection is tied to it: %s', async (message) => {
    const bodies: Array<Record<string, unknown>> = []
    const capturing = new JsonImageEditModel('sensenova-u1.5-fast', {
      provider: 'custom',
      url: ({ path }) => `https://token.sensenova.cn/v1${path}`,
      headers: () => ({}),
      fetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)))
        return bodies.length === 1 ? fail(400, message) : ok({ data: [{ b64_json: 'QUJD' }] })
      }
    })

    const result = await capturing.doGenerate(opts({ files: [file(1)] }))
    expect(result.images).toEqual(['QUJD'])
    expect(bodies).toHaveLength(2)
    expect(bodies[0]).toHaveProperty('response_format', 'b64_json')
    expect(bodies[1]).not.toHaveProperty('response_format')
  })

  it('strips a data URL carried inside the provider error message itself', async () => {
    const { image, requests } = model(async () =>
      fail(400, "Unknown parameter: 'response_format' data:image/png;base64,QUJDREVGRw==")
    )
    const error = await image.doGenerate(opts({ files: [file(1)] })).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(APICallError)
    expect((error as Error).message).toContain("Unknown parameter: 'response_format'")
    expect((error as Error).message).not.toContain('data:image')
    expect((error as Error).message).not.toContain('QUJDREVGRw')
    expect((error as Error).stack ?? '').not.toContain('data:image')
    // The echoed image still disqualifies the retry (raw body check).
    expect(requests).toHaveLength(1)
  })

  it('rejects more than 5 reference images and n!=1 client-side', async () => {
    const { image } = model(async () => ok({ data: [] }))
    const six = [file(1), file(2), file(3), file(4), file(5), file(6)]
    await expect(image.doGenerate(opts({ files: six }))).rejects.toThrow(/max 5/)
    await expect(image.doGenerate(opts({ files: [file(1)], n: 4 }))).rejects.toThrow(/n=1/)
  })

  it('falls back to url when b64_json is empty and drops blank entries', async () => {
    const { image } = model(async () =>
      ok({
        data: [
          { b64_json: '', url: 'https://img.example.com/edited.png' },
          { b64_json: '', url: '' }
        ]
      })
    )
    const result = await image.doGenerate(opts({ files: [file(1)] }))
    expect(result.images).toEqual(['https://img.example.com/edited.png'])
  })
})
