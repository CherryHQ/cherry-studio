import fs from 'node:fs'
import os from 'node:os'

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY,
  LOCAL_MODEL_BUNDLE_IDS,
  LOCAL_MODEL_CLOUD_CATALOG_REVISION_CACHE_KEY,
  LOCAL_MODEL_STATUS_CACHE_KEY,
  type LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'

import { getModelBundle } from '../catalog/catalog'
import { localModelCloudCatalog, materializeDynamicChatModel } from '../catalog/cloudCatalog'
import type { InstallState } from '../catalog/types'

const EMBEDDING = 'qwen3-embedding-0.6b'
const OCR = 'pp-ocrv6-medium'
const ASR = 'funasr-nano-int8'

vi.mock('../acquisition/llamaAcceleration', () => ({
  detectLlamaAcceleration: async () => undefined,
  readLlamaGpuMemory: async () => undefined,
  readMetalWorkingSetBytes: async () => (process.platform === 'darwin' ? 25_769_803_776 : undefined),
  readGpu: async () => ({ name: 'Test GPU', vendor: 'amd' }),
  llamaBackendState: () => ({ usable: [], fellBackToCpu: false })
}))

vi.mock('../acquisition/npuDetection', () => ({ readNpuName: async () => 'Test NPU' }))

const {
  scanBundleFiles,
  chatDownloadSize,
  keptBundleBytes,
  isArtifactReady,
  removeArtifactIfUnused,
  sweepStaleDownloads
} = vi.hoisted(() => ({
  scanBundleFiles: vi.fn(),
  chatDownloadSize: vi.fn(),
  keptBundleBytes: vi.fn(() => 0),
  isArtifactReady: vi.fn(),
  removeArtifactIfUnused: vi.fn(),
  sweepStaleDownloads: vi.fn()
}))

const { terminateAsrRuntime, terminateOcrRuntime } = vi.hoisted(() => ({
  terminateAsrRuntime: vi.fn(async (after: () => Promise<unknown>) => after()),
  terminateOcrRuntime: vi.fn(async (after: () => Promise<unknown>) => after())
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGet = result.application.get.getMockImplementation()!
  result.application.get.mockImplementation((name: string) => {
    if (name === 'AsrInferenceService')
      return { removeModelThen: (_id: string, after: () => Promise<unknown>) => terminateAsrRuntime(after) }
    if (name === 'OcrInferenceService')
      return { removeModelThen: (_id: string, after: () => Promise<unknown>) => terminateOcrRuntime(after) }
    if (name === 'LlmInferenceService')
      return { removeModelThen: (_id: string, after: () => Promise<unknown>) => after() }
    return originalGet(name)
  })
  return result
})

vi.mock('@data/services/KnowledgeBaseService', () => ({
  knowledgeBaseService: { acquireEmbeddingModelRemovalGuard: vi.fn() }
}))

vi.mock('../installation/LocalModelStorageService', () => ({
  localModelStorageService: {
    scanBundleFiles,
    chatDownloadSize,
    keptBundleBytes,
    legacyChatDir: () => null,
    chatRuntimeDir: () => null,
    isArtifactReady,
    isArtifactSupported: () => true,
    isBundleSupported: () => true,
    removeArtifactIfUnused,
    sweepStaleDownloads,
    bundleInstallDir: () => '/install',
    bundleRootDir: () => '/install',
    pendingBundleFiles: () => [],
    reserveArtifacts: vi.fn(async () => () => {})
  }
}))

const { LocalModelService } = await import('../LocalModelService')
const localModelService = new LocalModelService()

const INSTALLED: InstallState = { status: 'installed' }
const ABSENT: InstallState = { status: 'not_installed' }

function onDisk(states: Partial<Record<string, InstallState>>): void {
  scanBundleFiles.mockImplementation((bundle: { id: string }) => states[bundle.id] ?? ABSENT)
}

beforeEach(() => {
  vi.clearAllMocks()
  MockMainCacheServiceUtils.resetMocks()
  MockMainPreferenceServiceUtils.resetMocks()
  isArtifactReady.mockReturnValue(true)
  removeArtifactIfUnused.mockResolvedValue(true)
  sweepStaleDownloads.mockResolvedValue(undefined)
  onDisk({})
  vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined)
})

