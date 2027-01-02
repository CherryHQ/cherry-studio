const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const { getReleaseChannel } = require('../release/artifacts')
const winSign = require('./win-sign').default

const PREBUILT_MANIFEST_REL = path.join('native', 'win-installer', 'prebuilt-manifest.json')
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

const APP_LOCAL_MSVC_DLLS = ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'concrt140.dll']

const BANNED_LEGACY_CRT_DLLS = new Set([
  'msvcr80.dll',
  'msvcp80.dll',
  'msvcm80.dll',
  'msvcr90.dll',
  'msvcp90.dll',
  'msvcr100.dll',
  'msvcp100.dll',
  'msvcr110.dll',
  'msvcp110.dll',
  'msvcr120.dll',
  'msvcp120.dll'
])

const DYNAMIC_MSVC14_DLLS = new Set(['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll', 'concrt140.dll'])

const RUST_TARGETS = {
  x64: 'x86_64-pc-windows-msvc',
  arm64: 'aarch64-pc-windows-msvc'
}

function rvaToFileOffset(rva, sections) {
  for (const sec of sections) {
    const span = Math.max(sec.virtualSize, sec.rawSize)
    if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
      return sec.rawPointer + (rva - sec.virtualAddress)
    }
  }
  return -1
}

function readCString(buffer, offset) {
  if (offset < 0 || offset >= buffer.length) return ''
  let end = offset
  while (end < buffer.length && buffer[end] !== 0) end++
  return buffer.toString('ascii', offset, end)
}

/**
 * Parse the PE32 / PE32+ Import Directory (Data Directory index 1) and return all imported DLL
 * names in lowercase. Returns an empty array for non-PE files or PE images with no imports.
 */
function parsePeImportedDlls(buffer) {
  if (buffer.length < 64 || buffer.readUInt16LE(0) !== 0x5a4d) return []
  const peOffset = buffer.readUInt32LE(0x3c)
  if (peOffset < 64 || peOffset + 24 > buffer.length) return []
  if (buffer.readUInt32LE(peOffset) !== 0x00004550) return []

  const numberOfSections = buffer.readUInt16LE(peOffset + 6)
  const sizeOfOptionalHeader = buffer.readUInt16LE(peOffset + 20)
  const optOffset = peOffset + 24
  if (sizeOfOptionalHeader < 112 || optOffset + sizeOfOptionalHeader > buffer.length) return []

  const magic = buffer.readUInt16LE(optOffset)
  const dirConfig =
    magic === 0x010b
      ? { numRvaOffset: 92, importDirOffset: 104 }
      : magic === 0x020b
        ? { numRvaOffset: 108, importDirOffset: 120 }
        : null
  if (!dirConfig || sizeOfOptionalHeader < dirConfig.importDirOffset + 8) return []
  if (buffer.readUInt32LE(optOffset + dirConfig.numRvaOffset) <= 1) return []

  const importRva = buffer.readUInt32LE(optOffset + dirConfig.importDirOffset)
  const importSize = buffer.readUInt32LE(optOffset + dirConfig.importDirOffset + 4)
  if (importRva === 0 || importSize === 0) return []

  const sectionTableOffset = optOffset + sizeOfOptionalHeader
  const sections = []
  for (let i = 0; i < numberOfSections; i++) {
    const off = sectionTableOffset + i * 40
    if (off + 40 > buffer.length) break
    sections.push({
      virtualSize: buffer.readUInt32LE(off + 8),
      virtualAddress: buffer.readUInt32LE(off + 12),
      rawSize: buffer.readUInt32LE(off + 16),
      rawPointer: buffer.readUInt32LE(off + 20)
    })
  }

  const importOffset = rvaToFileOffset(importRva, sections)
  if (importOffset < 0) return []

  const imported = []
  for (let descOff = importOffset; descOff + 20 <= buffer.length; descOff += 20) {
    const originalFirstThunk = buffer.readUInt32LE(descOff)
    const timeDateStamp = buffer.readUInt32LE(descOff + 4)
    const forwarderChain = buffer.readUInt32LE(descOff + 8)
    const nameRva = buffer.readUInt32LE(descOff + 12)
    const firstThunk = buffer.readUInt32LE(descOff + 16)
    if (originalFirstThunk === 0 && timeDateStamp === 0 && forwarderChain === 0 && nameRva === 0 && firstThunk === 0) {
      break
    }
    const nameOffset = rvaToFileOffset(nameRva, sections)
    const dllName = readCString(buffer, nameOffset).toLowerCase()
    if (dllName) imported.push(dllName)
  }
  return imported
}

