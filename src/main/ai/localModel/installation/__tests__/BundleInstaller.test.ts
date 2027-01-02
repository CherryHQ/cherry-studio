import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import type * as FsPromisesModule from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { net } from 'electron'
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest'

import type { BundleFile } from '@cherrystudio/provider-registry'

import type * as BundleDownloadModule from '../../acquisition/bundleDownload'
import type * as ArtifactModule from '../../acquisition/runtimeArtifacts'
import type * as RuntimeStorageModule from '../../acquisition/runtimeStorage'
import type * as TarballArtifactModule from '../../acquisition/tarballArtifact'
import { LLM_INCOMPATIBLE_RUNTIME } from '../../capabilities/llm/protocol'
import type { PublishLocalModelStatus } from '../BundleInstaller'
import type { ModelBundle } from '../modelBundles'
import { chatRuntimeDir, getBundleStatus } from '../modelResources'

let rootDir: string

const { artifactInstalled, installRuntimeArchive, downloadBundleFiles, statfsOverride } = vi.hoisted(() => ({
  artifactInstalled: vi.fn(),
  installRuntimeArchive: vi.fn(),
  downloadBundleFiles: vi.fn(),
  statfsOverride: { freeBytes: undefined as number | undefined }
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>()
  return {
    ...actual,
    statfs: async (...args: Parameters<typeof actual.statfs>) =>
      statfsOverride.freeBytes === undefined
        ? actual.statfs(...args)
        : ({ bavail: statfsOverride.freeBytes, bsize: 1 } as Awaited<ReturnType<typeof actual.statfs>>)
  }
})

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGetPath = result.application.getPath.getMockImplementation()!
  result.application.getPath.mockImplementation((key: string, filename?: string) => {
    if (key === 'feature.embedding.models' || key === 'feature.llm.models')
      return filename ? path.join(rootDir, filename) : rootDir
    return originalGetPath(key, filename)
  })
  return result
})

// Only the shared-artifact leaf is stubbed: the storage service above it — path resolution and
// the on-disk scan that decides every status — stays real, against a temp directory.
vi.mock('../../acquisition/tarballArtifact', async (importOriginal) => ({
  ...(await importOriginal<typeof TarballArtifactModule>()),
  artifactRegistryOrder: (preference: 'china-first' | 'global-first') =>
    preference === 'china-first' ? ['npmmirror', 'npmjs'] : ['npmjs', 'npmmirror'],
  installRuntimeArchive
}))

vi.mock('../../acquisition/runtimeStorage', async (importOriginal) => ({
  ...(await importOriginal<typeof RuntimeStorageModule>()),
  platformFilesInstalled: artifactInstalled,
  isArtifactInstalled: artifactInstalled,
  artifactEntryPath: () => '/binding.node',
  removeArtifact: vi.fn()
}))

vi.mock('../../acquisition/bundleDownload', () => ({ downloadBundleFiles }))

vi.mock('../../acquisition/llamaAcceleration', () => ({
  detectLlamaAcceleration: vi.fn(async () => undefined)
}))

// Pin the artifact support matrix to a supported platform; unsupported inference has its own test.
vi.mock('../../acquisition/runtimeArtifacts', async (importOriginal) => {
  const actual = await importOriginal<typeof ArtifactModule>()
  return {
    ...actual,
    isArtifactSupported: () => true,
    getRuntimeRelease: (artifact: ArtifactModule.SharedArtifact) => actual.getRuntimeRelease(artifact, 'darwin-arm64')
  } satisfies typeof ArtifactModule
})
const { installBundle } = await import('../BundleInstaller')

const FILES: BundleFile[] = [
  {
    key: 'config',
    relPath: 'config.json',
    repo: 'r',
    remoteFile: 'config.json',
    sha256: 'a'.repeat(64),
    minBytes: 10,
    weight: 1
  },
  {
    key: 'weights',
    relPath: 'onnx/model.onnx',
    repo: 'r',
    remoteFile: 'onnx/model.onnx',
    sha256: 'b'.repeat(64),
    minBytes: 10,
    weight: 99
  }
]

