import { randomUUID } from 'node:crypto'
import { type FileHandle, open, rename, unlink } from 'node:fs/promises'

import { dialog, type FileFilter } from 'electron'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import type { WindowId } from '@shared/ipc/types'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'

import { assertOutsideManagedStorageMutation } from './utils/managedStorageGuard'

const logger = loggerService.withContext('FileSaveStreamService')
const MAX_STREAMS_PER_WINDOW = 8

export interface FileSaveStreamOpenOptions {
  name: string
  title?: string
  filters?: FileFilter[]
}

export interface FileSaveStreamHandle {
  streamId: string
}

interface SaveStreamState {
  streamId: string
  owner: WindowId
  targetPath: AbsoluteFilePath
  tempPath: string
  handle: FileHandle
  handleClosed: boolean
  closing: boolean
  pending: Set<Promise<unknown>>
  aborting?: Promise<void>
}

function isSyncUnsupportedError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EINVAL' || code === 'ENOTSUP'
}

/**
 * Async chunked save-stream service for renderer exports that must avoid
 * buffering whole payloads in one IPC call or extending legacy `FileStorage`.
 */
@Injectable('FileSaveStreamService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['WindowManager'])
export class FileSaveStreamService extends BaseService {
  private readonly streams = new Map<string, SaveStreamState>()
  private readonly closedOwners = new Set<WindowId>()
  private stopped = false

  protected override onInit(): void {
    this.stopped = false
    this.closedOwners.clear()
    this.registerDisposable(
      application.get('WindowManager').onWindowDestroyed(({ id }) => {
        this.closedOwners.add(id)
        void this.abortOwner(id).catch((error) => logger.error('Failed to abort file save streams', error))
      })
    )
  }

  protected override async onStop(): Promise<void> {
    this.stopped = true
    await Promise.all([...this.streams.values()].map((stream) => this.abort(stream.owner, stream.streamId)))
  }

  async open(owner: WindowId, options: FileSaveStreamOpenOptions): Promise<FileSaveStreamHandle | null> {
    this.assertOwnerOpen(owner)
    this.assertOwnerLimit(owner)

    const parent = application.get('WindowManager').getWindow(owner)
    const dialogOptions = {
      defaultPath: options.name,
      ...(options.title ? { title: options.title } : {}),
      ...(options.filters ? { filters: options.filters } : {})
    }
    const { canceled, filePath } =
      parent && !parent.isDestroyed()
        ? await dialog.showSaveDialog(parent, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions)

    if (canceled || !filePath) return null

    this.assertOwnerOpen(owner)
    this.assertOwnerLimit(owner)

    const targetPath = AbsoluteFilePathSchema.parse(filePath)
    const tempPath = `${targetPath}.${randomUUID()}.tmp`
    await assertOutsideManagedStorageMutation(targetPath, tempPath)

    const handle = await open(tempPath, 'wx', 0o600)
    const streamId = randomUUID()
    this.streams.set(streamId, {
      streamId,
      owner,
      targetPath,
      tempPath,
      handle,
      handleClosed: false,
      closing: false,
      pending: new Set()
    })
    return { streamId }
  }

  async write(owner: WindowId, streamId: string, chunk: Uint8Array): Promise<void> {
    const stream = this.requireWritable(owner, streamId)
    const task = (async () => {
      let offset = 0
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await stream.handle.write(chunk, offset, chunk.byteLength - offset)
        if (bytesWritten <= 0) {
          throw new Error('Failed to write file save stream chunk')
        }
        offset += bytesWritten
      }
    })()
    stream.pending.add(task)
    try {
      await task
    } finally {
      stream.pending.delete(task)
    }
  }

  async finish(owner: WindowId, streamId: string): Promise<AbsoluteFilePath> {
    const stream = this.requireWritable(owner, streamId)
    stream.closing = true
    try {
      const results = await Promise.allSettled(stream.pending)
      const rejected = results.find((result): result is PromiseRejectedResult => result.status === 'rejected')
      if (rejected) {
        throw rejected.reason
      }

      try {
        await stream.handle.sync()
      } catch (error) {
        if (!isSyncUnsupportedError(error)) throw error
      }

      await stream.handle.close()
      stream.handleClosed = true
      await rename(stream.tempPath, stream.targetPath)
      this.streams.delete(streamId)
      return stream.targetPath
    } catch (error) {
      await this.cleanupStream(stream)
      throw error
    }
  }

  async abort(owner: WindowId, streamId: string): Promise<void> {
    const stream = this.streams.get(streamId)
    if (!stream) return
    if (stream.owner !== owner) {
      throw new Error('File save stream belongs to another window')
    }
    stream.closing = true
    stream.aborting ??= (async () => {
      await Promise.allSettled(stream.pending)
      await this.cleanupStream(stream)
    })()
    await stream.aborting
  }

  private async abortOwner(owner: WindowId): Promise<void> {
    await Promise.all(
      [...this.streams.values()]
        .filter((stream) => stream.owner === owner)
        .map((stream) => this.abort(owner, stream.streamId))
    )
  }

  private async cleanupStream(stream: SaveStreamState): Promise<void> {
    if (!stream.handleClosed) {
      stream.handleClosed = true
      await stream.handle.close().catch(() => undefined)
    }
    await unlink(stream.tempPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    this.streams.delete(stream.streamId)
  }

  private assertOwnerOpen(owner: WindowId): void {
    if (this.stopped || this.closedOwners.has(owner)) {
      throw new Error('File save stream service is unavailable for this window')
    }
  }

  private assertOwnerLimit(owner: WindowId): void {
    const activeCount = [...this.streams.values()].filter((stream) => stream.owner === owner).length
    if (activeCount >= MAX_STREAMS_PER_WINDOW) {
      throw new Error('Too many active file save streams')
    }
  }

  private requireWritable(owner: WindowId, streamId: string): SaveStreamState {
    const stream = this.streams.get(streamId)
    if (!stream || stream.owner !== owner || stream.closing || this.stopped) {
      throw new Error('File save stream is unavailable')
    }
    return stream
  }
}
