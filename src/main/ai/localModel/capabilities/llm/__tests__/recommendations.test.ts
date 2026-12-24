import { describe, it, expect } from 'vitest'

import { bundledLocalModels } from '@cherrystudio/provider-registry/data'

import {
  type RecommendationHost,
  type OfficialProfile,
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

describe('resolveEffectiveChatFit', () => {
  it('prefers cloud fit unless raw weights hit physical memory limit, and falls back locally when cloud fit is absent', () => {
    expect(
      resolveEffectiveChatFit({
        cloudFit: 'recommended',
        localFit: 'unverified',
        weightBytes: 3_400_000_000,
        totalMemoryPoolBytes: 34_000_000_000
      })
    ).toEqual({ fit: 'recommended', fitSource: 'cloud' })

    expect(
      resolveEffectiveChatFit({
        cloudFit: 'recommended',
        localFit: 'not_recommended',
        weightBytes: 40_000_000_000,
        totalMemoryPoolBytes: 34_000_000_000
      })
    ).toEqual({ fit: 'not_recommended', fitSource: 'cloud' })

    expect(
      resolveEffectiveChatFit({
        cloudFit: null,
        localFit: 'runnable',
        weightBytes: 6_000_000_000,
        totalMemoryPoolBytes: 34_000_000_000
      })
    ).toEqual({ fit: 'runnable', fitSource: 'local' })
  })
})

it('recommends the text-only MiniCPM5 release on a matching offline host', () => {
  const host = { ...BASE_HOST, platform: 'win32', arch: 'x64', gpu: 'Radeon 880M' }
  expect(recommendationsFor(host, bundledLocalModels).get('minicpm5-15b-a2.5b-q4_k_m')?.fit).toBe('recommended')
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
  const recs = recommendationsFor(host, bundledLocalModels)
  expect(recs.get('qwen3.6-35b-a3b-iq4_xs')).toMatchObject({ fit: 'recommended', priority: 1 })
  expect(recs.get('qwen3.5-4b-ud-q4_k_xl')).toMatchObject({ fit: 'recommended', priority: 2 })
  expect(recs.get('lfm2.5-1.2b-q4_k_m')?.priority).toBeUndefined()
})
