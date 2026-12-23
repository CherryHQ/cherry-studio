import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { ReadableStream as NodeReadableStream } from 'node:stream/web'

import type { ReadEntry } from 'tar'

import { application } from '@application'
import { loggerService } from '@logger'
import { CHINA_NPM_REGISTRY, OFFICIAL_NPM_REGISTRY } from '@main/utils/packageRegistry'

import {
  MIRROR_PROBE_MIN_BYTES,
  type RangeDownloadOptions,
  rankMirrorsBySpeed,
  resumablePartialBytesSync,
  streamToFileVerified,
  withMirrorFallback
} from './downloadEngine'
import { detectLlamaAcceleration, selectedLlamaAcceleration, selectCpuFallback } from './llamaAcceleration'
import {
  applyGithubMirror,
  type DownloadSourcePreference,
  orderDownloadUrls,
  readInstallMirrorSettings
} from './modelSource'
import type { ArtifactPlatformFiles, SharedArtifact } from './runtimeArtifacts'
import { currentPlatformKey } from './runtimeArtifacts'

const logger = loggerService.withContext('sharedArtifactAcquisition')

/**
 * Acquisition of shared native runtimes published as npm packages. The whole tarball is
 * verified against one digest and the current platform's files are extracted from that
 * same verified stream, so nothing inside needs a checksum of its own.
 *
 * npmmirror.com is a byte-identical registry mirror, so mirror order is a reachability
 * choice only — the digest makes it irrelevant which one served the bytes.
 */
const NPM_REGISTRIES = {
  npmjs: OFFICIAL_NPM_REGISTRY,
  npmmirror: CHINA_NPM_REGISTRY
} as const

export type ArtifactRegistryId = keyof typeof NPM_REGISTRIES

export function artifactRegistryOrder(
  preference: DownloadSourcePreference
): [ArtifactRegistryId, ...ArtifactRegistryId[]] {
  return preference === 'china-first' ? ['npmmirror', 'npmjs'] : ['npmjs', 'npmmirror']
}

/** The platform's files, or undefined where the artifact ships none (see
 * {@link SharedArtifact.platforms}). */
export function artifactPlatformFiles(artifact: SharedArtifact): ArtifactPlatformFiles | undefined {
  return artifact.platforms[currentPlatformKey()]
}

export function isArtifactSupported(artifact: SharedArtifact): boolean {
  if (!artifactPlatformFiles(artifact)) return false
  if (process.platform !== 'darwin' || !artifact.minimumMacOS) return true
  const actual = process.getSystemVersion?.().split('.').map(Number)
  const required = artifact.minimumMacOS.split('.').map(Number)
  if (!actual || actual.some((part) => !Number.isFinite(part))) return false
  for (let index = 0; index < required.length; index += 1) {
    const difference = (actual[index] ?? 0) - required[index]
    if (difference !== 0) return difference > 0
  }
  return true
}

function artifactInstallDir(artifact: SharedArtifact, platform: ArtifactPlatformFiles): string {
  return path.join(application.getPath(artifact.installDirKey), platform.installSubdir)
}

/**
 * Absolute path to the artifact's loadable entry file — for onnxruntime-node, what the
 * inference worker exports as `CHERRY_ONNXRUNTIME_BINDING_PATH` before its first lazy
 * require. Returns a path even on an unsupported platform (callers are gated earlier by
 * the bundle's `unsupported` status), so it never has to be null-checked at the use site.
 */
export function artifactEntryPath(artifact: SharedArtifact): string {
  const platform = artifactPlatformFiles(artifact)
  if (!platform) return path.join(application.getPath(artifact.installDirKey), '')
  return path.join(artifactInstallDir(artifact, platform), platform.entryFile)
}

/**
 * Whether the artifact is usable now. `true` on a platform it does not ship for: there is
 * nothing to install there, and reporting "missing" would make bundles offer a download
 * that cannot exist. Those bundles are already `unsupported` via the platform matrix.
 */
