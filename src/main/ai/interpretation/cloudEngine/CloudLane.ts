import type { InterpretationDirection, InterpretationGap } from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import {
  type CloudLink,
  CloudLinkError,
  type CloudService,
  isDone,
  type LinkFailure,
  type LinkListener,
  textOf,
  type Utterance,
  type UtteranceWord
} from './cloudLink'
import { endOf, HeldSound, span, startOf, type TimeRange } from './heldSound'

const HELD_MS = 10_000
/** A service needs a moment to notice speech, so a sentence may have begun shortly before it was last heard from. */
const LOOKBACK_MS = 1_000
/** A connection that broke sooner would probably break again at once. */
const STABLE_MS = 10_000
const RETRY_MS = [1_000, 3_000, 10_000, 20_000]
const GIVE_UP_MS = 5 * 60_000
/** Connecting again takes less than this, and nobody has to hear about it if nobody was speaking. */
const UNNOTICED_MS = 2_000
const LASTING_FAILURES: readonly LinkFailure[] = ['key_invalid', 'no_credit', 'access_denied']
/** Enough for every utterance that can still be open. */
const MAX_JUMPS = 100

export interface LaneListener {
  /** Times are session time, and IDs are unique within the session. */
  utterance(utterance: Utterance): void
  /** The service got further without anything else to report. */
  progress(): void
  /** No captions come from here until `up`. */
  down(): void
  up(): void
  /** Speech that will have no captions. Comes before `up`. */
  lost(range: TimeRange, reason: InterpretationGap['reason']): void
  failed(failure: LinkFailure): void
}

interface OpenUtterance {
  readonly utterance: Utterance
  /** Its last words were said somewhere in here: after what the service had answered, and before what it was sent. */
  readonly lastWords: TimeRange
}

/** What of the sound has no captions when a lane ends: all since the last report, since the last answer, or nothing. */
type Unheard = 'since-report' | 'since-answer' | 'nothing'

/**
 * Keeps one connection to a service going: one link after another hears the same sound. What a broken link may have
 * missed is sent again to the next one, or reported as lost. A lane is used once and ends with `finish`.
 */
export class CloudLane {
  private readonly open = new Map<string, OpenUtterance>()
  private readonly held = new HeldSound(HELD_MS)
  private readonly controller = new AbortController()
  private readonly ended = Promise.withResolvers<void>()
  private link?: CloudLink
  /** Counts links, whose own IDs start over each time. */
  private index = 0
  private openedAt = 0
  private sentMs = 0
  /** Where the sound of this link lies in the session: one entry, and one more after each jump. */
  private jumps: { readonly linkMs: number; readonly sessionMs: number }[] = []
  private answeredMs?: number
  /** How far the service has said what it heard. An answered ping does not say that. */
  private reportedMs = 0
  private lost?: TimeRange
  private attempts = 0
  private troubleSince = 0
  private isDown = false
  private finishing = false
  private over = false
  private retryTimer?: NodeJS.Timeout
  private noticeTimer?: NodeJS.Timeout
  private limitTimer?: NodeJS.Timeout

  constructor(
    private readonly name: string,
    private readonly directions: readonly InterpretationDirection[],
    private readonly service: CloudService,
    private readonly listener: LaneListener,
    private readonly signal: AbortSignal
  ) {
    signal.addEventListener('abort', this.release)
  }

  /** A single attempt, for the start of a session. Rejects with a `CloudLinkError`. */
  start(): Promise<void> {
    this.beginTrouble()
    return this.connect()
  }

  /** Connects in the background while sound already arrives. */
  startUnnoticed(): void {
    this.beginTrouble()
    this.noticeSoon()
    void this.attempt()
  }

  write(chunk: SpeechPcmChunk): void {
    if (this.finishing || this.over) return
    this.held.add(chunk)
    // What a link has not answered is kept, however much it is: the link notices soon when it gets no answers.
    if (this.link) this.send(this.link, chunk)
    else this.makeRoom()
  }

