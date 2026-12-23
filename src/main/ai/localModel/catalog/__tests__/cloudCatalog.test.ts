import { readFileSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CLOUD_CATALOG_URL_GITCODE,
  CLOUD_CATALOG_URL_GITHUB,
  type CloudCatalogHostInfo,
  type CloudOfficialProfile,
  LocalModelCloudCatalog,
  matchOfficialProfile,
  materializeDynamicChatModel,
  parseCloudCatalogResponse,
  resolveEffectiveChatFit,
  resolveRemoteCatalogUrl
} from '../cloudCatalog'

const GIB = 1024 ** 3

const BASE_HOST: CloudCatalogHostInfo = {
  platform: 'darwin',
  arch: 'arm64',
  cpu: 'Apple M4',
  gpu: 'Apple M4',
  ramBytes: 32 * GIB,
  vramBytes: 25 * GIB
}

const VALID_PAYLOAD = {
  version: '2026-12-15.1',
  models: [
    {
      id: 'qwen3.5-4b-q4_k_m',
      capability: 'llm',
      name: 'Qwen3.5 4B',
      summary: 'Balanced daily driver',
      fit: 'recommended',
      priority: 1,
      contextSize: 65536
    },
    {
      id: 'gpt-oss-20b-mxfp4',
      fit: 'runnable',
      priority: 3,
      contextSize: 32768
    }
  ],
  officialProfiles: [
    {
      profileId: 'apple-m4-32g',
      label: 'Apple M4 · 32GB',
      match: {
        platform: 'darwin',
        arch: 'arm64',
        cpuPattern: 'M4',
        minRamGB: 28,
        maxRamGB: 40
      },
      models: [
        {
          id: 'qwen3.5-4b-q4_k_m',
          fit: 'recommended',
          priority: 1,
          contextSize: 16384
        },
        {
          id: 'qwen4-35b-a3b-ud-q4_k_m',
          fit: 'recommended',
          priority: 2,
          contextSize: 8192
        }
      ]
    }
  ]
}

describe('resolveRemoteCatalogUrl', () => {
  it('routes CN egress to GitCode and non-CN egress to GitHub', () => {
    expect(resolveRemoteCatalogUrl('CN')).toBe(CLOUD_CATALOG_URL_GITCODE)
    expect(resolveRemoteCatalogUrl('cn')).toBe(CLOUD_CATALOG_URL_GITCODE)
    expect(resolveRemoteCatalogUrl('US')).toBe(CLOUD_CATALOG_URL_GITHUB)
    expect(resolveRemoteCatalogUrl('JP')).toBe(CLOUD_CATALOG_URL_GITHUB)
  })
})

describe('parseCloudCatalogResponse', () => {
  it('accepts direct payloads, unwraps { code: 0, data }, parses officialProfiles, and skips malformed entries', () => {
    const direct = parseCloudCatalogResponse(VALID_PAYLOAD)
    expect(direct?.version).toBe('2026-12-15.1')
    expect(direct?.models).toHaveLength(2)
    expect(direct?.officialProfiles).toHaveLength(1)

    const wrapped = parseCloudCatalogResponse({ code: 0, message: 'ok', data: VALID_PAYLOAD })
    expect(wrapped?.models[0]).toMatchObject({ id: 'qwen3.5-4b-q4_k_m', fit: 'recommended', priority: 1 })
    expect(wrapped?.officialProfiles[0]?.profileId).toBe('apple-m4-32g')

    expect(parseCloudCatalogResponse({ code: 500, message: 'error', data: VALID_PAYLOAD })).toBeNull()

    const partial = parseCloudCatalogResponse({
      version: '2026-12-15.2',
      models: [
        { id: '', fit: 'recommended' },
        { id: 'future-invalid-cap', capability: 'video_gen_v9' },
        {
          id: 'qwen3.5-9b-q4_k_m',
          recommendation: {
            fit: 'recommended',
            priority: 2,
            suggestedContextSize: 32768,
            reason: { 'zh-CN': '实测流畅' }
          }
        }
      ],
      officialProfiles: [
        { profileId: '', match: {}, models: [] },
        { profileId: 'valid-prof', match: { platform: 'win32' }, models: [{ id: 'qwen3.5-9b-q4_k_m', priority: 1 }] }
      ]
    })
    expect(partial?.models).toEqual([
      {
        id: 'qwen3.5-9b-q4_k_m',
        fit: 'recommended',
        priority: 2,
        contextSize: 32768,
        reason: { 'zh-CN': '实测流畅' }
      }
    ])
    expect(partial?.officialProfiles).toHaveLength(1)
    expect(partial?.officialProfiles[0]?.profileId).toBe('valid-prof')
  })
})

