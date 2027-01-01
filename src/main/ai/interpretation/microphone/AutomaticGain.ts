const SAMPLE_RATE = 16_000
const FRAME = SAMPLE_RATE / 100
const db = (power: number) => 10 * Math.log10(power + 1e-12)

/** Causal automatic gain: lifts quiet speech towards one level and never looks ahead, so it runs live. */
export class AutomaticGain {
  private readonly targetDb: number
  private readonly maxGainDb: number
  private gainDb = 0
  private levelDb = -90
  private floorDb = -60
  private rest = new Float32Array(0)

  constructor(targetDb = -23, maxGainDb = 30) {
    this.targetDb = targetDb
    this.maxGainDb = maxGainDb
  }

  /** Works on whole 10 ms frames; any remainder waits for the next chunk. */
  process(input: Float32Array): Float32Array {
    let samples = input
    if (this.rest.length > 0) {
      samples = new Float32Array(this.rest.length + input.length)
      samples.set(this.rest)
      samples.set(input, this.rest.length)
    }
    const whole = samples.length - (samples.length % FRAME)
    const output = new Float32Array(whole)
    for (let start = 0; start < whole; start += FRAME) {
      this.frame(samples.subarray(start, start + FRAME), output, start)
    }
    this.rest = whole === samples.length ? new Float32Array(0) : samples.slice(whole)
    return output
  }

  reset(): void {
    this.gainDb = 0
    this.levelDb = -90
    this.floorDb = -60
    this.rest = new Float32Array(0)
  }

  private frame(frame: Float32Array, output: Float32Array, at: number): void {
    let power = 0
    for (let i = 0; i < FRAME; i++) power += frame[i] * frame[i]
    const frameDb = db(power / FRAME)
    // The floor drops at once and climbs 1 dB per second, so it settles on the room and not on speech.
    this.floorDb = Math.min(Math.max(frameDb, -90), this.floorDb + 0.01)
    if (frameDb > this.floorDb + 8) {
      // Follow louder speech within about 50 ms and quieter speech within about a second.
      this.levelDb += (frameDb - this.levelDb) * (frameDb > this.levelDb ? 0.2 : 0.01)
      const wanted = Math.max(0, Math.min(this.maxGainDb, this.targetDb - this.levelDb))
      this.gainDb = wanted < this.gainDb ? wanted : Math.min(wanted, this.gainDb + 0.4)
    }
    const gain = 10 ** (this.gainDb / 20)
    for (let i = 0; i < FRAME; i++) {
      output[at + i] = Math.max(-1, Math.min(1, Math.tanh(frame[i] * gain * 0.9) / 0.9))
    }
  }
}
