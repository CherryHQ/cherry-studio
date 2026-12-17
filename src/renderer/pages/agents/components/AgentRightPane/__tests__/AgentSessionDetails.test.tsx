import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { TooltipProvider } from '@cherrystudio/ui'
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
  available = true,
  width = 1200,
  mode = 'efficiency'
}: {
  session?: string
  available?: boolean
  width?: number
  mode?: 'minimal' | 'efficiency'
}) {
  return (
    <TabIdContext value="session-details">
      <MinimalModeContext value={{ enabled: mode === 'minimal', homeTabId: 'session-details' }}>
        <TooltipProvider>
          <AgentSessionDetailsProvider sessionId={session} available={available}>
            <div style={{ width }}>
              <BackToDetailsButton />
              <AgentSessionDetailsToggle>
                <button type="button">Content {session}</button>
              </AgentSessionDetailsToggle>
              <input aria-label="Composer" />
            </div>
          </AgentSessionDetailsProvider>
        </TooltipProvider>
      </MinimalModeContext>
    </TabIdContext>
  )
}

const toggle = () => screen.getByRole('button', { name: 'agent.right_pane.tabs.details' })

describe('session details presentation', () => {
  it('waits 800ms before showing the details tooltip below the toolbar button', async () => {
    const measure = (element: Element) => {
      if (element === document.documentElement || element === document.body) return new DOMRect(0, 0, 1280, 800)
      if (element.matches('button')) return new DOMRect(1100, 60, 28, 28)
      if (element.matches('[data-radix-popper-content-wrapper], [data-slot="tooltip-content"]'))
        return new DOMRect(0, 0, 160, 32)
      return new DOMRect(0, 0, 0, 0)
    }
    vi.useFakeTimers()
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return measure(this)
    })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      return measure(this).width
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return measure(this).height
    })
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) {
      return measure(this).width
    })
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
      return measure(this).height
    })

    try {
      render(<Fixture />)
      fireEvent.pointerMove(toggle(), { pointerType: 'mouse' })
      await act(() => vi.advanceTimersByTimeAsync(799))
      expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()

      await act(() => vi.advanceTimersByTimeAsync(1))
      const tooltip = screen.getByRole('tooltip', { name: 'agent.right_pane.tabs.details' })
      expect(tooltip.closest('[data-slot="tooltip-content"]')).toHaveAttribute('data-side', 'bottom')
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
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

  // Catches remounting the composer during layout changes and stale session popup content.
  it('keeps composer state while resizing and clears the popup on session or availability changes', () => {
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

  // Real Radix verifies Escape and focus restoration, which the global UI stand-in cannot prove.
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
})