describe('lifecycle', () => {
  it('sweeps every bundle on init and keeps going when one sweep fails', async () => {
    sweepStaleDownloads.mockRejectedValueOnce(new Error('EACCES'))

    await expect(localModelService._doInit()).resolves.toBeUndefined()

    const swept = sweepStaleDownloads.mock.calls.map((call) => call[0].id).sort()
    expect(swept).toEqual([...LOCAL_MODEL_BUNDLE_IDS].sort())
  })

  it('waits for all startup sweeps touching a shared runtime before starting a download', async () => {
    let releaseOcrSweep!: () => void
    sweepStaleDownloads.mockImplementation((bundle: { id: string }) => {
      if (bundle.id === OCR) {
        return new Promise<void>((resolve) => {
          releaseOcrSweep = resolve
        })
      }
      return Promise.resolve()
    })

    const init = localModelService._doInit()
    await vi.waitFor(() => expect(releaseOcrSweep).toBeDefined())

    let sourceResolved = false
    let releaseSource!: () => void
    const download = localModelService.download(EMBEDDING, () => {
      sourceResolved = true
      return new Promise((resolve) => {
        releaseSource = () => resolve('global-first')
      })
    })

    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sourceResolved).toBe(false)

    releaseOcrSweep()
    await init
    await vi.waitFor(() => expect(sourceResolved).toBe(true))

    await localModelService.cancel(EMBEDDING)
    releaseSource()
    await expect(download).resolves.toBe('cancelled')
  })

  it('cancels an in-flight download on stop instead of leaving it to die with the process', async () => {
    const download = localModelService.download(EMBEDDING, () => new Promise(() => {}))

    await localModelService._doStop()

    await expect(download).resolves.toBe('cancelled')
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[EMBEDDING]).toEqual({
      status: 'not_downloaded',
      percent: 0
    })
  })

  it('waits for an in-flight removal on stop so the bundle directory is not left half-deleted', async () => {
    onDisk({ [OCR]: INSTALLED })
    let finishRemoval!: () => void
    vi.mocked(fs.promises.rm).mockReturnValueOnce(new Promise<void>((resolve) => (finishRemoval = resolve)))
    const removal = localModelService.remove(OCR)

    let stopped = false
    const stop = localModelService._doStop().then(() => (stopped = true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stopped).toBe(false)

    finishRemoval()
    await stop
    await expect(removal).resolves.toEqual({ removed: true })
  })

  afterAll(async () => {
    await localModelService._doInit()
  })
})

it('counts all GGUF shards and the projector when reporting weight size for the settings cards', async () => {
  const { models } = await localModelService.listModels()
  expect(models.find(({ id }) => id === 'qwen3.8-flash-next-iq4_nl')?.weightBytes).toBe(102_048_909_152 + 616_703_104)
})

it('groups exactly the AMD-measured builds under AMD and leaves every other model ungrouped', async () => {
  const { models } = await localModelService.listModels()
  expect(models.filter(({ tunedFor }) => tunedFor).map(({ id, tunedFor }) => [id, tunedFor])).toEqual([
    ['qwen3.5-4b-q4_0', 'amd'],
    ['qwen3.5-9b-q4_0', 'amd'],
    ['qwen3.6-35b-a3b-iq4_xs', 'amd']
  ])
})

it('reports the machine the fit ratings were computed for, falling back to CPU without an accelerator', async () => {
  const { host } = await localModelService.listModels()
  expect(host.totalBytes).toBe(os.totalmem())
  expect(host.backend).toBe(process.platform === 'darwin' ? 'metal' : 'cpu')
  expect(host).toMatchObject({ gpu: 'Test GPU', gpuVendor: 'amd', npu: 'Test NPU' })
  // Exactly one engine is in use, and it is the backend the ratings were computed for.
  expect(host.engines.filter(({ status }) => status === 'active')).toEqual([
    { backend: host.backend, status: 'active' }
  ])
})

