import { describe, expect, it } from 'vitest'

import { compareMigrationChains } from '../migrationChain'

const A = { folderMillis: 1, hash: 'a' }
const B = { folderMillis: 2, hash: 'b' }
const C = { folderMillis: 3, hash: 'c' }
const D = { folderMillis: 4, hash: 'd' }
const BPrime = { ...B, hash: 'other' }

describe('compareMigrationChains', () => {
  it.each([
    [[A, B], [A, B], 'in-sync'],
    [[A], [A, B], 'behind'],
    [[A, B, C], [A, B], 'ahead'],
    [[A, BPrime, C], [A, B, C], 'forked'],
    [[A, BPrime, C, D], [A, B, C], 'forked'],
    [[A, BPrime], [A, B, C], 'forked'],
    [[A, { ...B, folderMillis: 5 }], [A, B], 'forked'],
    [[], [A], 'behind'],
    [[], [], 'in-sync'],
    [[A], [], 'ahead']
  ] as const)('compares %j with %j', (applied, bundled, expected) => {
    const before = [applied, bundled].map((chain) => chain.map((entry) => ({ ...entry })))
    expect(compareMigrationChains(applied, bundled)).toBe(expected)
    expect([applied, bundled]).toEqual(before)
  })
})

describe('migration 0042', () => {
  const current = {
    folderMillis: 1795662594367,
    hash: '097f9f78219f81f5b7559a0121dbb3cec79ef63e1fe1931354504b6145991b7a'
  }
  const next = { folderMillis: current.folderMillis + 1, hash: 'next' }

  it.each([
    '9d6f8519588650f63310279138a9733d2ad03c4361c323fc50168f6d199bc9c6',
    'e08d0b24a0baed5af792929261ba48a96c356b444da5f6c794e69ec2434bb905'
  ])('accepts earlier revision %s only on upgrade', (hash) => {
    const earlier = { ...current, hash }
    expect(compareMigrationChains([earlier], [current])).toBe('in-sync')
    expect(compareMigrationChains([earlier], [current, next])).toBe('behind')
    expect(compareMigrationChains([earlier, next], [current])).toBe('ahead')
    expect(compareMigrationChains([current], [earlier])).toBe('forked')
    expect(compareMigrationChains([earlier], [{ ...current, folderMillis: next.folderMillis }])).toBe('forked')
    expect(compareMigrationChains([{ ...next, hash }], [{ ...next, hash: current.hash }])).toBe('forked')
  })

  it('rejects unknown revisions', () => {
    const unknown = { ...current, hash: 'f'.repeat(64) }
    expect(compareMigrationChains([unknown], [current])).toBe('forked')
    expect(compareMigrationChains([current], [unknown])).toBe('forked')
  })
})
