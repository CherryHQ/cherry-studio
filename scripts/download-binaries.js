/**
 * Downloads bundled binaries (mise, bun, uv, ripgrep, and Windows MinGit) for the
 * target platform during build.
 * Called from before-pack.js (and the dev script) to bundle binaries into resources/binaries/.
 *
 * Usage:
 *   node scripts/download-binaries.js [platform] [arch] [--packaging]
 *   e.g. node scripts/download-binaries.js darwin arm64
 *
 * Without --packaging (dev), downloads go to a cache shared by every git worktree
 * of this repository and are hard-linked into resources/binaries/, so a second
 * worktree costs links instead of a fresh download. --packaging prepares private
 * output from verified original assets in CHERRY_BINARY_CACHE (or a checkout-
 * scoped temporary cache), downloading at most three tools concurrently.
 */
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const os = require('os')
const { execFileSync, spawn } = require('child_process')

const REPO_ROOT = path.join(__dirname, '..')
const BINARIES_ROOT = path.join(REPO_ROOT, 'resources', 'binaries')

// Staging lives under a per-checkout id, not a pid: the same worktree must find
// its own partial download again to resume it, while two worktrees running
// against the shared cache at once must never write the same path.
const STAGING_PREFIX = '.staging-'
// A tree being replaced is parked under this prefix for the moment between the
// two renames. A crash there leaves one behind, so it shares the staging rule:
// cache-internal, never mirrored, swept when a run finishes.
const RETIRED_PREFIX = '.retired-'

// Long enough that a worktree parked for a couple of weeks keeps its download,
// short enough that abandoned versions do not pile up.
const UNREFERENCED_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000

// What a developer loses when an optional tool fails to download.
const IMPACT = {
  uv: 'Python tooling and Dependencies presets',
  rg: 'in-app search',
  mingit: 'the bundled git fallback (system git still works)',
  ffmpeg: 'audio/video probing and extraction'
}
const STAGING_DIR = STAGING_PREFIX + crypto.createHash('sha256').update(REPO_ROOT).digest('hex').slice(0, 8)

/**
 * Cache root shared by all worktrees: `<git-common-dir>/cherry-binaries`.
 * The common dir is the one .git that every worktree points back to — a
 * worktree's own gitdir is private to it and would defeat the sharing.
 * Returns null outside a git checkout (e.g. a source tarball), where the
 * caller falls back to downloading into resources/ directly.
 */
function resolveSharedCacheRoot() {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
    if (!commonDir) return null
    return path.join(path.resolve(REPO_ROOT, commonDir), 'cherry-binaries')
  } catch (error) {
    // Not a git checkout is legitimate (a source tarball); anything else — git
    // missing, safe.directory refusal — silently disables sharing, so say so.
    console.warn(`Shared binary cache unavailable, downloading into resources/: ${error.message}`)
    return null
  }
}

/** Link one file, falling back to a copy where hard links are unavailable. */
function linkFile(src, dest, stats) {
  const srcStat = fs.statSync(src)
  const destStat = fs.statSync(dest, { throwIfNoEntry: false })
  if (destStat) {
    // Inodes identify files only within one device. An inode of zero is unavailable.
    if (srcStat.ino !== 0 && destStat.ino === srcStat.ino && destStat.dev === srcStat.dev) return
    // A copied bundle never matches inodes, so compare size+mtime too or every run
    // re-copies ~200MB. getTime(), since utimesSync loses sub-ms precision.
    if (destStat.size === srcStat.size && destStat.mtime.getTime() === srcStat.mtime.getTime()) return
    fs.rmSync(dest, { recursive: true, force: true })
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  try {
    fs.linkSync(src, dest)
    stats.linked += 1
  } catch {
    fs.copyFileSync(src, dest)
    fs.utimesSync(dest, srcStat.atime, srcStat.mtime)
    stats.copied += 1
  }
}

/** Mirror a whole tree, dropping destination entries the source no longer has. */
function linkTree(srcDir, destDir, stats) {
  fs.mkdirSync(destDir, { recursive: true })
  const entries = fs.readdirSync(srcDir, { withFileTypes: true })
  const wanted = new Set(entries.map((entry) => entry.name))
  for (const stale of fs.readdirSync(destDir)) {
    if (!wanted.has(stale)) fs.rmSync(path.join(destDir, stale), { recursive: true, force: true })
  }
  for (const entry of entries) {
    const src = path.join(srcDir, entry.name)
    const dest = path.join(destDir, entry.name)
    if (entry.isDirectory()) linkTree(src, dest, stats)
    else linkFile(src, dest, stats)
  }
}

/**
 * Assemble the bundle from the shared cache: hard-link each complete cached
 * version into `bundleDir` and write its version marker. An incomplete version
 * is skipped, so a failed download leaves its staging and the existing bundle.
 */
function materialize(tools, platformKey, cacheRoot, bundleDir) {
  fs.mkdirSync(bundleDir, { recursive: true })
  const stats = { linked: 0, copied: 0 }
  for (const tool of tools) {
    const pkg = tool.packages[platformKey]
    if (!pkg) continue
    const versionDir = cachedVersionDir(cacheRoot, platformKey, tool)
    if (!fs.existsSync(versionDir)) continue
    const binaryPaths = pkg.binaries.map((binary) => path.join(versionDir, binary))
    const treeRoot = pkg.dir ? path.join(versionDir, pkg.dir) : null
    // Cache versions are directory-scoped. Staging from a failed transfer is not
    // a published tree and must not replace the bundle.
    if (!isUpToDate(binaryPaths, null, packageVersion(tool, platformKey), treeRoot, pkg.tree)) continue

    // Size and mtime cannot tell two reproducible builds apart, so a version
    // change replaces the bundle's copy instead of linking over it.
    const markerPath = path.join(bundleDir, tool.versionFile)
    const bundledVersion = fs.existsSync(markerPath) ? fs.readFileSync(markerPath, 'utf8').trim() : null
    if (bundledVersion !== packageVersion(tool, platformKey)) {
      if (pkg.dir) fs.rmSync(path.join(bundleDir, pkg.dir), { recursive: true, force: true })
      else for (const binary of pkg.binaries) fs.rmSync(path.join(bundleDir, binary), { force: true })
    }

    if (pkg.dir) linkTree(path.join(versionDir, pkg.dir), path.join(bundleDir, pkg.dir), stats)
    else for (const binary of pkg.binaries) linkFile(path.join(versionDir, binary), path.join(bundleDir, binary), stats)

    for (const binary of pkg.executableFiles ?? pkg.binaries) chmodExec(path.join(bundleDir, binary))
    // Marker last: a reader seeing the new version finds every binary in place.
    fs.writeFileSync(path.join(bundleDir, tool.versionFile), packageVersion(tool, platformKey), 'utf8')
  }
  return stats
}

/** Where the shared cache keeps one immutable copy of one tool version. */
function packageVersion(tool, platformKey) {
  return tool.packages[platformKey]?.version ?? tool.version
}

function cachedVersionDir(cacheRoot, platformKey, tool) {
  return path.join(cacheRoot, platformKey, tool.name, packageVersion(tool, platformKey))
}

/**
 * Reclaim cached versions nothing uses. A cached file hard-linked into any
 * worktree has nlink > 1, so nlink === 1 across the whole version means no
 * worktree references it. The age check covers filesystems without hard links,
 * where a copied bundle leaves nlink at 1 and the count proves nothing.
 */
function sweepUnreferencedVersions(cacheRoot, maxAgeMs) {
  const cutoff = Date.now() - maxAgeMs
  let reclaimed = 0
  // Every platform, not just this run's: a tree built for another platform would
  // otherwise sit here forever with nothing to visit it.
  for (const platformKey of readdirOrEmpty(cacheRoot)) {
    const platformDir = path.join(cacheRoot, platformKey)
    if (!statOrNull(platformDir)?.isDirectory()) continue
    for (const toolName of readdirOrEmpty(platformDir)) {
      if (toolName.startsWith(STAGING_PREFIX) || toolName.startsWith(RETIRED_PREFIX)) continue
      const toolDir = path.join(platformDir, toolName)
      if (!statOrNull(toolDir)?.isDirectory()) continue
      for (const version of readdirOrEmpty(toolDir)) {
        const versionDir = path.join(toolDir, version)
        const versionStat = statOrNull(versionDir)
        if (!versionStat || versionStat.mtimeMs > cutoff) continue
        if (hasReferencedFile(versionDir)) continue
        fs.rmSync(versionDir, { recursive: true, force: true })
        reclaimed += 1
      }
      rmdirIfEmpty(toolDir)
    }
    rmdirIfEmpty(platformDir)
  }
  return reclaimed
}

// A worktree sweeping the shared cache walks entries another worktree may delete
// or repopulate under it, so every step of the walk treats gone as nothing to do.
function statOrNull(target) {
  return fs.statSync(target, { throwIfNoEntry: false }) ?? null
}

function readdirOrEmpty(dir, options) {
  try {
    return fs.readdirSync(dir, options)
  } catch {
    return []
  }
}

function rmdirIfEmpty(dir) {
  try {
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir)
  } catch {
    // vanished, or a concurrent run's download landed in it between the two calls
  }
}

