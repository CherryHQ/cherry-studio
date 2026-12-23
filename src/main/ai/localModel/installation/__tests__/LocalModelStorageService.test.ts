import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { assert, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { bundledLocalModels } from '@cherrystudio/provider-registry/data'
import { providerRegistryService } from '@data/services/ProviderRegistryService'

import type * as TarballArtifactModule from '../../acquisition/tarballArtifact'
import { materializeChatModel, type ModelBundle } from '../modelBundles'
import { chatCandidates, chatVersions } from '../modelResolution'

let installDir: string

const { artifactInstalled, installArtifact, removeArtifact } = vi.hoisted(() => ({
  artifactInstalled: vi.fn(() => false),
  installArtifact: vi.fn(),
  removeArtifact: vi.fn()
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory()
  const originalGetPath = result.application.getPath.getMockImplementation()!
  result.application.getPath.mockImplementation((key: string, filename?: string) => {
    if (key === 'feature.ocr.paddleocr' || key === 'feature.llm.models')
      return filename ? path.join(installDir, filename) : installDir
    return originalGetPath(key, filename)
  })
  return result
})

vi.mock('../../acquisition/tarballArtifact', async (importOriginal) => ({
  ...(await importOriginal<typeof TarballArtifactModule>()),
  artifactEntryPath: () => '/binding.node',
  artifactStagingDir: () => path.join(installDir, 'runtime', '.tmp'),
  installArtifact,
  isArtifactInstalled: artifactInstalled,
  isArtifactSupported: () => true,
  removeArtifact
}))

const { localModelStorageService } = await import('../LocalModelStorageService')

const BUNDLE: ModelBundle = {
  id: 'pp-ocrv6-medium',
  task: 'ocr',
  runtime: { engine: 'paddle-ocr' },
  installDirKey: 'feature.ocr.paddleocr',
  files: [
    { key: 'a', relPath: 'a.onnx', repo: 'r', remoteFile: 'a', sha256: 'x'.repeat(64), minBytes: 10, weight: 1 },
    { key: 'b', relPath: 'nested/b.onnx', repo: 'r', remoteFile: 'b', sha256: 'y'.repeat(64), minBytes: 10, weight: 1 }
  ]
}

const REGISTRY_ORDER = ['npmjs', 'npmmirror'] as const

function ensureArtifact(signal: AbortSignal): Promise<void> {
  return localModelStorageService.ensureArtifact('onnxruntime-node', signal, undefined, REGISTRY_ORDER)
}

/** An install an earlier release wrote under a now-superseded subdirectory. */
const LEGACY_BUNDLE: ModelBundle = { ...BUNDLE, installSubdir: 'model', legacyInstallSubdir: 'model/master' }

function writeBundleFile(relPath: string, size: number): void {
  const target = path.join(installDir, relPath)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, Buffer.alloc(size))
}

beforeEach(() => {
  vi.clearAllMocks()
  artifactInstalled.mockReset().mockReturnValue(false)
  installArtifact.mockReset().mockResolvedValue(undefined)
  removeArtifact.mockReset().mockResolvedValue(undefined)
  installDir = mkdtempSync(path.join(tmpdir(), 'local-model-storage-test-'))
})

afterEach(() => rmSync(installDir, { recursive: true, force: true }))

describe('GGUF installation identity', () => {
  const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
  const storage = localModelStorageService
  function release(contents: string) {
    return {
      ...source,
      id: 'test-gguf',
      files: [
        { ...source.files[0], sizeBytes: contents.length, sha256: createHash('sha256').update(contents).digest('hex') }
      ]
    }
  }
  async function stage(contents: string) {
    const { bundle } = materializeChatModel(release(contents))
    await storage.beginRelease(bundle)
    const dir = storage.bundleInstallDir(bundle)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, bundle.files[0].relPath), contents)
    await storage.recordVerifiedFile(bundle, bundle.files[0])
    return bundle
  }

  beforeEach(() => storage.restoreInstallations())

  it('ignores preparation without any reusable bytes after cancellation or restart', async () => {
    const { bundle } = materializeChatModel(release('one'))
    await storage.beginRelease(bundle)
    storage.finishAttempt(bundle)
    expect(storage.getPendingInstallation(bundle.id)).toBeUndefined()
    storage.restoreInstallations()
    expect(storage.getPendingInstallation(bundle.id)).toBeUndefined()
  })

  it('resolves a replacement for download without exposing it to inference before commit', async ({
    onTestFinished
  }) => {
    const old = await stage('one')
    const snapshot = vi.spyOn(providerRegistryService, 'getLocalModels').mockReturnValue({
      version: 'next',
      models: [release('two')],
      officialProfiles: []
    })
    onTestFinished(() => snapshot.mockRestore())
    expect(chatVersions(old.id).pending?.bundle).toBe(old)
    expect(chatVersions(old.id).installed).toBeUndefined()
    await storage.commitRelease(old)
    const next = chatVersions(old.id).available?.bundle
    assert(next)
    expect(next.release.files[0].sha256).toBe(release('two').files[0].sha256)
    await stage('two')
    storage.restoreInstallations()
    expect(chatVersions(old.id).pending?.bundle.installSubdir).toBe(next.installSubdir)
    expect(chatVersions(old.id).installed?.bundle.installSubdir).toBe(old.installSubdir)
    snapshot.mockReturnValue({ version: 'withdrawn', models: [], officialProfiles: [] })
    const withdrawn = chatVersions(old.id)
    expect(withdrawn.available).toBeUndefined()
    assert(withdrawn.pending)
    await storage.commitRelease(withdrawn.pending.bundle)
    storage.restoreInstallations()
    expect(chatVersions(old.id).installed?.bundle.installSubdir).toBe(next.installSubdir)
  })

  it('keeps verified weights usable offline during an interrupted replacement, then switches on commit', async () => {
    const old = await stage('one')
    await storage.commitRelease(old)
    const next = chatCandidates({ version: 'next', models: [release('two')], officialProfiles: [] }).get(old.id)!.bundle
    expect(storage.pendingBundleFiles(next)).toHaveLength(1)
    await storage.beginRelease(next)
    await expect(storage.commitRelease(next)).rejects.toThrow(/incomplete/)
    await stage('two')
    storage.restoreInstallations()
    expect(chatCandidates({ version: 'withdrawn', models: [], officialProfiles: [] }).has(old.id)).toBe(false)
    expect(storage.getInstallation(old.id)?.bundle.release.files[0].sha256).toBe(release('one').files[0].sha256)
    expect(storage.resolveInstalledDir(old)).toBe(storage.bundleInstallDir(old))
    await storage.sweepStaleDownloads(old)
    expect(storage.isCommitted(next)).toBe(false)
    expect(storage.pendingBundleFiles(next)).toEqual([])
    await storage.beginRelease(next)
    await storage.commitRelease(next)
    storage.restoreInstallations()
    expect(storage.isCommitted(next)).toBe(true)
    expect(storage.isCommitted(old)).toBe(false)
    await storage.sweepStaleDownloads(next)
    expect(existsSync(storage.bundleInstallDir(old))).toBe(false)
    expect(storage.resolveInstalledDir(next)).toBe(storage.bundleInstallDir(next))
  })

  it('recognizes an installed release after restart despite mirror and recommendation changes', async () => {
    const installed = await stage('one')
    await storage.commitRelease(installed)
    storage.restoreInstallations()
    const updated = materializeChatModel({
      ...installed.release,
      priority: 42,
      tunedFor: 'apple',
      files: installed.release.files.map((file) => ({
        ...file,
        sources: [{ ...file.sources[0], repo: 'another/mirror' }] as const
      }))
    }).bundle
    expect(storage.isCommitted(updated)).toBe(true)
    expect(storage.isCommitted(materializeChatModel(release('two')).bundle)).toBe(false)
    expect(storage.isCommitted(materializeChatModel({ ...updated.release, engine: 'llama-server' }).bundle)).toBe(false)
  })

  it('reuses identical weights without activating changed sampling before commit', async () => {
    const old = await stage('one')
    await storage.commitRelease(old)
    const next = materializeChatModel({
      ...old.release,
      sampling: { ...old.release.sampling, temperature: 0.123 }
    }).bundle
    expect(storage.pendingBundleFiles(next)).toEqual([])
    await storage.beginRelease(next)
    expect(storage.isCommitted(next)).toBe(false)
    expect(storage.isCommitted(old)).toBe(true)
    await storage.commitRelease(next)
    expect(storage.isCommitted(next)).toBe(true)
    expect(storage.isCommitted(old)).toBe(false)
  })

  it.each(['sampling', 'engine', 'contextSize', 'key', 'revision', 'remoteFile'])(
    'rejects a missing %s instead of filling in Registry defaults on restart',
    async (field) => {
      const installed = await stage('one')
      await storage.commitRelease(installed)
      const pending = await stage('two')
      const root = storage.bundleRootDir(installed)
      const corrupt = (name: string) => {
        const filename = path.join(root, name)
        const saved = JSON.parse(readFileSync(filename, 'utf8'))
        const file = saved.release.files[0]
        const target =
          field === 'key' ? file : field === 'revision' || field === 'remoteFile' ? file.sources[0] : saved.release
        delete target[field]
        writeFileSync(filename, JSON.stringify(saved))
      }
      corrupt('pending.json')
      storage.restoreInstallations()
      expect(storage.isCommitted(installed)).toBe(true)
      expect(storage.getPendingInstallation(pending.id)).toBeUndefined()

      corrupt('manifest.json')
      storage.restoreInstallations()
      expect(storage.getInstallation(installed.id)).toBeUndefined()
    }
  )

  it.each(['missing', 'unknown', 'wrong-size', 'empty-version'])(
    'ignores a %s verification or runtime record on restart',
    async (fault) => {
      const bundle = await stage('one')
      await storage.commitRelease(bundle)
      const filename = path.join(storage.bundleRootDir(bundle), 'manifest.json')
      const saved = JSON.parse(readFileSync(filename, 'utf8'))
      const key = bundle.files[0].relPath
      if (fault === 'missing') delete saved.verified[key]
      if (fault === 'unknown') saved.verified['unknown.gguf'] = saved.verified[key]
      if (fault === 'wrong-size') saved.verified[key] = '999:1:1:1'
      if (fault === 'empty-version') saved.runtimes[0].version = ' '
      writeFileSync(filename, JSON.stringify(saved))
      storage.restoreInstallations()
      expect(storage.getInstallation(bundle.id)).toBeUndefined()
    }
  )

  it('rejects a manifest that replaces the release engine with a decoder', async () => {
    const bundle = await stage('one')
    await storage.commitRelease(bundle)
    const manifest = path.join(storage.bundleRootDir(bundle), 'manifest.json')
    const saved = JSON.parse(readFileSync(manifest, 'utf8'))
    saved.runtimes = [{ id: 'ffmpeg', version: '1' }]
    writeFileSync(manifest, JSON.stringify(saved))
    storage.restoreInstallations()
    expect(storage.getInstallation(bundle.id)).toBeUndefined()
  })

  it('rejects a replaced file of equal length and files left without a manifest', async () => {
    const bundle = await stage('one')
    await storage.commitRelease(bundle)
    const file = path.join(storage.bundleInstallDir(bundle), bundle.files[0].relPath)
    rmSync(file)
    writeFileSync(file, 'two')
    expect(storage.pendingBundleFiles(bundle)).toHaveLength(1)
    rmSync(path.join(storage.bundleRootDir(bundle), 'manifest.json'))
    storage.restoreInstallations()
    expect(storage.resolveInstalledDir(bundle)).toBeNull()
  })
})

