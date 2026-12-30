import { describe, expect, it, vi } from 'vitest'

import {
  assertValidPluginId,
  assertValidPluginSettingKey,
  defineEvent,
  DisposableStore,
  isDefinedPluginEvent,
  isValidPluginSettingKey,
  MAX_PLUGIN_SETTING_KEY_LENGTH,
  PLUGIN_ID_PATTERN,
  PluginError,
  PluginErrorCode
} from '../../src/shared'

describe('assertValidPluginId', () => {
  it('accepts safe lowercase identifiers and rejects malformed or path-traversal IDs', () => {
    for (const valid of ['a', 'fixture.alpha', 'my-plugin_v2']) {
      expect(PLUGIN_ID_PATTERN.test(valid)).toBe(true)
      expect(() => assertValidPluginId(valid)).not.toThrow()
    }

    for (const invalid of [
      '',
      'fixture:alpha',
      'Fixture.Alpha',
      '.leading',
      '-leading',
      'a..b',
      'a/b',
      'x'.repeat(129)
    ]) {
      expect(() => assertValidPluginId(invalid)).toThrowError(PluginError)
      try {
        assertValidPluginId(invalid)
      } catch (err) {
        expect(err).toMatchObject({ code: PluginErrorCode.INVALID_ARGUMENT })
      }
    }
  })
})

describe('DisposableStore', () => {
  it('runs cleanups in LIFO order, tolerates throwing cleanups, and disposes late additions immediately', () => {
    const order: string[] = []
    const store = new DisposableStore()
    store.addCleanup(() => order.push('first'))
    store.addCleanup(() => {
      order.push('throwing')
      throw new Error('boom')
    })
    store.addCleanup(() => order.push('third'))

    expect(() => store.dispose()).toThrow('boom')
    expect(order).toEqual(['third', 'throwing', 'first'])
    expect(store.isDisposed).toBe(true)

    store.dispose()
    const lateCleanup = vi.fn()
    store.addCleanup(lateCleanup)
    expect(lateCleanup).toHaveBeenCalledTimes(1)
  })
})

describe('plugin setting key contract', () => {
  it('accepts keys up to MAX_PLUGIN_SETTING_KEY_LENGTH and rejects empty, oversized, and reserved keys', () => {
    const maxKey = 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH)
    expect(isValidPluginSettingKey(maxKey)).toBe(true)
    expect(() => assertValidPluginSettingKey(maxKey)).not.toThrow()
    expect(isValidPluginSettingKey('section.field-1_ok')).toBe(true)

    for (const badKey of ['', 'k'.repeat(MAX_PLUGIN_SETTING_KEY_LENGTH + 1), '__proto__', 'constructor', 'prototype']) {
      expect(isValidPluginSettingKey(badKey)).toBe(false)
      expect(() => assertValidPluginSettingKey(badKey)).toThrowError(PluginError)
    }
  })
})

describe('defineEvent', () => {
  it('validates defineEvent tokens and rejects forged plain objects', () => {
    const token = defineEvent<{ count: number }>('fixture.alpha', 'status')
    expect(token).toEqual({ pluginId: 'fixture.alpha', event: 'status', visibility: 'private' })
    expect(Object.isFrozen(token)).toBe(true)
    expect(isDefinedPluginEvent(token)).toBe(true)
    const publicToken = defineEvent<{ count: number }>('fixture.alpha', 'publicStatus', { visibility: 'public' })
    expect(publicToken).toEqual({ pluginId: 'fixture.alpha', event: 'publicStatus', visibility: 'public' })
    expect(Object.isFrozen(publicToken)).toBe(true)
    expect(isDefinedPluginEvent(publicToken)).toBe(true)
    expect(isDefinedPluginEvent({ pluginId: 'fixture.alpha', event: 'status', visibility: 'private' })).toBe(false)
    expect(isDefinedPluginEvent({ pluginId: 'fixture.alpha', event: 'status', visibility: 'public' })).toBe(false)
    expect(() => defineEvent('Invalid_ID', 'status')).toThrow()
    expect(() => defineEvent('fixture.alpha', '   ')).toThrow()
  })
})
