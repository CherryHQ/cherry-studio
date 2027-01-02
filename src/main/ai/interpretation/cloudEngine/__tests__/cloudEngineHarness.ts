import { vi } from 'vitest'

import type { InterpretationDirection, InterpretationGap } from '@shared/ai/interpretation'

import { CaptionTranscript } from '../../CaptionTranscript'
import type { InterpretationEngineEvent } from '../../engineTypes'
import { CloudEngineRun } from '../CloudEngineRun'
import type { CloudService } from '../cloudLink'
import { openQwenLink } from '../qwen/qwenLink'
import type { QwenStandIn } from './qwenStandIn'

export const KEY = 'sk-0123456789abcdef'
const CHUNK_MS = 100
const FRAMES_PER_MS = 16

/** Only what the engine measures time with. The network goes on in real time. */
export const useEngineTime = () =>
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })

/** Lets what is on its way through the loopback network arrive. */
export async function settleNetwork(): Promise<void> {
  const until = Date.now() + 4
  let turns = 0
  while (Date.now() < until || turns++ < 20) await new Promise((resolve) => setImmediate(resolve))
}

export async function until(isTrue: () => boolean | undefined): Promise<void> {
  const limit = Date.now() + 3_000
  while (!isTrue()) {
    if (Date.now() > limit) throw new Error('This never became true')
    await new Promise((resolve) => setImmediate(resolve))
  }
}

export const liveTranslate = (service: QwenStandIn, key = KEY): CloudService => ({
  open: ([{ target }], ...rest) =>
    openQwenLink({ url: `${service.url}/api-ws/v1/realtime?model=test`, key }, target, ...rest)
})

/** One session against a stand-in service, whose sound is numbered so that every part can be recognised. */
export class LiveSession {
  readonly events: InterpretationEngineEvent[] = []
  readonly transcript = new CaptionTranscript()
  /** Revisions that the session service would have dropped. */
  dropped = 0
  readonly controller = new AbortController()
  readonly run: CloudEngineRun
  private frame = 0

  constructor(connectTo: (signal: AbortSignal) => CloudService, directions: readonly InterpretationDirection[]) {
    const { signal } = this.controller
    this.run = new CloudEngineRun(
      {
        directions,
        startMs: 0,
        signal,
        emit: (event) => {
          this.events.push(event)
          if (event.type === 'segment' && !this.transcript.apply(event.segment)) this.dropped++
        }
      },
      connectTo(signal)
    )
  }

  get nowMs(): number {
    return this.frame / FRAMES_PER_MS
  }

  /** Speaks into the microphone in real time, as far as the engine can tell. */
  async listen(ms: number): Promise<void> {
    for (let passed = 0; passed < ms; passed += CHUNK_MS) {
      this.hear()
      vi.advanceTimersByTime(CHUNK_MS)
      if (passed % 500 === 0) await settleNetwork()
    }
    await settleNetwork()
  }

  /** A single chunk. Each of its samples is the number of the chunk. */
  hear(): void {
    const samples = new Float32Array(CHUNK_MS * FRAMES_PER_MS).fill(chunkValue(this.nowMs))
    this.run.write({ startFrame: this.frame, samples })
    this.frame += samples.length
  }

  /** Time passes without any sound. */
  async wait(ms: number): Promise<void> {
    for (let passed = 0; passed < ms; passed += 500) {
      vi.advanceTimersByTime(Math.min(500, ms - passed))
      await settleNetwork()
    }
  }

  get captions(): { source: string; translation: string; final: boolean; startMs: number; endMs?: number }[] {
    return this.transcript.segments.map(({ source, translation, final, startMs, endMs }) => ({
      source: source.settled,
      translation: translation.settled,
      final,
      startMs,
      endMs
    }))
  }

  get gaps(): InterpretationGap[] {
    return this.events.flatMap((event) => (event.type === 'gap' ? [event.gap] : []))
  }

  /** What happened besides captions. */
  get log(): string[] {
    return this.events.flatMap((event) => {
      if (event.type === 'connection') return [event.connected ? 'connected' : 'disconnected']
      if (event.type === 'gap') return [`gap ${event.gap.reason}`]
      return event.type === 'failed' ? [`failed ${event.reason}`] : []
    })
  }
}

const chunkValue = (ms: number) => (ms / CHUNK_MS + 1) / 1_000

/** The session time of the first and the last sound in what a connection received. */
export function soundRange(sound: readonly number[]): { fromMs: number; toMs: number } | undefined {
  if (!sound.length) return undefined
  const chunkMs = (sample: number) => (Math.round((sample / 32_767) * 1_000) - 1) * CHUNK_MS
  return { fromMs: chunkMs(sound[0]), toMs: chunkMs(sound.at(-1)!) + CHUNK_MS }
}
