import { describe, expect, it } from 'vitest'

import { VoiceTurns } from '../VoiceTurns'
import { ANNA, BEN } from './voiceStreamFake'

const CLARA = 4

/** Reports each turn for voices that speak for the given milliseconds, in pieces like those of the model. */
function turnsOf(...heard: [voices: number, ms: number][]) {
  const rows = heard.flatMap(([voices, ms]) => Array<number>(ms / 10).fill(voices))
  const turns = new VoiceTurns()
  const found: number[] = []
  for (let row = 0; row < rows.length; row += 72)
    found.push(...turns.add(row * 10, Uint8Array.from(rows.slice(row, row + 72))))
  return found
}

describe('noticing that someone else speaks', () => {
  it('says where a turn began, and nothing about the first speaker', () => {
    expect(turnsOf([0, 500], [ANNA, 3_000], [0, 300], [BEN, 2_000], [ANNA, 700])).toEqual([3_800, 5_800])
  })

  it('does not take an interjection for a turn', () => {
    expect(turnsOf([ANNA, 2_000], [BEN, 400], [ANNA, 2_000], [BEN, 400], [ANNA, 1_000])).toEqual([])
  })

  it('waits until a voice is alone when two people speak at once', () => {
    expect(turnsOf([ANNA, 2_000], [ANNA | BEN, 1_000], [BEN, 1_000])).toEqual([3_000])
    expect(turnsOf([ANNA, 2_000], [ANNA | BEN, 3_000], [ANNA, 1_000])).toEqual([])
  })

  it('keeps the beginning of a turn although the first speaker still says a word', () => {
    expect(turnsOf([ANNA, 2_000], [BEN, 400], [ANNA | BEN, 200], [BEN, 400])).toEqual([2_000])
  })

  it('tells a third person from the second', () => {
    expect(turnsOf([ANNA, 2_000], [BEN, 300], [CLARA, 1_000])).toEqual([2_300])
  })
})