it('prefers cached cloud recommendations with OOM safety floor, falls back locally for unrated models, and triggers background refresh', async () => {
  const cachedSpy = vi.spyOn(localModelCloudCatalog, 'getCachedOverrides').mockReturnValueOnce(
    new Map([
      ['qwen3.5-9b-q4_k_m', { id: 'qwen3.5-9b-q4_k_m', fit: 'recommended', priority: 1, contextSize: 32_768 }],
      [
        // Weight (~102 GB) exceeds host memory unless running on a 128 GB+ machine; OOM guard overrides if smaller.
        'gpt-oss-20b-mxfp4',
        { id: 'gpt-oss-20b-mxfp4', fit: 'recommended', priority: 2 }
      ]
    ])
  )
  const refreshSpy = vi.spyOn(localModelCloudCatalog, 'maybeRefresh').mockResolvedValueOnce(false)

  const { models } = await localModelService.listModels()

  expect(cachedSpy).toHaveBeenCalledWith({
    platform: process.platform,
    arch: process.arch,
    cpu: expect.any(String),
    gpu: 'Test GPU',
    ramBytes: os.totalmem(),
    vramBytes: process.platform === 'darwin' ? 25_769_803_776 : null
  })
  expect(refreshSpy).toHaveBeenCalledWith(expect.any(AbortSignal))

  const cloudNineB = models.find((m) => m.id === 'qwen3.5-9b-q4_k_m')
  expect(cloudNineB).toMatchObject({
    priority: 1,
    fitSource: 'cloud',
    memory: { fit: 'recommended', contextSize: 32_768 }
  })

  const unratedFourB = models.find((m) => m.id === 'qwen3.5-4b-q4_k_m')
  expect(unratedFourB?.fitSource).toBe('local')

  const twentyB = models.find((m) => m.id === 'gpt-oss-20b-mxfp4')
  const expectedTwentyBFit = 12_109_566_624 >= os.totalmem() ? 'not_recommended' : 'recommended'
  expect(twentyB?.memory?.fit).toBe(expectedTwentyBFit)
})

it('includes dynamic cloud GGUF models in listModels and resolves their bundle status', async () => {
  const dynamicId = 'qwen4-35b-a3b-ud-q4_k_m'
  const dynamicRecord = materializeDynamicChatModel({
    id: dynamicId,
    capability: 'llm',
    name: { 'zh-CN': 'Qwen4 35B A3B', 'en-US': 'Qwen4 35B A3B' },
    vendor: 'Qwen',
    quant: 'UD-Q4_K_M',
    fit: 'recommended',
    priority: 1,
    contextSize: 65_536,
    files: [
      {
        relPath: 'Qwen4-35B-A3B-UD-Q4_K_M.gguf',
        sha256: 'a'.repeat(64),
        sizeBytes: 19_000_000_000,
        sources: [{ source: 'modelscope', repo: 'unsloth/Qwen4-35B-A3B-GGUF' }]
      }
    ]
  })!

  vi.spyOn(localModelCloudCatalog, 'getCachedOverrides').mockReturnValueOnce(
    new Map([[dynamicId, { id: dynamicId, fit: 'recommended', priority: 1, contextSize: 65_536 }]])
  )
  vi.spyOn(localModelCloudCatalog, 'getDynamicModels').mockReturnValue([dynamicRecord])
  vi.spyOn(localModelCloudCatalog, 'getDynamicBundle').mockImplementation((id) =>
    id === dynamicId ? dynamicRecord.bundle : undefined
  )
  vi.spyOn(localModelCloudCatalog, 'maybeRefresh').mockResolvedValueOnce(false)

  const { models } = await localModelService.listModels()
  const listed = models.find((m) => m.id === dynamicId)
  expect(listed).toMatchObject({
    id: dynamicId,
    capability: 'llm',
    weightBytes: 19_000_000_000,
    priority: 1,
    fitSource: 'cloud',
    display: { vendor: 'Qwen', quant: 'UD-Q4_K_M' }
  })
  expect(localModelService.refreshStatus(dynamicId)).toEqual({ status: 'not_downloaded' })
})

it('broadcasts shared cloud catalog revision idempotently and passes AbortSignal through shutdown', async () => {
  const revSpy = vi.spyOn(localModelCloudCatalog, 'getContentRevision').mockReturnValue(2)
  let capturedSignal: AbortSignal | undefined
  const refreshSpy = vi.spyOn(localModelCloudCatalog, 'maybeRefresh').mockImplementation(async (signal) => {
    capturedSignal = signal
    return true
  })

  await localModelService.listModels()
  await vi.waitFor(() =>
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_CLOUD_CATALOG_REVISION_CACHE_KEY)).toBe(2)
  )

  // Subsequent refresh with unchanged contentRevision (e.g. 304) leaves shared revision at 2.
  await localModelService.listModels()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(refreshSpy).toHaveBeenCalledTimes(2)
  expect(capturedSignal).toBeInstanceOf(AbortSignal)
  expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_CLOUD_CATALOG_REVISION_CACHE_KEY)).toBe(2)
  revSpy.mockRestore()
  refreshSpy.mockRestore()
})

