const RATE = 16_000
const VOWELS = [
  [730, 1090, 2440],
  [270, 2290, 3010],
  [570, 840, 2410],
  [530, 1840, 2480]
]

/** A pulse train through three formant resonators, close enough to speech for the real model. */
export function voice(ms: number): Float32Array {
  const samples = new Float32Array((ms * RATE) / 1000)
  const memory = VOWELS[0].map(() => [0, 0])
  let phase = 0
  let peak = 0
  for (let i = 0; i < samples.length; i++) {
    const time = i / RATE
    phase += (120 + 15 * Math.sin(6 * Math.PI * time)) / RATE
    let value = phase >= 1 ? 1 : 0
    phase %= 1
    VOWELS[Math.floor(time / 0.16) % VOWELS.length].forEach((formant, k) => {
      const [previous, older] = memory[k]
      const radius = Math.exp((-Math.PI * (60 + 30 * k)) / RATE)
      value =
        (1 - radius) * value +
        2 * radius * Math.cos((2 * Math.PI * formant) / RATE) * previous -
        radius * radius * older
      memory[k] = [value, previous]
    })
    samples[i] = value * (0.55 - 0.45 * Math.cos((2 * Math.PI * time) / 0.16))
    peak = Math.max(peak, Math.abs(samples[i]))
  }
  return samples.map((value) => (value / peak) * 0.3)
}

export const silence = (ms: number) => new Float32Array((ms * RATE) / 1000)

/** White noise between plus and minus `peak`, the same on every call. */
export function hiss(ms: number, peak = 0.1): Float32Array {
  let seed = 1
  return silence(ms).map(() => {
    seed = (seed * 48271) % 2147483647
    return (seed / 2147483647 - 0.5) * 2 * peak
  })
}

export function join(...parts: Float32Array[]): Float32Array {
  const joined = new Float32Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0
  for (const part of parts) {
    joined.set(part, offset)
    offset += part.length
  }
  return joined
}