const BUNDLE: ModelBundle = {
  id: 'qwen3-embedding-0.6b',
  task: 'embedding',
  runtime: { engine: 'transformers', dtype: 'q8' },
  installDirKey: 'feature.embedding.models',
  installSubdir: 'org/model',
  files: FILES
}

const INSTALL_SUBDIR = 'org/model'
const GLOBAL_FIRST = async () => 'global-first' as const

let publishStatus: Mock<PublishLocalModelStatus>
let controller: AbortController
function install(target: ModelBundle, resolvePreference: Parameters<typeof installBundle>[0]['resolvePreference']) {
  return installBundle({ target, signal: controller.signal, resolvePreference, onProgress: publishStatus })
}

function writeFiles(...relPaths: string[]): void {
  for (const relPath of relPaths) {
    const target = path.join(rootDir, INSTALL_SUBDIR, relPath)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, Buffer.alloc(20))
  }
}

function installComplete(): void {
  writeFiles('config.json', 'onnx/model.onnx')
}

function statusUpdates(): Array<{ status: string; percent: number; errorCode?: string }> {
  return publishStatus.mock.calls.map(([snapshot]) => snapshot)
}

beforeEach(() => {
  vi.clearAllMocks()
  rootDir = mkdtempSync(path.join(tmpdir(), 'bundle-installer-test-'))
  publishStatus = vi.fn()
  artifactInstalled.mockReturnValue(true)
  installRuntimeArchive.mockResolvedValue(undefined)
  downloadBundleFiles.mockReset().mockImplementation(async () => installComplete())
  controller = new AbortController()
})

afterEach(() => rmSync(rootDir, { recursive: true, force: true }))

it('keeps the previous GGUF available through a failed upgrade and removes both versions on uninstall', async () => {
  const { bundledLocalModels } = await import('@cherrystudio/provider-registry/data')
  const { materializeChatModel } = await import('../modelBundles')
  const { localModelStorageService: storage } = await import('../LocalModelStorageService')
  const actual = await vi.importActual<typeof BundleDownloadModule>('../../acquisition/bundleDownload')
  downloadBundleFiles.mockImplementation(actual.downloadBundleFiles)
  const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
  const release = {
    ...source,
    id: 'test-generation',
    files: [
      { ...source.files[0], sizeBytes: 25, sha256: 'fa90a2ff5342eae2188f54999f47de29dec613bc5bd55eb7b40094ebe357a9e9' }
    ]
  }
  const old = materializeChatModel(release).bundle
  const next = materializeChatModel({ ...release, files: [{ ...release.files[0], sha256: 'b'.repeat(64) }] }).bundle
  vi.mocked(net.fetch).mockImplementation(async () => new Response('verified regional weights'))
  await expect(install(old, GLOBAL_FIRST)).resolves.toEqual({ kind: 'installed', target: old })
  const result = await install(next, GLOBAL_FIRST)
  expect(result).toMatchObject({ kind: 'failed', target: next })
  if (result.kind !== 'failed') throw new Error('Expected upgrade failure')
  const failure = { kind: result.kind, revision: next.releaseId, detail: result.detail }
  expect(getBundleStatus(next, failure).status).toBe('error')
  expect(getBundleStatus(old, failure).status).toBe('ready')
  storage.restoreInstallations()
  expect(getBundleStatus(old).status).toBe('ready')
  expect(chatRuntimeDir(old, false)).toBe(storage.bundleInstallDir(old))
  expect(chatRuntimeDir(next, false)).toBeNull()
  await storage.removeBundle(old)
  expect(storage.getInstallation(old.id)).toBeUndefined()
  expect(storage.getPendingInstallation(old.id)).toBeUndefined()
  expect(existsSync(storage.bundleRootDir(old))).toBe(false)
})