describe('matchOfficialProfile', () => {
  const PROFILES: CloudOfficialProfile[] = [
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

describe('materializeDynamicChatModel', () => {
  it('materializes text-only and multimodal cloud GGUF entries while rejecting built-in IDs and unsafe paths', () => {
    const textOnly = materializeDynamicChatModel({
      id: 'qwen3-4b-instruct-2507-q4_k_m',
      capability: 'llm',
      name: 'Qwen3-4B-Instruct-2507',
      vendor: 'Qwen',
      quant: 'Q4_K_M',
      fit: 'recommended',
      contextSize: 32_768,
      files: [
        {
          relPath: 'Qwen3-4B-Instruct-2507-Q4_K_M.gguf',
          sha256: 'a'.repeat(64),
          sizeBytes: 2_500_000_000,
          sources: [{ source: 'huggingface', repo: 'unsloth/Qwen3-4B-Instruct-2507-GGUF', revision: 'rev1' }]
        }
      ]
    })
    expect(textOnly?.bundle).toMatchObject({
      id: 'qwen3-4b-instruct-2507-q4_k_m',
      installDirKey: 'feature.llm.cloud_models',
      rootSubdir: 'qwen3-4b-instruct-2507-q4_k_m',
      requires: ['node-llama-cpp']
    })
    expect(textOnly?.llmModel).toMatchObject({
      bundleId: 'qwen3-4b-instruct-2507-q4_k_m',
      name: 'Qwen3-4B-Instruct-2507',
      inputModalities: ['text']
    })

    const multimodal = materializeDynamicChatModel({
      id: 'qwen4-35b-a3b-ud-q4_k_m',
      capability: 'llm',
      fit: 'recommended',
      files: [
        {
          relPath: 'Qwen4-35B-A3B-UD-Q4_K_M.gguf',
          sha256: 'b'.repeat(64),
          sizeBytes: 19_000_000_000,
          sources: [{ source: 'modelscope', repo: 'unsloth/Qwen4-35B-A3B-GGUF' }]
        },
        {
          relPath: 'mmproj-F16.gguf',
          sha256: 'c'.repeat(64),
          sizeBytes: 850_000_000,
          sources: [{ source: 'modelscope', repo: 'unsloth/Qwen4-35B-A3B-GGUF' }]
        }
      ]
    })
    expect(multimodal?.bundle.requires).toEqual(['llama-server', 'ffmpeg'])
    expect(multimodal?.bundle.files.map((f) => f.key)).toEqual(['weights', 'projector'])
    expect(multimodal?.llmModel.inputModalities).toEqual(['text', 'image'])
    expect(multimodal?.display.repoLinks).toEqual(['unsloth/Qwen4-35B-A3B-GGUF'])

    const textOnlyLlamaServer = materializeDynamicChatModel({
      id: 'minicpm5-test-llama-server',
      capability: 'llm',
      name: 'MiniCPM5 Test',
      fit: null,
      engine: 'llama-server',
      files: [
        {
          relPath: 'MiniCPM5.gguf',
          sha256: 'c'.repeat(64),
          sizeBytes: 9_000_000_000,
          sources: [{ source: 'modelscope', repo: 'openbmb/MiniCPM5-15B-A2.5B-GGUF' }]
        }
      ]
    })
    expect(textOnlyLlamaServer?.bundle.requires).toEqual(['llama-server'])
    expect(textOnlyLlamaServer?.llmModel.inputModalities).toEqual(['text'])

    const minicpm5WithoutEngine = materializeDynamicChatModel({
      id: 'minicpm5-15b-a2.5b-q4_k_m',
      capability: 'llm',
      name: 'MiniCPM5 15B A2.5B',
      fit: null,
      files: [
        {
          relPath: 'MiniCPM5-15B-A2.5B-Q4_K_M.gguf',
          sha256: 'd'.repeat(64),
          sizeBytes: 9_000_000_000,
          sources: [{ source: 'modelscope', repo: 'openbmb/MiniCPM5-15B-A2.5B-GGUF' }]
        }
      ]
    })
    expect(minicpm5WithoutEngine?.bundle.requires).toEqual(['llama-server'])

    // Built-in bundle IDs are overrides, not duplicate dynamic bundles.
    expect(
      materializeDynamicChatModel({
        id: 'qwen3.5-4b-q4_k_m',
        capability: 'llm',
        fit: 'recommended',
        files: [
          {
            relPath: 'Qwen3.5-4B-Q4_K_M.gguf',
            sha256: 'd'.repeat(64),
            sizeBytes: 2_740_937_888,
            sources: [{ source: 'huggingface', repo: 'unsloth/Qwen3.5-4B-GGUF' }]
          }
        ]
      })
    ).toBeNull()

    // Path traversal inside relPath is rejected cleanly.
    expect(
      materializeDynamicChatModel({
        id: 'safe-id-q4',
        capability: 'llm',
        fit: 'recommended',
        files: [
          {
            relPath: '../escape.gguf',
            sha256: 'e'.repeat(64),
            sizeBytes: 1_000_000,
            sources: [{ source: 'huggingface', repo: 'unsloth/Safe-GGUF' }]
          }
        ]
      })
    ).toBeNull()

    // Duplicate file destinations (case-insensitive) are rejected so files cannot overwrite each other.
    expect(
      materializeDynamicChatModel({
        id: 'dup-relpath-q4',
        capability: 'llm',
        fit: 'recommended',
        files: [
          {
            relPath: 'Model.gguf',
            sha256: 'a'.repeat(64),
            sizeBytes: 1_000_000,
            sources: [{ source: 'huggingface', repo: 'unsloth/Safe-GGUF' }]
          },
          {
            relPath: 'model.gguf',
            sha256: 'b'.repeat(64),
            sizeBytes: 1_000_000,
            sources: [{ source: 'huggingface', repo: 'unsloth/Safe-GGUF' }]
          }
        ]
      })
    ).toBeNull()

    // Uppercase hex sha256 is normalized to lowercase for download verification.
    const upperSha = materializeDynamicChatModel({
      id: 'upper-sha-q4',
      capability: 'llm',
      fit: 'recommended',
      files: [
        {
          relPath: 'Upper.gguf',
          sha256: 'ABCDEF'.repeat(10) + '1234',
          sizeBytes: 1_000_000,
          sources: [{ source: 'huggingface', repo: 'unsloth/Safe-GGUF' }]
        }
      ]
    })
    expect(upperSha?.bundle.files[0]?.sha256).toBe('abcdef'.repeat(10) + '1234')
  })
})

describe('LocalModelCloudCatalog', () => {
  let tempDir: string
  let cachePath: string
  let currentTime: number

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'cherry-cloud-catalog-'))
    cachePath = path.join(tempDir, 'nested', 'cloud-catalog-cache.json')
    currentTime = 1_700_000_000_000
  })

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true })
  })

  it('fetches via static GET, supports ETag/304 refresh, reloads from disk, and scopes overrides by local profile', async () => {
    const dynamicFiles = [
      {
        relPath: 'Qwen4-35B-A3B-UD-Q4_K_M.gguf',
        sha256: 'b'.repeat(64),
        sizeBytes: 19_000_000_000,
        sources: [{ source: 'modelscope', repo: 'unsloth/Qwen4-35B-A3B-GGUF' }]
      }
    ]
    const payload = {
      ...VALID_PAYLOAD,
      models: [
        ...VALID_PAYLOAD.models,
        {
          id: 'qwen4-35b-a3b-ud-q4_k_m',
          capability: 'llm',
          name: 'Qwen4-35B-A3B',
          files: dynamicFiles
        }
      ]
    }

    const fetchFn = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify(payload), { status: 200, headers: { etag: '"v1-etag"' } }))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"v1-etag"' } }))

    const catalog = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: async () => CLOUD_CATALOG_URL_GITCODE,
      fetchFn,
      ttlMs: 60_000,
      now: () => currentTime
    })

    expect(catalog.getCachedOverrides(BASE_HOST).size).toBe(0)
    expect(catalog.getContentRevision()).toBe(0)
    expect(await catalog.maybeRefresh()).toBe(true)
    expect(catalog.getContentRevision()).toBe(1)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenNthCalledWith(
      1,
      CLOUD_CATALOG_URL_GITCODE,
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Accept: 'application/json',
          'Cache-Control': 'no-cache'
        })
      })
    )

    // Within TTL: does not re-fetch.
    currentTime += 30_000
    expect(await catalog.maybeRefresh()).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    // New instance picks up persisted file immediately and resolves matched profile overrides.
    const reloaded = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: async () => CLOUD_CATALOG_URL_GITCODE,
      fetchFn,
      ttlMs: 60_000,
      now: () => currentTime
    })
    const matchedOverrides = reloaded.getCachedOverrides(BASE_HOST)
    expect(matchedOverrides.get('qwen3.5-4b-q4_k_m')).toMatchObject({
      fit: 'recommended',
      priority: 1,
      contextSize: 16384
    })
    expect(matchedOverrides.get('qwen4-35b-a3b-ud-q4_k_m')).toMatchObject({
      fit: 'recommended',
      priority: 2,
      contextSize: 8192
    })
    expect(reloaded.getCachedEntry('qwen3.5-4b-q4_k_m')?.contextSize).toBe(16384)
    expect(reloaded.getDynamicModels(BASE_HOST).map((m) => m.id)).toEqual(['qwen4-35b-a3b-ud-q4_k_m'])

    // Unmatched host does not activate profile-scoped dynamic models.
    const unmatchedHost: CloudCatalogHostInfo = { ...BASE_HOST, cpu: 'Intel Celeron', gpu: null }
    expect(reloaded.getDynamicModels(unmatchedHost)).toEqual([])
    expect(reloaded.getDynamicModels().map((m) => m.id)).toEqual(['qwen4-35b-a3b-ud-q4_k_m'])

    // Past TTL: sends If-None-Match and extends TTL cleanly on 304 without bumping contentRevision.
    currentTime += 60_000
    expect(await reloaded.maybeRefresh()).toBe(true)
    expect(reloaded.getContentRevision()).toBe(0)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(fetchFn).toHaveBeenNthCalledWith(
      2,
      CLOUD_CATALOG_URL_GITCODE,
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          'If-None-Match': '"v1-etag"'
        })
      })
    )
    const persisted = JSON.parse(await readFile(cachePath, 'utf8'))
    expect(persisted.version).toBe('2026-12-15.1')
    expect(persisted.etag).toBe('"v1-etag"')
    expect(persisted.fetchedAt).toBe(currentTime)
  })

  it('coalesces concurrent refreshes and keeps valid disk cache on HTTP error, timeout, or corrupt file', async () => {
    const fetchFn = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify(VALID_PAYLOAD), { status: 200 }))
      .mockResolvedValueOnce(new Response('oops', { status: 503 }))
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))

    const catalog = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => CLOUD_CATALOG_URL_GITHUB,
      fetchFn,
      ttlMs: 1_000,
      now: () => currentTime
    })

    const [first, second] = await Promise.all([catalog.maybeRefresh(), catalog.maybeRefresh()])
    expect(first).toBe(true)
    expect(second).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    currentTime += 5_000
    expect(await catalog.maybeRefresh()).toBe(false)
    currentTime += 5_000
    expect(await catalog.maybeRefresh()).toBe(false)
    expect(catalog.getCachedOverrides(BASE_HOST).get('qwen3.5-4b-q4_k_m')?.fit).toBe('recommended')

    // Corrupt file on disk is ignored cleanly by a fresh instance.
    await writeFile(cachePath, '{not-json', 'utf8')
    const broken = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => '',
      now: () => currentTime
    })
    expect(broken.getCachedOverrides(BASE_HOST).size).toBe(0)
    expect(await broken.maybeRefresh()).toBe(false)
  })

  it('skips endpoint/region lookup while TTL is fresh and skips contentRevision bump on ETag-only 200 changes', async () => {
    const getEndpointUrl = vi.fn(async () => CLOUD_CATALOG_URL_GITHUB)
    const fetchFn = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify(VALID_PAYLOAD), { status: 200, headers: { etag: '"e1"' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(VALID_PAYLOAD), { status: 200, headers: { etag: '"e2"' } }))

    const catalog = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl,
      fetchFn,
      ttlMs: 60_000,
      now: () => currentTime
    })

    expect(await catalog.maybeRefresh()).toBe(true)
    expect(catalog.getContentRevision()).toBe(1)
    expect(getEndpointUrl).toHaveBeenCalledTimes(1)

    // Within TTL: does not resolve endpoint / trigger RegionService geolocation.
    currentTime += 10_000
    expect(await catalog.maybeRefresh()).toBe(false)
    expect(getEndpointUrl).toHaveBeenCalledTimes(1)

    // Past TTL with ETag-only 200 change: persists new ETag without bumping contentRevision.
    currentTime += 60_000
    expect(await catalog.maybeRefresh()).toBe(true)
    expect(getEndpointUrl).toHaveBeenCalledTimes(2)
    expect(catalog.getContentRevision()).toBe(1)
  })

  it('retains withdrawn dynamic models while installed on disk, prunes them on removal, and resolves profile contextSize via setHostInfo', async () => {
    const withdrawnModel = {
      id: 'withdrawn-model-q4_k_m',
      capability: 'llm',
      name: 'Withdrawn Model',
      files: [
        {
          relPath: 'Withdrawn.gguf',
          sha256: 'c'.repeat(64),
          sizeBytes: 2_000_000_000,
          sources: [{ source: 'huggingface', repo: 'unsloth/Withdrawn-GGUF' }]
        }
      ]
    }
    const v1 = {
      ...VALID_PAYLOAD,
      version: '2026-12-16.1',
      models: [...VALID_PAYLOAD.models, withdrawnModel]
    }
    const v2 = {
      ...VALID_PAYLOAD,
      version: '2026-12-16.2'
    }

    let installedOnDisk = true
    const fetchFn = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify(v1), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(v2), { status: 200 }))

    const catalog = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => CLOUD_CATALOG_URL_GITHUB,
      fetchFn,
      hasLocalFiles: (bundle) => installedOnDisk && bundle.id === 'withdrawn-model-q4_k_m',
      ttlMs: 1_000,
      now: () => currentTime
    })

    catalog.setHostInfo(BASE_HOST)
    await catalog.maybeRefresh()
    // Even without calling getCachedOverrides, setHostInfo resolves profile-overridden contextSize for chatSettings.
    expect(catalog.getCachedEntry('qwen3.5-4b-q4_k_m')?.contextSize).toBe(16384)
    expect(catalog.getDynamicBundle('withdrawn-model-q4_k_m')?.id).toBe('withdrawn-model-q4_k_m')

    // v2 drops withdrawn-model-q4_k_m, but local files are present -> retained on disk and across restarts.
    currentTime += 5_000
    await catalog.maybeRefresh()
    expect(catalog.getDynamicBundle('withdrawn-model-q4_k_m')?.id).toBe('withdrawn-model-q4_k_m')
    expect(catalog.getCachedEntry('qwen3.5-4b-q4_k_m')?.contextSize).toBe(16384)

    const restarted = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => '',
      now: () => currentTime
    })
    expect(restarted.getDynamicBundle('withdrawn-model-q4_k_m')?.id).toBe('withdrawn-model-q4_k_m')

    // Removing the local files allows pruneRetainedModel to clean up the withdrawn entry.
    installedOnDisk = false
    restarted.pruneRetainedModel('withdrawn-model-q4_k_m')
    expect(restarted.getDynamicBundle('withdrawn-model-q4_k_m')).toBeUndefined()
  })

  it('aborts cleanly without writing disk cache when AbortSignal cancels maybeRefresh', async () => {
    const ac = new AbortController()
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.signal).toBeDefined()
      ac.abort()
      return new Response(JSON.stringify(VALID_PAYLOAD), { status: 200 })
    })
    const catalog = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => CLOUD_CATALOG_URL_GITHUB,
      fetchFn,
      now: () => currentTime
    })

    expect(await catalog.maybeRefresh(ac.signal)).toBe(false)
    expect(catalog.getCachedOverrides(BASE_HOST).size).toBe(0)
  })
})

