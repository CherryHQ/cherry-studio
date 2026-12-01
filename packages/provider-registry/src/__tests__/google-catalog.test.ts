import { describe, expect, it, vi } from 'vitest'

import { bundledCatalog } from '../bundled-catalog'
import { googleModels } from '../creators/_api'
import { createRegistry } from '../registry'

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
})