describe('Qwen3 TTS regional downloads', () => {
  async function setupTts() {
    const { getBuiltinBundle } = await import('../modelBundles')
    const { localModelStorageService } = await import('../LocalModelStorageService')
    const actual = await vi.importActual<typeof BundleDownloadModule>('../../acquisition/bundleDownload')
    downloadBundleFiles.mockImplementation(actual.downloadBundleFiles)
    const catalog = getBuiltinBundle('qwen3-tts-0.6b-customvoice-8bit')
    const bundle = {
      ...catalog,
      installDirKey: BUNDLE.installDirKey,
      files: catalog.files.map((file) => ({
        ...file,
        minBytes: 25,
        sizeBytes: 25,
        sha256: 'fa90a2ff5342eae2188f54999f47de29dec613bc5bd55eb7b40094ebe357a9e9'
      }))
    }
    const requests: string[] = []
    let offline = false
    vi.mocked(net.fetch).mockImplementation(async (input) => {
      const url = String(input)
      requests.push(url)
      if (url.startsWith('https://github.com/')) return new Response(null, { status: 404 })
      if (offline && url.endsWith('/model.safetensors')) throw new Error('net::ERR_ADDRESS_INVALID')
      return new Response('verified regional weights')
    })
    return {
      bundle,
      requests,
      scan: () => localModelStorageService.scanBundleFiles(bundle),
      setOffline: (value: boolean) => {
        offline = value
      }
    }
  }

  it('uses the verified mirror for the remaining files after one release 404', async () => {
    const { bundle, requests, scan } = await setupTts()
    await expect(install(bundle, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'installed' })
    expect(scan().status).toBe('installed')
    expect(getBundleStatus(bundle).status).toBe('ready')
    expect(requests.filter((url) => url.startsWith('https://github.com/'))).toHaveLength(1)
    expect(requests.filter((url) => url.startsWith('https://www.modelscope.cn/'))).toHaveLength(bundle.files.length)
  })

  it('reports both weight failures, preserves verified files and retries only missing files', async () => {
    const { bundle, requests, scan, setOffline } = await setupTts()
    setOffline(true)
    const result = await install(bundle, GLOBAL_FIRST)
    expect(result).toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ message: expect.stringContaining('ERR_ADDRESS_INVALID') })
    })
    expect(readdirSync(rootDir).sort()).toEqual(['config.json', 'generation_config.json', 'merges.txt'])
    expect(scan().status).toBe('incomplete')
    expect(getBundleStatus(bundle)).toEqual({ status: 'error', errorCode: 'incomplete_cache' })
    const failure = {
      errorCode: 'download_failed',
      errorDetail: {
        target: bundle.id + '/model.safetensors',
        attempts: [
          { url: expect.stringContaining('modelscope.cn/'), reason: 'net::ERR_ADDRESS_INVALID' },
          { url: expect.stringContaining('github.com/'), status: 404, reason: 'HTTP 404' }
        ]
      }
    }
    expect(result).toMatchObject({ detail: failure })
    requests.length = 0
    setOffline(false)
    await expect(install(bundle, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'installed' })
    expect(requests[0]).toContain('github.com/')
    expect(requests).toHaveLength(bundle.files.length - 3 + 1)
    expect(getBundleStatus(bundle)).toEqual({ status: 'ready' })
  })
})

describe('status', () => {
  it('reports not_downloaded when nothing is on disk', () => {
    expect(getBundleStatus(BUNDLE).status).toBe('not_downloaded')
  })

  it('reports ready once every file and the shared runtime are present', () => {
    installComplete()

    expect(getBundleStatus(BUNDLE).status).toBe('ready')
  })

  it('identifies a missing shared runtime when model files are present', () => {
    // A ~40MB runtime repair the user can act on — reporting `error` here left the card
    // with a failure it could not clear while a complete ~614MB model sat on disk.
    installComplete()
    artifactInstalled.mockReturnValue(false)

    expect(getBundleStatus(BUNDLE)).toEqual({ status: 'not_downloaded', hintCode: 'missing_shared_runtime' })
  })

  it('reports why a partial install failed via the incomplete_cache code', () => {
    writeFiles('config.json')

    expect(getBundleStatus(BUNDLE)).toEqual({ status: 'error', errorCode: 'incomplete_cache' })
  })

  it('logs an incomplete install once rather than on every status poll', () => {
    getBundleStatus(BUNDLE)
    writeFiles('config.json')

    expect(getBundleStatus(BUNDLE).status).toBe('error')
    expect(getBundleStatus(BUNDLE).status).toBe('error')

    expect(mockMainLoggerService.warn).toHaveBeenCalledTimes(1)
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'local model files are incomplete',
      expect.objectContaining({ missing: ['onnx/model.onnx'] })
    )
  })
})