function hasReferencedFile(dir) {
  for (const entry of readdirOrEmpty(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (hasReferencedFile(target)) return true
    } else if ((statOrNull(target)?.nlink ?? 0) > 1) {
      return true
    }
  }
  return false
}

// ── Tool definitions ─────────────────────────────────────────────────
// Each tool declares: version, per-platform packages, and how to build
// the download URL / extract the archive.
//
// Package fields:
//   url       — full download URL
//   archive   — 'none' (bare binary) | 'zip' | 'zip-tree' | 'tar.gz'
//   binaries  — list of binary filenames to verify/chmod, relative to outputDir
//                (for 'zip-tree' these live under `dir`, e.g. 'git/cmd/git.exe')
//   archiveFiles — optional subset of binaries present inside the archive
//   localFiles — repository files copied into the package after extraction
//   dir       — for 'zip-tree' or a tar.gz tree: subdir under outputDir for the full tree
//   strip     — for zip: glob prefix per binary
//   stripComponents — tar.gz --strip-components depth (default 1)
//   version   — optional per-platform marker version (defaults to the tool version)
//   tree      — for a tar.gz tree: executables, shared-library and notice paths relative to dir
//   sha256    — checksum of the downloaded file (binary itself or archive)
//
// Tool fields:
//   supportedPlatforms — optional platform keys; other targets intentionally skip the tool

const MISE_VERSION = '2026.7.14'
const BUN_VERSION = '1.4.4'
const UV_VERSION = '0.13.6'
const RG_VERSION = '14.1.1'
const MINGIT_VERSION = '2.54.0'
const FFMPEG_VERSION = '8.1.2-27'

function miseUrl(file) {
  return `https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/${file}`
}
function bunUrl(asset) {
  return `https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${asset}.zip`
}
function uvUrl(asset, ext) {
  return `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset}.${ext}`
}
function rgUrl(asset, ext) {
  return `https://github.com/BurntSushi/ripgrep/releases/download/${RG_VERSION}/ripgrep-${RG_VERSION}-${asset}.${ext}`
}
function mingitUrl(asset) {
  return `https://github.com/git-for-windows/git/releases/download/v${MINGIT_VERSION}.windows.1/${asset}`
}
function ffmpegUrl(asset) {
  return `https://github.com/serversideup/ffmpeg-lgpl-builds/releases/download/v${FFMPEG_VERSION}/${asset}`
}
const FFMPEG_LGPL_TAG = 'ffmpeg-lgpl-v8.1.3-r1'
function ffmpegLgplUrl(asset) {
  return `https://github.com/CherryHQ/cherry-studio-ffmpeg-lgpl/releases/download/${FFMPEG_LGPL_TAG}/${asset}`
}
function linuxFfmpegPackage(arch, sha256) {
  return {
    url: ffmpegLgplUrl(`ffmpeg-lgpl-v8.1.3-linux-${arch}.tar.gz`),
    archive: 'tar.gz',
    dir: 'ffmpeg',
    stripComponents: 1,
    version: FFMPEG_LGPL_TAG,
    binaries: ['ffmpeg/bin/ffmpeg', 'ffmpeg/bin/ffprobe', 'ffmpeg/SOURCE.txt', 'ffmpeg/manifest.json'],
    executableFiles: ['ffmpeg/bin/ffmpeg', 'ffmpeg/bin/ffprobe'],
    // DT_RPATH is $ORIGIN/../lib, so the stripped archive tree stays intact under ffmpeg/.
    tree: {
      executables: ['bin/ffmpeg', 'bin/ffprobe'],
      // The SONAMEs ffmpeg/ffprobe load (FFmpeg 8.1); a glob would accept the versioned file alone.
      sharedLibraries: [
        'lib/libavcodec.so.62',
        'lib/libavfilter.so.11',
        'lib/libavformat.so.62',
        'lib/libavutil.so.60',
        'lib/libswresample.so.6',
        'lib/libswscale.so.9'
      ],
      notices: ['licenses/**', 'SOURCE.txt', 'manifest.json']
    },
    sha256
  }
}

/**
 * @typedef {object} BundledTool
 * @property {string} name
 * @property {string} version
 * @property {string} versionFile
 * @property {boolean} [required]
 * @property {string[]} [supportedPlatforms]
 * @property {Record<string, {url: string, archive: 'none' | 'zip' | 'zip-tree' | 'tar.gz', binaries: string[], sha256: string, dir?: string, strip?: string, stripComponents?: number, archiveFiles?: string[], localFiles?: {source: string, name: string}[], executableFiles?: string[], version?: string, tree?: {executables?: string[], sharedLibraries?: string[], notices?: string[]}}>} packages
 */