/**
 * Audit a Windows PE binary's import table to block legacy VC++ 8.0–12.0 CRT dependencies
 * (e.g. `MSVCR80.dll`) and optionally enforce static CRT (`+crt-static`) on Rust installer binaries.
 */
function auditPeRuntimeHygiene(filePath, { requireStaticCrt = false } = {}) {
  const buffer = fs.readFileSync(filePath)
  const imports = parsePeImportedDlls(buffer)
  const violations = []
  for (const dll of imports) {
    if (BANNED_LEGACY_CRT_DLLS.has(dll)) {
      violations.push(`forbidden legacy VC++ runtime import "${dll}"`)
    }
    if (requireStaticCrt && DYNAMIC_MSVC14_DLLS.has(dll)) {
      violations.push(`unexpected dynamic MSVC 14.x import "${dll}" (expected +crt-static)`)
    }
  }
  if (violations.length > 0) {
    throw new Error(`PE runtime hygiene failed for ${filePath}: ${violations.join('; ')}`)
  }
  return imports
}

function collectPeFiles(rootDir) {
  const results = []
  const stack = [rootDir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile() && /\.(exe|dll|node)$/i.test(entry.name)) {
        results.push(fullPath)
      }
    }
  }
  return results
}

function discoverVcCrtDirs(baseRedistDir, archDir) {
  const archRoot = path.join(baseRedistDir, archDir)
  if (!fs.statSync(archRoot, { throwIfNoEntry: false })?.isDirectory()) return []
  return fs
    .readdirSync(archRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^Microsoft\.VC14\d+\.CRT$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    .map((name) => path.join(archRoot, name))
}

function discoverVsMsvcRedistDirs(programFilesRoots, archDir) {
  const dirs = []
  const uniqueRoots = [...new Set(programFilesRoots.map((r) => r?.trim()).filter(Boolean))]
  for (const programFiles of uniqueRoots) {
    for (const vsVer of ['18', '2022']) {
      for (const edition of ['Enterprise', 'Professional', 'Community', 'BuildTools']) {
        const msvcRoot = path.join(programFiles, 'Microsoft Visual Studio', vsVer, edition, 'VC', 'Redist', 'MSVC')
        if (!fs.statSync(msvcRoot, { throwIfNoEntry: false })?.isDirectory()) continue
        const versions = fs
          .readdirSync(msvcRoot, { withFileTypes: true })
          .filter((e) => e.isDirectory() && /^\d/.test(e.name))
          .map((e) => e.name)
          .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        for (const ver of versions) {
          dirs.push(...discoverVcCrtDirs(path.join(msvcRoot, ver), archDir))
        }
      }
    }
  }
  return [...new Set(dirs)]
}

function defaultMsvcRedistSearchDirs(arch) {
  const dirs = []
  const archDir = arch === 'arm64' ? 'arm64' : 'x64'
  const explicit = process.env.CHERRY_MSVC_REDIST_DIR?.trim()
  if (explicit) dirs.push(explicit)

  const vcToolsRedist = process.env.VCToolsRedistDir?.trim()
  if (vcToolsRedist) {
    dirs.push(...discoverVcCrtDirs(vcToolsRedist, archDir))
  }

  // Scan standard Visual Studio 18 / 2022 redistributable directories under both Program Files
  // and Program Files (x86) so x64 and arm64 builds find VC145/VC144/VC143/VC142 CRT DLLs without vcvarsall.
  if (process.platform === 'win32') {
    dirs.push(
      ...discoverVsMsvcRedistDirs(
        [
          process.env.ProgramFiles || 'C:\\Program Files',
          process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
        ],
        archDir
      )
    )
    if (arch === process.arch) {
      const systemRoot = process.env.SystemRoot || 'C:\\Windows'
      dirs.push(path.join(systemRoot, 'System32'))
    }
  }
  return [...new Set(dirs)]
}

/**
 * Copy App-local MSVC 14.x runtime DLLs next to `Cherry Studio.exe` inside `unpackedDir` so
 * native Node addons never depend on a machine-wide VC++ Redistributable installer.
 */
function bundleAppLocalMsvcRuntime(unpackedDir, searchDirs, { requireAll = false } = {}) {
  const copied = []
  const missing = []
  for (const dll of APP_LOCAL_MSVC_DLLS) {
    const dst = path.join(unpackedDir, dll)
    if (fs.existsSync(dst)) {
      copied.push(dll)
      continue
    }
    let found = false
    for (const dir of searchDirs) {
      const candidate = path.join(dir, dll)
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        fs.copyFileSync(candidate, dst)
        copied.push(dll)
        found = true
        break
      }
    }
    if (!found) missing.push(dll)
  }
  if (requireAll && missing.length > 0) {
    throw new Error(
      `Missing required App-local MSVC 14.x runtime DLL(s): ${missing.join(', ')}. ` +
        `Searched: ${searchDirs.length > 0 ? searchDirs.join(', ') : '(none)'}. ` +
        `Set CHERRY_MSVC_REDIST_DIR or VCToolsRedistDir to a directory containing the target architecture CRT DLLs.`
    )
  }
  return copied
}

