import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { RegistryLoader } from '../registry-loader'

const dataDir = join(fileURLToPath(import.meta.url), '..', '..', '..', 'data')
const loader = new RegistryLoader({
  models: join(dataDir, 'models.json'),
  providers: join(dataDir, 'providers.json'),
  providerModels: join(dataDir, 'provider-models.json')
})

describe('TokenHub image catalog', () => {
  it('defines hy-image-v3-5 in the Tencent creator catalog without vendorTransport', () => {
    const model = loader.findModel('hy-image-v3-5')
    expect(model).not.toBeNull()
    expect(model).toMatchObject({
      id: 'hy-image-v3-5',
      name: 'Hunyuan Image 3.5',
      ownedBy: 'tencent',
      inputModalities: ['text', 'image'],
      outputModalities: ['image']
    })
    expect(model?.capabilities).toContain('image-generation')
    expect(model?.imageGeneration?.modes.generate?.maxInputImages).toBe(5)
    expect(model?.imageGeneration?.modes.generate?.vendorTransport).toBeUndefined()
  })

  it('resolves dotted hy-image-v3.5 and canonical hy-image-v3-5 to the same TokenHub override', () => {
    const byApiId = loader.findOverride('tokenhub', 'hy-image-v3.5')
    const byCanonicalId = loader.findOverride('tokenhub', 'hy-image-v3-5')

    expect(byApiId).not.toBeNull()
    expect(byApiId).toEqual(byCanonicalId)
    expect(byApiId).toMatchObject({
      providerId: 'tokenhub',
      modelId: 'hy-image-v3-5',
      apiModelId: 'hy-image-v3.5',
      inputModalities: ['text', 'image']
    })
    expect(byApiId?.imageGeneration?.modes.generate).toMatchObject({
      maxInputImages: 5,
      vendorTransport: { endpoint: '/v1/wand/hunyuan-image/generation', isSync: true },
      supports: {
        size: {
          type: 'enum',
          options: ['auto', '1024x1024', '1280x768', '768x1280', '1024x768', '768x1024', 'custom'],
          default: 'auto',
          render: 'chips'
        },
        customSize: { type: 'size', minSide: 256, maxSide: 2048, pairedEnumKey: 'size' },
        seed: { type: 'text' }
      }
    })
  })

  it('removes retired hy-image-v3 and seedream-image-v5.0-lite from TokenHub active overrides while keeping creator history', () => {
    expect(loader.findOverride('tokenhub', 'hy-image-v3')).toBeNull()
    expect(loader.findOverride('tokenhub', 'seedream-image-v5.0-lite')).toBeNull()

    const apiModelIds = loader.getOverridesForProvider('tokenhub').map((row) => row.apiModelId)
    expect(apiModelIds).not.toContain('hy-image-v3')
    expect(apiModelIds).not.toContain('seedream-image-v5.0-lite')
    expect(loader.findModel('hy-image-v3-0')).not.toBeNull()
  })

  it('keeps active TokenHub image siblings intact', () => {
    const seedreamPro = loader.findOverride('tokenhub', 'seedream-image-v5.0-pro')
    expect(seedreamPro?.imageGeneration?.modes.generate).toMatchObject({
      maxInputImages: 10,
      vendorTransport: { endpoint: '/v1/wand/si-image/generation', isSync: true }
    })

    const vidu = loader.findOverride('tokenhub', 'vidu-image-q2')
    expect(vidu?.imageGeneration?.modes.generate).toMatchObject({
      maxInputImages: 7,
      vendorTransport: { endpoint: '/v1/wand/vidu-image/generation' }
    })
    expect(vidu?.imageGeneration?.modes.generate?.vendorTransport?.isSync).toBeUndefined()
  })
})