/** @type {BundledTool[]} */
const TOOLS = [
  {
    name: 'mise',
    version: MISE_VERSION,
    versionFile: '.mise-version',
    required: true,
    packages: {
      'darwin-arm64': {
        url: miseUrl(`mise-v${MISE_VERSION}-macos-arm64`),
        archive: 'none',
        binaries: ['mise'],
        sha256: '082262daa1cd73e22f71272c574afda560c4fcf39852bc18884eae9e13cd5f2c'
      },
      'darwin-x64': {
        url: miseUrl(`mise-v${MISE_VERSION}-macos-x64`),
        archive: 'none',
        binaries: ['mise'],
        sha256: '3a3cf40fd034f83bd5cdffd4d673d40b04a79d06affbd30e5fcc4f00ae0ac460'
      },
      'linux-x64': {
        url: miseUrl(`mise-v${MISE_VERSION}-linux-x64`),
        archive: 'none',
        binaries: ['mise'],
        sha256: 'fc96308f4fa085d7359892ac6351ededb35ecfabf1ddc34f5757bc755a2af8a6'
      },
      'linux-arm64': {
        url: miseUrl(`mise-v${MISE_VERSION}-linux-arm64`),
        archive: 'none',
        binaries: ['mise'],
        sha256: '94a01dd78c22819aa38f9ef6c0780f48d5160b7f1f557407d6d486667296be6d'
      },
      'win32-x64': {
        url: miseUrl(`mise-v${MISE_VERSION}-windows-x64.zip`),
        archive: 'zip',
        binaries: ['mise.exe', 'mise-shim.exe'],
        strip: 'mise/bin',
        sha256: 'fdf01891877650bd0f30ff99e493d88f72423b280867ca44062ee2cecd75c78c'
      },
      'win32-arm64': {
        url: miseUrl(`mise-v${MISE_VERSION}-windows-arm64.zip`),
        archive: 'zip',
        binaries: ['mise.exe', 'mise-shim.exe'],
        strip: 'mise/bin',
        sha256: '10627ebedc1e0a53fe669b9e93b1701975f0cba1165759bc270796a0de37b691'
      }
    }
  },
  {
    name: 'bun',
    version: BUN_VERSION,
    required: true,
    versionFile: '.bun-version',
    packages: {
      'darwin-arm64': {
        url: bunUrl('bun-darwin-aarch64'),
        archive: 'zip',
        binaries: ['bun'],
        strip: 'bun-darwin-aarch64',
        sha256: 'c240d7f0ccb90c263a849fcdb09b7ee62630d921348ed6aafda86b9d577bc510'
      },
      'darwin-x64': {
        url: bunUrl('bun-darwin-x64'),
        archive: 'zip',
        binaries: ['bun'],
        strip: 'bun-darwin-x64',
        sha256: '50a3491f73abc2fe81673171a85762d3bc2cc1680ccecadd983de99adf77977e'
      },
      'linux-arm64': {
        url: bunUrl('bun-linux-aarch64'),
        archive: 'zip',
        binaries: ['bun'],
        strip: 'bun-linux-aarch64',
        sha256: 'baa6bb36f51d6e58561e02bbea825038a9df454f673d6d776e8bbf86f8c7850e'
      },
      'linux-x64': {
        url: bunUrl('bun-linux-x64'),
        archive: 'zip',
        binaries: ['bun'],
        strip: 'bun-linux-x64',
        sha256: 'bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c'
      },
      'win32-x64': {
        url: bunUrl('bun-windows-x64'),
        archive: 'zip',
        binaries: ['bun.exe'],
        strip: 'bun-windows-x64',
        sha256: 'cd2c0fccc78f3ede1f50ca827a15f063eda13d4d150a3d0674f4f6e323d864a5'
      },
      'win32-arm64': {
        url: bunUrl('bun-windows-aarch64'),
        archive: 'zip',
        binaries: ['bun.exe'],
        strip: 'bun-windows-aarch64',
        sha256: '2d57a0eec0cb44d95c918c3f9734f60455a1306ae5085d76fc68f44e3ee30d09'
      }
    }
  },
  {
    name: 'uv',
    version: UV_VERSION,
    versionFile: '.uv-version',
    packages: {
      'darwin-arm64': {
        url: uvUrl('uv-aarch64-apple-darwin', 'tar.gz'),
        archive: 'tar.gz',
        binaries: ['uv', 'uvx'],
        sha256: '60fbd5c8a1ed681845eea28d9d622fcde03c51e91a43465b64a1e17db1ed3472'
      },
      'darwin-x64': {
        url: uvUrl('uv-x86_64-apple-darwin', 'tar.gz'),
        archive: 'tar.gz',
        binaries: ['uv', 'uvx'],
        sha256: '63ba17fdda55ad1a230d4b37fc6017ffa10c23688c83818bd3bfdf914c652a02'
      },
      'linux-arm64': {
        url: uvUrl('uv-aarch64-unknown-linux-gnu', 'tar.gz'),
        archive: 'tar.gz',
        binaries: ['uv', 'uvx'],
        sha256: '229e194255c7958d86d56e8790d969a6f74736592133f0dfd0076f754c642c1d'
      },
      'linux-x64': {
        url: uvUrl('uv-x86_64-unknown-linux-gnu', 'tar.gz'),
        archive: 'tar.gz',
        binaries: ['uv', 'uvx'],
        sha256: 'f29c3e94ffabd7e6f3ba521dba169a9b7ec12100bf3257087f0f24f6123f3645'
      },
      'win32-x64': {
        url: uvUrl('uv-x86_64-pc-windows-msvc', 'zip'),
        archive: 'zip',
        binaries: ['uv.exe', 'uvx.exe'],
        sha256: 'a2a8820d5eea32f08ef467ef3b7f66883a9b076d5737a2fc2fbb5f458d1bb50f'
      },
      'win32-arm64': {
        url: uvUrl('uv-aarch64-pc-windows-msvc', 'zip'),
        archive: 'zip',
        binaries: ['uv.exe', 'uvx.exe'],
        sha256: 'c2426c0c8e28b53d8c440e47a18d96ad4db51e159866c0e81435b196d7f0081c'
      }
    }
  },
  {
    name: 'rg',
    version: RG_VERSION,
    versionFile: '.rg-version',
    packages: {
      'darwin-arm64': {
        url: rgUrl('aarch64-apple-darwin', 'tar.gz'),
        archive: 'tar.gz',
        binaries: ['rg'],
        sha256: '24ad76777745fbff131c8fbc466742b011f925bfa4fffa2ded6def23b5b937be'
      },
      'darwin-x64': {
        url: rgUrl('x86_64-apple-darwin', 'tar.gz'),
        archive: 'tar.gz',
        binaries: ['rg'],
        sha256: 'fc87e78f7cb3fea12d69072e7ef3b21509754717b746368fd40d88963630e2b3'
      },
      'linux-arm64': {
        url: rgUrl('aarch64-unknown-linux-gnu', 'tar.gz'),
        archive: 'tar.gz',
        binaries: ['rg'],
        sha256: 'c827481c4ff4ea10c9dc7a4022c8de5db34a5737cb74484d62eb94a95841ab2f'
      },
      'linux-x64': {
        url: rgUrl('x86_64-unknown-linux-musl', 'tar.gz'),
        archive: 'tar.gz',
        binaries: ['rg'],
        sha256: '4cf9f2741e6c465ffdb7c26f38056a59e2a2544b51f7cc128ef28337eeae4d8e'
      },
      'win32-x64': {
        url: rgUrl('x86_64-pc-windows-msvc', 'zip'),
        archive: 'zip',
        binaries: ['rg.exe'],
        strip: `ripgrep-${RG_VERSION}-x86_64-pc-windows-msvc`,
        sha256: 'd0f534024c42afd6cb4d38907c25cd2b249b79bbe6cc1dbee8e3e37c2b6e25a1'
      },
      'win32-arm64': {
        url: rgUrl('x86_64-pc-windows-msvc', 'zip'),
        archive: 'zip',
        binaries: ['rg.exe'],
        strip: `ripgrep-${RG_VERSION}-x86_64-pc-windows-msvc`,
        sha256: 'd0f534024c42afd6cb4d38907c25cd2b249b79bbe6cc1dbee8e3e37c2b6e25a1'
      }
    }
  },
  {
    // Git for Windows MinGit — non-interactive, multi-file Git distribution.
    // Bundled as a fallback when the user has no system git (see
    // src/main/utils/bundledGit.ts). Windows-only: macOS/Linux use the system git. Unlike
    // the single-binary tools above it ships its whole tree under <key>/git/,
    // so it is run in place from resources rather than copied into cherry.bin.
    name: 'mingit',
    version: MINGIT_VERSION,
    versionFile: '.mingit-version',
    supportedPlatforms: ['win32-x64', 'win32-arm64'],
    packages: {
      'win32-x64': {
        url: mingitUrl(`MinGit-${MINGIT_VERSION}-64-bit.zip`),
        archive: 'zip-tree',
        dir: 'git',
        binaries: ['git/cmd/git.exe'],
        sha256: '04f937e1f0918b17b9be6f2294cb2bb66e96e1d9832d1c298e2de088a1d0e668'
      },
      'win32-arm64': {
        url: mingitUrl(`MinGit-${MINGIT_VERSION}-arm64.zip`),
        archive: 'zip-tree',
        dir: 'git',
        binaries: ['git/cmd/git.exe'],
        sha256: '68f6bdda5b58f4e40f431c0da48b05ba5596445314d5e491e7b4aebb1ec2e985'
      }
    }
  },
  {
    // Darwin and Windows stay flat. Linux keeps the CherryHQ shared tree under ffmpeg/.
    // Windows arm64 uses x64 emulation because this release has no native arm64 artifact.
    name: 'ffmpeg',
    version: FFMPEG_VERSION,
    versionFile: '.ffmpeg-version',
    supportedPlatforms: ['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64', 'linux-x64', 'linux-arm64'],
    packages: {
      'darwin-arm64': {
        url: ffmpegUrl('ffmpeg-8.1.2-aarch64-apple-darwin.tar.gz'),
        archive: 'tar.gz',
        stripComponents: 0,
        binaries: ['ffmpeg', 'ffprobe', 'COPYING.LGPLv2.1', 'SOURCE.txt', 'OPENSSL-LICENSE', 'FFMPEG-LICENSE.md'],
        executableFiles: ['ffmpeg', 'ffprobe'],
        sha256: 'ac0babf65798bf681da1dc81c4fe4ae049d0d26e161410174b0e120e3e783332'
      },
      'darwin-x64': {
        url: ffmpegUrl('ffmpeg-8.1.2-x86_64-apple-darwin.tar.gz'),
        archive: 'tar.gz',
        stripComponents: 0,
        binaries: ['ffmpeg', 'ffprobe', 'COPYING.LGPLv2.1', 'SOURCE.txt', 'OPENSSL-LICENSE', 'FFMPEG-LICENSE.md'],
        executableFiles: ['ffmpeg', 'ffprobe'],
        sha256: '51ac761dde58a600bb685a5d2510ae38d6ade1f62ef2ef556263c67cb69f2b00'
      },
      'win32-x64': {
        url: ffmpegUrl('ffmpeg-8.1.2-x86_64-pc-windows-msvc.tar.gz'),
        archive: 'tar.gz',
        stripComponents: 0,
        binaries: [
          'ffmpeg.exe',
          'ffprobe.exe',
          'libvpl-2.dll',
          'libwinpthread-1.dll',
          'libgcc_s_seh-1.dll',
          'libstdc++-6.dll',
          'libopenh264-7.dll',
          'COPYING.LGPLv2.1',
          'SOURCE.txt',
          'LIBVPL-LICENSE.txt',
          'LIBWINPTHREAD-LICENSE.txt',
          'LIBOPENH264-LICENSE.txt',
          'GCC-RUNTIME-LIBRARY-EXCEPTION.txt',
          'GCC-LICENSE.txt'
        ],
        archiveFiles: [
          'ffmpeg.exe',
          'ffprobe.exe',
          'libvpl-2.dll',
          'libwinpthread-1.dll',
          'libgcc_s_seh-1.dll',
          'libstdc++-6.dll',
          'libopenh264-7.dll',
          'COPYING.LGPLv2.1',
          'SOURCE.txt',
          'LIBVPL-LICENSE.txt',
          'LIBWINPTHREAD-LICENSE.txt',
          'LIBOPENH264-LICENSE.txt',
          'GCC-LICENSE.txt'
        ],
        localFiles: [
          {
            source: 'scripts/packaging/licenses/GCC-RUNTIME-LIBRARY-EXCEPTION.txt',
            name: 'GCC-RUNTIME-LIBRARY-EXCEPTION.txt'
          }
        ],
        executableFiles: ['ffmpeg.exe', 'ffprobe.exe'],
        sha256: 'fb2de01912edb449a5eba1cc487696c7f71ebb7b325e5c5c69434642ec2ba6b0'
      },
      'win32-arm64': {
        url: ffmpegUrl('ffmpeg-8.1.2-x86_64-pc-windows-msvc.tar.gz'),
        archive: 'tar.gz',
        stripComponents: 0,
        binaries: [
          'ffmpeg.exe',
          'ffprobe.exe',
          'libvpl-2.dll',
          'libwinpthread-1.dll',
          'libgcc_s_seh-1.dll',
          'libstdc++-6.dll',
          'libopenh264-7.dll',
          'COPYING.LGPLv2.1',
          'SOURCE.txt',
          'LIBVPL-LICENSE.txt',
          'LIBWINPTHREAD-LICENSE.txt',
          'LIBOPENH264-LICENSE.txt',
          'GCC-RUNTIME-LIBRARY-EXCEPTION.txt',
          'GCC-LICENSE.txt'
        ],
        archiveFiles: [
          'ffmpeg.exe',
          'ffprobe.exe',
          'libvpl-2.dll',
          'libwinpthread-1.dll',
          'libgcc_s_seh-1.dll',
          'libstdc++-6.dll',
          'libopenh264-7.dll',
          'COPYING.LGPLv2.1',
          'SOURCE.txt',
          'LIBVPL-LICENSE.txt',
          'LIBWINPTHREAD-LICENSE.txt',
          'LIBOPENH264-LICENSE.txt',
          'GCC-LICENSE.txt'
        ],
        localFiles: [
          {
            source: 'scripts/packaging/licenses/GCC-RUNTIME-LIBRARY-EXCEPTION.txt',
            name: 'GCC-RUNTIME-LIBRARY-EXCEPTION.txt'
          }
        ],
        executableFiles: ['ffmpeg.exe', 'ffprobe.exe'],
        sha256: 'fb2de01912edb449a5eba1cc487696c7f71ebb7b325e5c5c69434642ec2ba6b0'
      },
      'linux-x64': linuxFfmpegPackage('x64', '01ed4abb1c40da6433c36f6131e9d338d22126cd51be5e684c05058d83c021bf'),
      'linux-arm64': linuxFfmpegPackage('arm64', '7fe5183e3bbc8fcd359109547692c13dbf634316234cddfb006d2377c36f801f')
    }
  }
]

