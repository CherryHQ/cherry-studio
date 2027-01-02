import { createHash } from 'node:crypto'
import { lstat, lutimes, opendir } from 'node:fs/promises'
import { dirname, relative } from 'node:path'
import { buffer } from 'node:stream/consumers'

import { LRUCache } from 'lru-cache'
import * as z from 'zod'

import { ensureDir, openReadableFileSnapshot, prepareAtomicWrite, realpath, remove } from '@main/utils/file'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'
import { Sequencer } from '@shared/utils/async'
import { KB, MB } from '@shared/utils/constants'
import { isWorkspaceIconPath } from '@shared/utils/workspaceIcon'

import { inspectIconDirectory } from './iconFiles'
import { MAX_THUMBNAIL_BYTES, workspaceIconDecoderService } from './WorkspaceIconDecoderService'

// Invalidate both missed images and older selections when the discovery rules change.
const VERSION = 2
const MAX_ENTRIES = 512
// A fixed ceiling per record bounds both tiers, including the index and thumbnail together.
const MAX_RECORD_BYTES = (32 * MB) / MAX_ENTRIES
const RECORD = /^[a-f0-9]{64}\.icon$/
const INTERRUPTED = /^[a-f0-9]{64}\.icon\.tmp-[a-f0-9-]{36}$/

const token = z
  .string()
  .max(256)
  .regex(/^[a-z0-9:._-]+$/i)
const common = {
  identity: token,
  discoveredAt: z.int().nonnegative(),
  checkedAt: z.int().nonnegative()
}
const found = z.object({
  ...common,
  status: z.literal('found'),
  path: z
    .string()
    .max(4 * KB)
    .refine(isWorkspaceIconPath),
  fingerprint: token
})
const empty = z.object({ ...common, status: z.enum(['missing', 'ambiguous']) })
const metadata = z.discriminatedUnion('status', [found, empty])

const headerSchema = z.object({ version: z.literal(VERSION), icon: metadata })

export type CachedIcon = ((z.infer<typeof found> & { thumbnail: Buffer }) | z.infer<typeof empty>) & {
  // Memory-only. A retained result can still be displayed while waiting to retry a failed refresh.
  retryAt?: number
}

interface CacheJob {
  readonly signal: AbortSignal
  readonly isCurrent: () => boolean
  readonly verify: () => Promise<boolean>
}

interface CacheRecord {
  // Undefined is a cold record. A revoked file that could not be removed still occupies a slot.
  icon?: CachedIcon | null
  isPersisted: boolean
}

function copyIcon(icon: CachedIcon): CachedIcon {
  return icon.status === 'found' ? { ...icon, thumbnail: Buffer.from(icon.thumbnail) } : { ...icon }
}

function recordName(workspaceId: string) {
  return createHash('sha256').update(workspaceId).digest('hex') + '.icon'
}

export class WorkspaceIconCache {
  private readonly directory: AbsoluteFilePath
  private readonly operations = new Sequencer()
  private isWritable?: boolean
  private readonly records = new LRUCache<AbsoluteFilePath, CacheRecord>({ max: MAX_ENTRIES })
  private readonly touches = new Set<AbsoluteFilePath>()

  constructor(private readonly resolvePath: (filename?: string) => string) {
    this.directory = AbsoluteFilePathSchema.parse(resolvePath())
  }

  private file(name: string) {
    return AbsoluteFilePathSchema.parse(this.resolvePath(name))
  }

  private recordFile(workspaceId: string) {
    return this.file(recordName(workspaceId))
  }

  private async directoryState(signal?: AbortSignal) {
    const directory = await inspectIconDirectory(this.directory, signal)
    if (!directory || directory === 'missing') return directory
    return relative(this.directory, directory.root.path) ? null : directory.volume
  }

  private async canRead(file: AbsoluteFilePath, signal?: AbortSignal) {
    const volume = await this.directoryState(signal)
    signal?.throwIfAborted()
    return !!volume && volume !== 'missing' && volume.contains(file) && (!volume.online || volume.online(file))
  }

  private async prepareDirectory(signal: AbortSignal) {
    const volume = await this.directoryState(signal)
    signal.throwIfAborted()
    if (volume !== 'missing') return volume
    const parent = AbsoluteFilePathSchema.parse(dirname(this.directory))
    const profile = AbsoluteFilePathSchema.parse(dirname(parent))
    if (parent === this.directory || relative(profile, await realpath(profile))) return null
    // A fresh profile may have no Cache directory yet. Verify each parent before creating its child.
    signal.throwIfAborted()
    await ensureDir(parent)
    signal.throwIfAborted()
    if (relative(parent, await realpath(parent))) return null
    signal.throwIfAborted()
    await ensureDir(this.directory)
    signal.throwIfAborted()
    const created = await this.directoryState(signal)
    return created === 'missing' ? null : created
  }