  /** Whether nothing that was said before this moment can still arrive. */
  hasPassed(ms: number, waitMs: number): boolean {
    if (this.over) return true
    if ([...this.open.values()].some(({ utterance }) => utterance.startMs < ms)) return false
    return this.link ? (this.answeredMs ?? 0) >= ms + waitMs : (this.held.startMs ?? 0) >= ms
  }

  /**
   * Takes no more sound, and resolves when the service has completed what it heard, or after the limit. May be
   * called again to shorten the limit.
   */
  finish(limitMs: number): Promise<void> {
    if (this.over) return this.ended.promise
    clearTimeout(this.limitTimer)
    this.limitTimer = setTimeout(() => this.end('not-recognized', 'since-report'), limitMs)
    if (!this.finishing) {
      this.finishing = true
      clearTimeout(this.retryTimer)
      clearTimeout(this.noticeTimer)
      if (this.link) this.link.finish()
      else this.end('connection-lost', 'since-answer')
    }
    return this.ended.promise
  }

  /** Ends at once with what has arrived. */
  giveUp(): void {
    this.link ? this.end('not-recognized', 'since-report') : this.end('connection-lost', 'since-answer')
  }

  private async connect(): Promise<void> {
    const index = ++this.index
    let failedEarly: LinkFailure | undefined
    const listener: LinkListener = {
      utterance: (utterance) => this.receive(utterance, index),
      answered: (ms) => this.advance(ms),
      ended: (failure) => {
        // The last message and the end can arrive together, before the link was handed over.
        if (this.link) this.lose(failure)
        else failedEarly = failure ?? 'connection_lost'
      }
    }
    this.sentMs = 0
    this.jumps = []
    const link = await this.service.open(this.directions, listener, this.controller.signal)
    if (this.over) return
    if (failedEarly) throw new CloudLinkError(failedEarly)
    this.link = link
    this.openedAt = performance.now()
    this.answeredMs = undefined
    for (const chunk of this.held.all) this.send(link, chunk)
    this.comeUp()
  }

  private async attempt(): Promise<void> {
    try {
      await this.connect()
    } catch (error) {
      if (this.over) return
      this.goDown()
      this.retry(error instanceof CloudLinkError ? error.failure : 'engine_failed')
    }
  }

  private retry(failure: LinkFailure): void {
    const gaveUp = performance.now() - this.troubleSince >= GIVE_UP_MS
    if (gaveUp || LASTING_FAILURES.includes(failure)) {
      this.end('connection-lost', 'since-answer')
      this.listener.failed(failure)
      return
    }
    const waitMs = this.attempts ? RETRY_MS[Math.min(this.attempts, RETRY_MS.length) - 1] : 0
    this.attempts++
    this.retryTimer = setTimeout(() => void this.attempt(), waitMs)
  }

  private send(link: CloudLink, chunk: SpeechPcmChunk): void {
    const sessionMs = startOf(chunk)
    const last = this.jumps.at(-1)
    if (!last) this.reportedMs = Math.max(this.reportedMs, sessionMs)
    if (!last || last.sessionMs + this.sentMs - last.linkMs !== sessionMs) {
      this.jumps.push({ linkMs: this.sentMs, sessionMs })
      if (this.jumps.length > MAX_JUMPS) this.jumps.shift()
    }
    this.answeredMs ??= sessionMs
    this.sentMs += endOf(chunk) - sessionMs
    link.send(chunk.samples)
  }

  /** An end that falls on a jump belongs to the sound before it. */
  private sessionTime(linkMs: number, isEnd = false): number {
    const jump =
      this.jumps.findLast((candidate) => (isEnd ? candidate.linkMs < linkMs : candidate.linkMs <= linkMs)) ??
      this.jumps[0]
    return jump ? jump.sessionMs + linkMs - jump.linkMs : linkMs
  }

