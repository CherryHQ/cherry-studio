import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'

import MessageChromePreview from '../MessageChromePreview'

const CHROME_KEYS = [
  'chat.message.chrome.avatar.assistant',
  'chat.message.chrome.avatar.user',
  'chat.message.chrome.background.assistant',
  'chat.message.chrome.background.user',
  'chat.message.chrome.provider_name',
  'chat.message.chrome.timestamp.assistant',
  'chat.message.chrome.timestamp.user'
] as const

const prefs: Record<string, unknown> = {}

vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => [
    prefs[key] ?? (DefaultPreferences.default as Record<string, unknown>)[key],
    async (value: unknown) => {
      prefs[key] = value
    }
  ]
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

describe('MessageChromePreview', () => {
  beforeEach(() => {
    for (const key of Object.keys(prefs)) delete prefs[key]
  })

  it('offers the seven display choices as labelled switches with current rendering preserved', () => {
    render(<MessageChromePreview />)

    const switches = screen.getAllByRole('switch')
    expect(switches).toHaveLength(7)

    expect(screen.getByRole('switch', { name: 'settings.messages.chrome.avatar.user' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    expect(screen.getByRole('switch', { name: 'settings.messages.chrome.provider_name' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    // Bubble style default: user fill on, assistant fill off, inherited from the style (null prefs).
    expect(screen.getByRole('switch', { name: 'settings.messages.chrome.background.user' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    expect(screen.getByRole('switch', { name: 'settings.messages.chrome.background.assistant' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
  })

  it('writes the preference and keeps a restore affordance when an element is hidden', () => {
    const { rerender } = render(<MessageChromePreview />)

    fireEvent.click(screen.getByRole('switch', { name: 'settings.messages.chrome.avatar.user' }))
    expect(prefs['chat.message.chrome.avatar.user']).toBe(false)

    rerender(<MessageChromePreview />)
    const toggle = screen.getByRole('switch', { name: 'settings.messages.chrome.avatar.user' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(toggle.textContent).toBe('+')

    fireEvent.click(toggle)
    expect(prefs['chat.message.chrome.avatar.user']).toBe(true)
  })

  it('stores explicit background overrides and resets them with the message style action', () => {
    const { rerender } = render(<MessageChromePreview />)

    fireEvent.click(screen.getByRole('switch', { name: 'settings.messages.chrome.background.assistant' }))
    expect(prefs['chat.message.chrome.background.assistant']).toBe(true)

    rerender(<MessageChromePreview />)
    fireEvent.click(screen.getByRole('button', { name: 'settings.messages.chrome.use_message_style' }))
    expect(prefs['chat.message.chrome.background.assistant']).toBeNull()

    rerender(<MessageChromePreview />)
    expect(screen.queryByRole('button', { name: 'settings.messages.chrome.use_message_style' })).toBeNull()
  })

  it('keeps every choice wired to its own preference key', () => {
    render(<MessageChromePreview />)
    for (const key of CHROME_KEYS) {
      const short = key.replace('chat.message.chrome.', '')
      fireEvent.click(screen.getByRole('switch', { name: `settings.messages.chrome.${short}` }))
      expect(prefs[key]).not.toBeUndefined()
    }
  })
})
