import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import * as z from 'zod'

import { application } from '@application'
import { LocalModelReleaseSchema, type BundleFile } from '@cherrystudio/provider-registry'
import { loggerService } from '@logger'
import { atomicWriteFile } from '@main/utils/file'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { hashFileSha256, resumablePartialBytesSync } from '../acquisition/downloadEngine'
import { getSharedArtifact, type SharedArtifactId } from '../acquisition/runtimeArtifacts'
import { requiredArtifacts } from '../runtime/modelRuntime'
import {
  type ChatBundle,
  type ChatModelRecord,
  describeChatBundle,
  materializeChatModel,
  sameChatRelease,
  LOCAL_MODEL_BUNDLES,
  type InstallState,
  type ModelBundle
} from './modelBundles'
import { runtimeArtifactManager } from './RuntimeArtifactManager'
import { sharedFiles } from './sharedFiles'

const logger = loggerService.withContext('LocalModelStorageService')

const manifestSchema = z.object({
  weightsDir: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  release: LocalModelReleaseSchema,
  runtimes: z.array(
    z.object({
      id: z.enum(['llama-server', 'mlx-node', 'ffmpeg']),
      version: z.string().trim().min(1)
    })
  ),
  verified: z.record(z.string(), z.string())
})
type Manifest = z.infer<typeof manifestSchema>
type Installation = ChatModelRecord & { state: 'installed'; manifest: Manifest }
type PendingInstallation = ChatModelRecord & { state: 'pending'; manifest: Manifest }

function parseInstallation(raw: string, id: string, state: 'installed' | 'pending') {
  const saved: unknown = JSON.parse(raw)
  const manifest = manifestSchema.parse(saved)
  // A saved manifest must already be normalized. Applying Registry defaults could change the installed release.
  if (!isDeepStrictEqual(saved, manifest)) throw new Error('Expected a normalized installation manifest')
  if (manifest.release.id !== id) throw new Error('Release ID does not match its directory')
  const record = materializeChatModel(manifest.release, manifest.weightsDir)
  const artifacts = requiredArtifacts(record.bundle.runtime)
  if (
    manifest.runtimes.length !== artifacts.length ||
    manifest.runtimes.some((runtime, index) => runtime.id !== artifacts[index])
  ) {
    throw new Error('Manifest runtimes do not match the chat release')
  }
  const sizes = new Map(record.bundle.files.map((file) => [file.relPath, file.sizeBytes]))
  const verified = Object.entries(manifest.verified)
  if (state === 'installed' && verified.length !== sizes.size) throw new Error('Incomplete verification record')
  for (const [name, identity] of verified) {
    const parts = identity.split(':')
    if (
      parts.length !== 4 ||
      parts.some((value) => !Number.isFinite(Number(value)) || String(Number(value)) !== value) ||
      Number(parts[0]) !== sizes.get(name)
    ) {
      throw new Error('Invalid verified file identity')
    }
  }
  return { ...record, manifest }
}

function fileIdentity(stat: fs.Stats): string {
  return [stat.size, stat.ino, stat.ctimeMs, stat.mtimeMs].join(':')
}

// The manifest pins a release. File checks establish whether its verified bytes are still present.
export class LocalModelStorageService {
  private readonly installed = new Map<string, Installation>()
  private readonly pending = new Map<string, PendingInstallation>()

