import { describe, expect, it } from 'vitest'

import { DEFAULT_REDACTION_SETTINGS } from '@shared/data/types/redaction'

import { redactTextWithSession, SessionMapperRegistry } from '../sessionMapper'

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

    expect(second.hits.map((hit) => hit.original)).toEqual(['bob@example.com', 'alice@example.com'])
    expect(otherSession.hits.map((hit) => hit.original)).toEqual(['bob@example.com'])
  })

  it('evicts cold values from an active session without reassigning their tokens', () => {
    const mapper = new SessionMapperRegistry().getOrCreate('busy')
    const redact = (email: string) => redactTextWithSession(email, DEFAULT_REDACTION_SETTINGS, mapper).redactedText
    expect(redact('old@example.test')).toBe('[CS_EMAIL_1]')
    expect(redact('active@example.test')).toBe('[CS_EMAIL_2]')
    for (let i = 0; i < 5000; i++) {
      redact(`user${i}@example.test`)
      if (i === 2500) redact('active@example.test')
    }
    expect(redact('active@example.test')).toBe('[CS_EMAIL_2]')
    expect(redact('old@example.test')).toBe('[CS_EMAIL_5003]')
    expect(redact('active@example.test and [CS_EMAIL_2]')).toBe('[CS_EMAIL_5004] and [CS_EMAIL_2]')
  })

  it('evicts oldest sessions once maxSessions is exceeded', () => {
    const registry = new SessionMapperRegistry(2, 60_000)
    const first = registry.getOrCreate('s1', 100)
    redactTextWithSession('alice@example.com', DEFAULT_REDACTION_SETTINGS, first)
    registry.getOrCreate('s2', 110)
    registry.getOrCreate('s3', 120)

    const recreated = registry.getOrCreate('s1', 130)
    expect(redactTextWithSession('bob@example.com', DEFAULT_REDACTION_SETTINGS, recreated).redactedText).toBe(
      '[CS_EMAIL_1]'
    )
  })
})
