import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { assert, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { LocalModelListSchema, LocalModelReleaseSchema } from '@cherrystudio/provider-registry'
import { bundledLocalModels } from '@cherrystudio/provider-registry/data'
import { providerRegistryService } from '@data/services/ProviderRegistryService'

import * as downloadEngine from '../../acquisition/downloadEngine'
import * as runtimeArtifacts from '../../acquisition/runtimeArtifacts'
import { checkGgufFileCompatibility, clearGgufMetadataCache } from '../../engines/llamaServer/ggufCompatibility'
import { materializeChatModel, runtimeUpgrade, type ModelBundle } from '../modelBundles'
import { chatCandidates, chatVersions, resolveRuntimeUpdate } from '../modelResolution'
import { chatRuntimeDir, chatDownloadSize, getBundleStatus, resolveChatDependencies } from '../modelResources'
import { runtimeArtifactManager } from '../RuntimeArtifactManager'

let installDir: string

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

/** An install an earlier release wrote under a now-superseded subdirectory. */
const LEGACY_BUNDLE: ModelBundle = { ...BUNDLE, installSubdir: 'model', legacyInstallSubdir: 'model/master' }

function writeBundleFile(relPath: string, size: number): void {
  const target = path.join(installDir, relPath)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, Buffer.alloc(size))
}

beforeEach(() => {
  vi.clearAllMocks()
  installDir = mkdtempSync(path.join(tmpdir(), 'local-model-storage-test-'))
})

afterEach(() => {
  clearGgufMetadataCache()
  vi.restoreAllMocks()
  rmSync(installDir, { recursive: true, force: true })
})

