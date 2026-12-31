import { describe, expect, it } from 'vitest'

import { AutomaticGain } from '../AutomaticGain'

function sine(amplitude: number, length: number, frequencyHz = 440, sampleRate = 16_000): Float32Array {
  const out = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate)
  }
  return out
}

function rms(samples: Float32Array): number {
  let sumSq = 0
  for (let i = 0; i < samples.length; i++) sumSq += samples[i] * samples[i]
  return Math.sqrt(sumSq / samples.length)
}

describe('AutomaticGain', () => {
  it('lifts quiet speech towards target level after a quiet room floor', () => {
    const gain = new AutomaticGain()
    // Establish a low room noise floor (~ -60 dB) before speech starts.
    gain.process(sine(0.001, 16_000))
    const quietSpeech = sine(0.008, 16_000)
    const processed = gain.process(quietSpeech)
    const tail = processed.subarray(processed.length - 3_200)
    const inputTail = quietSpeech.subarray(quietSpeech.length - 3_200)

    expect(rms(tail)).toBeGreaterThan(rms(inputTail) * 4)
    expect(tail.every((sample) => Number.isFinite(sample) && Math.abs(sample) <= 1)).toBe(true)
  })

  it('reduces gain immediately and clamps loud speech without clipping above full scale', () => {
    const gain = new AutomaticGain()
    gain.process(sine(0.001, 16_000))
    // Drive gain upward with quiet speech first.
    gain.process(sine(0.008, 16_000))

    const loud = sine(0.8, 1_600)
    const processed = gain.process(loud)
    expect(processed.every((sample) => Number.isFinite(sample) && Math.abs(sample) <= 1)).toBe(true)

    const steady = gain.process(sine(0.8, 3_200))
    expect(rms(steady.subarray(1_600))).toBeLessThan(0.75)
  })

  it('leaves steady room noise unamplified', () => {
    const gain = new AutomaticGain()
    const noise = sine(0.001, 16_000)
    const processed = gain.process(noise)
    expect(rms(processed)).toBeCloseTo(rms(noise), 4)
  })

  it('handles unaligned chunk sizes and restores initial state on reset', () => {
    const gain = new AutomaticGain()
    const first = gain.process(sine(0.001, 100))
    expect(first).toHaveLength(0)

    const second = gain.process(sine(0.001, 100))
    expect(second).toHaveLength(160)

    gain.process(sine(0.008, 16_000))
    gain.reset()
    const afterReset = gain.process(sine(0.001, 1_600))
    expect(rms(afterReset)).toBeCloseTo(rms(sine(0.001, 1_600)), 4)
  })
})