// ── Core logic ───────────────────────────────────────────────────────

function verifyHash(filePath, expected) {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
  if (hash !== expected) {
    fs.unlinkSync(filePath)
    throw new Error(`SHA256 mismatch: expected ${expected}, got ${hash}`)
  }
}

function chmodExec(filePath) {
  if (process.platform !== 'win32') fs.chmodSync(filePath, 0o755)
}

function isNonEmptyFile(filePath) {
  const stats = statOrNull(filePath)
  return stats !== null && stats.isFile() && stats.size > 0
}

function isUpToDate(binaryPaths, versionPath, expectedVersion, treeRoot = null, tree = null) {
  if (!binaryPaths.every(isNonEmptyFile)) return false
  if (treeRoot && tree && missingTreeEntries(treeRoot, tree).length > 0) return false
  // No marker path means the directory itself is version-scoped.
  if (!versionPath) return true
  if (!fs.existsSync(versionPath)) return false
  return fs.readFileSync(versionPath, 'utf8').trim() === expectedVersion
}

/** Paths are relative to the stripped tree root and must be files; `dir/**` means a non-empty directory. */
function missingTreeEntries(root, tree) {
  const required = [...(tree.executables ?? []), ...(tree.sharedLibraries ?? []), ...(tree.notices ?? [])]
  return required.filter((pattern) => !treeEntryExists(root, pattern))
}

