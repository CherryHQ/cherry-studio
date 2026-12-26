import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ComponentProps, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type * as Ui from '@cherrystudio/ui'

import { AvatarPicker } from '../AvatarPicker'

vi.mock('@cherrystudio/ui', async (original) => original<typeof Ui>())
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        ({
          'library.config.dialogs.create.avatar_random': 'Random avatar',
          'library.config.dialogs.create.avatar_upload': 'Upload image',
          'library.config.dialogs.create.avatar_upload_tab': 'Upload',
          'library.config.dialogs.create.avatar_replace_image': 'Replace image',
          'library.config.dialogs.create.avatar_remove_image': 'Remove image',
          'library.config.dialogs.create.avatar_emoji_tab': 'Emoji',
          'library.config.dialogs.create.avatar_custom_color': 'Custom color'
        }) as Record<string, string>
      )[key] ?? key
  })
}))
vi.mock('@renderer/components/EmojiPicker', () => ({
  EmojiPicker: ({ onEmojiClick }: { onEmojiClick: (emoji: string) => void }) => (
    <button type="button" onClick={() => onEmojiClick('🎓')}>
      Graduation cap
    </button>
  )
}))

type Callbacks = Pick<ComponentProps<typeof AvatarPicker>, 'onEmojiChange' | 'onUpload' | 'onReset'>

/** Holds the emoji like a real caller, so each 🎲 roll starts from the last one. */
function Host(callbacks: Callbacks) {
  const [open, setOpen] = useState(false)
  const [emoji, setEmoji] = useState('🦊')
  return (
    <AvatarPicker
      {...callbacks}
      emoji={emoji}
      onEmojiChange={(next) => {
        setEmoji(next)
        callbacks.onEmojiChange(next)
      }}
      open={open}
      onOpenChange={setOpen}
      ariaLabel="Choose avatar"
      portalContainer={null}
    />
  )
}

function renderHost() {
  const callbacks = { onEmojiChange: vi.fn(), onUpload: vi.fn(), onReset: vi.fn() }
  render(<Host {...callbacks} />)
  return callbacks
}

afterEach(() => {
  cleanup()
})

