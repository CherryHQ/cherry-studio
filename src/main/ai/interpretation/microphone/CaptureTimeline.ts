import type { InterpretationGap } from '@shared/ai/interpretation'

const FRAMES_PER_MS = 16
const OPEN_GAP_THRESHOLD_MS = 1_000

/** Audio that may have been captured but not delivered when listening ended. The page knows how much it was. */
export interface UndeliveredAudio {
  /** Frames of the capture that arrived. */
  readonly deliveredFrames: number
  /** What the capture had reached, going by the clock. For a page that gives no answer. */
  readonly estimatedFrames: number
  /** More than this was captured after listening had ended, by a page that was slow to hear of it. */
  readonly maxFrames: number
  /** Session frame at which the audio that arrived ended. Absent when none did. */
  readonly fromFrame?: number
  readonly listening: { readonly fromMs: number; readonly toMs: number }
}

/** `capturedFrames` counts the whole chunks of the capture, delivered or not. */
export function undeliveredGap(
  { deliveredFrames, estimatedFrames, maxFrames, fromFrame, listening }: UndeliveredAudio,
  capturedFrames = estimatedFrames
): InterpretationGap | undefined {
  const lostMs = Math.round((Math.min(capturedFrames, maxFrames) - deliveredFrames) / FRAMES_PER_MS)
  if (lostMs <= 0) return undefined
  const fromMs =
    fromFrame === undefined
      ? Math.max(listening.fromMs, listening.toMs - lostMs)
      : Math.round(fromFrame / FRAMES_PER_MS)
  return { fromMs, toMs: fromMs + lostMs, reason: 'audio-lost' }
}

/**
 * Maps capture-relative frame counters onto monotonic session frames in O(1) memory,
 * and reports missing audio as `audio-lost` gaps.
 */
export class CaptureTimeline {
  private sessionFrame = 0
  private missingFromMs?: number
  private requireGapThreshold = false
  private captureBaseSessionFrame?: number
  private nextCaptureFrame = 0
  private lastChunk?: { readonly capturedMs: number; readonly frames: number }

  reset(): void {
    this.sessionFrame = 0
    this.missingFromMs = undefined
    this.requireGapThreshold = false
    this.captureBaseSessionFrame = undefined
    this.nextCaptureFrame = 0
  }

  beginListening(sessionElapsedMs: number): void {
    const floorMs = Math.max(Math.round(sessionElapsedMs), Math.round(this.sessionFrame / FRAMES_PER_MS))
    this.sessionFrame = Math.max(this.sessionFrame, floorMs * FRAMES_PER_MS)
    this.missingFromMs = floorMs
    this.requireGapThreshold = true
    this.captureBaseSessionFrame = undefined
    this.nextCaptureFrame = 0
  }

  /** `quietSinceMs` is the session time since when the device had delivered nothing, although silence arrived. */
  markCaptureLost(sessionElapsedMs: number, quietSinceMs = Infinity): void {
    if (this.missingFromMs === undefined) {
      this.missingFromMs =
        this.captureBaseSessionFrame !== undefined
          ? Math.round(Math.min(this.sessionFrame / FRAMES_PER_MS, quietSinceMs))
          : Math.max(Math.round(sessionElapsedMs), Math.round(this.sessionFrame / FRAMES_PER_MS))
    }
    this.requireGapThreshold = false
    this.captureBaseSessionFrame = undefined
    this.nextCaptureFrame = 0
  }

  /** `capturedMs` is the session time at which the chunk was complete, however long it then waited. */
  placeChunk(
    chunkStartFrame: number,
    sampleCount: number,
    capturedMs: number
  ): { readonly startFrame: number; readonly gap?: InterpretationGap } {
    this.lastChunk = { capturedMs, frames: sampleCount }
    return this.place(chunkStartFrame, sampleCount, capturedMs)
  }

