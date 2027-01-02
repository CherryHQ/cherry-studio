import { describe, it, expect } from 'vitest'

import { bundledLocalModels } from '@cherrystudio/provider-registry/data'

import {
  type RecommendationHost,
  type OfficialProfile,
  bestQuants,
  matchOfficialProfile,
  resolveEffectiveChatFit,
  recommendationsFor
} from '../recommendations'

const GIB = 1024 ** 3

const BASE_HOST: RecommendationHost = {
  platform: 'darwin',
  arch: 'arm64',
  cpu: 'Apple M4',
  gpu: 'Apple M4',
  ramBytes: 32 * GIB,
  vramBytes: 25 * GIB
}

describe('matchOfficialProfile', () => {
  const PROFILES: OfficialProfile[] = [
    {
      profileId: 'invalid-regex-should-skip',
      match: { gpuPattern: '[unclosed' },
      models: []
    },
    {
      profileId: 'amd-880m-32g',
      match: { platform: 'win32', arch: 'x64', gpuPattern: '880M', minRamGB: 28, maxRamGB: 47 },
      models: []
    },
    {
      profileId: 'nvidia-rtx5080-16g',
      match: { platform: 'win32', arch: 'x64', gpuPattern: 'RTX 5080', minVramGB: 14, maxVramGB: 20 },
      models: []
    },
    {
      profileId: 'nvidia-rtx-spark-128g',
      match: { gpuPattern: 'Spark|GB10|N1X', minRamGB: 96 },
      models: []
    },
    {
      profileId: 'apple-m5-ultra-256g',
      match: { platform: 'darwin', arch: 'arm64', cpuPattern: 'M5 Ultra', minRamGB: 192 },
      models: []
    },
    {
      profileId: 'intel-arc-b60-24g',
      match: { gpuPattern: 'Arc.*B60', minVramGB: 20, maxVramGB: 32 },
      models: []
    }
  ]

  it('matches representative hardware specs cleanly and skips unmatched or invalid-regex profiles', () => {
    expect(
      matchOfficialProfile(
        {
          platform: 'win32',
          arch: 'x64',
          cpu: 'AMD Ryzen AI 9 365',
          gpu: 'AMD Radeon(TM) 880M',
          ramBytes: 32 * GIB,
          vramBytes: null
        },
        PROFILES
      )?.profileId
    ).toBe('amd-880m-32g')

    expect(
      matchOfficialProfile(
        {
          platform: 'win32',
          arch: 'x64',
          cpu: 'AMD Ryzen AI 9 H 465 w/ Radeon 880M',
          gpu: 'AMD Radeon(TM) Graphics',
          ramBytes: 31 * GIB,
          vramBytes: null
        },
        PROFILES
      )?.profileId
    ).toBe('amd-880m-32g')

    expect(
      matchOfficialProfile(
        {
          platform: 'win32',
          arch: 'x64',
          cpu: 'AMD Ryzen AI 9 H 465 w/ Radeon 880M',
          gpu: 'NVIDIA GeForce RTX 5080',
          ramBytes: 31 * GIB,
          vramBytes: 16 * GIB
        },
        PROFILES
      )?.profileId
    ).toBe('nvidia-rtx5080-16g')

    expect(
      matchOfficialProfile(
        {
          platform: 'win32',
          arch: 'x64',
          cpu: 'Intel Core Ultra 9',
          gpu: 'NVIDIA GeForce RTX 5080',
          ramBytes: 64 * GIB,
          vramBytes: 16 * GIB
        },
        PROFILES
      )?.profileId
    ).toBe('nvidia-rtx5080-16g')

    expect(
      matchOfficialProfile(
        {
          platform: 'linux',
          arch: 'arm64',
          cpu: 'NVIDIA Grace',
          gpu: 'NVIDIA GB10',
          ramBytes: 128 * GIB,
          vramBytes: null
        },
        PROFILES
      )?.profileId
    ).toBe('nvidia-rtx-spark-128g')

    expect(
      matchOfficialProfile(
        {
          platform: 'darwin',
          arch: 'arm64',
          cpu: 'Apple M5 Ultra',
          gpu: 'Apple M5 Ultra',
          ramBytes: 256 * GIB,
          vramBytes: 220 * GIB
        },
        PROFILES
      )?.profileId
    ).toBe('apple-m5-ultra-256g')

    expect(
      matchOfficialProfile(
        {
          platform: 'win32',
          arch: 'x64',
          cpu: 'Intel Xeon',
          gpu: 'Intel Arc Pro B60 Graphics',
          ramBytes: 64 * GIB,
          vramBytes: 24 * GIB
        },
        PROFILES
      )?.profileId
    ).toBe('intel-arc-b60-24g')

    // Missing VRAM fails minVramGB constraint.
    expect(
      matchOfficialProfile(
        {
          platform: 'win32',
          arch: 'x64',
          cpu: 'Intel Core Ultra 9',
          gpu: 'NVIDIA GeForce RTX 5080',
          ramBytes: 64 * GIB,
          vramBytes: null
        },
        PROFILES
      )
    ).toBeNull()

    expect(matchOfficialProfile(BASE_HOST, PROFILES)).toBeNull()
  })
})

