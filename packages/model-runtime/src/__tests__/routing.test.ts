import { describe, expect, it } from 'vitest'

import { ENDPOINT_TYPE } from '@cherrystudio/provider-registry'

import {
  classifyCooldownFailure,
  createRotateStrategy,
  executeBufferedStreamSequence,
  executeCandidateSequence,
  executeStreamWithFailover,
  executeValueWithFailover,
  InMemoryAffinityStore,
  InMemoryCooldownStore,
  isAffinityWarm,
  orderPlanCandidates,
  orderStrategy,
  parseRetryAfterMs,
  resolveVendorCacheColdMs,
  type RouteCandidate,
  type RoutingPlan,
  type Seat,
  smartStrategy,
  usageStrategy
} from '../routing'

function makeCandidate(
  id: string,
  overrides: Partial<Pick<RouteCandidate, 'used' | 'tokens' | 'weight' | 'resetAtMs'>> = {}
): RouteCandidate {
  return {
    seatKey: `seat-${id}`,
    credentialRef: `cred-${id}`,
    provider: {
      id,
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
          baseUrl: `https://${id}.example.test/v1`,
          adapterFamily: 'openai-compatible'
        }
      }
    },
    model: {
      id: `${id}::${id}-model`,
      apiModelId: `${id}-model`,
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    },
    ...overrides
  }
}

function makeSeat(key: string, overrides: Partial<Seat> = {}): Seat {
  return { key, resting: false, spent: false, ...overrides }
}

describe('Routing strategies', () => {
  it('orderStrategy preserves candidate declaration order while pushing resting/spent seats back', () => {
    const seats = [makeSeat('a', { resting: true }), makeSeat('b'), makeSeat('c', { spent: true }), makeSeat('d')]
    expect(orderStrategy.order('pool-1', seats)).toEqual([1, 3, 0, 2])
  })

  it('createRotateStrategy rotates the starting seat across calls per poolId', () => {
    const rotate = createRotateStrategy()
    const seats = [makeSeat('a'), makeSeat('b'), makeSeat('c')]
    expect(rotate.order('pool-1', seats)).toEqual([0, 1, 2])
    expect(rotate.order('pool-1', seats)).toEqual([1, 2, 0])
    expect(rotate.order('pool-1', seats)).toEqual([2, 0, 1])
  })

  it('usageStrategy orders by lowest recent token usage first', () => {
    const seats = [makeSeat('a', { tokens: 8000 }), makeSeat('b', { tokens: 1200 }), makeSeat('c', { tokens: 4500 })]
    expect(usageStrategy.order('pool-1', seats)).toEqual([1, 2, 0])
  })

  it('smartStrategy prefers healthy seats under 90% used, draining soonest-resetting allowances first', () => {
    const seats = [
      makeSeat('a', { used: 95, resetAtMs: [1000] }),
      makeSeat('b', { used: 40, resetAtMs: [5000] }),
      makeSeat('c', { used: 20, resetAtMs: [2000] })
    ]
    expect(smartStrategy.order('pool-1', seats)).toEqual([2, 1, 0])
  })

  it('orderPlanCandidates pushes cooled candidates back and promotes warm affinity sticky seat', () => {
    const cooldown = new InMemoryCooldownStore()
    const affinity = new InMemoryAffinityStore()
    const c1 = makeCandidate('a')
    const c2 = makeCandidate('b')
    const c3 = makeCandidate('c')

    cooldown.markFailure('seat-a', 'rate_limit', 1000, 5_000)
    affinity.set('conv-1', {
      mode: 'auto',
      lastSeatKey: 'seat-c',
      updatedAtMs: 1500,
      cacheReadTokens: 2048,
      vendorHint: 'anthropic'
    })

    const plan: RoutingPlan = {
      poolId: 'chat',
      strategy: orderStrategy,
      candidates: [c1, c2, c3],
      affinity: { conversationId: 'conv-1', mode: 'auto' }
    }

    const ordered = orderPlanCandidates(plan, { cooldownStore: cooldown, affinityStore: affinity, nowMs: 2000 })
    expect(ordered.map((c) => c.provider.id)).toEqual(['c', 'b', 'a'])
  })
})

