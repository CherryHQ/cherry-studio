import type { CaptionSegment, CaptionText, InterpretationEngineKind } from '@shared/ai/interpretation'

import type {
  InterpretationEngine,
  InterpretationEngineEvent,
  InterpretationEngineRequest,
  InterpretationEngineRun
} from '../engineTypes'
import { conversationScript, failingScript, reconnectingScript, type ScriptStep } from './scripts'
import { buildTimeline, type TimedEvent } from './timeline'

const STARTUP_MS = 800
const DRAIN_MS = 300

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

const settle = ({ lang, settled, tentative }: CaptionText): CaptionText => ({
  lang,
  settled: settled + tentative,
  tentative: ''
})

/** Replays a script on its own clock and ignores audio. The script repeats until the session ends. */
class ScriptedRun implements InterpretationEngineRun {
  private pending: TimedEvent[] = []
  private nextPassMs = 0
  private pass = 0
  private elapsedMs = 0
  private resumedAt?: number
  private timer?: ReturnType<typeof setTimeout>
  private listening?: InterpretationEngineEvent
  private readonly open = new Map<string, CaptionSegment>()
  private readonly settledEarly = new Set<string>()

  constructor(
    private readonly script: readonly ScriptStep[],
    private readonly request: InterpretationEngineRequest
  ) {
    request.signal.addEventListener('abort', () => this.stopClock(), { once: true })
    this.startClock()
  }

  write(): void {}

  async pause(): Promise<void> {
    this.stopClock()
    this.settleOpenSegments()
  }

  async resume(): Promise<void> {
    this.startClock()
    // The service forgets it on pause, and the script only reports changes.
    if (this.listening) this.request.emit(this.listening)
  }

  async stop(): Promise<void> {
    this.stopClock()
    await delay(DRAIN_MS, this.request.signal)
    this.settleOpenSegments()
  }

  private now(): number {
    return this.elapsedMs + (this.resumedAt === undefined ? 0 : performance.now() - this.resumedAt)
  }

  private startClock(): void {
    if (this.request.signal.aborted) return
    this.resumedAt = performance.now()
    this.schedule()
  }

  private stopClock(): void {
    clearTimeout(this.timer)
    this.elapsedMs = this.now()
    this.resumedAt = undefined
  }

  private schedule(): void {
    if (!this.pending.length) {
      const { events, endMs } = buildTimeline(this.script, this.request.directions, {
        idPrefix: `${++this.pass}`,
        startMs: this.nextPassMs
      })
      this.pending = events
      this.nextPassMs = endMs
    }
    this.timer = setTimeout(() => this.replay(), Math.max(0, this.pending[0].atMs - this.now()))
  }

  private replay(): void {
    // Timers fire up to a millisecond early, so the first event is always due.
    const now = Math.max(this.now(), this.pending[0].atMs)
    while (this.pending.length && this.pending[0].atMs <= now) {
      const { event } = this.pending.shift()!
      if (event.type === 'segment') {
        const { segment } = event
        if (this.settledEarly.has(segment.id)) continue
        if (segment.final) this.open.delete(segment.id)
        else this.open.set(segment.id, segment)
      }
      if (event.type === 'listening') this.listening = event
      this.request.emit(event)
      if (this.request.signal.aborted) return
    }
    this.schedule()
  }

  /** A real engine finishes with what it heard; the rest of the scripted line is dropped. */
  private settleOpenSegments(): void {
    for (const segment of this.open.values()) {
      this.settledEarly.add(segment.id)
      this.request.emit({
        type: 'segment',
        segment: {
          ...segment,
          revision: segment.revision + 1,
          final: true,
          endMs: segment.endMs ?? Math.round(this.now()),
          source: settle(segment.source),
          translation: settle(segment.translation)
        }
      })
    }
    this.open.clear()
  }
}

function scriptedEngine(
  id: string,
  kind: InterpretationEngineKind,
  script: readonly ScriptStep[]
): InterpretationEngine {
  return {
    id,
    getInfo: async () => ({
      kind,
      languages: [
        { source: 'zh', target: 'en' },
        { source: 'en', target: 'zh' }
      ],
      offline: kind === 'local',
      speech: false,
      hotwords: false,
      speakers: true,
      status: 'ready'
    }),
    start: async (request) => {
      await delay(STARTUP_MS, request.signal)
      return new ScriptedRun(script, request)
    }
  }
}

/** Development only. `InterpretationSessionService` loads this module behind `import.meta.env.DEV`. */
export const scriptedEngines: readonly InterpretationEngine[] = [
  scriptedEngine('scripted-local', 'local', conversationScript),
  scriptedEngine('scripted-cloud', 'cloud', reconnectingScript),
  scriptedEngine('scripted-failure', 'local', failingScript)
]
