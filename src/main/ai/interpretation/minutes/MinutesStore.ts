import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'

import { loggerService } from '@logger'
import { atomicWriteFile } from '@main/utils/file'
import type { KeptMinutes, MinutesVersion, SessionMinutes } from '@shared/ai/interpretationMinutes'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'

import { readMinutesFile, writeMinutesFile } from './minutesFile'
import { MinutesRefusedError } from './MinutesRefusedError'

const logger = loggerService.withContext('InterpretationMinutesStore')

const FILE_NAME = 'minutes.json'

const isMissing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'

/**
 * Keeps minutes beside the transcript that they were made from. Without the folder of a transcript they stay in
 * memory, because a session that is not kept must leave nothing on the disk.
 */
export class MinutesStore {
  private readonly inMemory = new Map<string, SessionMinutes>()
  /** One at a time: a late write must not bring back what was deleted. */
  private operations: Promise<unknown> = Promise.resolve()

  constructor(private readonly directoryOf: (sessionId: string) => AbsoluteFilePath) {}

  /** Undefined if there are none. Rejects with `minutes_unreadable`. */
  read(sessionId: string): Promise<KeptMinutes | undefined> {
    return this.enqueue(async () => {
      const minutes = await this.load(sessionId)
      return minutes && { ...minutes, stored: !this.inMemory.has(sessionId) }
    })
  }

  /** Takes the place of the minutes before, and keeps those to go back to. */
  add(sessionId: string, current: MinutesVersion): Promise<void> {
    return this.enqueue(async () => {
      const before = await this.load(sessionId).catch(() => undefined)
      await this.save(sessionId, { current, ...(before && { previous: before.current }) })
    })
  }

  /** Rejects if there is nothing to change, or if `change` does. */
  change(sessionId: string, change: (minutes: SessionMinutes) => SessionMinutes): Promise<void> {
    return this.enqueue(async () => {
      const minutes = await this.load(sessionId)
      if (!minutes) throw new MinutesRefusedError('minutes_not_found')
      await this.save(sessionId, change(minutes))
    })
  }

  delete(sessionId: string): Promise<void> {
    return this.enqueue(async () => {
      this.inMemory.delete(sessionId)
      await rm(this.fileOf(sessionId), { force: true })
    })
  }

  /** Stores what had to stay in memory, if its transcript has a folder now. */
  storeRest(): Promise<void> {
    return this.enqueue(async () => {
      for (const [sessionId, minutes] of [...this.inMemory]) await this.save(sessionId, minutes)
    })
  }

  /** For sessions whose transcript is gone, with all that lay beside it. */
  forget(sessionIds: readonly string[]): Promise<void> {
    return this.enqueue(async () => sessionIds.forEach((sessionId) => this.inMemory.delete(sessionId)))
  }

  async settled(): Promise<void> {
    await this.operations
  }

  private async load(sessionId: string): Promise<SessionMinutes | undefined> {
    const held = this.inMemory.get(sessionId)
    if (held) return held
    try {
      return readMinutesFile(await readFile(this.fileOf(sessionId), 'utf8'))
    } catch (error) {
      if (isMissing(error)) return undefined
      // Without the message, which can quote the minutes.
      logger.warn('Minutes are unreadable', { sessionId, error: (error as Error).name })
      throw new MinutesRefusedError('minutes_unreadable')
    }
  }

  private async save(sessionId: string, minutes: SessionMinutes): Promise<void> {
    try {
      await atomicWriteFile(this.fileOf(sessionId), writeMinutesFile(minutes), { mode: 0o600 })
      this.inMemory.delete(sessionId)
    } catch (error) {
      this.inMemory.set(sessionId, minutes)
      if (!isMissing(error)) logger.error('Failed to keep minutes', error as Error, { sessionId })
    }
  }

  private fileOf(sessionId: string): AbsoluteFilePath {
    return AbsoluteFilePathSchema.parse(path.join(this.directoryOf(sessionId), FILE_NAME))
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.operations.then(work)
    this.operations = result.catch(() => undefined)
    return result
  }
}