it('promotes runnable models with official cloud recommendations while keeping unsafe local bounds and cloud downgrades', () => {
  for (const fit of ['unverified', 'not_recommended'] as const) {
    expect(resolveEffectiveChatFit(fit, 'recommended')).toEqual({ fit, fitSource: 'local' })
  }
  expect(resolveEffectiveChatFit('runnable', 'recommended')).toEqual({ fit: 'recommended', fitSource: 'cloud' })
  expect(resolveEffectiveChatFit('recommended', 'runnable')).toEqual({ fit: 'runnable', fitSource: 'cloud' })
  expect(resolveEffectiveChatFit('unverified', 'not_recommended')).toEqual({
    fit: 'not_recommended',
    fitSource: 'cloud'
  })
})

const fits = new Map(bundledLocalModels.models.map((release) => [release.id, 'recommended' as const]))

it('keeps family priority on a recommendable quant when smaller low-bit releases also fit', () => {
  const family = 'synthetic-moe-35b'
  const base = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
  const makeVariant = (quant: string) => ({
    ...base,
    id: `${family}-${quant.toLowerCase()}`,
    modelId: family,
    quant
  })
  const original = `${family}-ud-q4_k_m`
  const backup = `${family}-ud-iq4_xs`
  const catalog = {
    ...bundledLocalModels,
    models: [
      ...bundledLocalModels.models,
      makeVariant('UD-Q4_K_M'),
      makeVariant('UD-IQ4_XS'),
      makeVariant('UD-IQ2_XS'),
      makeVariant('UD-IQ1_S')
    ],
    officialProfiles: [{ profileId: 'test', match: {}, models: [{ id: original, priority: 1 }] }]
  }
  const recs = recommendationsFor(
    BASE_HOST,
    catalog,
    new Map([
      [original, 'runnable'],
      [backup, 'recommended'],
      [`${family}-ud-iq2_xs`, 'recommended'],
      [`${family}-ud-iq1_s`, 'recommended']
    ])
  )
  expect(recs.get(backup)?.priority).toBe(1)
  expect(recs.get(original)?.priority).toBeUndefined()
})

it('moves only family priority to a better fitting variant, including a supported engine release', () => {
  const original = bundledLocalModels.models.find((m) => m.id === 'qwen3.5-4b-q4_k_m')!
  const engine = bundledLocalModels.engineModels!.find(
    (m) => m.modelId === original.modelId && m.runtime.target === 'linux-x64'
  )!
  const preference = {
    id: original.id,
    modelId: original.modelId,
    priority: 1,
    contextSize: 8192,
    fit: 'recommended' as const
  }
  const catalog = { ...bundledLocalModels, officialProfiles: [{ profileId: 'test', match: {}, models: [preference] }] }
  const recs = recommendationsFor(
    BASE_HOST,
    catalog,
    new Map([
      [original.id, 'runnable'],
      [engine.id, 'recommended']
    ])
  )
  expect(recs.get(original.id)?.priority).toBeUndefined()
  expect(recs.get(engine.id)).toMatchObject({ priority: 1, contextSize: engine.contextSize })
  expect(recs.get(engine.id)?.fit).toBeUndefined()
  const exact = recommendationsFor(
    BASE_HOST,
    catalog,
    new Map([
      [original.id, 'recommended'],
      [engine.id, 'recommended']
    ])
  )
  expect(exact.get(original.id)).toMatchObject({ priority: 1, contextSize: 8192 })
  expect(exact.get(engine.id)?.priority).toBeUndefined()
})

it('uses the family after removal, skips unknown legacy IDs and never ranks an unusable variant', () => {
  const profile = {
    profileId: 'test',
    match: {},
    models: [
      { id: 'removed', modelId: 'qwen3-5-4b', priority: 2 },
      { id: 'unknown', priority: 1 }
    ]
  }
  const catalog = { ...bundledLocalModels, officialProfiles: [profile] }
  const id = 'qwen3.5-4b-q4_0'
  const recs = recommendationsFor(BASE_HOST, catalog, new Map([[id, 'runnable']]))
  expect(recs.get(id)?.priority).toBe(2)
  expect(recs.has('removed')).toBe(false)
  expect(recs.has('unknown')).toBe(false)
  const blocked = recommendationsFor(
    BASE_HOST,
    catalog,
    new Map([
      [id, 'unverified'],
      ['qwen3.5-9b-q4_0', 'recommended']
    ])
  )
  expect([...blocked.values()].some((r) => r.priority !== undefined)).toBe(false)
})

