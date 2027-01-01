import type { InterpretationSoundSource } from '@shared/ai/interpretation'
import type { SpeechPcmChunk } from '@shared/ai/voice'

/** How long the mix waits for a source that is behind. */
const MAX_WAIT_FRAMES = 16_000
/** Two captures never begin at the same frame, so a little of a new one is always too late. */
const LATE_TOLERANCE_FRAMES = 8_000

interface Lane {
  chunks: SpeechPcmChunk[]
  endFrame: number
  /** Whether the mix waits for it. */
  awaited: boolean
  /** Where sound began that arrived after its place in the mix had passed. */
  lateFrom?: number
}

type FrameRange = { readonly fromFrame: number; readonly toFrame: number }

export interface MixResult {
  readonly chunk?: SpeechPcmChunk
  /** Sound of the pushed source that came too late for the mix. */
  readonly late?: FrameRange
}

/** Adds up sources by session frame. Holds about a second of each, and never goes back. */
export class SourceMixer {
  private readonly lanes = new Map<InterpretationSoundSource, Lane>()
  private nextFrame = 0

  reset(): void {
    this.lanes.clear()
    this.nextFrame = 0
  }

  /**
   * Stops waiting for a source, for example because its device is gone. What it delivered in time is still mixed.
   * Returns what came too late and was not reported yet.
   */
  release(source: InterpretationSoundSource): FrameRange | undefined {
    const lane = this.lanes.get(source)
    if (!lane) return undefined
    lane.awaited = false
    const { lateFrom = lane.endFrame, endFrame: toFrame } = lane
    lane.lateFrom = undefined
    return toFrame - lateFrom > LATE_TOLERANCE_FRAMES ? { fromFrame: lateFrom, toFrame } : undefined
  }

  /** Ends the mix. Returns what each source had delivered and nobody will hear, because the other one was behind. */
  end(): readonly (FrameRange & { readonly source: InterpretationSoundSource })[] {
    const left = [...this.lanes].flatMap(([source, { chunks, endFrame: toFrame }]) =>
      chunks.length ? [{ source, fromFrame: chunks[0].startFrame, toFrame }] : []
    )
    this.nextFrame = Math.max(this.nextFrame, ...left.map(({ toFrame }) => toFrame))
    this.lanes.clear()
    return left
  }

  push(source: InterpretationSoundSource, { startFrame, samples }: SpeechPcmChunk): MixResult {
    const lane = this.lanes.get(source) ?? { chunks: [], endFrame: 0, awaited: false }
    this.lanes.set(source, lane)
    const endFrame = startFrame + samples.length
    if (endFrame <= this.nextFrame) {
      lane.lateFrom ??= startFrame
      lane.endFrame = endFrame
      // One that only just began is late once. Without waiting for it from now on, it would stay late for ever.
      lane.awaited = this.nextFrame - endFrame < MAX_WAIT_FRAMES
      return {}
    }
    const fromFrame = Math.max(startFrame, this.nextFrame)
    const lateFrom = lane.lateFrom ?? startFrame
    const late = fromFrame - lateFrom > LATE_TOLERANCE_FRAMES ? { fromFrame: lateFrom, toFrame: fromFrame } : undefined
    lane.lateFrom = undefined
    lane.chunks.push({ startFrame: fromFrame, samples: samples.subarray(fromFrame - startFrame) })
    lane.endFrame = endFrame
    lane.awaited = true
    for (const other of this.lanes.values()) {
      if (endFrame - other.endFrame > MAX_WAIT_FRAMES) other.awaited = false
    }
    return { chunk: this.mix(), late }
  }

  /** Everything up to the frame that each awaited source has reached. */
  private mix(): SpeechPcmChunk | undefined {
    const lanes = [...this.lanes.values()]
    const toFrame = Math.min(...lanes.filter(({ awaited }) => awaited).map(({ endFrame }) => endFrame))
    const starts = lanes.flatMap(({ chunks }) => (chunks.length ? [chunks[0].startFrame] : []))
    const startFrame = Math.max(this.nextFrame, Math.min(...starts))
    if (toFrame <= startFrame) return undefined

    const samples = new Float32Array(toFrame - startFrame)
    let contributors = 0
    for (const lane of lanes) {
      const rest: SpeechPcmChunk[] = []
      let heard = false
      for (const chunk of lane.chunks) {
        const taken = Math.min(chunk.samples.length, toFrame - chunk.startFrame)
        for (let i = 0; i < taken; i++) samples[chunk.startFrame - startFrame + i] += chunk.samples[i]
        if (taken > 0) heard = true
        if (taken < chunk.samples.length) {
          const from = Math.max(0, taken)
          rest.push({ startFrame: chunk.startFrame + from, samples: chunk.samples.subarray(from) })
        }
      }
      lane.chunks = rest
      if (heard) contributors++
    }
    if (contributors > 1) limit(samples)
    this.nextFrame = toFrame
    return { startFrame, samples }
  }
}

/** The same soft limit that the automatic gain uses. */
function limit(samples: Float32Array): void {
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.max(-1, Math.min(1, Math.tanh(samples[i] * 0.9) / 0.9))
  }
}
