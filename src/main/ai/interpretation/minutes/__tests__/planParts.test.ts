import { sum } from 'es-toolkit'
import { describe, expect, it } from 'vitest'

import { prepareMeeting } from '../meeting'
import { halve, planParts } from '../planParts'
import { museumMeeting } from './sampleMeetings'
import { shortTranscript } from './standInModel'

const { sentences } = prepareMeeting(museumMeeting('en').transcript)
const sizes = sentences.map(({ text }) => text.length)

describe('planParts', () => {
  it('keeps a meeting that fits in one part', () => {
    expect(planParts(sentences, sizes, sum(sizes))).toEqual([{ context: 0, start: 0, end: sentences.length }])
  })

  it.each([30_000, 12_000, 4_000])('covers the meeting once, in parts within a limit of %i', (limit) => {
    const parts = planParts(sentences, sizes, limit)
    expect(parts.length).toBeGreaterThan(1)
    expect(parts.length).toBeLessThanOrEqual(Math.ceil(sum(sizes) / limit) * 2)
    expect(parts.flatMap(({ start, end }) => sentences.slice(start, end))).toEqual(sentences)
    for (const { context, start, end } of parts) {
      expect(sum(sizes.slice(context, end))).toBeLessThanOrEqual(limit)
      expect(start - context).toBe(start ? 4 : 0)
    }
  })

  it('cuts at the longest pause near the limit', () => {
    // Every topic of the sample has 100 sentences and follows a longer pause.
    const starts = planParts(sentences, sizes, 20_000).map(({ start }) => start)
    expect(starts.filter((start) => start % 100)).toEqual([])
  })

  it('never splits a sentence', () => {
    const { sentences: two } = prepareMeeting(shortTranscript(['A very long sentence', 'Short']))
    const parts = planParts(two, [1_000, 5], 10)
    expect(parts.map(({ start, end }) => [start, end])).toEqual([
      [0, 1],
      [1, 2]
    ])
    expect(halve(two, [1_000, 5], parts[0], 10)).toBeUndefined()
  })

  it('leaves out an earlier sentence when it crowds out the next part', () => {
    const { sentences: pair } = prepareMeeting(shortTranscript(['An earlier sentence', 'A later sentence']))
    expect(planParts(pair, [96, 8], 100)).toEqual([
      { context: 0, start: 0, end: 1 },
      { context: 1, start: 1, end: 2 }
    ])
  })
})
