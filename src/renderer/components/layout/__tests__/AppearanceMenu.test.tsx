import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@cherrystudio/ui'
import { ThemeContext } from '@renderer/hooks/useTheme'
import i18n from '@renderer/i18n/resolver'
import { ThemeMode } from '@shared/data/preference/preferenceTypes'

import { AppearanceMenu } from '../AppearanceMenu'

vi.unmock('@cherrystudio/ui')

function ThemeMenu() {
  const [theme, setTheme] = useState(ThemeMode.dark)
  return (
    <ThemeContext value={{ theme, settedTheme: theme, setTheme, toggleTheme: () => {} }}>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger>Open account menu</DropdownMenuTrigger>
        <DropdownMenuContent>
          <AppearanceMenu />
        </DropdownMenuContent>
      </DropdownMenu>
    </ThemeContext>
  )
}

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN')
})

/**
 * Opens the root menu and the appearance submenu with the keyboard. Radix
 * submenu items do not respond to pointer events in jsdom, so selection uses
 * the keyboard path.
 */
async function openAppearanceSubmenu() {
  const user = userEvent.setup()
  await user.click(screen.getByRole('button', { name: 'Open account menu' }))
  const trigger = await screen.findByRole('menuitem', { name: '外观' })
  trigger.focus()
  await user.keyboard('{ArrowRight}')
  await screen.findByRole('menuitemradio', { name: '深色', checked: true })
  return { user, trigger }
}

describe('AppearanceMenu', () => {
  it('shows the current mode and opens the submenu on hover', async () => {
    const user = userEvent.setup()
    render(<ThemeMenu />)
    await user.click(screen.getByRole('button', { name: 'Open account menu' }))
    const trigger = await screen.findByRole('menuitem', { name: '外观' })
    expect(trigger).toHaveTextContent('深色')

    await user.hover(trigger)
    expect(await screen.findByRole('menuitemradio', { name: '深色', checked: true })).toBeVisible()
    expect(screen.getByRole('menuitemradio', { name: '浅色', checked: false })).toBeVisible()
  })

  it('applies the selected mode with the keyboard and closes the menu', async () => {
    render(<ThemeMenu />)
    const { user } = await openAppearanceSubmenu()

    await user.keyboard('{ArrowUp}{Enter}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Open account menu' }))
    const trigger = await screen.findByRole('menuitem', { name: '外观' })
    expect(trigger).toHaveTextContent('浅色')
    await user.hover(trigger)
    expect(await screen.findByRole('menuitemradio', { name: '浅色', checked: true })).toBeVisible()
    expect(screen.getByRole('menuitemradio', { name: '深色', checked: false })).toBeVisible()
  })

  it('dismisses with Escape without changing the current theme', async () => {
    render(<ThemeMenu />)
    const { user } = await openAppearanceSubmenu()

    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Open account menu' })).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Open account menu' }))
    const trigger = await screen.findByRole('menuitem', { name: '外观' })
    expect(trigger).toHaveTextContent('深色')
  })
})