describe('download', () => {
  it('fetches only the files that are missing', async () => {
    // The whole point of scanning disk: a half-finished install must not re-fetch the
    // ~614MB of weights that already landed.
    writeFiles('onnx/model.onnx')

    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'installed' })

    expect(downloadBundleFiles).toHaveBeenCalledWith(
      BUNDLE,
      [expect.objectContaining({ relPath: 'config.json' })],
      expect.objectContaining({ installDir: path.join(rootDir, INSTALL_SUBDIR) })
    )
  })

  it('never moves the bar backwards across the runtime→files boundary', async () => {
    artifactInstalled.mockReturnValue(false)
    installRuntimeArchive.mockImplementation(async (_artifact, _signal, onProgress?: (f: number) => void) => {
      onProgress?.(0.5)
      onProgress?.(1)
      artifactInstalled.mockReturnValue(true)
    })
    downloadBundleFiles.mockImplementation(async (_bundle, _files, options) => {
      options.onProgress?.(0)
      options.onProgress?.(0.5)
      installComplete()
    })

    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'installed' })

    // Two phases on one scale — a phase restarting at 0 is what snapped the bar back.
    const percents = statusUpdates().map((payload) => payload.percent)
    expect(percents).toEqual([...percents].sort((a, b) => a - b))
    expect(getBundleStatus(BUNDLE).status).toBe('ready')
  })

  it('reports each stage in order: preparing, then the shared runtime, then the model files', async () => {
    artifactInstalled.mockReturnValue(false)
    installRuntimeArchive.mockImplementation(async () => artifactInstalled.mockReturnValue(true))

    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'installed' })

    const stages = statusUpdates()
      .map((payload) => (payload as { stage?: string }).stage)
      .filter((stage, index, all) => stage && stage !== all[index - 1])
    expect(stages).toEqual(['preparing', 'runtime', 'weights'])
  })

  it('includes the current progress, stage and mirror in a status snapshot while downloading', async () => {
    downloadBundleFiles.mockImplementation(
      (
        _bundle,
        _files,
        options: {
          signal: AbortSignal
          onProgress?: (fraction: number) => void
          onSource?: (host: string) => void
        }
      ) =>
        new Promise<void>((_resolve, reject) => {
          options.onSource?.('hf-mirror.com')
          options.onProgress?.(0.4)
          options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
        })
    )

    const download = install(BUNDLE, GLOBAL_FIRST)
    await vi.waitFor(() =>
      expect(publishStatus.mock.calls.at(-1)![0]).toEqual({
        status: 'downloading',
        percent: 40,
        stage: 'weights',
        source: 'hf-mirror.com'
      })
    )

    controller.abort()
    await expect(download).resolves.toMatchObject({ kind: 'cancelled' })
  })

  it('reports a cancel as cancelled rather than as a failure', async () => {
    downloadBundleFiles.mockImplementation((_bundle, _files, options: { signal: AbortSignal }) => {
      controller.abort()
      return Promise.reject(options.signal.reason ?? new Error('aborted'))
    })

    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'cancelled' })

    expect(statusUpdates().some((payload) => payload.status === 'error')).toBe(false)
    expect(getBundleStatus(BUNDLE).status).toBe('not_downloaded')
  })

  it('keeps the committed bundle ready when cancellation arrives after the final write', async () => {
    downloadBundleFiles.mockImplementation(async () => {
      installComplete()
      controller.abort()
    })

    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'installed' })

    expect(getBundleStatus(BUNDLE).status).toBe('ready')
  })

  it('can cancel while the mirror region decision is pending', async () => {
    let resolveRegion: ((value: 'china-first') => void) | undefined
    const regionDecision = new Promise<'china-first'>((resolve) => {
      resolveRegion = resolve
    })

    const download = install(BUNDLE, () => regionDecision)
    expect(statusUpdates()).toEqual([{ status: 'downloading', percent: 0, stage: 'preparing' }])
    controller.abort()
    await expect(download).resolves.toMatchObject({ kind: 'cancelled' })
    expect(downloadBundleFiles).not.toHaveBeenCalled()
    resolveRegion?.('china-first')
  })

  it('reports a runtime disk error even if a usable installation remains', async () => {
    installComplete()
    artifactInstalled.mockReturnValue(false)
    installRuntimeArchive.mockImplementationOnce(async () => {
      artifactInstalled.mockReturnValue(true)
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' })
    })
    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({
      kind: 'failed',
      detail: { errorCode: 'insufficient_disk' }
    })
    expect(getBundleStatus(BUNDLE).status).toBe('ready')
  })

  it('keeps a complete model on disk when the runtime-only repair fails', async () => {
    // The runtime is fetched before the weights are touched, so a ~40MB registry failure
    // must not cost the ~614MB already downloaded.
    installComplete()
    artifactInstalled.mockReturnValue(false)
    installRuntimeArchive.mockRejectedValueOnce(new Error('every registry mirror failed'))

    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({
      kind: 'failed',
      error: expect.objectContaining({ message: expect.stringContaining('every registry mirror failed') })
    })

    expect(downloadBundleFiles).not.toHaveBeenCalled()
    expect(readdirSync(path.join(rootDir, INSTALL_SUBDIR))).toContain('config.json')
  })

  it('leaves those files usable on the next run once the runtime is repaired', async () => {
    installComplete()
    artifactInstalled.mockReturnValue(false)
    installRuntimeArchive.mockRejectedValueOnce(new Error('every registry mirror failed'))
    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({
      kind: 'failed',
      detail: { errorCode: 'download_failed' }
    })

    artifactInstalled.mockReturnValue(true)

    expect(getBundleStatus(BUNDLE).status).toBe('ready')
  })
})

