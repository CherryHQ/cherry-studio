import fs from 'node:fs'
import path from 'node:path'

import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import { binaryArchitectures, currentArch } from '@main/utils/binaryArch'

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
    const intact = entries.every(([name, record]) =>
      identityMatches(record.identity, fileIdentity(path.join(dir, name)))
    )
    return intact ? receiptVersion : undefined
  } catch {
    return undefined
  }
}

export function isAcceleratorInstalled(artifact: SharedArtifact, backend: RuntimeAccelerator): boolean {
  const archives = getRuntimeRelease(artifact)?.accelerators?.[backend]
  return !!archives?.length && archives.every((item) => platformFilesInstalled(artifact, item))
}

const logger = loggerService.withContext('runtimeStorage')
const receiptName = '.runtime.json'
const lastUnreadyReason = new Map<string, string>()

const receiptSchema = z.object({
  release: z.string(),
  files: z.record(z.string(), z.object({ identity: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }))
})
type VerifiedFiles = z.infer<typeof receiptSchema>['files']

type UnreadyPhase = 'check' | 'restore'

function unreadyKey(artifact: SharedArtifact, archive: RuntimeArchive, phase: UnreadyPhase) {
  return `${artifact.id}:${archive.installSubdir}:${phase}`
}

function reportUnready(
  artifact: SharedArtifact,
  archive: RuntimeArchive,
  phase: UnreadyPhase,
  reason: string,
  details?: {
    file?: string
    code?: string
    recorded?: string
    current?: string
    recordedRelease?: string
    expectedRelease?: string
  }
) {
  const key = unreadyKey(artifact, archive, phase)
  const signature = `${reason}:${details?.file ?? ''}:${details?.code ?? ''}`
  if (lastUnreadyReason.get(key) === signature) return
  lastUnreadyReason.set(key, signature)
  logger.warn('Shared runtime not ready', {
    artifact: artifact.id,
    version: artifact.version,
    installSubdir: archive.installSubdir,
    reason,
    ...details
  })
}

function clearUnready(artifact: SharedArtifact, archive: RuntimeArchive) {
  lastUnreadyReason.delete(unreadyKey(artifact, archive, 'check'))
  lastUnreadyReason.delete(unreadyKey(artifact, archive, 'restore'))
}

function releaseKey(artifact: SharedArtifact, archive: RuntimeArchive) {
  return [artifact.id, artifact.version, currentPlatformKey(), archive.installSubdir, archive.tarballSha256].join(':')
}

function readReceipt(
  artifact: SharedArtifact,
  archive: RuntimeArchive,
  { silent = false }: { silent?: boolean } = {}
): VerifiedFiles | undefined {
  const dir = artifactInstallDir(artifact, archive)
  const file = path.join(dir, receiptName)
  let raw: string
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (!silent) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        if (fs.existsSync(path.join(dir, archive.entryFile)))
          reportUnready(artifact, archive, 'check', 'receipt_missing')
      } else {
        reportUnready(artifact, archive, 'check', 'receipt_unreadable', code ? { code } : undefined)
      }
    }
    return undefined
  }
  try {
    const receipt = receiptSchema.parse(JSON.parse(raw))
    const expectedRelease = releaseKey(artifact, archive)
    if (receipt.release === expectedRelease) return receipt.files
    if (!silent)
      reportUnready(artifact, archive, 'check', 'release_mismatch', {
        recordedRelease: receipt.release,
        expectedRelease
      })
  } catch {
    if (!silent) reportUnready(artifact, archive, 'check', 'receipt_invalid')
  }
  return undefined
}

function fileIdentity(file: string) {
  const stat = fs.statSync(file, { throwIfNoEntry: false })
  if (!stat?.isFile() || !stat.size) return undefined
  // Omit ctimeMs: Windows NTFS updates it on metadata-only touches by AV or indexing tools.
  return [stat.size, stat.ino, stat.mtimeMs].join(':')
}

function identityMatches(recorded: string | undefined, current: string | undefined): boolean {
  if (!recorded || !current) return false
  if (recorded === current) return true
  const parts = recorded.split(':')
  return parts.length === 4 && `${parts[0]}:${parts[1]}:${parts[3]}` === current
}

export function platformFilesInstalled(artifact: SharedArtifact, archive: RuntimeArchive): boolean {
  const files = readReceipt(artifact, archive)
  return !!files && filesUnchanged(artifact, archive, files)
}

