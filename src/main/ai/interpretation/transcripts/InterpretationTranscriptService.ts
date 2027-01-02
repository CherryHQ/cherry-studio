import { mkdir, open, readdir, readFile, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'

import { orderBy } from 'es-toolkit'
import * as z from 'zod'

import { application } from '@application'
import { loggerService } from '@logger'
import { BaseService, DependsOn, Emitter, type Event, Injectable, Phase, ServicePhase } from '@main/core/lifecycle'
import { atomicWriteFile } from '@main/utils/file'
import type {
  InterpretationSessionState,
  InterpretationTranscript,
  InterpretationTranscriptItem,
  InterpretationTranscriptResult
} from '@shared/ai/interpretation'
import { type AbsoluteFilePath, AbsoluteFilePathSchema } from '@shared/types/file'

import { InterpretationRuntimeError } from '../InterpretationRuntimeError'
import type { LateGap } from '../InterpretationSessionService'
import { addGap, readTranscript, readTranscriptHead, writeTranscript } from './transcriptFile'
import { TranscriptReadError } from './TranscriptReadError'

const logger = loggerService.withContext('InterpretationTranscriptService')

const KEEP = 'feature.interpretation.transcript.keep'
const RESULT = 'interpretation.transcript.result'
/** What a crash can cost at most. */
const SAVE_INTERVAL_MS = 60_000
const FILE_NAME = 'transcript.jsonl'
/** More than any head needs, so that listing never reads what was said. */
const HEAD_BYTES = 16 * 1024

/** The session whose text is in memory. */
type Current = {
  readonly sessionId: string
  active: boolean
  withdrawals: number
  /** Of the snapshot that was stored last. */
  savedSequence?: number
}

const isSessionId = (name: string) => z.uuid().safeParse(name).success

function problemOf(error: unknown): InterpretationTranscriptResult['problem'] {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? ''
  if (['ENOSPC', 'EDQUOT'].includes(code)) return 'disk-full'
  return ['EACCES', 'EPERM', 'EROFS'].includes(code) ? 'no-access' : 'unknown'
}

/**
 * Keeps what was said in interpretation sessions on this computer, once the user has agreed. Each session has a folder
 * of its own for its transcript and for what is made from it, so that both are deleted together.
 */
@Injectable('InterpretationTranscriptService')
@ServicePhase(Phase.WhenReady)
// The microphone service reports the last gap when it hears of the end, so it has to hear of it first.
@DependsOn(['InterpretationSessionService', 'InterpretationMicrophoneService'])
export class InterpretationTranscriptService extends BaseService {
  private current?: Current
  /** Sessions whose text must not stay, until it is removed. Tried again with every interval and when quitting. */
  private readonly withdrawn = new Set<string>()
  /** Everything that touches the files, one at a time: a late write must not bring back what was deleted. */
  private operations: Promise<unknown> = Promise.resolve()
  private readonly _onDeleted = new Emitter<readonly string[]>()
  /**
   * For the main process: sessions whose text is gone for good, neither on the disk nor in memory. Each is named once,
   * afterwards. Requests made from its text have to stop.
   */
  readonly onDeleted: Event<readonly string[]> = this._onDeleted.event

  protected override onInit(): void {
    const sessions = application.get('InterpretationSessionService')
    this.registerDisposable(sessions.onStateChanged((state) => this.follow(state)))
    this.registerDisposable(sessions.onLateGap((late) => this.addLateGap(late)))
    this.registerDisposable(sessions.onTextDropped((sessionId) => this.leaveMemory(sessionId)))
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange(KEEP, (keep) => {
        if (keep === 'on') this.agree()
        else this.withdraw()
      })
    )
    this.registerInterval(() => {
      this.removeWithdrawn()
      this.saveChanges()
    }, SAVE_INTERVAL_MS)
  }

  /** Waits for no translation: the engine may take as long for it as this service has to stop. */
  protected override async onStop(): Promise<void> {
    this.removeWithdrawn()
    this.saveChanges(true)
    await this.operations
  }

  protected override onDestroy(): void {
    this._onDeleted.dispose()
  }

  /** The heads of all kept transcripts of sessions that have ended, latest first. */
  async list(): Promise<InterpretationTranscriptItem[]> {
    return this.enqueue(async () => {
      const items: InterpretationTranscriptItem[] = []
      for (const sessionId of await this.findKept()) {
        if (!this.isActive(sessionId)) items.push(await this.readItem(sessionId))
      }
      return orderBy(items, [(item) => ('unreadable' in item ? 0 : item.startedAt)], ['desc'])
    })
  }

  /** Rejects with `transcript_not_found` or `transcript_unreadable`. A session that is still active is not found. */
  async read(sessionId: string): Promise<InterpretationTranscript> {
    return this.enqueue(async () => {
      if (this.isActive(sessionId) || !(await this.isKept(sessionId))) {
        throw new TranscriptReadError('transcript_not_found')
      }
      try {
        return readTranscript(await readFile(this.fileOf(sessionId), 'utf8'), sessionId)
      } catch (error) {
        this.warnUnreadable(sessionId, error)
        throw new TranscriptReadError('transcript_unreadable')
      }
    })
  }

  /**
   * The folder of a kept transcript, for what is made from it. Never create it: without it the transcript is not kept
   * or was deleted, and nothing may be stored.
   */
  directoryOf(sessionId: string): AbsoluteFilePath {
    return AbsoluteFilePathSchema.parse(application.getPath('feature.interpretation.transcripts', sessionId))
  }

  /** Tries again after a problem. The outcome is in the shared cache, like that of every attempt. */
  async retry(): Promise<void> {
    this.save()
    await this.operations
  }

  /** From the disk and from memory. Harmless when there is nothing any more; rejects for a session that is active. */
  async delete(sessionId: string): Promise<void> {
    if (this.isActive(sessionId)) throw new InterpretationRuntimeError('invalid_request')
    if (this.current?.sessionId === sessionId) this.clearMemory()
    await this.remove(async () => ((await this.isKept(sessionId)) ? [sessionId] : []))
  }

  /** Every kept transcript and the text in memory, except for a session that is active. */
  async deleteAll(): Promise<void> {
    this.clearMemory()
    await this.remove(async () => (await this.findKept()).filter((sessionId) => !this.isActive(sessionId)))
  }

  private follow(state: InterpretationSessionState): void {
    if (state.phase === 'idle') return
    if (state.phase === 'starting') {
      this.current = { sessionId: state.sessionId, active: true, withdrawals: 0 }
    } else if ((state.phase === 'stopped' || state.phase === 'failed') && this.current) {
      this.current.active = false
      this.save()
    }
  }

  /** The text left the memory, which only matters to others when it is not kept either. */
  private leaveMemory(sessionId: string): void {
    if (this.current?.sessionId === sessionId) this.current = undefined
    this.run(async () => {
      if (!(await this.isKept(sessionId))) this._onDeleted.fire([sessionId])
    })
  }

  private clearMemory(): void {
    if (!this.current || this.current.active) return
    const { sessionId } = this.current
    this.current = undefined
    application.get('InterpretationSessionService').clearTranscript(sessionId)
  }

  private saveChanges(last = false): void {
    const { sequence } = application.get('InterpretationSessionService').getSnapshot()
    if (this.current && this.current.savedSequence !== sequence) this.save(last)
  }

  /** Takes the text at once, because the next session may replace it before the disk is ready. */
  private save(last = false): void {
    const { current } = this
    if (!current) return
    const snapshot = application.get('InterpretationSessionService').getSnapshot()
    const content = writeTranscript(snapshot, last)
    if (!content) return
    current.savedSequence = snapshot.sequence
    const { sessionId, withdrawals } = current
    const wasWithdrawn = () => current.withdrawals !== withdrawals
    this.run(async () => {
      if (wasWithdrawn() || !this.hasConsent()) return
      try {
        await mkdir(this.directoryOf(sessionId), { recursive: true, mode: 0o700 })
        if (wasWithdrawn()) return
        await atomicWriteFile(this.fileOf(sessionId), content, { mode: 0o600 })
        if (!wasWithdrawn()) this.report({ sessionId })
      } catch (error) {
        logger.error('Failed to keep an interpretation transcript', error as Error, { sessionId })
        // A folder means that the transcript is kept. This leaves one that holds an earlier save.
        await rmdir(this.directoryOf(sessionId)).catch(() => undefined)
        if (!wasWithdrawn()) {
          current.savedSequence = undefined
          this.report({ sessionId, problem: problemOf(error) })
        }
      }
      if (!this.isActive(sessionId)) this.announceChange()
    })
  }

  /** At once, because the next session replaces what is in memory. Once it has, the gap is added to the file. */
  private addLateGap({ sessionId, gap }: LateGap): void {
    if (this.current?.sessionId === sessionId) {
      this.save()
      return
    }
    this.run(async () => {
      if (this.withdrawn.has(sessionId) || !(await this.isKept(sessionId))) return
      const file = this.fileOf(sessionId)
      let content: string
      try {
        content = addGap(await readFile(file, 'utf8'), sessionId, gap)
      } catch (error) {
        this.warnUnreadable(sessionId, error)
        return
      }
      await atomicWriteFile(file, content, { mode: 0o600 })
      this.announceChange()
    })
  }

  private agree(): void {
    if (this.current) this.withdrawn.delete(this.current.sessionId)
    this.save()
  }

  /** Takes back what was stored of a session that is still active. Transcripts from before stay. */
  private withdraw(): void {
    const { current } = this
    if (!current?.active) return
    const { sessionId } = current
    current.withdrawals++
    current.savedSequence = undefined
    this.withdrawn.add(sessionId)
    // The checkpoint stops representing this session as soon as consent is withdrawn.
    if (application.get('CacheService').getShared(RESULT)?.sessionId === sessionId) this.report(null)
    this.removeWithdrawn()
  }

  private removeWithdrawn(): void {
    for (const sessionId of this.withdrawn) {
      // Asked now: a text that leaves the memory while this waits for the disk is announced by `leaveMemory`.
      const inMemory = this.current?.sessionId === sessionId
      this.run(async () => {
        if (!this.withdrawn.has(sessionId)) return
        await this.removeDirectory(sessionId)
        if (!inMemory) this._onDeleted.fire([sessionId])
        if (!this.isActive(sessionId)) this.announceChange()
      })
    }
  }

  private async remove(choose: () => Promise<string[]>): Promise<void> {
    await this.enqueue(async () => {
      const removed: string[] = []
      try {
        for (const sessionId of await choose()) {
          await this.removeDirectory(sessionId)
          removed.push(sessionId)
        }
      } finally {
        if (removed.length) this._onDeleted.fire(removed)
        this.announceChange()
      }
    })
  }

  private async removeDirectory(sessionId: string): Promise<void> {
    await rm(this.directoryOf(sessionId), { recursive: true, force: true, maxRetries: 3 })
    this.withdrawn.delete(sessionId)
  }

  private async findKept(): Promise<string[]> {
    try {
      const entries = await readdir(application.getPath('feature.interpretation.transcripts'), { withFileTypes: true })
      return entries.filter((entry) => entry.isDirectory() && isSessionId(entry.name)).map(({ name }) => name)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
  }

  private async isKept(sessionId: string): Promise<boolean> {
    return (await this.findKept()).includes(sessionId)
  }

  private async readItem(sessionId: string): Promise<InterpretationTranscriptItem> {
    try {
      const file = await open(this.fileOf(sessionId), 'r')
      try {
        const { buffer, bytesRead } = await file.read({ buffer: Buffer.alloc(HEAD_BYTES) })
        const [firstLine] = buffer.toString('utf8', 0, bytesRead).split('\n', 1)
        return readTranscriptHead(firstLine, sessionId)
      } finally {
        await file.close()
      }
    } catch (error) {
      this.warnUnreadable(sessionId, error)
      return { sessionId, unreadable: true }
    }
  }

  private fileOf(sessionId: string): AbsoluteFilePath {
    return AbsoluteFilePathSchema.parse(path.join(this.directoryOf(sessionId), FILE_NAME))
  }

  private hasConsent(): boolean {
    return application.get('PreferenceService').get(KEEP) === 'on'
  }

  private isActive(sessionId: string): boolean {
    return this.current?.active === true && this.current.sessionId === sessionId
  }

  private report(result: InterpretationTranscriptResult | null): void {
    application.get('CacheService').setShared(RESULT, result)
  }

  private announceChange(): void {
    application.get('IpcApiService').broadcast('ai.interpretation.transcript.changed', undefined)
  }

  /** Without the message of the error, which can quote what was said. */
  private warnUnreadable(sessionId: string, error: unknown): void {
    logger.warn('Interpretation transcript is unreadable', { sessionId, error: (error as Error).name })
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.operations.then(work)
    this.operations = result.catch(() => undefined)
    return result
  }

  private run(work: () => Promise<void>): void {
    this.enqueue(work).catch((error: unknown) => logger.error('Interpretation transcript task failed', error as Error))
  }
}
