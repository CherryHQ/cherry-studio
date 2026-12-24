import { describe, expect, it } from 'vitest'

import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

import { redactTextWithSession, restoreTextWithSession, SessionMapperRegistry } from '../sessionMapper'

describe('sessionMapper', () => {
  it('reuses placeholders within one session and isolates separate sessions', () => {
    const registry = new SessionMapperRegistry(10, 60_000)
    const sessionA = registry.getOrCreate('topic-a')
    const sessionB = registry.getOrCreate('topic-b')

    const first = redactTextWithSession('alice@example.com and alice@example.com', DEFAULT_REDACTION_SETTINGS, sessionA)
    const second = redactTextWithSession('bob@example.com and alice@example.com', DEFAULT_REDACTION_SETTINGS, sessionA)
    const otherSession = redactTextWithSession('bob@example.com', DEFAULT_REDACTION_SETTINGS, sessionB)

    expect(first.redactedText).toBe('[CS_EMAIL_1] and [CS_EMAIL_1]')
    expect(first.hits[0].occurrences).toBe(2)
    expect(second.redactedText).toBe('[CS_EMAIL_2] and [CS_EMAIL_1]')
    expect(otherSession.redactedText).toBe('[CS_EMAIL_1]')

    const restoredA = restoreTextWithSession('Reply to [CS_EMAIL_1] and [CS_EMAIL_2]', sessionA)
    const restoredB = restoreTextWithSession('Reply to [CS_EMAIL_1]', sessionB)
    expect(restoredA.restoredText).toBe('Reply to alice@example.com and bob@example.com')
    expect(restoredA.restoredCount).toBe(2)
    expect(restoredB.restoredText).toBe('Reply to bob@example.com')
  })

  it('evicts oldest sessions once maxSessions is exceeded', () => {
    const registry = new SessionMapperRegistry(2, 60_000)
    const first = registry.getOrCreate('s1', 100)
    first.getOrCreatePlaceholder('alice@example.com', 'email')
    registry.getOrCreate('s2', 110)
    registry.getOrCreate('s3', 120)

    const recreated = registry.getOrCreate('s1', 130)
    expect(recreated).not.toBe(first)
    expect(recreated.size).toBe(0)
  })
})