function resolveSigningKeys({ preview = false, packagerBin }) {
  const pub = process.env.CHERRY_INSTALLER_PUBLIC_KEY_B64?.trim()
  const priv = process.env.CHERRY_INSTALLER_PRIVATE_KEY_B64?.trim()
  const keyId = process.env.CHERRY_INSTALLER_KEY_ID?.trim() || 'release-v1'
  if (pub && priv) {
    return { publicKeyB64: pub, privateKeyB64: priv, keyId }
  }
  const allowEphemeral = preview || process.env.CHERRY_INSTALLER_ALLOW_EPHEMERAL_KEYS === '1'
  if (!allowEphemeral) {
    throw new Error(
      'CHERRY_INSTALLER_PUBLIC_KEY_B64 and CHERRY_INSTALLER_PRIVATE_KEY_B64 are required for Windows release builds (pass --preview or set CHERRY_INSTALLER_ALLOW_EPHEMERAL_KEYS=1 for ephemeral keys)'
    )
  }
  const output = execFileSync(packagerBin, ['keygen', '--json'], { encoding: 'utf8' })
  const parsed = JSON.parse(output)
  return {
    publicKeyB64: parsed.publicKeyB64,
    privateKeyB64: parsed.privateKeyB64,
    keyId: preview ? 'preview-ephemeral' : 'nightly-ephemeral'
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
}

function collectFilesSorted(rootDir, baseDir, out) {
  if (!fs.statSync(rootDir, { throwIfNoEntry: false })?.isDirectory()) return
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (entry.name === 'target' || entry.name === '.git' || entry.name === 'node_modules') continue
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) {
      collectFilesSorted(full, baseDir, out)
    } else if (entry.isFile()) {
      out.push({
        rel: path.relative(baseDir, full).split(path.sep).join('/'),
        full
      })
    }
  }
}

