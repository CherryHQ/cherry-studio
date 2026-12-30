import { describe, expect, expectTypeOf, it } from 'vitest'

import type { PreferenceSchemas } from '../preferenceSchemas'
import { DefaultPreferences } from '../preferenceSchemas'
import { getDefaultValue } from '../preferenceUtils'

/**
 * Message chrome display options (spec: .agents/notes/proposed/feature/2026-11-28-message-chrome-display-options.md).
 * Defaults must preserve current rendering: avatars and timestamps stay visible, no provider label,
 * and message backgrounds follow the active message style until the user overrides them.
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
      assistantAvatar: true,
      userAvatar: true,
      assistantBackground: null,
      userBackground: null,
      providerName: false,
      assistantTimestamp: true,
      userTimestamp: true
    })
  })

  it('types the background choices as nullable booleans so null means follow the message style', () => {
    // The type is the contract here: a generator that stopped emitting `boolean | null` for these
    // keys would silently accept a style name and break the override semantics the UI relies on.
    expectTypeOf<PreferenceSchemas['default']['chat.message.chrome.background.user']>().toEqualTypeOf<boolean | null>()
    expectTypeOf<PreferenceSchemas['default']['chat.message.chrome.background.assistant']>().toEqualTypeOf<
      boolean | null
    >()

    expect(getDefaultValue('chat.message.chrome.background.user')).toBeNull()
    expect(getDefaultValue('chat.message.chrome.background.assistant')).toBeNull()
  })

  it('serves defaults through getDefaultValue like every other preference', () => {
    expect(getDefaultValue('chat.message.chrome.avatar.user')).toBe(true)
    expect(getDefaultValue('chat.message.chrome.avatar.assistant')).toBe(true)
    expect(getDefaultValue('chat.message.chrome.provider_name')).toBe(false)
    expect(getDefaultValue('chat.message.chrome.timestamp.user')).toBe(true)
    expect(getDefaultValue('chat.message.chrome.timestamp.assistant')).toBe(true)
  })
})
