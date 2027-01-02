import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterAll, beforeEach, describe, expect, it, type TestContext, vi } from 'vitest'

import { LocalModelReleaseSchema } from '@cherrystudio/provider-registry'
import { bundledLocalModels } from '@cherrystudio/provider-registry/data'
import { providerRegistryService } from '@data/services/ProviderRegistryService'
import {
  DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK,
  LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY,
  LOCAL_MODEL_STATUS_CACHE_KEY,
  type LocalModelStatusSnapshot
} from '@shared/data/presets/localModel'
import { localModelRequestSchemas } from '@shared/ipc/schemas/localModel'

import * as runtimeArtifacts from '../acquisition/runtimeArtifacts'
import type * as RuntimeStorageModule from '../acquisition/runtimeStorage'
import * as recommendations from '../capabilities/llm/recommendations'
import type * as BundleInstallerModule from '../installation/BundleInstaller'
import type * as StorageModule from '../installation/LocalModelStorageService'
import { LOCAL_MODEL_BUNDLES, materializeChatModel, type InstallState } from '../installation/modelBundles'
import { chatCandidates } from '../installation/modelResolution'
import type * as ResourcesModule from '../installation/modelResources'
import type * as RuntimeModule from '../installation/RuntimeArtifactManager'

const residentPlan = vi.hoisted(() => vi.fn())
const { installBundleMock, realInstallBundle, importArtifactMock } = vi.hoisted(() => ({
  installBundleMock: vi.fn(),
  realInstallBundle: { current: null as null | ((options: unknown) => Promise<unknown>) },
  importArtifactMock: vi.fn(async () => {})
}))
const EMBEDDING = 'qwen3-embedding-0.6b'
const OCR = 'pp-ocrv6-medium'
const ASR = 'funasr-nano-int8'

vi.mock('../acquisition/llamaAcceleration', () => ({
  detectLlamaAcceleration: async () => undefined,
  availableLlamaAccelerators: () => []
}))
vi.mock('../acquisition/gpuHardware', () => ({
  readMetalWorkingSetBytes: async () => (process.platform === 'darwin' ? 25_769_803_776 : undefined),
  readGpu: async () => ({ name: 'Test GPU', vendor: 'amd' })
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
  hasDriftedReceipt,
  sweepRuntime,
  installedArtifactVersion,
  installedArtifactDir,
  resolveOpenTarget,
  syncRuntimeVersion,
  removeArtifactIfUnused,
  restoreVerifiedFiles,
  sweepStaleDownloads
} = vi.hoisted(() => ({
  localInstallationIds: vi.fn((): string[] => []),
  getInstallation: vi.fn(),
  getPendingInstallation: vi.fn(),
  scanBundleFiles: vi.fn(),
  chatDownloadSize: vi.fn(),
  keptBundleBytes: vi.fn(() => 0),
  isArtifactReady: vi.fn(),
  hasDriftedReceipt: vi.fn((_id: string) => false),
  sweepRuntime: vi.fn(async (_id: string): Promise<'restored' | 'unchanged' | 'busy'> => 'unchanged'),
  installedArtifactVersion: vi.fn((_artifact: { id: string }): string | undefined => undefined),
  installedArtifactDir: vi.fn((_artifact: { id: string }): string | undefined => undefined),
  resolveOpenTarget: vi.fn((): { kind: 'dir' | 'file'; path: string } | null => null),
  syncRuntimeVersion: vi.fn(async () => {}),
  removeArtifactIfUnused: vi.fn(),
  restoreVerifiedFiles: vi.fn(async (_id: string, _signal: AbortSignal) => false),
  sweepStaleDownloads: vi.fn()
}))

const {
  syncLocalChatModels,
  notifyDataApiDataChange,
  chatRuntimeDir,
  realChatRuntimeDir,
  acquireRemovalGuard,
  terminateEmbeddingRuntime
} = vi.hoisted(() => ({
  syncLocalChatModels: vi.fn(() => true),
  notifyDataApiDataChange: vi.fn(),
  chatRuntimeDir: vi.fn(),
  realChatRuntimeDir: { current: null as null | typeof ResourcesModule.chatRuntimeDir },
  acquireRemovalGuard: vi.fn(),
  terminateEmbeddingRuntime: vi.fn(async (after: () => Promise<unknown>) => after())
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: { syncLocalChatModels, isLocalChatAvailable: vi.fn(() => false) }
}))
vi.mock('@data/dataApiDataChange', () => ({ notifyDataApiDataChange }))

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
    if (name === 'EmbeddingInferenceService')
      return { removeModelThen: (_id: string, after: () => Promise<unknown>) => terminateEmbeddingRuntime(after) }
    if (name === 'AsrInferenceService')
      return { removeModelThen: (_id: string, after: () => Promise<unknown>) => terminateAsrRuntime(after) }
    if (name === 'OcrInferenceService')
      return { removeModelThen: (_id: string, after: () => Promise<unknown>) => terminateOcrRuntime(after) }
    if (name === 'LlmInferenceService')
      return {
        getResidentPlan: residentPlan,
        removeModelThen: (_id: string, after: () => Promise<unknown>) => after(),
        replaceModelThen: (_id: string, _signal: AbortSignal, commit: () => Promise<void>) => commit()
      }
    return originalGet(name)
  })
  return result
})

vi.mock('@data/services/KnowledgeBaseService', () => ({
  knowledgeBaseService: { acquireEmbeddingModelRemovalGuard: acquireRemovalGuard }
}))

vi.mock('../installation/LocalModelStorageService', async (importOriginal) => {
  const { LocalModelStorageService } = await importOriginal<typeof StorageModule>()
  return {
    localModelStorageService: Object.assign(new LocalModelStorageService(), {
      getInstallation,
      getPendingInstallation,
      finishAttempt: vi.fn(),
      restoreInstallations: () => {},
      restoreVerifiedFiles,
      beginRelease: vi.fn(),
      commitRelease: vi.fn(),
      isCommitted: () => true,
      localInstallationIds,
      scanBundleFiles,
      keptBundleBytes,
      sweepStaleDownloads,
      resolveOpenTarget,
      syncRuntimeVersion,
      bundleInstallDir: () => '/install',
      bundleRootDir: () => '/install',
      pendingBundleFiles: () => []
    })
  }
})
vi.mock('../installation/modelResources', async (importOriginal) => {
  const actual = await importOriginal<typeof ResourcesModule>()
  realChatRuntimeDir.current = actual.chatRuntimeDir
  return {
    ...actual,
    chatDownloadSize,
    chatRuntimeDir
  }
})
vi.mock('../acquisition/runtimeStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof RuntimeStorageModule>()),
  installedArtifactVersion,
  installedArtifactDir,
  removeArtifact: ({ id }: { id: string }) => removeArtifactIfUnused(id)
}))
vi.mock('../installation/BundleInstaller', async (importOriginal) => {
  const actual = await importOriginal<typeof BundleInstallerModule>()
  realInstallBundle.current = actual.installBundle as (options: unknown) => Promise<unknown>
  return { ...actual, installBundle: (options: unknown) => installBundleMock(options) }
})

vi.mock('../installation/RuntimeArtifactManager', async (importOriginal) => {
  const { runtimeArtifactManager } = await importOriginal<typeof RuntimeModule>()
  return {
    runtimeArtifactManager: Object.assign(runtimeArtifactManager, {
      isSupported: () => true,
      isReady: isArtifactReady,
      hasDriftedReceipt,
      plan: () => [],
      sweep: sweepRuntime,
      import: importArtifactMock,
      reserve: vi.fn(async () => () => {})
    })
  }
})

const { LocalModelService } = await import('../LocalModelService')
const localModelService = new LocalModelService()

const INSTALLED: InstallState = { status: 'installed' }
const ABSENT: InstallState = { status: 'not_installed' }

function onDisk(states: Partial<Record<string, InstallState>>): void {
  scanBundleFiles.mockImplementation((bundle: { id: string }) => states[bundle.id] ?? ABSENT)
}