describe('scanBundleFiles', () => {
  it('keeps the installed server usable for images while a missing video decoder is repaired', async () => {
    const source = bundledLocalModels.models.find((m) => m.id === 'qwen3.5-4b-q4_k_m')!
    const { bundle } = materializeChatModel({
      ...source,
      files: source.files.map((file) => ({
        ...file,
        sizeBytes: 1,
        sha256: createHash('sha256').update('x').digest('hex')
      }))
    })
    const storage = localModelStorageService
    const dir = storage.bundleInstallDir(bundle)
    await storage.beginRelease(bundle)
    mkdirSync(dir, { recursive: true })
    for (const file of bundle.files) {
      writeFileSync(path.join(dir, file.relPath), 'x')
      await storage.recordVerifiedFile(bundle, file)
    }
    await storage.commitRelease(bundle)
    vi.spyOn(storage, 'isArtifactReady').mockImplementation((id) => id === 'llama-server')
    try {
      expect(storage.chatRuntimeDir(bundle, false)).toBe(dir)
      expect(storage.chatRuntimeDir(bundle, true)).toBeNull()
    } finally {
      vi.mocked(storage.isArtifactReady).mockRestore()
    }
  })

  it('reports not_installed when nothing is on disk', () => {
    expect(localModelStorageService.scanBundleFiles(BUNDLE)).toEqual({ status: 'not_installed' })
  })

  it('reports installed once every file is present and large enough', () => {
    writeBundleFile('a.onnx', 20)
    writeBundleFile('nested/b.onnx', 20)

    expect(localModelStorageService.scanBundleFiles(BUNDLE)).toEqual({ status: 'installed' })
  })

  it('reports which files are missing when only some arrived', () => {
    writeBundleFile('a.onnx', 20)

    expect(localModelStorageService.scanBundleFiles(BUNDLE)).toEqual({
      status: 'incomplete',
      missingFiles: ['nested/b.onnx']
    })
  })

  it('treats a truncated file as missing rather than installed', () => {
    writeBundleFile('a.onnx', 20)
    // A killed download before checksums existed could leave a stub behind; counting it
    // as installed would surface as an unreadable model at inference time instead.
    writeBundleFile('nested/b.onnx', 1)

    expect(localModelStorageService.scanBundleFiles(BUNDLE)).toEqual({
      status: 'incomplete',
      missingFiles: ['nested/b.onnx']
    })
  })

  it('treats a directory sitting where a file belongs as missing', () => {
    writeBundleFile('a.onnx', 20)
    mkdirSync(path.join(installDir, 'nested', 'b.onnx'), { recursive: true })

    expect(localModelStorageService.scanBundleFiles(BUNDLE).status).toBe('incomplete')
  })
})

