import { describe, expect, it, vi } from 'vitest'

import { bundledCatalog } from '../bundled-catalog'
import { googleModels } from '../creators/_api'
import { isServerToolModelEligible } from '../patterns/serverToolModelEligibility'
import { createRegistry } from '../registry'
import { SERVER_TOOL } from '../schemas/enums'

describe('Google model catalog', () => {
  it('collects distinct model IDs across live catalog pages', async () => {
    vi.stubEnv('TEST_GOOGLE_CATALOG_KEY', 'fixture')
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const token = new URL(String(input)).searchParams.get('pageToken')
      const first = { name: 'models/first' }
      if (token === null) return Response.json({ models: [first], nextPageToken: 'next/+=' })
      expect(token).toBe('next/+=')
      return Response.json({ models: [first, { name: 'models/second' }] })
    })
    try {
      await expect(googleModels('https://catalog.example', 'TEST_GOOGLE_CATALOG_KEY')()).resolves.toEqual([
        { id: 'first' },
        { id: 'second' }
      ])
    } finally {
      fetch.mockRestore()
      vi.unstubAllEnvs()
    }
  })

  it('resolves the official Omni 1.1 Flash id as a video generation model', () => {
    const model = createRegistry(bundledCatalog).findModel('gemini-omni-1.1-flash')

    expect(model).toMatchObject({
      name: 'Gemini Omni 1.1 Flash',
      ownedBy: 'google',
      capabilities: ['image-recognition', 'video-recognition', 'video-generation', 'file-input'],
      contextWindow: 1048576,
      inputModalities: ['text', 'image', 'video'],
      outputModalities: ['video']
    })
  })

  it.each(['gemini-embedding-2', 'gemini-embedding-2-preview'])('resolves %s as a multimodal embedding model', (id) => {
    const registry = createRegistry(bundledCatalog)

    expect(registry.findModel(id)).toMatchObject({
      id,
      ownedBy: 'google',
      capabilities: expect.arrayContaining([
        'embedding',
        'image-recognition',
        'audio-recognition',
        'video-recognition',
        'file-input'
      ]),
      contextWindow: 8192,
      inputModalities: ['text', 'image', 'audio', 'video'],
      outputModalities: ['vector']
    })
  })

  it.each(['gemini-nano-banana-2.1', 'nano-banana-pro-preview'])(
    'resolves the official %s API id with image generation and painting controls',
    (id) => {
      const model = createRegistry(bundledCatalog).findModel(id)

      expect(model).toMatchObject({
        ownedBy: 'google',
        capabilities: expect.arrayContaining(['image-generation', 'image-recognition', 'reasoning']),
        inputModalities: expect.arrayContaining(['text', 'image']),
        outputModalities: ['text', 'image'],
        imageGeneration: {
          modes: {
            generate: {
              supports: {
                aspectRatio: { type: 'enum' },
                imageResolution: { type: 'enum', options: ['1K', '2K', '4K'] }
              }
            }
          }
        },
        reasoning: { wireDialect: 'effort' }
      })
      expect(model?.capabilities).not.toContain('function-call')
      expect(model?.capabilities).not.toContain('structured-output')
    }
  )

  describe('Nano Banana 3', () => {
    const generateSupports = {
      aspectRatio: {
        type: 'enum',
        default: 'auto',
        options: [
          'auto',
          'ASPECT_1_1',
          'ASPECT_1_4',
          'ASPECT_1_8',
          'ASPECT_2_3',
          'ASPECT_3_2',
          'ASPECT_3_4',
          'ASPECT_4_1',
          'ASPECT_4_3',
          'ASPECT_4_5',
          'ASPECT_5_4',
          'ASPECT_8_1',
          'ASPECT_9_16',
          'ASPECT_16_9',
          'ASPECT_21_9'
        ],
        render: 'chips'
      },
      imageResolution: { type: 'enum', default: '1K', options: ['1K', '2K', '4K', '8K'], render: 'chips' },
      background: { type: 'enum', default: 'auto', options: ['auto', 'transparent', 'opaque'] },
      outputFormat: { type: 'enum', default: 'auto', options: ['auto', 'svg'] }
    }

    it('resolves gemini-nano-banana-3 with its metadata, token limits and reasoning controls', () => {
      const model = createRegistry(bundledCatalog).findModel('gemini-nano-banana-3')

      expect(model).toMatchObject({
        id: 'gemini-nano-banana-3',
        name: 'Nano Banana 3',
        ownedBy: 'google',
        family: 'gemini-flash',
        capabilities: ['reasoning', 'image-recognition', 'image-generation', 'video-recognition', 'file-input'],
        contextWindow: 131072,
        maxOutputTokens: 65536,
        inputModalities: ['text', 'image', 'video'],
        outputModalities: ['text', 'image'],
        reasoning: {
          controls: [{ kind: 'effort', values: ['minimal', 'medium', 'high'], default: 'medium' }],
          supportedEfforts: ['minimal', 'medium', 'high'],
          wireDialect: 'effort'
        }
      })
      expect(model?.capabilities).not.toContain('function-call')
      expect(model?.capabilities).not.toContain('structured-output')
    })

    it('declares generate, edit and prompt-free upscale modes with 8K output', () => {
      const modes = createRegistry(bundledCatalog).findModel('gemini-nano-banana-3')?.imageGeneration?.modes

      expect(Object.keys(modes ?? {}).sort()).toEqual(['edit', 'generate', 'upscale'])
      expect(modes?.generate).toEqual({ maxInputImages: 14, supports: generateSupports })
      expect(modes?.edit).toEqual({ maxInputImages: 14, supports: generateSupports })
      // Google's UPSCALE API returns 400 when it receives aspectRatio or a text prompt.
      expect(modes?.upscale).toEqual({
        requirePrompt: false,
        maxInputImages: 14,
        supports: { imageResolution: { type: 'enum', default: '2K', options: ['2K', '4K', '8K'], render: 'chips' } }
      })
    })

    it.each(['gemini', 'vertexai', 'cherryin', 'aihubmix', 'new-api', 'poe'])(
      'is web-search eligible on %s while url-context stays excluded',
      (providerId) => {
        expect(isServerToolModelEligible('gemini-nano-banana-3', providerId, SERVER_TOOL.WEB_SEARCH)).toBe(true)
        expect(isServerToolModelEligible('gemini-nano-banana-3', providerId, SERVER_TOOL.URL_CONTEXT)).toBe(false)
      }
    )

    it('keeps older Nano Banana image models out of web search', () => {
      expect(isServerToolModelEligible('gemini-nano-banana-2.1', 'gemini', SERVER_TOOL.WEB_SEARCH)).toBe(false)
    })
  })
})
