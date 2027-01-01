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
        if (
          entry.startsWith(prefix) ||
          /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry)
        ) {
          await fs.promises.rm(path.join(dir, entry), { force: true })
        }
        if (alreadyInstalled && (entry === `${base}.part` || entry === `${base}.part.json`)) {
          await fs.promises.rm(path.join(dir, entry), { force: true })
        }
      }
    }
    await Promise.all([...new Set(bundle.requires)].map((id) => this.sweepStaleArtifactStaging(id)))
  }

  private async sweepStaleArtifactStaging(id: SharedArtifactId): Promise<void> {
    const admission = await this.artifactLifecycleGate.runExclusive(id, () => {
      const existing = this.artifactSweeps.get(id)
      if (existing) return { kind: 'sweeping' as const, sweep: existing }
      if (
        (this.artifactReservations.get(id) ?? 0) > 0 ||
        this.artifactInstalls.has(id) ||
        this.artifactRemovals.has(id)
      ) {
        return { kind: 'active' as const }
      }

      let start!: () => void
      let started = false
      const operation = new Promise<void>((resolve, reject) => {
        start = () => {
          if (started) return
          started = true
          void fs.promises
            .rm(artifactStagingDir(getSharedArtifact(id)), { recursive: true, force: true })
            .then(resolve, reject)
        }
      })
      const sweep = operation.finally(() => {
        if (this.artifactSweeps.get(id) === sweep) this.artifactSweeps.delete(id)
      })
      this.artifactSweeps.set(id, sweep)
      return { kind: 'created' as const, sweep, start }
    })

    if (admission.kind === 'active') return
    if (admission.kind === 'created') admission.start()
    await admission.sweep
  }

  isArtifactSupported(id: SharedArtifactId): boolean {
    return isArtifactSupported(getSharedArtifact(id))
  }

  isBundleSupported(bundle: ModelBundle): boolean {
    return bundle.requires.every((id) => this.isArtifactSupported(id))
  }

  /** Absolute path to the artifact's loadable entry file (see {@link artifactEntryPath}). */
  artifactPath(id: SharedArtifactId): string {
    return artifactEntryPath(getSharedArtifact(id))
  }

  /** Idempotent: returns immediately when already installed, and concurrent callers share
   * the one download. */
  async ensureArtifact(
    id: SharedArtifactId,
    signal: AbortSignal,
    onProgress: ((fraction: number) => void) | undefined,
    registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]]
  ): Promise<void> {
    for (;;) {
      if (signal.aborted) throw this.abortError(signal)
      const admission = await this.artifactLifecycleGate.runExclusive(id, () => {
        if (signal.aborted) return { kind: 'aborted' as const }
        const sweep = this.artifactSweeps.get(id)
        if (sweep) return { kind: 'sweeping' as const, sweep }
        const removal = this.artifactRemovals.get(id)
        if (removal) return { kind: 'removing' as const, removal }
        if (this.isArtifactReady(id)) return { kind: 'ready' as const }

        let install = this.artifactInstalls.get(id)
        if (install?.controller.signal.aborted) return { kind: 'draining' as const, install }
        if (!install) {
          install = this.createArtifactInstall(id, registryOrder)
          this.artifactInstalls.set(id, install)
        }
        return { kind: 'installing' as const, install }
      })

      switch (admission.kind) {
        case 'aborted':
          throw this.abortError(signal)
        case 'ready':
          return
        case 'sweeping':
          try {
            await this.awaitWithAbort(admission.sweep, signal)
          } catch (error) {
            if (signal.aborted) throw error
          }
          break
        case 'removing':
          try {
            await this.awaitWithAbort(admission.removal, signal)
          } catch (error) {
            if (signal.aborted) throw error
          }
          break
        case 'draining':
          try {
            await this.awaitArtifactInstall(admission.install, signal)
          } catch (error) {
            if (signal.aborted) throw error
          }
          break
        case 'installing':
          admission.install.start()
          return this.awaitArtifactInstall(admission.install, signal, onProgress)
      }
    }
  }

  async reserveArtifacts(ids: readonly SharedArtifactId[], signal: AbortSignal): Promise<() => void> {
    const acquired: SharedArtifactId[] = []
    try {
      for (const id of new Set(ids)) {
        for (;;) {
          if (signal.aborted) throw this.abortError(signal)
          const admission = await this.artifactLifecycleGate.runExclusive(id, () => {
            if (signal.aborted) return { kind: 'aborted' as const }
            const sweep = this.artifactSweeps.get(id)
            if (sweep) return { kind: 'sweeping' as const, sweep }
            const removal = this.artifactRemovals.get(id)
            if (removal) return { kind: 'removing' as const, removal }

            this.artifactReservations.set(id, (this.artifactReservations.get(id) ?? 0) + 1)
            return { kind: 'acquired' as const }
          })
          switch (admission.kind) {
            case 'aborted':
              throw this.abortError(signal)
            case 'acquired':
              acquired.push(id)
              break
            case 'sweeping':
              try {
                await this.awaitWithAbort(admission.sweep, signal)
              } catch (error) {
                if (signal.aborted) throw error
              }
              continue
            case 'removing':
              try {
                await this.awaitWithAbort(admission.removal, signal)
              } catch (error) {
                if (signal.aborted) throw error
              }
              continue
          }
          break
        }
      }
    } catch (error) {
      this.releaseArtifactReservations(acquired)
      throw error
    }

    let released = false
    return () => {
      if (released) return
      released = true
      this.releaseArtifactReservations(acquired)
    }
  }

  /** Removes an artifact only after atomically excluding new users. */
  async removeArtifactIfUnused(id: SharedArtifactId): Promise<boolean> {
    const admission = await this.artifactLifecycleGate.runExclusive(id, () => {
      if ((this.artifactReservations.get(id) ?? 0) > 0) return { kind: 'reserved' as const }

      const existing = this.artifactRemovals.get(id)
      if (existing) return { kind: 'removing' as const, removal: existing }

      let start!: () => void
      let started = false
      const operation = new Promise<void>((resolve, reject) => {
        start = () => {
          if (started) return
          started = true
          void this.performArtifactRemoval(id).then(resolve, reject)
        }
      })
      const removal = operation.finally(() => {
        if (this.artifactRemovals.get(id) === removal) this.artifactRemovals.delete(id)
      })
      this.artifactRemovals.set(id, removal)
      return { kind: 'removing' as const, removal, start }
    })
    if (admission.kind === 'reserved') return false

    admission.start?.()
    await admission.removal
    return true
  }

  private createArtifactInstall(
    id: SharedArtifactId,
    registryOrder: readonly [ArtifactRegistryId, ...ArtifactRegistryId[]]
  ): ArtifactInstall {
    const controller = new AbortController()
    const install: ArtifactInstall = {
      controller,
      listeners: new Set(),
      progress: 0,
      promise: Promise.resolve(),
      start: () => {},
      waiters: 0
    }
    let resolveInstall!: () => void
    let rejectInstall!: (error: unknown) => void
    const operation = new Promise<void>((resolve, reject) => {
      resolveInstall = resolve
      rejectInstall = reject
    })
    install.promise = operation.finally(() => {
      if (this.artifactInstalls.get(id) === install) this.artifactInstalls.delete(id)
    })
    let started = false
    install.start = () => {
      if (started) return
      started = true
      void installArtifact(
        getSharedArtifact(id),
        controller.signal,
        (fraction) => {
          install.progress = fraction
          for (const listener of install.listeners) listener(fraction)
        },
        registryOrder
      ).then(resolveInstall, rejectInstall)
    }
    return install
  }

  private awaitArtifactInstall(
    install: ArtifactInstall,
    signal: AbortSignal,
    onProgress?: (fraction: number) => void
  ): Promise<void> {
    if (signal.aborted) return this.abandonArtifactInstall(install, signal)

    const listener = onProgress ? (fraction: number) => onProgress(fraction) : undefined
    install.waiters += 1
    if (listener) {
      install.listeners.add(listener)
      if (install.progress > 0) listener(install.progress)
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        if (settled) return
        settled = true
        install.waiters -= 1
        if (listener) install.listeners.delete(listener)
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        this.abandonArtifactInstall(install, signal).catch(reject)
      }

      signal.addEventListener('abort', onAbort, { once: true })
      install.promise.then(
        () => {
          cleanup()
          resolve()
        },
        (error) => {
          cleanup()
          reject(error)
        }
      )
    })
  }

  /** The last waiter to leave aborts the install and waits for it to drain, so a cancel
   * does not return while the staging directory is still being written or removed. */
  private async abandonArtifactInstall(install: ArtifactInstall, signal: AbortSignal): Promise<never> {
    if (install.waiters === 0) {
      install.controller.abort(this.abortError(signal))
      await install.promise.catch(() => {})
    }
    throw this.abortError(signal)
  }

  private abortError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error('aborted')
  }

  private releaseArtifactReservations(ids: readonly SharedArtifactId[]): void {
    for (const id of ids) {
      const remaining = (this.artifactReservations.get(id) ?? 1) - 1
      if (remaining === 0) this.artifactReservations.delete(id)
      else this.artifactReservations.set(id, remaining)
    }
  }

  private async performArtifactRemoval(id: SharedArtifactId): Promise<void> {
    const install = this.artifactInstalls.get(id)
    if (install) {
      install.controller.abort(new Error('shared artifact removed'))
      await install.promise.catch(() => {})
    }
    await removeArtifact(getSharedArtifact(id))
  }

  private awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) return Promise.reject(this.abortError(signal))

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        cleanup()
        reject(this.abortError(signal))
      }
      const cleanup = () => signal.removeEventListener('abort', onAbort)

      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          cleanup()
          resolve(value)
        },
        (error) => {
          cleanup()
          reject(error)
        }
      )
    })
  }
}

export const localModelStorageService = new LocalModelStorageService()