describe('chat download space preflight with resumable partials', () => {
  it('credits retained .part bytes on retry and rejects with insufficient_disk if a fallback discards them', async () => {
    const chunkBytes = 8 * 1024 * 1024
    const total = 20 * 1024 * 1024
    const sha = 'c'.repeat(64)
    const { bundledLocalModels } = await import('@cherrystudio/provider-registry/data')
    const { materializeChatModel } = await import('../modelBundles')
    const { localModelStorageService: storage } = await import('../LocalModelStorageService')
    const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
    const { bundle: chatBundle } = materializeChatModel({
      ...source,
      id: 'chat-resume',
      files: [{ ...source.files[0], relPath: 'model.gguf', sha256: sha, sizeBytes: total }]
    })
    const target = path.join(storage.bundleInstallDir(chatBundle), 'model.gguf')
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(`${target}.part`, Buffer.alloc(total))
    writeFileSync(`${target}.part.json`, JSON.stringify({ sha256: sha, total, chunkBytes, completed: [0] }))

    // Free space covers remaining 12 MiB but is less than the full 20 MiB file.
    statfsOverride.freeBytes = total - chunkBytes + 1024
    try {
      downloadBundleFiles.mockImplementationOnce(
        async (_bundle, _files, options: { onDiscardPartial?: () => Promise<void> }) => {
          rmSync(`${target}.part`, { force: true })
          rmSync(`${target}.part.json`, { force: true })
          await options.onDiscardPartial?.()
        }
      )

      await expect(install(chatBundle, GLOBAL_FIRST)).resolves.toMatchObject({
        kind: 'failed',
        error: { code: 'ENOSPC' },
        detail: { errorCode: 'insufficient_disk' }
      })
      expect(downloadBundleFiles).toHaveBeenCalledOnce()
      // A resumed 8/20 MiB download must show 40% while waiting for the new mirror's first byte.
      expect(publishStatus.mock.calls.find(([snapshot]) => snapshot.stage === 'weights')?.[0].percent).toBe(40)
    } finally {
      statfsOverride.freeBytes = undefined
    }
  })

  it('distinguishes interrupted downloads from incomplete files discovered at startup', async () => {
    downloadBundleFiles.mockImplementationOnce(async (_bundle, _files, options: { signal: AbortSignal }) => {
      writeFiles('config.json')
      controller.abort()
      throw options.signal.reason ?? new Error('download cancelled')
    })

    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'cancelled' })

    expect(getBundleStatus(BUNDLE, { kind: 'cancelled', revision: BUNDLE.id })).toEqual({ status: 'not_downloaded' })
    expect(getBundleStatus(BUNDLE)).toEqual({ status: 'error', errorCode: 'incomplete_cache' })
  })

  it('clears transfer details during verification and restores the current mirror on retry', async () => {
    downloadBundleFiles.mockImplementationOnce(
      async (_bundle, _files, options: BundleDownloadModule.BundleDownloadOptions) => {
        options.onSource?.('modelscope.cn')
        options.onBytes?.(1024)
        options.onProgress?.(0.4)
        options.onVerifying?.()
        options.onBytes?.(512)
        options.onSource?.('hf-mirror.com')
        installComplete()
      }
    )

    await expect(install(BUNDLE, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'installed' })
    const updates = publishStatus.mock.calls.map(([snapshot]) => snapshot)
    const index = updates.findIndex((snapshot) => snapshot.stage === 'verifying')
    const verifying = updates[index]
    expect(verifying.bytesPerSecond).toBeUndefined()
    expect(verifying.etaSeconds).toBeUndefined()
    expect(verifying.source).toBeUndefined()
    expect(updates[index + 1]).toMatchObject({ stage: 'weights', source: 'modelscope.cn', percent: 40 })
    expect(publishStatus.mock.calls.at(-1)![0]).toMatchObject({
      stage: 'weights',
      source: 'hf-mirror.com',
      percent: 40
    })
  })

  it('keeps ETA valid after a partial chunk retry instead of counting discarded bytes twice', async () => {
    const sizedBundle: ModelBundle = {
      ...BUNDLE,
      files: [{ ...FILES[1], sizeBytes: 1_000 }]
    }

    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000)
      downloadBundleFiles.mockImplementationOnce(
        async (_bundle, _files, options: { onBytes?: (deltaBytes: number, reusableDeltaBytes?: number) => void }) => {
          // 600 bytes arrive, fail and roll back; then 600 bytes arrive again (total network = 1200 > 1000).
          options.onBytes?.(600, 600)
          vi.advanceTimersByTime(300)
          options.onBytes?.(0, -600)
          vi.advanceTimersByTime(300)
          options.onBytes?.(600, 600)
          expect(publishStatus.mock.calls.at(-1)![0].etaSeconds).toBeGreaterThan(0)
          writeFiles('onnx/model.onnx')
        }
      )

      await expect(install(sizedBundle, GLOBAL_FIRST)).resolves.toMatchObject({ kind: 'installed' })
    } finally {
      vi.useRealTimers()
    }
  })
})

