import { render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

// @vitest-environment jsdom
import type { Provider } from '@shared/data/types/provider'

vi.mock('@renderer/components/command', () => ({
  CommandContextMenu: ({
    children,
    contributions
  }: {
    children: ReactNode
    contributions: Array<{ id: string; label: string; run: () => void }>
  }) => (
    <div>
      {children}
      <div role="group" aria-label="Context actions">
        {contributions.map((item) => (
          <button key={item.id} type="button" onClick={item.run}>
            {item.label}
          </button>
        ))}
      </div>
    </div>
  ),
  CommandPopupMenu: ({
    children,
    contributions
  }: {
    children: ReactNode
    contributions: Array<{ id: string; label: string }>
  }) => (
    <>
      {children}
      <div role="group" aria-label="More actions">
        {contributions.map((item) => (
          <button key={item.id} type="button">
            {item.label}
          </button>
        ))}
      </div>
    </>
  )
}))
vi.mock('@renderer/pages/settings/ProviderSettings/components/ProviderAvatar', () => ({ ProviderAvatar: () => null }))
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

import ProviderListItemWithContextMenu from '../ProviderListItemWithContextMenu'

function renderRow(showManagementActions: boolean, onDuplicate?: () => void) {
  const provider = {
    id: 'provider-1',
    name: 'Provider One',
    apiKeys: [],
    authType: 'api-key',
    isEnabled: true,
    reportsActualCost: false,
    settings: {}
  } as Provider

  render(
    <ProviderListItemWithContextMenu
      provider={provider}
      selected={false}
      contextOpen={false}
      onContextOpenChange={vi.fn()}
      onSelect={vi.fn()}
      onEdit={vi.fn()}
      onDelete={vi.fn()}
      onDuplicate={onDuplicate}
      showManagementActions={showManagementActions}
      listState={{ dragging: false }}
      onSetListItemRef={vi.fn()}
    />
  )
}

describe('ProviderListItemWithContextMenu', () => {
  it.each([true, false])(
    'offers the available provider actions in both menus (management: %s)',
    (showManagementActions) => {
      renderRow(showManagementActions, vi.fn())
      expect(screen.getByTestId('provider-list-menu-provider-1')).toBeInTheDocument()

      for (const name of ['Context actions', 'More actions']) {
        const menu = within(screen.getByRole('group', { name }))
        expect(menu.getAllByRole('button').map((button) => button.textContent)).toEqual(
          showManagementActions
            ? ['common.edit', 'settings.provider.duplicate.menu_label', 'common.delete']
            : ['settings.provider.duplicate.menu_label']
        )
      }
    }
  )

  it('hides the menu button when the provider row has no actions', () => {
    renderRow(false)

    expect(screen.getByTestId('provider-list-item-provider-1')).toBeInTheDocument()
    expect(screen.queryByTestId('provider-list-menu-provider-1')).not.toBeInTheDocument()
  })
})
