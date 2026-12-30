import { describe, expect, it } from 'vitest'

import {
  assertPluginValueCloneable,
  defineEvent,
  defineEvents,
  hasPluginEventSchema,
  type PluginEventEmitter,
  PluginError,
  PluginErrorCode,
  type StandardSchemaV1,
  validatePluginEventPayload
} from '../../src/shared'

function objectSchema<T extends Record<string, unknown>>(
  check: (value: Record<string, unknown>) => value is T
): StandardSchemaV1<T, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate(value: unknown) {
        if (
          typeof value !== 'object' ||
          value === null ||
          Array.isArray(value) ||
          !check(value as Record<string, unknown>)
        ) {
          return { issues: [{ message: 'invalid payload' }] }
        }
        return { value: value as T }
      }
    }
  }
}

describe('defineEvents and cloneability validation', () => {
  const prSchema = objectSchema((value): value is { number: number; state: string } => {
    return typeof value.number === 'number' && typeof value.state === 'string'
  })

  it('creates frozen tokens, validates via parse, and delegates emit without double-validating', () => {
    let validateCalls = 0
    const countingSchema: StandardSchemaV1<{ count: number }, { count: number }> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate(value: unknown) {
          validateCalls += 1
          if (typeof value !== 'object' || value === null || typeof (value as { count?: unknown }).count !== 'number') {
            return { issues: [{ message: 'expected count' }] }
          }
          return { value: value as { count: number } }
        }
      }
    }

    const events = defineEvents('fixture.events', {
      'pr.updated': { visibility: 'public', schema: prSchema },
      'counter.tick': { schema: countingSchema }
    } as const)

    expect(Object.isFrozen(events)).toBe(true)
    expect(Object.isFrozen(events.tokens)).toBe(true)
    expect(hasPluginEventSchema(events.tokens['pr.updated'])).toBe(true)
    expect(events.tokens['counter.tick'].visibility).toBe('private')

    expect(events.parse('pr.updated', { number: 42, state: 'OPEN' })).toEqual({ number: 42, state: 'OPEN' })
    expect(() => events.parse('pr.updated', { number: '42', state: 'OPEN' })).toThrowError(PluginError)

    const emitted: Array<{ token: unknown; payload: unknown; scope?: unknown; options?: unknown }> = []
    const hostEmitter: PluginEventEmitter = {
      emit(token, payload, scope, options) {
        // Host emitter is the single emit validation boundary.
        const validated = typeof token === 'string' ? payload : validatePluginEventPayload(token, payload)
        emitted.push({ token, payload: validated, scope, options })
      }
    }

    validateCalls = 0
    events.emit(
      hostEmitter,
      'counter.tick',
      { count: 1 },
      { scope: { sessionId: 's1' }, source: 'webhook', version: 2 }
    )
    expect(validateCalls).toBe(1)
    expect(emitted).toHaveLength(1)
    expect(emitted[0]).toMatchObject({
      token: events.tokens['counter.tick'],
      payload: { count: 1 },
      scope: { sessionId: 's1' }
    })
  })

  it('validates post-schema output for cloneability across Map, Set, Promises, WeakMap, cycles, and DAGs in O(N)', () => {
    // A schema that turns a cloneable input into an uncloneable output must still be rejected.
    const badOutputSchema: StandardSchemaV1<Record<string, unknown>, Record<string, unknown>> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => ({ value: { fn: () => 1 } })
      }
    }
    const token = defineEvent('fixture.events', 'bad-output', { schema: badOutputSchema })
    expect(() => validatePluginEventPayload(token, { ok: true })).toThrowError(PluginError)

    // Uncloneable values inside Map / Set / Promise / WeakMap must be rejected.
    expect(() => assertPluginValueCloneable({ m: new Map([['fn', () => {}]]) })).toThrowError(PluginError)
    expect(() => assertPluginValueCloneable({ s: new Set([() => {}]) })).toThrowError(PluginError)
    expect(() => assertPluginValueCloneable({ p: Promise.resolve(1) })).toThrowError(PluginError)
    expect(() => assertPluginValueCloneable({ w: new WeakMap() })).toThrowError(PluginError)

    // Circular Map must be rejected.
    const cyclicMap = new Map<string, unknown>()
    cyclicMap.set('self', cyclicMap)
    expect(() => assertPluginValueCloneable(cyclicMap)).toThrowError(PluginError)

    // Shared DAG of depth 24 must complete in O(N) time without exponential blowup.
    let dag: unknown = { leaf: 1 }
    for (let i = 0; i < 24; i += 1) {
      dag = [dag, dag]
    }
    const start = performance.now()
    expect(() => assertPluginValueCloneable(dag)).not.toThrow()
    expect(performance.now() - start).toBeLessThan(200)
  })

  it('rejects async schemas synchronously without leaking unhandled rejections', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', onUnhandled)
    try {
      const asyncSchema: StandardSchemaV1<unknown, unknown> = {
        '~standard': {
          version: 1,
          vendor: 'test',
          validate: () => Promise.reject(new Error('async boom'))
        }
      }
      const token = defineEvent('fixture.events', 'async-evt', { schema: asyncSchema })
      expect(() => validatePluginEventPayload(token, { ok: true })).toThrowError(PluginError)
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('keeps legacy schema-less defineEvent tokens compatible including BigInt and rejects Proxies, Error, and File', () => {
    const legacy = defineEvent<{ count: number | bigint }>('fixture.events', 'legacy')
    expect(hasPluginEventSchema(legacy)).toBe(false)
    expect(validatePluginEventPayload(legacy, { count: 7 })).toEqual({ count: 7 })
    expect(validatePluginEventPayload(legacy, { count: 42n })).toEqual({ count: 42n })
    expect(() => validatePluginEventPayload(legacy, { fn: () => {} })).toThrowError(
      expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT })
    )
    expect(() => assertPluginValueCloneable(new Proxy({}, {}))).toThrowError(
      expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT })
    )
    // Electron IPC rejects Blob/File/URL host wrappers and contextBridge strips Error.cause.
    expect(() => assertPluginValueCloneable(new Error('boom', { cause: 'details' }))).toThrowError(
      expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT })
    )
    expect(() => assertPluginValueCloneable(new URL('https://example.com'))).toThrowError(
      expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT })
    )
    if (typeof Blob === 'function') {
      expect(() => assertPluginValueCloneable(new Blob(['hello']))).toThrowError(
        expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT })
      )
    }
    if (typeof File === 'function') {
      expect(() => assertPluginValueCloneable(new File(['hello'], 'a.txt'))).toThrowError(
        expect.objectContaining({ code: PluginErrorCode.INVALID_ARGUMENT })
      )
    }
  })
})
