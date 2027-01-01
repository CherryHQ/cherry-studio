import type { InterpretationDirection, InterpretationGap } from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'

import type { InterpretationEngineEvent } from '../engineTypes'
import { CloudLane } from './CloudLane'
import type { CloudService, LinkFailure } from './cloudLink'
import { span, type TimeRange } from './heldSound'
import { SegmentWriter } from './SegmentWriter'
import { UtteranceRouter } from './UtteranceRouter'

type Lost = TimeRange & { readonly lane: number; readonly reason: InterpretationGap['reason'] }

export interface StretchOptions {
  /** Keeps IDs apart from those of other stretches. */
  readonly name: string
  readonly directions: readonly InterpretationDirection[]
  readonly service: CloudService
  readonly emit: (event: InterpretationEngineEvent) => void
  readonly onConnected: (connected: boolean) => void
  readonly onFailed: (failure: LinkFailure) => void
  readonly signal: AbortSignal
}

/** One stretch of listening without a pause or a change of direction. It counts as connected while every lane is. */
export class CloudStretch {
  private readonly lanes: readonly CloudLane[]
  private readonly up = new Set<number>()
  private readonly router: UtteranceRouter
  private lost: Lost[] = []

  constructor(private readonly options: StretchOptions) {
    const { name, directions, service, signal, onConnected, onFailed } = options
    const segments = new SegmentWriter(options.emit)
    this.router = new UtteranceRouter(
      directions,
      (lane, ms, waitMs) => this.lanes[lane].hasPassed(ms, waitMs),
      (lane, utterance) => segments.write(utterance, directions[lane])
    )
    this.lanes = directions.map(
      (direction, lane) =>
        new CloudLane(
          `${name}.${lane}`,
          [direction],
          service,
          {
            utterance: (utterance) => this.router.receive(lane, utterance),
            progress: () => this.router.rescue(),
            lost: (range, reason) => this.lost.push({ ...range, lane, reason }),
            down: () => {
              this.up.delete(lane)
              onConnected(false)
            },
            up: () => {
              this.up.add(lane)
              if (this.up.size < this.lanes.length) return
              this.reportLost()
              onConnected(true)
            },
            failed: (failure) => {
              this.reportLost()
              onFailed(failure)
            }
          },
          signal
        )
    )
  }

  /** One attempt for each lane. Rejects with the first failure. */
  async start(): Promise<void> {
    await Promise.all(this.lanes.map((lane) => lane.start()))
  }

  startUnnoticed(): void {
    for (const lane of this.lanes) lane.startUnnoticed()
  }

  write(chunk: SpeechPcmChunk): void {
    for (const lane of this.lanes) lane.write(chunk)
  }

  async finish(limitMs: number): Promise<void> {
    await Promise.all(this.lanes.map((lane) => lane.finish(limitMs)))
    this.reportLost()
  }

  /** Lanes usually break together, and what they missed is then one gap. */
  private reportLost(): void {
    const merged: Lost[] = []
    const missing = this.lost.filter(({ lane, fromMs, toMs }) => !this.router.isShownElsewhere(lane, fromMs, toMs))
    for (const next of missing.toSorted((a, b) => a.fromMs - b.fromMs)) {
      const last = merged.at(-1)
      if (last && last.reason === next.reason && next.fromMs <= last.toMs)
        merged[merged.length - 1] = { ...last, ...span(last, next) }
      else merged.push(next)
    }
    this.lost = []
    for (const { fromMs, toMs, reason } of merged) {
      const gap = { fromMs: Math.round(fromMs), toMs: Math.round(toMs), reason }
      if (gap.toMs > gap.fromMs) this.options.emit({ type: 'gap', gap })
    }
  }
}