function treeEntryExists(root, pattern) {
  if (pattern.endsWith('/**')) {
    const dir = path.join(root, pattern.slice(0, -3))
    return Boolean(statOrNull(dir)?.isDirectory()) && hasAnyFile(dir)
  }
  return Boolean(statOrNull(path.join(root, pattern))?.isFile())
}

function hasAnyFile(dir) {
  for (const entry of readdirOrEmpty(dir, { withFileTypes: true })) {
    if (entry.isFile()) return true
    if (entry.isDirectory() && hasAnyFile(path.join(dir, entry.name))) return true
  }
  return false
}

function download(url, dest) {
  console.log(`  Downloading: ${url}`)
  try {
    // -C - resumes a partial file, so an interrupted transfer over a slow link
    // does not restart from zero. `dest` is always version-scoped, so a resume
    // can only ever continue the same asset.
    execFileSync('curl', ['-fSL', '-C', '-', '--retry', '3', '--retry-all-errors', '-o', dest, url], {
      stdio: 'inherit'
    })
  } catch (error) {
    // 33 = the server refused the resume, which a plain download fixes. Anything
    // else (a dropped connection above all) must propagate with the partial
    // intact. Bad resumed bytes are caught by verifyHash, which deletes them.
    if (error.status !== 33) throw error
    fs.rmSync(dest, { force: true })
    execFileSync('curl', ['-fSL', '--retry', '3', '--retry-all-errors', '-o', dest, url], { stdio: 'inherit' })
  }
}

/**
 * Extract a zip in-process. On the windows-2022 runner image the
 * PowerShell 7 Microsoft.PowerShell.Archive module is on PSModulePath, and
 * loaded by Windows PowerShell 5.1 its -Force branch fails non-terminatingly
 * while powershell still exits 0 — so Expand-Archive cannot be trusted to fail
 * when extraction fails; the empty tree resurfaces later as a copy ENOENT.
 */
async function extractZipArchive(archivePath, destinationDir) {
  const StreamZip = require('node-stream-zip')
  fs.mkdirSync(destinationDir, { recursive: true })
  const zip = new StreamZip.async({ file: archivePath })
  try {
    await zip.extract(null, destinationDir)
  } catch (error) {
    throw new Error(`failed to extract ${path.basename(archivePath)}: ${error.message}`, { cause: error })
  } finally {
    await zip.close().catch(() => {})
  }
}

