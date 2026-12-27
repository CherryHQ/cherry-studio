import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ConversationGreeting } from '@renderer/components/chat/shell/ConversationGreeting'
import i18n from '@renderer/i18n/resolver'

import { type RightPanelCapability, RightPanelProvider, RightPanelShortcut, useRightPanelState } from '../../Shell'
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

  it('keeps the profile action usable and focused when the welcome content yields and returns', async () => {
    const user = userEvent.setup()
    const resizeCallbacks: ResizeObserverCallback[] = []
    const resizeObserver = vi.spyOn(globalThis, 'ResizeObserver').mockImplementation(
      class {
        constructor(callback: ResizeObserverCallback) {
          resizeCallbacks.push(callback)
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    )
    let availableHeight = 96
    // JSDOM has no layout. Model the space above the dock and the greeting's intrinsic height.
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.dataset.testid === 'conversation-greeting') return new DOMRect(0, 0, 300, 92)
        if (this.firstElementChild?.getAttribute('data-testid') === 'conversation-greeting') {
          return new DOMRect(0, 0, 300, availableHeight)
        }
        return new DOMRect()
      })
    const label = i18n.t('chat.profile_pane.open', { name: 'Default Assistant' })
    const view = render(
      <RightPanelProvider capabilities={[profileCapability]} scope={scope}>
        <RightPanelShortcut tab={PROFILE_PANE_ID} label={label} icon={null} />
        <ConversationGreeting avatar="😆" title="Start a conversation" />
      </RightPanelProvider>
    )
    try {
      const greeting = screen.getByTestId('conversation-greeting')
      const shortcut = screen.getByRole('button', { name: label })
      expect(greeting).not.toHaveAttribute('inert')
      await user.tab()
      expect(shortcut).toHaveFocus()

      const resize = (height: number) => {
        availableHeight = height
        act(() => {
          for (const callback of resizeCallbacks) callback([], {} as ResizeObserver)
        })
      }

      resize(40)
      expect(greeting).toHaveAttribute('inert')
      expect(shortcut).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(shortcut).toHaveAttribute('aria-pressed', 'true')

      resize(96)
      expect(greeting).not.toHaveAttribute('inert')
      expect(shortcut).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(shortcut).toHaveAttribute('aria-pressed', 'false')
    } finally {
      view.unmount()
      rect.mockRestore()
      resizeObserver.mockRestore()
    }
  })
})