  private receive(utterance: Utterance, index: number): void {
    const inSession = (id: string) => `${this.name}.${index}.${id}`
    const id = inSession(utterance.id)
    const startMs = this.sessionTime(utterance.startMs)
    const endMs = utterance.endMs === undefined ? undefined : Math.max(startMs, this.sessionTime(utterance.endMs, true))
    const words = utterance.words?.map((word) => ({
      ...word,
      startMs: this.sessionTime(word.startMs),
      endMs: this.sessionTime(word.endMs, true)
    }))
    const inTime: Utterance = {
      ...utterance,
      id,
      startMs,
      endMs,
      ...(words && { words }),
      speaker: utterance.speaker && inSession(utterance.speaker)
    }
    const before = this.open.get(id)
    const lastWordMs = words?.at(-1)?.endMs
    const lastWords =
      before && wordsOf(before.utterance) === wordsOf(utterance)
        ? before.lastWords
        : {
            fromMs: Math.max(startMs, lastWordMs ?? this.answeredMs ?? startMs),
            toMs: Math.max(startMs, lastWordMs ?? this.sessionTime(this.sentMs, true))
          }
    if (isDone(inTime)) this.open.delete(id)
    else this.open.set(id, { utterance: inTime, lastWords })
    if (endMs !== undefined) this.reportedMs = Math.max(this.reportedMs, endMs)
    this.listener.utterance(inTime)
  }

  private advance(linkMs: number): void {
    this.answeredMs = this.sessionTime(linkMs, true)
    this.held.dropBefore(
      this.service.translator ? Math.max(this.repeatFromMs(), this.answeredMs - HELD_MS) : this.answeredMs - LOOKBACK_MS
    )
    this.listener.progress()
  }

  private makeRoom(): void {
    const dropped = this.held.trim()
    if (!dropped) return
    // What the service heard long enough ago and did not mention was silence.
    const fromMs = Math.max(dropped.fromMs, (this.answeredMs ?? 0) - LOOKBACK_MS)
    if (dropped.toMs > fromMs) this.lost = span(this.lost, { fromMs, toMs: dropped.toMs })
  }

  /** The link is gone, or it has finished. */
  private lose(failure?: LinkFailure): void {
    this.link = undefined
    if (this.finishing) {
      // An answered ping does not mean that the service understood the rest.
      return failure ? this.end('connection-lost', 'since-report') : this.end('not-recognized', 'nothing')
    }
    if (performance.now() - this.openedAt >= STABLE_MS) this.beginTrouble()
    if (this.open.size) this.goDown()
    else this.noticeSoon()
    if (this.service.translator) {
      this.rewind()
    } else {
      const missed = this.settle(true)
      if (missed) this.lost = span(this.lost, missed)
      this.held.dropBefore(Math.max((this.answeredMs ?? 0) - LOOKBACK_MS, this.reportedMs, missed?.toMs ?? 0))
      this.makeRoom()
    }
    this.retry(failure ?? 'connection_lost')
  }

  /** Where the next link has to begin, so that it hears what is not fixed, and nothing else for a second time. */
  private repeatFromMs(): number {
    const [first] = this.open.values()
    if (!first) return this.reportedMs
    const { startMs, words = [] } = first.utterance
    return fixedOf(words).at(-1)?.endMs ?? Math.max(this.reportedMs, startMs - LOOKBACK_MS)
  }

  /** Ends the open sentence after its fixed words. The rest comes again from the next link, as far as it is held. */
  private rewind(): void {
    const fromMs = this.repeatFromMs()
    this.held.dropBefore(fromMs)
    this.makeRoom()
    if (!this.open.size) return
    for (const { utterance } of this.open.values()) this.closeFixed(utterance)
    this.open.clear()
    this.answeredMs = this.held.startMs ?? fromMs
    if (this.answeredMs > fromMs) this.lost = span(this.lost, { fromMs, toMs: this.answeredMs })
  }

