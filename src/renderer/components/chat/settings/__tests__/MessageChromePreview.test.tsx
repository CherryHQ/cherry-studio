import { MockPreferenceService } from '@test-mocks/renderer/PreferenceService'
import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { usePreference } from '@data/hooks/usePreference'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'

import MessageChromePreview from '../MessageChromePreview'

vi.unmock('@data/hooks/usePreference')

const { preferenceService } = MockPreferenceService

const CHROME_KEYS = [
  'chat.message.chrome.avatar.assistant',
  'chat.message.chrome.avatar.user',
  'chat.message.chrome.background.assistant',
  'chat.message.chrome.background.user',
  'chat.message.chrome.provider_name',
  'chat.message.chrome.timestamp.assistant',
  'chat.message.chrome.timestamp.user'
] as const

const readPref = (key: string) => MockUsePreferenceUtils.getPreferenceValue(key as never)

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

/** Stands in for a conversation message that subscribes to the same preference. */
const ConversationAvatar = () => {
  const [shown] = usePreference('chat.message.chrome.avatar.user')
  return <div data-testid="conversation-avatar">{String(shown)}</div>
}

describe('MessageChromePreview', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
    for (const key of CHROME_KEYS) {
      MockUsePreferenceUtils.setPreferenceValue(key, (DefaultPreferences.default as Record<string, unknown>)[key])
    }
    vi.mocked(preferenceService.setMultiple).mockClear()
  })

  it('offers the seven display choices as labelled switches with current rendering preserved', () => {
    render(<MessageChromePreview />)

    expect(screen.getAllByRole('switch')).toHaveLength(7)
    expect(screen.getByRole('switch', { name: 'settings.messages.chrome.avatar.user' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    expect(screen.getByRole('switch', { name: 'settings.messages.chrome.provider_name' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
    expect(screen.getByRole('switch', { name: 'settings.messages.chrome.background.user' })).toHaveAttribute(
      'aria-checked',
      'true'
    )
    expect(screen.getByRole('switch', { name: 'settings.messages.chrome.background.assistant' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
  })

  it('updates the preview and a subscribed conversation message without rerendering, and survives remount', async () => {
    const { unmount } = render(
      <>
        <MessageChromePreview />
        <ConversationAvatar />
      </>
    )
    expect(screen.getByTestId('conversation-avatar')).toHaveTextContent('true')

    fireEvent.click(screen.getByRole('switch', { name: 'settings.messages.chrome.avatar.user' }))

    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'settings.messages.chrome.avatar.user' })).toHaveAttribute(
        'aria-checked',
        'false'
      )
    )
    expect(screen.getByTestId('conversation-avatar')).toHaveTextContent('false')
    expect(readPref('chat.message.chrome.avatar.user')).toBe(false)

    unmount()
    render(<MessageChromePreview />)
    expect(screen.getByRole('switch', { name: 'settings.messages.chrome.avatar.user' })).toHaveAttribute(
      'aria-checked',
      'false'
    )
  })

  it('resets both explicit backgrounds in one write', async () => {
    render(<MessageChromePreview />)

    fireEvent.click(screen.getByRole('switch', { name: 'settings.messages.chrome.background.assistant' }))
    await waitFor(() => expect(readPref('chat.message.chrome.background.assistant')).toBe(true))
    fireEvent.click(screen.getByRole('switch', { name: 'settings.messages.chrome.background.user' }))
    await waitFor(() => expect(readPref('chat.message.chrome.background.user')).toBe(false))

    vi.mocked(preferenceService.setMultiple).mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'settings.messages.chrome.use_message_style' }))
    expect(preferenceService.setMultiple).toHaveBeenCalledTimes(1)
    expect(preferenceService.setMultiple).toHaveBeenCalledWith(
      {
        'chat.message.chrome.background.assistant': null,
        'chat.message.chrome.background.user': null
      },
      expect.anything()
    )
    await waitFor(() => expect(readPref('chat.message.chrome.background.assistant')).toBeNull())
    expect(readPref('chat.message.chrome.background.user')).toBeNull()
  })

  it('keeps explicit backgrounds and the reset action when the shared write is rejected', async () => {
    render(<MessageChromePreview />)

    fireEvent.click(screen.getByRole('switch', { name: 'settings.messages.chrome.background.assistant' }))
    await waitFor(() => expect(readPref('chat.message.chrome.background.assistant')).toBe(true))

    vi.mocked(preferenceService.setMultiple).mockClear()
    vi.mocked(preferenceService.setMultiple).mockRejectedValueOnce(new Error('write failed'))
    fireEvent.click(screen.getByRole('button', { name: 'settings.messages.chrome.use_message_style' }))

    await waitFor(() => expect(preferenceService.setMultiple).toHaveBeenCalledTimes(1))
    expect(readPref('chat.message.chrome.background.assistant')).toBe(true)
    expect(screen.getByRole('button', { name: 'settings.messages.chrome.use_message_style' })).toBeInTheDocument()
  })

  it('keeps every choice wired to its own preference key', async () => {
    render(<MessageChromePreview />)
    for (const key of CHROME_KEYS) {
      const before = readPref(key)
      fireEvent.click(
        screen.getByRole('switch', { name: `settings.messages.chrome.${key.replace('chat.message.chrome.', '')}` })
      )
      await waitFor(() => expect(readPref(key)).not.toBe(before))
    }
  })
})
