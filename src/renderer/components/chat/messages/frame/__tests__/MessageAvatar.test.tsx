import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import MessageAvatar from '@renderer/components/chat/messages/frame/MessageAvatar'

describe('MessageAvatar', () => {
  it('renders live CherryIpAvatar with outfit and task state for cherry-ip avatars', () => {
    const { container, rerender } = render(<MessageAvatar avatar="cherry-ip:sprout" cherryState="thinking" />)
    const root = container.querySelector('[data-cherry-ip-outfit="sprout"]')
    expect(root).not.toBeNull()
    expect(root?.getAttribute('data-cherry-ip-state')).toBe('thinking')

    rerender(<MessageAvatar avatar="cherry-ip:whale" cherryState="running" />)
    const updated = container.querySelector('[data-cherry-ip-outfit="whale"]')
    expect(updated).not.toBeNull()
    expect(updated?.getAttribute('data-cherry-ip-state')).toBe('running')
  })

  it('does not fall back to stale cherry-ip fallback when avatar switches to an emoji or custom image', () => {
    const { container, rerender } = render(
      <MessageAvatar avatar="cherry-ip:flame" fallback="cherry-ip:flame" cherryState="idle" />
    )
    expect(container.querySelector('[data-cherry-ip-outfit="flame"]')).not.toBeNull()

    // Switch to a plain emoji while historical snapshot fallback still holds the old cherry-ip preset
    rerender(<MessageAvatar avatar="🤖" fallback="cherry-ip:flame" cherryState="idle" />)
    expect(container.querySelector('[data-cherry-ip-outfit]')).toBeNull()
    expect(screen.getAllByText('🤖')[0]).toBeInTheDocument()

    // Switch to an uploaded image while historical snapshot fallback still holds the old cherry-ip preset
    rerender(<MessageAvatar avatar="file:///custom.png" fallback="cherry-ip:flame" cherryState="idle" />)
    expect(container.querySelector('[data-cherry-ip-outfit]')).toBeNull()
  })

  it('uses cherry-ip fallback only when avatar is empty', () => {
    const { container } = render(<MessageAvatar avatar="" fallback="cherry-ip:orbit" />)
    expect(container.querySelector('[data-cherry-ip-outfit="orbit"]')).not.toBeNull()
  })
})