describe('sweepStaleDownloads', () => {
  it('removes atomic-write partials beside bundle files and the runtime staging dir, nothing else', async () => {
    writeBundleFile('a.onnx', 20)
    writeBundleFile('a.onnx.tmp-0f5f1e6e-3d8a-4a44-9b1c-9a1f6e0d8b11', 5)
    writeBundleFile('nested/b.onnx.tmp-1b2c3d4e-5f60-4718-8a9b-0c1d2e3f4a5b', 5)
    writeBundleFile('nested/notes.txt', 5)
    writeBundleFile('runtime/.tmp/onnxruntime-node-1.0.0.tgz.tmp-2c3d4e5f-6071-4829-9bac-1d2e3f4a5b6c', 5)

    await localModelStorageService.sweepStaleDownloads(BUNDLE)

    expect(existsSync(path.join(installDir, 'a.onnx'))).toBe(true)
    expect(existsSync(path.join(installDir, 'nested', 'notes.txt'))).toBe(true)
    expect(readdirSync(installDir).filter((entry) => entry.includes('.tmp-'))).toEqual([])
    expect(readdirSync(path.join(installDir, 'nested')).filter((entry) => entry.includes('.tmp-'))).toEqual([])
    expect(existsSync(path.join(installDir, 'runtime', '.tmp'))).toBe(false)
  })

  it('keeps validated artifact .part files during startup sweep while deleting extract and .tmp leftovers', async () => {
    const { getSharedArtifact } = await import('../../acquisition/runtimeArtifacts')
    const platform = getSharedArtifact('onnxruntime-node').platforms[`${process.platform}-${process.arch}`]
    if (!platform) return
    const chunkBytes = 8 * 1024 * 1024
    const total = chunkBytes + 1024
    writeBundleFile('runtime/.tmp/onnxruntime-node.tgz.part', total)
    writeFileSync(
      path.join(installDir, 'runtime', '.tmp', 'onnxruntime-node.tgz.part.json'),
      JSON.stringify({ sha256: platform.tarballSha256, total, chunkBytes, completed: [0] })
    )
    writeBundleFile('runtime/.tmp/extract/stale.txt', 5)
    writeBundleFile('runtime/.tmp/onnxruntime-node.tgz.tmp-1234', 5)

    await localModelStorageService.sweepStaleDownloads(BUNDLE)

    expect(existsSync(path.join(installDir, 'runtime', '.tmp', 'onnxruntime-node.tgz.part'))).toBe(true)
    expect(existsSync(path.join(installDir, 'runtime', '.tmp', 'onnxruntime-node.tgz.part.json'))).toBe(true)
    expect(existsSync(path.join(installDir, 'runtime', '.tmp', 'extract'))).toBe(false)
    expect(existsSync(path.join(installDir, 'runtime', '.tmp', 'onnxruntime-node.tgz.tmp-1234'))).toBe(false)
  })

  it('is a no-op for a bundle whose directories were never created', async () => {
    await expect(localModelStorageService.sweepStaleDownloads(BUNDLE)).resolves.toBeUndefined()
  })

  it('coalesces concurrent shared-runtime staging sweeps and blocks reservations until the sweep settles', async () => {
    const siblingBundle: ModelBundle = {
      ...BUNDLE,
      id: 'qwen3-embedding-0.6b',
      task: 'embedding',
      runtime: { engine: 'transformers', dtype: 'q8' }
    }
    const stagingPath = path.join(installDir, 'runtime', '.tmp')
    let releaseStagingRm!: () => void
    let stagingRmCalls = 0
    const originalRm = (await import('node:fs')).promises.rm
    const rmSpy = vi.spyOn((await import('node:fs')).promises, 'rm').mockImplementation(async (target, options) => {
      if (target === stagingPath) {
        stagingRmCalls += 1
        await new Promise<void>((resolve) => {
          releaseStagingRm = resolve
        })
      }
      return originalRm(target, options)
    })

    try {
      const sweepA = localModelStorageService.sweepStaleDownloads(BUNDLE)
      const sweepB = localModelStorageService.sweepStaleDownloads(siblingBundle)
      await vi.waitFor(() => expect(stagingRmCalls).toBe(1))

      let reserved = false
      const reservation = localModelStorageService
        .reserveArtifacts(['onnxruntime-node'], new AbortController().signal)
        .then((release) => {
          reserved = true
          return release
        })
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(reserved).toBe(false)
      expect(stagingRmCalls).toBe(1)

      releaseStagingRm()
      await Promise.all([sweepA, sweepB])
      const release = await reservation
      expect(reserved).toBe(true)
      expect(stagingRmCalls).toBe(1)
      release()
    } finally {
      rmSpy.mockRestore()
    }
  })
})

