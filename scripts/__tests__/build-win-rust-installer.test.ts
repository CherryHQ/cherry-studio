import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  APP_LOCAL_MSVC_DLLS,
  auditPeRuntimeHygiene,
  bundleAppLocalMsvcRuntime,
  computeWinInstallerSourceHash,
  discoverVcCrtDirs,
  discoverVsMsvcRedistDirs,
  parseCliArgs,
  parsePeImportedDlls,
  resolvePrebuiltOrCompileBinaries
} from '../packaging/build-win-rust-installer.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/**
 * Build a minimal valid PE32+ image containing one `.idata` section whose Import Directory
 * references `dllNames` so our PE hygiene scanner can be tested without Windows toolchains.
 */
function buildMockPe64WithImports(dllNames: string[]): Buffer {
  const buf = Buffer.alloc(0x1000, 0)
  // DOS header: MZ + e_lfanew = 0x80
  buf.writeUInt16LE(0x5a4d, 0)
  const peOff = 0x80
  buf.writeUInt32LE(peOff, 0x3c)
  // PE\0\0 + COFF header (1 section, SizeOfOptionalHeader = 240)
  buf.writeUInt32LE(0x00004550, peOff)
  buf.writeUInt16LE(1, peOff + 6)
  const optSize = 240
  buf.writeUInt16LE(optSize, peOff + 20)

  // Optional header (PE32+ magic 0x20b, NumberOfRvaAndSizes = 16)
  const optOff = peOff + 24
  buf.writeUInt16LE(0x020b, optOff)
  buf.writeUInt32LE(16, optOff + 108)
  // DataDirectory[1] (Import Table): RVA = 0x2000, Size = 0x200
  const importRva = 0x2000
  buf.writeUInt32LE(importRva, optOff + 120)
  buf.writeUInt32LE(0x200, optOff + 124)

  // Section header 0: VirtualSize = 0x400, VirtualAddress = 0x2000, RawSize = 0x400, RawPtr = 0x400
  const secOff = optOff + optSize
  buf.write('.idata', secOff, 'ascii')
  buf.writeUInt32LE(0x400, secOff + 8)
  buf.writeUInt32LE(importRva, secOff + 12)
  buf.writeUInt32LE(0x400, secOff + 16)
  const rawBase = 0x400
  buf.writeUInt32LE(rawBase, secOff + 20)

  // Write IMAGE_IMPORT_DESCRIPTOR array at rawBase, DLL name strings starting at rawBase + 0x100
  let strCursor = 0x100
  dllNames.forEach((dll, idx) => {
    const descOff = rawBase + idx * 20
    const nameRva = importRva + strCursor
    buf.writeUInt32LE(nameRva, descOff + 12)
    buf.write(`${dll}\0`, rawBase + strCursor, 'ascii')
    strCursor += dll.length + 1
  })
  return buf
}