it('refreshes idle cached BundleInstaller when a dynamic model bundle changes and prunes withdrawn models on removal', async () => {
  const dynamicId = 'qwen4-35b-a3b-ud-q4_k_m'
  const mkRecord = (filename: string) =>
    materializeDynamicChatModel({
      id: dynamicId,
      capability: 'llm',
      fit: 'recommended',
      files: [
        {
          relPath: filename,
          sha256: 'b'.repeat(64),
          sizeBytes: 1_000_000_000,
          sources: [{ source: 'huggingface', repo: 'unsloth/Qwen4-35B-A3B-GGUF' }]
        }
      ]
    })!

  const v1 = mkRecord('v1.gguf')
  const v2 = mkRecord('v2.gguf')
  let active = v1
  const bundleSpy = vi
    .spyOn(localModelCloudCatalog, 'getDynamicBundle')
    .mockImplementation((id) => (id === dynamicId ? active.bundle : undefined))
  const pruneSpy = vi.spyOn(localModelCloudCatalog, 'pruneRetainedModel').mockImplementation(() => {})

  localModelService.refreshStatus(dynamicId)
  expect(scanBundleFiles).toHaveBeenLastCalledWith(v1.bundle)

  active = v2
  localModelService.refreshStatus(dynamicId)
  expect(scanBundleFiles).toHaveBeenLastCalledWith(v2.bundle)

  await expect(localModelService.remove(dynamicId)).resolves.toEqual({ removed: true })
  expect(pruneSpy).toHaveBeenCalledWith(dynamicId)

  bundleSpy.mockRestore()
  pruneSpy.mockRestore()
})

it('passes dedicated GPU VRAM from readGpu when readLlamaGpuMemory is unavailable (Intel Arc Pro B60)', async () => {
  const accelMod = await import('../acquisition/llamaAcceleration')
  const readGpuSpy = vi.spyOn(accelMod, 'readGpu').mockResolvedValueOnce({
    name: 'Intel Arc Pro B60',
    vendor: 'intel',
    dedicatedVramBytes: 24 * 1024 ** 3
  })
  const cachedSpy = vi.spyOn(localModelCloudCatalog, 'getCachedOverrides').mockReturnValueOnce(new Map())
  const refreshSpy = vi.spyOn(localModelCloudCatalog, 'maybeRefresh').mockResolvedValueOnce(false)

  await localModelService.listModels()

  if (process.platform !== 'darwin') {
    expect(cachedSpy).toHaveBeenCalledWith(
      expect.objectContaining({ gpu: 'Intel Arc Pro B60', vramBytes: 24 * 1024 ** 3 })
    )
  } else {
    expect(cachedSpy).toHaveBeenCalledWith(expect.objectContaining({ gpu: 'Intel Arc Pro B60' }))
  }
  readGpuSpy.mockRestore()
  refreshSpy.mockRestore()
})

describe('status snapshots', () => {
  it('refreshes the shared snapshot from the files on disk', () => {
    onDisk({ [EMBEDDING]: INSTALLED })

    expect(localModelService.refreshStatus(EMBEDDING)).toEqual({ status: 'ready' })
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)).toEqual({
      [EMBEDDING]: { status: 'ready', percent: 100 }
    })
  })

  it('publishes the missing-runtime hint with the installed model files', () => {
    onDisk({ [OCR]: INSTALLED })
    isArtifactReady.mockReturnValue(false)

    expect(localModelService.refreshStatus(OCR)).toEqual({
      status: 'not_downloaded',
      hintCode: 'missing_shared_runtime'
    })
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[OCR]).toEqual({
      status: 'not_downloaded',
      percent: 0,
      hintCode: 'missing_shared_runtime'
    })
  })

  it('reports the chat model files a resumed download will skip', () => {
    const chat = DEFAULT_LOCAL_MODEL_BUNDLE_BY_CAPABILITY.llm
    const totalBytes = getModelBundle(chat).files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
    onDisk({ [chat]: { status: 'incomplete', missingFiles: ['projector.gguf'] } })
    chatDownloadSize.mockReturnValue({ weights: 1000, archives: 0, extracted: 0 })

    localModelService.refreshStatus(chat)

    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[chat]).toMatchObject({
      remainingDownloadBytes: 1000,
      keptBytes: totalBytes - 1000
    })
  })

  it('publishes keptBytes for non-chat bundles that have partial files on disk', () => {
    onDisk({ [OCR]: { status: 'incomplete', missingFiles: ['det.onnx'] } })
    keptBundleBytes.mockReturnValueOnce(52_000_000)

    localModelService.refreshStatus(OCR)

    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[OCR]).toMatchObject({
      status: 'error',
      errorCode: 'incomplete_cache',
      keptBytes: 52_000_000
    })
  })

  it('preserves other bundle snapshots when publishing one bundle', () => {
    const ocrSnapshot = { status: 'downloading', percent: 42 } satisfies LocalModelStatusSnapshot
    MockMainCacheServiceUtils.setSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY, { [OCR]: ocrSnapshot })

    localModelService.refreshStatus(EMBEDDING)

    const snapshots = MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)
    expect(snapshots?.[OCR]).toBe(ocrSnapshot)
    expect(snapshots?.[EMBEDDING]).toEqual({ status: 'not_downloaded', percent: 0 })
  })
})

