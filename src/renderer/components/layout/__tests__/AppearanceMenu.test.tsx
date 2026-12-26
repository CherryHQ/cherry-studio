import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@cherrystudio/ui'
import { ThemeContext } from '@renderer/hooks/useTheme'
import i18n from '@renderer/i18n/resolver'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

import { AppearanceMenu } from '../AppearanceMenu'

vi.unmock('@cherrystudio/ui')

const onRequestClose = vi.fn()

function ThemeMenu() {
  const [theme, setTheme] = useState(ThemeMode.dark)
  return (
    <ThemeContext value={{ theme, settedTheme: theme, setTheme, toggleTheme: () => {} }}>
      <DropdownMenu open modal={false}>
        <DropdownMenuTrigger>Account</DropdownMenuTrigger>
        <DropdownMenuContent aria-label="account menu">
          <AppearanceMenu onRequestClose={onRequestClose} />
        </DropdownMenuContent>
      </DropdownMenu>
    </ThemeContext>
  )
}

beforeEach(async () => {
  onRequestClose.mockClear()
  await i18n.changeLanguage('zh-CN')
})

describe('AppearanceMenu', () => {
  it('is a submenu item showing the current mode', async () => {
    render(<ThemeMenu />)
    const trigger = await screen.findByRole('menuitem', { name: '外观' })

    expect(trigger).toHaveTextContent('深色')
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu')
  })

  it('opens with ArrowRight and applies the selected mode with the keyboard', async () => {
    const user = userEvent.setup()
    render(<ThemeMenu />)
    const trigger = await screen.findByRole('menuitem', { name: '外观' })
    trigger.focus()

    await user.keyboard('{ArrowRight}')
    expect(await screen.findByRole('menuitemradio', { name: '浅色', checked: false })).toHaveFocus()
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')

    await waitFor(() => expect(trigger).toHaveTextContent('系统'))
    expect(onRequestClose).toHaveBeenCalledOnce()
  })

  it('closes the submenu with ArrowLeft without changing the theme or closing the parent menu', async () => {
    const user = userEvent.setup()
    render(<ThemeMenu />)
    const trigger = await screen.findByRole('menuitem', { name: '外观' })
    trigger.focus()

    await user.keyboard('{ArrowRight}')
    await screen.findByRole('menuitemradio', { name: '深色', checked: true })
    await user.keyboard('{ArrowLeft}')

    await waitFor(() => expect(screen.queryByRole('menuitemradio', { name: '深色' })).not.toBeInTheDocument())
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveTextContent('深色')
    expect(onRequestClose).not.toHaveBeenCalled()
  })

  it('closes only the appearance submenu with Escape and returns focus to its trigger', async () => {
    const user = userEvent.setup()
    render(
      <ThemeContext
        value={{ theme: ThemeMode.dark, settedTheme: ThemeMode.dark, setTheme: vi.fn(), toggleTheme: vi.fn() }}>
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger>Account</DropdownMenuTrigger>
          <DropdownMenuContent aria-label="account menu">
            <AppearanceMenu onRequestClose={onRequestClose} />
          </DropdownMenuContent>
        </DropdownMenu>
      </ThemeContext>
    )

    act(() => screen.getByRole('button', { name: 'Account' }).focus())
    await user.keyboard('{Enter}')
    expect(screen.getByLabelText('account menu')).toBeVisible()

    const trigger = screen.getByRole('menuitem', { name: '外观' })
    act(() => trigger.focus())
    await user.keyboard('{ArrowRight}')
    await waitFor(() => expect(screen.getByRole('menuitemradio', { name: '浅色' })).toHaveFocus())

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menuitemradio', { name: '浅色' })).not.toBeInTheDocument())
    expect(screen.getByLabelText('account menu')).toBeVisible()
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveTextContent('深色')
    expect(onRequestClose).not.toHaveBeenCalled()
  })
})
