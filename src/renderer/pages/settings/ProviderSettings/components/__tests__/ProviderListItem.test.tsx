// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'

import ProviderListItem from '../ProviderListItem'

const providerAvatarMock = vi.fn()

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTranslation: () => ({
    t: (key: string, options: { name: string }) =>
      key === 'settings.provider.more_actions' ? `More actions for ${options.name}` : key
  })
}))

vi.mock('@renderer/pages/settings/ProviderSettings/components/ProviderAvatar', () => ({
  ProviderAvatar: (props: any) => {
    providerAvatarMock(props)
    return <span data-testid="provider-avatar" />
  }
}))

afterEach(() => {
  cleanup()
})

describe('ProviderListItem', () => {
  const provider = { id: 'silicon-flow', name: '硅基流动' } as any

  it.each(['Enter', ' '])('selects the provider when the row receives %j', (key) => {
    const onClick = vi.fn()
    render(<ProviderListItem provider={provider} selected={false} dragging={false} onClick={onClick} />)

    fireEvent.keyDown(screen.getByRole('button'), { key })

    expect(onClick).toHaveBeenCalledOnce()
  })

  it.each([
    { keys: '{Enter}', focusMenuButton: true },
    { keys: '{Shift>}{F10}{/Shift}', focusMenuButton: false },
    { keys: '{ContextMenu}', focusMenuButton: false }
  ])('opens the named provider menu with $keys without selecting the row', async ({ keys, focusMenuButton }) => {
    const user = userEvent.setup()
    const onClick = vi.fn()
    const onOpenMenu = vi.fn()
    render(
      <ProviderListItem
        provider={provider}
        selected={false}
        dragging={false}
        onClick={onClick}
        onOpenMenu={onOpenMenu}
      />
    )

    const row = screen.getByRole('button', { name: '硅基流动' })
    const menu = screen.getByRole('button', { name: 'More actions for 硅基流动' })
    await user.tab()
    expect(row).toHaveFocus()
    if (focusMenuButton) await user.tab()
    await user.keyboard(keys)

    expect(onOpenMenu).toHaveBeenCalledOnce()
    expect(onClick).not.toHaveBeenCalled()
    expect(menu).toHaveFocus()
  })
})
