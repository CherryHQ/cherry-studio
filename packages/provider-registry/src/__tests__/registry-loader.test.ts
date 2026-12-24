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

import { engineRuntimes } from '../engineRuntimes'
import { localModels as modelCatalog } from '../localModels'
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

it('uses bundled local releases with older snapshots and invalidates a remote release on replacement', () => {
  const localModels = { version: 'bundled', models: [], officialProfiles: [] }
  const paths = { models: 'models.json', providers: 'providers.json', providerModels: 'provider-models.json' }
  const old = new RegistryLoader(paths, { fallbacks: { localModels } })
  expect(old.loadLocalModels()?.version).toBe('bundled')
  const file = write('local-models.json', { ...localModels, version: 'remote' })
  const loader = new RegistryLoader({ ...paths, localModels: file }, { fallbacks: { localModels } })
  expect(loader.loadLocalModels()?.version).toBe('remote')
  write('local-models.json', { version: 'broken' })
  loader.invalidate()
  expect(loader.loadLocalModels()?.version).toBe('bundled')
  loader.invalidate()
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

it('uses bundled local releases with older snapshots and invalidates a remote release on replacement', () => {
  const localModels = { version: 'bundled', models: [], officialProfiles: [] }
  const paths = { models: 'models.json', providers: 'providers.json', providerModels: 'provider-models.json' }
  const old = new RegistryLoader(paths, { fallbacks: { localModels } })
  expect(old.loadLocalModels()?.version).toBe('bundled')
  const file = write('local-models.json', { ...localModels, version: 'remote' })
  const loader = new RegistryLoader({ ...paths, localModels: file }, { fallbacks: { localModels } })
  expect(loader.loadLocalModels()?.version).toBe('remote')
  write('local-models.json', { version: 'broken' })
  loader.invalidate()
  expect(loader.loadLocalModels()?.version).toBe('bundled')
  loader.invalidate()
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

it('uses bundled local releases with older snapshots and invalidates a remote release on replacement', () => {
  const localModels = { version: 'bundled', models: [], officialProfiles: [] }
  const paths = { models: 'models.json', providers: 'providers.json', providerModels: 'provider-models.json' }
  const old = new RegistryLoader(paths, { fallbacks: { localModels } })
  expect(old.loadLocalModels()?.version).toBe('bundled')
  const file = write('local-models.json', { ...localModels, version: 'remote' })
  const loader = new RegistryLoader({ ...paths, localModels: file }, { fallbacks: { localModels } })
  expect(loader.loadLocalModels()?.version).toBe('remote')
  write('local-models.json', { version: 'broken' })
  loader.invalidate()
  expect(loader.loadLocalModels()?.version).toBe('bundled')
  loader.invalidate()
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

describe('RegistryLoader.findModel — size-preserving catalog matches', () => {
  const realCatalogLoader = () =>
    new RegistryLoader({
      models: join(__dirname, '../../data/models.json'),
      providers: join(__dirname, '../../data/providers.json'),
      providerModels: join(__dirname, '../../data/provider-models.json')
    })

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

it('resolves a compatible runtime update independently and ignores unknown engines', () => {
  const archive = engineRuntimes[0]
  const paths = {
    models: 'models.json',
    providers: 'providers.json',
    providerModels: 'provider-models.json',
    localModels: write('local-models.json', {
      ...modelCatalog,
      version: 'same',
      engineModels: [...modelCatalog.engineModels, { engine: 'future' }]
    }),
    localRuntimes: write('local-runtimes.json', { version: 'r1', engineRuntimes })
  }
  const loader = new RegistryLoader(paths)
  expect(loader.loadLocalModels()?.engineModels?.[0].runtime.version).toBe(archive.version)
  const next = { ...archive, version: '0.1.8', url: archive.url.replace(archive.version, '0.1.8') }
  write('local-runtimes.json', { version: 'r2', engineRuntimes: [next] })
  loader.invalidate()
  expect(loader.loadLocalModels()?.engineModels?.map((item) => item.runtime.version)).toEqual(['0.1.8'])
  write('local-runtimes.json', { version: 'r3', engineRuntimes: [{ ...next, url: 'https://example.org/archive.tgz' }] })
  loader.invalidate()
  expect(() => loader.loadLocalModels()).toThrow()
  loader.invalidate()
})
