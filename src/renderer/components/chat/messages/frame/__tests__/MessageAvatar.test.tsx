import { render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type * as Ui from '@cherrystudio/ui'
import MessageAvatar from '@renderer/components/chat/messages/frame/MessageAvatar'

vi.mock('@cherrystudio/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof Ui>()
  return {
    ...actual,
    Avatar: actual.Avatar,
    AvatarFallback: actual.AvatarFallback,
    AvatarImage: actual.AvatarImage,
    EmojiIcon: actual.EmojiIcon
  }
})

describe('MessageAvatar', () => {
  it('renders CherryIpAvatar with outfit and task state for cherry-ip avatars', () => {
    const { container, rerender } = render(<MessageAvatar avatar="cherry-ip:sprout" cherryState="thinking" />)
    const root = container.querySelector('[data-cherry-ip-outfit="sprout"]')
    expect(root).not.toBeNull()
    expect(root?.getAttribute('data-cherry-ip-state')).toBe('thinking')

    rerender(<MessageAvatar avatar="cherry-ip:whale" cherryState="running" />)
    const updated = container.querySelector('[data-cherry-ip-outfit="whale"]')
    expect(updated).not.toBeNull()
    expect(updated?.getAttribute('data-cherry-ip-state')).toBe('running')
  })

  it('does not fall back to stale cherry-ip fallback when avatar switches to an emoji', () => {
    const { container, rerender } = render(
      <MessageAvatar avatar="cherry-ip:flame" fallback="cherry-ip:flame" cherryState="idle" />
    )
    expect(container.querySelector('[data-cherry-ip-outfit="flame"]')).not.toBeNull()

    // Switch to a plain emoji while historical snapshot fallback still holds the old cherry-ip preset
    rerender(<MessageAvatar avatar="🤖" fallback="cherry-ip:flame" cherryState="idle" />)
    expect(container.querySelector('[data-cherry-ip-outfit]')).toBeNull()
    expect(screen.getAllByText('🤖')[0]).toBeInTheDocument()
  })

  it('renders a static CherryIpAvatar inside AvatarFallback instead of raw cherry-ip text while an uploaded image loads or fails, while preserving image priority', async () => {
    // When image has not loaded / fails, fallback renders static CherryIpAvatar and never raw tag text.
    const { container, unmount } = render(
      <MessageAvatar avatar="file:///custom.png" fallback="cherry-ip:flame" cherryState="idle" />
    )
    expect(screen.queryByText('cherry-ip:flame')).toBeNull()
    expect(container.querySelector('[data-cherry-ip-outfit="flame"]')).not.toBeNull()
    unmount()

    // When image preloads successfully, uploaded image takes priority over the preset fallback.
    class LoadedImage {
      complete = true
      naturalWidth = 1
      src = ''
      addEventListener() {}
      removeEventListener() {}
    }
    vi.stubGlobal('Image', LoadedImage)
    try {
      const { container: loadedContainer } = render(
        <MessageAvatar avatar="file:///custom.png" fallback="cherry-ip:flame" cherryState="idle" />
      )
      await waitFor(() => expect(screen.getByRole('img')).toHaveAttribute('src', 'file:///custom.png'))
      expect(loadedContainer.querySelector('[data-cherry-ip-outfit="flame"]')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('uses cherry-ip fallback only when avatar is empty', () => {
    const { container } = render(<MessageAvatar avatar="" fallback="cherry-ip:orbit" />)
    expect(container.querySelector('[data-cherry-ip-outfit="orbit"]')).not.toBeNull()
  })
})
