declare const AudioWorkletProcessor: { new (): { port: MessagePort } }
declare function registerProcessor(name: string, processor: typeof InterpretationCaptureProcessor): void

const CHUNK_FRAMES = 1_600
const MAX_PENDING_FRAMES = 160_000
const FRAMES_PER_MS = 16
/** Calls are at most tens of milliseconds apart. After 3 s without audio the main process opens a new capture. */
const STANDSTILL_MS = { min: 500, max: 3_000 }

/**
 * Unlimited-duration 16 kHz mono capture worklet for live interpretation.
 * Drops chunks beyond 10 s of unacknowledged audio while advancing `startFrame`
 * so the main process reports exact gaps. `capturedAt` lets it tell waiting from a late start. Time in which the audio
 * engine stood still counts the same way. `stop` is answered with all frames that were captured in whole chunks.
 */
class InterpretationCaptureProcessor extends AudioWorkletProcessor {
  private batch = new Float32Array(CHUNK_FRAMES)
  private size = 0
  private totalFrames = 0
  private pendingFrames = 0
  private stopped = false
  private calledAt?: number

  constructor() {
    super()
    this.port.onmessage = ({ data }: MessageEvent<{ type: 'ack'; frames: number } | { type: 'stop' }>) => {
      if (data.type === 'ack') {
        this.pendingFrames = Math.max(0, this.pendingFrames - data.frames)
      } else if (data.type === 'stop') {
        this.stopped = true
        this.port.postMessage({ type: 'stopped', frames: this.totalFrames })
      }
    }
  }

  process(inputs: Float32Array[][]): boolean {
    if (this.stopped) return false
    const samples = inputs[0]?.[0]
    if (!samples) return true
    this.countStandstill(samples.length)
    for (let i = 0; i < samples.length; i++) {
      this.batch[this.size++] = samples[i]
      if (this.size === CHUNK_FRAMES) this.flushChunk()
    }
    return true
  }

  /** `currentTime` stands still together with the audio engine, so only the computer's clock shows the loss. */
  private countStandstill(frames: number): void {
    const now = Date.now()
    const missingMs = this.calledAt === undefined ? 0 : now - this.calledAt - frames / FRAMES_PER_MS
    this.calledAt = now
    if (missingMs < STANDSTILL_MS.min || missingMs > STANDSTILL_MS.max) return
    this.totalFrames += this.size + Math.round(missingMs * FRAMES_PER_MS)
    this.size = 0
  }

  private flushChunk(): void {
    const frames = this.size
    this.size = 0
    if (this.pendingFrames + frames > MAX_PENDING_FRAMES) {
      this.totalFrames += frames
      return
    }
    const samples = this.batch
    this.batch = new Float32Array(CHUNK_FRAMES)
    this.port.postMessage({ type: 'pcm', startFrame: this.totalFrames, capturedAt: Date.now(), samples }, [
      samples.buffer
    ])
    this.pendingFrames += frames
    this.totalFrames += frames
  }
}

registerProcessor('cherry-interpretation-capture', InterpretationCaptureProcessor)

export {}
