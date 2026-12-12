import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { EmojiAvatar, EmojiIcon } from '@cherrystudio/ui'
import { AssistantAvatarImage } from '@renderer/components/Avatar/AssistantAvatarImage'

describe('AssistantAvatarImage', () => {
  it('renders live CherryIpAvatar when src is a cherry-ip preset', () => {
    const { container, rerender } = render(
      <AssistantAvatarImage
        src="cherry-ip:sprout"
        alt="agent"
        size={28}
        fallback={<EmojiIcon emoji="🤖" size={28} />}
      />
    )
    expect(container.querySelector('[data-cherry-ip-outfit="sprout"]')).not.toBeNull()

    rerender(
      <AssistantAvatarImage src="cherry-ip:whale" alt="agent" size={28} fallback={<EmojiIcon emoji="🤖" size={28} />} />
    )
    expect(container.querySelector('[data-cherry-ip-outfit="whale"]')).not.toBeNull()
  })

  it('intercepts cherry-ip preset inside EmojiIcon and EmojiAvatar fallback nodes', () => {
    const { container, rerender } = render(
      <AssistantAvatarImage alt="agent" size={28} fallback={<EmojiIcon emoji="cherry-ip:sprout" size={28} />} />
    )
    expect(container.querySelector('[data-cherry-ip-outfit="sprout"]')).not.toBeNull()

    rerender(<AssistantAvatarImage alt="agent" size={28} fallback={<EmojiIcon emoji="cherry-ip:flame" size={28} />} />)
    expect(container.querySelector('[data-cherry-ip-outfit="flame"]')).not.toBeNull()

    rerender(<AssistantAvatarImage alt="agent" size={28} fallback={<EmojiAvatar>cherry-ip:orbit</EmojiAvatar>} />)
    expect(container.querySelector('[data-cherry-ip-outfit="orbit"]')).not.toBeNull()
  })

  it('prefers uploaded image src over fallback preset, and falls back to CherryIpAvatar on image error', () => {
    const { container } = render(
      <AssistantAvatarImage
        src="file:///custom-avatar.png"
        alt="agent"
        size={28}
        fallback={<EmojiIcon emoji="cherry-ip:fox" size={28} />}
      />
    )
    const img = screen.getByRole('img', { name: 'agent' })
    expect(img).toHaveAttribute('src', 'file:///custom-avatar.png')
    expect(container.querySelector('[data-cherry-ip-outfit]')).toBeNull()

    fireEvent.error(img)
    expect(container.querySelector('[data-cherry-ip-outfit="fox"]')).not.toBeNull()
  })

  it('renders plain emoji fallback when neither src nor fallback is a cherry-ip preset', () => {
    const { container } = render(
      <AssistantAvatarImage alt="agent" size={28} fallback={<EmojiIcon emoji="🤖" size={28} />} />
    )
    expect(container.querySelector('[data-cherry-ip-outfit]')).toBeNull()
    expect(screen.getAllByText('🤖')[0]).toBeInTheDocument()
  })
})