  private place(
    chunkStartFrame: number,
    sampleCount: number,
    capturedMs: number
  ): { readonly startFrame: number; readonly gap?: InterpretationGap } {
    if (this.captureBaseSessionFrame === undefined) {
      const chunkMs = sampleCount / FRAMES_PER_MS
      const audioStartMs = Math.max(0, capturedMs - chunkMs)
      const placedFrame = Math.max(this.sessionFrame, Math.round(audioStartMs * FRAMES_PER_MS))
      const placedMs = Math.round(placedFrame / FRAMES_PER_MS)
      const gap = this.buildGap(placedMs, capturedMs)
      this.captureBaseSessionFrame = placedFrame - chunkStartFrame
      this.nextCaptureFrame = chunkStartFrame + sampleCount
      this.sessionFrame = placedFrame + sampleCount
      this.missingFromMs = undefined
      this.requireGapThreshold = false
      return { startFrame: placedFrame, ...(gap && { gap }) }
    }

    if (chunkStartFrame < this.nextCaptureFrame) {
      const startFrame = this.sessionFrame
      this.sessionFrame += sampleCount
      this.nextCaptureFrame = Math.max(this.nextCaptureFrame, chunkStartFrame + sampleCount)
      return { startFrame }
    }

    if (chunkStartFrame > this.nextCaptureFrame) {
      const fromFrame = this.captureBaseSessionFrame + this.nextCaptureFrame
      const toFrame = this.captureBaseSessionFrame + chunkStartFrame
      const fromMs = Math.round(fromFrame / FRAMES_PER_MS)
      const toMs = Math.round(toFrame / FRAMES_PER_MS)
      this.nextCaptureFrame = chunkStartFrame + sampleCount
      this.sessionFrame = toFrame + sampleCount
      return {
        startFrame: toFrame,
        ...(toMs > fromMs && { gap: { fromMs, toMs, reason: 'audio-lost' as const } })
      }
    }

    const startFrame = this.captureBaseSessionFrame + chunkStartFrame
    this.nextCaptureFrame = chunkStartFrame + sampleCount
    this.sessionFrame = startFrame + sampleCount
    return { startFrame }
  }

  /** Returns what is missing for certain, or else what only the page can tell. */
  endListening(sessionElapsedMs: number): {
    readonly gap?: InterpretationGap
    readonly undelivered?: UndeliveredAudio
  } {
    const toMs = Math.max(Math.round(this.sessionFrame / FRAMES_PER_MS), Math.round(sessionElapsedMs))
    const gap = this.buildGap(toMs, toMs)
    const undelivered = gap ? undefined : this.undeliveredAt(sessionElapsedMs, toMs)
    if (gap) this.sessionFrame = Math.max(this.sessionFrame, toMs * FRAMES_PER_MS)
    this.missingFromMs = undefined
    this.requireGapThreshold = false
    this.captureBaseSessionFrame = undefined
    this.nextCaptureFrame = 0
    return { ...(gap && { gap }), ...(undelivered && { undelivered }) }
  }

  private undeliveredAt(sessionElapsedMs: number, toMs: number): UndeliveredAudio | undefined {
    if (this.captureBaseSessionFrame === undefined || !this.lastChunk) {
      if (this.missingFromMs === undefined) return undefined
      const maxFrames = (toMs - this.missingFromMs) * FRAMES_PER_MS
      return { deliveredFrames: 0, estimatedFrames: 0, maxFrames, listening: { fromMs: this.missingFromMs, toMs } }
    }
    const { capturedMs, frames } = this.lastChunk
    const waitingChunks = Math.max(0, Math.floor(((sessionElapsedMs - capturedMs) * FRAMES_PER_MS) / frames))
    const estimatedFrames = this.nextCaptureFrame + waitingChunks * frames
    return {
      deliveredFrames: this.nextCaptureFrame,
      estimatedFrames,
      // Chunks are not finished at even intervals, so the clock can be one behind.
      maxFrames: estimatedFrames + frames,
      fromFrame: this.sessionFrame,
      listening: { fromMs: 0, toMs }
    }
  }

  private buildGap(toMs: number, observedElapsedMs: number): InterpretationGap | undefined {
    if (this.missingFromMs === undefined || toMs <= this.missingFromMs) return undefined
    if (this.requireGapThreshold && observedElapsedMs - this.missingFromMs <= OPEN_GAP_THRESHOLD_MS) {
      return undefined
    }
    return { fromMs: this.missingFromMs, toMs, reason: 'audio-lost' }
  }
}