describe('build-win-rust-installer', () => {
  it('parses PE32+ imported DLLs and blocks legacy VC++ 8.0 and dynamic CRT on static Rust binaries', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'win-rust-pe-'))
    tempDirs.push(dir)

    const cleanStatic = path.join(dir, 'cherry-launcher.exe')
    writeFileSync(cleanStatic, buildMockPe64WithImports(['KERNEL32.dll', 'USER32.dll', 'ADVAPI32.dll']))
    expect(parsePeImportedDlls(readFileSync(cleanStatic))).toEqual(['kernel32.dll', 'user32.dll', 'advapi32.dll'])
    expect(() => auditPeRuntimeHygiene(cleanStatic, { requireStaticCrt: true })).not.toThrow()

    const dynamicRust = path.join(dir, 'bad-rust.exe')
    writeFileSync(dynamicRust, buildMockPe64WithImports(['KERNEL32.dll', 'VCRUNTIME140.dll']))
    expect(() => auditPeRuntimeHygiene(dynamicRust, { requireStaticCrt: false })).not.toThrow()
    expect(() => auditPeRuntimeHygiene(dynamicRust, { requireStaticCrt: true })).toThrow('expected +crt-static')

    const legacyVc8 = path.join(dir, 'legacy-addon.node')
    writeFileSync(legacyVc8, buildMockPe64WithImports(['KERNEL32.dll', 'MSVCR80.dll']))
    expect(() => auditPeRuntimeHygiene(legacyVc8, { requireStaticCrt: false })).toThrow(
      'forbidden legacy VC++ runtime import "msvcr80.dll"'
    )
  })

  it('copies App-local MSVC 14.x runtime DLLs into the unpacked application directory', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'win-rust-msvc-'))
    tempDirs.push(dir)
    const redistDir = path.join(dir, 'redist')
    const unpackedDir = path.join(dir, 'win-unpacked')
    mkdirSync(redistDir, { recursive: true })
    mkdirSync(unpackedDir, { recursive: true })

    for (const dll of APP_LOCAL_MSVC_DLLS) {
      writeFileSync(path.join(redistDir, dll), `dll:${dll}`)
    }

    const copied = bundleAppLocalMsvcRuntime(unpackedDir, [redistDir], { requireAll: true })
    expect(copied).toEqual(APP_LOCAL_MSVC_DLLS)
    for (const dll of APP_LOCAL_MSVC_DLLS) {
      expect(readFileSync(path.join(unpackedDir, dll), 'utf8')).toBe(`dll:${dll}`)
    }

    // Missing DLLs fail loudly when requireAll is enabled.
    const emptyUnpacked = path.join(dir, 'empty-unpacked')
    mkdirSync(emptyUnpacked, { recursive: true })
    expect(() => bundleAppLocalMsvcRuntime(emptyUnpacked, [], { requireAll: true })).toThrow(
      'Missing required App-local MSVC 14.x runtime DLL(s)'
    )
  })

  it('discovers VS 18 Microsoft.VC145.CRT ahead of older VC14x redistributable folders', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'win-rust-vc145-'))
    tempDirs.push(dir)
    mkdirSync(path.join(dir, 'arm64', 'Microsoft.VC143.CRT'), { recursive: true })
    mkdirSync(path.join(dir, 'arm64', 'Microsoft.VC145.CRT'), { recursive: true })
    expect(discoverVcCrtDirs(dir, 'arm64')).toEqual([
      path.join(dir, 'arm64', 'Microsoft.VC145.CRT'),
      path.join(dir, 'arm64', 'Microsoft.VC143.CRT')
    ])
  })

  it('scans both Program Files and Program Files (x86) roots for Visual Studio 18 BuildTools CRT DLLs', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'win-rust-vs-roots-'))
    tempDirs.push(dir)
    const pf64 = path.join(dir, 'Program Files')
    const pf86 = path.join(dir, 'Program Files (x86)')
    const crtDir = path.join(
      pf86,
      'Microsoft Visual Studio',
      '18',
      'BuildTools',
      'VC',
      'Redist',
      'MSVC',
      '14.50.35710',
      'arm64',
      'Microsoft.VC145.CRT'
    )
    mkdirSync(pf64, { recursive: true })
    mkdirSync(crtDir, { recursive: true })

    expect(discoverVsMsvcRedistDirs([pf64, pf86, pf86], 'arm64')).toEqual([crtDir])
  })

  it('matches the real cherry-packager CLI for keygen --json, pack, and build-setup', () => {
    const repoRoot = path.resolve(__dirname, '../..')
    const workspaceDir = path.join(repoRoot, 'native', 'win-installer')
    const ext = process.platform === 'win32' ? '.exe' : ''
    const debugPackager = path.join(workspaceDir, 'target', 'debug', `cherry-packager${ext}`)
    if (!statSync(debugPackager, { throwIfNoEntry: false })?.isFile()) {
      execFileSync('cargo', ['build', '--bin', 'cherry-packager'], { cwd: workspaceDir, stdio: 'pipe' })
    }

    const dir = mkdtempSync(path.join(tmpdir(), 'win-rust-packager-cli-'))
    tempDirs.push(dir)
    const unpackedDir = path.join(dir, 'win-unpacked')
    const distDir = path.join(dir, 'dist')
    mkdirSync(path.join(unpackedDir, 'resources'), { recursive: true })
    mkdirSync(distDir, { recursive: true })
    writeFileSync(path.join(unpackedDir, 'Cherry Studio.exe'), 'electron-bin')
    writeFileSync(path.join(unpackedDir, 'resources', 'app.asar'), 'asar-payload')
    const launcherBin = path.join(dir, 'launcher.exe')
    const updaterBin = path.join(dir, 'updater.exe')
    const setupStub = path.join(dir, 'setup-stub.exe')
    writeFileSync(launcherBin, 'stub-bin')
    writeFileSync(updaterBin, 'updater-bin')
    writeFileSync(setupStub, 'setup-stub-bin')

    const keygenRaw = execFileSync(debugPackager, ['keygen', '--json'], { encoding: 'utf8' })
    const keys = JSON.parse(keygenRaw)
    expect(keys.publicKeyB64).toBeTruthy()
    expect(keys.privateKeyB64).toBeTruthy()

    const bundlePath = path.join(distDir, 'Cherry-Studio-2.3.0-win-x64-update.csbundle')
    const manifestPath = path.join(distDir, 'latest-win-x64-manifest.json')
    const setupPath = path.join(distDir, 'Cherry-Studio-2.3.0-win-x64-setup.exe')
    const portablePath = path.join(distDir, 'Cherry-Studio-2.3.0-win-x64-portable.exe')

    execFileSync(debugPackager, [
      'pack',
      '--input-dir',
      unpackedDir,
      '--output-bundle',
      bundlePath,
      '--output-manifest',
      manifestPath,
      '--version',
      '2.3.0',
      '--arch',
      'x64',
      '--channel',
      'latest',
      '--launcher-bin',
      launcherBin,
      '--updater-bin',
      updaterBin,
      '--private-key-b64',
      keys.privateKeyB64,
      '--key-id',
      'contract-test'
    ])

    execFileSync(debugPackager, [
      'build-setup',
      '--setup-stub',
      setupStub,
      '--bundle',
      bundlePath,
      '--manifest',
      manifestPath,
      '--output',
      setupPath
    ])

    execFileSync(debugPackager, [
      'build-setup',
      '--setup-stub',
      launcherBin,
      '--bundle',
      bundlePath,
      '--manifest',
      manifestPath,
      '--output',
      portablePath
    ])

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    expect(manifest.schemaVersion).toBe(1)
    expect(manifest.version).toBe('2.3.0')
    expect(manifest.files.length).toBeGreaterThanOrEqual(2)
    expect(Buffer.from(manifest.signature.sig, 'base64').length).toBe(64)
    expect(statSync(setupPath).size).toBeGreaterThan(statSync(setupStub).size)
    expect(statSync(portablePath).size).toBeGreaterThan(statSync(launcherBin).size)
  })

  it('removes all NSIS and electron-builder portable targets from electron-builder.yml', () => {
    const repoRoot = path.resolve(__dirname, '../..')
    const yml = readFileSync(path.join(repoRoot, 'electron-builder.yml'), 'utf8')
    expect(yml).not.toMatch(/^\s*-\s*target:\s*(nsis|portable)\b/m)
    expect(yml).not.toMatch(/^(nsis|portable):/m)
  })

  it('parses CLI architecture, preview, and prebuilt export options', () => {
    expect(parseCliArgs(['--arch', 'all', '--preview'])).toEqual({
      arches: ['x64', 'arm64'],
      preview: true,
      distDir: 'dist',
      forceBuild: false,
      exportPrebuiltDir: null,
      releaseTag: null,
      printSourceHash: false
    })
    expect(
      parseCliArgs([
        '--arch',
        'x64,arm64',
        '--dist',
        'out',
        '--force-build',
        '--export-prebuilt',
        'dist/prebuilt',
        '--release-tag',
        'win-installer-prebuilt-abc123',
        '--print-source-hash'
      ])
    ).toEqual({
      arches: ['x64', 'arm64'],
      preview: false,
      distDir: 'out',
      forceBuild: true,
      exportPrebuiltDir: 'dist/prebuilt',
      releaseTag: 'win-installer-prebuilt-abc123',
      printSourceHash: true
    })
  })

  it('computes a deterministic source hash invariant to prebuilt-manifest.json updates', () => {
    const fakeRepo = mkdtempSync(path.join(tmpdir(), 'win-rust-hash-'))
    tempDirs.push(fakeRepo)
    mkdirSync(path.join(fakeRepo, 'native', 'win-installer', 'crates', 'cherry-launcher', 'src'), { recursive: true })
    mkdirSync(path.join(fakeRepo, 'build'), { recursive: true })
    writeFileSync(path.join(fakeRepo, 'native', 'win-installer', 'Cargo.toml'), '[workspace]\n')
    writeFileSync(path.join(fakeRepo, 'native', 'win-installer', 'Cargo.lock'), '# lock\n')
    writeFileSync(
      path.join(fakeRepo, 'native', 'win-installer', 'crates', 'cherry-launcher', 'src', 'main.rs'),
      'fn main() {}\n'
    )
    writeFileSync(path.join(fakeRepo, 'build', 'icon.png'), 'png-bytes')
    writeFileSync(path.join(fakeRepo, 'build', 'icon.ico'), 'ico-bytes')

    const h1 = computeWinInstallerSourceHash(fakeRepo)
    expect(h1).toMatch(/^[0-9a-f]{64}$/)

    // Updating prebuilt-manifest.json must NOT invalidate the source fingerprint.
    writeFileSync(
      path.join(fakeRepo, 'native', 'win-installer', 'prebuilt-manifest.json'),
      JSON.stringify({ schemaVersion: 1, sourceHash: h1, releaseTag: 'v1', artifacts: {} })
    )
    expect(computeWinInstallerSourceHash(fakeRepo)).toBe(h1)

    // Changing Rust source code MUST change the source fingerprint.
    writeFileSync(
      path.join(fakeRepo, 'native', 'win-installer', 'crates', 'cherry-launcher', 'src', 'main.rs'),
      'fn main() { /* updated */ }\n'
    )
    expect(computeWinInstallerSourceHash(fakeRepo)).not.toBe(h1)
  })

  it('resolves Tier 1 cache, Tier 2 SHA-256-verified prebuilt download, and Tier 3 fallback on hash mismatch', async () => {
    const fakeRepo = mkdtempSync(path.join(tmpdir(), 'win-rust-tiers-'))
    tempDirs.push(fakeRepo)
    const cacheRoot = path.join(fakeRepo, '.cache', 'win-installer-prebuilt')
    mkdirSync(path.join(fakeRepo, 'native', 'win-installer', 'crates', 'cherry-launcher', 'src'), { recursive: true })
    writeFileSync(path.join(fakeRepo, 'native', 'win-installer', 'Cargo.toml'), '[workspace]\n')
    writeFileSync(
      path.join(fakeRepo, 'native', 'win-installer', 'crates', 'cherry-launcher', 'src', 'main.rs'),
      'fn main() {}\n'
    )

    const sourceHash = computeWinInstallerSourceHash(fakeRepo)
    const sha256 = (data: string) => createHash('sha256').update(data).digest('hex')
    const payloads: Record<string, string> = {
      'cherry-packager-win-x64.exe': 'prebuilt-packager-bytes',
      'cherry-launcher-win-x64.exe': 'prebuilt-launcher-bytes',
      'cherry-updater-win-x64.exe': 'prebuilt-updater-bytes'
    }

    writeFileSync(
      path.join(fakeRepo, 'native', 'win-installer', 'prebuilt-manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        sourceHash,
        releaseTag: 'win-installer-prebuilt-test',
        baseUrl: 'https://releases.example.test',
        artifacts: {
          'packager-win-x64': {
            filename: 'cherry-packager-win-x64.exe',
            sha256: sha256(payloads['cherry-packager-win-x64.exe'])
          },
          'launcher-win-x64': {
            filename: 'cherry-launcher-win-x64.exe',
            sha256: sha256(payloads['cherry-launcher-win-x64.exe'])
          },
          'updater-win-x64': {
            filename: 'cherry-updater-win-x64.exe',
            sha256: sha256(payloads['cherry-updater-win-x64.exe'])
          }
        }
      })
    )

    const execMock = vi.fn()
    const fetchMock = vi.fn(async (url: string) => {
      const file = url.split('/').pop()!
      const body = payloads[file]
      return new Response(body, { status: body ? 200 : 404 })
    })

    // 1. Tier 2: downloads verified prebuilt binaries with zero Cargo calls and populates Tier 1 cache.
    const tier2 = await resolvePrebuiltOrCompileBinaries({
      repoRoot: fakeRepo,
      arch: 'x64',
      cacheRoot,
      forceBuild: false,
      platform: 'win32',
      fetchFn: fetchMock,
      execFileSyncFn: execMock
    })
    expect(tier2.source).toBe('prebuilt')
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(execMock).not.toHaveBeenCalled()
    expect(readFileSync(tier2.launcherBin, 'utf8')).toBe('prebuilt-launcher-bytes')

    // 2. Tier 1: second invocation reuses local cache with zero network & zero Cargo calls.
    fetchMock.mockClear()
    const tier1 = await resolvePrebuiltOrCompileBinaries({
      repoRoot: fakeRepo,
      arch: 'x64',
      cacheRoot,
      forceBuild: false,
      platform: 'win32',
      fetchFn: fetchMock,
      execFileSyncFn: execMock
    })
    expect(tier1.source).toBe('cache')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(execMock).not.toHaveBeenCalled()

    // 3. Tampered Tier 2 download fails SHA-256 verification and falls back to Tier 3 Cargo build.
    rmSync(cacheRoot, { recursive: true, force: true })
    const tamperedFetch = vi.fn(async () => new Response('tampered-bytes', { status: 200 }))
    const cargoStub = vi.fn((cmd: string, args: string[]) => {
      if (cmd !== 'cargo') return
      const targetRoot = path.join(fakeRepo, 'native', 'win-installer', 'target')
      if (args.includes('cherry-packager')) {
        mkdirSync(path.join(targetRoot, 'release'), { recursive: true })
        writeFileSync(path.join(targetRoot, 'release', 'cherry-packager.exe'), 'built-packager')
      } else {
        const outDir = path.join(targetRoot, 'x86_64-pc-windows-msvc', 'release')
        mkdirSync(outDir, { recursive: true })
        writeFileSync(path.join(outDir, 'cherry-launcher.exe'), 'built-launcher')
        writeFileSync(path.join(outDir, 'cherry-updater.exe'), 'built-updater')
      }
    })
    const tier3 = await resolvePrebuiltOrCompileBinaries({
      repoRoot: fakeRepo,
      arch: 'x64',
      cacheRoot,
      forceBuild: false,
      platform: 'win32',
      fetchFn: tamperedFetch,
      execFileSyncFn: cargoStub
    })
    expect(tier3.source).toBe('source')
    expect(readFileSync(tier3.launcherBin, 'utf8')).toBe('built-launcher')
  })

  it('stamps an Ed25519 public key into a real compiled cherry-launcher binary without mutating the cache', () => {
    const repoRoot = path.resolve(__dirname, '../..')
    const workspaceDir = path.join(repoRoot, 'native', 'win-installer')
    const ext = process.platform === 'win32' ? '.exe' : ''
    const debugPackager = path.join(workspaceDir, 'target', 'debug', `cherry-packager${ext}`)
    const debugLauncher = path.join(workspaceDir, 'target', 'debug', `cherry-launcher${ext}`)
    if (
      !statSync(debugPackager, { throwIfNoEntry: false })?.isFile() ||
      !statSync(debugLauncher, { throwIfNoEntry: false })?.isFile()
    ) {
      execFileSync('cargo', ['build', '--bin', 'cherry-packager', '--bin', 'cherry-launcher'], {
        cwd: workspaceDir,
        stdio: 'pipe'
      })
    }

    const dir = mkdtempSync(path.join(tmpdir(), 'win-rust-stamp-'))
    tempDirs.push(dir)
    const keys = JSON.parse(execFileSync(debugPackager, ['keygen', '--json'], { encoding: 'utf8' }))
    const cachedCopy = path.join(dir, `cherry-launcher${ext}`)
    const stampedOut = path.join(dir, `cherry-launcher-stamped${ext}`)
    writeFileSync(cachedCopy, readFileSync(debugLauncher))

    execFileSync(debugPackager, [
      'stamp-key',
      '--input',
      cachedCopy,
      '--output',
      stampedOut,
      '--public-key-b64',
      keys.publicKeyB64
    ])

    expect(readFileSync(cachedCopy).includes(Buffer.from(keys.publicKeyB64, 'utf8'))).toBe(false)
    expect(readFileSync(stampedOut).includes(Buffer.from(keys.publicKeyB64, 'utf8'))).toBe(true)
  })
})