it('installs two models concurrently with one shared executable and keeps it after removing one model', async () => {
  const { bundledLocalModels } = await import('@cherrystudio/provider-registry/data')
  const { materializeChatModel } = await import('../modelBundles')
  const { localModelStorageService: storage } = await import('../LocalModelStorageService')
  const artifacts = await import('../../acquisition/runtimeArtifacts')
  const spy = vi.spyOn(artifacts, 'currentPlatformKey').mockReturnValue('linux-x64')
  try {
    const source = bundledLocalModels.engineModels!.find((model) => model.runtime.target === 'linux-x64')!
    const digest = (text: string) => createHash('sha256').update(text).digest('hex')
    const make = (id: string) =>
      materializeChatModel({
        ...source,
        id,
        runtime: { ...source.runtime, sha256: digest('archive'), sizeBytes: 7 },
        files: [{ ...source.files[0], sizeBytes: 7, sha256: digest('weights') }]
      }).bundle
    const first = make('first-test-model'),
      second = make('second-test-model')
    const actual = await vi.importActual<typeof BundleDownloadModule>('../../acquisition/bundleDownload')
    downloadBundleFiles.mockImplementation(actual.downloadBundleFiles)
    let archives = 0
    vi.mocked(net.fetch).mockImplementation(async (url) => {
      if (String(url).includes('.tgz')) {
        archives++
        return new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(Buffer.from('arc'))
              stream.enqueue(Buffer.from('hive'))
              stream.close()
            }
          }),
          { headers: { 'content-length': '7' } }
        )
      }
      return new Response('weights')
    })
    const results = await Promise.all([install(first, GLOBAL_FIRST), install(second, GLOBAL_FIRST)])
    expect(results.map((r) => r.kind)).toEqual(['installed', 'installed'])
    expect(archives).toBe(1)
    const updates = publishStatus.mock.calls.map(([snapshot]) => snapshot)
    expect(updates).toContainEqual(
      expect.objectContaining({ stage: 'runtime', source: 'github.com', runtimePercent: 43, percent: 21 })
    )
    const weights = updates.find((snapshot) => snapshot.stage === 'weights')!
    expect(weights.percent).toBe(50)
    expect(weights.source).toBeUndefined()
    expect(weights.runtimePercent).toBeUndefined()
    await storage.removeBundle(first)
    storage.restoreInstallations()
    expect(chatRuntimeDir(second, false)).toBe(storage.bundleInstallDir(second))
    await storage.removeBundle(second)
  } finally {
    spy.mockRestore()
  }
})

