import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLayoutEffect } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { TooltipProvider } from '@cherrystudio/ui'
import { RightPanelProvider, useRightPanelState } from '@renderer/components/chat/panes/Shell'

import { useOverviewNavigation } from '../AgentOverviewQuickNav'
import { AgentSessionDetailsProvider, AgentSessionDetailsToggle } from '../AgentSessionDetails'

vi.mock('@cherrystudio/ui', async (original) => original())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@renderer/data/hooks/usePreference', () => ({ usePreference: () => [false] }))
vi.mock('@renderer/services/plugins/uiPluginRegistry', () => ({
  uiPluginRegistry: { getExtensions: () => [] },
  useUiPluginRegistrySnapshot: () => {},
  usePluginsI18nVersion: () => {}
}))

function Overview({ focusDestination = false }: { focusDestination?: boolean }) {
  const navigation = useOverviewNavigation(false)
  const panel = useRightPanelState()
  useLayoutEffect(() => {
    if (focusDestination && panel.presentationOpen) screen.getByRole('textbox', { name: 'Composer' }).focus()
  }, [focusDestination, panel.presentationOpen])
  return (
    <>
      <AgentSessionDetailsToggle>
        {navigation.map((item) => (
          <div key={item.id}>{item.content}</div>
        ))}
      </AgentSessionDetailsToggle>
      <output>{panel.presentationOpen ? panel.activePanelId : 'closed'}</output>
      <input aria-label="Composer" />
    </>
  )
}
const capabilities = [
  {
    component: () => null,
    resolve: () => ({ id: 'files', instanceKey: 'files', title: 'Files', readiness: 'ready' as const })
  }
]

describe('Overview shortcuts', () => {
  it.each(['keyboard', 'pointer', 'destination'] as const)(
    'keeps local focus after opening Files (%s)',
    async (mode) => {
      const user = userEvent.setup()
      render(
        <TooltipProvider>
          <RightPanelProvider capabilities={capabilities} scope={null}>
            <AgentSessionDetailsProvider sessionId="task" available>
              <Overview focusDestination={mode === 'destination'} />
            </AgentSessionDetailsProvider>
          </RightPanelProvider>
        </TooltipProvider>
      )
      const trigger = screen.getByRole('button', { name: 'agent.right_pane.tabs.details' })
      act(() => trigger.focus())
      await user.keyboard('{Enter}')
      act(() => screen.getByRole('button', { name: 'agent.right_pane.tabs.files' }).focus())
      if (mode === 'pointer') await user.click(screen.getByRole('button', { name: 'agent.right_pane.tabs.files' }))
      else await user.keyboard('{Enter}')
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
      await waitFor(() =>
        expect(mode === 'destination' ? screen.getByRole('textbox', { name: 'Composer' }) : trigger).toHaveFocus()
      )
      expect(screen.getByRole('status')).toHaveTextContent('files')
      if (mode === 'destination') return
      await user.tab()
      expect(screen.getByRole('textbox', { name: 'Composer' })).toHaveFocus()
    }
  )
})
