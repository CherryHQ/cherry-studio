import { createGoogleGenerativeAI } from '@ai-sdk/google'
import { createVertex } from '@ai-sdk/google-vertex/edge'
import type { ImageModelV3CallOptions } from '@ai-sdk/provider'
import { describe, expect, it, vi } from 'vitest'

const SVG_BASE64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>').toString(
  'base64'
)
const PNG_BASE64 = 'iVBORw0KGgo='

function createRecordingGoogle(parts: unknown[] = [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }]) {
  const requests: Array<{ url: string; body: any }> = []
  const google = createGoogleGenerativeAI({
    apiKey: 'test-key',
    fetch: async (input, init) => {
      requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
      return Response.json({ candidates: [{ content: { parts } }] })
    }
  })
  return { google, requests }
}

function callOptions(overrides: Partial<ImageModelV3CallOptions> = {}): ImageModelV3CallOptions {
  return {
    prompt: 'a banana',
    n: 1,
    size: undefined,
    aspectRatio: undefined,
    seed: undefined,
    files: undefined,
    mask: undefined,
    providerOptions: {},
    ...overrides
  }
}

describe('Google native image model routing', () => {
  it.each(['gemini-nano-banana-2.1', 'nano-banana-pro-preview'])(
    'generates images from %s through generateContent using the original API id',
    async (modelId) => {
      const { google, requests } = createRecordingGoogle()

      const result = await google.image(modelId).doGenerate(callOptions())

      expect(result.images).toEqual(['AQID'])
      expect(requests).toEqual([
        {
          url: `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent`,
          body: expect.objectContaining({
            generationConfig: expect.objectContaining({ responseModalities: ['IMAGE'] })
          })
        }
      ])
    }
  )
})

