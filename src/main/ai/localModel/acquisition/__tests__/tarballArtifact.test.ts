import { createHash } from 'node:crypto'
import fs, { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { net } from 'electron'
import JSZip from 'jszip'
import type * as Tar from 'tar'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ArtifactModule from '../runtimeArtifacts'

const FAKE_PLATFORM = 'linux'
const FAKE_ARCH = 'x64'
// sha256 of FAKE_TARBALL_CONTENT (see FIXTURE_ARTIFACT below) — precomputed with:
// printf 'fake-onnxruntime-node-tarball-fixture' | shasum -a 256
const FAKE_TARBALL_CONTENT = Buffer.from('fake-onnxruntime-node-tarball-fixture')

/** A fixture artifact pinned to the fake platform, so the suite is independent of the real
 * catalog's checksum and of the machine it runs on. */
const { extractMock, FIXTURE_ARTIFACT, installSettingsMock } = vi.hoisted(() => ({
  extractMock: vi.fn(),
  installSettingsMock: { githubMirror: '', npmRegistry: '' },
  FIXTURE_ARTIFACT: {
    id: 'onnxruntime-node' as const,
    version: '1.25.1',
    installDirKey: 'feature.onnxruntime.binary' as const,
    platforms: {
      'linux-x64': {
        packageName: 'onnxruntime-node',
        tarballSha256: '5576b1313abe30c692fdc1b79cb6763292e7c69664dacb4a33906e98616da392',
        tarballPrefix: 'package/bin/napi-v6/linux/x64/',
        installSubdir: 'napi-v6/linux/x64',
        entryFile: 'onnxruntime_binding.node',
        supportFiles: ['libonnxruntime.so.1']
      }
    }
  }
}))

let toolchainDir: string
let fixture: ArtifactModule.SharedArtifact

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  const result = mockApplicationFactory({
    PreferenceService: { get: () => installSettingsMock }
  })
  const originalGetPath = result.application.getPath.getMockImplementation()!
  result.application.getPath.mockImplementation((key: string, filename?: string) => {
    if (key === 'feature.onnxruntime.binary' || key === 'feature.llama_server.binary')
      return filename ? path.join(toolchainDir, filename) : toolchainDir
    return originalGetPath(key, filename)
  })
  return result
})

// Not testing tar's own parsing (verified separately against the real package) — simulate
// what a real extraction would produce: the platform's files under `cwd`.
vi.mock('tar', () => ({ extract: extractMock }))

vi.mock('../runtimeArtifacts', async (importOriginal) => {
  const actual = await importOriginal<typeof ArtifactModule>()
  return {
    ...actual,
    getSharedArtifact: (id: ArtifactModule.SharedArtifactId) =>
      id === 'llama-server' ? actual.getSharedArtifact(id) : fixture
  }
})

const { SHARED_ARTIFACTS, isArtifactSupported, getRuntimeRelease } = await import('../runtimeArtifacts')
const { runtimeArtifactManager } = await import('../../installation/RuntimeArtifactManager')
const {
  llamaServerCudaPaths,
  artifactEntryPath,
  hasDriftedRuntimeReceipt,
  installedArtifactVersion,
  installExtractedFiles,
  artifactStagingDir,
  platformFilesInstalled,
  removeArtifact,
  restoreRuntimeFiles,
  sweepArtifactStaging
} = await import('../runtimeStorage')
const { loggerService } = await import('@logger')
const { artifactRegistryOrder, installRuntimeArchive } = await import('../tarballArtifact')

/** A `net.fetch` Response shell streaming `content`. */
function tarballResponse(content: Buffer) {
  return {
    ok: true,
    headers: { get: (h: string) => (h === 'content-length' ? String(content.length) : null) },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(content)
        controller.close()
      }
    })
  }
}

const ensure = async (
  signal = new AbortController().signal,
  registryOrder: ['npmjs' | 'npmmirror', ...Array<'npmjs' | 'npmmirror'>] = ['npmjs', 'npmmirror']
) => {
  const [plan] = runtimeArtifactManager.plan(['onnxruntime-node'], 'cuda')
  if (plan) await runtimeArtifactManager.ensure(plan, signal, undefined, registryOrder)
}
const isReady = () => runtimeArtifactManager.isReady('onnxruntime-node')