it('shares verified GGUF bytes across releases and only reclaims the last reference', async () => {
  const { bundledLocalModels } = await import('@cherrystudio/provider-registry/data')
  const { materializeChatModel } = await import('../modelBundles')
  const { localModelStorageService: storage } = await import('../LocalModelStorageService')
  const actual = await vi.importActual<typeof BundleDownloadModule>('../../acquisition/bundleDownload')
  downloadBundleFiles.mockImplementation(actual.downloadBundleFiles)
  storage.restoreInstallations()
  const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
  if (source.format !== 'gguf' || 'runtime' in source) throw new Error('Expected standalone GGUF')
  const contents = 'shared weights'
  const file = {
    ...source.files[0],
    sizeBytes: contents.length,
    sha256: createHash('sha256').update(contents).digest('hex')
  }
  const a = materializeChatModel({ ...source, id: 'first-test', files: [file] }).bundle
  const b = materializeChatModel({
    ...source,
    id: 'server-test',
    engine: 'llama-server',
    files: [{ ...file, relPath: 'alternate.gguf' }]
  }).bundle
  vi.mocked(net.fetch).mockImplementation(async () => new Response(contents))
  const results = await Promise.all([install(a, GLOBAL_FIRST), install(b, GLOBAL_FIRST)])
  expect(results.map((r) => r.kind)).toEqual(['installed', 'installed'])
  expect(net.fetch).toHaveBeenCalledOnce()
  const shared = storage.bundleFilePath(a, a.files[0])
  expect(storage.bundleFilePath(b, b.files[0])).toBe(shared)
  await storage.removeBundle(a)
  storage.restoreInstallations()
  expect(storage.getInstallation(b.id)?.bundle.releaseId).toBe(b.releaseId)
  expect(chatRuntimeDir(b, false)).toBeTruthy()
  expect(existsSync(shared)).toBe(true)
  await storage.removeBundle(b)
  expect(existsSync(shared)).toBe(false)
})