  // The sequencer serializes recovery. Cancellation must leave it retryable for the next job.
  private async ready(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.isWritable === undefined) {
      const isWritable = await this.recover(signal).catch(() => false)
      signal?.throwIfAborted()
      this.isWritable = isWritable
    }
    return this.isWritable
  }

  private async recover(signal?: AbortSignal) {
    const volume = await this.directoryState(signal)
    if (volume === 'missing') return true
    if (!volume) return false
    signal?.throwIfAborted()
    const records: { file: AbsoluteFilePath; modified: number }[] = []
    await using directory = await opendir(this.directory)
    for (let i = 0; ; i++) {
      signal?.throwIfAborted()
      const item = await directory.read()
      if (!item) break
      signal?.throwIfAborted()
      if (i >= MAX_ENTRIES * 2) return false
      const isInterrupted = INTERRUPTED.test(item.name)
      if (!isInterrupted && !RECORD.test(item.name)) continue
      const file = this.file(item.name)
      if (!volume.contains(file)) return false
      if (isInterrupted) {
        await this.erase(file, signal)
        continue
      }
      const stat = await lstat(file).catch(() => undefined)
      signal?.throwIfAborted()
      if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_RECORD_BYTES) {
        await this.erase(file, signal)
        continue
      }
      records.push({ file, modified: stat.mtimeMs })
    }
    records.sort((a, b) => a.modified - b.modified)
    for (const { file } of records.slice(0, -MAX_ENTRIES)) await this.erase(file, signal)
    for (const { file } of records.slice(-MAX_ENTRIES)) this.records.set(file, { isPersisted: true })
    return true
  }

  private async reserve(file: AbsoluteFilePath, signal: AbortSignal) {
    if (this.records.has(file) || this.records.size < MAX_ENTRIES) return
    const oldest = this.records.rkeys().next().value!
    if (this.records.peek(oldest)?.isPersisted) await this.erase(oldest, signal)
    this.records.delete(oldest)
  }

  /** Check residency without promoting or copying a thumbnail before the root is verified. */
  hasLoaded(workspaceId: string, identity: string): boolean {
    return this.records.peek(this.recordFile(workspaceId))?.icon?.identity === identity
  }

  peek(workspaceId: string, identity: string): CachedIcon | undefined {
    const file = this.recordFile(workspaceId)
    const record = this.records.peek(file)
    if (record?.icon?.identity !== identity) return
    if (this.records.keys().next().value !== file) {
      this.records.get(file)
      if (record.isPersisted) this.scheduleTouch(file)
    }
    return copyIcon(record.icon)
  }

  private scheduleTouch(file: AbsoluteFilePath) {
    if (!this.touches.size) {
      void this.operations.queue(async () => {
        const batch = [...this.touches]
        this.touches.clear()
        for (const target of batch) {
          if (this.records.peek(target)?.isPersisted) await this.touch(target).catch(() => undefined)
        }
      })
    }
    this.touches.delete(file)
    this.touches.add(file)
  }

  get(workspaceId: string, identity: string, signal: AbortSignal): Promise<CachedIcon | undefined> {
    return this.operations.queue(async () => {
      await this.ready(signal)
      signal.throwIfAborted()
      const file = this.recordFile(workspaceId)
      const mostRecent = this.records.keys().next().value
      const record = this.records.get(file)
      if (!record || record.icon === null) return
      if (!record.icon) {
        const restored = await this.restore(file, identity, signal).catch(() => undefined)
        signal.throwIfAborted()
        record.icon = restored
      }
      if (record.icon?.identity !== identity) {
        await this.discard(file, signal)
        signal.throwIfAborted()
        return
      }
      if (record.isPersisted && mostRecent !== file) await this.touch(file, signal).catch(() => undefined)
      signal.throwIfAborted()
      return copyIcon(record.icon)
    })
  }

  private async touch(file: AbsoluteFilePath, signal?: AbortSignal) {
    if (!(await this.canRead(file, signal))) return
    signal?.throwIfAborted()
    const stat = await lstat(file)
    signal?.throwIfAborted()
    const now = new Date()
    if (stat.isFile() && stat.nlink === 1) await lutimes(file, now, now)
  }

  private async restore(
    file: AbsoluteFilePath,
    identity: string,
    signal: AbortSignal
  ): Promise<CachedIcon | undefined> {
    if (!(await this.canRead(file, signal))) return
    signal.throwIfAborted()
    const source = await lstat(file, { bigint: true })
    if (!source.isFile() || source.nlink !== 1n) return
    signal.throwIfAborted()
    const snapshot = await openReadableFileSnapshot(file)
    try {
      signal.throwIfAborted()
      if (snapshot.dev !== source.dev || snapshot.ino !== source.ino || snapshot.size > MAX_RECORD_BYTES) return
      const bytes = await buffer(snapshot.createReadStream())
      signal.throwIfAborted()
      const split = bytes.indexOf(10)
      if (bytes.length !== snapshot.size || split <= 0 || split >= MAX_RECORD_BYTES - MAX_THUMBNAIL_BYTES) return
      const { icon } = headerSchema.parse(JSON.parse(bytes.toString('utf8', 0, split)))
      if (icon.identity !== identity) return
      const payload = bytes.subarray(split + 1)
      if (icon.status !== 'found') return payload.length === 0 ? icon : undefined
      const image = await workspaceIconDecoderService.decodeIcon('cache.webp', payload, signal, 'cache')
      return image ? { ...icon, thumbnail: image.thumbnail } : undefined
    } finally {
      await snapshot.close()
    }
  }

  deferRetry(workspaceId: string, identity: string, retryAt: number) {
    const icon = this.records.peek(this.recordFile(workspaceId))?.icon
    if (icon?.identity === identity) icon.retryAt = retryAt
  }

  retire(workspaceId: string, { signal, isCurrent }: CacheJob, invalidWinner = false): Promise<void> {
    const file = this.recordFile(workspaceId)
    // A changed or missing source is no longer a fallback, even if the disk removal stalls.
    if (invalidWinner && isCurrent()) {
      const previous = this.records.peek(file)
      if (previous?.icon?.status === 'found') previous.icon = null
    }
    return this.operations.queue(async () => {
      const recovered = await this.ready(signal)
      const record = this.records.peek(file)
      if (!isCurrent() || (recovered && !record?.isPersisted)) return
      await this.erase(file, signal)
      if (record) record.isPersisted = false
    })
  }

  private async prepare(file: AbsoluteFilePath, bytes: Buffer, { signal, isCurrent }: CacheJob) {
    const volume = await this.prepareDirectory(signal)
    if (!volume?.contains(file) || !isCurrent()) return
    // prepareAtomicWrite follows a final symlink. Never prepare an aliased cache file.
    const existing = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    signal.throwIfAborted()
    if (existing && (!existing.isFile() || existing.nlink !== 1 || (volume.online && !(await volume.online(file)))))
      return
    if (!isCurrent()) return
    const staged = await prepareAtomicWrite(file, bytes, { mode: 0o600 })
    const current = signal.aborted ? null : await this.directoryState(signal)
    if (staged.target === file && current && current !== 'missing' && current.contains(file)) return staged
    await staged.abort()
    return undefined
  }

  put(workspaceId: string, entry: CachedIcon, job: CacheJob): Promise<void> {
    const { signal, isCurrent, verify } = job
    const file = this.recordFile(workspaceId)
    // retire() already cleared the disk copy. A tie also disqualifies the in-memory
    // winner immediately, even if a queued write then misses its deadline.
    if (entry.status === 'ambiguous') {
      const old = this.records.peek(file)
      if (old?.icon?.status === 'found' && old.icon.identity === entry.identity && !old.isPersisted && isCurrent()) {
        this.records.delete(file)
      }
    }
    return this.operations.queue(async () => {
      if (!isCurrent()) return
      const parsed = metadata.safeParse(entry)
      if (
        !parsed.success ||
        (entry.status === 'found' && (!entry.thumbnail.length || entry.thumbnail.length > MAX_THUMBNAIL_BYTES))
      ) {
        throw new Error('Invalid workspace icon record')
      }
      const header = Buffer.from(JSON.stringify({ version: VERSION, icon: parsed.data }) + '\n')
      const bytes = entry.status === 'found' ? Buffer.concat([header, entry.thumbnail]) : header
      const isWritable = await this.ready(signal)
      if (!isCurrent()) return
      if (isWritable) await this.reserve(file, signal)
      if (!isCurrent()) return
      const staged = isWritable ? await this.prepare(file, bytes, job).catch(() => undefined) : undefined
      const check = async () => {
        if (isCurrent() && !(await verify())) throw new Error('Workspace icon root changed')
      }
      try {
        await check()
        if (!isCurrent()) return
        const written = !!(await staged?.commit().catch(() => undefined))
        if (staged && !written) await check()
        if (isCurrent()) {
          this.records.set(file, {
            icon: copyIcon(entry),
            isPersisted: written || !!this.records.peek(file)?.isPersisted
          })
        } else if (written) {
          this.records.set(file, { isPersisted: true })
          await this.discard(file)
        }
      } finally {
        await staged?.abort()
      }
    })
  }

  remove(workspaceId: string): Promise<void> {
    return this.operations.queue(async () => {
      await this.ready()
      await this.discard(this.recordFile(workspaceId))
    })
  }

  private async erase(file: AbsoluteFilePath, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const volume = await this.directoryState(signal)
    signal?.throwIfAborted()
    if (volume === 'missing') return
    if (!volume?.contains(file)) throw new Error('Unsafe workspace icon directory')
    await remove(file)
  }

  private async discard(file: AbsoluteFilePath, signal?: AbortSignal) {
    const record = this.records.peek(file)
    if (record) record.icon = null
    await this.erase(file, signal).then(
      () => this.records.delete(file),
      () => undefined
    )
  }
}