/**
 * Compute a deterministic SHA-256 fingerprint of all Rust installer/launcher/updater sources and
 * embedded icon assets. Deliberately excludes `prebuilt-manifest.json` so pinning a newly
 * published prebuilt release never invalidates the fingerprint.
 */
function computeWinInstallerSourceHash(repoRoot) {
  const workspaceDir = path.join(repoRoot, 'native', 'win-installer')
  const files = []
  for (const rel of [
    'native/win-installer/Cargo.toml',
    'native/win-installer/Cargo.lock',
    'native/win-installer/.cargo/config.toml',
    'build/icon.png',
    'build/icon.ico'
  ]) {
    const full = path.join(repoRoot, ...rel.split('/'))
    if (fs.statSync(full, { throwIfNoEntry: false })?.isFile()) {
      files.push({ rel, full })
    }
  }
  collectFilesSorted(path.join(workspaceDir, 'crates'), repoRoot, files)
  files.sort((a, b) => a.rel.localeCompare(b.rel))

  const hash = crypto.createHash('sha256')
  for (const { rel, full } of files) {
    hash.update(rel)
    hash.update('\0')
    hash.update(fs.readFileSync(full))
    hash.update('\0')
  }
  return hash.digest('hex')
}

function loadPrebuiltManifest(repoRoot) {
  const manifestPath = path.join(repoRoot, PREBUILT_MANIFEST_REL)
  if (!fs.statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) return null
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (!parsed || parsed.schemaVersion !== 1 || typeof parsed.artifacts !== 'object') return null
    return parsed
  } catch {
    return null
  }
}

function resolveWinInstallerCacheRoot(repoRoot) {
  const envDir = process.env.CHERRY_WIN_INSTALLER_CACHE_DIR?.trim()
  if (envDir) return path.resolve(envDir)
  return path.join(repoRoot, '.cache', 'win-installer-prebuilt')
}

function copyFileAtomically(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  const tmp = `${dest}.tmp.${process.pid}`
  fs.copyFileSync(src, tmp)
  fs.renameSync(tmp, dest)
}

