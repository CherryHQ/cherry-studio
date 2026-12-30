import { describe, expect, it } from 'vitest'

import { formatRefDisplayName } from '../refs'

describe('Git ref display names', () => {
  it('preserves namespace-like text within a branch name', () => {
    expect(formatRefDisplayName('refs/heads/refs/remotes/origin/release')).toBe('refs/remotes/origin/release')
  })

  it('strips refs/heads and refs/remotes prefixes in formatRefDisplayName', () => {
    expect(formatRefDisplayName('refs/heads/main')).toBe('main')
    expect(formatRefDisplayName('refs/heads/feat/topic')).toBe('feat/topic')
    expect(formatRefDisplayName('refs/remotes/origin/main')).toBe('origin/main')
    expect(formatRefDisplayName('feat/direct')).toBe('feat/direct')
  })
})
