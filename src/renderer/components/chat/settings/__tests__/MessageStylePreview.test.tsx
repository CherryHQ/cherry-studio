import { MockUsePreferenceUtils } from '@test-mocks/renderer/usePreference'
import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import MessageStylePreview from '../MessageStylePreview'

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } })
}))

/** The test Tooltip renders its content inline, next to the capsule. */
const messageName = () =>
  screen.queryAllByText('chat.default.name').find((element) => !element.closest('[data-testid="tooltip"]'))
const capsule = () => document.querySelector('[data-ui="chat.identity-capsule"]')

describe('MessageStylePreview', () => {
  beforeEach(() => {
    MockUsePreferenceUtils.resetMocks()
  })

  it('moves the assistant from its message to the top bar in bubble style', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'bubble')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', true)
    const { unmount } = render(<MessageStylePreview />)
    expect(screen.getByText('chat.default.name')).toBeInTheDocument()
    expect(screen.getByText('Qwen')).toBeInTheDocument()
    expect(capsule()).toBeNull()
    expect(screen.getByText('settings.messages.preview.title')).toBeInTheDocument()
    unmount()

    MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', false)
    render(<MessageStylePreview />)
    expect(messageName()).toBeUndefined()
    expect(capsule()).toHaveTextContent('chat.default.name')
    expect(capsule()).toHaveTextContent('settings.messages.preview.title')
    expect(screen.queryByText('Qwen')).not.toBeInTheDocument()
    expect(screen.getByText('settings.messages.preview.user')).toBeInTheDocument()
    expect(screen.getByText('settings.messages.preview.assistant')).toBeInTheDocument()
  })

  it('keeps the assistant header in plain style when the setting is off', () => {
    MockUsePreferenceUtils.setPreferenceValue('chat.message.style', 'plain')
    MockUsePreferenceUtils.setPreferenceValue('chat.message.show_header', false)
    render(<MessageStylePreview />)
    expect(screen.getByText('chat.default.name')).toBeInTheDocument()
    expect(screen.getByText('Qwen')).toBeInTheDocument()
    expect(capsule()).toBeNull()
  })
})
