const FFT = 512
const WINDOW = 400
const HOP = 160
const SAMPLE_RATE = 16_000
const PREEMPHASIS = 0.97
const LOG_OFFSET = 2 ** -24
export const MEL_BINS = 128

/** Slaney's scale: linear up to 1000 Hz, logarithmic above. */
const LINEAR_MELS = 15
const LOG_STEP = Math.log(6.4) / 27
const toMel = (hz: number) => (hz < 1000 ? (hz * 3) / 200 : LINEAR_MELS + Math.log(hz / 1000) / LOG_STEP)
const toHz = (mel: number) => (mel < LINEAR_MELS ? (mel * 200) / 3 : 1000 * Math.exp((mel - LINEAR_MELS) * LOG_STEP))

const HANN = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WINDOW - 1)))
const COS = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / FFT))
const SIN = Float64Array.from({ length: FFT / 2 }, (_, i) => -Math.sin((2 * Math.PI * i) / FFT))

/** Each filter is a triangle over neighbouring frequencies, with the same area. */
const FILTERS = (() => {
  const highest = toMel(SAMPLE_RATE / 2)
  const edges = Array.from({ length: MEL_BINS + 2 }, (_, i) => toHz((highest * i) / (MEL_BINS + 1)))
  return Array.from({ length: MEL_BINS }, (_, bin) => {
    const [low, peak, high] = edges.slice(bin, bin + 3)
    const weights: { at: number; weight: number }[] = []
    for (let at = 0; at <= FFT / 2; at++) {
      const hz = (at * SAMPLE_RATE) / FFT
      const weight = Math.min((hz - low) / (peak - low), (high - hz) / (high - peak))
      if (weight > 0) weights.push({ at, weight: (weight * 2) / (high - low) })
    }
    return weights
  })
})()

/** Turns `re` and `im` into their Fourier transform. */
function transform(re: Float64Array, im: Float64Array): void {
  for (let i = 1, j = 0; i < FFT; i++) {
    let bit = FFT >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) [re[i], re[j], im[i], im[j]] = [re[j], re[i], im[j], im[i]]
  }
  for (let size = 2; size <= FFT; size *= 2) {
    for (let start = 0; start < FFT; start += size) {
      for (let k = 0; k < size / 2; k++) {
        const [a, b, turn] = [start + k, start + k + size / 2, (k * FFT) / size]
        const real = re[b] * COS[turn] - im[b] * SIN[turn]
        const imaginary = re[b] * SIN[turn] + im[b] * COS[turn]
        re[b] = re[a] - real
        im[b] = im[a] - imaginary
        re[a] += real
        im[a] += imaginary
      }
    }
  }
}

/** Mel spectrum of a stream, one row every 10 ms. Each window is centred on its row, so rows come 12.5 ms late. */
export class LogMel {
  /** Emphasised samples from `offset` on. Before the stream there is silence. */
  private samples = new Float64Array(WINDOW / 2)
  private offset = -WINDOW / 2
  private last = 0
  private rows = 0

  /** Returns the rows that became complete, one after another. */
  push(audio: Float32Array): Float32Array {
    const joined = new Float64Array(this.samples.length + audio.length)
    joined.set(this.samples)
    for (let i = 0; i < audio.length; i++) {
      joined[this.samples.length + i] = audio[i] - PREEMPHASIS * this.last
      this.last = audio[i]
    }
    const complete = Math.max(0, Math.floor((this.offset + joined.length - WINDOW / 2) / HOP) + 1 - this.rows)
    const result = new Float32Array(complete * MEL_BINS)
    for (let row = 0; row < complete; row++) {
      const start = (this.rows + row) * HOP - WINDOW / 2 - this.offset
      this.write(joined.subarray(start, start + WINDOW), result.subarray(row * MEL_BINS, (row + 1) * MEL_BINS))
    }
    this.rows += complete
    const used = this.rows * HOP - WINDOW / 2 - this.offset
    this.samples = joined.slice(used)
    this.offset += used
    return result
  }

  private write(window: Float64Array, row: Float32Array): void {
    const re = new Float64Array(FFT)
    const im = new Float64Array(FFT)
    for (let i = 0; i < WINDOW; i++) re[i] = window[i] * HANN[i]
    transform(re, im)
    FILTERS.forEach((weights, bin) => {
      let energy = 0
      for (const { at, weight } of weights) energy += weight * (re[at] * re[at] + im[at] * im[at])
      row[bin] = Math.log(energy + LOG_OFFSET)
    })
  }
}
