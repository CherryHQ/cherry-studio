import { describe, expect, expectTypeOf, it } from 'vitest'

import type { PreferenceSchemas } from '../preferenceSchemas'
import { DefaultPreferences } from '../preferenceSchemas'
import { getDefaultValue } from '../preferenceUtils'

/**
 * Message chrome display options (spec: .agents/notes/proposed/feature/2026-11-28-message-chrome-display-options.md).
 * The six side-specific choices are tri-state: null follows what the surface already renders, true
 * shows the element, false hides it. The default is null for all six, so a user who changes nothing
 * sees no change under either presentation, and an explicit choice is stored as a real boolean.
 * The provider label is the exception: it is off by default and any stored true is explicit.
 */
describe('message chrome display preferences', () => {
  it('registers the seven display choices with rendering-preserving defaults', () => {
    const defaults = DefaultPreferences.default as Record<string, unknown>

    expect({
      assistantAvatar: defaults['chat.message.chrome.avatar.assistant'],
      userAvatar: defaults['chat.message.chrome.avatar.user'],
      assistantBackground: defaults['chat.message.chrome.background.assistant'],
      userBackground: defaults['chat.message.chrome.background.user'],
      providerName: defaults['chat.message.chrome.provider_name'],
      assistantTimestamp: defaults['chat.message.chrome.timestamp.assistant'],
      userTimestamp: defaults['chat.message.chrome.timestamp.user']
    }).toEqual({
      assistantAvatar: null,
      userAvatar: null,
      assistantBackground: null,
      userBackground: null,
      providerName: false,
      assistantTimestamp: null,
      userTimestamp: null
    })
  })

  it('types the six side-specific choices as nullable booleans so null means follow the surface', () => {
    // The type is the contract here: a generator that stopped emitting `boolean | null` for these
    // keys would silently accept a style name and break the tri-state semantics the UI relies on.
    expectTypeOf<PreferenceSchemas['default']['chat.message.chrome.background.user']>().toEqualTypeOf<boolean | null>()
    expectTypeOf<PreferenceSchemas['default']['chat.message.chrome.background.assistant']>().toEqualTypeOf<
      boolean | null
    >()
    expectTypeOf<PreferenceSchemas['default']['chat.message.chrome.avatar.user']>().toEqualTypeOf<boolean | null>()
    expectTypeOf<PreferenceSchemas['default']['chat.message.chrome.avatar.assistant']>().toEqualTypeOf<boolean | null>()
    expectTypeOf<PreferenceSchemas['default']['chat.message.chrome.timestamp.user']>().toEqualTypeOf<boolean | null>()
    expectTypeOf<PreferenceSchemas['default']['chat.message.chrome.timestamp.assistant']>().toEqualTypeOf<
      boolean | null
    >()
    // The provider label stays a plain boolean: it is off by default, so a stored true is explicit.
    expectTypeOf<PreferenceSchemas['default']['chat.message.chrome.provider_name']>().toEqualTypeOf<boolean>()

    for (const key of [
      'chat.message.chrome.background.user',
      'chat.message.chrome.background.assistant',
      'chat.message.chrome.avatar.user',
      'chat.message.chrome.avatar.assistant',
      'chat.message.chrome.timestamp.user',
      'chat.message.chrome.timestamp.assistant'
    ] as const) {
      expect(getDefaultValue(key)).toBeNull()
    }
  })

  it('serves defaults through getDefaultValue like every other preference', () => {
    expect(getDefaultValue('chat.message.chrome.avatar.user')).toBeNull()
    expect(getDefaultValue('chat.message.chrome.avatar.assistant')).toBeNull()
    expect(getDefaultValue('chat.message.chrome.provider_name')).toBe(false)
    expect(getDefaultValue('chat.message.chrome.timestamp.user')).toBeNull()
    expect(getDefaultValue('chat.message.chrome.timestamp.assistant')).toBeNull()
  })
})