function filesUnchanged(
  artifact: SharedArtifact,
  archive: RuntimeArchive,
  files: VerifiedFiles,
  { silent = false }: { silent?: boolean } = {}
) {
  const dir = artifactInstallDir(artifact, archive)
  for (const name of [archive.entryFile, ...archive.supportFiles]) {
    const identity = fileIdentity(path.join(dir, name))
    if (!identity) {
      if (!silent) reportUnready(artifact, archive, 'check', 'file_missing', { file: name })
      return false
    }
    const recorded = files[name]?.identity
    if (!identityMatches(recorded, identity)) {
      if (!silent)
        reportUnready(artifact, archive, 'check', 'identity_mismatch', { file: name, recorded, current: identity })
      return false
    }
  }
  clearUnready(artifact, archive)
  return true
}

function archiveReceiptDrifted(artifact: SharedArtifact, archive: RuntimeArchive, files: VerifiedFiles): boolean {
  const dir = artifactInstallDir(artifact, archive)
  let drifted = false
  for (const name of [archive.entryFile, ...archive.supportFiles]) {
    const identity = fileIdentity(path.join(dir, name))
    const recorded = files[name]?.identity
    if (!identity || !recorded) return false
    if (!identityMatches(recorded, identity)) drifted = true
  }
  return drifted
}

export function hasDriftedRuntimeReceipt(artifact: SharedArtifact): boolean {
  const release = getRuntimeRelease(artifact)
  if (!release) return false
  return runtimeArchives(release).some((archive) => {
    const files = readReceipt(artifact, archive, { silent: true })
    return !!files && archiveReceiptDrifted(artifact, archive, files)
  })
}

// An offline copy changes inode and timestamps. Recheck changed files against the original digests.
async function recordFiles(
  artifact: SharedArtifact,
  archive: RuntimeArchive,
  { previous, signal }: { previous?: VerifiedFiles; signal?: AbortSignal }
): Promise<boolean> {
  const dir = artifactInstallDir(artifact, archive)
  const files: VerifiedFiles = {}
  for (const name of [archive.entryFile, ...archive.supportFiles]) {
    const file = path.join(dir, name)
    const identity = fileIdentity(file)
    if (!identity) {
      if (previous) {
        reportUnready(artifact, archive, 'restore', 'restore_file_missing', { file: name })
        return false
      }
      throw new Error(`Missing or empty runtime file: ${name}`)
    }
    const old = previous?.[name]
    const sha256 = identityMatches(old?.identity, identity) ? old!.sha256 : await hashFileSha256(file, signal)
    if (previous && (!old || old.sha256 !== sha256)) {
      reportUnready(artifact, archive, 'restore', 'restore_hash_mismatch', { file: name })
      return false
    }
    if (identity !== fileIdentity(file)) throw new Error(`Runtime file changed during verification: ${name}`)
    files[name] = { identity, sha256 }
  }
  signal?.throwIfAborted()
  await writeFileAtomic(path.join(dir, receiptName), JSON.stringify({ release: releaseKey(artifact, archive), files }))
  clearUnready(artifact, archive)
  return true
}

export async function restoreRuntimeFiles(artifact: SharedArtifact): Promise<boolean> {
  const release = getRuntimeRelease(artifact)
  if (!release) return false
  let restored = false
  for (const archive of runtimeArchives(release)) {
    const files = readReceipt(artifact, archive, { silent: true })
    if (files && !filesUnchanged(artifact, archive, files, { silent: true })) {
      if (await recordFiles(artifact, archive, { previous: files })) restored = true
    }
  }
  return restored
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

type SourceReceipt =
  | { status: 'verified'; files: VerifiedFiles }
  | { status: 'absent' }
  | { status: 'unreadable'; detail: string }
  | { status: 'other-release'; recordedRelease: string }

/**
 * The source folder's own receipt. A copied runtime directory carries one from the machine it came
 * from, and it is the only evidence the copied bytes are the ones this release contains: an absent,
 * damaged or foreign receipt leaves nothing to compare against, so it is reported rather than skipped.
 */
function readSourceReceipt(sourceRoot: string, artifact: SharedArtifact, archive: RuntimeArchive): SourceReceipt {
  const file = path.join(sourceRoot, receiptName)
  if (!fs.existsSync(file)) return { status: 'absent' }
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    return { status: 'unreadable', detail: error instanceof Error ? error.message : String(error) }
  }
  const receipt = receiptSchema.safeParse(parsed)
  if (!receipt.success) return { status: 'unreadable', detail: 'unexpected shape' }
  if (receipt.data.release !== releaseKey(artifact, archive)) {
    return { status: 'other-release', recordedRelease: receipt.data.release }
  }
  return { status: 'verified', files: receipt.data.files }
}

