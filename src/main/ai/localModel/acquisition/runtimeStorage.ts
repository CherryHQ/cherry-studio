import fs from 'node:fs'
import path from 'node:path'

import * as z from 'zod'

import { application } from '@application'

import { hashFileSha256, PARALLEL_RANGE_MIN_BYTES, resumablePartialBytesSync, writeFileAtomic } from './downloadEngine'
import {
  currentPlatformKey,
  getSharedArtifact,
  getRuntimeRelease,
  runtimeArchives,
  type RuntimeArchive,
  type RuntimeAccelerator,
  type SharedArtifact
} from './runtimeArtifacts'

function artifactInstallDir(artifact: SharedArtifact, platform: RuntimeArchive): string {
  return path.join(application.getPath(artifact.installDirKey), platform.installSubdir)
}

/**
 * Absolute path to the artifact's loadable entry file — for onnxruntime-node, what the
 * inference worker exports as `CHERRY_ONNXRUNTIME_BINDING_PATH` before its first lazy
 * require. Returns a path even on an unsupported platform (callers are gated earlier by
 * the bundle's `unsupported` status), so it never has to be null-checked at the use site.
 */
export function artifactEntryPath(artifact: SharedArtifact): string {
  const release = getRuntimeRelease(artifact)
  if (!release) return path.join(application.getPath(artifact.installDirKey), '')
  return path.join(artifactInstallDir(artifact, release.base), release.base.entryFile)
}

/** Paths come only from the pinned release and a complete set of installation receipts. */
export function llamaServerCudaPaths() {
  const artifact = getSharedArtifact('llama-server')
  const archives = getRuntimeRelease(artifact)?.accelerators?.cuda
  const runtime = archives?.find((archive) => archive.entryFile.includes('cudart'))
  const plugin = archives?.find((archive) => archive.entryFile.includes('ggml-cuda'))
  if (!runtime || !plugin || !isAcceleratorInstalled(artifact, 'cuda')) return undefined
  return {
    runtimeDir: artifactInstallDir(artifact, runtime),
    plugin: path.join(artifactInstallDir(artifact, plugin), plugin.entryFile)
  }
}

export function isArtifactInstalled(artifact: SharedArtifact): boolean {
  const release = getRuntimeRelease(artifact)
  return !!release && platformFilesInstalled(artifact, release.base)
}

/** Directory containing the artifact's installed base files when present on disk. */
export function installedArtifactDir(artifact: SharedArtifact): string | undefined {
  const release = getRuntimeRelease(artifact)
  if (!release) return undefined
  const dir = artifactInstallDir(artifact, release.base)
  return fs.existsSync(dir) ? dir : undefined
}

/** Version recorded in an intact on-disk receipt for this platform, even when older than the pinned release. */
export function installedArtifactVersion(artifact: SharedArtifact): string | undefined {
  const release = getRuntimeRelease(artifact)
  if (!release) return undefined
  const dir = artifactInstallDir(artifact, release.base)
  const file = path.join(dir, receiptName)
  try {
    const receipt = receiptSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')))
    const [receiptId, receiptVersion, receiptPlatform] = receipt.release.split(':')
    if (receiptId !== artifact.id || !receiptVersion || receiptPlatform !== currentPlatformKey()) return undefined
    const entries = Object.entries(receipt.files)
    if (entries.length === 0) return undefined
    const intact = entries.every(([name, record]) => fileIdentity(path.join(dir, name)) === record.identity)
    return intact ? receiptVersion : undefined
  } catch {
    return undefined
  }
}

export function isAcceleratorInstalled(artifact: SharedArtifact, backend: RuntimeAccelerator): boolean {
  const archives = getRuntimeRelease(artifact)?.accelerators?.[backend]
  return !!archives?.length && archives.every((item) => platformFilesInstalled(artifact, item))
}

const receiptName = '.runtime.json'

const receiptSchema = z.object({
  release: z.string(),
  files: z.record(z.string(), z.object({ identity: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }))
})
type VerifiedFiles = z.infer<typeof receiptSchema>['files']

function releaseKey(artifact: SharedArtifact, archive: RuntimeArchive) {
  return [artifact.id, artifact.version, currentPlatformKey(), archive.installSubdir, archive.tarballSha256].join(':')
}

function readReceipt(artifact: SharedArtifact, archive: RuntimeArchive): VerifiedFiles | undefined {
  const file = path.join(artifactInstallDir(artifact, archive), receiptName)
  try {
    const receipt = receiptSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')))
    if (receipt.release === releaseKey(artifact, archive)) return receipt.files
  } catch {
    // Missing or incomplete receipts cannot establish readiness.
  }
  return undefined
}