describe('Cooldown classification', () => {
  it('cools down on 429, 5xx, 402, timeout, and unexecuted network errors', () => {
    expect(classifyCooldownFailure({ statusCode: 429 })?.kind).toBe('rate_limit')
    expect(classifyCooldownFailure({ statusCode: 503 })?.kind).toBe('server_error')
    expect(classifyCooldownFailure({ statusCode: 402 })?.kind).toBe('quota')
    expect(classifyCooldownFailure(new Error('ETIMEDOUT while connecting'))?.kind).toBe('timeout')
    expect(classifyCooldownFailure(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))?.kind).toBe(
      'server_error'
    )
  })

  it('respects Retry-After headers in seconds and HTTP-date formats (case-insensitive)', () => {
    expect(parseRetryAfterMs({ 'Retry-After': '12' }, 1000)).toBe(12_000)
    const futureDate = new Date(60_000).toUTCString()
    expect(parseRetryAfterMs({ 'retry-after': futureDate }, 10_000)).toBe(50_000)
  })

  it('NEVER cools down on 400, 401, 403, or AbortError', () => {
    expect(classifyCooldownFailure({ statusCode: 400 })).toBeUndefined()
    expect(classifyCooldownFailure({ statusCode: 401 })).toBeUndefined()
    expect(classifyCooldownFailure({ statusCode: 403 })).toBeUndefined()
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    expect(classifyCooldownFailure(abortErr)).toBeUndefined()
  })
})

describe('AffinityStore', () => {
  it('supports withinTurn pinning and vendor-specific cold thresholds (1h for Codex/DeepSeek)', () => {
    expect(resolveVendorCacheColdMs('openai-codex')).toBe(60 * 60 * 1000)
    expect(resolveVendorCacheColdMs('deepseek')).toBe(60 * 60 * 1000)
    expect(resolveVendorCacheColdMs('anthropic')).toBe(5 * 60 * 1000)

    const store = new InMemoryAffinityStore()
    store.set('turn-1', {
      mode: 'auto',
      lastSeatKey: 'seat-a',
      updatedAtMs: 1000,
      vendorHint: 'deepseek'
    })
    const record = store.get('turn-1')!
    expect(isAffinityWarm(record, { nowMs: 1000 + 30 * 60 * 1000 })).toBe(true)
    expect(isAffinityWarm(record, { nowMs: 1000 + 61 * 60 * 1000 })).toBe(false)
    expect(isAffinityWarm(record, { nowMs: 1000 + 999_999_999, withinTurn: true })).toBe(true)
  })
})

