import { render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import enUS from '@renderer/i18n/locales/en-us.json'

const mocks = vi.hoisted(() => ({
  warn: vi.fn()
}))

vi.mock('@renderer/services/LoggerService', () => ({
  loggerService: {
    withContext: () => ({ debug: vi.fn(), warn: mocks.warn })
  }
}))

// Mirror i18next: a known key resolves to its catalog value, an unknown key
// falls back to the supplied defaultValue, and only then to the raw key.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      enUS[key as keyof typeof enUS] ?? options?.defaultValue ?? key
  })
}))

vi.mock('react-player', () => ({
  default: ({ src, controls }: { src: string; controls: boolean }) => (
    <video data-testid="video-player" data-src={src} controls={controls} />
  )
}))

const { default: MessageVideo } = await import('../MessageVideo')

const UNSUPPORTED_TYPE_MESSAGE = 'This video cannot be played.'

describe('MessageVideo', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each(['https://cdn.example.com/result.mp4', 'http://cdn.example.com/result.webm'])(
    'renders the remote video URL %s with playback controls',
    (url) => {
      render(<MessageVideo url={url} />)

      expect(screen.getByTestId('video-player')).toHaveAttribute('data-src', url)
      expect(screen.getByTestId('video-player')).toHaveAttribute('controls')
      expect(mocks.warn).not.toHaveBeenCalled()
    }
  )

  it('keeps local video playback ahead of a remote fallback URL', () => {
    render(<MessageVideo filePath="/tmp/result.mp4" url="https://cdn.example.com/fallback.mp4" />)

    expect(screen.getByTestId('video-player')).toHaveAttribute('data-src', 'file:///tmp/result.mp4')
  })

  it('keeps unsupported URL schemes out of the player', () => {
    render(<MessageVideo url="ftp://example.com/result.mp4" />)

    expect(screen.queryByTestId('video-player')).not.toBeInTheDocument()
    expect(screen.getByText(UNSUPPORTED_TYPE_MESSAGE)).toBeInTheDocument()
    expect(mocks.warn).toHaveBeenCalledOnce()
  })

  it('shows a translated video error instead of the raw i18n key', () => {
    render(<MessageVideo url="ftp://example.com/result.mp4" />)

    const message = screen.getByText(UNSUPPORTED_TYPE_MESSAGE)
    expect(message).toBeInTheDocument()
    expect(message.textContent).not.toContain('message.video.error')
  })

  it('ships both video error messages in the base catalog', () => {
    expect(enUS['message.video.error.unsupported_type']).toBe(UNSUPPORTED_TYPE_MESSAGE)
    expect(enUS['message.video.error.local_file_missing']).toBeTruthy()
  })
})