  restoreInstallations(): void {
    this.installed.clear()
    this.pending.clear()
    const root = application.getPath('feature.llm.models')
    let directories
    try {
      directories = fs.readdirSync(root, { withFileTypes: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.warn('Cannot list local installations', { error })
      return
    }
    for (const dir of directories) {
      if (!dir.isDirectory() || Object.hasOwn(LOCAL_MODEL_BUNDLES, dir.name)) continue
      for (const state of ['installed', 'pending'] as const) {
        const name = state === 'installed' ? 'manifest.json' : 'pending.json'
        try {
          const record = parseInstallation(fs.readFileSync(path.join(root, dir.name, name), 'utf8'), dir.name, state)
          if (state === 'installed') {
            this.installed.set(dir.name, { ...record, state })
          } else {
            this.pending.set(dir.name, { ...record, state })
            if (!this.keptBundleBytes(record.bundle)) this.pending.delete(dir.name)
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
            logger.warn('Ignoring unreadable local manifest', { id: dir.name, error })
        }
      }
    }
  }

  getInstallation(id: string): Installation | undefined {
    return this.installed.get(id)
  }

  // Copying a profile changes file identities. Only the committed release pins the bytes to recover.
  async restoreVerifiedFiles(id: string, signal: AbortSignal): Promise<boolean> {
    const record = this.installed.get(id)
    if (!record) return false
    const { bundle, manifest } = record
    const verified = { ...manifest.verified }
    let changed = false
    for (const file of bundle.files) {
      const target = this.bundleFilePath(bundle, file)
      const stat = fs.statSync(target, { throwIfNoEntry: false })
      if (!stat?.isFile() || stat.size !== file.sizeBytes) return false
      const identity = fileIdentity(stat)
      if (verified[file.relPath] === identity) continue
      if ((await hashFileSha256(target, signal)) !== file.sha256) return false
      verified[file.relPath] = identity
      changed = true
    }
    if (!changed || this.installed.get(id) !== record) return false
    signal.throwIfAborted()
    for (const file of bundle.files) {
      const stat = fs.statSync(this.bundleFilePath(bundle, file), { throwIfNoEntry: false })
      if (!stat?.isFile() || fileIdentity(stat) !== verified[file.relPath]) return false
    }
    const updated = { ...manifest, verified }
    await atomicWriteFile(
      AbsoluteFilePathSchema.parse(path.join(this.bundleRootDir(bundle), 'manifest.json')),
      JSON.stringify(updated)
    )
    record.manifest = updated
    return true
  }

  getPendingInstallation(id: string): PendingInstallation | undefined {
    return this.pending.get(id)
  }

  localInstallationIds() {
    return new Set([...this.installed.keys(), ...this.pending.keys()])
  }

  referencedArchives() {
    const hashes = new Set<string>()
    for (const records of [this.installed, this.pending]) {
      for (const { bundle } of records.values()) {
        if ('runtime' in bundle.release) hashes.add(bundle.release.runtime.sha256)
      }
    }
    return hashes
  }

  async sweepWeights() {
    await sharedFiles.sweep('weights', (digest) => {
      for (const records of [this.installed, this.pending]) {
        for (const { bundle } of records.values()) {
          if (bundle.files.some((file) => file.key === 'weights' && file.sha256 === digest)) return true
        }
      }
      return false
    })
  }

  referencesRuntime(id: SharedArtifactId): boolean {
    for (const records of [this.installed, this.pending]) {
      for (const { manifest } of records.values()) {
        if (manifest.runtimes.some((runtime) => runtime.id === id)) return true
      }
    }
    return Object.values(LOCAL_MODEL_BUNDLES).some(
      (bundle) => requiredArtifacts(bundle.runtime).includes(id) && this.scanBundleFiles(bundle).status === 'installed'
    )
  }

  async removeBundle(bundle: ModelBundle): Promise<void> {
    await fs.promises.rm(this.bundleRootDir(bundle), { recursive: true, force: true })
    this.installed.delete(bundle.id)
    this.pending.delete(bundle.id)
    if (bundle.task === 'llm')
      await this.sweepWeights().catch((error) => logger.warn('Weight cleanup failed', { error }))
  }

  private installationFor(bundle: ChatBundle) {
    const pending = this.pending.get(bundle.id)
    if (pending?.bundle === bundle) return pending
    const installed = this.installed.get(bundle.id)
    if (installed?.bundle === bundle) return installed
    if (pending?.bundle.installSubdir === bundle.installSubdir) return pending
    return installed?.bundle.installSubdir === bundle.installSubdir ? installed : undefined
  }

  async beginRelease(bundle: ChatBundle): Promise<void> {
    const root = this.bundleRootDir(bundle)
    const manifest = {
      ...(bundle.weightsDir && { weightsDir: bundle.weightsDir }),
      release: bundle.release,
      runtimes: requiredArtifacts(bundle.runtime).map((id) => ({ id, version: getSharedArtifact(id).version })),
      verified: Object.fromEntries(
        Object.entries(this.installationFor(bundle)?.manifest.verified ?? {}).filter(([name]) =>
          bundle.files.some((file) => file.relPath === name)
        )
      )
    } satisfies Manifest
    await fs.promises.mkdir(root, { recursive: true })
    await atomicWriteFile(AbsoluteFilePathSchema.parse(path.join(root, 'pending.json')), JSON.stringify(manifest))
    this.pending.set(bundle.id, { ...describeChatBundle(bundle), state: 'pending', manifest })
  }

  async recordVerifiedFile(bundle: ChatBundle, file: BundleFile): Promise<void> {
    const record = this.pending.get(bundle.id)
    if (!record || record.bundle !== bundle) throw new Error('No matching staged release')
    const stat = await fs.promises.stat(this.bundleFilePath(bundle, file))
    if (!stat.isFile() || stat.size !== file.sizeBytes) throw new Error('Unexpected chat model file size')
    const manifest = {
      ...record.manifest,
      verified: { ...record.manifest.verified, [file.relPath]: fileIdentity(stat) }
    }
    await atomicWriteFile(
      AbsoluteFilePathSchema.parse(path.join(this.bundleRootDir(bundle), 'pending.json')),
      JSON.stringify(manifest)
    )
    record.manifest = manifest
  }

  async restoreRelease(previous: Installation) {
    const root = this.bundleRootDir(previous.bundle)
    await atomicWriteFile(
      AbsoluteFilePathSchema.parse(path.join(root, 'manifest.json')),
      JSON.stringify(previous.manifest)
    )
    this.installed.set(previous.bundle.id, previous)
  }

  async commitRelease(bundle: ChatBundle): Promise<void> {
    const record = this.pending.get(bundle.id)
    if (!record || record.bundle !== bundle || this.missingFilesIn(bundle, this.bundleInstallDir(bundle)).length) {
      throw new Error('Cannot commit incomplete chat release')
    }
    const root = this.bundleRootDir(bundle)
    await fs.promises.rename(path.join(root, 'pending.json'), path.join(root, 'manifest.json'))
    this.installed.set(bundle.id, { ...record, state: 'installed' })
    this.pending.delete(bundle.id)
  }

  finishAttempt(bundle: ChatBundle): void {
    if (this.pending.get(bundle.id)?.bundle === bundle && !this.keptBundleBytes(bundle)) this.pending.delete(bundle.id)
  }

  isCommitted(bundle: ModelBundle): boolean {
    if (bundle.task !== 'llm') return true
    const record = this.installed.get(bundle.id)
    return (
      !!record &&
      sameChatRelease(record.bundle, bundle) &&
      record.manifest.runtimes.every(({ id, version }) => getSharedArtifact(id).version === version)
    )
  }

  /** Updates recorded shared-runtime versions in installed chat manifests after a shared runtime upgrade. */
  async syncRuntimeVersion(id: SharedArtifactId, version: string): Promise<void> {
    for (const record of this.installed.values()) {
      if (!record.manifest.runtimes.some((runtime) => runtime.id === id && runtime.version !== version)) continue
      const manifest: Manifest = {
        ...record.manifest,
        runtimes: record.manifest.runtimes.map((runtime) => (runtime.id === id ? { ...runtime, version } : runtime))
      }
      await atomicWriteFile(
        AbsoluteFilePathSchema.parse(path.join(this.bundleRootDir(record.bundle), 'manifest.json')),
        JSON.stringify(manifest)
      )
      record.manifest = manifest
    }
  }

  /** Resolves the local folder or file to reveal in the OS file manager for an installed bundle. */
  resolveOpenTarget(bundle: ModelBundle): { kind: 'dir' | 'file'; path: string } | null {
    const dir = this.resolveInstalledDir(bundle)
    if (!dir) return null
    if (bundle.task === 'llm' && bundle.files.length === 1) {
      const filePath = this.bundleFilePath(bundle, bundle.files[0], dir)
      if (filePath !== path.join(dir, bundle.files[0].relPath) && fs.existsSync(filePath)) {
        return { kind: 'file', path: filePath }
      }
    }
    if (fs.existsSync(dir)) return { kind: 'dir', path: dir }
    const root = this.bundleRootDir(bundle)
    return fs.existsSync(root) ? { kind: 'dir', path: root } : null
  }

  /** The bundle's own root — what removal deletes. Wider than the model directory when
   * a loader dictates a nested layout, so no empty parent chain is left behind. */
  bundleRootDir(bundle: ModelBundle): string {
    const base = application.getPath(bundle.installDirKey)
    return bundle.rootSubdir ? path.join(base, bundle.rootSubdir) : base
  }

  /** Where the bundle's files belong: the directory loaders are pointed at. */
  bundleInstallDir(bundle: ModelBundle): string {
    return path.join(this.bundleRootDir(bundle), bundle.installSubdir ?? '')
  }

  bundleFilePath(bundle: ModelBundle, file: BundleFile, dir = this.bundleInstallDir(bundle)): string {
    const local = path.join(dir, file.relPath)
    if (bundle.task === 'llm' && file.key === 'runtime' && !fs.existsSync(local))
      return runtimeArtifactManager.archivePath(file.sha256)
    // Preserve old paths and partial downloads. Multi-file loaders rely on adjacent files.
    if (
      bundle.task === 'llm' &&
      file.key === 'weights' &&
      bundle.release.format === 'gguf' &&
      bundle.release.files.length === 1 &&
      !fs.existsSync(local) &&
      !fs.existsSync(local + '.part')
    ) {
      return sharedFiles.path('weights', file.sha256)
    }
    return local
  }

  private filePresent(bundle: ModelBundle, file: BundleFile, stat: fs.Stats | undefined): boolean {
    if (!stat?.isFile()) return false
    if (bundle.task !== 'llm') return stat.size >= file.minBytes
    return (
      stat.size === file.sizeBytes &&
      this.installationFor(bundle)?.manifest.verified[file.relPath] === fileIdentity(stat)
    )
  }

  private missingFilesIn(bundle: ModelBundle, dir: string): BundleFile[] {
    return bundle.files.filter((file) => {
      const stat = fs.statSync(this.bundleFilePath(bundle, file, dir), { throwIfNoEntry: false })
      return !this.filePresent(bundle, file, stat)
    })
  }

  remainingWeightBytes(bundle: ChatBundle, pending = this.pendingBundleFiles(bundle)) {
    const remaining: number[] = []
    for (const file of pending) {
      if (!('sizeBytes' in file) || file.sizeBytes === undefined) return undefined
      const destination = this.bundleFilePath(bundle, file)
      if (
        file.key === 'weights' &&
        destination === sharedFiles.path('weights', file.sha256) &&
        fs.statSync(destination, { throwIfNoEntry: false })?.size === file.sizeBytes
      )
        continue
      const reusable = file.derivation
        ? 0
        : Math.min(file.sizeBytes, resumablePartialBytesSync(destination, file.sha256))
      remaining.push(Math.max(0, file.sizeBytes - reusable))
    }
    return remaining.reduce((sum, size) => sum + size, 0)
  }

  /** Total bytes already present on disk (complete files + validated `.part` chunks) for an uninstalled bundle. */
  keptBundleBytes(bundle: ModelBundle): number {
    const dir = this.bundleInstallDir(bundle)
    let kept = 0
    for (const file of bundle.files) {
      const target = this.bundleFilePath(bundle, file, dir)
      const stat = fs.statSync(target, { throwIfNoEntry: false })
      if (stat && this.filePresent(bundle, file, stat)) {
        kept += stat.size
      } else if (!file.derivation) {
        kept += resumablePartialBytesSync(target, file.sha256)
      }
    }
    return kept
  }

  /** The files a download still has to fetch. Everything already on disk is left alone, so
   * repairing a half-finished install — or one missing only its shared runtime — does not
   * re-fetch hundreds of MB that are already there. */
  pendingBundleFiles(bundle: ModelBundle): BundleFile[] {
    if (this.resolveInstalledDir(bundle)) return []
    return this.missingFilesIn(bundle, this.bundleInstallDir(bundle))
  }

  /**
   * Bundle files present on disk, ignoring shared artifacts — callers compose the two,
   * because a bundle whose weights are complete but whose runtime is missing is an offer
   * to download ~40MB, not a broken install.
   *
   * Checks size as well as existence: a zero-byte file left by a killed pre-checksum
   * download otherwise reads as a complete model and fails at load time instead.
   */
  scanBundleFiles(bundle: ModelBundle): InstallState {
    if (this.resolveInstalledDir(bundle)) return { status: 'installed' }

    const missing = this.missingFilesIn(bundle, this.bundleInstallDir(bundle))
    if (missing.length === bundle.files.length) return { status: 'not_installed' }
    return { status: 'incomplete', missingFiles: missing.map((file) => file.relPath) }
  }

  /**
   * The directory holding a complete copy of the bundle, or null when none does. Prefers
   * the current layout and falls back to {@link ModelBundle.legacyInstallSubdir}, so an
   * install written by an earlier release keeps working instead of being re-downloaded.
   *
   * Finding only the legacy copy also triggers a one-shot attempt to lift it into place.
   * That attempt is best-effort by design: the files may be held open by a live inference
   * worker, and the fallback — keep loading them where they are — costs nothing.
   */
  resolveInstalledDir(bundle: ModelBundle): string | null {
    const installDir = this.bundleInstallDir(bundle)
    if (this.missingFilesIn(bundle, installDir).length === 0) return installDir

    if (!bundle.legacyInstallSubdir) return null
    const legacyDir = path.join(this.bundleRootDir(bundle), bundle.legacyInstallSubdir)
    if (this.missingFilesIn(bundle, legacyDir).length > 0) return null

    this.liftLegacyInstall(bundle, legacyDir, installDir)
    // Re-read both layouts rather than trust the attempt's own verdict, so a directory
    // that lost files to a lift whose rollback also failed can never be handed out.
    if (this.missingFilesIn(bundle, installDir).length === 0) return installDir
    return this.missingFilesIn(bundle, legacyDir).length === 0 ? legacyDir : null
  }

  /** Move a legacy-layout install into the current one, or leave it exactly as it was.
   * Best-effort — a live worker can hold the files open — but never half-done: whatever
   * already moved is put back, because an install split across both layouts leaves
   * neither complete and re-downloads a model that is entirely on disk. */
  private liftLegacyInstall(bundle: ModelBundle, legacyDir: string, installDir: string): void {
    const moved: Array<{ from: string; to: string }> = []
    try {
      for (const file of bundle.files) {
        const from = this.bundleFilePath(bundle, file, legacyDir)
        const to = this.bundleFilePath(bundle, file, installDir)
        fs.mkdirSync(path.dirname(to), { recursive: true })
        fs.renameSync(from, to)
        moved.push({ from, to })
      }
    } catch (error) {
      logger.warn('could not lift a legacy local model install; using it in place', {
        bundle: bundle.id,
        error: String(error)
      })
      for (const { from, to } of moved) {
        try {
          fs.renameSync(to, from)
        } catch (rollbackError) {
          logger.error('could not restore a legacy local model file after a failed lift', {
            bundle: bundle.id,
            file: to,
            error: String(rollbackError)
          })
        }
      }
      return
    }

    // The emptied directory is cosmetic; failing to remove it must not undo a lift that
    // otherwise landed.
    try {
      fs.rmSync(legacyDir, { recursive: true, force: true })
    } catch (error) {
      logger.warn('lifted a legacy local model install but could not remove the old directory', {
        bundle: bundle.id,
        error: String(error)
      })
    }
    logger.info('lifted a legacy local model install into the current layout', { bundle: bundle.id })
  }

  /** Startup cleanup only touches model files. Shared runtime staging has a separate lock. */
  async sweepStaleDownloads(bundle: ModelBundle): Promise<void> {
    const installDir = this.bundleInstallDir(bundle)
    // Wait until restart before reclaiming superseded weights that a running worker may still use.
    if (bundle.task === 'llm' && this.isCommitted(bundle) && this.resolveInstalledDir(bundle)) {
      const root = this.bundleRootDir(bundle)
      const pending = this.pending.get(bundle.id)?.bundle.installSubdir
      for (const entry of await fs.promises.readdir(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue
        if (entry.name !== bundle.installSubdir && entry.name !== pending) {
          await fs.promises.rm(path.join(root, entry.name), { recursive: true, force: true })
        }
      }
    }
    for (const file of bundle.files) {
      if (bundle.task === 'llm' && file.key === 'runtime') continue
      const target = this.bundleFilePath(bundle, file, installDir)
      if (bundle.task === 'llm' && file.key === 'weights' && target !== path.join(installDir, file.relPath)) continue
      const dir = path.dirname(target)
      const base = path.basename(target)
      const prefix = `${base}.tmp-`
      const stat = fs.statSync(target, { throwIfNoEntry: false })
      const alreadyInstalled = this.filePresent(bundle, file, stat)
      let entries: string[]
      try {
        entries = await fs.promises.readdir(dir)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
      for (const entry of entries) {
        if (entry.startsWith(prefix)) await fs.promises.rm(path.join(dir, entry), { force: true })
        if (alreadyInstalled && (entry === `${base}.part` || entry === `${base}.part.json`)) {
          await fs.promises.rm(path.join(dir, entry), { force: true })
        }
      }
    }
  }
}

export const localModelStorageService = new LocalModelStorageService()
