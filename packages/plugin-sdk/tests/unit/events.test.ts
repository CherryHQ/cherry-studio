import { describe, expect, it } from 'vitest'

import {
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
): StandardSchemaV1<unknown, T> {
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

describe('defineEvents', () => {
  const prSchema = objectSchema((value): value is { number: number; state: string } => {
    return typeof value.number === 'number' && typeof value.state === 'string'
  })
  const authSchema = objectSchema((value): value is { authenticated: boolean } => {
    return typeof value.authenticated === 'boolean'
  })

  it('creates typed, frozen tokens and validates payloads through their schemas', () => {
    const events = defineEvents('fixture.events', {
      'pr.updated': { visibility: 'public', schema: prSchema },
      'auth.changed': { schema: authSchema }
    } as const)

    expect(Object.isFrozen(events)).toBe(true)
    expect(Object.isFrozen(events.tokens)).toBe(true)
    expect(events.tokens['pr.updated']).toEqual({
      pluginId: 'fixture.events',
      event: 'pr.updated',
      visibility: 'public'
    })
    expect(events.token('auth.changed')).toBe(events.tokens['auth.changed'])
    expect(hasPluginEventSchema(events.tokens['pr.updated'])).toBe(true)

    expect(events.parse('pr.updated', { number: 42, state: 'OPEN' })).toEqual({ number: 42, state: 'OPEN' })
    expect(() => events.parse('pr.updated', { number: '42', state: 'OPEN' })).toThrowError(PluginError)
    try {
      events.parse('pr.updated', { number: '42', state: 'OPEN' })
      expect.unreachable('expected invalid payload')
    } catch (error) {
      expect(error).toMatchObject({ code: PluginErrorCode.INVALID_ARGUMENT, outcome: 'not-dispatched' })
    }
    expect(() => events.parse('missing' as never, {})).toThrowError(PluginError)
    expect(events.tokens['auth.changed'].visibility).toBe('private')
  })

  it('validates emit payloads and forwards scope and envelope options', () => {
    const events = defineEvents('fixture.events', {
      'pr.updated': { schema: prSchema }
    } as const)
    const calls: Array<{
      token: unknown
      payload: unknown
      scope?: Readonly<Record<string, string>>
      options?: unknown
    }> = []
    const emitter: PluginEventEmitter = {
      emit(token, payload, scope, options) {
        calls.push({ token, payload, scope, options })
      }
    }

    events.emit(
      emitter,
      'pr.updated',
      { number: 7, state: 'OPEN' },
      { scope: { sessionId: 's-1' }, source: 'webhook', version: 3 }
    )
    expect(calls).toEqual([
      {
        token: events.tokens['pr.updated'],
        payload: { number: 7, state: 'OPEN' },
        scope: { sessionId: 's-1' },
        options: { scope: { sessionId: 's-1' }, source: 'webhook', version: 3 }
      }
    ])

    expect(() => events.emit(emitter, 'pr.updated', { number: 'bad', state: 'OPEN' } as never)).toThrowError(
      PluginError
    )
    expect(calls).toHaveLength(1)
  })

  it('rejects non-serializable and circular payloads while keeping legacy schema-less events usable', () => {
    const legacy = defineEvent<{ count: number }>('fixture.events', 'legacy')
    expect(hasPluginEventSchema(legacy)).toBe(false)
    expect(validatePluginEventPayload(legacy, { count: 1 })).toEqual({ count: 1 })

    const events = defineEvents('fixture.events', {
      'pr.updated': { schema: prSchema }
    } as const)
    expect(() =>
      validatePluginEventPayload(events.tokens['pr.updated'], {
        number: 1,
        state: 'OPEN',
        pick: () => 1
      })
    ).toThrowError(PluginError)

    const circular: Record<string, unknown> = { number: 1, state: 'OPEN' }
    circular.self = circular
    expect(() => validatePluginEventPayload(events.tokens['pr.updated'], circular)).toThrowError(PluginError)
  })
})