describe('resolveInstalledDir', () => {
  it('returns the current layout and leaves a stale legacy directory alone', () => {
    writeBundleFile('model/a.onnx', 20)
    writeBundleFile('model/nested/b.onnx', 20)
    writeBundleFile('model/master/a.onnx', 20)

    expect(localModelStorageService.resolveInstalledDir(LEGACY_BUNDLE)).toBe(path.join(installDir, 'model'))
    expect(existsSync(path.join(installDir, 'model/master/a.onnx'))).toBe(true)
  })

  it('lifts a legacy-only install into the current layout instead of re-downloading it', () => {
    writeBundleFile('model/master/a.onnx', 20)
    writeBundleFile('model/master/nested/b.onnx', 20)

    expect(localModelStorageService.resolveInstalledDir(LEGACY_BUNDLE)).toBe(path.join(installDir, 'model'))
    expect(existsSync(path.join(installDir, 'model/nested/b.onnx'))).toBe(true)
    expect(existsSync(path.join(installDir, 'model/master'))).toBe(false)
  })

  it('reports a legacy-only install as installed, so no re-download is offered', () => {
    writeBundleFile('model/master/a.onnx', 20)
    writeBundleFile('model/master/nested/b.onnx', 20)

    expect(localModelStorageService.scanBundleFiles(LEGACY_BUNDLE)).toEqual({ status: 'installed' })
  })

  it('serves the legacy install in place when the lift cannot complete', () => {
    // Something is occupying the destination path (a live worker's open handle does the
    // same on Windows). Losing a complete model over a failed move would be the worse
    // outcome, so the legacy copy stays usable and a later run retries.
    writeBundleFile('model/master/a.onnx', 20)
    writeBundleFile('model/master/nested/b.onnx', 20)
    mkdirSync(path.join(installDir, 'model', 'a.onnx', 'blocker'), { recursive: true })

    expect(localModelStorageService.resolveInstalledDir(LEGACY_BUNDLE)).toBe(path.join(installDir, 'model/master'))
    expect(existsSync(path.join(installDir, 'model/master/a.onnx'))).toBe(true)
    expect(localModelStorageService.pendingBundleFiles(LEGACY_BUNDLE)).toEqual([])
  })

  it('keeps the legacy install complete when a later file cannot be moved', () => {
    // The dangerous ordering: the first file moves, the second does not. Leaving it that
    // way would split a complete install across both layouts, so it reads as incomplete
    // and re-downloads weights that never left the disk.
    writeBundleFile('model/master/a.onnx', 20)
    writeBundleFile('model/master/nested/b.onnx', 20)
    mkdirSync(path.join(installDir, 'model', 'nested', 'b.onnx', 'blocker'), { recursive: true })

    expect(localModelStorageService.resolveInstalledDir(LEGACY_BUNDLE)).toBe(path.join(installDir, 'model/master'))
    expect(existsSync(path.join(installDir, 'model/master/a.onnx'))).toBe(true)
    expect(existsSync(path.join(installDir, 'model/master/nested/b.onnx'))).toBe(true)
    expect(localModelStorageService.scanBundleFiles(LEGACY_BUNDLE)).toEqual({ status: 'installed' })
  })

  it('returns null when neither layout holds a complete install', () => {
    writeBundleFile('model/master/a.onnx', 20)

    expect(localModelStorageService.resolveInstalledDir(LEGACY_BUNDLE)).toBeNull()
  })
})

