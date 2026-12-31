import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

vi.unmock('@cherrystudio/ui')

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

import { EMOJI_OPTIONS, EmojiPicker } from '../EmojiPicker'

describe('EmojiPicker', () => {
  it('opens a listbox with focus on the current emoji', async () => {
    const user = userEvent.setup()
    render(<EmojiPicker value="🇬🇧" onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: '🇬🇧' }))

    expect(await screen.findByRole('listbox', { name: 'settings.general.emoji_picker' })).toBeVisible()
    expect(screen.getAllByRole('option')).toHaveLength(EMOJI_OPTIONS.length)
    expect(screen.getByRole('option', { name: '🇬🇧' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('option', { name: '🇬🇧' })).toHaveFocus()
  })

  it('moves through the grid with arrow keys and Home/End', async () => {
    const user = userEvent.setup()
    render(<EmojiPicker value="🌐" onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: '🌐' }))
    expect(screen.getByRole('option', { name: '🌐' })).toHaveFocus()

    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('option', { name: '🇺🇸' })).toHaveFocus()

    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('option', { name: '🇰🇷' })).toHaveFocus()

    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('option', { name: '🇺🇸' })).toHaveFocus()

    await user.keyboard('{End}')
    expect(screen.getByRole('option', { name: EMOJI_OPTIONS[EMOJI_OPTIONS.length - 1] })).toHaveFocus()

    await user.keyboard('{Home}')
    expect(screen.getByRole('option', { name: '🌐' })).toHaveFocus()
  })

  it('keeps the column on vertical arrows at the grid edges', async () => {
    const user = userEvent.setup()
    render(<EmojiPicker value="🌐" onChange={vi.fn()} />)

    await user.click(screen.getByRole('button', { name: '🌐' }))
    expect(screen.getByRole('option', { name: '🌐' })).toHaveFocus()

    // First row: up has nowhere to go in this column, so focus must not jump to another column.
    await user.keyboard('{ArrowUp}')
    expect(screen.getByRole('option', { name: '🌐' })).toHaveFocus()

    // Last row: down likewise stays put instead of landing on the final cell of another column.
    await user.keyboard('{End}')
    const last = EMOJI_OPTIONS[EMOJI_OPTIONS.length - 1]
    expect(screen.getByRole('option', { name: last })).toHaveFocus()
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('option', { name: last })).toHaveFocus()
  })

  it('announces a dialog, because the listbox is nested inside the popover dialog', async () => {
    const user = userEvent.setup()
    render(<EmojiPicker value="🌐" onChange={vi.fn()} />)

    const trigger = screen.getByRole('button', { name: '🌐' })
    expect(trigger).toHaveAttribute('aria-haspopup', 'dialog')

    await user.click(trigger)
    expect(await screen.findByRole('listbox', { name: 'settings.general.emoji_picker' })).toBeVisible()
  })

  it('picks the focused emoji with Enter and closes', async () => {
    const user = userEvent.setup()
    const onChange = vi.fn()
    render(<EmojiPicker value="🌐" onChange={onChange} />)

    await user.click(screen.getByRole('button', { name: '🌐' }))
    await user.keyboard('{ArrowRight}{Enter}')

    expect(onChange).toHaveBeenCalledWith('🇺🇸')
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  })
})