export function isArtifactInstalled(artifact: SharedArtifact): boolean {
  const platform = artifactPlatformFiles(artifact)
  if (!platform) return true
  return pendingArtifactArchives(artifact, platform).length === 0
}

export function pendingArtifactArchives(
  artifact: SharedArtifact,
  platform: ArtifactPlatformFiles,
  backend = selectedLlamaAcceleration()
) {
  const extras = backend ? (platform.accelerators?.[backend] ?? []) : []
  return [...extras, platform].filter((item) => !platformFilesInstalled(artifact, item))
}

export function platformFilesInstalled(artifact: SharedArtifact, platform: ArtifactPlatformFiles): boolean {
  const dir = artifactInstallDir(artifact, platform)
  return [platform.entryFile, ...platform.supportFiles].every((file) => fs.existsSync(path.join(dir, file)))
}

function tarballUrls(
  artifact: SharedArtifact,
  platform: ArtifactPlatformFiles,
  registryOrder: readonly ArtifactRegistryId[]
): string[] {
  const { githubMirror, npmRegistry } = readInstallMirrorSettings()
  if (platform.tarballUrls) {
    return applyGithubMirror(
      orderDownloadUrls(platform.tarballUrls, registryOrder[0] === 'npmmirror' ? 'china-first' : 'global-first'),
      githubMirror
    )
  }
  const fileName = tarballFileName(platform, artifact.version)
  const urls = registryOrder.map((id) => `${NPM_REGISTRIES[id]}/${platform.packageName}/-/${fileName}`)
  if (!npmRegistry) return urls
  const customUrl = `${npmRegistry}/${platform.packageName}/-/${fileName}`
  return urls.includes(customUrl) ? [customUrl, ...urls.filter((u) => u !== customUrl)] : [customUrl, ...urls]
}

/** npm names a tarball after the unscoped package: `@scope/name` publishes `name-<version>.tgz`. */
function tarballFileName(platform: ArtifactPlatformFiles, version: string): string {
  return `${platform.packageName.split('/').pop()}-${version}.tgz`
}

/**
 * Download and install the artifact for the current platform. Not idempotent by itself —
 * {@link LocalModelStorageService.ensureArtifact} owns the already-installed check and the
 * coalescing of concurrent callers.
 */
export async function installArtifact(
  artifact: SharedArtifact,
  signal: AbortSignal,
  onProgress: ((fraction: number) => void) | undefined,
  registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]],
  rangeOptions?: RangeDownloadOptions
): Promise<void> {
  const platform = artifactPlatformFiles(artifact)
  if (!platform) return // nothing ships for this platform

  const tmpDir = artifactStagingDir(artifact)
  await fs.promises.mkdir(tmpDir, { recursive: true })
  let completedInstall = false

  try {
    const backend = platform.accelerators && (await detectLlamaAcceleration())
    const archives = pendingArtifactArchives(artifact, platform, backend)
    const total = archives.reduce((sum, item) => sum + (item.downloadBytes ?? 1), 0)
    let completed = 0
    for (const item of archives) {
      signal.throwIfAborted()
      const size = item.downloadBytes ?? 1
      let urls = tarballUrls(artifact, item, registryOrder)
      if (urls.length > 1 && (item.downloadBytes ?? 0) >= MIRROR_PROBE_MIN_BYTES) {
        urls = await rankMirrorsBySpeed(urls, signal)
      }
      const tarballPath = path.join(tmpDir, path.posix.basename(new URL(urls[0]).pathname))
      const extractDir = path.join(tmpDir, 'extract', item.installSubdir)
      try {
        await withMirrorFallback(urls, signal, artifact.id, (url) =>
          streamToFileVerified(url, tarballPath, {
            sha256: item.tarballSha256,
            signal,
            sizeBytes: item.downloadBytes,
            rangeOptions,
            onProgress: (fraction) => onProgress?.((completed + fraction * size) / total)
          })
        )
        signal.throwIfAborted()
        await extractPlatformFiles(tarballPath, extractDir, item, signal)
        signal.throwIfAborted()
        await installExtractedFiles(extractDir, artifactInstallDir(artifact, item), item)
        await fs.promises.rm(tarballPath, { force: true }).catch(() => {})
        await fs.promises.rm(extractDir, { recursive: true, force: true }).catch(() => {})
      } catch (error) {
        if (signal.aborted || item === platform) throw error
        selectCpuFallback()
        logger.warn('optional GPU runtime unavailable; installing the CPU runtime', {
          packageName: item.packageName,
          error
        })
      }
      completed += size
    }
    signal.throwIfAborted()
    completedInstall = true
    logger.info('shared artifact installed', { artifact: artifact.id, platform: currentPlatformKey() })
  } finally {
    if (completedInstall) {
      await fs.promises.rm(tmpDir, { recursive: true, force: true })
    } else {
      await sweepArtifactStaging(artifact, { chunkBytes: rangeOptions?.chunkBytes })
    }
  }
}

