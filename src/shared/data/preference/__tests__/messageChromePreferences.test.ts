import { describe, expect, it } from 'vitest'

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
    const explicit: PreferenceSchemas['default']['chat.message.chrome.background.user'] = true
    const removed: PreferenceSchemas['default']['chat.message.chrome.background.assistant'] = false
    const inherited: PreferenceSchemas['default']['chat.message.chrome.background.user'] = null

    expect(getDefaultValue('chat.message.chrome.background.user')).toBeNull()
    expect(getDefaultValue('chat.message.chrome.background.assistant')).toBeNull()
    expect([explicit, removed, inherited]).toEqual([true, false, null])
  })

  it('serves defaults through getDefaultValue like every other preference', () => {
    expect(getDefaultValue('chat.message.chrome.avatar.user')).toBe(true)
    expect(getDefaultValue('chat.message.chrome.avatar.assistant')).toBe(true)
    expect(getDefaultValue('chat.message.chrome.provider_name')).toBe(false)
    expect(getDefaultValue('chat.message.chrome.timestamp.user')).toBe(true)
    expect(getDefaultValue('chat.message.chrome.timestamp.assistant')).toBe(true)
  })
})