async function downloadVerifiedBinary(url, destPath, expectedSha256, { fetchFn = fetch, headers = {} } = {}) {
  const res = await fetchFn(url, { redirect: 'follow', headers })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${url}`)
  }
  const buf = Buffer.from(await res.arrayBuffer())
  const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex')
  if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    throw new Error(
      `SHA-256 mismatch for ${url}: expected ${expectedSha256.toLowerCase()}, got ${actualSha256.toLowerCase()}`
    )
  }
  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  const tmp = `${destPath}.dl.${process.pid}`
  fs.writeFileSync(tmp, buf)
  fs.renameSync(tmp, destPath)
  return destPath
}

function canUsePrebuiltManifest(manifest, sourceHash, arch, platform) {
  if (!manifest || manifest.sourceHash !== sourceHash || !manifest.releaseTag) return false
  // Prebuilt `cherry-packager-win-x64.exe` runs natively on Windows hosts; non-Windows hosts
  // compile host `cherry-packager` from source.
  if (platform !== 'win32') return false
  const required = ['packager-win-x64', `launcher-win-${arch}`, `updater-win-${arch}`]
  return required.every((key) => {
    const entry = manifest.artifacts?.[key]
    return entry && typeof entry.filename === 'string' && entry.filename && SHA256_HEX_RE.test(entry.sha256 || '')
  })
}

/**
 * Resolve key-independent `cherry-packager`, `cherry-launcher.exe`, and `cherry-updater.exe`:
 * 1. Tier 1: Content-addressed local/CI prebuilt cache (`<cacheRoot>/<sourceHash>/`).
 * 2. Tier 2: Pinned prebuilt GitHub Release binaries (`native/win-installer/prebuilt-manifest.json`),
 *    verified by exact SHA-256 before entering Tier 1 cache.
 * 3. Tier 3: Source build via Cargo (populates Tier 1 cache for subsequent runs).
 */
async function resolvePrebuiltOrCompileBinaries({
  repoRoot,
  arch,
  cacheRoot = resolveWinInstallerCacheRoot(repoRoot),
  forceBuild = process.env.CHERRY_WIN_INSTALLER_FORCE_BUILD === '1',
  platform = process.platform,
  fetchFn = fetch,
  execFileSyncFn = execFileSync
}) {
  const target = RUST_TARGETS[arch]
  if (!target) throw new Error(`Unsupported Windows architecture: ${arch}`)

  const sourceHash = computeWinInstallerSourceHash(repoRoot)
  const shortHash = sourceHash.slice(0, 12)
  const packagerExt = platform === 'win32' ? '.exe' : ''
  const cacheDir = path.join(cacheRoot, sourceHash)
  const cachedPackager = path.join(cacheDir, `cherry-packager${packagerExt}`)
  const cachedLauncher = path.join(cacheDir, arch, 'cherry-launcher.exe')
  const cachedUpdater = path.join(cacheDir, arch, 'cherry-updater.exe')

  const hasCached = (p) => fs.statSync(p, { throwIfNoEntry: false })?.isFile() === true

  if (!forceBuild && hasCached(cachedPackager) && hasCached(cachedLauncher) && hasCached(cachedUpdater)) {
    console.log(`Reusing cached Windows Rust installer binaries for ${arch} (sourceHash=${shortHash})`)
    return {
      source: 'cache',
      sourceHash,
      packagerBin: cachedPackager,
      launcherBin: cachedLauncher,
      updaterBin: cachedUpdater
    }
  }

  const prebuiltManifest = !forceBuild ? loadPrebuiltManifest(repoRoot) : null
  if (canUsePrebuiltManifest(prebuiltManifest, sourceHash, arch, platform)) {
    const baseUrl = (
      process.env.CHERRY_WIN_INSTALLER_PREBUILT_BASE_URL?.trim() ||
      prebuiltManifest.baseUrl ||
      'https://github.com/CherryHQ/cherry-studio/releases/download'
    ).replace(/\/+$/, '')
    const token = process.env.GH_TOKEN?.trim() || process.env.GITHUB_TOKEN?.trim()
    const headers = token ? { Authorization: `Bearer ${token}`, 'User-Agent': 'CherryStudio-Packager' } : {}
    const downloadJobs = [
      { key: 'packager-win-x64', dest: cachedPackager },
      { key: `launcher-win-${arch}`, dest: cachedLauncher },
      { key: `updater-win-${arch}`, dest: cachedUpdater }
    ]
    try {
      console.log(
        `Downloading prebuilt Windows Rust installer binaries for ${arch} from ${prebuiltManifest.releaseTag} (sourceHash=${shortHash})...`
      )
      for (const job of downloadJobs) {
        if (hasCached(job.dest) && sha256File(job.dest) === prebuiltManifest.artifacts[job.key].sha256.toLowerCase()) {
          continue
        }
        const entry = prebuiltManifest.artifacts[job.key]
        const url = `${baseUrl}/${encodeURIComponent(prebuiltManifest.releaseTag)}/${encodeURIComponent(entry.filename)}`
        await downloadVerifiedBinary(url, job.dest, entry.sha256, { fetchFn, headers })
      }
      return {
        source: 'prebuilt',
        sourceHash,
        packagerBin: cachedPackager,
        launcherBin: cachedLauncher,
        updaterBin: cachedUpdater
      }
    } catch (error) {
      console.warn(`Prebuilt download failed (${error.message}); falling back to Cargo source build...`)
    }
  }

  const workspaceDir = path.join(repoRoot, 'native', 'win-installer')
  console.log(`Compiling Windows Rust installer binaries from source for ${arch} (sourceHash=${shortHash})...`)
  try {
    execFileSyncFn('rustup', ['target', 'add', target], { cwd: workspaceDir, stdio: 'inherit' })
  } catch {
    // Allow environments where target is preinstalled without rustup on PATH.
  }

  const buildEnv = { ...process.env }
  // Keep compiled binaries 100% key-independent; public key is stamped right before signing.
  delete buildEnv.CHERRY_INSTALLER_PUBLIC_KEY_B64

  if (!hasCached(cachedPackager) || forceBuild) {
    execFileSyncFn('cargo', ['build', '--release', '--bin', 'cherry-packager'], {
      cwd: workspaceDir,
      stdio: 'inherit',
      env: buildEnv
    })
    const builtPackager = path.join(workspaceDir, 'target', 'release', `cherry-packager${packagerExt}`)
    copyFileAtomically(builtPackager, cachedPackager)
  }

  execFileSyncFn(
    'cargo',
    ['build', '--release', '--target', target, '--bin', 'cherry-launcher', '--bin', 'cherry-updater'],
    {
      cwd: workspaceDir,
      stdio: 'inherit',
      env: buildEnv
    }
  )

  const targetReleaseDir = path.join(workspaceDir, 'target', target, 'release')
  copyFileAtomically(path.join(targetReleaseDir, 'cherry-launcher.exe'), cachedLauncher)
  copyFileAtomically(path.join(targetReleaseDir, 'cherry-updater.exe'), cachedUpdater)

  return {
    source: 'source',
    sourceHash,
    packagerBin: cachedPackager,
    launcherBin: cachedLauncher,
    updaterBin: cachedUpdater
  }
}

/**
 * Compile key-independent prebuilt Windows binaries for all requested architectures, verify
 * static-CRT hygiene, copy them into `outDir`, and emit a ready-to-commit `prebuilt-manifest.json`.
 */
async function exportPrebuiltBinaries({
  repoRoot,
  outDir,
  arches = ['x64', 'arm64'],
  releaseTag,
  baseUrl = 'https://github.com/CherryHQ/cherry-studio/releases/download'
}) {
  fs.mkdirSync(outDir, { recursive: true })
  const sourceHash = computeWinInstallerSourceHash(repoRoot)
  const effectiveTag = releaseTag || `win-installer-prebuilt-${sourceHash.slice(0, 12)}`
  const artifacts = {}
  let packagerExported = false

  for (const arch of arches) {
    const resolved = await resolvePrebuiltOrCompileBinaries({
      repoRoot,
      arch,
      forceBuild: true
    })
    for (const bin of [resolved.launcherBin, resolved.updaterBin]) {
      auditPeRuntimeHygiene(bin, { requireStaticCrt: true })
    }
    if (!packagerExported) {
      const packagerName = 'cherry-packager-win-x64.exe'
      const packagerDest = path.join(outDir, packagerName)
      copyFileAtomically(resolved.packagerBin, packagerDest)
      artifacts['packager-win-x64'] = {
        filename: packagerName,
        sha256: sha256File(packagerDest)
      }
      packagerExported = true
    }

    const launcherName = `cherry-launcher-win-${arch}.exe`
    const updaterName = `cherry-updater-win-${arch}.exe`
    const launcherDest = path.join(outDir, launcherName)
    const updaterDest = path.join(outDir, updaterName)
    copyFileAtomically(resolved.launcherBin, launcherDest)
    copyFileAtomically(resolved.updaterBin, updaterDest)
    artifacts[`launcher-win-${arch}`] = { filename: launcherName, sha256: sha256File(launcherDest) }
    artifacts[`updater-win-${arch}`] = { filename: updaterName, sha256: sha256File(updaterDest) }
  }

  const manifest = {
    schemaVersion: 1,
    sourceHash,
    releaseTag: effectiveTag,
    baseUrl,
    artifacts
  }
  const manifestOutPath = path.join(outDir, 'prebuilt-manifest.json')
  fs.writeFileSync(manifestOutPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  console.log(`Exported prebuilt binaries and manifest to ${outDir} (tag=${effectiveTag}, sourceHash=${sourceHash})`)
  return { manifest, manifestOutPath }
}

async function signIfEnabled(filePath) {
  if (process.env.WIN_SIGN) {
    await winSign({ path: filePath })
  }
}

async function buildWindowsRustInstallerForArch({
  repoRoot,
  distDir,
  arch,
  version,
  channel,
  preview = false,
  forceBuild = process.env.CHERRY_WIN_INSTALLER_FORCE_BUILD === '1'
}) {
  const target = RUST_TARGETS[arch]
  if (!target) throw new Error(`Unsupported Windows architecture: ${arch}`)

  const unpackedDir = path.join(distDir, arch === 'arm64' ? 'win-arm64-unpacked' : 'win-unpacked')
  if (!fs.statSync(unpackedDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Expected unpacked Electron directory not found: ${unpackedDir}`)
  }

  const {
    packagerBin,
    launcherBin: unstampedLauncherBin,
    updaterBin: unstampedUpdaterBin
  } = await resolvePrebuiltOrCompileBinaries({
    repoRoot,
    arch,
    forceBuild
  })

  const { publicKeyB64, privateKeyB64, keyId } = resolveSigningKeys({ preview, packagerBin })

  // Stamp the Ed25519 public key into private staging copies so cached/prebuilt binaries remain unstamped.
  const stagingDir = path.join(distDir, `.rust-staging-${arch}-${process.pid}`)
  fs.mkdirSync(stagingDir, { recursive: true })
  const launcherBin = path.join(stagingDir, 'cherry-launcher.exe')
  const updaterBin = path.join(stagingDir, 'cherry-updater.exe')

  try {
    execFileSync(
      packagerBin,
      ['stamp-key', '--input', unstampedLauncherBin, '--output', launcherBin, '--public-key-b64', publicKeyB64],
      { stdio: 'inherit' }
    )
    execFileSync(
      packagerBin,
      ['stamp-key', '--input', unstampedUpdaterBin, '--output', updaterBin, '--public-key-b64', publicKeyB64],
      { stdio: 'inherit' }
    )

    // Enforce static CRT and zero legacy VC++ 8.0 imports across Rust binaries and unpacked payload.
    for (const bin of [launcherBin, updaterBin]) {
      auditPeRuntimeHygiene(bin, { requireStaticCrt: true })
    }
    bundleAppLocalMsvcRuntime(unpackedDir, defaultMsvcRedistSearchDirs(arch), {
      requireAll: process.platform === 'win32'
    })
    for (const peFile of collectPeFiles(unpackedDir)) {
      auditPeRuntimeHygiene(peFile, { requireStaticCrt: false })
    }

    await signIfEnabled(launcherBin)
    await signIfEnabled(updaterBin)

    const baseName = `Cherry-Studio-${version}-win-${arch}`
    const bundlePath = path.join(distDir, `${baseName}-update.csbundle`)
    const manifestPath = path.join(distDir, `${channel}-win-${arch}-manifest.json`)
    const setupOutputPath = path.join(distDir, `${baseName}-setup.exe`)
    const portableOutputPath = path.join(distDir, `${baseName}-portable.exe`)

    execFileSync(
      packagerBin,
      [
        'pack',
        '--input-dir',
        unpackedDir,
        '--output-bundle',
        bundlePath,
        '--output-manifest',
        manifestPath,
        '--version',
        version,
        '--arch',
        arch,
        '--channel',
        channel,
        '--launcher-bin',
        launcherBin,
        '--updater-bin',
        updaterBin,
        '--private-key-b64',
        privateKeyB64,
        '--key-id',
        keyId
      ],
      { stdio: 'inherit' }
    )

    // Reuse the unified `cherry-updater.exe` binary as the offline setup stub (Setup mode when invoked without subcommand).
    execFileSync(
      packagerBin,
      [
        'build-setup',
        '--setup-stub',
        updaterBin,
        '--bundle',
        bundlePath,
        '--manifest',
        manifestPath,
        '--output',
        setupOutputPath
      ],
      { stdio: 'inherit' }
    )

    // Reuse `cherry-launcher.exe` (~445 KB) as the self-extracting Rust Portable stub (eliminates NSIS completely).
    execFileSync(
      packagerBin,
      [
        'build-setup',
        '--setup-stub',
        launcherBin,
        '--bundle',
        bundlePath,
        '--manifest',
        manifestPath,
        '--output',
        portableOutputPath
      ],
      { stdio: 'inherit' }
    )

    // Sign the final assembled offline setup and portable executables (trailer reader is Authenticode PE-aware).
    await signIfEnabled(setupOutputPath)
    await signIfEnabled(portableOutputPath)

    return { bundlePath, manifestPath, setupOutputPath, portableOutputPath }
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true })
  }
}

