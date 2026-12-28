import { act, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import PlaceholderBlock, { formatPlaceholderElapsed } from '../PlaceholderBlock'

const translations: Record<string, string> = {
  'message.tools.placeholder.elapsed.days': '{{days}} days {{hours}} hours {{minutes}} minutes {{seconds}} seconds',
  'message.tools.placeholder.elapsed.hours': '{{hours}} hours {{minutes}} minutes {{seconds}} seconds',
  'message.tools.placeholder.elapsed.minutes': '{{minutes}} minutes {{seconds}} seconds',
  'message.tools.placeholder.elapsed.seconds': '{{seconds}} seconds',
  'message.tools.placeholder.generating': 'Generating response',
  'message.tools.placeholder.preparing': 'Preparing response',
  'message.tools.placeholder.prompt_progress': 'Reading the conversation… {{percent}} (~{{eta}} left)',
  'stream.thinking': 'Thinking',
  'message.tools.placeholder.usingTools': 'Working with tools'
}

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, number | string>) => {
      const template = translations[key] ?? key
      if (!options) return template
      return Object.entries(options).reduce(
        (result, [name, value]) => result.replace(`{{${name}}}`, String(value)),
        template
      )
    }
  })
}))

describe('PlaceholderBlock', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('skips short waits and shows the thinking status after 300ms', async () => {
    vi.useFakeTimers()
    render(<PlaceholderBlock isProcessing createdAt={new Date().toISOString()} status="thinking" />)

    await act(async () => {
      vi.advanceTimersByTime(299)
    })
    expect(screen.queryByRole('status')).toBeNull()
    await act(async () => {
      vi.advanceTimersByTime(1)
    })
    const statusText = screen.getByTestId('message-status-text')
    expect(statusText).toHaveTextContent('Thinking')
    expect(statusText.className).toContain('animation-shimmer')
    expect(screen.getByRole('status')).toHaveTextContent('Thinking')
    expect(screen.getByRole('status').querySelector('svg')).toHaveClass('size-3.5')
    expect(screen.getByRole('status').querySelector('canvas')).toBeNull()
  })

  it('shows reported progress and ETA while preparing', async () => {
    vi.useFakeTimers()
    render(<PlaceholderBlock isProcessing createdAt="" progress={{ percent: 62, etaMs: 6129 }} />)

    await act(async () => {
      vi.advanceTimersByTime(300)
    })
    expect(screen.getByTestId('message-status-text')).toHaveTextContent('62% (~6 seconds left)')
  })

  it('formats elapsed time across seconds, minutes, hours, and days', () => {
    const t = (key: string, options?: Record<string, number | string>) => {
      const template = translations[key] ?? key
      if (!options) return template
      return Object.entries(options).reduce(
        (result, [name, value]) => result.replace(`{{${name}}}`, String(value)),
        template
      )
    }

    expect(formatPlaceholderElapsed(9_123, t)).toBe('9 seconds')
    expect(formatPlaceholderElapsed(65_456, t)).toBe('1 minutes 5 seconds')
    expect(formatPlaceholderElapsed(3_665_789, t)).toBe('1 hours 1 minutes 6 seconds')
    expect(formatPlaceholderElapsed(90_065_987, t)).toBe('1 days 1 hours 1 minutes 6 seconds')
  })

  it('renders nothing when the message is not processing', () => {
    const { container } = render(<PlaceholderBlock isProcessing={false} createdAt={new Date().toISOString()} />)

    expect(container).toBeEmptyDOMElement()
  })
})