/** Copies a user-supplied copy of one archive into place, for machines that cannot reach the
 * download sources. `sourceDir` may be the archive folder itself or its parent (for example
 * `Toolchain/onnxruntime`, which holds the platform subdirectory). */
export async function importArchiveFiles(
  artifact: SharedArtifact,
  sourceDir: string,
  archive: RuntimeArchive
): Promise<void> {
  const files = [...archive.supportFiles, archive.entryFile]
  const sourceRoots = [sourceDir, path.join(sourceDir, archive.installSubdir)]
  const sourceRoot = sourceRoots.find((root) => files.every((file) => fs.existsSync(path.join(root, file))))
  if (!sourceRoot) {
    // Name only what is genuinely absent: a file that sits in the platform subdirectory is present,
    // so listing it against the selected root would misreport a half-populated folder.
    const missing = files.filter((file) => !sourceRoots.some((root) => fs.existsSync(path.join(root, file))))
    throw new Error(`${artifact.id}: missing ${missing.join(', ')} in ${sourceDir}`)
  }

  // An imported folder has no tarball checksum behind it. The receipt it was copied with is the only
  // record of what this release contains, so a folder without one is refused instead of installed:
  // otherwise unverified bytes would earn an installation receipt of their own and look proven.
  const sourceReceipt = readSourceReceipt(sourceRoot, artifact, archive)
  if (sourceReceipt.status === 'absent') {
    throw new Error(
      `${artifact.id}: ${sourceRoot} holds no ${receiptName}, so its files cannot be checked against this release. ` +
        'Copy the whole runtime folder from a machine that has already installed it.'
    )
  }
  if (sourceReceipt.status === 'other-release') {
    throw new Error(
      `${artifact.id}: the ${receiptName} in ${sourceRoot} describes ${sourceReceipt.recordedRelease}, not ${releaseKey(artifact, archive)}`
    )
  }
  if (sourceReceipt.status === 'unreadable') {
    throw new Error(`${artifact.id}: the ${receiptName} in ${sourceRoot} cannot be read (${sourceReceipt.detail})`)
  }

  // Copy privately on the destination filesystem, then publish completed files by rename with the
  // loadable entry last, matching the download path. A unique directory also keeps import cleanup
  // separate from concurrent download staging.
  const stagingRoot = artifactStagingDir(artifact)
  await fs.promises.mkdir(stagingRoot, { recursive: true })
  const stagingDir = await fs.promises.mkdtemp(path.join(stagingRoot, '.import-'))
  try {
    for (const file of files) {
      await fs.promises.copyFile(path.join(sourceRoot, file), path.join(stagingDir, file))
    }
    // Every copied file must match the digest the source receipt records: a truncated or half-copied
    // support library would otherwise be installed and pinned as this runtime, and the arch check
    // below only reads the entry binary.
    for (const file of files) {
      const expected = sourceReceipt.files[file]
      const actual = await hashFileSha256(path.join(stagingDir, file))
      if (!expected || expected.sha256 !== actual) {
        throw new Error(`${artifact.id}: ${file} does not match the runtime receipt in ${sourceRoot}`)
      }
    }

    // The download path trusts the tarball's checksum; an imported folder has no such proof, so the
    // entry binary itself has to show it targets this machine before it earns an installation receipt.
    const arch = currentArch()
    if (!binaryArchitectures(path.join(stagingDir, archive.entryFile)).includes(arch)) {
      throw new Error(`${artifact.id}: ${archive.entryFile} is not a native ${arch} binary for ${currentPlatformKey()}`)
    }
    await installExtractedFiles(artifact, stagingDir, archive)
  } finally {
    await fs.promises.rm(stagingDir, { recursive: true, force: true })
  }
  logger.info('shared runtime archive imported', { artifact: artifact.id, archive: archive.packageName })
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
      for (const key of lastUnreadyReason.keys()) {
        if (key.startsWith(`${artifact.id}:`)) lastUnreadyReason.delete(key)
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
