import { afterEach, describe, expect, it } from 'vitest'

import {
  beginHttpTracePayload,
  beginProviderExchangeAttempt,
  clearHttpTracePayloads,
  findProviderExchangeAttempt,
  finishProviderExchangeAttempt,
  MAX_RETAINED_ATTEMPTS,
  MAX_RETAINED_BYTES,
  parkProviderExchangeAttempt,
  type ProviderExchangeAttempt,
  readFailedHttpTrace
} from '../httpTracePayloads'

const span = { traceId: '0'.repeat(32), spanId: '0'.repeat(16), traceFlags: 1 }

function capture(messageId: string, bodyBytes = 1) {
  const attempt = beginProviderExchangeAttempt('topic', messageId, 1)
  beginHttpTracePayload(attempt, span, 'x'.repeat(bodyBytes))
  return attempt
}

function fail(messageId: string, bodyBytes = 1) {
  const attempt = capture(messageId, bodyBytes)
  finishProviderExchangeAttempt(attempt, true)
  return attempt
}

const isReadable = (attempt: ProviderExchangeAttempt) =>
  readFailedHttpTrace(attempt.topicId, attempt.messageId, attempt.reference) !== undefined

afterEach(clearHttpTracePayloads)

describe('failed HTTP trace payload retention', () => {
  it('evicts the oldest failed attempt beyond the attempt cap', () => {
    const attempts = Array.from({ length: MAX_RETAINED_ATTEMPTS + 1 }, (_, index) => fail(`message-${index}`))

    expect(isReadable(attempts[0])).toBe(false)
    expect(attempts.slice(1).every(isReadable)).toBe(true)
  })

  it('evicts the oldest failed attempts beyond the byte budget', () => {
    const size = Math.floor(MAX_RETAINED_BYTES * 0.4)
    const [oldest, middle, newest] = ['a', 'b', 'c'].map((messageId) => fail(messageId, size))

    expect(isReadable(oldest)).toBe(false)
    expect(isReadable(middle)).toBe(true)
    expect(isReadable(newest)).toBe(true)
  })

  it('trims the oldest exchanges of an oversized attempt and keeps the newest', () => {
    const small = fail('small')
    const size = Math.floor(MAX_RETAINED_BYTES * 0.4)
    const oversized = beginProviderExchangeAttempt('topic', 'oversized', 1)
    for (const marker of ['a', 'b', 'c']) beginHttpTracePayload(oversized, span, marker.repeat(size))
    finishProviderExchangeAttempt(oversized, true)

    const trace = readFailedHttpTrace('topic', 'oversized', oversized.reference)
    expect(trace?.spans.map(({ request }) => (request as { body?: string }).body?.[0])).toEqual(['b', 'c'])
    expect(isReadable(small)).toBe(true)
  })

  it('drops an attempt whose newest exchange alone exceeds the budget', () => {
    const small = fail('small')
    const oversized = fail('oversized', MAX_RETAINED_BYTES + 1)

    expect(isReadable(oversized)).toBe(false)
    expect(isReadable(small)).toBe(true)
  })

  it('orders eviction by failure time rather than start time', () => {
    const longRunning = capture('long-running')
    const others = Array.from({ length: MAX_RETAINED_ATTEMPTS }, (_, index) => fail(`message-${index}`))
    finishProviderExchangeAttempt(longRunning, true)

    expect(isReadable(longRunning)).toBe(true)
    expect(isReadable(others[0])).toBe(false)
  })

  it('counts parked attempts toward the budget', () => {
    const parked = capture('parked')
    parkProviderExchangeAttempt(parked)
    for (let index = 0; index < MAX_RETAINED_ATTEMPTS; index++) fail(`message-${index}`)

    expect(findProviderExchangeAttempt('topic', 'parked')).toBeUndefined()
    expect(parked.state).toBe('released')
  })

  it('never evicts an active attempt', () => {
    const active = capture('active')
    for (let index = 0; index <= MAX_RETAINED_ATTEMPTS; index++) fail(`message-${index}`)

    expect(findProviderExchangeAttempt('topic', 'active')).toBe(active)
    expect(active.exchanges).toHaveLength(1)
  })
})
