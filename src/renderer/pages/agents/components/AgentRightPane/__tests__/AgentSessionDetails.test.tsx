import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { TooltipProvider } from '@cherrystudio/ui'

import { AgentSessionDetailsProvider, AgentSessionDetailsToggle } from '../AgentSessionDetails'
import { OverviewSection } from '../OverviewSection'
import { useAgentSessionDetails } from '../useAgentSessionDetails'

vi.mock('@cherrystudio/ui', async (original) => original())
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))

function BackToDetails() {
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
  width = 1200
}: {
  session?: string
  showProjectGuide?: boolean
  available?: boolean
  width?: number
}) {
  return (
    <TooltipProvider>
      <AgentSessionDetailsProvider sessionId={session} available={available} showProjectGuide={showProjectGuide}>
        <div style={{ width }}>
          <BackToDetails />
          <AgentSessionDetailsToggle>
            <button type="button">Content {session}</button>
            <OverviewSection id="running" title="Running" autoExpand>
              Task
            </OverviewSection>
          </AgentSessionDetailsToggle>
          <input aria-label="Composer" />
        </div>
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
      render(<Fixture showProjectGuide />)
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

  it('targets the overview button only while the project guide applies', () => {
    const view = render(<Fixture showProjectGuide />)
    expect(toggle()).toHaveAttribute('data-onboarding-target', 'agent-project-overview')
    view.rerender(<Fixture />)
    expect(toggle()).not.toHaveAttribute('data-onboarding-target')
  })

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
