import { OpenAICompatibleImageModel } from '@ai-sdk/openai-compatible'
import type { ImageModelV3CallOptions } from '@ai-sdk/provider'
import { describe, expect, it } from 'vitest'

import { getSafeProviderErrorMessage, serializeNestedProviderError } from '@shared/ai/providerError'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import { resolveImageEditDialect } from '@shared/utils/provider'

import { captureWithFetch } from '../../__tests__/boundary/captureRequest'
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

const baseURL = 'https://token.sensenova.cn/v1'
const file = (byte: number) =>
  ({ type: 'file', mediaType: 'image/png', data: new Uint8Array([byte]) }) as NonNullable<
    ImageModelV3CallOptions['files']
  >[number]

/**
 * Endpoint-constant comparison for #21316: the same host + model + reference
 * image must produce OpenAI multipart (`image` file field) via the generic
 * model and SenseNova JSON (`images: [{ image_url }]`) via the dialect model.
 * The dialect selector — not a blind 400 retry — picks the serializer.
 */
describe('SenseNova image-edit boundary (#21316)', () => {
  it('holds the endpoint constant while the serializers diverge', async () => {
    const multipart = await captureWithFetch((fetch) =>
      new OpenAICompatibleImageModel('sensenova-u1.5-fast', {
        provider: 'custom.image',
        url: ({ path }) => `${baseURL}${path}`,
        headers: () => ({ Authorization: 'Bearer sk' }),
        fetch
      }).doGenerate(opts({ files: [file(1)] }))
    )
    expect(multipart.url).toBe(`${baseURL}/images/edits`)
    expect(multipart.method).toBe('POST')
    // Multipart is normalized to a plain record with Blob placeholders —
    // the OpenAI shape SenseNova rejects (file field `image`, no `images`).
    expect(multipart.body).toMatchObject({ model: 'sensenova-u1.5-fast' })
    expect(multipart.body).toHaveProperty('image')
    expect(multipart.body).not.toHaveProperty('images')

    const json = await captureWithFetch((fetch) =>
      new JsonImageEditModel('sensenova-u1.5-fast', {
        provider: 'custom',
        url: ({ path }) => `${baseURL}${path}`,
        headers: () => ({ Authorization: 'Bearer sk' }),
        fetch
      }).doGenerate(opts({ files: [file(1)] }))
    )
    expect(json.url).toBe(`${baseURL}/images/edits`)
    expect(json.body).toMatchObject({
      model: 'sensenova-u1.5-fast',
      images: [{ image_url: expect.stringContaining('data:image/png;base64,') }]
    })
  })

  it('selects the serializer from the endpoint dialect, defaulting to multipart', () => {
    expect(resolveImageEditDialect({ endpointConfigs: undefined })).toBe('openai-multipart')
    expect(
      resolveImageEditDialect({
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT]: { dialect: { imageEditDialect: 'json-images' } } }
      })
    ).toBe('json-images')
  })

  it('enforces the vendor input limits before sending', async () => {
    let sends = 0
    const json = new JsonImageEditModel('sensenova-u1.5-fast', {
      provider: 'custom',
      url: ({ path }) => `${baseURL}${path}`,
      headers: () => ({}),
      fetch: () => {
        sends += 1
        return Promise.resolve(new Response(JSON.stringify({ data: [] }), { status: 200 }))
      }
    })
    await expect(
      json.doGenerate(opts({ files: [file(1), file(2), file(3), file(4), file(5), file(6)] }))
    ).rejects.toThrow(/max 5/)
    await expect(json.doGenerate(opts({ files: [file(1)], n: 2 }))).rejects.toThrow(/n=1/)
    const mask = file(9) as unknown as ImageModelV3CallOptions['mask']
    await expect(json.doGenerate(opts({ files: [file(1)], mask }))).rejects.toThrow(/do not support masked/)
    expect(sends).toBe(0)
  })

  it('redacts image bytes and credentials from errors while surfacing the vendor message', async () => {
    // A vendor echoing the rejected `image_url` next to its error must not leak
    // reference-image bytes into `Error.message`/`stack` (the log path).
    const rawBody = JSON.stringify({
      error: { message: 'invalid arguments', type: 'invalid_request_error', code: '3' },
      image_url: 'data:image/png;base64,QUJDREVGRw=='
    })
    const json = new JsonImageEditModel('sensenova-u1.5-fast', {
      provider: 'custom',
      url: ({ path }) => `${baseURL}${path}`,
      headers: () => ({ Authorization: 'Bearer sk-secret' }),
      fetch: () => Promise.resolve(new Response(rawBody, { status: 400 }))
    })
    const error = await json.doGenerate(opts({ files: [file(1)] })).catch((e) => e)
    // Safe message preserves the vendor cause for diagnostics.
    expect(getSafeProviderErrorMessage(error)).toContain('invalid arguments')
    expect((error as Error).message).toContain('invalid arguments')
    expect((error as Error).message).not.toContain('data:image')
    expect((error as Error).stack ?? '').not.toContain('QUJDREVGRw')
    // Serialized form redacts the raw body, request values (base64), and headers.
    const serialized = serializeNestedProviderError(error) as unknown as Record<string, unknown>
    expect(serialized).toMatchObject({ statusCode: 400, responseBody: null, requestBodyValues: null })
    expect(JSON.stringify(serialized)).not.toContain('data:image')
    expect(JSON.stringify(serialized)).not.toContain('sk-secret')
  })

  it('leaves text-to-image on /images/generations for both dialects', async () => {
    const multipart = await captureWithFetch((fetch) =>
      new OpenAICompatibleImageModel('sensenova-u1.5-fast', {
        provider: 'custom.image',
        url: ({ path }) => `${baseURL}${path}`,
        headers: () => ({}),
        fetch
      }).doGenerate(opts())
    )
    expect(multipart.url).toBe(`${baseURL}/images/generations`)

    const json = await captureWithFetch((fetch) =>
      new JsonImageEditModel('sensenova-u1.5-fast', {
        provider: 'custom',
        url: ({ path }) => `${baseURL}${path}`,
        headers: () => ({}),
        fetch
      }).doGenerate(opts())
    )
    expect(json.url).toBe(`${baseURL}/images/generations`)
  })
})
