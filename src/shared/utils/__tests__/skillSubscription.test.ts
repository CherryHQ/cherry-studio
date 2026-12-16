import { describe, expect, it } from 'vitest'

import { normalizeSubscriptionUrl, skillInstallIdentity } from '../skillSubscription'

describe('skillSubscription utilities', () => {
  it('normalizes GitHub owner/repo shorthand alongside full HTTP/HTTPS URLs', () => {
    expect(normalizeSubscriptionUrl('anthropics/claude-plugins-official')).toBe(
      'https://github.com/anthropics/claude-plugins-official'
    )
    expect(normalizeSubscriptionUrl('  owner/repo.git  ')).toBe('https://github.com/owner/repo')
    expect(normalizeSubscriptionUrl('https://www.github.com/owner/repo.git/')).toBe('https://github.com/owner/repo')
    expect(normalizeSubscriptionUrl('https://example.com/marketplace.json#section')).toBe(
      'https://example.com/marketplace.json'
    )
  })

  it('rejects traversal shorthands, embedded credentials, and unsupported schemes', () => {
    expect(normalizeSubscriptionUrl('../secret')).toBeNull()
    expect(normalizeSubscriptionUrl('./local')).toBeNull()
    expect(normalizeSubscriptionUrl('https://user:pass@github.com/owner/repo')).toBeNull()
    expect(normalizeSubscriptionUrl('ftp://example.com/feed.json')).toBeNull()
  })

  it('derives deterministic identities for skill files and marketplace directory URLs', () => {
    expect(skillInstallIdentity('https://github.com/Owner/Repo/blob/main/skills/writer/SKILL.md')).toBe(
      'github/owner/repo/unresolved/main/skills/writer'
    )
    expect(skillInstallIdentity('https://github.com/owner/repo/tree/main/plugins/foo')).toBe(
      'https://github.com/owner/repo/tree/main/plugins/foo'
    )
  })
})
