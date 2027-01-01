import { describe, expect, it } from 'vitest'

import { SourceMixer } from '../SourceMixer'

const chunk = (startFrame: number, value: number, length = 1_600) => ({
  startFrame,
  samples: new Float32Array(length).fill(value)
})

describe('SourceMixer', () => {
  it('adds two sources at the same session time, however their chunks are cut', () => {
    const mixer = new SourceMixer()
    mixer.push('microphone', chunk(0, 0.1))
    mixer.push('system', chunk(800, 0.2))
    const { chunk: mixed } = mixer.push('microphone', chunk(1_600, 0.1))

    // Until 1,600 the first two calls have delivered everything; now both reach 2,400.
    expect(mixed?.startFrame).toBe(1_600)
    expect(mixed?.samples).toHaveLength(800)
    expect(mixed?.samples[0]).toBeCloseTo(0.3, 1)
  })

  it('hears a source that begins after the mix has already moved on', () => {
    const mixer = new SourceMixer()
    const mixed: number[] = []
    for (let i = 0; i < 10; i++) {
      for (const [source, value] of [
        ['microphone', 0.1],
        ['system', 0.2]
      ] as const) {
        const { chunk: next } = mixer.push(source, chunk(i * 1_600, value))
        if (next) mixed.push(Math.round(next.samples[0] * 10) / 10)
      }
    }
    // Only its very first piece is missing, which is no more than a start always costs.
    expect(mixed).toEqual([0.1, ...Array(9).fill(0.3)])
    expect(mixer.release('system')).toBeUndefined()
  })

  it('names what came too late also when the source never catches up', () => {
    const mixer = new SourceMixer()
    for (let i = 0; i <= 40; i++) mixer.push('microphone', chunk(i * 1_600, 0.1))
    for (let i = 0; i < 10; i++) expect(mixer.push('system', chunk(i * 1_600, 0.2))).toEqual({})
    expect(mixer.release('system')).toEqual({ fromFrame: 0, toFrame: 16_000 })
    expect(mixer.release('system')).toBeUndefined()
  })

  it('waits a second for a source that is behind, then goes on and names what came too late', () => {
    const mixer = new SourceMixer()
    mixer.push('microphone', chunk(0, 0.1))
    mixer.push('system', chunk(0, 0.2))
    const delivered: Array<number | undefined> = []
    for (let i = 1; i <= 20; i++) delivered.push(mixer.push('system', chunk(i * 1_600, 0.2)).chunk?.startFrame)
    expect(delivered.slice(0, 10)).toEqual(Array(10).fill(undefined))
    expect(delivered[10]).toBe(1_600)
    expect(delivered.at(-1)).toBe(20 * 1_600)

    for (let i = 1; i <= 20; i++) expect(mixer.push('microphone', chunk(i * 1_600, 0.1))).toEqual({})
    expect(mixer.push('microphone', chunk(21 * 1_600, 0.1)).late).toEqual({ fromFrame: 1_600, toFrame: 21 * 1_600 })
  })

  it('goes on at once without a source that was released', () => {
    const mixer = new SourceMixer()
    mixer.push('microphone', chunk(0, 0.1))
    mixer.push('system', chunk(0, 0.2))
    mixer.release('microphone')
    const { chunk: alone } = mixer.push('system', chunk(1_600, 0.9))
    expect(alone).toEqual(chunk(1_600, 0.9))
  })

  it('never delivers the same time twice, and stays within full scale when both are loud', () => {
    const mixer = new SourceMixer()
    let next = 0
    for (let i = 0; i < 50; i++) {
      for (const source of ['microphone', 'system'] as const) {
        const { chunk: mixed } = mixer.push(source, chunk(i * 1_600 + (source === 'system' ? 333 : 0), 0.95))
        if (!mixed) continue
        expect(mixed.startFrame).toBe(next)
        next += mixed.samples.length
        expect(Math.max(...mixed.samples)).toBeLessThanOrEqual(1)
      }
    }
    expect(next).toBeGreaterThan(48 * 1_600)
  })
})