describe('GGUF installation identity', () => {
  const source = LocalModelReleaseSchema.parse({
    ...bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')!
  })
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

  async function copiedInstallation(contents: string) {
    const bundle = await stage('one')
    await storage.commitRelease(bundle)
    const file = storage.bundleFilePath(bundle, bundle.files[0])
    function replace(bytes: string) {
      writeFileSync(file + '.copy', bytes)
      renameSync(file + '.copy', file)
    }
    replace(contents)
    storage.restoreInstallations()
    expect(storage.resolveInstalledDir(bundle)).toBeNull()
    return { bundle, replace }
  }

  it('revalidates copied weights against the committed release once and leaves a pending replacement alone', async () => {
    const { bundle } = await copiedInstallation('one')
    const next = await stage('two')
    storage.restoreInstallations()
    const hash = vi.spyOn(downloadEngine, 'hashFileSha256')
    const signal = new AbortController().signal
    await expect(storage.restoreVerifiedFiles(bundle.id, signal)).resolves.toBe(true)
    storage.restoreInstallations()
    expect(storage.resolveInstalledDir(bundle)).toBe(storage.bundleInstallDir(bundle))
    expect(storage.getPendingInstallation(bundle.id)?.bundle.releaseId).toBe(next.releaseId)
    await expect(storage.restoreVerifiedFiles(bundle.id, signal)).resolves.toBe(false)
    expect(hash).toHaveBeenCalledTimes(1)
  })

  it('recovers single-file GGUF weights from the shared content directory', async () => {
    const bundle = await stage('one')
    await storage.commitRelease(bundle)
    const local = storage.bundleFilePath(bundle, bundle.files[0])
    renameSync(local, local + '.original')
    const shared = storage.bundleFilePath(bundle, bundle.files[0])
    expect(shared).not.toBe(local)
    mkdirSync(path.dirname(shared), { recursive: true })
    writeFileSync(shared, 'one')
    storage.restoreInstallations()
    await expect(storage.restoreVerifiedFiles(bundle.id, new AbortController().signal)).resolves.toBe(true)
    expect(storage.pendingBundleFiles(bundle)).toEqual([])
  })

  it.each(['corrupt', 'short', 'changed'])('keeps copied weights unavailable when %s', async (failure) => {
    const { bundle, replace } = await copiedInstallation({ corrupt: 'bad', short: 'x', changed: 'one' }[failure]!)
    const manifest = path.join(storage.bundleRootDir(bundle), 'manifest.json')
    const originalManifest = readFileSync(manifest, 'utf8')
    const original = downloadEngine.hashFileSha256
    const hash = vi.spyOn(downloadEngine, 'hashFileSha256')
    if (failure === 'changed')
      hash.mockImplementationOnce(async (...args) => {
        const digest = await original(...args)
        replace('bad')
        return digest
      })
    await expect(storage.restoreVerifiedFiles(bundle.id, new AbortController().signal)).resolves.toBe(false)
    expect(hash).toHaveBeenCalledTimes(failure === 'short' ? 0 : 1)
    expect(readFileSync(manifest, 'utf8')).toBe(originalManifest)
    storage.restoreInstallations()
    expect(storage.resolveInstalledDir(bundle)).toBeNull()
  })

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
    vi.spyOn(runtimeArtifactManager, 'isSupported').mockReturnValue(true)
    vi.spyOn(runtimeArtifactManager, 'isReady').mockImplementation((id) => id === 'llama-server')
    expect(chatRuntimeDir(bundle, false)).toBe(dir)
    expect(chatRuntimeDir(bundle, true)).toBeNull()
    expect(resolveChatDependencies(bundle, true)).toEqual({ status: 'missing_runtime', missing: ['ffmpeg'] })
    vi.mocked(runtimeArtifactManager.isSupported).mockReturnValue(false)
    expect(resolveChatDependencies(bundle, false).status).toBe('incompatible')
  })

  it('blocks installed qwen4 GGUF from legacy manifest while keeping qwen35 ready and respecting minRuntimeVersion', async () => {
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
    const buildGguf = (architecture: string, preTokenizer: string) => {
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

    const storage = localModelStorageService
    const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')
    assert(source && source.format === 'gguf' && !('runtime' in source))
    const installGguf = async (id: string, contents: Buffer, minRuntimeVersion?: string) => {
      const { bundle } = materializeChatModel({
        ...source,
        id,
        ...(minRuntimeVersion && { minRuntimeVersion }),
        files: [
          {
            ...source.files[0],
            relPath: `${id}.gguf`,
            sizeBytes: contents.length,
            sha256: createHash('sha256').update(contents).digest('hex')
          }
        ]
      })
      const dir = storage.bundleInstallDir(bundle)
      await storage.beginRelease(bundle)
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, bundle.files[0].relPath), contents)
      await storage.recordVerifiedFile(bundle, bundle.files[0])
      await storage.commitRelease(bundle)
      return { bundle, dir }
    }

    const qwen4 = await installGguf('legacy-qwen4-test', buildGguf('qwen4exp', 'qwen4'))
    const qwen35 = await installGguf('legacy-qwen35-test', buildGguf('qwen35', 'qwen35'))
    const qwen38 = await installGguf('qwen38-flash-next-test', buildGguf('qwen4exp', 'qwen35'))
    storage.restoreInstallations()
    expect(storage.getInstallation(qwen4.bundle.id)).toBeDefined()
    expect('minRuntimeVersion' in storage.getInstallation(qwen4.bundle.id)!.bundle.release).toBe(false)

    vi.spyOn(runtimeArtifactManager, 'isSupported').mockReturnValue(true)
    vi.spyOn(runtimeArtifactManager, 'isReady').mockReturnValue(true)

    expect(checkGgufFileCompatibility(path.join(qwen4.dir, qwen4.bundle.files[0].relPath), '0.0.12892')).toEqual({
      compatible: false,
      detail: "pre-tokenizer 'qwen4'"
    })
    expect(getBundleStatus(qwen4.bundle)).toEqual({ status: 'unsupported', hintCode: 'incompatible_runtime' })
    expect(resolveChatDependencies(qwen4.bundle, false)).toEqual({
      status: 'incompatible',
      reason: 'incompatible_runtime',
      detail: "pre-tokenizer 'qwen4'"
    })
    expect(chatRuntimeDir(qwen4.bundle, false)).toBeNull()

    expect(getBundleStatus(qwen35.bundle)).toEqual({ status: 'ready' })
    expect(resolveChatDependencies(qwen35.bundle, false)).toEqual({ status: 'ready', dir: qwen35.dir })
    expect(chatRuntimeDir(qwen35.bundle, false)).toBe(qwen35.dir)

    expect(getBundleStatus(qwen38.bundle)).toEqual({ status: 'ready' })
    expect(resolveChatDependencies(qwen38.bundle, false)).toEqual({ status: 'ready', dir: qwen38.dir })
    expect(chatRuntimeDir(qwen38.bundle, false)).toBe(qwen38.dir)

    const futureRelease = materializeChatModel({
      ...source,
      id: 'future-runtime-model',
      minRuntimeVersion: '0.0.13000'
    }).bundle
    expect(getBundleStatus(futureRelease)).toEqual({ status: 'unsupported', hintCode: 'incompatible_runtime' })
    expect(resolveChatDependencies(futureRelease, false)).toEqual({
      status: 'incompatible',
      reason: 'incompatible_runtime',
      detail: 'llama-server >= 0.0.13000'
    })
  })

  it('blocks withdrawn legacy pending Qwen4 .part download and allows removing retained files', async () => {
    const chunkBytes = 8 * 1024 * 1024
    const total = 20 * 1024 * 1024
    const iq2xsSha256 = '790e2aa968be66f52fd0a0c0d34d41f7f4c1695e63bdb6e72212027076a2b155'
    const storage = localModelStorageService
    const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')
    assert(source && source.format === 'gguf' && !('runtime' in source))
    const { bundle } = materializeChatModel({
      ...source,
      id: 'qwen4-35b-a3b-ud-iq2_xs',
      files: [
        {
          ...source.files[0],
          key: 'weights',
          relPath: 'UD-IQ2_XS/Qwen4-35B-A3B-UD-IQ2_XS-00001-of-00002.gguf',
          sha256: iq2xsSha256,
          sizeBytes: total
        }
      ]
    })
    await storage.beginRelease(bundle)
    const weightsPath = storage.bundleFilePath(bundle, bundle.files[0])
    mkdirSync(path.dirname(weightsPath), { recursive: true })
    writeFileSync(`${weightsPath}.part`, Buffer.alloc(total))
    writeFileSync(
      `${weightsPath}.part.json`,
      JSON.stringify({ sha256: iq2xsSha256, total, chunkBytes, completed: [0] })
    )

    storage.restoreInstallations()
    vi.spyOn(runtimeArtifactManager, 'isSupported').mockReturnValue(true)
    vi.spyOn(runtimeArtifactManager, 'isReady').mockReturnValue(true)

    expect(storage.getPendingInstallation(bundle.id)).toBeDefined()
    expect(storage.keptBundleBytes(bundle)).toBe(chunkBytes)
    expect(getBundleStatus(bundle)).toEqual({ status: 'unsupported', hintCode: 'incompatible_runtime' })

    await storage.removeBundle(bundle)
    expect(storage.getPendingInstallation(bundle.id)).toBeUndefined()
    expect(existsSync(storage.bundleRootDir(bundle))).toBe(false)
  })

  it('blocks unknown-sha256 pending .part download when its GGUF header declares qwen4 pre-tokenizer', async () => {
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
    const ggufHeader = Buffer.concat([
      header,
      encodeStringKv('general.architecture', 'qwen4exp'),
      encodeStringKv('tokenizer.ggml.pre', 'qwen4')
    ])

    const chunkBytes = 8 * 1024 * 1024
    const total = 20 * 1024 * 1024
    const unknownSha = 'd'.repeat(64)
    const storage = localModelStorageService
    const source = bundledLocalModels.models.find((m) => m.id === 'lfm2.5-1.2b-q4_k_m')
    assert(source && source.format === 'gguf' && !('runtime' in source))
    const { bundle } = materializeChatModel({
      ...source,
      id: 'unknown-qwen4-part-test',
      files: [{ ...source.files[0], key: 'weights', relPath: 'model.gguf', sha256: unknownSha, sizeBytes: total }]
    })
    await storage.beginRelease(bundle)
    const weightsPath = storage.bundleFilePath(bundle, bundle.files[0])
    const partBuf = Buffer.alloc(total)
    ggufHeader.copy(partBuf, 0)
    mkdirSync(path.dirname(weightsPath), { recursive: true })
    writeFileSync(`${weightsPath}.part`, partBuf)
    writeFileSync(`${weightsPath}.part.json`, JSON.stringify({ sha256: unknownSha, total, chunkBytes, completed: [0] }))

    vi.spyOn(runtimeArtifactManager, 'isSupported').mockReturnValue(true)
    vi.spyOn(runtimeArtifactManager, 'isReady').mockReturnValue(true)

    expect(getBundleStatus(bundle)).toEqual({ status: 'unsupported', hintCode: 'incompatible_runtime' })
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
  it('removes atomic-write partials beside bundle files without touching runtime staging', async () => {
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
    expect(existsSync(path.join(installDir, 'runtime', '.tmp'))).toBe(true)
  })

  it('is a no-op for a bundle whose directories were never created', async () => {
    await expect(localModelStorageService.sweepStaleDownloads(BUNDLE)).resolves.toBeUndefined()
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

    expect(chatDownloadSize(chatBundle, [])).toEqual({
      weights: total,
      downloadPlan: { weights: total, projector: 0, decoder: 0, runtime: 0, accelerator: 0 },
      archives: 0,
      extracted: 0
    })

    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'model.gguf.part'), Buffer.alloc(total))
    writeFileSync(
      path.join(dir, 'model.gguf.part.json'),
      JSON.stringify({ sha256: sha, total, chunkBytes, completed: [0] })
    )
    expect(chatDownloadSize(chatBundle, [])).toEqual({
      weights: total - chunkBytes,
      downloadPlan: { weights: total - chunkBytes, projector: 0, decoder: 0, runtime: 0, accelerator: 0 },
      archives: 0,
      extracted: 0
    })

    writeFileSync(
      path.join(dir, 'model.gguf.part.json'),
      JSON.stringify({ sha256: 'b'.repeat(64), total, chunkBytes, completed: [0] })
    )
    expect(chatDownloadSize(chatBundle, [])).toEqual({
      weights: total,
      downloadPlan: { weights: total, projector: 0, decoder: 0, runtime: 0, accelerator: 0 },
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

it.each(['linux-x64', 'win32-x64'] as const)(
  'pins the GitHub release for %s and restores verified files offline',
  async (target) => {
    const platform = vi.spyOn(runtimeArtifacts, 'currentPlatformKey').mockReturnValue(target)
    const contents = ['model', 'npu', 'runtime']
    const release = LocalModelReleaseSchema.parse({
      id: 'ryzen-test',
      thinkingToggle: true,
      modelId: 'qwen3-5-4b',
      name: 'test',
      group: 'test',
      format: 'gguf',
      engine: 'ryzen-hybrid-bridge',
      template: 'qwen3.5',
      functionCall: true,
      xclbin: 'Qwen3.5-4B-NPU2',
      contextWindow: 32768,
      inputModalities: ['text'],
      runtime: {
        version: '1.0.0',
        target,
        url: `https://github.com/lianshuang-photo/ryzen-hybrid-bridge/releases/download/v1.0.0/ryzen-hybrid-bridge-${target}.tgz`,
        sha256: createHash('sha256').update('runtime').digest('hex'),
        sizeBytes: 7
      },
      files: contents.slice(0, 2).map((body, i) => ({
        relPath: ['model.gguf', 'npu/model.bin'][i],
        sizeBytes: body.length,
        sha256: createHash('sha256').update(body).digest('hex'),
        sources: [{ source: 'huggingface', repo: 'test/model', revision: 'test' }]
      }))
    })
    assert(release.engine === 'ryzen-hybrid-bridge')
    const catalog = { models: [], officialProfiles: [], version: 'test', engineModels: [release] }
    const record = chatCandidates(LocalModelListSchema.parse(catalog)).get(release.id)
    assert(record)
    const { bundle } = record
    const storage = localModelStorageService
    expect(chatDownloadSize(bundle, [])?.downloadPlan).toEqual({
      weights: 8,
      runtime: 7,
      projector: 0,
      accelerator: 0,
      decoder: 0
    })
    await storage.beginRelease(bundle)
    const dir = storage.bundleInstallDir(bundle)
    mkdirSync(dir, { recursive: true })
    for (const [i, file] of bundle.files.entries()) {
      mkdirSync(path.dirname(path.join(dir, file.relPath)), { recursive: true })
      writeFileSync(path.join(dir, file.relPath), contents[i])
      await storage.recordVerifiedFile(bundle, file)
    }
    await storage.commitRelease(bundle)
    storage.restoreInstallations()
    const restored = storage.getInstallation(release.id)
    assert(restored)
    expect(restored.llmModel.functionCall).toBe(true)
    expect(chatRuntimeDir(restored.bundle, false)).toBe(dir)
    expect(restored.bundle.files.at(-1)?.urls).toEqual([
      `https://github.com/lianshuang-photo/ryzen-hybrid-bridge/releases/download/v1.0.0/ryzen-hybrid-bridge-${target}.tgz`
    ])
    const updated = {
      ...release,
      runtime: { ...release.runtime, version: '1.0.1', sha256: createHash('sha256').update('updated').digest('hex') }
    }
    const runtimeFeed = vi.spyOn(providerRegistryService, 'getLocalRuntimes')
    const candidate = {
      ...updated.runtime,
      engine: release.engine,
      url: updated.runtime.url.replace('v1.0.0/', 'v1.0.1/')
    }
    runtimeFeed.mockReturnValue({ version: 'runtime-only', engineRuntimes: [candidate] })
    const upgrade = resolveRuntimeUpdate(restored.bundle)
    expect(upgrade?.release.files).toEqual(restored.bundle.release.files)
    runtimeFeed.mockReturnValue({ version: 'incompatible', engineRuntimes: [{ ...candidate, version: '1.1.0' }] })
    expect(resolveRuntimeUpdate(restored.bundle)).toBeUndefined()
    assert(upgrade)
    expect(storage.bundleInstallDir(upgrade)).toBe(dir)
    expect(storage.pendingBundleFiles(upgrade).map((file) => file.key)).toEqual(['runtime'])
    await storage.beginRelease(upgrade)
    const archive = upgrade.files.at(-1)!
    const download = vi.fn(async (destination: string) => {
      mkdirSync(path.dirname(destination), { recursive: true })
      writeFileSync(destination, 'updated')
    })
    const ensure = () => runtimeArtifactManager.ensureArchive(archive.sha256, new AbortController().signal, download)
    await Promise.all([ensure(), ensure()])
    expect(download).toHaveBeenCalledOnce()
    expect(storage.bundleFilePath(upgrade, archive)).toBe(runtimeArtifactManager.archivePath(archive.sha256))
    await storage.recordVerifiedFile(upgrade, archive)
    storage.restoreInstallations()
    expect(storage.getInstallation(release.id)?.bundle.releaseId).toBe(bundle.releaseId)
    const staged = storage.getPendingInstallation(release.id)!.bundle
    await storage.commitRelease(staged)
    storage.restoreInstallations()
    const active = storage.getInstallation(release.id)!.bundle
    expect(active.releaseId).toBe(upgrade.releaseId)
    expect(chatRuntimeDir(active, false)).toBe(dir)
    expect(runtimeUpgrade(active, restored.bundle)).toBeUndefined()
    await runtimeArtifactManager.sweepArchives(storage.referencedArchives())
    expect(existsSync(storage.bundleFilePath(active, archive))).toBe(true)
    await storage.restoreRelease(restored)
    storage.restoreInstallations()
    const recovered = storage.getInstallation(release.id)!.bundle
    expect(recovered.releaseId).toBe(bundle.releaseId)
    expect(chatRuntimeDir(recovered, false)).toBe(dir)
    rmSync(path.join(dir, 'npu/model.bin'))
    expect(resolveChatDependencies(recovered, false)).toEqual({ status: 'missing_files', missing: ['npu/model.bin'] })
    const gpu = { ...release, xclbin: undefined, files: release.files.slice(0, 1) }
    expect(LocalModelReleaseSchema.safeParse(gpu).success).toBe(true)
    expect(LocalModelReleaseSchema.safeParse({ ...gpu, runtime: { ...gpu.runtime, version: '0.1.0' } }).success).toBe(
      false
    )
    expect(LocalModelReleaseSchema.safeParse({ ...gpu, xclbin: release.xclbin }).success).toBe(false)
    expect(LocalModelReleaseSchema.safeParse({ ...gpu, files: release.files }).success).toBe(false)
    expect(
      LocalModelReleaseSchema.safeParse({ ...gpu, runtime: { ...gpu.runtime, url: 'https://example.org/runtime.tgz' } })
        .success
    ).toBe(false)
    const changed = { ...release, runtime: { ...release.runtime, version: '../other' } }
    expect(LocalModelReleaseSchema.safeParse(changed).success).toBe(false)
    platform.mockReturnValue('darwin-arm64')
    expect(chatRuntimeDir(restored.bundle, false)).toBeNull()
  }
)
