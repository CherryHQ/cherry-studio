import { fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import zhCN from '@renderer/i18n/locales/zh-cn.json'
import i18n from '@renderer/i18n/resolver'

const mocks = vi.hoisted(() => ({
  warn: vi.fn()
}))

vi.mock('@renderer/services/LoggerService', () => ({
  loggerService: {
    withContext: () => ({ debug: vi.fn(), warn: mocks.warn, error: vi.fn() })
  }
}))

vi.mock('react-player', () => ({
  default: ({ src, controls, onError }: Pick<ComponentProps<'video'>, 'src' | 'controls' | 'onError'>) => (
    <video data-testid="video-player" data-src={src} controls={controls} onError={onError} />
  )
}))

const { default: MessageVideo } = await import('../MessageVideo')

describe('MessageVideo', () => {
  beforeAll(() => {
    expect(i18n.language).toBe('zh-CN')
  })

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
    expect(screen.getByText(zhCN['message.video.error.unsupported_type'])).toBeInTheDocument()
    expect(mocks.warn).toHaveBeenCalledOnce()
  })

  it('shows a local playback error and tries again when the local source changes', () => {
    const url = 'https://cdn.example.com/fallback.mp4'
    const { rerender } = render(<MessageVideo filePath="/tmp/missing.mp4" url={url} />)
    const player = screen.getByTestId('video-player')
    expect(player).toHaveAttribute('data-src', 'file:///tmp/missing.mp4')

    fireEvent.error(player)

    expect(screen.getByText(zhCN['message.video.error.local_file_missing'])).toBeInTheDocument()
    expect(screen.queryByTestId('video-player')).not.toBeInTheDocument()

    rerender(<MessageVideo filePath="/tmp/next.mp4" url={url} />)

    expect(screen.getByTestId('video-player')).toHaveAttribute('data-src', 'file:///tmp/next.mp4')
  })
})