describe('GGUF runtime compatibility gates', () => {
  function buildGgufHeader(architecture: string, preTokenizer: string): Buffer {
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
    return Buffer.concat([
      header,
      encodeStringKv('general.architecture', architecture),
      encodeStringKv('tokenizer.ggml.pre', preTokenizer)
    ])
  }

  it('rejects resuming a withdrawn Qwen4 pending .part bundle before starting any network download', async () => {
    const { bundledLocalModels } = await import('@cherrystudio/provider-registry/data')
    const { materializeChatModel } = await import('../modelBundles')
    const { localModelStorageService: storage } = await import('../LocalModelStorageService')
    const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
    const iq2xsSha256 = '790e2aa968be66f52fd0a0c0d34d41f7f4c1695e63bdb6e72212027076a2b155'
    const total = 20 * 1024 * 1024
    const chunkBytes = 8 * 1024 * 1024
    const { bundle } = materializeChatModel({
      ...source,
      id: 'qwen4-35b-a3b-ud-iq2_xs',
      files: [{ ...source.files[0], key: 'weights', relPath: 'qwen4.gguf', sha256: iq2xsSha256, sizeBytes: total }]
    })
    await storage.beginRelease(bundle)
    const weightsPath = storage.bundleFilePath(bundle, bundle.files[0])
    mkdirSync(path.dirname(weightsPath), { recursive: true })
    writeFileSync(`${weightsPath}.part`, Buffer.alloc(total))
    writeFileSync(
      `${weightsPath}.part.json`,
      JSON.stringify({ sha256: iq2xsSha256, total, chunkBytes, completed: [0] })
    )

    await expect(install(bundle, GLOBAL_FIRST)).rejects.toMatchObject({ code: LLM_INCOMPATIBLE_RUNTIME })
    expect(downloadBundleFiles).not.toHaveBeenCalled()
    expect(publishStatus).not.toHaveBeenCalled()
  })

  it('returns incompatible and does not commit when a downloaded GGUF has unknown sha256 but qwen4 pre-tokenizer', async () => {
    const { bundledLocalModels } = await import('@cherrystudio/provider-registry/data')
    const { materializeChatModel } = await import('../modelBundles')
    const { localModelStorageService: storage } = await import('../LocalModelStorageService')
    const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
    const contents = buildGgufHeader('qwen4exp', 'qwen4')
    const { bundle } = materializeChatModel({
      ...source,
      id: 'unknown-qwen4-gguf',
      files: [
        {
          ...source.files[0],
          key: 'weights',
          relPath: 'unknown-qwen4.gguf',
          sizeBytes: contents.length,
          sha256: createHash('sha256').update(contents).digest('hex')
        }
      ]
    })
    downloadBundleFiles.mockImplementationOnce(
      async (targetBundle: ModelBundle, files: BundleFile[], options: BundleDownloadModule.BundleDownloadOptions) => {
        const dest = path.join(options.installDir, files[0].relPath)
        mkdirSync(path.dirname(dest), { recursive: true })
        writeFileSync(dest, contents)
        await options.onFileVerified?.(targetBundle.files[0])
      }
    )

    const result = await install(bundle, GLOBAL_FIRST)
    expect(result).toMatchObject({
      kind: 'incompatible',
      target: bundle,
      error: expect.objectContaining({ code: LLM_INCOMPATIBLE_RUNTIME })
    })
    expect(storage.isCommitted(bundle)).toBe(false)
    expect(getBundleStatus(bundle)).toEqual({ status: 'unsupported', hintCode: 'incompatible_runtime' })
  })

  it('allows resuming and installing qwen3.8-flash-next (qwen4exp + qwen35) after first shard lands', async () => {
    const { bundledLocalModels } = await import('@cherrystudio/provider-registry/data')
    const { materializeChatModel } = await import('../modelBundles')
    const { localModelStorageService: storage } = await import('../LocalModelStorageService')
    const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
    const shard1 = buildGgufHeader('qwen4exp', 'qwen35')
    const shard2 = Buffer.from('second-shard-payload')
    const { bundle } = materializeChatModel({
      ...source,
      id: 'qwen3.8-flash-next-iq4_nl',
      files: [
        {
          ...source.files[0],
          key: 'weights',
          relPath: 'shard-1.gguf',
          sizeBytes: shard1.length,
          sha256: createHash('sha256').update(shard1).digest('hex')
        },
        {
          ...source.files[0],
          key: 'weights-2',
          relPath: 'shard-2.gguf',
          sizeBytes: shard2.length,
          sha256: createHash('sha256').update(shard2).digest('hex')
        }
      ]
    })
    await storage.beginRelease(bundle)
    const dir = storage.bundleInstallDir(bundle)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, bundle.files[0].relPath), shard1)
    await storage.recordVerifiedFile(bundle, bundle.files[0])

    downloadBundleFiles.mockImplementationOnce(
      async (_targetBundle: ModelBundle, files: BundleFile[], options: BundleDownloadModule.BundleDownloadOptions) => {
        const dest = path.join(options.installDir, files[0].relPath)
        mkdirSync(path.dirname(dest), { recursive: true })
        writeFileSync(dest, shard2)
        await options.onFileVerified?.(files[0])
      }
    )

    await expect(install(bundle, GLOBAL_FIRST)).resolves.toEqual({ kind: 'installed', target: bundle })
    expect(storage.isCommitted(bundle)).toBe(true)
    expect(getBundleStatus(bundle)).toEqual({ status: 'ready' })
  })
})