describe('Nano Banana 3 (gemini-nano-banana-3)', () => {
  const modelId = 'gemini-nano-banana-3'
  const baseImage = { type: 'file' as const, mediaType: 'image/png', data: 'QkFTRQ==' }
  const maskImage = { type: 'file' as const, mediaType: 'image/png', data: 'TUFTSw==' }

  it('forwards 8K imageSize and a transparent background in imageConfig', async () => {
    const { google, requests } = createRecordingGoogle()

    await google.image(modelId).doGenerate(
      callOptions({
        aspectRatio: '16:9',
        providerOptions: {
          google: { imageConfig: { aspectRatio: '16:9', imageSize: '8K', background: 'TRANSPARENT' } }
        }
      })
    )

    expect(requests[0].body.generationConfig.imageConfig).toEqual({
      aspectRatio: '16:9',
      imageSize: '8K',
      background: 'TRANSPARENT'
    })
  })

  it('sends UPSCALE with only the source image: no text part and no aspectRatio', async () => {
    const { google, requests } = createRecordingGoogle()

    await google.image(modelId).doGenerate(
      callOptions({
        prompt: 'should not be sent',
        aspectRatio: '1:1',
        files: [baseImage],
        providerOptions: { google: { imageConfig: { aspectRatio: '1:1', imageSize: '4K', task: 'UPSCALE' } } }
      })
    )

    const body = requests[0].body
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'QkFTRQ==' } }] }
    ])
    expect(body.generationConfig.imageConfig).toEqual({ imageSize: '4K', task: 'UPSCALE' })
  })

  it('requests TEXT+IMAGE for SVG_LAYERING and returns both the SVG and the PNG layer', async () => {
    const { google, requests } = createRecordingGoogle([
      { text: 'layered output' },
      { inlineData: { mimeType: 'image/svg+xml', data: SVG_BASE64 } },
      { inlineData: { mimeType: 'image/png', data: PNG_BASE64 } }
    ])

    const result = await google
      .image(modelId)
      .doGenerate(callOptions({ providerOptions: { google: { imageConfig: { task: 'SVG_LAYERING' } } } }))

    expect(requests[0].body.generationConfig).toEqual(
      expect.objectContaining({ responseModalities: ['TEXT', 'IMAGE'], imageConfig: { task: 'SVG_LAYERING' } })
    )
    expect(result.images).toEqual([SVG_BASE64, PNG_BASE64])
  })

  it('lets an explicit responseModalities override the SVG_LAYERING default', async () => {
    const { google, requests } = createRecordingGoogle()

    await google.image(modelId).doGenerate(
      callOptions({
        providerOptions: { google: { responseModalities: ['IMAGE'], imageConfig: { task: 'SVG_LAYERING' } } }
      })
    )

    expect(requests[0].body.generationConfig.responseModalities).toEqual(['IMAGE'])
  })

  it('sends a tagged base and mask while preserving untagged references through Vertex', async () => {
    const requests: Array<{ url: string; body: unknown }> = []
    const baseURL = 'https://aiplatform.googleapis.com/v1/projects/test-project/locations/global/publishers/google'
    const vertex = createVertex({
      apiKey: 'test-key',
      baseURL,
      fetch: async (input, init) => {
        requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
        const parts = [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }]
        return Response.json({ candidates: [{ content: { parts } }] })
      }
    })
    const reference = { ...baseImage, data: 'UkVG' }

    const result = await vertex
      .image(modelId)
      .doGenerate(callOptions({ files: [baseImage, reference], mask: maskImage }))

    expect(result.images).toEqual(['AQID'])
    expect(requests).toEqual([
      {
        url: `${baseURL}/models/${modelId}:generateContent`,
        body: expect.objectContaining({
          contents: [
            {
              role: 'user',
              parts: [
                { text: 'a banana' },
                {
                  inlineData: { mimeType: 'image/png', data: baseImage.data },
                  imageMetadata: { referenceType: 'BASE_IMAGE' }
                },
                { inlineData: { mimeType: 'image/png', data: reference.data } },
                {
                  inlineData: { mimeType: 'image/png', data: maskImage.data },
                  imageMetadata: { referenceType: 'MASK' }
                }
              ]
            }
          ]
        })
      }
    ])
  })

  it('routes a models-prefixed Nano Banana 3 Vertex edit through generateContent', async () => {
    const requests: Array<{ url: string; body: any }> = []
    const vertex = createVertex({
      project: 'test-project',
      location: 'global',
      apiKey: 'test-key',
      fetch: async (input, init) => {
        requests.push({ url: String(input), body: JSON.parse(String(init?.body)) })
        return Response.json({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] } }]
        })
      }
    })

    await vertex.image('models/gemini-nano-banana-3').doGenerate(callOptions({ files: [baseImage], mask: maskImage }))

    expect(requests[0].url).toMatch(/\/models\/gemini-nano-banana-3:generateContent/)
    expect(requests[0].body.contents[0].parts).toContainEqual({
      inlineData: { mimeType: 'image/png', data: maskImage.data },
      imageMetadata: { referenceType: 'MASK' }
    })
  })

  it('declares a Vertex URL mask as PNG', async () => {
    const requests: Array<{ body: any }> = []
    const vertex = createVertex({
      project: 'test-project',
      location: 'global',
      apiKey: 'test-key',
      fetch: async (_input, init) => {
        requests.push({ body: JSON.parse(String(init?.body)) })
        return Response.json({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AQID' } }] } }]
        })
      }
    })

    await vertex
      .image(modelId)
      .doGenerate(callOptions({ files: [baseImage], mask: { type: 'url', url: 'gs://bucket/mask.png' } }))

    expect(requests[0].body.contents[0].parts).toContainEqual({
      fileData: { mimeType: 'image/png', fileUri: 'gs://bucket/mask.png' },
      imageMetadata: { referenceType: 'MASK' }
    })
  })

  it.each([
    ['gemini-nano-banana-3', [], 'requires a base image file'],
    ['gemini-nano-banana-2.1', [baseImage], 'do not support mask-based image editing']
  ] as const)('rejects invalid Vertex mask input for %s before fetching', async (id, files, message) => {
    const fetch = vi.fn<typeof globalThis.fetch>()
    const vertex = createVertex({ project: 'test-project', location: 'global', fetch })

    await expect(vertex.image(id).doGenerate(callOptions({ files: [...files], mask: maskImage }))).rejects.toThrow(
      message
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  it('sends a hard mask as BASE_IMAGE + MASK imageMetadata parts', async () => {
    const { google, requests } = createRecordingGoogle()

    await google
      .image(`google/${modelId}-preview`)
      .doGenerate(callOptions({ prompt: 'replace the sky', files: [baseImage], mask: maskImage }))

    expect(requests[0].body.contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: 'replace the sky' },
          {
            inlineData: { mimeType: 'image/png', data: 'QkFTRQ==' },
            imageMetadata: { referenceType: 'BASE_IMAGE' }
          },
          {
            inlineData: { mimeType: 'image/png', data: 'TUFTSw==' },
            imageMetadata: { referenceType: 'MASK' }
          }
        ]
      }
    ])
  })

  it('rejects a mask without a base image', async () => {
    const { google, requests } = createRecordingGoogle()

    await expect(google.image(modelId).doGenerate(callOptions({ mask: maskImage }))).rejects.toThrow(
      'Nano Banana 3 mask-based image editing requires a base image file.'
    )
    expect(requests).toEqual([])
  })

  it.each(['gemini-nano-banana-2.1', 'gemini-3-pro-image-preview', 'gemini-nano-banana-30'])(
    'keeps rejecting mask editing on non-NB3 model %s',
    async (otherModelId) => {
      const { google, requests } = createRecordingGoogle()

      await expect(
        google.image(otherModelId).doGenerate(callOptions({ files: [baseImage], mask: maskImage }))
      ).rejects.toThrow('Gemini image models do not support mask-based image editing.')
      expect(requests).toEqual([])
    }
  )
})