describe('shared artifact installation', () => {
  it('lets one caller cancel without aborting another caller awaiting the same install', async () => {
    let finishInstall: (() => void) | undefined
    let sharedSignal: AbortSignal | undefined
    installArtifact.mockImplementation(
      (_artifact, signal: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          sharedSignal = signal
          finishInstall = resolve
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const firstController = new AbortController()
    const secondController = new AbortController()

    const first = ensureArtifact(firstController.signal)
    const second = ensureArtifact(secondController.signal)
    firstController.abort(new Error('first caller cancelled'))

    await expect(first).rejects.toThrow('first caller cancelled')
    expect(sharedSignal?.aborted).toBe(false)

    finishInstall?.()
    await expect(second).resolves.toBeUndefined()
    expect(installArtifact).toHaveBeenCalledOnce()
  })

  it('starts a fresh install for a caller arriving while an aborted install drains', async () => {
    let finishDrain: (() => void) | undefined
    installArtifact
      .mockImplementationOnce(
        (_artifact, signal: AbortSignal) =>
          new Promise<void>((_resolve, reject) => {
            signal.addEventListener(
              'abort',
              () => {
                finishDrain = () => reject(signal.reason)
              },
              { once: true }
            )
          })
      )
      .mockResolvedValueOnce(undefined)
    const firstController = new AbortController()
    const lateController = new AbortController()

    const first = ensureArtifact(firstController.signal)
    await vi.waitFor(() => expect(installArtifact).toHaveBeenCalledOnce())
    firstController.abort(new Error('first caller cancelled'))
    await vi.waitFor(() => expect(finishDrain).toBeDefined())

    const late = ensureArtifact(lateController.signal)
    expect(installArtifact).toHaveBeenCalledOnce()

    finishDrain?.()
    await expect(first).rejects.toThrow('first caller cancelled')
    await expect(late).resolves.toBeUndefined()
    expect(installArtifact).toHaveBeenCalledTimes(2)
  })

  it('does not release the last caller until the install it cancelled has drained', async () => {
    let finishDrain: (() => void) | undefined
    installArtifact.mockImplementationOnce(
      (_artifact, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              finishDrain = () => reject(signal.reason)
            },
            { once: true }
          )
        })
    )
    const controller = new AbortController()

    const only = ensureArtifact(controller.signal)
    await vi.waitFor(() => expect(installArtifact).toHaveBeenCalledOnce())
    let settled = false
    only.catch(() => {
      settled = true
    })
    controller.abort(new Error('cancelled'))
    await vi.waitFor(() => expect(finishDrain).toBeDefined())
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)

    finishDrain?.()
    await expect(only).rejects.toThrow('cancelled')
  })
})