describe('checked-in cloudCatalog.json seed contract', () => {
  it('parses all models and officialProfiles cleanly and materializes every dynamic cloud model', () => {
    const seedPath = path.resolve(import.meta.dirname, '..', 'cloudCatalog.json')
    const raw = JSON.parse(readFileSync(seedPath, 'utf8'))
    const parsed = parseCloudCatalogResponse(raw)
    expect(parsed).not.toBeNull()
    expect(parsed!.models).toHaveLength(25)
    expect(parsed!.officialProfiles).toHaveLength(7)

    const dynamic = parsed!.models
      .map((entry) => materializeDynamicChatModel(entry))
      .filter((item): item is NonNullable<typeof item> => item !== null)
    expect(dynamic).toHaveLength(10)

    const minicpm5 = dynamic.find((item) => item.id === 'minicpm5-15b-a2.5b-q4_k_m')
    expect(minicpm5?.bundle.requires).toEqual(['llama-server'])

    const profileModelIds = parsed!.officialProfiles.flatMap((profile) => profile.models.map((m) => m.id))
    expect(profileModelIds.some((id) => id.startsWith('qwen4-'))).toBe(false)

    expect(
      matchOfficialProfile(
        {
          platform: 'win32',
          arch: 'x64',
          cpu: 'AMD Ryzen AI 9 365',
          gpu: 'AMD Radeon 880M',
          ramBytes: 32 * GIB,
          vramBytes: null
        },
        parsed!.officialProfiles
      )?.profileId
    ).toBe('amd-880m-32g')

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
        parsed!.officialProfiles
      )?.profileId
    ).toBe('apple-m5-ultra-256g')
  })
})
