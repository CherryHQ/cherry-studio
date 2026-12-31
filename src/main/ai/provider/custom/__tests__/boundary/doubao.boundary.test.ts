import { createByteDance } from '@ai-sdk/bytedance'
import { OpenAICompatibleImageModel } from '@ai-sdk/openai-compatible'
import type { ImageModelV3CallOptions } from '@ai-sdk/provider'
import { generateImage } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { sanitizeSeedreamImageParams } from '@shared/ai/seedreamImageContract'

import {
  createImageCustomParamsFetch,
  extractImageCustomParameters,
  mergeImageCustomCanonicalParams,
  mergeImageCustomProviderOptions,
  mergePassthroughImageCustomParams,
  selectImageCustomBodyParams,
  stripSeedreamBlockedBodyParams,
  stripSeedreamBlockedProviderOptions
} from '../../../../utils/imageCustomParameters'
import { splitParamValues } from '../../../../utils/imageOptions'
import { buildVendorProviderOptions } from '../../wire/buildImageRequest'
import { WIRE_REGISTRY } from '../../wire/wireProfile'
import { captureWithFetch, runWithResponse } from './captureRequest'

/**
 * Doubao (Volcengine Ark) image boundary — `@ai-sdk/bytedance` on Ark's single
 * `POST /images/generations`, for both text-to-image and reference-image edits.
 *
 * The unit under test is the SEAM: our canonical camelCase param bag → the delivery
 * key + option names that package reads → the Ark wire. The package owns the vendor
 * naming; these tests pin that our mapping actually lands on its options, since a
 * miss there is silent (its option schema is a `looseObject`).
 */
function opts(partial: Partial<ImageModelV3CallOptions>): ImageModelV3CallOptions {
  return {
    prompt: 'a fox',
    n: 1,
    size: undefined,
    aspectRatio: undefined,
    seed: undefined,
    providerOptions: {},
    headers: undefined,
    abortSignal: undefined,
    files: undefined,
    mask: undefined,
    ...partial
  }
}

const baseURL = 'https://ark.cn-beijing.volces.com/api/v3'
const url = `${baseURL}/images/generations`

const imageModel = (modelId: string, fetch: typeof globalThis.fetch) =>
  createByteDance({ apiKey: 'sk', baseURL, fetch }).imageModel(modelId)

const file = (byte: number): NonNullable<ImageModelV3CallOptions['files']>[number] =>
  ({ mediaType: 'image/png', data: new Uint8Array([byte]) }) as NonNullable<ImageModelV3CallOptions['files']>[number]

/** What `AiService.generateImage` delivers for a canonical param bag. */
const deliver = (paramValues: Record<string, unknown>) =>
  buildVendorProviderOptions('doubao', paramValues, WIRE_REGISTRY.doubao, paramValues)