function parseCliArgs(argv) {
  let arches = ['x64']
  let preview = false
  let distDir = 'dist'
  let forceBuild = false
  let exportPrebuiltDir = null
  let releaseTag = null
  let printSourceHash = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--arch' && argv[i + 1]) {
      const raw = argv[++i]
      arches =
        raw === 'all'
          ? ['x64', 'arm64']
          : raw
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
    } else if (arg === '--dist' && argv[i + 1]) {
      distDir = argv[++i]
    } else if (arg === '--preview') {
      preview = true
    } else if (arg === '--force-build') {
      forceBuild = true
    } else if (arg === '--export-prebuilt' && argv[i + 1]) {
      exportPrebuiltDir = argv[++i]
    } else if (arg === '--release-tag' && argv[i + 1]) {
      releaseTag = argv[++i]
    } else if (arg === '--print-source-hash') {
      printSourceHash = true
    }
  }
  return { arches, preview, distDir, forceBuild, exportPrebuiltDir, releaseTag, printSourceHash }
}

async function main() {
  const repoRoot = path.resolve(__dirname, '../..')
  const { arches, preview, distDir, forceBuild, exportPrebuiltDir, releaseTag, printSourceHash } = parseCliArgs(
    process.argv.slice(2)
  )

  if (printSourceHash) {
    process.stdout.write(`${computeWinInstallerSourceHash(repoRoot)}\n`)
    return
  }

  if (exportPrebuiltDir) {
    await exportPrebuiltBinaries({
      repoRoot,
      outDir: path.resolve(repoRoot, exportPrebuiltDir),
      arches,
      releaseTag
    })
    return
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const version = pkg.version
  const channel = getReleaseChannel(version)
  const resolvedDist = path.resolve(repoRoot, distDir)

  for (const arch of arches) {
    console.log(`Building Windows Rust installer & bundle for ${arch} (v${version}, channel: ${channel})...`)
    await buildWindowsRustInstallerForArch({
      repoRoot,
      distDir: resolvedDist,
      arch,
      version,
      channel,
      preview,
      forceBuild
    })
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}

module.exports = {
  APP_LOCAL_MSVC_DLLS,
  BANNED_LEGACY_CRT_DLLS,
  PREBUILT_MANIFEST_REL,
  auditPeRuntimeHygiene,
  buildWindowsRustInstallerForArch,
  bundleAppLocalMsvcRuntime,
  canUsePrebuiltManifest,
  computeWinInstallerSourceHash,
  defaultMsvcRedistSearchDirs,
  discoverVcCrtDirs,
  discoverVsMsvcRedistDirs,
  downloadVerifiedBinary,
  exportPrebuiltBinaries,
  loadPrebuiltManifest,
  parseCliArgs,
  parsePeImportedDlls,
  resolvePrebuiltOrCompileBinaries,
  resolveWinInstallerCacheRoot,
  sha256File
}
