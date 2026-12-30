import { describe, expect, it, vi } from 'vitest'

import { type Candidate, COORDINATOR_WAIT_MS, isScheduledCandidateSource, pickNext } from '../coordinatorScheduler'

const wait = COORDINATOR_WAIT_MS
const timer = { ref: 'timer', source: 'schedule', readyAt: 0, order: 1 } satisfies Candidate
const result = { ref: 'result', source: 'user_work', readyAt: 1000, order: 2 } satisfies Candidate

describe('pickNext', () => {
  it('returns null when no input is eligible', () => {
    expect(pickNext([], wait)).toBeNull()
  })

  it('classifies automatic and manual schedule sources as scheduled turns', () => {
    expect(isScheduledCandidateSource('schedule')).toBe(true)
    expect(isScheduledCandidateSource('manual_schedule')).toBe(true)
    expect(isScheduledCandidateSource('user')).toBe(false)
    expect(isScheduledCandidateSource('user_work')).toBe(false)
    expect(isScheduledCandidateSource('scheduled_delivery')).toBe(false)
    expect(isScheduledCandidateSource(undefined)).toBe(false)
  })

  it.each([
    { when: 'before', now: 0 },
    { when: 'past', now: 31000 }
  ])('selects a sole ready scheduled input $when its deadline', ({ now }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(now)
      expect(pickNext([timer], wait)).toBe(timer)
    } finally {
      vi.useRealTimers()
    }
  })

  it('selects recent user work over a schedule with a later deadline', () => {
    expect(pickNext([timer, result], wait)).toBe(result)
  })

  it('gives manual_schedule the P1 user_work allowance against user work and automatic schedules', () => {
    const manual = { ref: 'manual', source: 'manual_schedule', readyAt: 1000, order: 2 } satisfies Candidate
    const laterUserWork = { ref: 'later-work', source: 'user_work', readyAt: 2000, order: 3 } satisfies Candidate
    const earlierAuto = { ref: 'auto', source: 'schedule', readyAt: 0, order: 1 } satisfies Candidate
    const agedAuto = { ref: 'aged-auto', source: 'schedule', readyAt: -25000, order: 0 } satisfies Candidate

    expect(pickNext([laterUserWork, manual], wait)).toBe(manual)
    expect(pickNext([earlierAuto, manual], wait)).toBe(manual)
    expect(pickNext([agedAuto, manual], wait)).toBe(agedAuto)
  })

  it('keeps scheduled children and their returns on the scheduled allowance', () => {
    const child = { ...timer, source: 'scheduled_delivery' as const }
    expect(pickNext([child, result], wait)).toBe(result)
    expect(pickNext([child, { ...result, readyAt: 28_000 }], wait)).toBe(child)
  })

  it('lets an older scheduled input run ahead of newer user work', () => {
    const laterResult = { ...result, readyAt: 28000 }
    expect(pickNext([laterResult, timer], wait)).toBe(timer)
  })

  it('breaks equal background deadlines by enqueue order', () => {
    const tiedResult = { ...result, readyAt: 25000 }
    expect(pickNext([tiedResult, timer], wait)).toBe(timer)
  })

  it('selects direct user input even when a schedule is overdue', () => {
    const user = { ref: 'user', source: 'user', readyAt: 31000, order: 3 } satisfies Candidate
    expect(pickNext([timer, user], wait)).toBe(user)
  })

  it('keeps direct user inputs in submission order', () => {
    const firstUser = { ref: 'first', source: 'user', readyAt: 1000, order: 1 } satisfies Candidate
    const secondUser = { ref: 'second', source: 'user', readyAt: 500, order: 2 } satisfies Candidate
    expect(pickNext([secondUser, firstUser], wait)).toBe(firstUser)
  })

  it('leaves the supplied candidates in their original order', () => {
    const candidates = [timer, result]
    pickNext(candidates, wait)
    expect(candidates.map(({ ref }) => ref)).toEqual(['timer', 'result'])
  })
})
