import { describe, expect, it } from 'vitest'

import { formatRefDisplayName, toQualifiedLocalRef } from '../groupGitRefs'

describe('Git ref display names', () => {
  it('qualifies local names that look like remote refs', () => {
    expect(toQualifiedLocalRef('refs/remotes/origin/release')).toBe('refs/heads/refs/remotes/origin/release')
  })

  it('strips refs/heads and refs/remotes prefixes in formatRefDisplayName', () => {
    expect(formatRefDisplayName('refs/heads/main')).toBe('main')
    expect(formatRefDisplayName('refs/heads/feat/topic')).toBe('feat/topic')
    expect(formatRefDisplayName('refs/remotes/origin/main')).toBe('origin/main')
    expect(formatRefDisplayName('feat/direct')).toBe('feat/direct')
  })
})
