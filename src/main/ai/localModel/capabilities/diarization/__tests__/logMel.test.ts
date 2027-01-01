import { ParakeetFeatureExtractor } from '@huggingface/transformers'
import { describe, expect, it } from 'vitest'

import { LogMel, MEL_BINS } from '../logMel'

/** A tone that rises through all frequencies, with some noise that is the same in every run. */
const SOUND = Float32Array.from({ length: 16_000 }, (_, i) => {
  const seconds = i / 16_000
  const noise = ((i * 7919) % 997) / 997 - 0.5
  return 0.3 * Math.sin(2 * Math.PI * (100 + 3500 * seconds) * seconds) + 0.02 * noise
})

const rowsOf = (sound: Float32Array, chunk: number) => {
  const mel = new LogMel()
  const rows: number[] = []
  for (let offset = 0; offset < sound.length; offset += chunk)
    rows.push(...mel.push(sound.subarray(offset, offset + chunk)))
  return rows
}

describe('mel spectrum', () => {
  it('has the values the model was trained with', async () => {
    const extractor = new ParakeetFeatureExtractor({
      feature_size: MEL_BINS,
      hop_length: 160,
      n_fft: 512,
      preemphasis: 0.97,
      sampling_rate: 16_000,
      win_length: 400
    })
    const expected = (await extractor._extract_fbank_features(SOUND)).data as Float32Array
    const rows = rowsOf(SOUND, SOUND.length)

    expect(rows.length / MEL_BINS).toBeGreaterThan(95)
    for (const [index, value] of rows.entries()) expect(Math.abs(value - expected[index])).toBeLessThan(0.01)
  })

  it('does not depend on how the sound is cut', () => {
    const whole = rowsOf(SOUND, SOUND.length)
    for (const chunk of [77, 160, 1600]) expect(rowsOf(SOUND, chunk)).toEqual(whole)
  })
})