async function extract(archivePath, archive, outputDir, pkg) {
  const archiveFiles = pkg.archiveFiles ?? pkg.binaries
  if (archive === 'zip') {
    if (process.platform === 'win32') {
      const tmpExtract = path.join(outputDir, '__extract_tmp')
      try {
        await extractZipArchive(archivePath, tmpExtract)
        for (const b of archiveFiles) {
          const expected = pkg.strip ? `${pkg.strip}/${b}` : b
          const src = path.join(tmpExtract, expected)
          // A short extraction must fail here, named after the archive, not
          // later as a copyFileSync ENOENT that points at nothing.
          if (!fs.existsSync(src)) {
            throw new Error(`archive ${path.basename(archivePath)} did not contain ${expected}`)
          }
          fs.copyFileSync(src, path.join(outputDir, b))
        }
      } finally {
        fs.rmSync(tmpExtract, { recursive: true, force: true })
      }
    } else {
      const globs = archiveFiles.map((b) => (pkg.strip ? `${pkg.strip}/${b}` : b))
      execFileSync('unzip', ['-o', '-j', archivePath, ...globs, '-d', outputDir], { stdio: 'inherit' })
    }
  } else if (archive === 'zip-tree') {
    // Full-tree extraction (MinGit): preserve the whole directory layout under
    // pkg.dir instead of copying out individual binaries. Wipe first so a stale
    // tree from an older version can't leave orphaned files behind.
    const destDir = path.join(outputDir, pkg.dir)
    fs.rmSync(destDir, { recursive: true, force: true })
    fs.mkdirSync(destDir, { recursive: true })
    if (process.platform === 'win32') {
      await extractZipArchive(archivePath, destDir)
    } else {
      execFileSync('unzip', ['-o', '-q', archivePath, '-d', destDir], { stdio: 'inherit' })
    }
  } else if (archive === 'tar.gz' && pkg.dir) {
    // One top directory is stripped, then the whole remaining tree is kept.
    // Flat copies would break DT_RPATH ($ORIGIN/../lib) and drop licenses.
    const destDir = path.join(outputDir, pkg.dir)
    fs.rmSync(destDir, { recursive: true, force: true })
    fs.mkdirSync(destDir, { recursive: true })
    const stripComponents = pkg.stripComponents ?? 1
    execFileSync('tar', ['xzf', archivePath, '-C', destDir, `--strip-components=${stripComponents}`], {
      stdio: 'inherit'
    })
    const missing = pkg.tree ? missingTreeEntries(destDir, pkg.tree) : []
    if (missing.length > 0) {
      throw new Error(`FFmpeg tree at ${destDir} is missing ${missing.join(', ')}`)
    }
  } else if (archive === 'tar.gz') {
    // Extract to a tmp dir and copy only the listed binaries — tarballs often
    // ship LICENSE/README/man/completions that would otherwise bloat the bundle
    // and collide across tools when two of them share `outputDir`.
    const tmpExtract = path.join(outputDir, '__extract_tmp')
    fs.mkdirSync(tmpExtract, { recursive: true })
    try {
      const stripComponents = pkg.stripComponents ?? 1
      execFileSync('tar', ['xzf', archivePath, '-C', tmpExtract, `--strip-components=${stripComponents}`], {
        stdio: 'inherit'
      })
      for (const b of archiveFiles) {
        fs.copyFileSync(path.join(tmpExtract, b), path.join(outputDir, b))
      }
    } finally {
      fs.rmSync(tmpExtract, { recursive: true, force: true })
    }
  }
}

/**
 * Fetch one tool into `outputDir`, which holds exactly this version: the shared
 * cache gives each version its own directory, and a packaging run writes the
 * bundle it is building. `versionFile` publishes a marker alongside the
 * binaries, which the flat bundle needs to tell versions apart and the cache
 * does not, since its directory name already carries the version.
 */
async function downloadTool(tool, platformKey, outputDir, { versionFile = null, assetPath = null } = {}) {
  const pkg = tool.packages[platformKey]
  if (!pkg) {
    if (tool.required) {
      throw new Error(`[${tool.name}] No binary for "${platformKey}". Add an entry to packages.`)
    }
    console.log(`[${tool.name}] No binary for "${platformKey}", skipping`)
    return
  }

  // Before the up-to-date check: debris from a run that died mid-commit lives
  // here, and a later cache hit would otherwise skip past it forever.
  sweepRetired(outputDir)

  const version = packageVersion(tool, platformKey)
  const binaryPaths = pkg.binaries.map((binary) => path.join(outputDir, binary))
  const versionPath = versionFile ? path.join(outputDir, versionFile) : null
  const treeRoot = pkg.dir ? path.join(outputDir, pkg.dir) : null

  if (isUpToDate(binaryPaths, versionPath, version, treeRoot, pkg.tree)) {
    for (const binary of pkg.executableFiles ?? pkg.binaries) chmodExec(path.join(outputDir, binary))
    // A partial download of a version already installed has nothing left to
    // resume, and a cache hit is the one path that would otherwise never clear
    // it — leaving verifyBundledBinaries to reject the bundle on every run.
    discardStaging(outputDir, tool.name)
    console.log(`[${tool.name}] ${version} already installed`)
    return
  }

  fs.mkdirSync(outputDir, { recursive: true })
  // Staging keeps a partial download off the published paths, and keys it by
  // checkout so a rerun resumes its own transfer instead of another worktree's.
  const staging = path.join(outputDir, STAGING_DIR, tool.name)
  fs.mkdirSync(staging, { recursive: true })

  if (pkg.archive === 'none') {
    const staged = path.join(staging, `${pkg.binaries[0]}.${version}.part`)
    if (assetPath) fs.copyFileSync(assetPath, staged)
    else download(pkg.url, staged)
    verifyHash(staged, pkg.sha256)
    fs.renameSync(staged, path.join(staging, pkg.binaries[0]))
  } else {
    const ext = pkg.archive === 'tar.gz' ? 'tar.gz' : 'zip'
    const archivePath = path.join(staging, `${tool.name}-${version}.${ext}`)
    if (assetPath) fs.copyFileSync(assetPath, archivePath)
    else download(pkg.url, archivePath)
    verifyHash(archivePath, pkg.sha256)
    await extract(archivePath, pkg.archive, staging, pkg)
    fs.unlinkSync(archivePath)
  }

  for (const file of pkg.localFiles ?? []) {
    const destination = path.join(staging, file.name)
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.copyFileSync(path.join(REPO_ROOT, file.source), destination)
  }

  commitStaged(staging, outputDir, pkg)
  for (const binary of pkg.executableFiles ?? pkg.binaries) chmodExec(path.join(outputDir, binary))

  if (versionPath) {
    // Rename, never write in place: an in-place write keeps the marker's inode
    // and would push the new version through any hard link to it. Last, so a
    // reader seeing the new version finds every binary already committed.
    const stagedMarker = path.join(staging, path.basename(versionPath))
    fs.writeFileSync(stagedMarker, version, 'utf8')
    fs.renameSync(stagedMarker, versionPath)
  }

  // Only on success: an interrupted run keeps its partial file to resume from.
  discardStaging(outputDir, tool.name)
  console.log(`[${tool.name}] Installed ${pkg.binaries.join(', ')} ${version}`)
}

/** Drop this checkout's staging for one tool, and the parent once it is empty. */
function discardStaging(outputDir, toolName) {
  fs.rmSync(path.join(outputDir, STAGING_DIR, toolName), { recursive: true, force: true })
  rmdirIfEmpty(path.join(outputDir, STAGING_DIR))
}

/**
 * Move verified staging results into place with rename, so nothing reads a
 * half-written file. Atomicity is per file, not per tool: a multi-file tool
 * commits as a sequence of renames, and zip-tree has a gap between retiring the
 * old tree and moving the new one in, both observable to a concurrent run.
 * Since the cache keys each version separately, such a run publishes the same
 * bytes, so the outcome converges. zip-tree retires rather than merges, so a
 * shrinking release leaves no orphans.
 */