describe('AvatarPicker', () => {
  it('rolls a different emoji on every 🎲 and stays open for another roll', async () => {
    const user = userEvent.setup()
    const { onEmojiChange } = renderHost()
    await user.click(screen.getByRole('button', { name: 'Choose avatar' }))

    for (let i = 0; i < 20; i++) await user.click(screen.getByRole('button', { name: 'Random avatar' }))

    expect(onEmojiChange).toHaveBeenCalledTimes(20)
    let previous = '🦊'
    for (const [emoji] of onEmojiChange.mock.calls) {
      expect(emoji).not.toBe(previous)
      expect(emoji).toMatch(/\p{Extended_Pictographic}/u)
      previous = emoji
    }
    expect(screen.getByRole('button', { name: 'Random avatar' })).toBeVisible()
  })

  it('uploads from the Upload tab without 🎲 and closes on an emoji pick', async () => {
    const user = userEvent.setup()
    const { onEmojiChange, onUpload } = renderHost()
    const file = new File(['image'], 'avatar.png', { type: 'image/png' })
    await user.click(screen.getByRole('button', { name: 'Choose avatar' }))
    expect(screen.getByRole('tab', { name: 'Emoji' })).toHaveAttribute('aria-selected', 'true')

    await user.click(screen.getByRole('tab', { name: 'Upload' }))
    expect(screen.queryByRole('button', { name: 'Random avatar' })).not.toBeInTheDocument()
    const input = screen.getByLabelText('Upload image', { selector: 'input' })
    const openFileDialog = vi.spyOn(input, 'click')
    await user.click(screen.getByRole('button', { name: /Upload image/ }))
    expect(openFileDialog).toHaveBeenCalledOnce()
    await user.upload(input, file)
    expect(onUpload).toHaveBeenCalledWith(file)

    await user.click(screen.getByRole('tab', { name: 'Emoji' }))
    await user.click(screen.getByRole('button', { name: 'Graduation cap' }))
    expect(onEmojiChange).toHaveBeenCalledWith('🎓')
    expect(screen.queryByRole('tab', { name: 'Upload' })).not.toBeInTheDocument()
  })

  it('opens on the Upload tab for an image avatar and offers replace and remove there', async () => {
    const user = userEvent.setup()
    const onReset = vi.fn()
    render(
      <AvatarPicker
        emoji="cherry-ip:sprout"
        imageSrc="data:image/png;base64,AA=="
        open
        onOpenChange={vi.fn()}
        onEmojiChange={vi.fn()}
        onPresetSelect={vi.fn()}
        onUpload={vi.fn()}
        onReset={onReset}
        ariaLabel="Choose avatar"
        portalContainer={null}
      />
    )

    expect(screen.getAllByRole('tab')).toHaveLength(3)
    expect(screen.getByRole('tab', { name: 'Upload' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('button', { name: 'Random avatar' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Replace image' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Remove image' }))
    expect(onReset).toHaveBeenCalledOnce()
  })

  it('keeps fixed w-80 popover width across Avatar and Emoji tabs and supports bottom color swatches', async () => {
    const user = userEvent.setup()
    const onPresetSelect = vi.fn()
    const picker = (emoji: string) => (
      <AvatarPicker
        emoji={emoji}
        open
        onOpenChange={vi.fn()}
        onEmojiChange={vi.fn()}
        onPresetSelect={onPresetSelect}
        onUpload={vi.fn()}
        onReset={vi.fn()}
        ariaLabel="Choose avatar"
        portalContainer={null}
      />
    )

    const { rerender } = render(picker('cherry-ip:sprout'))

    const popover = document.querySelector('[data-slot="popover-content"]')
    expect(popover?.className).toContain('w-80')
    expect(popover?.className).toContain('max-h-(--radix-popover-content-available-height)')
    expect(popover?.className).toContain('overflow-y-auto')

    const selectedSwatch = screen.getByRole('button', { name: 'library.config.dialogs.create.avatar_colors.cherry' })
    expect(selectedSwatch.className).toContain('ring-2')
    // Click Cobalt swatch at the bottom -> calls onPresetSelect with keepOpen=true and color='cobalt'
    await user.click(screen.getByRole('button', { name: 'library.config.dialogs.create.avatar_colors.cobalt' }))
    expect(onPresetSelect).toHaveBeenCalledWith('sprout', true, 'cobalt')

    rerender(picker('cherry-ip:sprout:cobalt'))
    expect(screen.getByRole('button', { name: 'library.config.dialogs.create.avatar_colors.cobalt' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    const unselectedSwatch = screen.getByRole('button', { name: 'library.config.dialogs.create.avatar_colors.ink' })
    expect(unselectedSwatch).toHaveAttribute('aria-pressed', 'false')
    expect(unselectedSwatch).toHaveClass(
      'border',
      'border-foreground/40',
      'dark:border-foreground/65',
      'focus-visible:border-ring',
      'dark:focus-visible:border-ring'
    )

    // Switch to Emoji tab -> popover keeps the exact same w-80 class
    await user.click(screen.getByRole('tab', { name: 'Emoji' }))
    expect(document.querySelector('[data-slot="popover-content"]')?.className).toContain('w-80')

    // Both wrappers must shrink when the outer scrollbar takes space from the emoji list.
    const panel = screen.getByRole('tabpanel', { name: 'Emoji' })
    expect(panel.closest('fieldset')).toHaveClass('min-w-0')
    expect(panel).toHaveClass('w-full', 'min-w-0')
  })

  async function startCustomColor(user: ReturnType<typeof userEvent.setup>) {
    const onPresetSelect = vi.fn()
    render(
      <AvatarPicker
        emoji="cherry-ip:whale"
        open
        onOpenChange={vi.fn()}
        onEmojiChange={vi.fn()}
        onPresetSelect={onPresetSelect}
        onUpload={vi.fn()}
        onReset={vi.fn()}
        ariaLabel="Choose avatar"
        portalContainer={null}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Custom color' }))
    const hue = screen.getByRole('slider', { name: 'settings.theme.color_picker.hue' })
    hue.focus()
    return onPresetSelect
  }

  it.each(['cobalt', 'cherry'])('keeps the last swatch (%s) when a custom color is pending', async (color) => {
    const user = userEvent.setup()
    const onPresetSelect = await startCustomColor(user)
    const custom = screen.getByRole('button', { name: 'Custom color' })
    const swatch = screen.getByRole('button', { name: `library.config.dialogs.create.avatar_colors.${color}` })
    await user.keyboard('{ArrowRight}')
    expect(custom).toHaveAttribute('aria-pressed', 'true')

    await user.click(swatch)
    // Wait past the custom color's 400 ms commit window.
    await new Promise((resolve) => setTimeout(resolve, 500))

    expect(onPresetSelect).toHaveBeenCalledExactlyOnceWith('whale', true, color)
    expect(custom).toHaveAttribute('aria-pressed', 'false')
  })

  it('saves a custom color once the color picker settles, keeping the avatar popover open', async () => {
    const user = userEvent.setup()
    const onPresetSelect = await startCustomColor(user)
    await user.keyboard('{ArrowRight}{ArrowRight}{ArrowRight}')
    expect(onPresetSelect).not.toHaveBeenCalled()

    await waitFor(() => expect(onPresetSelect).toHaveBeenCalledOnce())
    const [outfit, keepOpen, color] = onPresetSelect.mock.calls[0]
    expect([outfit, keepOpen]).toEqual(['whale', true])
    expect(color).toMatch(/^#[0-9a-f]{6}$/)
    expect(color).not.toBe('#f59e0b')
    expect(screen.getByRole('tab', { name: 'Upload' })).toBeVisible()
  })
})
