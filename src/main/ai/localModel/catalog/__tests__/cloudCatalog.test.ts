import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type CloudCatalogRequest,
  LocalModelCloudCatalog,
  materializeDynamicChatModel,
  parseCloudCatalogResponse,
  resolveEffectiveChatFit
} from '../cloudCatalog'

const BASE_REQUEST: CloudCatalogRequest = {
  appVersion: '2.2.8',
  platform: 'darwin',
  arch: 'arm64',
  cpu: 'Apple M4',
  gpu: 'Apple M4',
  ramBytes: 34_359_738_368,
  vramBytes: 26_800_603_136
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
  ]
}

describe('parseCloudCatalogResponse', () => {
  it('accepts direct payloads, unwraps { code: 0, data }, rejects non-zero codes, and skips malformed entries', () => {
    const direct = parseCloudCatalogResponse(VALID_PAYLOAD)
    expect(direct?.version).toBe('2026-12-15.1')
    expect(direct?.models).toHaveLength(2)

    const wrapped = parseCloudCatalogResponse({ code: 0, message: 'ok', data: VALID_PAYLOAD })
    expect(wrapped?.models[0]).toMatchObject({ id: 'qwen3.5-4b-q4_k_m', fit: 'recommended', priority: 1 })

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

  it('fetches, persists atomically, reloads from disk, and respects TTL', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(VALID_PAYLOAD), { status: 200 }))
    const catalog = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => 'https://api.example.com/v1/local-models/catalog',
      fetchFn,
      ttlMs: 60_000,
      now: () => currentTime
    })

    expect(catalog.getCachedOverrides(BASE_REQUEST).size).toBe(0)
    expect(await catalog.maybeRefresh(BASE_REQUEST)).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn).toHaveBeenCalledWith(
      'https://api.example.com/v1/local-models/catalog',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify(BASE_REQUEST)
      })
    )

    // Within TTL: does not re-fetch.
    currentTime += 30_000
    expect(await catalog.maybeRefresh(BASE_REQUEST)).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    // New instance picks up persisted file immediately and honors existing TTL.
    const reloaded = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => 'https://api.example.com/v1/local-models/catalog',
      fetchFn,
      ttlMs: 60_000,
      now: () => currentTime
    })
    expect(reloaded.getCachedOverrides(BASE_REQUEST).get('qwen3.5-4b-q4_k_m')?.fit).toBe('recommended')
    expect(reloaded.getCachedEntry('qwen3.5-4b-q4_k_m')?.contextSize).toBe(65536)
    expect(await reloaded.maybeRefresh(BASE_REQUEST)).toBe(false)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    // Past TTL: re-fetches.
    currentTime += 60_000
    expect(await reloaded.maybeRefresh(BASE_REQUEST)).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(2)
    expect(JSON.parse(await readFile(cachePath, 'utf8')).version).toBe('2026-12-15.1')
  })

  it('invalidates cached overrides and re-fetches when static hardware fingerprint changes', async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(VALID_PAYLOAD), { status: 200 }))
    const catalog = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => 'https://api.example.com/v1/local-models/catalog',
      fetchFn,
      ttlMs: 60_000,
      now: () => currentTime
    })

    await catalog.maybeRefresh(BASE_REQUEST)
    const upgradedRam = { ...BASE_REQUEST, ramBytes: 68_719_476_736 }
    expect(catalog.getCachedOverrides(upgradedRam).size).toBe(0)
    expect(await catalog.maybeRefresh(upgradedRam)).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(2)
  })

  it('coalesces concurrent refreshes and keeps valid disk cache on HTTP error, timeout, or corrupt file', async () => {
    const fetchFn = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify(VALID_PAYLOAD), { status: 200 }))
      .mockResolvedValueOnce(new Response('oops', { status: 503 }))
      .mockRejectedValueOnce(new Error('ETIMEDOUT'))

    const catalog = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => 'https://api.example.com/v1/local-models/catalog',
      fetchFn,
      ttlMs: 1_000,
      now: () => currentTime
    })

    const [first, second] = await Promise.all([catalog.maybeRefresh(BASE_REQUEST), catalog.maybeRefresh(BASE_REQUEST)])
    expect(first).toBe(true)
    expect(second).toBe(true)
    expect(fetchFn).toHaveBeenCalledTimes(1)

    currentTime += 5_000
    expect(await catalog.maybeRefresh(BASE_REQUEST)).toBe(false)
    currentTime += 5_000
    expect(await catalog.maybeRefresh(BASE_REQUEST)).toBe(false)
    expect(catalog.getCachedOverrides(BASE_REQUEST).get('qwen3.5-4b-q4_k_m')?.fit).toBe('recommended')

    // Corrupt file on disk is ignored cleanly by a fresh instance.
    await writeFile(cachePath, '{not-json', 'utf8')
    const broken = new LocalModelCloudCatalog({
      getCachePath: () => cachePath,
      getEndpointUrl: () => '',
      now: () => currentTime
    })
    expect(broken.getCachedOverrides(BASE_REQUEST).size).toBe(0)
    expect(await broken.maybeRefresh(BASE_REQUEST)).toBe(false)
  })
})