function commitStaged(staging, outputDir, pkg) {
  if (pkg.dir) {
    const finalDir = path.join(outputDir, pkg.dir)
    const retired = path.join(outputDir, `${RETIRED_PREFIX}${process.pid}-${pkg.dir}`)
    const hadPrevious = fs.existsSync(finalDir)
    if (hadPrevious) fs.renameSync(finalDir, retired)
    try {
      fs.renameSync(path.join(staging, pkg.dir), finalDir)
    } catch (error) {
      // finalDir was moved aside, so anything there now came from a concurrent
      // run publishing the same version — take it. Without that move, the same
      // error means the retire step failed and the old tree is still live.
      const publishedByPeer = (error.code === 'ENOTEMPTY' || error.code === 'EEXIST') && hadPrevious
      if (!publishedByPeer) {
        if (hadPrevious && !fs.existsSync(finalDir)) fs.renameSync(retired, finalDir)
        throw error
      }
    }
    fs.rmSync(retired, { recursive: true, force: true })
    return
  }
  for (const binary of pkg.binaries) {
    fs.renameSync(path.join(staging, binary), path.join(outputDir, binary))
  }
}

// ── Main ─────────────────────────────────────────────────────────────

function runCurl(url, destination, resume = true) {
  return new Promise((resolve, reject) => {
    const args = ['-fSL', ...(resume ? ['-C', '-'] : []), '--retry', '3', '--retry-all-errors', '-o', destination, url]
    const child = spawn('curl', args, { stdio: 'inherit' })
    child.once('error', reject)
    child.once('close', (status) => {
      if (status === 0) resolve()
      else reject(Object.assign(new Error(`curl exited ${status}: ${url}`), { status }))
    })
  })
}

function claimPartial(root, tool, digest) {
  const parent = path.join(root, 'partial', STAGING_DIR, `${tool}-${digest}`)
  fs.mkdirSync(parent, { recursive: true })
  const directory = path.join(parent, `${process.pid}-${crypto.randomUUID()}.active`)
  for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    let available = entry.name.endsWith('.idle')
    const owner = /^(\d+)-.*\.active$/.exec(entry.name)
    if (owner) {
      try {
        process.kill(Number(owner[1]), 0)
      } catch (error) {
        available = error.code === 'ESRCH'
      }
    }
    if (!available) continue
    try {
      fs.renameSync(path.join(parent, entry.name), directory)
      return { directory, complete: false }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  fs.mkdirSync(directory)
  return { directory, complete: false }
}

function toolTiming(tool, phase, started, extra = {}) {
  process.stdout.write(`${JSON.stringify({ tool, phase, elapsedMs: Date.now() - started, ...extra })}\n`)
}

async function prepareTools(
  platform,
  arch,
  {
    tools = TOOLS,
    resourcesDir = BINARIES_ROOT,
    cacheDir = process.env.CHERRY_BINARY_CACHE || path.join(os.tmpdir(), `cherry-tool-assets-${STAGING_DIR}`)
  } = {}
) {
  const platformKey = `${platform}-${arch}`
  const bundleDir = path.join(resourcesDir, platformKey)
  const pending = []
  for (const tool of tools) {
    const pkg = tool.packages[platformKey]
    if (!pkg) continue
    if (
      isUpToDate(
        pkg.binaries.map((name) => path.join(bundleDir, name)),
        path.join(bundleDir, tool.versionFile),
        packageVersion(tool, platformKey),
        pkg.dir ? path.join(bundleDir, pkg.dir) : null,
        pkg.tree
      )
    ) {
      await downloadTool(tool, platformKey, bundleDir, { versionFile: tool.versionFile })
    } else {
      pending.push(tool)
    }
  }
  if (pending.length === 0) {
    verifyBundledBinaries(platform, arch, { tools, resourcesDir })
    return
  }
  let temporary = false
  let root = cacheDir
  try {
    if (!root) throw new Error('No persistent asset cache configured')
    fs.mkdirSync(path.join(root, 'complete'), { recursive: true })
    fs.mkdirSync(path.join(root, 'partial'), { recursive: true })
  } catch (error) {
    if (root) process.stderr.write(`Asset cache unavailable: ${error.message}\n`)
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cherry-tool-assets-'))
    fs.mkdirSync(path.join(root, 'complete'))
    temporary = true
  }
  const transfers = []
  const assets = new Map()
  const errors = []
  let next = 0
  try {
    await Promise.all(
      Array.from({ length: Math.min(3, pending.length) }, async () => {
        while (next < pending.length) {
          const tool = pending[next++]
          const pkg = tool.packages[platformKey]
          const blob = path.join(root, 'complete', pkg.sha256)
          const started = Date.now()
          try {
            if (fs.existsSync(blob)) {
              try {
                verifyHash(blob, pkg.sha256)
                assets.set(tool, blob)
                toolTiming(tool.name, 'cache-verify', started, { cacheHit: true })
                continue
              } catch (error) {
                process.stderr.write(`[${tool.name}] Ignoring invalid asset cache: ${error.message}\n`)
              }
            }
            const transfer = claimPartial(root, tool.name, pkg.sha256)
            transfers.push(transfer)
            const asset = path.join(transfer.directory, 'asset.part')
            const downloadStarted = Date.now()
            try {
              await runCurl(pkg.url, asset)
            } catch (error) {
              if (error.status !== 33) throw error
              fs.rmSync(asset, { force: true })
              await runCurl(pkg.url, asset, false)
            }
            toolTiming(tool.name, 'download', downloadStarted, { cacheHit: false })
            const verifyStarted = Date.now()
            verifyHash(asset, pkg.sha256)
            toolTiming(tool.name, 'asset-verify', verifyStarted)
            transfer.complete = true
            try {
              fs.linkSync(asset, blob)
            } catch (error) {
              try {
                if (error.code !== 'EEXIST') throw error
                verifyHash(blob, pkg.sha256)
              } catch (cacheError) {
                process.stderr.write(`[${tool.name}] Asset cache publication skipped: ${cacheError.message}\n`)
              }
            }
            assets.set(tool, asset)
          } catch (error) {
            errors.push(new Error(`[${tool.name}] ${error.message}`, { cause: error }))
          }
        }
      })
    )
    for (const [tool, assetPath] of assets) {
      const started = Date.now()
      try {
        await downloadTool(tool, platformKey, bundleDir, { versionFile: tool.versionFile, assetPath })
        toolTiming(tool.name, 'extract-install', started)
      } catch (error) {
        errors.push(new Error(`[${tool.name}] ${error.message}`, { cause: error }))
      }
    }
    if (errors.length) throw new AggregateError(errors, errors.map((error) => error.message).join('\n'))
  } finally {
    for (const transfer of transfers) {
      if (transfer.complete) fs.rmSync(transfer.directory, { recursive: true, force: true })
      else fs.renameSync(transfer.directory, transfer.directory.replace(/\.active$/, '.idle'))
    }
    if (temporary) fs.rmSync(root, { recursive: true, force: true })
  }
  verifyBundledBinaries(platform, arch, { tools, resourcesDir })
}

async function main() {
  const argv = process.argv.slice(2)
  const positional = argv.filter((arg) => !arg.startsWith('--'))
  const packaging = argv.includes('--packaging')
  // `--only=<tool>` lets CI fetch one tool, e.g. FFmpeg for its integration tests.
  const only = argv.find((arg) => arg.startsWith('--only='))?.slice('--only='.length)
  const tools = only ? TOOLS.filter((tool) => tool.name === only) : TOOLS
  if (tools.length === 0) throw new Error(`Unknown tool: ${only}`)
  const platform = positional[0] || process.platform
  const arch = positional[1] || process.arch
  const platformKey = `${platform}-${arch}`

  if (packaging) return prepareTools(platform, arch)

  console.log(`Downloading binaries for ${platformKey}...`)

  const bundleDir = path.join(BINARIES_ROOT, platformKey)
  const cacheRoot = resolveSharedCacheRoot()
  const failed = []

  for (const tool of tools) {
    const outputDir = cacheRoot ? cachedVersionDir(cacheRoot, platformKey, tool) : bundleDir
    try {
      await downloadTool(tool, platformKey, outputDir, { versionFile: cacheRoot ? null : tool.versionFile })
      if (cacheRoot && tool.packages[platformKey]) touch(outputDir)
    } catch (error) {
      if (tool.required) throw error
      failed.push({ name: tool.name, message: error.message })
    }
  }

  const downloadDir = cacheRoot ? path.join(cacheRoot, platformKey) : bundleDir

  if (!cacheRoot) {
    report(failed, `All binaries downloaded to ${bundleDir}`)
    return
  }

  const stats = materialize(tools, platformKey, cacheRoot, bundleDir)
  let reclaimed = 0
  try {
    reclaimed = sweepUnreferencedVersions(cacheRoot, UNREFERENCED_CACHE_TTL_MS)
  } catch (error) {
    // The bundle is already assembled; reclaiming disk must never be what turns
    // a finished run into a failed one.
    console.warn(`Cache reclaim skipped: ${error.message}`)
  }

  const how =
    stats.copied > 0 ? `${stats.linked} linked, ${stats.copied} copied (hard links unavailable)` : 'hard-linked'
  report(failed, `Bundle ${how} from ${downloadDir}${reclaimed ? `, reclaimed ${reclaimed} unused version(s)` : ''}`)
}

/** Retired trees exist only between two renames; anything left is debris. */
function sweepRetired(dir) {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir)) {
    if (entry.startsWith(RETIRED_PREFIX)) fs.rmSync(path.join(dir, entry), { recursive: true, force: true })
  }
}