function fileIdentity(file: string) {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || !stat.size) return undefined
  return [stat.size, stat.ino, stat.ctimeMs, stat.mtimeMs].join(':')
}

export function platformFilesInstalled(artifact: SharedArtifact, archive: RuntimeArchive): boolean {
  const files = readReceipt(artifact, archive)
  return !!files && filesUnchanged(artifact, archive, files)
}

function filesUnchanged(artifact: SharedArtifact, archive: RuntimeArchive, files: VerifiedFiles) {
  const dir = artifactInstallDir(artifact, archive)
  return [archive.entryFile, ...archive.supportFiles].every((name) => {
    const identity = fileIdentity(path.join(dir, name))
    return !!identity && files[name]?.identity === identity
  })
}

// An offline copy changes inode and timestamps. Recheck changed files against the original digests.
async function recordFiles(
  artifact: SharedArtifact,
  archive: RuntimeArchive,
  { previous, signal }: { previous?: VerifiedFiles; signal?: AbortSignal }
) {
  const dir = artifactInstallDir(artifact, archive)
  const files: VerifiedFiles = {}
  for (const name of [archive.entryFile, ...archive.supportFiles]) {
    const file = path.join(dir, name)
    const identity = fileIdentity(file)
    if (!identity) {
      if (previous) return
      throw new Error(`Missing or empty runtime file: ${name}`)
    }
    const old = previous?.[name]
    const sha256 = old?.identity === identity ? old.sha256 : await hashFileSha256(file, signal)
    if (previous && (!old || old.sha256 !== sha256)) return
    if (identity !== fileIdentity(file)) throw new Error(`Runtime file changed during verification: ${name}`)
    files[name] = { identity, sha256 }
  }
  signal?.throwIfAborted()
  await writeFileAtomic(path.join(dir, receiptName), JSON.stringify({ release: releaseKey(artifact, archive), files }))
}

export async function restoreRuntimeFiles(artifact: SharedArtifact) {
  const release = getRuntimeRelease(artifact)
  if (!release) return
  for (const archive of runtimeArchives(release)) {
    const files = readReceipt(artifact, archive)
    if (files && !filesUnchanged(artifact, archive, files)) await recordFiles(artifact, archive, { previous: files })
  }
}

export async function installExtractedFiles(
  artifact: SharedArtifact,
  extractDir: string,
  platform: RuntimeArchive,
  signal?: AbortSignal
): Promise<void> {
  const installDir = artifactInstallDir(artifact, platform)
  await fs.promises.mkdir(installDir, { recursive: true })
  // Publish the receipt only after all files have landed and been verified.
  await fs.promises.rm(path.join(installDir, receiptName), { force: true })
  await fs.promises.rm(path.join(installDir, platform.entryFile), { force: true })
  for (const file of [...platform.supportFiles, platform.entryFile]) {
    await fs.promises.rename(path.join(extractDir, file), path.join(installDir, file))
  }
  await recordFiles(artifact, platform, { signal })
}

export function artifactStagingDir(artifact: SharedArtifact): string {
  return application.getPath(artifact.installDirKey, '.tmp')
}

export function archiveFileName(archive: RuntimeArchive, version: string): string {
  const urls = archive.tarballUrls
  if (urls) return path.posix.basename(new URL('global' in urls ? urls.global : urls[0]).pathname)
  return `${archive.packageName.split('/').pop()}-${version}.tgz`
}

export function archivePath(artifact: SharedArtifact, archive: RuntimeArchive) {
  return path.join(artifactStagingDir(artifact), archiveFileName(archive, artifact.version))
}

export function remainingArchiveBytes(artifact: SharedArtifact, archive: RuntimeArchive) {
  const total = archive.downloadBytes
  if (total === undefined || total < PARALLEL_RANGE_MIN_BYTES) return total
  return total - resumablePartialBytesSync(archivePath(artifact, archive), archive.tarballSha256, undefined, total)
}

/**
 * Clean stale extraction/temp files in `artifact`'s staging dir while keeping validated
 * resumable `.part` + `.part.json` files for pending archives.
 */
export async function sweepArtifactStaging(artifact: SharedArtifact, options?: { chunkBytes?: number }): Promise<void> {
  const tmpDir = artifactStagingDir(artifact)
  const release = getRuntimeRelease(artifact)
  if (!release) {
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

  const candidateArchives = runtimeArchives(release).filter((item) => !platformFilesInstalled(artifact, item))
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