describe('shared artifact removal coordination', () => {
  it('admits a reservation before a later removal can observe the artifact as unused', async () => {
    const reservation = localModelStorageService.reserveArtifacts(['onnxruntime-node'], new AbortController().signal)
    const removal = localModelStorageService.removeArtifactIfUnused('onnxruntime-node')

    const release = await reservation
    await expect(removal).resolves.toBe(false)
    expect(removeArtifact).not.toHaveBeenCalled()
    release()
  })

  it('does not remove an artifact reserved by a bundle attempt', async () => {
    const controller = new AbortController()
    const release = await localModelStorageService.reserveArtifacts(['onnxruntime-node'], controller.signal)

    await expect(localModelStorageService.removeArtifactIfUnused('onnxruntime-node')).resolves.toBe(false)
    expect(removeArtifact).not.toHaveBeenCalled()

    release()
    await expect(localModelStorageService.removeArtifactIfUnused('onnxruntime-node')).resolves.toBe(true)
    expect(removeArtifact).toHaveBeenCalledOnce()
  })

  it('waits for an active removal before granting a new reservation', async () => {
    let finishRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve
        })
    )
    const removal = localModelStorageService.removeArtifactIfUnused('onnxruntime-node')
    await vi.waitFor(() => expect(finishRemoval).toBeDefined())

    let acquired = false
    const reservation = localModelStorageService
      .reserveArtifacts(['onnxruntime-node'], new AbortController().signal)
      .then((release) => {
        acquired = true
        return release
      })
    await Promise.resolve()
    expect(acquired).toBe(false)

    finishRemoval?.()
    await expect(removal).resolves.toBe(true)
    const release = await reservation
    expect(acquired).toBe(true)
    release()
  })

  it('coalesces concurrent removals into one artifact deletion', async () => {
    let finishRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve
        })
    )

    const first = localModelStorageService.removeArtifactIfUnused('onnxruntime-node')
    const second = localModelStorageService.removeArtifactIfUnused('onnxruntime-node')
    await vi.waitFor(() => expect(finishRemoval).toBeDefined())

    expect(removeArtifact).toHaveBeenCalledOnce()
    finishRemoval?.()
    await expect(Promise.all([first, second])).resolves.toEqual([true, true])
  })

  it('waits for an aborted install to drain before deleting the artifact', async () => {
    let finishInstall: (() => void) | undefined
    installArtifact.mockImplementationOnce(
      (_artifact, signal: AbortSignal) =>
        new Promise<void>((_resolve, reject) => {
          signal.addEventListener(
            'abort',
            () => {
              finishInstall = () => reject(signal.reason)
            },
            { once: true }
          )
        })
    )
    const install = ensureArtifact(new AbortController().signal)
    await vi.waitFor(() => expect(installArtifact).toHaveBeenCalledOnce())

    const removal = localModelStorageService.removeArtifactIfUnused('onnxruntime-node')
    await vi.waitFor(() => expect(finishInstall).toBeDefined())
    expect(removeArtifact).not.toHaveBeenCalled()

    finishInstall?.()
    await expect(install).rejects.toThrow('shared artifact removed')
    await expect(removal).resolves.toBe(true)
    expect(removeArtifact).toHaveBeenCalledOnce()
  })

  it('can cancel while waiting for an active removal', async () => {
    let finishRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve
        })
    )
    const removal = localModelStorageService.removeArtifactIfUnused('onnxruntime-node')
    await vi.waitFor(() => expect(finishRemoval).toBeDefined())
    const controller = new AbortController()

    const reservation = localModelStorageService.reserveArtifacts(['onnxruntime-node'], controller.signal)
    controller.abort(new Error('bundle download cancelled'))

    await expect(reservation).rejects.toThrow('bundle download cancelled')
    finishRemoval?.()
    await expect(removal).resolves.toBe(true)
  })

  it('allows reservation and removal to retry after a failed deletion', async () => {
    let failRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          failRemoval = () => reject(new Error('disk busy'))
        })
    )
    const removal = localModelStorageService.removeArtifactIfUnused('onnxruntime-node')
    void removal.catch(() => {})
    await vi.waitFor(() => expect(failRemoval).toBeDefined())
    const reservation = localModelStorageService.reserveArtifacts(['onnxruntime-node'], new AbortController().signal)

    failRemoval?.()

    await expect(removal).rejects.toThrow('disk busy')
    const release = await reservation
    release()

    await expect(localModelStorageService.removeArtifactIfUnused('onnxruntime-node')).resolves.toBe(true)
    expect(removeArtifact).toHaveBeenCalledTimes(2)
  })

  it('does not start an install while the artifact directory is being removed', async () => {
    let finishRemoval: (() => void) | undefined
    removeArtifact.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishRemoval = resolve
        })
    )
    const removal = localModelStorageService.removeArtifactIfUnused('onnxruntime-node')
    await vi.waitFor(() => expect(finishRemoval).toBeDefined())

    const install = ensureArtifact(new AbortController().signal)
    expect(installArtifact).not.toHaveBeenCalled()

    finishRemoval?.()
    await removal
    await install
    expect(installArtifact).toHaveBeenCalledOnce()
  })
})

