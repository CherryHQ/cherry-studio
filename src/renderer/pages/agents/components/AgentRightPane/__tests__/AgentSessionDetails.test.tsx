import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { TooltipProvider } from '@cherrystudio/ui'

import {
  AgentSessionDetailsLayout,
  AgentSessionDetailsProvider,
  AgentSessionDetailsToggle
} from '../AgentSessionDetails'
import { useAgentSessionDetails } from '../useAgentSessionDetails'

vi.mock('@cherrystudio/ui', async (original) => original())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

function SizeControls() {
  const { measure, openDetails } = useAgentSessionDetails()
  return (
    <>
      <button type="button" onClick={() => measure(1200, 800)}>
        Wide
      </button>
      <button type="button" onClick={() => measure(800, 800)}>
        Narrow
      </button>
      <button type="button" onClick={openDetails}>
        Back to details
      </button>
    </>
  )
}

function Fixture({ session = 'a', available = true }: { session?: string; available?: boolean }) {
  const details = (
    <div>
      <button type="button">Content {session}</button>
    </div>
  )
  return (
    <TooltipProvider>
      <AgentSessionDetailsProvider sessionId={session} available={available}>
        <SizeControls />
        <AgentSessionDetailsToggle>{details}</AgentSessionDetailsToggle>
        <AgentSessionDetailsLayout details={details}>
          <input aria-label="Composer" />
        </AgentSessionDetailsLayout>
      </AgentSessionDetailsProvider>
    </TooltipProvider>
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

  it('always renders overview as a floating popover rather than a docked sidebar', () => {
    render(<Fixture />)
    fireEvent.click(screen.getByText('Wide'))
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(toggle())
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'agent.right_pane.tabs.details' })).toBeInTheDocument()
    expect(toggle()).toHaveAttribute('aria-expanded', 'true')

    fireEvent.click(toggle())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')

    fireEvent.click(screen.getByText('Back to details'))
    expect(screen.getByRole('dialog', { name: 'agent.right_pane.tabs.details' })).toBeInTheDocument()
  })

  it('keeps composer state across toggle and clears the popup on session or availability changes', () => {
    const view = render(<Fixture />)
    const input = screen.getByRole('textbox')
    fireEvent.change(input, { target: { value: 'Unsent message' } })
    fireEvent.click(toggle())
    expect(screen.getByRole('dialog')).toHaveTextContent('Content a')
    expect(screen.getByRole('textbox')).toBe(input)
    expect(input).toHaveValue('Unsent message')

    view.rerender(<Fixture session="b" />)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(toggle())
    expect(screen.getByRole('dialog')).toHaveTextContent('Content b')

    view.rerender(<Fixture session="b" available={false} />)
    expect(screen.queryByRole('dialog')).toBeNull()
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

  it('does not dismiss the popover when interacting with a nested modal dialog', async () => {
    const user = userEvent.setup()
    render(
      <TooltipProvider>
        <AgentSessionDetailsProvider sessionId="a" available>
          <AgentSessionDetailsToggle>
            <div>Overview content</div>
          </AgentSessionDetailsToggle>
        </AgentSessionDetailsProvider>
        <div data-slot="dialog-content" role="dialog" aria-label="Nested dialog">
          <button type="button">Dialog action</button>
        </div>
      </TooltipProvider>
    )

    await user.click(toggle())
    expect(screen.getByRole('dialog', { name: 'agent.right_pane.tabs.details' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Dialog action' }))
    expect(screen.getByRole('dialog', { name: 'agent.right_pane.tabs.details' })).toBeInTheDocument()

    await user.keyboard('{Escape}')
    expect(screen.getByRole('dialog', { name: 'agent.right_pane.tabs.details' })).toBeInTheDocument()
  })
})
