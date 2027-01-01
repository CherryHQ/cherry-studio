import type { InterpretationGap } from '@shared/ai/interpretation'

const FRAMES_PER_MS = 16
const OPEN_GAP_THRESHOLD_MS = 1_000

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
  /** When the latest chunk was captured, and how long a chunk is. */
  private lastChunk?: { readonly capturedMs: number; readonly lengthMs: number }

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

  /** `quietMs` is the last part of what arrived, in which the device had already stopped delivering. */
  markCaptureLost(sessionElapsedMs: number, quietMs = 0): void {
    if (this.missingFromMs === undefined) {
      this.missingFromMs =
        this.captureBaseSessionFrame !== undefined
          ? Math.max(0, Math.round(this.sessionFrame / FRAMES_PER_MS) - quietMs)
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
    this.lastChunk = { capturedMs, lengthMs: sampleCount / FRAMES_PER_MS }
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

  /** Returns what is missing at the end, including audio that still waits in the window and is refused from now on. */
  endListening(sessionElapsedMs: number): InterpretationGap | undefined {
    if (this.missingFromMs === undefined && this.captureBaseSessionFrame !== undefined && this.lastChunk) {
      // Whole chunks were captured since the latest one. A started chunk was never sent and is not counted.
      const { capturedMs, lengthMs } = this.lastChunk
      const waitingMs = Math.floor((sessionElapsedMs - capturedMs) / lengthMs) * lengthMs
      if (waitingMs > 0) {
        const heardMs = this.sessionFrame / FRAMES_PER_MS
        this.missingFromMs = Math.round(heardMs)
        sessionElapsedMs = heardMs + waitingMs
      }
    }
    const toMs = Math.max(Math.round(this.sessionFrame / FRAMES_PER_MS), Math.round(sessionElapsedMs))
    const gap = this.buildGap(toMs, toMs)
    if (gap) this.sessionFrame = Math.max(this.sessionFrame, toMs * FRAMES_PER_MS)
    this.missingFromMs = undefined
    this.requireGapThreshold = false
    this.captureBaseSessionFrame = undefined
    this.nextCaptureFrame = 0
    return gap
  }

  private buildGap(toMs: number, observedElapsedMs: number): InterpretationGap | undefined {
    if (this.missingFromMs === undefined || toMs <= this.missingFromMs) return undefined
    if (this.requireGapThreshold && observedElapsedMs - this.missingFromMs <= OPEN_GAP_THRESHOLD_MS) {
      return undefined
    }
    return { fromMs: this.missingFromMs, toMs, reason: 'audio-lost' }
  }
}