describe('chatDownloadSize', () => {
  it('credits validated .part chunks against remaining weight bytes and ignores mismatched partials', () => {
    const sha = 'a'.repeat(64)
    const chunkBytes = 8 * 1024 * 1024
    const total = 20 * 1024 * 1024
    const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
    const { bundle: chatBundle } = materializeChatModel({
      ...source,
      id: 'chat-resume',
      files: [{ ...source.files[0], relPath: 'model.gguf', sha256: sha, sizeBytes: total }]
    })
    const dir = localModelStorageService.bundleInstallDir(chatBundle)
    artifactInstalled.mockReturnValue(true)

    expect(localModelStorageService.chatDownloadSize(chatBundle)).toEqual({
      weights: total,
      archives: 0,
      extracted: 0
    })

    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'model.gguf.part'), Buffer.alloc(total))
    writeFileSync(
      path.join(dir, 'model.gguf.part.json'),
      JSON.stringify({ sha256: sha, total, chunkBytes, completed: [0] })
    )
    expect(localModelStorageService.chatDownloadSize(chatBundle)).toEqual({
      weights: total - chunkBytes,
      archives: 0,
      extracted: 0
    })

    writeFileSync(
      path.join(dir, 'model.gguf.part.json'),
      JSON.stringify({ sha256: 'b'.repeat(64), total, chunkBytes, completed: [0] })
    )
    expect(localModelStorageService.chatDownloadSize(chatBundle)).toEqual({
      weights: total,
      archives: 0,
      extracted: 0
    })
  })

  it('isolates bundleRootDir per dynamic cloud model via rootSubdir', () => {
    const source = bundledLocalModels.models[0]
    const first = materializeChatModel({ ...source, id: 'cloud-a' }).bundle
    const second = materializeChatModel({ ...source, id: 'cloud-b' }).bundle

    const dirA = localModelStorageService.bundleRootDir(first)
    const dirB = localModelStorageService.bundleRootDir(second)

    expect(path.basename(dirA)).toBe('cloud-a')
    expect(path.basename(dirB)).toBe('cloud-b')
    expect(path.dirname(dirA)).toBe(path.dirname(dirB))
  })
})