describe('LocalModelService readiness', () => {
  it('answers for the capability, not for a specific bundle', () => {
    onDisk({ [OCR]: INSTALLED })

    expect(localModelService.isDefaultModelReady('ocr')).toBe(true)
    expect(localModelService.isDefaultModelReady('embedding')).toBe(false)
  })

  it('is false while the shared runtime the model needs is missing', () => {
    onDisk({ [OCR]: INSTALLED })
    isArtifactReady.mockReturnValue(false)

    expect(localModelService.isDefaultModelReady('ocr')).toBe(false)
  })
})

describe('shared artifact cleanup', () => {
  it('drops a runtime once no model has files on disk', async () => {
    await localModelService.remove(OCR)

    expect(removeArtifactIfUnused).toHaveBeenCalledWith('onnxruntime-node')
  })

  it('keeps a runtime another installed model still requires', async () => {
    onDisk({ [EMBEDDING]: INSTALLED })

    await localModelService.remove(OCR)

    expect(removeArtifactIfUnused).not.toHaveBeenCalledWith('onnxruntime-node')
  })

  it('preserves MLX for installed TTS when Qwen3 ASR is removed', async () => {
    onDisk({ 'qwen3-tts-0.6b-customvoice-8bit': INSTALLED })
    removeArtifactIfUnused.mockImplementation(async (id) => {
      if (id === 'mlx-node') throw new Error('Live TTS runtime would be deleted')
      return true
    })
    await expect(localModelService.remove('qwen3-asr-1.7b-8bit')).resolves.toEqual({ removed: true })
    expect(removeArtifactIfUnused.mock.calls.flat()).not.toContain('mlx-node')
    expect(localModelService.isModelReady('qwen3-tts-0.6b-customvoice-8bit')).toBe(true)
    expect(localModelService.isModelReady('qwen3-asr-1.7b-8bit')).toBe(false)
  })

  it('does not let a locked runtime turn cleanup into a failure', async () => {
    removeArtifactIfUnused.mockRejectedValueOnce(new Error('EBUSY'))

    await expect(localModelService.remove(OCR)).resolves.toEqual({ removed: true })
  })
})

describe('removing the OCR model', () => {
  const DEFAULT_KEY = 'feature.file_processing.default_image_to_text'

  it('clears an explicit local-paddleocr default', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(DEFAULT_KEY, 'local-paddleocr')

    await expect(localModelService.remove(OCR)).resolves.toEqual({ removed: true })

    expect(MockMainPreferenceServiceUtils.getPreferenceValue(DEFAULT_KEY)).toBeNull()
  })

  it('leaves a different default untouched', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(DEFAULT_KEY, 'system')

    await localModelService.remove(OCR)

    expect(MockMainPreferenceServiceUtils.getPreferenceValue(DEFAULT_KEY)).toBe('system')
  })

  it('releases the inference worker before deleting model files', async () => {
    await localModelService.remove(OCR)

    expect(terminateOcrRuntime).toHaveBeenCalledOnce()
    expect(vi.mocked(fs.promises.rm)).toHaveBeenCalledWith('/install', { recursive: true, force: true })
  })
})

describe('removing the ASR model', () => {
  it('releases the ASR process before deleting model files and its unused runtime', async () => {
    await localModelService.remove(ASR)

    expect(terminateAsrRuntime).toHaveBeenCalledOnce()
    expect(removeArtifactIfUnused).toHaveBeenCalledWith('sherpa-onnx')
  })
})
