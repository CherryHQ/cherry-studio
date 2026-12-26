import { describe, expect, test } from 'vitest'

import { checkJournal } from '../db/check-migration-journal'

const T0 = Date.UTC(2026, 11, 17, 19, 36)
const MINUTE = 60_000

function journal(whens: number[], idx = (i: number) => i) {
  return whens.map((when, i) => ({ idx: idx(i), when, tag: `${String(i).padStart(4, '0')}_migration_${i}` }))
}

describe('checkJournal', () => {
  test('accepts a journal whose timestamps strictly increase', () => {
    expect(checkJournal(journal([T0, T0 + MINUTE, T0 + 2 * MINUTE]), T0 + 3 * MINUTE)).toEqual([])
  })

  test('rejects an entry stamped before its predecessor', () => {
    const [error] = checkJournal(journal([T0, T0 + 2 * MINUTE, T0 + MINUTE]))

    expect(error).toContain('0002_migration_2 is stamped 2026-12-17T19:37:00.000Z, not after 0001_migration_1')
    expect(error).toContain('skip')
  })

  test('rejects two entries sharing a timestamp', () => {
    expect(checkJournal(journal([T0, T0]))).toHaveLength(1)
  })

  test('rejects an entry without an integer timestamp or idx', () => {
    const entries = [
      { idx: 0, when: 1_000, tag: '0000_a' },
      { idx: 1, when: undefined as unknown as number, tag: '0001_b' }
    ]
    const errors = checkJournal(entries)
    expect(errors).toEqual([`entries[1] (0001_b) needs an integer idx and when; got 1 and undefined`])
  })

  test('rejects a gap in idx', () => {
    expect(checkJournal(journal([T0, T0 + MINUTE], (i) => i * 2))).toEqual(['entries[1] has idx 2; expected 1'])
  })

  test('flags a future stamp only when asked and only beyond the tolerance', () => {
    const entries = journal([T0, T0 + 48 * 60 * MINUTE])

    expect(checkJournal(entries)).toEqual([])
    expect(checkJournal(entries, T0 + 24 * 60 * MINUTE)).toEqual([])
    expect(checkJournal(entries, T0 + 25 * 60 * MINUTE)).toEqual([])
    const [error] = checkJournal(entries, T0 + MINUTE)
    expect(error).toContain('0001_migration_1 is stamped 2026-12-19T19:36:00.000Z, more than 24h ahead of now')
  })
})
