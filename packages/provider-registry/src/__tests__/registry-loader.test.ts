/**
 * RegistryLoader override-index tests — focus on the identity contract when a provider serves one
 * canonical `modelId` under several `apiModelId`s (tokenhub's dated 原厂直供 variants). The generator keeps
 * both rows; the loader must keep the canonical (undated/self) lookup pointing at the undated row while
 * the dated ones stay reachable by their own apiModelId.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { RegistryLoader } from '../registry-loader'

let dir: string
const write = (file: string, data: unknown) => {
  const p = join(dir, file)
  writeFileSync(p, JSON.stringify(data))
  return p
}

const newLoader = (overrides: unknown[]) =>
  new RegistryLoader({
    models: write('models.json', { version: '2026.01.01', models: [] }),
    providers: write('providers.json', { version: '2026.01.01', providers: [] }),
    providerModels: write('provider-models.json', { version: '2026.01.01', overrides })
  })

const model = (id: string) => ({ id, name: id, ownedBy: 'test', metadata: {} })
const modelLoader = (models: unknown[]) =>
  new RegistryLoader({
    models: write('models.json', { version: '2026.01.01', models }),
    providers: write('providers.json', { version: '2026.01.01', providers: [] }),
    providerModels: write('provider-models.json', { version: '2026.01.01', overrides: [] })
  })

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'registry-loader-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('RegistryLoader override index — duplicate canonical modelId', () => {
  const undated = { providerId: 'tokenhub', modelId: 'deepseek-v4-flash', apiModelId: 'deepseek-v4-flash' }
  const dated = {
    providerId: 'tokenhub',
    modelId: 'deepseek-v4-flash',
    apiModelId: 'deepseek-v4-flash-202605',
    name: 'DeepSeek-V4-Flash 原厂直供'
  }

  it('canonical lookup resolves to the undated/self variant, not the dated one', () => {
    const loader = newLoader([undated, dated])
    expect(loader.findOverride('tokenhub', 'deepseek-v4-flash')).toEqual(undated)
  })

  it('is order-independent — the self variant claims the canonical slot even when listed last', () => {
    const loader = newLoader([dated, undated])
    expect(loader.findOverride('tokenhub', 'deepseek-v4-flash')).toEqual(undated)
  })

  it('the dated variant stays reachable by its own apiModelId', () => {
    const loader = newLoader([undated, dated])
    expect(loader.findOverride('tokenhub', 'deepseek-v4-flash-202605')).toEqual(dated)
  })

  it('both rows surface as distinct overrides for the provider', () => {
    const loader = newLoader([undated, dated])
    expect(loader.getOverridesForProvider('tokenhub')).toHaveLength(2)
  })
})

describe('RegistryLoader override index — exact apiModelId vs normalized collision', () => {
  // normalizeModelId strips the size suffix, so every size collapses to one normalized key
  // (`google.gemma-3-27b-it` and `gemma-3-12b-it` both → `gemma-3-it`). An exact provider SDK id must
  // resolve to its OWN row, never to a same-family sibling that happens to share the normalized key.
  const rows = [
    { providerId: 'aws-bedrock', modelId: 'gemma-3-12b-it', apiModelId: 'google.gemma-3-12b-it' },
    { providerId: 'aws-bedrock', modelId: 'gemma-3-27b-it', apiModelId: 'google.gemma-3-27b-it' },
    { providerId: 'aws-bedrock', modelId: 'llama3-1-8b-instruct', apiModelId: 'meta.llama3-1-8b-instruct-v1:0' },
    { providerId: 'aws-bedrock', modelId: 'llama3-1-70b-instruct', apiModelId: 'meta.llama3-1-70b-instruct-v1:0' }
  ]

  it('exact apiModelId resolves to its own row, not a normalized same-family sibling', () => {
    const loader = newLoader(rows)
    expect(loader.findOverride('aws-bedrock', 'google.gemma-3-27b-it')?.modelId).toBe('gemma-3-27b-it')
    expect(loader.findOverride('aws-bedrock', 'meta.llama3-1-8b-instruct-v1:0')?.modelId).toBe('llama3-1-8b-instruct')
  })

  it('exact canonical modelId still resolves directly', () => {
    const loader = newLoader(rows)
    expect(loader.findOverride('aws-bedrock', 'gemma-3-12b-it')?.apiModelId).toBe('google.gemma-3-12b-it')
  })
})

describe('RegistryLoader override index — prefixed id resolves to its own size, not a same-family sibling', () => {
  // `gpt-oss-20b` and `gpt-oss-120b` collapse to the SAME size-agnostic key (`gpt-oss`), and 120b is listed
  // FIRST, so the first-wins size-agnostic index returns the 120b row for any id that misses the exact keys.
  // A gateway that re-namespaces a model (`nvidia/gpt-oss-20b`) misses the exact override keys, so without
  // a size-preserving fallback it lands on the 120b override — the wrong size's metadata and display name.
  const rows = [
    { providerId: 'nvidia', modelId: 'gpt-oss-120b', apiModelId: 'openai/gpt-oss-120b' },
    { providerId: 'nvidia', modelId: 'gpt-oss-20b', apiModelId: 'openai/gpt-oss-20b' }
  ]

  it('a size-colliding prefixed id resolves to its own-size row', () => {
    const loader = newLoader(rows)
    expect(loader.findOverride('nvidia', 'nvidia/gpt-oss-20b')?.modelId).toBe('gpt-oss-20b')
    expect(loader.findOverride('nvidia', 'nvidia/gpt-oss-120b')?.modelId).toBe('gpt-oss-120b')
  })

  it('exact canonical and apiModelId forms still resolve directly', () => {
    const loader = newLoader(rows)
    expect(loader.findOverride('nvidia', 'gpt-oss-20b')?.apiModelId).toBe('openai/gpt-oss-20b')
    expect(loader.findOverride('nvidia', 'openai/gpt-oss-120b')?.modelId).toBe('gpt-oss-120b')
  })

  it('returns null when the requested size has no override', () => {
    const loader = newLoader(rows)

    expect(loader.findOverride('nvidia', 'nvidia/gpt-oss-9b')).toBeNull()
  })

  it('keeps the family-key fallback for ids without a parameter size', () => {
    const loader = newLoader(rows)

    expect(loader.findOverride('nvidia', 'nvidia/gpt-oss')?.modelId).toBe('gpt-oss-120b')
  })
})

describe('RegistryLoader.findModel — registry-tag (colon) size/quant ids', () => {
  // `gpt-oss-20b` and `gpt-oss-120b` collapse to the SAME size-agnostic key (`gpt-oss`). `120b` is listed
  // FIRST, so the first-wins size-agnostic index would return `gpt-oss-120b` for a bare `gpt-oss` lookup —
  // the exact wrong-metadata bug a `gpt-oss:20b` pull must avoid.
  const models = [model('gpt-oss-120b'), model('gpt-oss-20b'), model('qwen2-5-7b-instruct')]

  it('resolves a colon size tag to its own-size row, not a same-family sibling', () => {
    const loader = modelLoader(models)
    expect(loader.findModel('gpt-oss:20b')?.id).toBe('gpt-oss-20b')
    expect(loader.findModel('gpt-oss:120b')?.id).toBe('gpt-oss-120b')
  })

  it('returns null when no exact-size catalog row exists, instead of a wrong-size guess', () => {
    const loader = modelLoader(models)
    // catalog only has `qwen2-5-7b-instruct`; `qwen2.5:7b` must NOT mis-resolve to it or to any sibling.
    expect(loader.findModel('qwen2.5:7b')).toBeNull()
    expect(loader.findModel('mixtral:8x7b')).toBeNull()
  })

  it('still resolves an exact catalog id (colon-less ids keep the existing path)', () => {
    const loader = modelLoader(models)
    expect(loader.findModel('gpt-oss-20b')?.id).toBe('gpt-oss-20b')
  })
})

const realCatalogLoader = () =>
  new RegistryLoader({
    models: join(__dirname, '../../data/models.json'),
    providers: join(__dirname, '../../data/providers.json'),
    providerModels: join(__dirname, '../../data/provider-models.json')
  })

describe('RegistryLoader.findModel — size-preserving catalog matches', () => {
  it('maps version-spelled 9b ids to the 9b row instead of a same-family 27b row', () => {
    const loader = realCatalogLoader()

    expect(loader.findModel('qwen3.5-9b')?.id).toBe('qwen3-5-9b')
    expect(loader.findModel('qwen3.5-27b')?.id).toBe('qwen3-5-27b')
    expect(loader.findModel('nvidia/gpt-oss-20b')?.id).toBe('gpt-oss-20b')
  })

  it('resolves the CherryIN Qwen 3.5 9B metadata for the provider model id', () => {
    const loader = realCatalogLoader()
    const override = loader.findOverride('cherryin', 'qwen/qwen3.5-9b')

    expect(override).toMatchObject({ apiModelId: 'qwen/qwen3.5-9b', modelId: 'qwen3-5-9b' })
    expect(loader.findModel(override?.modelId ?? '')?.id).toBe('qwen3-5-9b')
  })

  it('returns null when no size-specific catalog row exists', () => {
    const loader = modelLoader([model('qwen3-5')])

    expect(loader.findModel('qwen3.5-999b')).toBeNull()
  })

  it('keeps the family-key fallback for ids without a parameter size', () => {
    const loader = modelLoader([model('qwen3-5-27b')])

    expect(loader.findModel('qwen3.5')?.id).toBe('qwen3-5-27b')
  })

  it('keeps a precision-tagged lookup out of the unsized family fallback', () => {
    const loader = modelLoader([model('qwen3-5-27b')])

    expect(loader.findModel('qwen3.5:fp8')).toBeNull()
  })
})

describe('RegistryLoader.findModel — explicit size misses', () => {
  it.each([
    ['qwen3.5-9b', 'qwen3-5-27b'],
    ['nvidia/gpt-oss-20b', 'gpt-oss-120b']
  ])('returns null for %s rather than the indexed %s sibling', (modelId, siblingId) => {
    const loader = modelLoader([model(siblingId)])

    expect(loader.findModel(modelId)).toBeNull()
  })
})

describe('RegistryLoader — bundled catalog tag lookups', () => {
  it.each([
    ['x/z-image-turbo', 'x/z-image-turbo', 'z-image-turbo'],
    ['x/z-image-turbo:fp8', 'x/z-image-turbo', 'z-image-turbo'],
    ['x/z-image-turbo:FP8', 'x/z-image-turbo', 'z-image-turbo'],
    ['x/z-image-turbo:fp16', 'x/z-image-turbo', 'z-image-turbo'],
    ['x/z-image-turbo:bf16', 'x/z-image-turbo', 'z-image-turbo'],
    ['x/z-image-turbo:latest', 'x/z-image-turbo', 'z-image-turbo'],
    ['other/z-image-turbo:fp8', 'x/z-image-turbo', 'z-image-turbo'],
    ['x/flux2-klein', 'x/flux2-klein', null],
    ['x/flux2-klein:fp8', 'x/flux2-klein', null],
    ['x/flux2-klein:fp16', 'x/flux2-klein', null],
    ['x/flux2-klein:bf16', 'x/flux2-klein', null],
    ['x/flux2-klein:latest', 'x/flux2-klein', null]
  ])('resolves Ollama image model %s', (modelId, overrideId, presetId) => {
    const loader = realCatalogLoader()

    expect.soft(loader.findOverride('ollama', modelId)).toMatchObject({
      modelId: overrideId,
      capabilities: { force: ['image-generation'] },
      outputModalities: ['image']
    })
    expect(loader.findModel(modelId)?.id ?? null).toBe(presetId)
  })

  it.each([
    ['qwen2.5:7b', null],
    ['qwen2.5:7b-fp8', null],
    ['gpt-oss:20b', 'gpt-oss-20b'],
    ['gpt-oss:20b-fp8', 'gpt-oss-20b'],
    ['gpt-oss:9b-fp8', null],
    ['gpt-image-1:fp8', 'gpt-image-1'],
    ['x/unknown-image:fp8', null],
    ['x/z-image-turbo:fp80', null],
    ['x/z-image-turbo:fp8-extra', null]
  ])('looks up %s without an Ollama override', (modelId, presetId) => {
    const loader = realCatalogLoader()

    expect(loader.findOverride('ollama', modelId)).toBeNull()
    expect(loader.findModel(modelId)?.id ?? null).toBe(presetId)
  })

  it.each([
    ['openrouter', 'gpt-4o:free', 'gpt-4o', 'gpt-4o'],
    ['openrouter', 'gpt-4o:nitro', 'gpt-4o', 'gpt-4o'],
    ['aws-bedrock', 'us.anthropic.claude-sonnet-4-5-v1:0', 'claude-sonnet-4-5', 'claude-sonnet-4-5'],
    ['tokenhub', 'vidu-image-q2', 'viduq2', null]
  ])('preserves %s lookup for %s', (providerId, modelId, overrideId, presetId) => {
    const loader = realCatalogLoader()

    expect(loader.findOverride(providerId, modelId)?.modelId).toBe(overrideId)
    expect(loader.findModel(modelId)?.id ?? null).toBe(presetId)
  })
})
