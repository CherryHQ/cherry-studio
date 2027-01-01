import { describe, expect, it } from 'vitest'

import { ReadingQueue, type WaitingSentence } from '../ReadingQueue'

const sentence = (segmentId: string, startMs: number, finishedAt: number): WaitingSentence => ({
  segmentId,
  startMs,
  finishedAt,
  language: 'en',
  text: segmentId
})

function queued(...sentences: WaitingSentence[]) {
  const queue = new ReadingQueue()
  for (const waiting of sentences) queue.add(waiting)
  return queue
}

/** Everything that is read if each sentence takes no time. */
function drain(queue: ReadingQueue, now: number) {
  const read: string[] = []
  for (let next = queue.next(now, true); next; next = queue.next(now, true)) {
    const { sentence } = next
    read.push(sentence.segmentId)
    queue.keep((waiting) => waiting !== sentence)
  }
  return read
}

describe('ReadingQueue', () => {
  it('reads in the order in which people began to speak, also when an earlier sentence is finished later', () => {
    const queue = queued(sentence('second', 2_000, 100), sentence('third', 3_000, 200), sentence('first', 1_000, 300))
    expect(drain(queue, 400)).toEqual(['first', 'second', 'third'])
  })

  it('speeds up evenly with the oldest sentence that waits, and never beyond a quarter', () => {
    // The oldest is not the next one here: it began later but was finished first.
    const queue = queued(sentence('late', 2_000, 0), sentence('early', 1_000, 1_500))
    const speedUpAt = (now: number) => queue.next(now, true)?.speedUp
    expect(speedUpAt(2_000)).toBeCloseTo(1.125)
    expect(speedUpAt(4_000)).toBeCloseTo(1.25)
    expect(speedUpAt(8_000)).toBeCloseTo(1.25)
  })

  it('goes on with the newest sentence once one has waited for more than eight seconds', () => {
    const sentences = [sentence('a', 0, 0), sentence('b', 1_000, 5_000), sentence('c', 2_000, 7_000)]
    expect(drain(queued(...sentences), 8_000)).toEqual(['a', 'b', 'c'])
    expect(drain(queued(...sentences), 8_001)).toEqual(['c'])
  })

  it('keeps a sentence that waited long when nothing newer exists', () => {
    expect(drain(queued(sentence('only', 0, 0)), 60_000)).toEqual(['only'])
  })
})
