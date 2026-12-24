import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it } from 'vitest'

import { ConversationGreeting } from '@renderer/components/chat/shell/ConversationGreeting'
import i18n from '@renderer/i18n/resolver'

import { type RightPanelCapability, RightPanelProvider, useRightPanelState } from '../../Shell'
import { PROFILE_PANE_ID, useProfilePaneToggle } from '../useProfilePane'

const profileCapability = {
  component: () => <div>profile content</div>,
  widthPreset: 'profile',
  resolve: () => ({
    id: PROFILE_PANE_ID,
    instanceKey: 'profile',
    title: 'Profile',
    readiness: 'ready',
    headerMode: 'content',
    canMaximize: false
  })
} satisfies RightPanelCapability<object>

const scope = {}

function renderProfileToggle(capabilities: readonly RightPanelCapability<object>[]) {
  return renderHook(() => ({ profile: useProfilePaneToggle(), panel: useRightPanelState() }), {
    wrapper: ({ children }) => (
      <RightPanelProvider capabilities={capabilities} scope={scope}>
        {children}
      </RightPanelProvider>
    )
  }).result
}

describe('conversation profile pane', () => {
  beforeEach(() => {
    MockUseCacheUtils.resetMocks()
  })

  it('opens and closes the pane through the same callback held by a message header', () => {
    const result = renderProfileToggle([profileCapability])
    const toggle = result.current.profile!.toggle

    act(toggle)
    expect(result.current.panel.activePanelId).toBe(PROFILE_PANE_ID)
    expect(result.current.panel.presentationOpen).toBe(true)
    expect(result.current.profile?.active).toBe(true)

    act(toggle)
    expect(result.current.panel.presentationOpen).toBe(false)
    expect(result.current.profile?.active).toBe(false)
  })

  it('offers no toggle when the conversation has no profile pane', () => {
    expect(renderProfileToggle([]).current.profile).toBeNull()
  })

  it('opens and closes the profile from the welcome avatar before any reply', async () => {
    const user = userEvent.setup()
    function EmptyConversation() {
      const panel = useRightPanelState()
      return (
        <>
          <ConversationGreeting profileName="Default Assistant" avatar="😆" title="Start a conversation" />
          {panel.presentationOpen && panel.activePanelId === PROFILE_PANE_ID && <div>Profile is open</div>}
        </>
      )
    }

    render(
      <RightPanelProvider capabilities={[profileCapability]} scope={scope}>
        <EmptyConversation />
      </RightPanelProvider>
    )
    const avatar = screen.getByRole('button', {
      name: i18n.t('chat.profile_pane.open', { name: 'Default Assistant' })
    })
    await user.click(avatar)
    expect(screen.getByText('Profile is open')).toBeVisible()
    await user.click(avatar)
    expect(screen.queryByText('Profile is open')).not.toBeInTheDocument()
  })
})
