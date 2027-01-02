const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')

const { getReleaseChannel } = require('../release/artifacts')
const winSign = require('./win-sign').default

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

async function signIfEnabled(filePath) {
  if (process.env.WIN_SIGN) {
    await winSign({ path: filePath })
  }
}

async function buildWindowsRustInstallerForArch({ repoRoot, distDir, arch, version, channel, preview = false }) {
  const target = RUST_TARGETS[arch]
  if (!target) throw new Error(`Unsupported Windows architecture: ${arch}`)

  const workspaceDir = path.join(repoRoot, 'native', 'win-installer')
  const unpackedDir = path.join(distDir, arch === 'arm64' ? 'win-arm64-unpacked' : 'win-unpacked')
  if (!fs.statSync(unpackedDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`Expected unpacked Electron directory not found: ${unpackedDir}`)
  }

  // Build host packager first so ephemeral preview keys can be generated before compiling `cherry-updater`.
  execFileSync('cargo', ['build', '--release', '--bin', 'cherry-packager'], {
    cwd: workspaceDir,
    stdio: 'inherit'
  })
  const packagerExt = process.platform === 'win32' ? '.exe' : ''
  const packagerBin = path.join(workspaceDir, 'target', 'release', `cherry-packager${packagerExt}`)

  const { publicKeyB64, privateKeyB64, keyId } = resolveSigningKeys({ preview, packagerBin })

  // Build target Windows static-CRT stub launcher and unified installer/updater with the verification key baked in.
  execFileSync(
    'cargo',
    ['build', '--release', '--target', target, '--bin', 'cherry-launcher', '--bin', 'cherry-updater'],
    {
      cwd: workspaceDir,
      stdio: 'inherit',
      env: {
        ...process.env,
        CHERRY_INSTALLER_PUBLIC_KEY_B64: publicKeyB64
      }
    }
  )

  const targetReleaseDir = path.join(workspaceDir, 'target', target, 'release')
  const launcherBin = path.join(targetReleaseDir, 'cherry-launcher.exe')
  const updaterBin = path.join(targetReleaseDir, 'cherry-updater.exe')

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
}

function parseCliArgs(argv) {
  let arches = ['x64']
  let preview = false
  let distDir = 'dist'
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
    }
  }
  return { arches, preview, distDir }
}

async function main() {
  const repoRoot = path.resolve(__dirname, '../..')
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const version = pkg.version
  const channel = getReleaseChannel(version)
  const { arches, preview, distDir } = parseCliArgs(process.argv.slice(2))
  const resolvedDist = path.resolve(repoRoot, distDir)

  for (const arch of arches) {
    console.log(`Building Windows Rust installer & bundle for ${arch} (v${version}, channel: ${channel})...`)
    await buildWindowsRustInstallerForArch({
      repoRoot,
      distDir: resolvedDist,
      arch,
      version,
      channel,
      preview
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
  auditPeRuntimeHygiene,
  buildWindowsRustInstallerForArch,
  bundleAppLocalMsvcRuntime,
  defaultMsvcRedistSearchDirs,
  discoverVcCrtDirs,
  discoverVsMsvcRedistDirs,
  parseCliArgs,
  parsePeImportedDlls
}