beforeEach(() => {
  vi.clearAllMocks()
  chatRuntimeDir.mockReset()
  chatDownloadSize.mockReset()
  localInstallationIds.mockReset()
  getInstallation.mockReset()
  installedArtifactVersion.mockReset()
  installedArtifactDir.mockReset()
  resolveOpenTarget.mockReset()
  getPendingInstallation.mockReset()
  MockMainCacheServiceUtils.resetMocks()
  MockMainPreferenceServiceUtils.resetMocks()
  isArtifactReady.mockReturnValue(true)
  hasDriftedReceipt.mockReset().mockReturnValue(false)
  sweepRuntime.mockReset().mockResolvedValue('unchanged')
  importArtifactMock.mockReset().mockResolvedValue(undefined)
  installBundleMock.mockReset().mockImplementation((options) => realInstallBundle.current?.(options))
  removeArtifactIfUnused.mockResolvedValue(true)
  sweepStaleDownloads.mockResolvedValue(undefined)
  onDisk({})
  vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined)
})

describe('lifecycle', () => {
  async function verifyingCopy() {
    class TestService extends LocalModelService {}
    const service = new TestService()
    const id = 'lfm2.5-1.2b-q4_k_m'
    const installed = chatCandidates().get(id)!
    localInstallationIds.mockReturnValue([id])
    getInstallation.mockImplementation((key) => (key === id ? installed : undefined))
    const verification = Promise.withResolvers<boolean>()
    restoreVerifiedFiles.mockReturnValueOnce(verification.promise)
    await service._doInit()
    await service._doAllReady()
    return { service, id, installed, verification }
  }

  it('finishes startup before hashing completes and publishes a verified copy when ready', async () => {
    const { service, id, installed, verification } = await verifyingCopy()
    expect(syncLocalChatModels).toHaveBeenLastCalledWith([])
    onDisk({ [id]: INSTALLED })
    chatRuntimeDir.mockReturnValue('/models/chat')
    verification.resolve(true)
    await vi.waitFor(() => expect(syncLocalChatModels).toHaveBeenLastCalledWith([installed.llmModel]))
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[id]).toMatchObject({
      status: 'ready'
    })
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY)).toBe(1)
    await service._doStop()
  })

  it('delays a same-model download until copied weights have been checked', async () => {
    const { service, id, verification } = await verifyingCopy()
    const source = vi.fn(() => new Promise<never>(() => {}))
    const download = service.download(id, source)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(source).not.toHaveBeenCalled()
    verification.resolve(false)
    await vi.waitFor(() => expect(source).toHaveBeenCalledOnce())
    await service._doStop()
    await expect(download).resolves.toBe('cancelled')
  })

  it('waits for copied model verification before removal without republishing the model', async () => {
    const { service, id, verification } = await verifyingCopy()
    const removal = service.remove(id)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fs.promises.rm).not.toHaveBeenCalledWith('/install', expect.anything())
    localInstallationIds.mockReturnValue([])
    verification.resolve(true)
    await expect(removal).resolves.toEqual({ removed: true })
    expect(fs.promises.rm).toHaveBeenCalledWith('/install', expect.anything())
    await service._doStop()
  })

  it.each([OCR, 'lfm2.5-1.2b-q4_k_m'])('waits for cache cleanup before starting a download for %s', async (id) => {
    class TestService extends LocalModelService {}
    const service = new TestService()
    const sweepStarted = Promise.withResolvers<void>()
    const sweep = Promise.withResolvers<void>()
    onDisk({ [id]: INSTALLED })
    sweepStaleDownloads.mockImplementation(async (bundle: { id: string }) => {
      if (bundle.id !== id) return
      sweepStarted.resolve()
      await sweep.promise
    })
    const cleanup = service.cleanCache()
    await sweepStarted.promise
    const source = vi.fn(async () => 'global-first' as const)
    const download = service.download(id, source)
    try {
      await new Promise((resolve) => setImmediate(resolve))
      expect(source).not.toHaveBeenCalled()
    } finally {
      sweep.resolve()
      await cleanup
      await download
    }
    expect(source).toHaveBeenCalledOnce()
    await expect(download).resolves.toBe('ready')
  })

  it.each(['stop', 'destroy'])('aborts copied model verification on %s and ignores late results', async (action) => {
    const { service, id, verification } = await verifyingCopy()
    const stop = action === 'stop' ? service._doStop() : service._doDestroy()
    expect(restoreVerifiedFiles.mock.calls[0]?.[1].aborted).toBe(true)
    verification.resolve(true)
    await stop
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[id]).toBeUndefined()
    if (action === 'stop') {
      restoreVerifiedFiles.mockResolvedValueOnce(true)
      onDisk({ [id]: INSTALLED })
      chatRuntimeDir.mockReturnValue('/models/chat')
      await service._doInit()
      await vi.waitFor(() =>
        expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[id]?.status).toBe('ready')
      )
      await service._doStop()
    }
  })

  it('sweeps every bundle on init and keeps going when one sweep fails', async () => {
    sweepStaleDownloads.mockRejectedValueOnce(new Error('EACCES'))

    await expect(localModelService._doInit()).resolves.toBeUndefined()

    const swept = sweepStaleDownloads.mock.calls.map((call) => call[0].id).sort()
    expect(swept).toEqual(expect.arrayContaining([...Object.keys(LOCAL_MODEL_BUNDLES), 'qwen3.6-35b-a3b-iq4_xs']))
    expect(new Set(swept).size).toBe(swept.length)
  })

  it('refreshes affected built-in models in one write and bumps catalog revision when startup sweep restores onnxruntime-node', async () => {
    class TestService extends LocalModelService {}
    const service = new TestService()
    const cacheService = (await import('@application')).application.get('CacheService')
    const setShared = vi.spyOn(cacheService, 'setShared')
    try {
      onDisk({ [EMBEDDING]: INSTALLED, [OCR]: INSTALLED })
      sweepRuntime.mockImplementation(async (id: string) => {
        if (id !== 'onnxruntime-node') return 'unchanged'
        isArtifactReady.mockReturnValue(true)
        return 'restored'
      })
      isArtifactReady.mockReturnValue(false)

      await service._doInit()

      expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[EMBEDDING]).toMatchObject({
        status: 'ready'
      })
      expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[OCR]).toMatchObject({
        status: 'ready'
      })
      expect(setShared.mock.calls.filter(([key]) => key === LOCAL_MODEL_STATUS_CACHE_KEY)).toHaveLength(1)
      expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY)).toBe(1)
      await service._doStop()
    } finally {
      setShared.mockRestore()
    }
  })

  it('clears a remembered runtime failure for every consumer when another model imports that runtime', async () => {
    class TestService extends LocalModelService {}
    const service = new TestService()
    await service._doInit()
    onDisk({ [EMBEDDING]: INSTALLED, [OCR]: INSTALLED })
    isArtifactReady.mockImplementation((id: string) => id !== 'onnxruntime-node')

    // OCR's download failed earlier because the shared runtime it needs was missing.
    installBundleMock.mockResolvedValueOnce({
      kind: 'failed',
      detail: { errorCode: 'download_failed' },
      error: new Error('missing shared runtime')
    })
    await expect(service.download(OCR, () => new Promise<never>(() => {}))).rejects.toThrow()
    expect(service.refreshStatus(OCR)).toMatchObject({ status: 'error', errorCode: 'download_failed' })

    // Importing that runtime through another model has to clear OCR's stale failure as well.
    importArtifactMock.mockImplementation(async () => {
      isArtifactReady.mockReturnValue(true)
    })
    await service.importRuntime(EMBEDDING, '/tmp/runtime')

    expect(importArtifactMock).toHaveBeenCalledWith('onnxruntime-node', '/tmp/runtime')
    expect(service.refreshStatus(OCR)).toMatchObject({ status: 'ready' })
    await service._doStop()
  })

  it('retries after busy sweep, stops retrying after unchanged sweep, and refreshes consumers on cleanCache restore', async () => {
    class TestService extends LocalModelService {}
    const service = new TestService()
    await service._doInit()
    onDisk({ [EMBEDDING]: INSTALLED, [OCR]: INSTALLED })
    isArtifactReady.mockImplementation((id: string) => id !== 'onnxruntime-node')
    hasDriftedReceipt.mockImplementation((id: string) => id === 'onnxruntime-node')

    // A busy skip must not poison attemptedRuntimeRecovery.
    sweepRuntime.mockReset().mockResolvedValueOnce('busy')
    service.getRuntimeInfo()
    await vi.waitFor(() => expect(sweepRuntime).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))

    // Once a real attempt returns unchanged, polling stops retrying.
    sweepRuntime.mockResolvedValueOnce('unchanged')
    service.refreshStatus(EMBEDDING)
    await vi.waitFor(() => expect(sweepRuntime).toHaveBeenCalledTimes(2))
    service.refreshStatus(EMBEDDING)
    service.getRuntimeInfo()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sweepRuntime).toHaveBeenCalledTimes(2)

    // When cleanCache() itself restores a runtime, affected consumers are refreshed and revision bumped.
    const revisionBefore = MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY) ?? 0
    sweepRuntime.mockReset().mockImplementation(async (id: string) => {
      if (id !== 'onnxruntime-node') return 'unchanged'
      isArtifactReady.mockReturnValue(true)
      return 'restored'
    })
    await service.cleanCache()
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[EMBEDDING]?.status).toBe(
      'ready'
    )
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[OCR]?.status).toBe('ready')
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_REGISTRY_REVISION_CACHE_KEY)).toBe(
      revisionBefore + 1
    )
    await service._doStop()
  })

  it('ignores late drifted-runtime recovery after stop', async () => {
    class TestService extends LocalModelService {}
    const service = new TestService()
    await service._doInit()
    onDisk({ [EMBEDDING]: INSTALLED, [OCR]: INSTALLED })
    isArtifactReady.mockImplementation((id: string) => id !== 'onnxruntime-node')
    hasDriftedReceipt.mockImplementation((id: string) => id === 'onnxruntime-node')
    const recovery = Promise.withResolvers<'restored' | 'unchanged' | 'busy'>()
    sweepRuntime
      .mockReset()
      .mockImplementation((id: string) => (id === 'onnxruntime-node' ? recovery.promise : Promise.resolve('unchanged')))

    service.getRuntimeInfo()
    const stop = service._doStop()
    recovery.resolve('restored')
    await stop
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[EMBEDDING]).toBeUndefined()
  })

  it('clears attemptedRuntimeRecovery on re-init so drifted recovery can run again', async () => {
    class TestService extends LocalModelService {}
    const service = new TestService()
    await service._doInit()
    onDisk({ [EMBEDDING]: INSTALLED, [OCR]: INSTALLED })
    isArtifactReady.mockImplementation((id: string) => id !== 'onnxruntime-node')
    hasDriftedReceipt.mockImplementation((id: string) => id === 'onnxruntime-node')
    sweepRuntime.mockReset().mockResolvedValue('unchanged')

    service.getRuntimeInfo()
    await vi.waitFor(() => expect(sweepRuntime).toHaveBeenCalledTimes(1))
    await service._doStop()

    sweepRuntime.mockReset().mockResolvedValue('unchanged')
    await service._doInit()
    sweepRuntime.mockReset().mockImplementation(async (id: string) => {
      if (id !== 'onnxruntime-node') return 'unchanged'
      isArtifactReady.mockReturnValue(true)
      return 'restored'
    })
    service.getRuntimeInfo()
    await vi.waitFor(() =>
      expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[EMBEDDING]?.status).toBe(
        'ready'
      )
    )
    expect(sweepRuntime).toHaveBeenCalledWith('onnxruntime-node')
    await service._doStop()
  })

  it('waits for its own model sweep before starting a download', async () => {
    let releaseEmbeddingSweep!: () => void
    sweepStaleDownloads.mockImplementation((bundle: { id: string }) => {
      if (bundle.id === EMBEDDING) {
        return new Promise<void>((resolve) => {
          releaseEmbeddingSweep = resolve
        })
      }
      return Promise.resolve()
    })

    const init = localModelService._doInit()
    await vi.waitFor(() => expect(releaseEmbeddingSweep).toBeDefined())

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

    releaseEmbeddingSweep()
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

it('exposes native bundle files and regional model sources through the catalog IPC schema', async () => {
  const { models } = localModelRequestSchemas['local_model.list'].output.parse(await localModelService.listModels())
  const builtins = models.filter((model) => model.task !== 'llm')
  expect(builtins.map((model) => model.task).sort()).toEqual([
    'asr',
    'asr',
    'embedding',
    'ocr',
    'redaction',
    'tts',
    'tts'
  ])
  for (const { display, weightBytes } of builtins) {
    expect(display?.engine).toBeTruthy()
    expect(display?.format).toBeTruthy()
    expect(display?.repository).toBeTruthy()
    expect(display?.files?.reduce((sum, file) => sum + file.sizeBytes, 0)).toBe(weightBytes)
  }
  for (const { display } of builtins.filter((model) => model.task !== 'redaction')) {
    expect(display?.modelScope?.repo).toBeTruthy()
  }

  // AstrLink Guard uses hf-mirror for regional downloads and has no ModelScope repository.
  const redaction = builtins.find((model) => model.task === 'redaction')
  expect(redaction?.id).toBe(DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK.redaction)
  expect(redaction?.display).toMatchObject({ engine: 'onnx-ner', repository: 'QuantumNous/astrlink-guard' })
  expect(redaction?.display?.modelScope).toBeUndefined()
  for (const { sources } of LOCAL_MODEL_BUNDLES[DEFAULT_LOCAL_MODEL_BUNDLE_BY_TASK.redaction].files) {
    const upstream = sources.find(({ source }) => source === 'huggingface')
    expect(upstream).toMatchObject({ repo: redaction?.display?.repository, revision: redaction?.display?.revision })
    expect(sources).toContainEqual({ ...upstream, source: 'hf-mirror' })
  }

  expect(builtins.find((model) => model.task === 'ocr')?.display?.repoLinks).toEqual([
    'PaddlePaddle/PP-OCRv6_medium_det_onnx',
    'PaddlePaddle/PP-OCRv6_medium_rec_onnx'
  ])
})

it('counts all GGUF shards and the projector when reporting weight size for the settings cards', async () => {
  const { models } = await localModelService.listModels()
  expect(models.find(({ id }) => id === 'qwen3.8-flash-next-iq4_nl')?.weightBytes).toBe(102_048_909_152 + 616_703_104)
})

it('groups vendor-specific builds under AMD and Apple', async () => {
  const { models } = await localModelService.listModels()
  expect(
    models
      .filter((m) => m.task === 'llm')
      .filter(({ tunedFor }) => tunedFor)
      .map(({ id, tunedFor }) => [id, tunedFor])
  ).toEqual([
    ['qwen3.5-4b-q4_0', 'amd'],
    ['qwen3.5-9b-q4_0', 'amd'],
    ['qwen3.6-35b-a3b-iq4_xs', 'amd'],
    ['qwen3.5-0.8b-mlx-4bit', 'apple']
  ])
})

it('reports only supported inference runtimes and checks installations independently of model status', ({
  onTestFinished
}) => {
  vi.stubGlobal('process', { ...process, platform: 'darwin', arch: 'arm64', getSystemVersion: () => '26.1' })
  onTestFinished(() => {
    vi.unstubAllGlobals()
  })
  isArtifactReady.mockImplementation((id) => id === 'sherpa-onnx')
  const info = localModelRequestSchemas['local_model.get_runtime_info'].output.parse(localModelService.getRuntimeInfo())
  expect(info.runtimes.filter((r) => r.installed)).toEqual([
    { id: 'sherpa-onnx', installed: true, version: expect.any(String) }
  ])
  expect(info.runtimes.some((r) => r.id === 'mlx-node')).toBe(false)
  vi.stubGlobal('process', { ...process, getSystemVersion: () => '26.2' })
  expect(localModelService.getRuntimeInfo().runtimes).toContainEqual({
    id: 'mlx-node',
    installed: false,
    version: expect.any(String)
  })
})

it('reports availableVersion and resolves folders for installed runtimes and models', () => {
  installedArtifactVersion.mockImplementation((artifact: { id: string }) =>
    artifact.id === 'sherpa-onnx' ? '0.0.1-old' : undefined
  )
  installedArtifactDir.mockImplementation((artifact: { id: string }) =>
    artifact.id === 'sherpa-onnx' ? '/runtimes/sherpa-onnx' : undefined
  )
  isArtifactReady.mockReturnValue(false)
  const info = localModelRequestSchemas['local_model.get_runtime_info'].output.parse(localModelService.getRuntimeInfo())
  const sherpa = info.runtimes.find((r) => r.id === 'sherpa-onnx')
  expect(sherpa).toMatchObject({
    id: 'sherpa-onnx',
    installed: true,
    version: '0.0.1-old',
    availableVersion: expect.any(String)
  })
  expect(localModelService.resolveRuntimeOpenDir('sherpa-onnx')).toBe('/runtimes/sherpa-onnx')
  expect(localModelService.resolveRuntimeOpenDir('llama-server')).toBeNull()

  resolveOpenTarget.mockReturnValueOnce({ kind: 'dir', path: '/models/embedding' })
  expect(localModelService.resolveModelOpenTarget(EMBEDDING)).toEqual({ kind: 'dir', path: '/models/embedding' })
  resolveOpenTarget.mockReturnValueOnce(null)
  expect(localModelService.resolveModelOpenTarget(EMBEDDING)).toBeNull()
})

it('reports the machine the fit ratings were computed for, falling back to CPU without an accelerator', async () => {
  const { host } = await localModelService.listModels()
  expect(host.totalBytes).toBe(os.totalmem())
  expect(host.backend).toBe(process.platform === 'darwin' ? 'metal' : 'cpu')
  expect(host).toMatchObject({
    platform: process.platform,
    arch: process.arch,
    gpu: 'Test GPU',
    gpuVendor: 'amd',
    npu: 'Test NPU'
  })
  expect(host.engines.filter(({ status }) => status === 'active')).toEqual([])
  expect(host.engines).toContainEqual({ backend: host.backend, status: 'available' })
})

async function stubRadeonHost(
  onTestFinished: TestContext['onTestFinished'],
  { gpuName, platform, total, free }: { gpuName: string; platform: string; total: number; free: number }
) {
  const gib = 1024 ** 3
  const acceleration = await import('../acquisition/llamaAcceleration')
  vi.stubGlobal('process', { ...process, platform, arch: 'x64', availableMemory: () => free * gib })
  const mocks = [
    vi.spyOn(os, 'totalmem').mockReturnValue(total * gib),
    vi.spyOn(acceleration, 'detectLlamaAcceleration').mockResolvedValue('vulkan'),
    vi.spyOn(acceleration, 'availableLlamaAccelerators').mockReturnValue(['vulkan']),
    vi
      .spyOn(await import('../acquisition/gpuHardware'), 'readGpu')
      .mockResolvedValue({ name: gpuName, vendor: 'amd', memory: { kind: 'shared' } })
  ]
  onTestFinished(() => {
    for (const mock of mocks) mock.mockRestore()
    vi.unstubAllGlobals()
  })
}

it.for([
  {
    gpuName: 'Strix [Radeon 880M / 890M]',
    platform: 'linux',
    total: 58,
    free: 36,
    expected: ['qwen3.6-35b-a3b-iq4_xs', 'qwen3.5-4b-ud-q4_k_xl', 'qwen3.5-9b-q4_0']
  },
  {
    gpuName: 'Radeon 880M',
    platform: 'win32',
    total: 31,
    free: 12,
    expected: ['qwen3.5-4b-ud-iq3_xxs', 'qwen3.5-9b-q4_0']
  }
])(
  'ranks only fitting desktop presets on $gpuName',
  async ({ gpuName, platform, total, free, expected }, { onTestFinished }) => {
    await stubRadeonHost(onTestFinished, { gpuName, platform, total, free })
    const { models } = await localModelService.listModels()
    const chatModels = models.filter((model) => model.task === 'llm')
    const choices = chatModels
      .filter((model) => model.memory?.fit === 'recommended')
      .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
    expect(choices.map((model) => model.id)).toEqual(expected)
    expect(choices.every((model) => model.memory?.backend === 'vulkan' && model.memory.contextSize === 32768)).toBe(
      true
    )
    if (total === 31)
      expect(chatModels.find((model) => model.id === 'gemma-4-12b-it-q4_k_m')?.memory?.fit).toBe('not_recommended')
  }
)

it('does not charge an already loaded model against its own remaining free memory', async ({ onTestFinished }) => {
  const id = 'qwen3.6-35b-a3b-iq4_xs'
  await stubRadeonHost(onTestFinished, { gpuName: 'Radeon 890M', platform: 'linux', total: 58, free: 1 })
  const { releaseId } = chatCandidates().get(id)!.bundle
  const memory = {
    mode: 'balanced',
    fit: 'recommended',
    slots: 4,
    contextSize: 32_768,
    backend: 'vulkan',
    bytes: 22 * 1024 ** 3,
    budgetBytes: 27 * 1024 ** 3
  }
  residentPlan.mockReturnValueOnce({ id, releaseId, memory })
  const running = await localModelService.listModels()
  expect(running.host.engines).toContainEqual({ backend: 'vulkan', status: 'active' })
  expect(running.models.find((model) => model.id === id)).toMatchObject({ priority: 1, memory: { fit: 'recommended' } })
  expect(running.models.filter((model) => model.task === 'llm').find((model) => model.id === id)?.memory).toMatchObject(
    {
      bytes: memory.bytes,
      slots: 4,
      backend: 'vulkan',
      budgetBytes: memory.budgetBytes
    }
  )
  for (const plan of [
    undefined,
    { id, releaseId: 'old', memory },
    { id, releaseId, memory: { ...memory, contextSize: 4096 } }
  ]) {
    residentPlan.mockReturnValueOnce(plan)
    const { models } = await localModelService.listModels()
    expect(models.filter((model) => model.task === 'llm').find((model) => model.id === id)?.memory?.fit).toBe(
      'not_recommended'
    )
  }
})

function stubMetalHost(onTestFinished: TestContext['onTestFinished'], totalGiB: number, freeGiB: number) {
  vi.stubGlobal('process', {
    ...process,
    platform: 'darwin',
    arch: 'arm64',
    availableMemory: () => freeGiB * 1024 ** 3
  })
  const total = vi.spyOn(os, 'totalmem').mockReturnValue(totalGiB * 1024 ** 3)
  onTestFinished(() => {
    total.mockRestore()
    vi.unstubAllGlobals()
  })
}

it('keeps cloud priorities within the current unified-memory budget', async ({ onTestFinished }) => {
  stubMetalHost(onTestFinished, 32, 15)
  const cachedSpy = vi.spyOn(recommendations, 'recommendationsFor')
  const snapshot = vi.spyOn(providerRegistryService, 'getLocalModels').mockReturnValue({
    ...bundledLocalModels,
    officialProfiles: [
      {
        profileId: 'test',
        match: { gpuPattern: 'Test GPU' },
        models: [
          { id: 'qwen3.5-9b-q4_k_m', fit: 'recommended', priority: 1, contextSize: 32_768 },
          { id: 'gpt-oss-20b-mxfp4', fit: 'recommended', priority: 2 }
        ]
      }
    ]
  })
  onTestFinished(() => {
    snapshot.mockRestore()
    cachedSpy.mockRestore()
  })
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
  expect(twentyB).not.toHaveProperty('priority')
  expect(twentyB).toMatchObject({ fitSource: 'local', memory: { fit: 'not_recommended' } })
})

it('assesses the same explicit context that the inference plan receives', async () => {
  const id = 'qwen3.5-4b-q4_k_m'
  const { getLocalChatSettings, setLocalChatSettings } = await import('../capabilities/llm/chatSettings')
  const { resolveChatPlan } = await import('../runtime/executionPlan')
  const { chatCandidates } = await import('../installation/modelResolution')
  const assess = async (contextSize: number) => {
    await setLocalChatSettings(id, { contextSize })
    const entry = (await localModelService.listModels()).models.find((m) => m.id === id)
    assert(entry?.task === 'llm')
    const plan = resolveChatPlan(chatCandidates().get(id)!.bundle, getLocalChatSettings(id).settings)
    expect(plan.runtime.maxContextSize).toBe(contextSize)
    expect(entry.memory.contextSize).toBe(plan.runtime.maxContextSize)
    return entry.memory.bytes!
  }
  expect(await assess(4096)).toBeLessThan(await assess(32768))
})

it('withholds priority from oversized weights and promotes runnable releases with an official cloud recommendation', async ({
  onTestFinished
}) => {
  vi.stubGlobal('process', { ...process, platform: 'linux', arch: 'x64', availableMemory: () => 12 * 1024 ** 3 })
  const total = vi.spyOn(os, 'totalmem').mockReturnValue(16 * 1024 ** 3)
  const snapshot = vi.spyOn(providerRegistryService, 'getLocalModels').mockReturnValue({
    ...bundledLocalModels,
    officialProfiles: [
      {
        profileId: 'test',
        match: { gpuPattern: 'Test GPU' },
        models: [
          { id: 'qwen3.8-flash-next-iq4_nl', fit: 'recommended', priority: 1, contextSize: 8192 },
          { id: 'qwen3.5-4b-q4_k_m', fit: 'recommended', priority: 2, contextSize: 16384 }
        ]
      }
    ]
  })
  onTestFinished(() => {
    total.mockRestore()
    snapshot.mockRestore()
    vi.unstubAllGlobals()
  })
  const { models } = await localModelService.listModels()
  const large = models.find((m) => m.id === 'qwen3.8-flash-next-iq4_nl')
  expect(large).toMatchObject({ fitSource: 'local', memory: { fit: 'not_recommended' } })
  expect(large).not.toHaveProperty('priority')
  expect(models.find((m) => m.id === 'qwen3.5-4b-q4_k_m')).toMatchObject({
    priority: 2,
    fitSource: 'cloud',
    memory: { fit: 'recommended', contextSize: 32768 }
  })
})

it('withdraws the MiniCPM5 recommendation while another app consumes unified memory', async ({ onTestFinished }) => {
  stubMetalHost(onTestFinished, 32, 6)
  const { models, host } = await localModelService.listModels()
  expect(host.availableBytes).toBe(6 * 1024 ** 3)
  expect(models.find(({ id }) => id === 'minicpm5-15b-a2.5b-q4_k_m')).toMatchObject({
    fitSource: 'local',
    memory: { fit: 'not_recommended' }
  })
})

it('withdraws Qwen4 entries from the bundled catalog until llama-server supports qwen4', async () => {
  const { models } = await localModelService.listModels()
  expect(models.filter(({ id }) => id.startsWith('qwen4-35b-a3b-'))).toEqual([])
})

it('excludes incompatible installed qwen4 GGUF from Work model registration while keeping supported models registered', async ({
  onTestFinished
}) => {
  const tmpDir = fs.mkdtempSync(os.tmpdir() + '/local-model-svc-compat-')
  const encodeString = (value: string) => {
    const bytes = Buffer.from(value, 'utf8')
    const len = Buffer.alloc(8)
    len.writeBigUInt64LE(BigInt(bytes.length), 0)
    return Buffer.concat([len, bytes])
  }
  const encodeStringKv = (key: string, value: string) => {
    const type = Buffer.alloc(4)
    type.writeUInt32LE(8, 0)
    return Buffer.concat([encodeString(key), type, encodeString(value)])
  }
  const buildGguf = (arch: string, pre: string) => {
    const header = Buffer.alloc(24)
    header.write('GGUF', 0, 'ascii')
    header.writeUInt32LE(3, 4)
    header.writeBigUInt64LE(0n, 8)
    header.writeBigUInt64LE(2n, 16)
    return Buffer.concat([
      header,
      encodeStringKv('general.architecture', arch),
      encodeStringKv('tokenizer.ggml.pre', pre)
    ])
  }
  const qwen4File = `${tmpDir}/qwen4.gguf`
  const qwen35File = `${tmpDir}/qwen35.gguf`
  const qwen38File = `${tmpDir}/qwen38.gguf`
  fs.writeFileSync(qwen4File, buildGguf('qwen4exp', 'qwen4'))
  fs.writeFileSync(qwen35File, buildGguf('qwen35', 'qwen35'))
  fs.writeFileSync(qwen38File, buildGguf('qwen4exp', 'qwen35'))

  const base = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
  const qwen4Record = materializeChatModel({
    ...base,
    id: 'qwen4-35b-a3b-ud-iq2_xs',
    files: [{ ...base.files[0], relPath: 'qwen4.gguf', sizeBytes: fs.statSync(qwen4File).size }]
  })
  const qwen35Record = materializeChatModel({
    ...base,
    id: 'qwen35-supported-test',
    files: [{ ...base.files[0], relPath: 'qwen35.gguf', sizeBytes: fs.statSync(qwen35File).size }]
  })
  const qwen38Record = materializeChatModel({
    ...base,
    id: 'qwen3.8-flash-next-iq4_nl',
    files: [{ ...base.files[0], relPath: 'qwen38.gguf', sizeBytes: fs.statSync(qwen38File).size }]
  })

  const { localModelStorageService } = await import('../installation/LocalModelStorageService')
  const filePathSpy = vi
    .spyOn(localModelStorageService, 'bundleFilePath')
    .mockImplementation((bundle) =>
      bundle.id === qwen4Record.id ? qwen4File : bundle.id === qwen38Record.id ? qwen38File : qwen35File
    )
  const installedDirSpy = vi.spyOn(localModelStorageService, 'resolveInstalledDir').mockReturnValue(tmpDir)
  localInstallationIds.mockReturnValue([qwen4Record.id, qwen35Record.id, qwen38Record.id])
  getInstallation.mockImplementation((id: string) =>
    id === qwen4Record.id
      ? qwen4Record
      : id === qwen35Record.id
        ? qwen35Record
        : id === qwen38Record.id
          ? qwen38Record
          : undefined
  )
  onDisk({ [qwen4Record.id]: INSTALLED, [qwen35Record.id]: INSTALLED, [qwen38Record.id]: INSTALLED })
  isArtifactReady.mockReturnValue(true)
  chatRuntimeDir.mockImplementation((bundle, needsVideo) => realChatRuntimeDir.current!(bundle, needsVideo))
  class TestService extends LocalModelService {}
  const service = new TestService()
  onTestFinished(async () => {
    installedDirSpy.mockRestore()
    filePathSpy.mockRestore()
    fs.rmSync(tmpDir, { recursive: true, force: true })
    await service._doStop()
  })

  await service._doInit()
  await service._doAllReady()
  expect(syncLocalChatModels).toHaveBeenLastCalledWith([qwen35Record.llmModel, qwen38Record.llmModel])
  expect(service.refreshStatus(qwen4Record.id)).toEqual({
    status: 'unsupported',
    hintCode: 'incompatible_runtime'
  })
  expect(service.refreshStatus(qwen35Record.id)).toEqual({ status: 'ready' })
  expect(service.refreshStatus(qwen38Record.id)).toEqual({ status: 'ready' })
})

it('blocks resuming a withdrawn Qwen4 pending download before network acquisition and allows removal', async () => {
  const base = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
  const qwen4Id = 'qwen4-35b-a3b-ud-iq2_xs'
  const iq2xsSha256 = '790e2aa968be66f52fd0a0c0d34d41f7f4c1695e63bdb6e72212027076a2b155'
  const pending = materializeChatModel({
    ...base,
    id: qwen4Id,
    files: [{ ...base.files[0], key: 'weights', relPath: 'qwen4.gguf', sha256: iq2xsSha256, sizeBytes: 20_000_000 }]
  })
  localInstallationIds.mockReturnValue([qwen4Id])
  getPendingInstallation.mockImplementation((id: string) => (id === qwen4Id ? pending : undefined))
  const preference = vi.fn(async () => 'global-first' as const)

  await expect(localModelService.download(qwen4Id, preference)).rejects.toMatchObject({
    code: 'incompatible_runtime'
  })
  expect(preference).not.toHaveBeenCalled()
  expect(localModelService.refreshStatus(qwen4Id)).toEqual({
    status: 'unsupported',
    hintCode: 'incompatible_runtime'
  })
  await expect(localModelService.remove(qwen4Id)).resolves.toEqual({ removed: true })
  expect(fs.promises.rm).toHaveBeenCalledOnce()
})

it('rejects download and publishes incompatible_runtime instead of ready when completed unknown-sha256 GGUF uses qwen4 pre-tokenizer', async ({
  onTestFinished
}) => {
  const tmpDir = fs.mkdtempSync(os.tmpdir() + '/local-model-svc-complete-qwen4-')
  const encodeString = (value: string) => {
    const bytes = Buffer.from(value, 'utf8')
    const len = Buffer.alloc(8)
    len.writeBigUInt64LE(BigInt(bytes.length), 0)
    return Buffer.concat([len, bytes])
  }
  const encodeStringKv = (key: string, value: string) => {
    const type = Buffer.alloc(4)
    type.writeUInt32LE(8, 0)
    return Buffer.concat([encodeString(key), type, encodeString(value)])
  }
  const header = Buffer.alloc(24)
  header.write('GGUF', 0, 'ascii')
  header.writeUInt32LE(3, 4)
  header.writeBigUInt64LE(0n, 8)
  header.writeBigUInt64LE(2n, 16)
  const qwen4Bytes = Buffer.concat([
    header,
    encodeStringKv('general.architecture', 'qwen4exp'),
    encodeStringKv('tokenizer.ggml.pre', 'qwen4')
  ])
  const qwen4File = `${tmpDir}/unknown-qwen4.gguf`
  const id = 'unknown-qwen4-complete-test'
  const base = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
  const record = materializeChatModel({
    ...base,
    id,
    files: [
      {
        ...base.files[0],
        key: 'weights',
        relPath: 'unknown-qwen4.gguf',
        sizeBytes: qwen4Bytes.length,
        sha256: 'e'.repeat(64)
      }
    ]
  })

  const snapshot = vi
    .spyOn(providerRegistryService, 'getLocalModels')
    .mockReturnValue({ version: 'test', models: [record.bundle.release], officialProfiles: [] })
  const { localModelStorageService } = await import('../installation/LocalModelStorageService')
  const filePathSpy = vi.spyOn(localModelStorageService, 'bundleFilePath').mockReturnValue(qwen4File)
  const installedDirSpy = vi.spyOn(localModelStorageService, 'resolveInstalledDir').mockReturnValue(tmpDir)
  const beginReleaseSpy = vi.spyOn(localModelStorageService, 'beginRelease').mockImplementation(async () => {
    fs.writeFileSync(qwen4File, qwen4Bytes)
    onDisk({ [id]: INSTALLED })
  })
  const commitReleaseSpy = vi.spyOn(localModelStorageService, 'commitRelease')
  commitReleaseSpy.mockClear()
  chatRuntimeDir.mockImplementation((bundle, needsVideo) => realChatRuntimeDir.current!(bundle, needsVideo))
  isArtifactReady.mockReturnValue(true)

  onTestFinished(() => {
    commitReleaseSpy.mockRestore()
    beginReleaseSpy.mockRestore()
    installedDirSpy.mockRestore()
    filePathSpy.mockRestore()
    snapshot.mockRestore()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  await expect(localModelService.download(id, async () => 'global-first')).rejects.toMatchObject({
    code: 'incompatible_runtime'
  })
  expect(commitReleaseSpy).not.toHaveBeenCalled()
  expect(syncLocalChatModels).toHaveBeenLastCalledWith([])
  expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[id]).toEqual({
    status: 'unsupported',
    hintCode: 'incompatible_runtime',
    percent: 0
  })
})

it('includes dynamic cloud GGUF models in listModels and resolves their bundle status', async ({ onTestFinished }) => {
  stubMetalHost(onTestFinished, 96, 64)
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
    memory: { fit: 'recommended' },
    display: { vendor: 'Qwen', quant: 'UD-Q4_K_M' }
  })
  expect(localModelService.refreshStatus(dynamicId)).toEqual({ status: 'not_downloaded' })
})

it('reads the new candidate when a dynamic model changes while idle', async () => {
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
  stubMetalHost(onTestFinished, 32, 15)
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
  const renamed = { ...release, name: 'New label', fit: 'recommended' as const, priority: 5, repoLinks: ['new/repo'] }
  const same = await list([renamed])
  expect(same.display).toMatchObject({
    name: renamed.name,
    modelId: release.modelId,
    format: release.format,
    files: release.files.map(({ relPath, sizeBytes }) => ({ relPath, sizeBytes }))
  })
  expect(same.priority).toBe(5)
  expect(same.versions?.installed?.releaseId).toMatch(/^[a-f0-9]{64}$/)
  expect(same.versions?.available).toEqual(same.versions?.installed)
  const withoutTools = await list([{ ...renamed, functionCall: false }])
  expect(withoutTools.versions?.installed?.capabilities).toEqual(['function-call'])
  expect(withoutTools.versions?.available?.capabilities).toEqual([])
  expect(withoutTools.versions?.available?.releaseId).not.toBe(withoutTools.versions?.installed?.releaseId)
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
  const installed = materializeChatModel(
    LocalModelReleaseSchema.parse({
      ...source,
      id,
      files: source.files.map((file) => ({ ...file, sha256: 'a'.repeat(64) }))
    })
  )
  const pending = materializeChatModel(LocalModelReleaseSchema.parse({ ...source, id, engine: 'llama-server' }))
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

it('retains hardware recommendations before the accelerator has downloaded', async () => {
  const acceleration = await import('../acquisition/llamaAcceleration')
  const platform = process.platform
  Object.defineProperty(process, 'platform', { value: 'linux' })
  const detected = vi.spyOn(acceleration, 'detectLlamaAcceleration').mockResolvedValue('cuda')
  const available = vi.spyOn(acceleration, 'availableLlamaAccelerators').mockReturnValue(['cuda'])
  try {
    expect((await localModelService.listModels()).host).toMatchObject({ backend: 'cuda', fellBackToCpu: false })
  } finally {
    available.mockRestore()
    detected.mockRestore()
    Object.defineProperty(process, 'platform', { value: platform })
  }
})

it('publishes all catalog statuses in one shared cache write', async () => {
  const before = MockMainCacheServiceUtils.getMockCallCounts().setShared
  const { models } = await localModelService.listModels()
  const statuses = MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)
  expect(models.length).toBeGreaterThan(1)
  expect(models.every(({ id }) => statuses?.[id]?.status)).toBe(true)
  expect(MockMainCacheServiceUtils.getMockCallCounts().setShared - before).toBe(1)
})

it('keeps shared GPU memory out of the dedicated VRAM display and preserves a zero free reading', async ({
  onTestFinished
}) => {
  const acceleration = await import('../acquisition/gpuHardware')
  vi.stubGlobal('process', { ...process, platform: 'win32', arch: 'x64' })
  const gpu = vi
    .spyOn(acceleration, 'readGpu')
    .mockResolvedValue({ name: 'Test GPU', memory: { kind: 'dedicated', totalBytes: 4096 } })
  onTestFinished(() => {
    gpu.mockRestore()
    vi.unstubAllGlobals()
  })
  gpu.mockResolvedValueOnce({ name: 'Test GPU', memory: { kind: 'shared' } })
  expect((await localModelService.listModels()).host.vram).toBeUndefined()
  gpu.mockResolvedValueOnce({ name: 'Test GPU', memory: { kind: 'dedicated', totalBytes: 8192, freeBytes: 0 } })
  expect((await localModelService.listModels()).host.vram).toEqual({ totalBytes: 8192, freeBytes: 0 })
  expect((await localModelService.listModels()).host.vram).toEqual({ totalBytes: 4096 })
})

it('passes capacity from the selected GPU without a llama accelerator (Intel Arc Pro B60)', async () => {
  const accelMod = await import('../acquisition/gpuHardware')
  const readGpuSpy = vi.spyOn(accelMod, 'readGpu').mockResolvedValueOnce({
    name: 'Intel Arc Pro B60',
    vendor: 'intel',
    memory: { kind: 'dedicated', totalBytes: 24 * 1024 ** 3 }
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

describe('installation coordination', () => {
  it('publishes runnable chat models on startup and invalidates list and detail on removal', async () => {
    const id = 'lfm2.5-1.2b-q4_k_m'
    const installed = chatCandidates().get(id)!
    localInstallationIds.mockReturnValue([id])
    getInstallation.mockImplementation((key) => (key === id ? installed : undefined))
    chatRuntimeDir.mockImplementation((bundle) => (bundle.id === id ? '/models/chat' : null))
    await localModelService._doAllReady()
    expect(syncLocalChatModels).toHaveBeenLastCalledWith([installed.llmModel])
    localInstallationIds.mockReturnValue([])
    notifyDataApiDataChange.mockClear()
    await localModelService.remove(id)
    expect(syncLocalChatModels).toHaveBeenLastCalledWith([])
    expect(notifyDataApiDataChange).toHaveBeenCalledWith([
      { endpoint: '/models', kind: 'membership' },
      { endpoint: '/models/:uniqueModelId*' }
    ])
  })

  it('withdraws and restores registration when the shared runtime changes during refresh', async () => {
    const { modelService } = await import('@data/services/ModelService')
    const id = 'lfm2.5-1.2b-q4_k_m'
    const installed = chatCandidates().get(id)!
    localInstallationIds.mockReturnValue([id])
    getInstallation.mockReturnValue(installed)
    vi.mocked(modelService.isLocalChatAvailable).mockReturnValueOnce(true)
    chatRuntimeDir.mockReturnValue(null)
    localModelService.refreshStatus(id)
    expect(syncLocalChatModels).toHaveBeenLastCalledWith([])

    chatRuntimeDir.mockReturnValue('/models/chat')
    localModelService.refreshStatus(id)
    expect(syncLocalChatModels).toHaveBeenLastCalledWith([installed.llmModel])
  })

  it('preserves a completed installation when registration fails', async () => {
    const id = 'lfm2.5-1.2b-q4_k_m'
    onDisk({ [id]: INSTALLED })
    const installed = chatCandidates().get(id)!
    localInstallationIds.mockReturnValue([id])
    getInstallation.mockReturnValue(installed)
    chatRuntimeDir.mockReturnValue('/models/chat')
    syncLocalChatModels.mockImplementationOnce(() => {
      throw new Error('database is locked')
    })
    await expect(localModelService.download(id, async () => 'global-first')).resolves.toBe('ready')
    expect(syncLocalChatModels).toHaveBeenCalledOnce()
    localModelService.refreshStatus(id)
    expect(syncLocalChatModels).toHaveBeenCalledTimes(2)
    expect(syncLocalChatModels).toHaveBeenLastCalledWith([installed.llmModel])
    expect(localModelService.isModelReady(id)).toBe(true)
  })

  it.for(['cancel', 'fail'])(
    'keeps installed weights usable after GPU repair %s',
    async (action, { onTestFinished }) => {
      const id = 'lfm2.5-1.2b-q4_k_m'
      const installed = chatCandidates().get(id)!
      getInstallation.mockImplementation((key) => (key === id ? installed : undefined))
      onDisk({ [id]: INSTALLED })
      const { runtimeArtifactManager } = await import('../installation/RuntimeArtifactManager')
      const { getRuntimeRelease, getSharedArtifact } = await import('../acquisition/runtimeArtifacts')
      const artifact = getSharedArtifact('llama-server')
      const archive = getRuntimeRelease(artifact)!.base
      const plan = vi
        .spyOn(runtimeArtifactManager, 'plan')
        .mockReturnValue([{ artifact, steps: [{ archive, required: false }] }])
      onTestFinished(() => {
        plan.mockRestore()
      })
      const attempt = localModelService.download(
        id,
        async () => {
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
        },
        { repairAccelerator: true }
      )
      if (action === 'cancel') {
        await localModelService.cancel(id)
        await expect(attempt).resolves.toBe('cancelled')
      } else {
        await expect(attempt).rejects.toThrow('disk full')
        expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[id]?.errorCode).toBe(
          'insufficient_disk'
        )
      }
      expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[id]).toMatchObject({
        status: 'ready',
        percent: 100,
        missingAccelerator: true
      })
      expect(localModelService.isModelReady(id)).toBe(true)
      expect(localModelService.refreshStatus(id)).toEqual({ status: 'ready', missingAccelerator: true })
    }
  )

  it('shares cancellation across callers and clears the interruption after removal', async () => {
    const preference = vi.fn(() => new Promise<never>(() => {}))
    const first = localModelService.download(OCR, preference)
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[OCR]).toEqual({
      status: 'downloading',
      percent: 0,
      stage: 'preparing'
    })
    await vi.waitFor(() => expect(preference).toHaveBeenCalledOnce())
    await localModelService.listModels()
    expect(MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[OCR]).toMatchObject({
      status: 'downloading',
      stage: 'preparing'
    })
    const joined = localModelService.download(OCR, preference)
    onDisk({ [OCR]: { status: 'incomplete', missingFiles: ['det.onnx'] } })
    await localModelService.cancel(OCR)
    await expect(Promise.all([first, joined])).resolves.toEqual(['cancelled', 'cancelled'])
    expect(preference).toHaveBeenCalledOnce()
    expect(localModelService.refreshStatus(OCR)).toEqual({ status: 'not_downloaded' })
    await localModelService.remove(OCR)
    expect(localModelService.refreshStatus(OCR)).toEqual({ status: 'error', errorCode: 'incomplete_cache' })
  })

  it('leaves a referenced embedding model and its download alone', async () => {
    const preference = vi.fn(() => new Promise<never>(() => {}))
    const download = localModelService.download(EMBEDDING, preference)
    await vi.waitFor(() => expect(preference).toHaveBeenCalledOnce())
    await expect(localModelService.remove(EMBEDDING)).resolves.toEqual({ removed: false })
    expect(terminateEmbeddingRuntime).not.toHaveBeenCalled()
    expect(fs.promises.rm).not.toHaveBeenCalled()
    expect(localModelService.refreshStatus(EMBEDDING).status).toBe('downloading')
    await localModelService.cancel(EMBEDDING)
    await expect(download).resolves.toBe('cancelled')
  })

  it.each(['failed', 'cancelled'])('waits for cleanup before retrying a %s attempt', async (kind) => {
    let finish!: () => void
    removeArtifactIfUnused.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const first = localModelService.download(OCR, async () => {
      throw new Error('source unavailable')
    })
    const cancellation = kind === 'cancelled' ? localModelService.cancel(OCR) : undefined
    await vi.waitFor(() => expect(finish).toBeDefined())
    const preference = vi.fn(async () => 'global-first' as const)
    const refreshed = localModelService.refreshStatus(OCR)
    const retry = localModelService.download(OCR, preference)
    expect(preference).not.toHaveBeenCalled()
    const cached = MockMainCacheServiceUtils.getSharedCacheValue(LOCAL_MODEL_STATUS_CACHE_KEY)?.[OCR]
    finish()
    if (kind === 'failed') await expect(first).rejects.toThrow('source unavailable')
    else await expect(first).resolves.toBe('cancelled')
    await cancellation
    onDisk({ [OCR]: INSTALLED })
    await expect(retry).resolves.toBe('ready')
    expect(refreshed.status).toBe('downloading')
    expect(cached?.status).toBe('downloading')
    expect(preference).toHaveBeenCalledOnce()
  })

  it.each(['stop', 'remove'])('rechecks a queued retry when %s begins during cleanup', async (action) => {
    const service = localModelService

    let finish!: () => void
    removeArtifactIfUnused.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve
        })
    )
    const first = service.download(OCR, () => new Promise(() => {}))
    const cancellation = service.cancel(OCR)
    await vi.waitFor(() => expect(finish).toBeDefined())
    const preference = vi.fn(async () => 'global-first' as const)
    const retry = service.download(OCR, preference)
    const operation = action === 'stop' ? service._doStop() : service.remove(OCR)
    finish()
    if (action === 'stop') await expect(retry).resolves.toBe('cancelled')
    else await expect(retry).rejects.toThrow(/being removed/)
    await Promise.all([first, cancellation, operation])
    if (action === 'stop') await service._doInit()
    expect(preference).not.toHaveBeenCalled()
  })

  it('drains the download and holds the guard through one shared removal', async () => {
    const release = vi.fn()
    acquireRemovalGuard.mockReturnValueOnce(release)
    let finish!: () => void
    vi.mocked(fs.promises.rm).mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve
      })
    )
    const download = localModelService.download(EMBEDDING, () => new Promise(() => {}))
    const first = localModelService.remove(EMBEDDING)
    const second = localModelService.remove(EMBEDDING)
    await expect(download).resolves.toBe('cancelled')
    await vi.waitFor(() => expect(fs.promises.rm).toHaveBeenCalledOnce())
    expect(terminateEmbeddingRuntime).toHaveBeenCalledBefore(vi.mocked(fs.promises.rm))
    expect(release).not.toHaveBeenCalled()
    await expect(localModelService.download(EMBEDDING, async () => 'global-first')).rejects.toThrow(/being removed/)
    finish()
    await expect(Promise.all([first, second])).resolves.toEqual([{ removed: true }, { removed: true }])
    expect(release).toHaveBeenCalledOnce()
    expect(acquireRemovalGuard).toHaveBeenCalledOnce()
  })

  it('releases the embedding guard after a failed deletion without collecting its runtime', async () => {
    const release = vi.fn()
    acquireRemovalGuard.mockReturnValueOnce(release)
    vi.mocked(fs.promises.rm).mockRejectedValueOnce(new Error('disk busy'))
    await expect(localModelService.remove(EMBEDDING)).rejects.toThrow('disk busy')
    expect(release).toHaveBeenCalledOnce()
    expect(removeArtifactIfUnused).not.toHaveBeenCalled()
  })

  it('registers the pinned release once when concurrent callers finish after a registry update', async ({
    onTestFinished
  }) => {
    const source = chatCandidates().get('lfm2.5-1.2b-q4_k_m')!.bundle.release
    const id = 'pinned-chat'
    const release = { ...source, id, name: 'Installed' }
    const snapshot = vi
      .spyOn(providerRegistryService, 'getLocalModels')
      .mockReturnValue({ version: 'one', models: [release], officialProfiles: [] })
    onTestFinished(() => snapshot.mockRestore())
    onDisk({ [id]: INSTALLED })
    const other = chatCandidates().get('lfm2.5-1.2b-q4_k_m')!
    localInstallationIds.mockReturnValue([id, other.id])
    getInstallation.mockImplementation((key) => (key === id ? materializeChatModel(release) : other))
    chatRuntimeDir.mockReturnValue('/models/chat')
    const preference = vi.fn(async () => {
      snapshot.mockReturnValue({
        version: 'two',
        models: [{ ...release, name: 'Replacement', contextSize: 4096 }],
        officialProfiles: []
      })
      return 'global-first' as const
    })
    await expect(
      Promise.all([localModelService.download(id, preference), localModelService.download(id, preference)])
    ).resolves.toEqual(['ready', 'ready'])
    expect(preference).toHaveBeenCalledOnce()
    expect(syncLocalChatModels).toHaveBeenCalledOnce()
    expect(syncLocalChatModels).toHaveBeenCalledWith([
      expect.objectContaining({ bundleId: id, name: 'Installed' }),
      other.llmModel
    ])
  })
})