describe('Pre-first-byte streaming failover', () => {
  it('switches candidate on pre-first-content error with isolated onTry and cools down failing seat', async () => {
    const cooldown = new InMemoryCooldownStore()
    const affinity = new InMemoryAffinityStore()
    const plan: RoutingPlan = {
      poolId: 'chat',
      strategy: orderStrategy,
      candidates: [makeCandidate('primary'), makeCandidate('backup')],
      affinity: { conversationId: 'session-1', mode: 'auto' }
    }

    const tried: string[] = []
    const onTryCalls: Array<{ seatKey: string; attempt: number }> = []

    const failover = await executeStreamWithFailover<string[], { type: 'text' | 'meta'; text?: string }>({
      plan,
      payload: ['hello'],
      isContentPart: (p) => p.type === 'text' && Boolean(p.text),
      options: { cooldownStore: cooldown, affinityStore: affinity, now: () => 5000 },
      hooks: {
        onTry: (payload, target) => {
          onTryCalls.push({ seatKey: target.seatKey, attempt: target.attemptIndex })
          return [...payload, `tag-${target.route.providerId}`]
        }
      },
      invoke: async (candidate, _route, payload) => {
        tried.push(`${candidate.provider.id}:${payload.join(',')}`)
        if (candidate.provider.id === 'primary') {
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'meta' }
              throw Object.assign(new Error('rate limited'), { statusCode: 429 })
            }
          }
        }
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text', text: 'ok-from-backup' }
          }
        }
      }
    })

    const parts: Array<{ type: string; text?: string }> = []
    for await (const part of failover.stream) {
      parts.push(part)
    }

    expect(parts).toEqual([{ type: 'text', text: 'ok-from-backup' }])
    expect(tried).toEqual(['primary:hello,tag-primary', 'backup:hello,tag-backup'])
    expect(onTryCalls).toEqual([
      { seatKey: 'seat-primary', attempt: 0 },
      { seatKey: 'seat-backup', attempt: 1 }
    ])
    expect(failover.answeredTarget()?.seatKey).toBe('seat-backup')
    expect(cooldown.isResting('seat-primary', 5001)).toBe(true)
    expect(cooldown.isResting('seat-backup', 5001)).toBe(false)
    expect(affinity.get('session-1')?.lastSeatKey).toBe('seat-backup')
  })

  it('locks onto the answering candidate after the first content chunk (no mid-stream switch)', async () => {
    const plan: RoutingPlan = {
      poolId: 'chat',
      strategy: orderStrategy,
      candidates: [makeCandidate('primary'), makeCandidate('backup')]
    }
    const tried: string[] = []

    const failover = await executeStreamWithFailover<string, { type: 'text'; text: string }>({
      plan,
      payload: 'hi',
      isContentPart: (p) => p.text.length > 0,
      invoke: async (candidate) => {
        tried.push(candidate.provider.id)
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'text', text: 'partial' }
            throw Object.assign(new Error('mid-stream reset'), { statusCode: 503 })
          }
        }
      }
    })

    const received: string[] = []
    await expect(async () => {
      for await (const part of failover.stream) {
        received.push(part.text)
      }
    }).rejects.toThrow('mid-stream reset')

    expect(received).toEqual(['partial'])
    expect(tried).toEqual(['primary'])
  })

  it('skips candidates rejected by filterCandidate without cooling them down', async () => {
    const cooldown = new InMemoryCooldownStore()
    const plan: RoutingPlan = {
      poolId: 'chat',
      strategy: orderStrategy,
      candidates: [makeCandidate('filtered'), makeCandidate('usable')]
    }

    const { result, target } = await executeValueWithFailover({
      plan,
      payload: 'input',
      options: { cooldownStore: cooldown, now: () => 10_000 },
      hooks: {
        filterCandidate: (candidate) => ({ skip: candidate.provider.id === 'filtered', reason: 'not eligible' })
      },
      invoke: async (candidate) => `answered:${candidate.provider.id}`
    })

    expect(result).toBe('answered:usable')
    expect(target.seatKey).toBe('seat-usable')
    expect(cooldown.isResting('seat-filtered', 10_001)).toBe(false)
  })

  it('executeCandidateSequence switches on eligible pre-content errors and stops on last or abort', async () => {
    const switches: Array<[string, string]> = []
    const answered = await executeCandidateSequence({
      candidates: ['m1', 'm2', 'm3'],
      invoke: async (candidate) => {
        if (candidate === 'm1') throw new Error('switchable')
        return `ok:${candidate}`
      },
      shouldSwitch: (err) => err instanceof Error && err.message === 'switchable',
      onSwitch: ({ from, to }) => switches.push([from, to])
    })

    expect(answered).toBe('ok:m2')
    expect(switches).toEqual([['m1', 'm2']])
  })

  it('executeBufferedStreamSequence discards pre-content events on switch and flushes on first content', async () => {
    const emitted: string[] = []
    const completed: string[] = []
    const switches: Array<[string, string]> = []

    await executeBufferedStreamSequence({
      candidates: ['m1', 'm2'],
      open: async (candidate) => {
        let switched = false
        async function* gen() {
          yield { type: 'start', id: candidate }
          if (candidate === 'm1') {
            switched = true
            yield { type: 'error', id: candidate }
            return
          }
          yield { type: 'delta', id: candidate }
        }
        return { stream: gen(), didSwitch: () => switched }
      },
      isContentPart: (part) => part.type !== 'start',
      onEmit: (part) => emitted.push(`${part.id}:${part.type}`),
      onSwitch: ({ from, to }) => switches.push([from, to]),
      onComplete: (_stream, candidate) => {
        completed.push(candidate)
      }
    })

    expect(switches).toEqual([['m1', 'm2']])
    expect(emitted).toEqual(['m2:start', 'm2:delta'])
    expect(completed).toEqual(['m2'])
  })
})