/** Extracts only the current platform's files, flattened onto `extractDir` — the prefix
 * depth is exactly what has to be stripped for entries to land as bare filenames. */
async function extractPlatformFiles(
  tarballPath: string,
  extractDir: string,
  platform: ArtifactPlatformFiles,
  signal: AbortSignal
): Promise<void> {
  await fs.promises.mkdir(extractDir, { recursive: true })
  const wanted = new Set([platform.entryFile, ...platform.supportFiles])
  if (tarballPath.endsWith('.zip')) {
    const { default: StreamZip } = await import('node-stream-zip')
    const zip = new StreamZip.async({ file: tarballPath })
    try {
      for (const file of wanted) await zip.extract(platform.tarballPrefix + file, path.join(extractDir, file))
    } finally {
      await zip.close()
    }
    return
  }
  const { extract } = await import('tar')
  // node-tar refuses a link whose target is itself a link, which is how release archives
  // chain `lib.dylib -> lib.1.dylib -> lib.1.1.1.dylib`; such links are recreated below.
  const links: Array<{ name: string; target: string }> = []
  const options = {
    cwd: extractDir,
    strip: platform.tarballPrefix.split('/').filter(Boolean).length,
    filter: (entryPath: string, entry: ReadEntry | fs.Stats) => {
      const name = entryPath.slice(platform.tarballPrefix.length)
      if (!entryPath.startsWith(platform.tarballPrefix) || !wanted.has(name)) return false
      if ('type' in entry && entry.type === 'SymbolicLink') {
        links.push({ name, target: entry.linkpath ?? '' })
        return false
      }
      return true
    }
  }
  if (tarballPath.endsWith('.tar.xz')) {
    const { default: xz } = await import('xz-decompress')
    const source = fs.createReadStream(tarballPath, { signal })
    const decompressed = new xz.XzReadableStream(Readable.toWeb(source) as ReadableStream<Uint8Array>)
    await pipeline(Readable.fromWeb(decompressed as unknown as NodeReadableStream<Uint8Array>), extract(options), {
      signal
    })
  } else {
    await extract({ ...options, file: tarballPath })
  }
  for (const { name, target } of links) {
    if (!wanted.has(target)) throw new Error(`tarball link points outside the artifact: ${name} -> ${target}`)
    await fs.promises.symlink(target, path.join(extractDir, name))
  }
  for (const file of wanted) {
    if (!fs.existsSync(path.join(extractDir, file))) {
      throw new Error(`tarball is missing expected file: ${platform.tarballPrefix}${file}`)
    }
  }
}

/** Moves the verified files into place. The support files land before the entry file, so
 * {@link isArtifactInstalled} can never see a binding whose libraries have not arrived. */