it('recommends the text-only MiniCPM5 release on a matching offline host', () => {
  const host = { ...BASE_HOST, platform: 'win32', arch: 'x64', gpu: 'Radeon 880M' }
  expect(recommendationsFor(host, bundledLocalModels, fits).get('minicpm5-15b-a2.5b-q4_k_m')?.fit).toBe('recommended')
})

it('matches amd-890m-64g on linux x64 and prioritizes its top recommendations', () => {
  const host: RecommendationHost = {
    platform: 'linux',
    arch: 'x64',
    cpu: 'AMD Ryzen AI 9 HX 470 w/ Radeon 890M',
    gpu: 'Strix [Radeon 880M / 890M]',
    ramBytes: Math.round(58.49 * GIB),
    vramBytes: null
  }
  expect(matchOfficialProfile(host, bundledLocalModels.officialProfiles)?.profileId).toBe('amd-890m-64g')
  const recs = recommendationsFor(host, bundledLocalModels, fits)
  expect(recs.get('qwen3.6-35b-a3b-iq4_xs')).toMatchObject({ fit: 'recommended', priority: 1 })
  expect(recs.get('qwen3.5-4b-ud-q4_k_xl')).toMatchObject({ fit: 'recommended', priority: 2 })
  const small = recs.get('lfm2.5-1.2b-q4_k_m')
  expect(small?.priority).toBeUndefined()
  expect(small?.fit).toBe('runnable')
})

it('selects one compatible quant per model and rejects low-bit releases even with top priority', () => {
  const base = { modelId: 'example', tuned: false, mlx: false, weightBytes: 100 }
  expect([
    ...bestQuants([
      { ...base, id: 'best', quant: 'UD-IQ2_XS', priority: 1 },
      { ...base, id: 'example-iq1_s', priority: 1 },
      { ...base, id: 'light', quant: 'Q3', weightBytes: 50 },
      { ...base, id: 'standard', quant: 'Q4' },
      { ...base, id: 'other', modelId: 'second', quant: 'Q6' },
      { ...base, id: 'apple', modelId: 'second', quant: '4bit', mlx: true }
    ])
  ]).toEqual(['apple', 'standard'])
})

it('matches Apple Silicon tiers without shadowing M5 Ultra and keeps every Apple profile pick runnable on Metal', () => {
  const appleProfiles = bundledLocalModels.officialProfiles.filter(
    ({ match }) => match.platform === 'darwin' && match.arch === 'arm64'
  )
  expect(appleProfiles.length).toBeGreaterThan(1)
  const localFits = new Map(bundledLocalModels.models.map((release) => [release.id, 'runnable' as const]))

  for (const profile of appleProfiles) {
    const ramGB = profile.match.minRamGB ?? 8
    const ramBytes = ramGB * GIB
    const cpu = profile.match.cpuPattern ? 'Apple M5 Ultra' : 'Apple M5 Pro'
    const host: RecommendationHost = { platform: 'darwin', arch: 'arm64', cpu, gpu: cpu, ramBytes, vramBytes: null }
    expect(matchOfficialProfile(host, bundledLocalModels.officialProfiles)?.profileId).toBe(profile.profileId)

    const recs = recommendationsFor(host, bundledLocalModels, localFits)

    for (const model of profile.models) {
      const release = bundledLocalModels.models.find((r) => r.id === model.id)
      expect(release).toBeDefined()
      expect(release?.tunedFor == null || release.tunedFor === 'apple').toBe(true)
      const rec = recs.get(model.id)
      expect(rec?.priority).toBe(model.priority)
      expect(resolveEffectiveChatFit(localFits.get(model.id)!, rec?.fit)).toEqual({
        fit: 'recommended',
        fitSource: 'cloud'
      })
    }
  }

  const m5Pro48: RecommendationHost = {
    platform: 'darwin',
    arch: 'arm64',
    cpu: 'Apple M5 Pro',
    gpu: 'Apple M5 Pro',
    ramBytes: 48 * GIB,
    vramBytes: null
  }
  expect(matchOfficialProfile(m5Pro48, bundledLocalModels.officialProfiles)?.profileId).toBe('apple-silicon-48g')
  expect(recommendationsFor(m5Pro48, bundledLocalModels, localFits).get('gemma-4-26b-a4b-it-ud-q4_k_m')?.priority).toBe(
    1
  )

  const m5Ultra256: RecommendationHost = {
    platform: 'darwin',
    arch: 'arm64',
    cpu: 'Apple M5 Ultra',
    gpu: 'Apple M5 Ultra',
    ramBytes: 256 * GIB,
    vramBytes: null
  }
  expect(matchOfficialProfile(m5Ultra256, bundledLocalModels.officialProfiles)?.profileId).toBe('apple-m5-ultra-256g')
  expect(recommendationsFor(m5Ultra256, bundledLocalModels, fits).get('qwen3.8-flash-next-iq4_nl')?.priority).toBe(1)
})