describe('shared artifact cleanup', () => {
  it('offers a runtime patch once and keeps a distinct model update when weights change', async ({
    onTestFinished
  }) => {
    const release = bundledLocalModels.engineModels![0]
    const { id, runtime, engine } = release
    const platform = vi.spyOn(runtimeArtifacts, 'currentPlatformKey').mockReturnValue(runtime.target)
    const catalog = vi.spyOn(providerRegistryService, 'getLocalModels')
    const feed = vi.spyOn(providerRegistryService, 'getLocalRuntimes')
    onTestFinished(() => {
      platform.mockRestore()
      catalog.mockRestore()
      feed.mockRestore()
    })
    const archive = (version: string, sha256: string) => ({
      ...runtime,
      version,
      sha256,
      url: runtime.url.replace(runtime.version, version)
    })
    const original = archive('1.0.0', 'a'.repeat(64))
    const patch = archive('1.0.1', 'b'.repeat(64))
    const installed = materializeChatModel({ ...release, runtime: original })
    getInstallation.mockImplementation((key) => (key === id ? installed : undefined))
    localInstallationIds.mockReturnValue([id])
    onDisk({ [id]: INSTALLED })
    chatDownloadSize.mockReturnValue({ weights: 100, archives: 200, extracted: 8000 })
    feed.mockReturnValue({ version: 'patch', engineRuntimes: [{ ...patch, engine }] })
    const listed = async () =>
      localModelRequestSchemas['local_model.list'].output
        .parse(await localModelService.listModels())
        .models.find((model) => model.id === id)!
    catalog.mockReturnValue({ ...bundledLocalModels, engineModels: [{ ...release, runtime: patch }] })
    const patchOnly = await listed()
    expect(patchOnly.updateBytes).toBeUndefined()
    expect(patchOnly.versions?.runtimeUpdate).toBe(true)
    const changed = {
      ...release,
      runtime: original,
      files: release.files.map((file) => ({ ...file, sha256: 'c'.repeat(64) }))
    }
    catalog.mockReturnValue({ ...bundledLocalModels, engineModels: [changed] })
    expect(await listed()).toMatchObject({
      updateBytes: 300,
      versions: { runtimeUpdateVersion: '1.0.1', available: { runtimeVersion: '1.0.0' } }
    })
  })

  it('quotes only missing bytes for a runtime update and rejects a superseded release before transferring', async () => {
    const id = 'lfm2.5-1.2b-q4_k_m'
    const next = chatCandidates().get(id)!
    const old = materializeChatModel(
      LocalModelReleaseSchema.parse({
        ...next.bundle.release,
        files: next.bundle.release.files.map((file) => ({ ...file, sha256: 'a'.repeat(64) }))
      })
    )
    getInstallation.mockImplementation((key) => (key === id ? old : undefined))
    localInstallationIds.mockReturnValue([id])
    onDisk({ [id]: INSTALLED })
    chatDownloadSize.mockReturnValue({ weights: 0, archives: 2400, extracted: 8000 })
    const { models } = localModelRequestSchemas['local_model.list'].output.parse(await localModelService.listModels())
    expect(models.find((model) => model.id === id)).toMatchObject({
      updateBytes: 2400,
      versions: { installed: { releaseId: old.bundle.releaseId }, available: { releaseId: next.bundle.releaseId } }
    })
    const preference = vi.fn(async () => 'global-first' as const)
    await expect(localModelService.download(id, preference, { releaseId: old.bundle.releaseId })).rejects.toThrow(
      /changed/
    )
    expect(preference).not.toHaveBeenCalled()
  })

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

  it('retains OCR preferences when deleting the files fails', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue(DEFAULT_KEY, 'local-paddleocr')
    vi.mocked(fs.promises.rm).mockRejectedValueOnce(new Error('disk busy'))
    await expect(localModelService.remove(OCR)).rejects.toThrow('disk busy')
    expect(MockMainPreferenceServiceUtils.getPreferenceValue(DEFAULT_KEY)).toBe('local-paddleocr')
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
