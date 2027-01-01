import type {
  CaptionSegment,
  CaptionText,
  InterpretationDirection,
  InterpretationEngineLocation
} from '@shared/ai/interpretation'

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
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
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
  private nextPassMs: number
  private pass = 0
  private elapsedMs: number
  private resumedAt?: number
  private disconnectedAt?: number
  private timer?: ReturnType<typeof setTimeout>
  private listening?: InterpretationEngineEvent
  private readonly open = new Map<string, CaptionSegment>()
  private readonly settledEarly = new Set<string>()
  private directions: readonly InterpretationDirection[]

  constructor(
    private readonly script: readonly ScriptStep[],
    private readonly request: InterpretationEngineRequest
  ) {
    this.directions = request.directions
    this.nextPassMs = this.elapsedMs = request.startMs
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
    if (this.disconnectedAt !== undefined) {
      const gap = { fromMs: this.disconnectedAt, toMs: Math.round(this.now()), reason: 'connection-lost' } as const
      this.request.emit({ type: 'gap', gap })
    }
    await delay(DRAIN_MS, this.request.signal)
    this.settleOpenSegments()
  }

  /** Begins the script again in the new directions, without a break in session time. */
  protected async changeDirections(directions: readonly InterpretationDirection[]): Promise<void> {
    const paused = this.resumedAt === undefined
    this.stopClock()
    await delay(DRAIN_MS, this.request.signal)
    this.elapsedMs += paused ? 0 : DRAIN_MS
    this.settleOpenSegments()
    this.directions = directions
    this.pending = []
    this.nextPassMs = this.elapsedMs
    if (!paused) this.startClock()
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
      const { events, endMs } = buildTimeline(this.script, this.directions, {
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
      const { event, atMs } = this.pending.shift()!
      if (event.type === 'connection') this.disconnectedAt = event.connected ? undefined : atMs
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

class SwitchingScriptedRun extends ScriptedRun {
  setDirections(directions: readonly InterpretationDirection[]): Promise<void> {
    return this.changeDirections(directions)
  }
}

function scriptedEngine(
  id: string,
  name: string,
  location: InterpretationEngineLocation,
  script: readonly ScriptStep[]
): InterpretationEngine {
  return {
    id,
    usesMicrophone: false,
    getInfo: async () => ({
      ...location,
      name,
      languages: [
        { source: 'zh', target: 'en' },
        { source: 'en', target: 'zh' }
      ],
      offline: location.kind === 'local',
      speech: false,
      hotwords: false,
      speakers: true,
      demo: script === failingScript ? 'failure' : 'conversation',
      status: 'ready'
    }),
    start: async (request) => {
      await delay(STARTUP_MS, request.signal)
      // The cloud engine is restarted to change direction, the local one switches in place.
      return new (location.kind === 'local' ? SwitchingScriptedRun : ScriptedRun)(script, request)
    }
  }
}

/** Development only. `InterpretationSessionService` loads this module behind `import.meta.env.DEV`. */
export const scriptedEngines: readonly InterpretationEngine[] = [
  scriptedEngine('scripted-local', 'Scripted engine', { kind: 'local' }, conversationScript),
  scriptedEngine(
    'scripted-cloud',
    'Scripted cloud engine',
    { kind: 'cloud', service: 'Example Cloud' },
    reconnectingScript
  ),
  scriptedEngine('scripted-failure', 'Scripted failing engine', { kind: 'local' }, failingScript)
]