async function installExtractedFiles(
  extractDir: string,
  installDir: string,
  platform: ArtifactPlatformFiles
): Promise<void> {
  await fs.promises.mkdir(installDir, { recursive: true })
  for (const file of [...platform.supportFiles, platform.entryFile]) {
    await fs.promises.rename(path.join(extractDir, file), path.join(installDir, file))
  }
}

/** Where {@link installArtifact} stages the tarball and its extracted files. */
export function artifactStagingDir(artifact: SharedArtifact): string {
  return application.getPath(artifact.installDirKey, '.tmp')
}

/**
 * Clean stale extraction/temp files in `artifact`'s staging dir while keeping validated
 * resumable `.part` + `.part.json` files for pending archives.
 */
export async function sweepArtifactStaging(
  artifact: SharedArtifact,
  options?: { tmpDir?: string; installed?: boolean; chunkBytes?: number }
): Promise<void> {
  const tmpDir = options?.tmpDir ?? artifactStagingDir(artifact)
  const platform = artifactPlatformFiles(artifact)
  const installed = options?.installed ?? isArtifactInstalled(artifact)
  if (!platform || installed) {
    await fs.promises.rm(tmpDir, { recursive: true, force: true })
    return
  }

  let entries: string[]
  try {
    entries = await fs.promises.readdir(tmpDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await fs.promises.rm(tmpDir, { recursive: true, force: true })
      return
    }
    throw error
  }

  const candidateArchives = [platform, ...Object.values(platform.accelerators ?? {}).flat()].filter(
    (item) => !platformFilesInstalled(artifact, item)
  )
  const validShas = [...new Set(candidateArchives.map((item) => item.tarballSha256))]
  const retainedParts = new Set<string>()
  for (const entry of entries) {
    if (!entry.endsWith('.part')) continue
    const target = path.join(tmpDir, entry.slice(0, -'.part'.length))
    if (validShas.some((sha256) => resumablePartialBytesSync(target, sha256, options?.chunkBytes) > 0)) {
      retainedParts.add(entry)
    }
  }

  for (const entry of entries) {
    if (retainedParts.has(entry)) continue
    if (entry.endsWith('.part.json') && retainedParts.has(entry.slice(0, -'.json'.length))) continue
    await fs.promises.rm(path.join(tmpDir, entry), { recursive: true, force: true })
  }

  const remaining = await fs.promises.readdir(tmpDir).catch(() => [])
  if (remaining.length === 0) {
    await fs.promises.rm(tmpDir, { recursive: true, force: true })
  }
}

const WINDOWS_ARTIFACT_REMOVAL_RETRY_DELAYS_MS = [50, 100, 200, 400] as const

function isTransientWindowsRemovalError(error: unknown): boolean {
  if (process.platform !== 'win32' || typeof error !== 'object' || error === null) return false
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EPERM' || code === 'EBUSY'
}

/** Deletes every installed copy of the artifact, including other platforms' leftovers. */
export async function removeArtifact(artifact: SharedArtifact): Promise<void> {
  const installDir = application.getPath(artifact.installDirKey)

  for (let attempt = 0; ; attempt += 1) {
    try {
      // Staging belongs to resumable downloads, even after the last installed model is removed.
      const staging = artifactStagingDir(artifact)
      if (fs.existsSync(staging)) {
        for (const entry of await fs.promises.readdir(installDir)) {
          const target = path.join(installDir, entry)
          if (target !== staging) await fs.promises.rm(target, { recursive: true, force: true })
        }
      } else {
        await fs.promises.rm(installDir, { recursive: true, force: true })
      }
      return
    } catch (error) {
      const delayMs = isTransientWindowsRemovalError(error)
        ? WINDOWS_ARTIFACT_REMOVAL_RETRY_DELAYS_MS[attempt]
        : undefined
      if (delayMs === undefined) throw error
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
    }
  }
}