function touch(dir) {
  const now = new Date()
  try {
    fs.utimesSync(dir, now, now)
  } catch {
    // a read-only cache still works, it just cannot be aged out
  }
}

/**
 * A failed optional tool leaves the app without that CLI, so it gets a block of
 * its own rather than one warn line buried in curl progress output.
 */
function report(failed, summary) {
  console.log(summary)
  if (failed.length === 0) return
  console.warn(`\n${'='.repeat(60)}`)
  for (const { name, message } of failed) {
    console.warn(`  ${name} FAILED — ${IMPACT[name] ?? 'this tool is unavailable'}`)
    console.warn(`    ${message}`)
  }
  console.warn(`  Retry with: pnpm download:binaries`)
  console.warn(`${'='.repeat(60)}\n`)
}

/**
 * Assert every bundled binary exists for the target platform. Dev keeps the
 * lenient main() (non-required tools downgrade to a warning), but a release must
 * never ship a half-empty resources/binaries/<platform> — a transient GitHub
 * outage during download would otherwise produce a working build with no rg
 * (search breaks) and no error. Call this from before-pack.js after main().
 */
function verifyBundledBinaries(platform, arch, options = {}) {
  // `tools` / `resourcesDir` injectable for tests; production callers pass none.
  const { tools = TOOLS, resourcesDir = BINARIES_ROOT } = options
  const platformKey = `${platform}-${arch}`
  const outputDir = path.join(resourcesDir, platformKey)
  const problems = []

  for (const tool of tools) {
    const pkg = tool.packages[platformKey]
    if (!pkg) {
      if (!tool.supportedPlatforms || tool.supportedPlatforms.includes(platformKey)) {
        problems.push(`${tool.name} (no package for ${platformKey})`)
      }
      continue
    }
    for (const binary of pkg.binaries) {
      if (!isNonEmptyFile(path.join(outputDir, binary))) {
        problems.push(`${path.join(platformKey, binary)} (expected a non-empty regular file)`)
      }
    }
    if (pkg.tree && pkg.dir) {
      for (const pattern of missingTreeEntries(path.join(outputDir, pkg.dir), pkg.tree)) {
        problems.push(`${path.join(platformKey, pkg.dir, pattern)} (required FFmpeg tree entry)`)
      }
    }
    // BinaryManager refuses to extract a tool whose marker is missing, so a
    // bundle without one ships a dead toolchain and no error until runtime.
    const markerPath = path.join(outputDir, tool.versionFile)
    const expectedVersion = pkg.version ?? tool.version
    if (!fs.existsSync(markerPath)) {
      problems.push(`${path.join(platformKey, tool.versionFile)} (missing; the app would never extract ${tool.name})`)
    } else {
      const marked = fs.readFileSync(markerPath, 'utf8').trim()
      if (marked !== expectedVersion) {
        problems.push(`${path.join(platformKey, tool.versionFile)} says ${marked}, expected ${expectedVersion}`)
      }
    }
  }

  // electron-builder packs resources/ wholesale, so an interrupted download
  // would otherwise ship its partial archives inside the app.
  if (fs.existsSync(outputDir)) {
    for (const entry of fs.readdirSync(outputDir)) {
      if (entry.startsWith(STAGING_PREFIX) || entry.startsWith(RETIRED_PREFIX)) {
        problems.push(`${path.join(platformKey, entry)} (download debris that would be packaged)`)
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`Bundled binaries are not shippable for ${platformKey}:\n  ${problems.join('\n  ')}`)
  }
  console.log(`Verified all bundled binaries exist for ${platformKey}`)
}

module.exports = {
  cachedVersionDir,
  download,
  downloadTool,
  extract,
  extractZipArchive,
  materialize,
  sweepUnreferencedVersions,
  verifyBundledBinaries,
  TOOLS,
  prepareTools,
  PACKAGING_DOWNLOAD_VERSION: 1
}

// Only auto-download when run directly (node scripts/download-binaries.js ...).
// before-pack.js requires this module for verifyBundledBinaries without
// triggering a download for the build host's platform.
if (require.main === module) {
  main().catch((error) => {
    console.error('Failed to download binaries:', error.message)
    process.exitCode = 1
  })
}