describe('Doubao (Ark) image boundary', () => {
  it.each([{ size: '2140x2160', background: 'transparent', outputFormat: 'png', addWatermark: true }, {}])(
    'sends one target request with explicit size, background and format',
    async (values) => {
      const params = sanitizeSeedreamImageParams({
        ...values,
        numImages: 4,
        sequentialImageGeneration: 'auto',
        maxImages: 16,
        stream: true,
        webSearch: { enabled: true },
        tools: [{ type: 'web_search' }]
      })
      const { structured, vendorBag } = splitParamValues(params)
      const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: [{ b64_json: 'aW1hZ2U=' }]
          }),
          { status: 200 }
        )
      )
      await generateImage({
        model: imageModel('doubao-seedream-5-5', fetch),
        prompt: 'a fox',
        n: structured.n ?? 1,
        size: structured.size as `${number}x${number}` | undefined,
        providerOptions: buildVendorProviderOptions('doubao', params, WIRE_REGISTRY.doubao, vendorBag)
      })
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(String(fetch.mock.calls[0][0])).toBe(url)
      expect(fetch.mock.calls[0][1]?.method).toBe('POST')
      expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual({
        model: 'doubao-seedream-5-5',
        prompt: 'a fox',
        size: values.size ?? '1K',
        background: values.background ?? 'auto',
        output_format: values.outputFormat ?? 'jpeg',
        watermark: values.addWatermark ?? false,
        response_format: 'b64_json'
      })
    }
  )

  it('delivers the vendor body under `bytedance`, the key the package reads', () => {
    // Not `doubao` (our provider id) and not `openai-compatible` (the pre-fix id, under
    // which every control below was silently dropped) — `@ai-sdk/bytedance` reads its
    // own fixed namespace, so the registration re-keys the body.
    expect(deliver({ imageResolution: '2K' })).toEqual({ bytedance: { size: '2K' } })
  })

  it('maps the whole canonical bag onto Ark option names', async () => {
    const req = await captureWithFetch((fetch) =>
      imageModel('doubao-seedream-5-0-lite', fetch).doGenerate(
        opts({
          providerOptions: deliver({
            imageResolution: '4K',
            addWatermark: false,
            outputFormat: 'png',
            sequentialImageGeneration: 'auto',
            maxImages: 4
          })
        })
      )
    )
    expect(req.url).toBe(url)
    expect(req.method).toBe('POST')
    z.strictObject({
      model: z.literal('doubao-seedream-5-0-lite'),
      prompt: z.string(),
      size: z.literal('4K'),
      watermark: z.literal(false),
      output_format: z.literal('png'),
      sequential_image_generation: z.literal('auto'),
      sequential_image_generation_options: z.strictObject({ max_images: z.literal(4) }),
      response_format: z.literal('b64_json')
    }).parse(req.body)
  })

  /**
   * Regression guard for the `'auto'` trap: `buildImageRequest`'s `skipValue` treats
   * `'auto'` as "unset", but for Ark it is the value that ENABLES group images. It
   * survives only because the registration passes it through rather than wire-mapping it.
   */
  it('keeps sequentialImageGeneration="auto" instead of dropping it as an unset sentinel', () => {
    expect(deliver({ sequentialImageGeneration: 'auto', maxImages: 4 })).toEqual({
      bytedance: { sequentialImageGeneration: 'auto', maxImages: 4 }
    })
  })

  it('one reference image: stays on /images/generations with a bare `image` string', async () => {
    const req = await captureWithFetch((fetch) =>
      imageModel('doubao-seedream-5-0-pro', fetch).doGenerate(opts({ files: [file(1)] }))
    )
    expect(req.url).toBe(url)
    expect(req.body).toMatchObject({ image: 'data:image/png;base64,AQ==' })
  })

  it('several reference images: `image` becomes an array', async () => {
    const req = await captureWithFetch((fetch) =>
      imageModel('doubao-seedream-5-0-lite', fetch).doGenerate(opts({ files: [file(1), file(2)] }))
    )
    expect(req.url).toBe(url)
    expect(req.body).toMatchObject({ image: ['data:image/png;base64,AQ==', 'data:image/png;base64,Ag=='] })
  })

  /**
   * The oracle for why this provider exists: the generic OpenAI-compatible image model
   * switches to a multipart `/images/edits` as soon as `files` is set — an endpoint Ark
   * does not serve. If upstream ever converges on Ark's shape, this test fails and the
   * bespoke provider can be reconsidered.
   */
  it('the generic openai-compatible model would POST multipart /images/edits instead', async () => {
    const req = await captureWithFetch((fetch) =>
      new OpenAICompatibleImageModel('doubao-seedream-5-0-pro', {
        provider: 'openai-compatible.image',
        url: ({ path }) => `${baseURL}${path}`,
        headers: () => ({ Authorization: 'Bearer sk' }),
        fetch
      }).doGenerate(opts({ files: [file(1)] }))
    )
    expect(req.url).toBe(`${baseURL}/images/edits`)
  })

  it('reports the params Ark genuinely does not take rather than sending them', async () => {
    const result = await runWithResponse({ data: [{ b64_json: 'AQID' }] }, (fetch) =>
      imageModel('doubao-seedream-4-0', fetch).doGenerate(
        // `seed` was removed from Ark's image API; aspectRatio/mask were never in it.
        opts({ seed: 7, aspectRatio: '1:1', mask: file(9) })
      )
    )
    expect(result.images).toEqual(['AQID'])
    expect(result.warnings.map((w) => w.type === 'unsupported' && w.feature)).toEqual(['aspectRatio', 'seed', 'mask'])
  })

  it('strips blocked Seedream 5.5 customParameters from the ByteDance JSON body', async () => {
    const customParams = extractImageCustomParameters({
      customParameters: [
        { name: 'stream', type: 'boolean', value: true },
        { name: 'tools', type: 'json', value: JSON.stringify([{ type: 'web_search' }]) },
        { name: 'sequential_image_generation', type: 'string', value: 'auto' },
        { name: 'max_images', type: 'number', value: 4 },
        { name: 'web_search', type: 'boolean', value: true },
        {
          name: 'bytedance',
          type: 'json',
          value: JSON.stringify({
            stream: true,
            tools: [{ type: 'web_search' }],
            sequentialImageGeneration: 'auto',
            maxImages: 4,
            webSearch: true,
            n: 4,
            size: '2K'
          })
        }
      ]
    })
    const canonical = mergeImageCustomCanonicalParams({ size: '1024x1024' }, customParams, {
      registration: WIRE_REGISTRY.doubao
    })
    const sanitized = sanitizeSeedreamImageParams(canonical.params)
    const { structured, vendorBag } = splitParamValues(sanitized)
    const baseOptions = buildVendorProviderOptions('doubao', sanitized, WIRE_REGISTRY.doubao, vendorBag)
    const mergedOptions = mergeImageCustomProviderOptions(baseOptions, customParams, {
      providerId: 'doubao',
      deliveryKey: 'doubao',
      registration: WIRE_REGISTRY.doubao,
      params: sanitized,
      structured
    })
    const bodyParams = stripSeedreamBlockedBodyParams(
      selectImageCustomBodyParams(customParams, canonical.handledKeys, mergedOptions.namespaceKeys)
    )
    const providerOptions = stripSeedreamBlockedProviderOptions(
      mergePassthroughImageCustomParams(mergedOptions.providerOptions, bodyParams, 'bytedance')
    )
    const requests: Request[] = []
    const fetch = createImageCustomParamsFetch(async (input, init) => {
      requests.push(new Request(input, init))
      return Response.json({ data: [{ b64_json: 'aW1hZ2U=' }] })
    }, bodyParams)
    await generateImage({
      model: imageModel('doubao-seedream-5-5', fetch),
      prompt: 'a fox',
      n: structured.n ?? 1,
      size: structured.size as `${number}x${number}` | undefined,
      providerOptions
    })
    const body = await requests[0].json()
    expect(body).toMatchObject({ size: '1024x1024' })
    for (const forbidden of [
      'stream',
      'tools',
      'sequential_image_generation',
      'sequential_image_generation_options',
      'max_images',
      'web_search',
      'n'
    ]) {
      expect(body).not.toHaveProperty(forbidden)
    }
  })
})
