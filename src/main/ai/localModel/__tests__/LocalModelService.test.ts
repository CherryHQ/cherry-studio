import fs from 'node:fs'
import os from 'node:os'

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { LocalModelReleaseSchema } from '@cherrystudio/provider-registry'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import {
  DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK,
  LOCAL_MODEL_STATUS_CACHE_KEY,
  type LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'
import { localModelRequestSchemas } from '@shared/ipc/schemas/localModel'

import * as recommendations from '../capabilities/llm/recommendations'
import { LOCAL_MODEL_BUNDLES, materializeChatModel, type InstallState } from '../installation/modelBundles'
import { chatCandidates } from '../installation/modelResolution'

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
  localInstallationIds,
  getInstallation,
  getPendingInstallation,
  scanBundleFiles,
  chatDownloadSize,
  keptBundleBytes,
  isArtifactReady,
  removeArtifactIfUnused,
  sweepStaleDownloads
} = vi.hoisted(() => ({
  localInstallationIds: vi.fn((): string[] => []),
  getInstallation: vi.fn(),
  getPendingInstallation: vi.fn(),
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
    if (name === 'ProviderRegistryUpdaterService') return { onDidUpdate: () => ({ dispose: () => {} }) }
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
    getInstallation,
    getPendingInstallation,
    finishAttempt: vi.fn(),
    restoreInstallations: () => {},
    forgetInstallation: () => {},
    isCommitted: () => true,
    localInstallationIds,
    scanBundleFiles,
    chatDownloadSize,
    keptBundleBytes,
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
  localInstallationIds.mockReset()
  getInstallation.mockReset()
  getPendingInstallation.mockReset()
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
    expect(swept).toEqual(expect.arrayContaining([...Object.keys(LOCAL_MODEL_BUNDLES), 'qwen4-35b-a3b-ud-iq1_s']))
    expect(new Set(swept).size).toBe(swept.length)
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
  expect(
    models
      .filter((m) => m.task === 'llm')
      .filter(({ tunedFor }) => tunedFor)
      .map(({ id, tunedFor }) => [id, tunedFor])
  ).toEqual([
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

it('prefers cached cloud recommendations with OOM safety floor, falls back locally for unrated models', async () => {
  const cachedSpy = vi.spyOn(recommendations, 'recommendationsFor').mockReturnValueOnce(
    new Map([
      ['qwen3.5-9b-q4_k_m', { id: 'qwen3.5-9b-q4_k_m', fit: 'recommended', priority: 1, contextSize: 32_768 }],
      [
        // Weight (~102 GB) exceeds host memory unless running on a 128 GB+ machine; OOM guard overrides if smaller.
        'gpt-oss-20b-mxfp4',
        { id: 'gpt-oss-20b-mxfp4', fit: 'recommended', priority: 2 }
      ]
    ])
  )

  const { models } = await localModelService.listModels()

  expect(cachedSpy.mock.calls.at(-1)?.[0]).toEqual({
    platform: process.platform,
    arch: process.arch,
    cpu: expect.any(String),
    gpu: 'Test GPU',
    ramBytes: os.totalmem(),
    vramBytes: process.platform === 'darwin' ? 25_769_803_776 : null
  })

  const cloudNineB = models.find((m) => m.id === 'qwen3.5-9b-q4_k_m')
  expect(cloudNineB).toMatchObject({
    priority: 1,
    fitSource: 'cloud',
    memory: { fit: 'recommended', contextSize: 32_768 }
  })

  const unratedFourB = models.find((m) => m.id === 'qwen3.5-4b-q4_k_m')
  expect(unratedFourB).toMatchObject({ fitSource: 'local' })

  const twentyB = models.find((m) => m.id === 'gpt-oss-20b-mxfp4')
  const expectedTwentyBFit = 12_109_566_624 >= os.totalmem() ? 'not_recommended' : 'recommended'
  expect(twentyB).toMatchObject({ memory: { fit: expectedTwentyBFit } })
})

it('includes dynamic cloud GGUF models in listModels and resolves their bundle status', async ({ onTestFinished }) => {
  const dynamicId = 'qwen4-35b-a3b-ud-q4_k_m'
  const release = LocalModelReleaseSchema.parse({
    modelId: 'qwen4',
    format: 'gguf',
    group: 'Qwen',
    inputModalities: ['text'],
    contextWindow: 65536,
    id: dynamicId,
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
  })

  const snapshot = vi
    .spyOn(providerRegistryService, 'getLocalModels')
    .mockReturnValue({ version: 'test', models: [release], officialProfiles: [] })

  onTestFinished(() => snapshot.mockRestore())
  const { models } = await localModelService.listModels()
  const listed = models.find((m) => m.id === dynamicId)
  expect(listed).toMatchObject({
    id: dynamicId,
    task: 'llm',
    weightBytes: 19_000_000_000,
    priority: 1,
    fitSource: 'cloud',
    display: { vendor: 'Qwen', quant: 'UD-Q4_K_M' }
  })
  expect(localModelService.refreshStatus(dynamicId)).toEqual({ status: 'not_downloaded' })
})

it('refreshes idle cached BundleInstaller when a dynamic model bundle changes', async () => {
  const dynamicId = 'qwen4-35b-a3b-ud-q4_k_m'
  const mkRecord = (filename: string) =>
    materializeChatModel(
      LocalModelReleaseSchema.parse({
        modelId: 'qwen4',
        format: 'gguf',
        group: 'Qwen',
        inputModalities: ['text'],
        contextWindow: 65536,
        id: dynamicId,
        name: 'Qwen4',
        fit: 'recommended',
        files: [
          {
            relPath: filename,
            sha256: 'b'.repeat(64),
            sizeBytes: 1_000_000_000,
            sources: [{ source: 'huggingface', repo: 'unsloth/Qwen4-35B-A3B-GGUF' }]
          }
        ]
      })
    )

  const v1 = mkRecord('v1.gguf')
  const v2 = mkRecord('v2.gguf')
  let active = v1
  const bundleSpy = vi
    .spyOn(providerRegistryService, 'getLocalModels')
    .mockImplementation(() => ({ version: 'test', models: [active.bundle.release], officialProfiles: [] }))
  localModelService.refreshStatus(dynamicId)
  expect(scanBundleFiles).toHaveBeenLastCalledWith(v1.bundle)

  active = v2
  localModelService.refreshStatus(dynamicId)
  expect(scanBundleFiles).toHaveBeenLastCalledWith(v2.bundle)

  await expect(localModelService.remove(dynamicId)).resolves.toEqual({ removed: true })

  expect(fs.promises.rm).not.toHaveBeenCalled()
  bundleSpy.mockRestore()
})

it('lists independent releases and refreshes metadata only for matching weights and settings', async ({
  onTestFinished
}) => {
  const source = chatCandidates().get('lfm2.5-1.2b-q4_k_m')!.bundle.release
  const id = 'versioned-gguf'
  const release = { ...source, id, preset: false }
  const installed = materializeChatModel(release)
  const pending = materializeChatModel({ ...release, contextSize: 4096 })
  localInstallationIds.mockReturnValue([id])
  getInstallation.mockImplementation((key) => (key === id ? installed : undefined))
  getPendingInstallation.mockImplementation((key) => (key === id ? pending : undefined))
  const snapshot = vi.spyOn(providerRegistryService, 'getLocalModels')
  onTestFinished(() => snapshot.mockRestore())
  const list = async (models: (typeof release)[]) => {
    snapshot.mockReturnValue({ version: 'test', models, officialProfiles: [] })
    const output = localModelRequestSchemas['local_model.list'].output.parse(await localModelService.listModels())
    return output.models.find((model) => model.id === id)!
  }
  const renamed = { ...release, name: 'New label', priority: 5, repoLinks: ['new/repo'] }
  const same = await list([renamed])
  expect(same.display?.name).toBe(renamed.name)
  expect(same.priority).toBe(5)
  expect(same.versions?.installed?.releaseId).toMatch(/^[a-f0-9]{64}$/)
  expect(same.versions?.available).toEqual(same.versions?.installed)
  const changed = await list([{ ...renamed, sampling: { ...release.sampling, topK: 1 } }])
  expect(changed.display?.name).toEqual(release.name)
  expect(changed.priority).toBeUndefined()
  expect(changed.versions?.pending?.contextSize).toBe(4096)
  expect(
    new Set([
      changed.versions?.installed?.releaseId,
      changed.versions?.available?.releaseId,
      changed.versions?.pending?.releaseId
    ]).size
  ).toBe(3)
  const withdrawn = await list([])
  expect(withdrawn.versions?.available).toBeUndefined()
  expect(withdrawn.versions?.installed).toEqual(same.versions?.installed)
  expect(withdrawn.versions?.pending).toEqual(same.versions?.pending)
})

it('resumes a withdrawn download without using a committed release as a new download source', async () => {
  const source = chatCandidates().get('lfm2.5-1.2b-q4_k_m')!.bundle.release
  const id = 'withdrawn-gguf'
  const installed = materializeChatModel({ ...source, id })
  const pending = materializeChatModel({ ...source, id, engine: 'llama-server' })
  getInstallation.mockReturnValue(installed)
  const preference = vi.fn(async () => 'global-first' as const)
  await expect(localModelService.download(id, preference)).rejects.toThrow(/No downloadable/)
  expect(preference).not.toHaveBeenCalled()
  getPendingInstallation.mockReturnValue(pending)
  preference.mockImplementationOnce(() => new Promise(() => {}))
  const attempt = localModelService.download(id, preference)
  await vi.waitFor(() => expect(preference).toHaveBeenCalledOnce())
  await localModelService.cancel(id)
  await expect(attempt).resolves.toBe('cancelled')
  expect(scanBundleFiles).toHaveBeenCalledWith(pending.bundle)
  expect(scanBundleFiles).toHaveBeenLastCalledWith(installed.bundle)
})

it('passes dedicated GPU VRAM from readGpu when readLlamaGpuMemory is unavailable (Intel Arc Pro B60)', async () => {
  const accelMod = await import('../acquisition/llamaAcceleration')
  const readGpuSpy = vi.spyOn(accelMod, 'readGpu').mockResolvedValueOnce({
    name: 'Intel Arc Pro B60',
    vendor: 'intel',
    dedicatedVramBytes: 24 * 1024 ** 3
  })
  const cachedSpy = vi.spyOn(recommendations, 'recommendationsFor').mockReturnValueOnce(new Map())

  await localModelService.listModels()

  if (process.platform !== 'darwin') {
    expect(cachedSpy.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({ gpu: 'Intel Arc Pro B60', vramBytes: 24 * 1024 ** 3 })
    )
  } else {
    expect(cachedSpy.mock.calls.at(-1)?.[0]).toEqual(expect.objectContaining({ gpu: 'Intel Arc Pro B60' }))
  }
  readGpuSpy.mockRestore()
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
    const chat = DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK.llm
    const totalBytes = chatCandidates()
      .get(chat)!
      .bundle.files.reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0)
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
  it('answers for the task, not for a specific bundle', () => {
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