  /**
   * Ends open utterances with what has arrived, and returns the speech whose captions stay incomplete. On a broken
   * line that includes what was heard but not translated. Otherwise that has a reason of its own.
   */
  private settle(isLineBroken: boolean): TimeRange | undefined {
    let missed: TimeRange | undefined
    for (const open of this.open.values()) {
      const { utterance, lastWords } = open
      const { startMs, original, translation } = utterance
      const isHeard = utterance.originalState !== 'open'
      // The next link must not hear any of these words again.
      const captionedMs = wordsOf(utterance) ? lastWords.toMs : startMs
      const spokenUntilMs = utterance.endMs ?? Math.max(captionedMs, this.answeredMs ?? 0)
      if (this.service.translator && !isHeard) {
        const endMs = this.closeFixed(utterance)
        missed = span(missed, { fromMs: endMs, toMs: spokenUntilMs })
        continue
      }
      const surelyUntilMs = this.surelyHeardUntil(open)
      const lastWordMs = surelyUntilMs > startMs ? surelyUntilMs : lastWords.toMs
      const endMs = isHeard ? spokenUntilMs : original ? Math.min(lastWordMs, spokenUntilMs) : startMs
      if (!isHeard || isLineBroken) {
        const isCaptioned = !isHeard && (translation || utterance.words || !isLineBroken)
        const fromMs = isCaptioned ? Math.min(surelyUntilMs, endMs) : startMs
        missed = span(missed, { fromMs, toMs: spokenUntilMs })
      }
      this.listener.utterance({
        ...utterance,
        endMs,
        originalState: isHeard ? utterance.originalState : 'complete',
        translationState: utterance.translationState === 'open' && !isLineBroken ? 'failed' : 'complete'
      })
    }
    this.open.clear()
    return missed
  }

  private closeFixed(utterance: Utterance): number {
    const words = fixedOf(utterance.words ?? [])
    const endMs = words.at(-1)?.endMs ?? utterance.startMs
    this.listener.utterance({ ...utterance, endMs, words, original: textOf(words), originalState: 'complete' })
    return endMs
  }

  /**
   * Words arrive a moment after they were said. Once the speech is over, they no longer show how far it was heard,
   * unless they come with their times.
   */
  private surelyHeardUntil({ utterance, lastWords }: OpenUtterance): number {
    const spokenUntilMs = utterance.endMs ?? (this.finishing ? this.held.endMs : undefined)
    if (spokenUntilMs === undefined || utterance.words?.length) return lastWords.fromMs
    return Math.max(utterance.startMs, Math.min(lastWords.fromMs, spokenUntilMs - LOOKBACK_MS))
  }

  private beginTrouble(): void {
    this.attempts = 0
    this.troubleSince = performance.now()
  }

  private noticeSoon(): void {
    this.noticeTimer ??= setTimeout(() => this.goDown(), UNNOTICED_MS)
  }

  private goDown(): void {
    clearTimeout(this.noticeTimer)
    this.noticeTimer = undefined
    if (this.isDown) return
    this.isDown = true
    this.listener.down()
  }

  private comeUp(): void {
    clearTimeout(this.noticeTimer)
    this.noticeTimer = undefined
    this.isDown = false
    if (this.lost) this.listener.lost(this.lost, 'connection-lost')
    this.lost = undefined
    this.listener.up()
  }

  private end(reason: InterpretationGap['reason'], unheard: Unheard): void {
    if (this.over) return
    const reportedMs = Math.max(this.reportedMs, ...[...this.open.values()].map((open) => this.surelyHeardUntil(open)))
    const missed = this.settle(reason === 'connection-lost')
    if (missed) this.lost = span(this.lost, missed)
    const fromMs = unheard === 'since-report' ? reportedMs : (this.answeredMs ?? this.held.startMs)
    const toMs = this.held.endMs
    if (unheard !== 'nothing' && fromMs !== undefined && toMs !== undefined && toMs > fromMs) {
      this.lost = span(this.lost, { fromMs, toMs })
    }
    if (this.lost) this.listener.lost(this.lost, reason)
    this.release()
    this.listener.progress()
  }

  /** Leaves nothing behind in the session, which may use many lanes one after another. */
  private readonly release = (): void => {
    this.over = true
    this.link = undefined
    this.signal.removeEventListener('abort', this.release)
    clearTimeout(this.retryTimer)
    clearTimeout(this.noticeTimer)
    clearTimeout(this.limitTimer)
    this.controller.abort()
    this.ended.resolve()
  }
}

const fixedOf = (words: readonly UtteranceWord[]) => words.filter(({ fixed }) => fixed)

const wordsOf = ({ original, translation }: Utterance) => original || translation