describe('shared artifact acquisition', () => {
  const originalPlatform = process.platform
  const originalArch = process.arch

  beforeEach(() => {
    vi.clearAllMocks()
    fixture = FIXTURE_ARTIFACT
    installSettingsMock.githubMirror = ''
    installSettingsMock.npmRegistry = ''
    toolchainDir = mkdtempSync(path.join(tmpdir(), 'onnxruntime-binary-test-'))
    Object.defineProperty(process, 'platform', { value: FAKE_PLATFORM, writable: true })
    Object.defineProperty(process, 'arch', { value: FAKE_ARCH, writable: true })
    vi.mocked(net.fetch).mockImplementation((async () =>
      tarballResponse(FAKE_TARBALL_CONTENT)) as unknown as typeof net.fetch)
    // Simulate a successful extraction: write the files a real `tar.extract` would.
    extractMock.mockImplementation(async ({ cwd }: { cwd: string }) => {
      const fs = await import('node:fs/promises')
      await fs.mkdir(cwd, { recursive: true })
      await fs.writeFile(path.join(cwd, 'onnxruntime_binding.node'), 'binding')
      await fs.writeFile(path.join(cwd, 'libonnxruntime.so.1'), 'sharedlib')
    })
  })

  it('installs both video tools from a pinned tar.xz without a system xz executable', async () => {
    // A tar with executable ffmpeg, ffprobe and one unrelated file, compressed with xz.
    const bytes = Buffer.from(
      '/Td6WFoAAATm1rRGAgAhARYAAAB0L+Wj4Cf/AH1dADNhsOBmblQOzX+ffPmuCXbv1bvCEABKq4C/0yer+vM+E3bcAoPUqbDUiLW1MqHa7ZCiI144+4yr7ZyiCyeFh4Aj5YJ5xuE0zRtR1Kto6cKPoOIYE8ZvRGQ/96/Rko7ty1r3NSAPkSVpdn9Fn3Wpqlglk1TcfEAprt6vvOwAAAAAAA+cCt11peSiAAGZAYBQAABtIrlFscRn+wIAAAAABFla',
      'base64'
    )
    Object.defineProperty(process, 'platform', { value: originalPlatform })
    Object.defineProperty(process, 'arch', { value: originalArch })
    const { extract } = await vi.importActual<typeof Tar>('tar')
    extractMock.mockImplementationOnce(extract)
    vi.mocked(net.fetch).mockResolvedValueOnce(tarballResponse(bytes) as unknown as Response)
    const platform = {
      ...FIXTURE_ARTIFACT.platforms['linux-x64'],
      tarballPrefix: '',
      installSubdir: 'video',
      entryFile: 'ffmpeg',
      supportFiles: ['ffprobe'],
      tarballSha256: createHash('sha256').update(bytes).digest('hex'),
      tarballUrls: ['https://example.com/video.tar.xz']
    }
    await installRuntimeArchive(
      { artifact: FIXTURE_ARTIFACT, archive: platform },
      new AbortController().signal,
      undefined,
      ['npmjs', 'npmmirror']
    )
    expect(fs.readdirSync(path.join(toolchainDir, 'video')).sort()).toEqual(['.runtime.json', 'ffmpeg', 'ffprobe'])
    expect(fs.readFileSync(path.join(toolchainDir, 'video', 'ffprobe'), 'utf8')).toBe('ffprobe')
  })

  /** A gzipped tarball under `pkg/` holding `files`, plus `links` as real symlink entries. */
  async function tarWithLinks(files: Record<string, string>, links: Record<string, string>): Promise<Buffer> {
    const { create } = await vi.importActual<typeof Tar>('tar')
    const src = mkdtempSync(path.join(tmpdir(), 'tar-links-src-'))
    fs.mkdirSync(path.join(src, 'pkg'))
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(src, 'pkg', name), content)
    for (const [name, target] of Object.entries(links)) fs.symlinkSync(target, path.join(src, 'pkg', name))
    const out = path.join(src, 'pkg.tar.gz')
    await create({ gzip: true, cwd: src, file: out }, ['pkg'])
    const bytes = fs.readFileSync(out)
    rmSync(src, { recursive: true, force: true })
    return bytes
  }

  async function installTar(bytes: Buffer, entryFile: string, supportFiles: string[]) {
    const { extract } = await vi.importActual<typeof Tar>('tar')
    extractMock.mockImplementationOnce(extract)
    vi.mocked(net.fetch).mockResolvedValueOnce(tarballResponse(bytes) as unknown as Response)
    const platform = {
      ...FIXTURE_ARTIFACT.platforms['linux-x64'],
      tarballPrefix: 'pkg/',
      installSubdir: 'links',
      entryFile,
      supportFiles,
      tarballSha256: createHash('sha256').update(bytes).digest('hex'),
      tarballUrls: ['https://example.com/server.tar.gz']
    }
    await installRuntimeArchive(
      { artifact: FIXTURE_ARTIFACT, archive: platform },
      new AbortController().signal,
      undefined,
      ['npmjs', 'npmmirror']
    )
  }

  it('installs library names that link through another link, as llama.cpp release archives do', async () => {
    const bytes = await tarWithLinks(
      { 'llama-server': 'server', 'libggml-metal.1.1.1.dylib': 'metal' },
      { 'libggml-metal.dylib': 'libggml-metal.1.dylib', 'libggml-metal.1.dylib': 'libggml-metal.1.1.1.dylib' }
    )
    await installTar(bytes, 'llama-server', [
      'libggml-metal.1.1.1.dylib',
      'libggml-metal.1.dylib',
      'libggml-metal.dylib'
    ])
    const dir = path.join(toolchainDir, 'links')
    expect(fs.readFileSync(path.join(dir, 'libggml-metal.dylib'), 'utf8')).toBe('metal')
    expect(fs.lstatSync(path.join(dir, 'libggml-metal.dylib')).isSymbolicLink()).toBe(true)
  })

  it('refuses an archive link that points at a file the artifact does not declare', async () => {
    const bytes = await tarWithLinks({ 'llama-server': 'server' }, { 'libggml.dylib': '../../outside.dylib' })
    await expect(installTar(bytes, 'llama-server', ['libggml.dylib'])).rejects.toThrow(/points outside the artifact/)
    expect(existsSync(path.join(toolchainDir, 'links', 'llama-server'))).toBe(false)
  })

  it('installs only the declared files from a verified flat zip', async () => {
    const archive = new JSZip()
    archive.file('llama-server.exe', 'server')
    archive.file('mtmd.dll', 'projector library')
    archive.file('unrelated.exe', 'another tool')
    const bytes = await archive.generateAsync({ type: 'nodebuffer' })
    vi.mocked(net.fetch).mockResolvedValueOnce(tarballResponse(bytes) as unknown as Response)
    const platform = {
      ...FIXTURE_ARTIFACT.platforms['linux-x64'],
      tarballPrefix: '',
      installSubdir: 'zip',
      entryFile: 'llama-server.exe',
      supportFiles: ['mtmd.dll'],
      tarballSha256: createHash('sha256').update(bytes).digest('hex'),
      tarballUrls: ['https://example.com/server.zip']
    }
    await installRuntimeArchive(
      { artifact: FIXTURE_ARTIFACT, archive: platform },
      new AbortController().signal,
      undefined,
      ['npmjs', 'npmmirror']
    )
    expect(fs.readdirSync(path.join(toolchainDir, 'zip')).sort()).toEqual([
      '.runtime.json',
      'llama-server.exe',
      'mtmd.dll'
    ])
    expect(fs.readFileSync(path.join(toolchainDir, 'zip', 'mtmd.dll'), 'utf8')).toBe('projector library')
  })

  afterEach(async () => {
    await removeArtifact(fixture)
    Object.defineProperty(process, 'platform', { value: originalPlatform })
    Object.defineProperty(process, 'arch', { value: originalArch })
    rmSync(toolchainDir, { recursive: true, force: true })
  })

  it('reports not ready before anything is downloaded', () => {
    expect(isReady()).toBe(false)
  })

  it('reports unavailable on a platform the artifact ships nothing for', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    Object.defineProperty(process, 'arch', { value: 'x64' }) // absent from the fixture matrix

    expect(isArtifactSupported(FIXTURE_ARTIFACT)).toBe(false)
    expect(isReady()).toBe(false)
  })

  it('enforces the runtime minimum macOS version before offering installation', () => {
    const artifact = {
      ...FIXTURE_ARTIFACT,
      platforms: { 'darwin-arm64': FIXTURE_ARTIFACT.platforms['linux-x64'] },
      minimumMacOS: '26.2'
    }
    vi.stubGlobal('process', { ...process, platform: 'darwin', arch: 'arm64', getSystemVersion: () => '26.1' })
    expect(isArtifactSupported(artifact)).toBe(false)
    vi.stubGlobal('process', { ...process, platform: 'darwin', arch: 'arm64', getSystemVersion: () => '26.2' })
    expect(isArtifactSupported(artifact)).toBe(true)
    vi.stubGlobal('process', { ...process, platform: 'darwin', arch: 'arm64', getSystemVersion: () => '27.0' })
    expect(isArtifactSupported(artifact)).toBe(true)
    vi.stubGlobal('process', { ...process, platform: 'darwin', arch: 'arm64', getSystemVersion: undefined })
    expect(isArtifactSupported(artifact)).toBe(false)
    vi.unstubAllGlobals()
  })

  it('resolves the entry file under the platform install dir', () => {
    expect(artifactEntryPath(FIXTURE_ARTIFACT)).toBe(
      path.join(toolchainDir, 'napi-v6', FAKE_PLATFORM, FAKE_ARCH, 'onnxruntime_binding.node')
    )
  })

  it('downloads, verifies, extracts, and installs the binary; it becomes ready', async () => {
    await ensure()

    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(extractMock).toHaveBeenCalledTimes(1)
    expect(isReady()).toBe(true)
    // The staging dir must not survive the download — not even as an empty shell.
    expect(existsSync(path.join(toolchainDir, '.tmp'))).toBe(false)
  })

  it('keeps a repaired archive unavailable until its new entry lands', async () => {
    const archive = FIXTURE_ARTIFACT.platforms['linux-x64']
    const entry = artifactEntryPath(FIXTURE_ARTIFACT)
    fs.mkdirSync(path.dirname(entry), { recursive: true })
    fs.writeFileSync(entry, 'old binding')
    const staging = artifactStagingDir(FIXTURE_ARTIFACT)
    fs.mkdirSync(staging, { recursive: true })
    fs.writeFileSync(path.join(staging, archive.supportFiles[0]), 'library')

    await expect(installExtractedFiles(FIXTURE_ARTIFACT, staging, archive)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(isReady()).toBe(false)
    await ensure()
    expect(fs.readFileSync(entry, 'utf8')).toBe('binding')
    expect(isReady()).toBe(true)
  })

  it('skips an archive completed by another caller after preflight', async () => {
    const [plan] = runtimeArtifactManager.plan(['onnxruntime-node'], undefined)
    await ensure()
    vi.mocked(net.fetch).mockClear()

    await runtimeArtifactManager.ensure(plan, new AbortController().signal, undefined, ['npmjs', 'npmmirror'])

    expect(net.fetch).not.toHaveBeenCalled()
    expect(extractMock).toHaveBeenCalledOnce()
  })

  it('coalesces concurrent callers into a single download', async () => {
    const { signal } = new AbortController()

    await Promise.all([ensure(signal), ensure(signal)])

    expect(net.fetch).toHaveBeenCalledTimes(1)
    expect(extractMock).toHaveBeenCalledTimes(1)
  })

  it('tries npmjs first when requested', async () => {
    await ensure()

    expect(vi.mocked(net.fetch).mock.calls[0][0]).toContain('registry.npmjs.org')
  })

  it('tries npmmirror.com first when requested', async () => {
    await ensure(new AbortController().signal, ['npmmirror', 'npmjs'])

    expect(vi.mocked(net.fetch).mock.calls[0][0]).toContain('registry.npmmirror.com')
  })

  it('installs a scoped package from its registry tarball URL', async () => {
    const artifact = {
      ...FIXTURE_ARTIFACT,
      platforms: {
        'linux-x64': { ...FIXTURE_ARTIFACT.platforms['linux-x64'], packageName: '@scope/runtime-linux-x64' }
      }
    }

    await installRuntimeArchive(
      { artifact: artifact, archive: getRuntimeRelease(artifact)!.base },
      new AbortController().signal,
      undefined,
      ['npmjs', 'npmmirror']
    )

    expect(vi.mocked(net.fetch).mock.calls[0][0]).toBe(
      'https://registry.npmjs.org/@scope/runtime-linux-x64/-/runtime-linux-x64-1.25.1.tgz'
    )
    expect(fs.readFileSync(artifactEntryPath(artifact), 'utf8')).toBe('binding')
  })

  it('revalidates an offline copy on startup but refuses changed bytes', async () => {
    await ensure()
    const entry = artifactEntryPath(fixture)
    const copy = entry + '.copy'
    fs.copyFileSync(entry, copy)
    fs.renameSync(copy, entry)
    expect(isReady()).toBe(false)
    expect(hasDriftedRuntimeReceipt(fixture)).toBe(true)
    expect(await restoreRuntimeFiles(fixture)).toBe(true)
    expect(isReady()).toBe(true)
    expect(hasDriftedRuntimeReceipt(fixture)).toBe(false)
    expect(await restoreRuntimeFiles(fixture)).toBe(false)
    fs.writeFileSync(entry, 'changed')
    expect(hasDriftedRuntimeReceipt(fixture)).toBe(true)
    expect(await restoreRuntimeFiles(fixture)).toBe(false)
    expect(isReady()).toBe(false)
  })

  it('ignores metadata-only ctimeMs changes for new and legacy 4-part receipts', async () => {
    await ensure()
    const entry = artifactEntryPath(fixture)
    const dir = path.dirname(entry)
    const receiptPath = path.join(dir, '.runtime.json')
    const statBefore = fs.statSync(entry)

    const initialReceipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'))
    const initialIdentity = initialReceipt.files[path.basename(entry)].identity
    expect(initialIdentity.split(':')).toHaveLength(3)

    // Metadata-only chmod toggles the writable bit (cross-platform on POSIX and Windows)
    // to update ctimeMs while leaving size, inode, and mtimeMs intact.
    fs.chmodSync(entry, statBefore.mode ^ 0o200)
    try {
      expect(isReady()).toBe(true)
      expect(installedArtifactVersion(fixture)).toBe(fixture.version)
      expect(hasDriftedRuntimeReceipt(fixture)).toBe(false)

      // Legacy 4-part receipts (size:ino:ctimeMs:mtimeMs) remain compatible when only ctimeMs drifted.
      const [size, ino, mtimeMs] = initialIdentity.split(':')
      initialReceipt.files[path.basename(entry)].identity = `${size}:${ino}:1:${mtimeMs}`
      fs.writeFileSync(receiptPath, JSON.stringify(initialReceipt))

      expect(isReady()).toBe(true)
      expect(installedArtifactVersion(fixture)).toBe(fixture.version)
      expect(hasDriftedRuntimeReceipt(fixture)).toBe(false)
    } finally {
      fs.chmodSync(entry, statBefore.mode)
    }

    // Missing or truncated files cannot be restored by rehashing and must not trigger drifted recovery.
    fs.truncateSync(entry)
    expect(isReady()).toBe(false)
    expect(hasDriftedRuntimeReceipt(fixture)).toBe(false)
  })

  it('emits deduped diagnostics only when an existing runtime is unready and isolates restore phase warnings', async () => {
    const warn = vi.spyOn(loggerService.withContext('runtimeStorage'), 'warn')
    try {
      warn.mockClear()

      // Genuinely uninstalled runtimes must not log a warning.
      expect(isReady()).toBe(false)
      expect(warn).not.toHaveBeenCalled()

      await ensure()
      const entry = artifactEntryPath(fixture)
      const dir = path.dirname(entry)
      const receiptPath = path.join(dir, '.runtime.json')
      const validReceipt = fs.readFileSync(receiptPath, 'utf8')
      const supportName = FIXTURE_ARTIFACT.platforms['linux-x64'].supportFiles[0]
      const support = path.join(dir, supportName)

      // Missing receipt with entryFile present.
      warn.mockClear()
      fs.rmSync(receiptPath)
      expect(isReady()).toBe(false)
      expect(isReady()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ artifact: fixture.id, reason: 'receipt_missing' })
      )

      // Corrupted JSON receipt.
      warn.mockClear()
      fs.writeFileSync(receiptPath, '{bad json')
      expect(isReady()).toBe(false)
      expect(isReady()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ artifact: fixture.id, reason: 'receipt_invalid' })
      )

      // Release mismatch receipt.
      warn.mockClear()
      const mismatched = JSON.parse(validReceipt)
      mismatched.release = 'other-release'
      fs.writeFileSync(receiptPath, JSON.stringify(mismatched))
      expect(isReady()).toBe(false)
      expect(isReady()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ artifact: fixture.id, reason: 'release_mismatch' })
      )

      // Restore valid receipt and verify missing file warning + reinstall clearing.
      fs.writeFileSync(receiptPath, validReceipt)
      warn.mockClear()
      fs.rmSync(support)
      expect(isReady()).toBe(false)
      expect(isReady()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          artifact: fixture.id,
          reason: 'file_missing',
          file: supportName
        })
      )

      // Reinstalling clears the dedupe entry so a subsequent failure is logged again.
      await ensure()
      warn.mockClear()
      fs.rmSync(support)
      expect(isReady()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          artifact: fixture.id,
          reason: 'file_missing',
          file: supportName
        })
      )

      // Restore-phase failure logs separately and must not evict the check-phase dedupe entry.
      warn.mockClear()
      fs.writeFileSync(support, 'corrupted')
      expect(isReady()).toBe(false)
      expect(isReady()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          artifact: fixture.id,
          reason: 'identity_mismatch',
          file: supportName
        })
      )

      expect(await restoreRuntimeFiles(fixture)).toBe(false)
      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({
          artifact: fixture.id,
          reason: 'restore_hash_mismatch',
          file: supportName
        })
      )

      expect(isReady()).toBe(false)
      expect(warn).toHaveBeenCalledTimes(2)
    } finally {
      warn.mockRestore()
    }
  })

  it('propagates optional archive extraction failures', async () => {
    await ensure()
    const base = FIXTURE_ARTIFACT.platforms['linux-x64']
    fixture = {
      ...FIXTURE_ARTIFACT,
      platforms: { 'linux-x64': { ...base, accelerators: { cuda: [{ ...base, installSubdir: 'gpu' }] } } }
    }
    extractMock.mockRejectedValueOnce(new Error('cannot extract'))
    await expect(ensure()).rejects.toThrow('cannot extract')
    expect(isReady()).toBe(true)
  })

  it('rejects stale releases and changed or empty files even when all paths exist', async () => {
    await ensure()
    const archive = FIXTURE_ARTIFACT.platforms['linux-x64']
    expect(platformFilesInstalled({ ...fixture, version: '2.0' }, archive)).toBe(false)
    expect(platformFilesInstalled(fixture, { ...archive, tarballSha256: 'a'.repeat(64) })).toBe(false)
    const entry = artifactEntryPath(fixture)
    fs.writeFileSync(entry, 'changed')
    expect(isReady()).toBe(false)
    await ensure()
    expect(isReady()).toBe(true)
    fs.truncateSync(path.join(path.dirname(entry), archive.supportFiles[0]))
    expect(isReady()).toBe(false)
  })

  it('credits only matching runtime chunks and rechecks space if a mirror ignores Range', async () => {
    const chunkBytes = 8 * 1024 * 1024
    const total = 2 * chunkBytes
    const archive = { ...FIXTURE_ARTIFACT.platforms['linux-x64'], downloadBytes: total, installedBytes: 123 }
    fixture = { ...FIXTURE_ARTIFACT, platforms: { 'linux-x64': archive } }
    const plans = runtimeArtifactManager.plan(['onnxruntime-node'], undefined)
    const dir = artifactStagingDir(fixture)
    fs.mkdirSync(dir, { recursive: true })
    const part = path.join(dir, 'onnxruntime-node-1.25.1.tgz.part')
    fs.writeFileSync(part, Buffer.alloc(total))
    const meta = (sha256: string) =>
      fs.writeFileSync(part + '.json', JSON.stringify({ sha256, total, chunkBytes, completed: [0] }))
    meta('0'.repeat(64))
    expect(runtimeArtifactManager.downloadSize(plans)).toEqual({
      archives: total,
      extracted: 123,
      breakdown: { runtime: total, decoder: 0, accelerator: 0 }
    })
    meta(archive.tarballSha256)
    expect(runtimeArtifactManager.downloadSize(plans)).toEqual({
      archives: chunkBytes,
      extracted: 123,
      breakdown: { runtime: chunkBytes, decoder: 0, accelerator: 0 }
    })
    const space = vi.spyOn(fs.promises, 'statfs').mockResolvedValue({ bavail: chunkBytes, bsize: 1 } as fs.StatsFs)
    try {
      await expect(ensure()).rejects.toMatchObject({ code: 'ENOSPC' })
      expect(space).toHaveBeenCalled()
      expect(extractMock).not.toHaveBeenCalled()
    } finally {
      space.mockRestore()
    }
  })

  it.each(['EACCES', 'ENOSPC'])(
    'reports %s during optional GPU transfer without losing CPU readiness',
    async (code) => {
      await ensure()
      const base = FIXTURE_ARTIFACT.platforms['linux-x64']
      const gpu = { ...base, packageName: 'gpu-backend', installSubdir: 'gpu' }
      fixture = { ...FIXTURE_ARTIFACT, platforms: { 'linux-x64': { ...base, accelerators: { cuda: [gpu] } } } }
      vi.mocked(net.fetch)
        .mockClear()
        .mockRejectedValue(Object.assign(new Error('local write failed'), { code }))
      await expect(ensure()).rejects.toMatchObject({ code })
      expect(net.fetch).toHaveBeenCalledOnce()
      expect(isReady()).toBe(true)
    }
  )

  it('requires the CUDA binding and its companion library together', async () => {
    const { getSharedArtifact } = await import('../runtimeArtifacts')
    const id = 'llama-server'
    const release = getRuntimeRelease(getSharedArtifact(id))!
    const [library, binding] = release.accelerators!.cuda!
    const writeArchive = async (archive: ArtifactModule.RuntimeArchive) => {
      const dir = path.join(toolchainDir, '.tmp', archive.installSubdir)
      fs.mkdirSync(dir, { recursive: true })
      for (const name of [archive.entryFile, ...archive.supportFiles]) fs.writeFileSync(path.join(dir, name), 'fixture')
      await installExtractedFiles(getSharedArtifact(id), dir, archive)
    }
    await writeArchive(release.base)
    expect(runtimeArtifactManager.isReady(id)).toBe(true)
    expect(runtimeArtifactManager.plan([id], 'cuda')).toHaveLength(1)
    await writeArchive(binding)
    expect(llamaServerCudaPaths()).toBeUndefined()
    expect(runtimeArtifactManager.isReady(id)).toBe(true)
    expect(runtimeArtifactManager.plan([id], 'cuda')).toHaveLength(1)
    expect(runtimeArtifactManager.downloadSize(runtimeArtifactManager.plan([id], 'cuda'))).toEqual({
      archives: library.downloadBytes,
      extracted: library.installedBytes,
      breakdown: { runtime: 0, decoder: 0, accelerator: library.downloadBytes }
    })
    await writeArchive(library)
    expect(runtimeArtifactManager.plan([id], 'cuda')).toHaveLength(0)
    expect(llamaServerCudaPaths()?.plugin).toContain(binding.entryFile)
  })

  it('preserves resumable accelerator archives outside the selected backend when the base is installed', async () => {
    await ensure()
    const base = FIXTURE_ARTIFACT.platforms['linux-x64']
    const gpu = { ...base, tarballSha256: 'a'.repeat(64), installSubdir: 'vulkan', packageName: 'vulkan' }
    const artifact = { ...FIXTURE_ARTIFACT, platforms: { 'linux-x64': { ...base, accelerators: { vulkan: [gpu] } } } }
    const staging = artifactStagingDir(artifact)
    fs.mkdirSync(staging, { recursive: true })
    for (const archive of [base, gpu]) {
      const part = path.join(staging, archive.packageName + '.tgz.part')
      fs.writeFileSync(part, Buffer.alloc(16))
      fs.writeFileSync(
        part + '.json',
        JSON.stringify({ sha256: archive.tarballSha256, total: 16, chunkBytes: 8, completed: [0] })
      )
    }
    await sweepArtifactStaging(artifact, { chunkBytes: 8 })
    expect(fs.readdirSync(staging).sort()).toEqual(['vulkan.tgz.part', 'vulkan.tgz.part.json'])
  })

  it('adds a newly eligible accelerator without downloading an already-installed CPU binding again', async () => {
    await ensure()
    vi.mocked(net.fetch).mockClear()
    const base = FIXTURE_ARTIFACT.platforms['linux-x64']
    const gpu = { ...base, packageName: 'gpu-backend', installSubdir: 'gpu' }
    fixture = { ...FIXTURE_ARTIFACT, platforms: { 'linux-x64': { ...base, accelerators: { cuda: [gpu] } } } }
    await ensure()
    expect(vi.mocked(net.fetch).mock.calls.map(([url]) => String(url))).toEqual([
      'https://registry.npmjs.org/gpu-backend/-/gpu-backend-1.25.1.tgz'
    ])
    expect(existsSync(path.join(toolchainDir, 'gpu', gpu.entryFile))).toBe(true)
  })

  it('stops before optional archives if the required runtime fails verification', async () => {
    const base = FIXTURE_ARTIFACT.platforms['linux-x64']
    const gpu = { ...base, packageName: 'gpu-backend', installSubdir: 'gpu' }
    fixture = { ...FIXTURE_ARTIFACT, platforms: { 'linux-x64': { ...base, accelerators: { cuda: [gpu] } } } }
    vi.mocked(net.fetch).mockImplementation(async () => tarballResponse(Buffer.from('wrong bytes')) as Response)
    await expect(ensure()).rejects.toThrow('sha256 mismatch')
    expect(isReady()).toBe(false)
    expect(net.fetch).toHaveBeenCalledTimes(2)
    for (const [url] of vi.mocked(net.fetch).mock.calls) expect(String(url)).toContain(base.packageName)
  })

  it('keeps a verified CPU binding when both GPU mirrors return corrupt bytes', async () => {
    const base = FIXTURE_ARTIFACT.platforms['linux-x64']
    const gpu = { ...base, packageName: 'gpu-backend', installSubdir: 'gpu' }
    fixture = { ...FIXTURE_ARTIFACT, platforms: { 'linux-x64': { ...base, accelerators: { cuda: [gpu] } } } }
    vi.mocked(net.fetch).mockImplementation(
      async (url) =>
        tarballResponse(
          String(url).includes('gpu-backend') ? Buffer.from('wrong bytes') : FAKE_TARBALL_CONTENT
        ) as Response
    )
    await ensure()
    expect(isReady()).toBe(true)
    expect(existsSync(path.join(toolchainDir, 'gpu', gpu.entryFile))).toBe(false)
    expect(net.fetch).toHaveBeenCalledTimes(3)
    vi.mocked(net.fetch).mockResolvedValue(tarballResponse(FAKE_TARBALL_CONTENT) as Response)
    await ensure()
    expect(net.fetch).toHaveBeenCalledTimes(4)
    expect(existsSync(path.join(toolchainDir, 'gpu', gpu.entryFile))).toBe(true)
  })

  it('maps source preference to registry order once', () => {
    expect(artifactRegistryOrder('china-first')).toEqual(['npmmirror', 'npmjs'])
    expect(artifactRegistryOrder('global-first')).toEqual(['npmjs', 'npmmirror'])
  })

  it.each(['china-first', 'global-first'] as const)(
    'installs from the other region after a corrupt %s native archive',
    async (preference) => {
      const urls = { china: 'https://modelscope.cn/runtime.tgz', global: 'https://github.com/runtime.tgz' }
      const artifact = {
        ...FIXTURE_ARTIFACT,
        platforms: {
          'linux-x64': { ...FIXTURE_ARTIFACT.platforms['linux-x64'], tarballUrls: urls }
        }
      }
      const requested: string[] = []
      vi.mocked(net.fetch).mockImplementation((async (url) => {
        requested.push(String(url))
        return tarballResponse(requested.length === 1 ? Buffer.from('corrupt archive') : FAKE_TARBALL_CONTENT)
      }) as typeof net.fetch)

      await installRuntimeArchive(
        { artifact: artifact, archive: getRuntimeRelease(artifact)!.base },
        new AbortController().signal,
        undefined,
        artifactRegistryOrder(preference)
      )

      expect(isReady()).toBe(true)
      expect(fs.readFileSync(artifactEntryPath(artifact), 'utf8')).toBe('binding')
      expect(requested).toEqual(preference === 'china-first' ? [urls.china, urls.global] : [urls.global, urls.china])
    }
  )

  it('falls back to the second mirror when the first fails', async () => {
    vi.mocked(net.fetch)
      .mockImplementationOnce(async () => {
        throw new Error('network down')
      })
      .mockImplementationOnce((async () => tarballResponse(FAKE_TARBALL_CONTENT)) as unknown as typeof net.fetch)

    await ensure()

    expect(net.fetch).toHaveBeenCalledTimes(2)
    expect(isReady()).toBe(true)
  })

  it('falls back to the second mirror when the first serves a tarball that fails the checksum', async () => {
    // A reachable-but-wrong mirror (stale cache, error page, interception) must not be
    // terminal — the checksum is part of the attempt, so the next mirror still gets its turn.
    vi.mocked(net.fetch)
      .mockImplementationOnce((async () =>
        tarballResponse(Buffer.from('tampered content'))) as unknown as typeof net.fetch)
      .mockImplementationOnce((async () => tarballResponse(FAKE_TARBALL_CONTENT)) as unknown as typeof net.fetch)

    await ensure()

    expect(net.fetch).toHaveBeenCalledTimes(2)
    expect(vi.mocked(net.fetch).mock.calls[1][0]).toContain('registry.npmmirror.com')
    expect(isReady()).toBe(true)
  })

  it('rejects and installs nothing when every mirror fails the checksum', async () => {
    vi.mocked(net.fetch).mockImplementation((async () =>
      tarballResponse(Buffer.from('tampered content'))) as unknown as typeof net.fetch)

    await expect(ensure()).rejects.toThrow('sha256 mismatch')

    expect(extractMock).not.toHaveBeenCalled()
    expect(isReady()).toBe(false)
    // A failed download must not leave the staging dir behind either.
    expect(existsSync(path.join(toolchainDir, '.tmp'))).toBe(false)
  })

  describe('removeIfUnused', () => {
    it('deletes the installed binary', async () => {
      await ensure()

      await runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)

      expect(isReady()).toBe(false)
    })

    it('is a no-op when the binary was never downloaded', async () => {
      await expect(runtimeArtifactManager.removeIfUnused('onnxruntime-node', () => false)).resolves.toBe(true)
    })
  })

  describe('removeArtifact', () => {
    const createRemoveMock = () => vi.spyOn(fs.promises, 'rm')
    let removeMock: ReturnType<typeof createRemoveMock>

    beforeEach(() => {
      removeMock = createRemoveMock()
      Object.defineProperty(process, 'platform', { value: 'win32', writable: true })
    })

    afterEach(() => {
      vi.useRealTimers()
      removeMock.mockRestore()
    })

    it.each(['EPERM', 'EBUSY'] as const)('retries a transient Windows %s error', async (code) => {
      const transientError = Object.assign(new Error(`temporary ${code}`), { code })
      removeMock.mockRejectedValueOnce(transientError).mockResolvedValue(undefined)
      vi.useFakeTimers()

      const removal = removeArtifact(FIXTURE_ARTIFACT)
      await vi.advanceTimersByTimeAsync(50)

      await expect(removal).resolves.toBeUndefined()
      expect(removeMock).toHaveBeenCalledTimes(2)
    })

    it('retries through a longer Windows DLL release window', async () => {
      const transientError = Object.assign(new Error('still releasing'), { code: 'EPERM' })
      removeMock
        .mockRejectedValueOnce(transientError)
        .mockRejectedValueOnce(transientError)
        .mockRejectedValueOnce(transientError)
        .mockResolvedValue(undefined)
      vi.useFakeTimers()

      const removal = removeArtifact(FIXTURE_ARTIFACT)
      const completion = expect(removal).resolves.toBeUndefined()

      await vi.advanceTimersByTimeAsync(349)
      expect(removeMock).toHaveBeenCalledTimes(3)

      await vi.advanceTimersByTimeAsync(1)
      await completion
      expect(removeMock).toHaveBeenCalledTimes(4)
    })

    it('propagates the transient error after the retry budget is exhausted', async () => {
      const transientError = Object.assign(new Error('still busy'), { code: 'EBUSY' })
      removeMock.mockRejectedValue(transientError)
      vi.useFakeTimers()

      const removal = removeArtifact(FIXTURE_ARTIFACT)
      const failure = expect(removal).rejects.toBe(transientError)
      await vi.runAllTimersAsync()

      await failure
      expect(removeMock).toHaveBeenCalledTimes(5)
    })

    it('does not retry transient removal errors off Windows', async () => {
      Object.defineProperty(process, 'platform', { value: 'linux', writable: true })
      const transientError = Object.assign(new Error('temporary permission error'), { code: 'EPERM' })
      removeMock.mockRejectedValue(transientError)

      await expect(removeArtifact(FIXTURE_ARTIFACT)).rejects.toBe(transientError)
      expect(removeMock).toHaveBeenCalledOnce()
    })

    it('does not retry non-retryable Windows removal errors', async () => {
      const error = Object.assign(new Error('permission denied'), { code: 'EACCES' })
      removeMock.mockRejectedValue(error)

      await expect(removeArtifact(FIXTURE_ARTIFACT)).rejects.toBe(error)
      expect(removeMock).toHaveBeenCalledTimes(1)
    })

    it('keeps the existing behavior when the first removal succeeds', async () => {
      removeMock.mockResolvedValue(undefined)

      await expect(removeArtifact(FIXTURE_ARTIFACT)).resolves.toBeUndefined()
      expect(removeMock).toHaveBeenCalledOnce()
    })
  })

  it('prepends user-configured npmRegistry and githubMirror with fallback to default mirrors', async () => {
    installSettingsMock.npmRegistry = 'https://npm.internal.example/'
    installSettingsMock.githubMirror = 'https://ghproxy.example/'

    const npmRequested: string[] = []
    vi.mocked(net.fetch).mockImplementation((async (url) => {
      const target = String(url)
      npmRequested.push(target)
      if (target.startsWith('https://npm.internal.example/')) throw new Error('offline')
      return tarballResponse(FAKE_TARBALL_CONTENT)
    }) as unknown as typeof net.fetch)

    await installRuntimeArchive(
      { artifact: FIXTURE_ARTIFACT, archive: getRuntimeRelease(FIXTURE_ARTIFACT)!.base },
      new AbortController().signal,
      undefined,
      ['npmjs', 'npmmirror']
    )
    expect(npmRequested).toEqual([
      'https://npm.internal.example/onnxruntime-node/-/onnxruntime-node-1.25.1.tgz',
      'https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.25.1.tgz'
    ])

    rmSync(toolchainDir, { recursive: true, force: true })
    toolchainDir = mkdtempSync(path.join(tmpdir(), 'github-mirror-test-'))
    const ghRequested: string[] = []
    const ghArtifact = {
      ...FIXTURE_ARTIFACT,
      platforms: {
        'linux-x64': {
          ...FIXTURE_ARTIFACT.platforms['linux-x64'],
          tarballUrls: ['https://github.com/org/repo/releases/download/v1/runtime.tgz']
        }
      }
    }
    vi.mocked(net.fetch).mockImplementation((async (url) => {
      const target = String(url)
      ghRequested.push(target)
      if (target.startsWith('https://ghproxy.example/')) throw new Error('mirror down')
      return tarballResponse(FAKE_TARBALL_CONTENT)
    }) as unknown as typeof net.fetch)

    await installRuntimeArchive(
      { artifact: ghArtifact, archive: getRuntimeRelease(ghArtifact)!.base },
      new AbortController().signal,
      undefined,
      ['npmjs', 'npmmirror']
    )
    expect(ghRequested).toEqual([
      'https://ghproxy.example/https://github.com/org/repo/releases/download/v1/runtime.tgz',
      'https://github.com/org/repo/releases/download/v1/runtime.tgz'
    ])
  })

  it('probes mirror speed for large multi-source artifacts before downloading', async () => {
    const bigPayload = Buffer.from('x'.repeat(256))
    const { createHash } = await import('node:crypto')
    const bigSha = createHash('sha256').update(bigPayload).digest('hex')
    const largeArtifact = {
      ...FIXTURE_ARTIFACT,
      platforms: {
        'linux-x64': {
          ...FIXTURE_ARTIFACT.platforms['linux-x64'],
          tarballSha256: bigSha,
          downloadBytes: 4 * 1024 * 1024
        }
      }
    }

    const fetched: Array<{ url: string; range: string | undefined }> = []
    vi.mocked(net.fetch).mockImplementation((async (url, init?: RequestInit) => {
      const target = String(url)
      const range = (init?.headers as Record<string, string>)?.Range
      fetched.push({ url: target, range })
      if (range === 'bytes=0-1048575') {
        const delayMs = target.includes('registry.npmjs.org') ? 35 : 0
        return {
          ok: true,
          status: 206,
          headers: { get: () => null },
          body: new ReadableStream<Uint8Array>({
            async start(controller) {
              if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
              controller.enqueue(new Uint8Array(64))
              controller.close()
            }
          })
        }
      }
      return { ...tarballResponse(bigPayload), status: 200 }
    }) as unknown as typeof net.fetch)

    await installRuntimeArchive(
      { artifact: largeArtifact, archive: getRuntimeRelease(largeArtifact)!.base },
      new AbortController().signal,
      undefined,
      ['npmjs', 'npmmirror']
    )
    const fullFetch = fetched.find((f) => f.range === undefined)
    expect(fullFetch?.url).toContain('registry.npmmirror.com')
  })

  it('rejects unverified Linux libraries even when all filenames match', async () => {
    const linuxPlatform = SHARED_ARTIFACTS['llama-server'].platforms['linux-x64']
    const installDir = path.join(toolchainDir, linuxPlatform.installSubdir)
    const fsPromises = await import('node:fs/promises')
    await fsPromises.mkdir(installDir, { recursive: true })
    // Populate exactly what #26802 extracted on Linux (no libggml-rpc.so).
    for (const file of [linuxPlatform.entryFile, ...linuxPlatform.supportFiles]) {
      await fsPromises.writeFile(path.join(installDir, file), 'ok')
    }

    expect(platformFilesInstalled(FIXTURE_ARTIFACT, linuxPlatform)).toBe(false)
  })

  it('preserves validated FFmpeg archive partials on cancel and resumes without redownloading completed chunks', async () => {
    const payload = Buffer.alloc(40, 0x61)
    const { createHash } = await import('node:crypto')
    const sha256 = createHash('sha256').update(payload).digest('hex')
    const archive = new JSZip()
    archive.file('ffmpeg', 'ffmpeg-bin')
    archive.file('ffprobe', 'ffprobe-bin')
    const zipBytes = await archive.generateAsync({ type: 'nodebuffer' })
    const zipSha = createHash('sha256').update(zipBytes).digest('hex')

    const ffmpegArtifact = {
      id: 'ffmpeg' as const,
      version: '8.0',
      installDirKey: 'feature.onnxruntime.binary' as const,
      platforms: {
        'linux-x64': {
          packageName: 'ffmpeg',
          tarballSha256: zipSha,
          tarballPrefix: '',
          installSubdir: 'ffmpeg-bin',
          entryFile: 'ffmpeg',
          supportFiles: ['ffprobe'],
          downloadBytes: zipBytes.length,
          tarballUrls: ['https://example.com/ffmpeg.zip']
        }
      }
    }

    const chunkBytes = Math.ceil(zipBytes.length / 2)
    const firstAttemptRanges: string[] = []
    const retryAttemptRanges: string[] = []
    const cancelController = new AbortController()
    let attempt = 0

    vi.mocked(net.fetch).mockImplementation((async (_url, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string>)?.Range ?? ''
      if (attempt === 1) firstAttemptRanges.push(range)
      else retryAttemptRanges.push(range)

      const m = /^bytes=(\d+)-(\d+)$/.exec(range)
      if (!m) return { ...tarballResponse(zipBytes), status: 200 }
      const start = Number(m[1])
      const end = Number(m[2])
      if (attempt === 1 && start > 0) {
        cancelController.abort(new Error('cancelled after chunk 0'))
        throw cancelController.signal.reason
      }
      const slice = zipBytes.subarray(start, end + 1)
      return {
        ok: true,
        status: 206,
        headers: {
          get: (h: string) => {
            if (h.toLowerCase() === 'content-range') return `bytes ${start}-${end}/${zipBytes.length}`
            if (h.toLowerCase() === 'content-length') return String(slice.length)
            return null
          }
        },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(slice)
            controller.close()
          }
        })
      }
    }) as unknown as typeof net.fetch)

    // Attempt 1 cancels after chunk 0 completes; staging keeps .part + .part.json.
    attempt = 1
    await expect(
      installRuntimeArchive(
        { artifact: ffmpegArtifact, archive: getRuntimeRelease(ffmpegArtifact)!.base },
        cancelController.signal,
        undefined,
        ['npmjs', 'npmmirror'],
        {
          minBytes: 1,
          chunkBytes,
          concurrency: 1
        }
      )
    ).rejects.toThrow('cancelled after chunk 0')

    // Cancellation releases the last reservation, so GC may run before the next startup.
    const stale = path.join(toolchainDir, 'old-version')
    fs.mkdirSync(stale, { recursive: true })
    await removeArtifact(ffmpegArtifact)
    expect(fs.existsSync(stale)).toBe(false)
    const staging = artifactStagingDir(ffmpegArtifact)
    expect(fs.existsSync(path.join(staging, 'ffmpeg.zip.part'))).toBe(true)
    expect(fs.existsSync(path.join(staging, 'ffmpeg.zip.part.json'))).toBe(true)

    // Simulated startup sweep keeps validated partials while removing stale extract/tmp artifacts.
    fs.mkdirSync(path.join(staging, 'extract'), { recursive: true })
    fs.writeFileSync(path.join(staging, 'ffmpeg.zip.tmp-deadbeef'), 'stale')
    fs.writeFileSync(path.join(staging, 'unrelated.part'), 'junk')
    await sweepArtifactStaging(ffmpegArtifact, { chunkBytes })
    expect(fs.existsSync(path.join(staging, 'extract'))).toBe(false)
    expect(fs.existsSync(path.join(staging, 'ffmpeg.zip.tmp-deadbeef'))).toBe(false)
    expect(fs.existsSync(path.join(staging, 'unrelated.part'))).toBe(false)
    expect(fs.existsSync(path.join(staging, 'ffmpeg.zip.part'))).toBe(true)
    expect(fs.existsSync(path.join(staging, 'ffmpeg.zip.part.json'))).toBe(true)

    // Attempt 2 resumes from chunk 1 (never re-requesting chunk 0) and completes install.
    attempt = 2
    await installRuntimeArchive(
      { artifact: ffmpegArtifact, archive: getRuntimeRelease(ffmpegArtifact)!.base },
      new AbortController().signal,
      undefined,
      ['npmjs', 'npmmirror'],
      {
        minBytes: 1,
        chunkBytes,
        concurrency: 1
      }
    )

    expect(firstAttemptRanges).toContain(`bytes=0-${chunkBytes - 1}`)
    expect(retryAttemptRanges).toEqual([`bytes=${chunkBytes}-${zipBytes.length - 1}`])
    expect(fs.existsSync(path.join(toolchainDir, 'ffmpeg-bin', 'ffmpeg'))).toBe(true)
    expect(fs.existsSync(staging)).toBe(false)
    expect(sha256).toHaveLength(64)
  })
})
