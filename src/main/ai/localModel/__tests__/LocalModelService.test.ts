import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LOCAL_MODEL_STATUS_CACHE_KEY, type LocalModelStatusSnapshot } from '@shared/data/presets/localModel'

import type { InstallState } from '../catalog/types'

const EMBEDDING = 'qwen3-embedding-0.6b'
const OCR = 'pp-ocrv6-medium'
const CYRILLIC_OCR = 'pp-ocrv6-medium-cyrillic'
const ASR = 'funasr-nano-int8'

const { scanBundleFiles, isArtifactReady, removeArtifactIfUnused, sweepStaleDownloads } = vi.hoisted(() => ({
  scanBundleFiles: vi.fn(),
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
    isArtifactReady,
    isArtifactSupported: () => true,
    isBundleSupported: () => true,
    removeArtifactIfUnused,
    sweepStaleDownloads,
    bundleInstallDir: () => '/install',
    bundleRootDir: vi.fn(() => '/install'),
    pendingBundleFiles: () => [],
    reserveArtifacts: vi.fn(async () => () => {})
  }
}))

const { localModelStorageService } = await import('../installation/LocalModelStorageService')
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
  removeArtifactIfUnused.mockReset().mockResolvedValue(true)
  sweepStaleDownloads.mockResolvedValue(undefined)
  onDisk({})
  vi.spyOn(fs.promises, 'rm').mockResolvedValue(undefined)
})

describe('lifecycle', () => {
  it('sweeps every bundle on init and keeps going when one sweep fails', async () => {
    sweepStaleDownloads.mockRejectedValueOnce(new Error('EACCES'))

    await expect(localModelService._doInit()).resolves.toBeUndefined()

    const swept = sweepStaleDownloads.mock.calls.map((call) => call[0].id).sort()
    expect(swept).toEqual(
      [
        EMBEDDING,
        OCR,
        CYRILLIC_OCR,
        ASR,
        'qwen3-asr-1.7b-8bit',
        'qwen3-tts-0.6b-customvoice-8bit',
        'kokoro-multi-lang-v1.1'
      ].sort()
    )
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

  it('preserves the active sibling’s files and runtime until both OCR bundles are removed', async () => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'ocr-removal-'))
    const standardDir = path.join(dir, OCR)
    const cyrillicDir = path.join(dir, CYRILLIC_OCR)
    const activeFile = path.join(cyrillicDir, 'recognition.onnx')
    const runtime = path.join(dir, 'onnxruntime.node')
    fs.mkdirSync(standardDir)
    fs.mkdirSync(cyrillicDir)
    fs.writeFileSync(activeFile, 'selected recognition weights')
    fs.writeFileSync(runtime, 'shared native binding')
    vi.mocked(fs.promises.rm).mockRestore()
    const rootDir = vi.mocked(localModelStorageService.bundleRootDir)
    rootDir.mockImplementation(({ id }) => path.join(dir, id))
    scanBundleFiles.mockImplementation(({ id }) => (fs.existsSync(path.join(dir, id)) ? INSTALLED : ABSENT))
    removeArtifactIfUnused.mockImplementation(async (id) => {
      if (id === 'onnxruntime-node') fs.rmSync(runtime)
      return true
    })
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      [DEFAULT_KEY]: 'local-paddleocr',
      'feature.file_processing.default_document_to_markdown': 'local-document',
      'feature.local_model.ocr.model_id': CYRILLIC_OCR
    })

    try {
      await expect(localModelService.remove(OCR)).resolves.toEqual({ removed: true })
      expect(fs.existsSync(standardDir)).toBe(false)
      expect(fs.readFileSync(activeFile, 'utf8')).toBe('selected recognition weights')
      expect(fs.existsSync(runtime)).toBe(true)
      expect(MockMainPreferenceServiceUtils.getPreferenceValue(DEFAULT_KEY)).toBe('local-paddleocr')
      expect(
        MockMainPreferenceServiceUtils.getPreferenceValue('feature.file_processing.default_document_to_markdown')
      ).toBe('local-document')

      await expect(localModelService.remove(CYRILLIC_OCR)).resolves.toEqual({ removed: true })
      expect(fs.existsSync(activeFile)).toBe(false)
      expect(fs.existsSync(runtime)).toBe(false)
      expect(MockMainPreferenceServiceUtils.getPreferenceValue(DEFAULT_KEY)).toBeNull()
      expect(
        MockMainPreferenceServiceUtils.getPreferenceValue('feature.file_processing.default_document_to_markdown')
      ).toBeNull()
      expect(MockMainPreferenceServiceUtils.getPreferenceValue('feature.local_model.ocr.model_id')).toBe(CYRILLIC_OCR)
    } finally {
      rootDir.mockReset()
      fs.rmSync(dir, { recursive: true, force: true })
    }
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
