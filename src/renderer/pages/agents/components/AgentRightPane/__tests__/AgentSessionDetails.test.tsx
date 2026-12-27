import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { OverviewSection } from '@renderer/components/chat/agent/OverviewSection'
import { TabIdContext } from '@renderer/hooks/tab'
import { MinimalModeContext } from '@renderer/hooks/useMinimalMode'

import { AgentSessionDetailsProvider, AgentSessionDetailsToggle } from '../AgentSessionDetails'
import { useAgentSessionDetails } from '../useAgentSessionDetails'

vi.mock('@cherrystudio/ui', async (original) => original())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

function BackToDetailsButton() {
  const { openDetails } = useAgentSessionDetails()
  return (
    <button type="button" onClick={openDetails}>
      Back to details
    </button>
  )
}

function Fixture({
  session = 'a',
  showProjectGuide,
  available = true,
  width = 1200,
  mode = 'efficiency'
}: {
  session?: string
  showProjectGuide?: boolean
  available?: boolean
  width?: number
  mode?: 'minimal' | 'efficiency'
}) {
  return (
    <TabIdContext value="session-details">
      <MinimalModeContext value={{ enabled: mode === 'minimal', homeTabId: 'session-details' }}>
        <AgentSessionDetailsProvider sessionId={session} available={available} showProjectGuide={showProjectGuide}>
          <div style={{ width }}>
            <BackToDetailsButton />
            <AgentSessionDetailsToggle>
              <button type="button">Content {session}</button>
              <OverviewSection id="running" title="Running" autoExpand>
                Task
              </OverviewSection>
            </AgentSessionDetailsToggle>
            <input aria-label="Composer" />
          </div>
        </AgentSessionDetailsProvider>
      </MinimalModeContext>
    </TabIdContext>
  )
}

const toggle = () => screen.getByRole('button', { name: 'agent.right_pane.tabs.details' })

describe('session details presentation', () => {
  it('targets the overview button only while the project guide applies', () => {
    const view = render(<Fixture showProjectGuide />)
    expect(toggle()).toHaveAttribute('data-onboarding-target', 'agent-project-overview')
    view.rerender(<Fixture />)
    expect(toggle()).not.toHaveAttribute('data-onboarding-target')
  })

  it.each(['efficiency', 'minimal'] as const)(
    'preserves the draft when dismissing details in %s mode',
    async (mode) => {
      const user = userEvent.setup()
      render(<Fixture mode={mode} />)
      const composer = screen.getByRole('textbox', { name: 'Composer' })
      await user.type(composer, 'Unsent message')

      await user.click(toggle())
      expect(screen.getByRole('dialog', { name: 'agent.right_pane.tabs.details' })).toBeInTheDocument()

      await user.click(composer)
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
      expect(composer).toHaveFocus()
      expect(composer).toHaveValue('Unsent message')
    }
  )

  it('opens floating details when returning from the task panel', () => {
    render(<Fixture />)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to details' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('Content a')
  })

  it('keeps composer state across toggle and clears the popup on session or availability changes', () => {
    const view = render(<Fixture />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Unsent message' } })
    fireEvent.click(toggle())
    expect(screen.getByRole('dialog')).toHaveTextContent('Content a')
    view.rerender(<Fixture width={800} />)
    expect(screen.getByRole('dialog')).toHaveTextContent('Content a')
    expect(screen.getByRole('textbox')).toBe(input)
    expect(input).toHaveValue('Unsent message')
    view.rerender(<Fixture width={1200} />)
    expect(screen.getByRole('dialog')).toHaveTextContent('Content a')
    view.rerender(<Fixture session="b" />)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(toggle())
    expect(screen.getByRole('dialog')).toHaveTextContent('Content b')

    view.rerender(<Fixture session="b" available={false} />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    view.rerender(<Fixture session="b" />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens the current session details when returning from a task', () => {
    render(<Fixture session="b" />)
    fireEvent.click(screen.getByRole('button', { name: 'Back to details' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('Content b')
  })

  it('opens by keyboard and returns focus on Escape', async () => {
    const user = userEvent.setup()
    render(<Fixture />)
    act(() => toggle().focus())
    await user.keyboard('{Enter}')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(toggle()).toHaveFocus()
  })

  it('tracks horizontal anchor movement on animation frames without waiting for IntersectionObserver', async () => {
    const rafCallbacks: FrameRequestCallback[] = []
    let nextRafId = 1
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return nextRafId++
    })
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      render(<Fixture />)
      const button = toggle()
      let anchorLeft = 900
      vi.spyOn(button, 'getBoundingClientRect').mockImplementation(() => new DOMRect(anchorLeft, 10, 26, 26))

      fireEvent.click(button)
      const dialog = screen.getByRole('dialog', { name: 'agent.right_pane.tabs.details' })
      const wrapper = dialog.parentElement as HTMLElement
      await waitFor(() => expect(wrapper.style.transform).toContain('translate('))
      const initialTransform = wrapper.style.transform

      // Simulate right-pane width animation shifting the fixed-size trigger button left.
      anchorLeft = 400
      await act(async () => {
        const callbacks = rafCallbacks.splice(0)
        for (const cb of callbacks) cb(16)
      })

      await waitFor(() => expect(wrapper.style.transform).not.toBe(initialTransform))
    } finally {
      rafSpy.mockRestore()
      cancelRafSpy.mockRestore()
    }
  })
})

it('remembers a manual collapse across popup reopen only in the same session', async () => {
  const user = userEvent.setup()
  const view = render(<Fixture />)
  await user.click(toggle())
  await user.click(screen.getByRole('button', { name: 'Running' }))
  await user.keyboard('{Escape}')
  await user.click(toggle())
  expect(screen.getByRole('button', { name: 'Running' })).toHaveAttribute('aria-expanded', 'false')
  view.rerender(<Fixture session="b" />)
  await user.click(toggle())
  expect(screen.getByRole('button', { name: 'Running' })).toHaveAttribute('aria-expanded', 'true')
})
