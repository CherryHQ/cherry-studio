import { fireEvent, render, screen } from '@testing-library/react'
import { type PropsWithChildren, useState } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { BottomPaneHost } from '../BottomPaneHost'

vi.mock('@renderer/utils/style', () => ({
  cn: (...inputs: unknown[]) => inputs.filter(Boolean).join(' ')
}))

vi.mock('@renderer/components/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: PropsWithChildren) => <>{children}</>
}))

vi.mock('motion/react', () => ({
  useReducedMotion: () => true,
  motion: {
    div: function MotionDiv(props: React.HTMLAttributes<HTMLDivElement> & { ref?: React.Ref<HTMLDivElement> }) {
      return <div {...props} />
    }
  }
}))

describe('BottomPaneHost', () => {
  it('delegates bottom height updates and double-click reset through controlled callbacks', () => {
    const onHeightChange = vi.fn()

    function ControlledHost() {
      const [height, setHeight] = useState<number | null>(250)
      return (
        <div data-chat-app-shell-main-region style={{ height: 700, width: 1000 }}>
          <BottomPaneHost
            open
            height={height}
            onHeightChange={(next) => {
              onHeightChange(next)
              setHeight(next)
            }}>
            <div data-testid="bottom-child">Bottom terminal</div>
          </BottomPaneHost>
        </div>
      )
    }

    render(<ControlledHost />)

    const pane = document.querySelector<HTMLElement>('[data-bottom-pane]')
    expect(pane).toHaveAttribute('data-open', 'true')
    expect(screen.getByTestId('bottom-child')).toBeInTheDocument()

    const handle = document.querySelector<HTMLElement>('[data-bottom-pane-resize-handle]')
    expect(handle).not.toBeNull()
    expect(handle).toHaveAttribute('role', 'separator')
    expect(handle).toHaveAttribute('aria-orientation', 'horizontal')
    expect(handle).toHaveAttribute('aria-valuenow', '250')

    fireEvent.keyDown(handle!, { key: 'ArrowUp' })
    expect(onHeightChange).toHaveBeenCalledWith(266)
    expect(handle).toHaveAttribute('aria-valuenow', '266')

    fireEvent.doubleClick(handle!)
    expect(onHeightChange).toHaveBeenLastCalledWith(null)
    expect(handle).toHaveAttribute('aria-valuenow', '240')
  })

  it('supports uncontrolled internal bottom height when no external callback is provided', () => {
    render(
      <BottomPaneHost open minHeight={160} defaultHeight={220}>
        <div data-testid="standalone-bottom">Standalone bottom</div>
      </BottomPaneHost>
    )

    const handle = document.querySelector<HTMLElement>('[data-bottom-pane-resize-handle]')!
    expect(handle).toHaveAttribute('aria-valuenow', '220')
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    expect(handle).toHaveAttribute('aria-valuenow', '236')
    fireEvent.doubleClick(handle)
    expect(handle).toHaveAttribute('aria-valuenow', '220')
  })

  it('calls onDragClose when pointer resize drags past the close overshoot threshold', () => {
    const onDragClose = vi.fn()
    render(
      <BottomPaneHost open onDragClose={onDragClose}>
        <div>Bottom content</div>
      </BottomPaneHost>
    )

    const pane = document.querySelector<HTMLElement>('[data-bottom-pane]')!
    vi.spyOn(pane, 'getBoundingClientRect').mockReturnValue({
      bottom: 800,
      height: 240,
      left: 0,
      right: 1000,
      top: 560,
      width: 1000,
      x: 0,
      y: 560,
      toJSON: () => ({})
    })

    const handle = document.querySelector<HTMLElement>('[data-bottom-pane-resize-handle]')!
    fireEvent.mouseDown(handle, { clientX: 400, clientY: 560 })
    // Moving to clientY=750 yields 50px height (< 180 - 80 = 100px threshold)
    fireEvent.mouseMove(document, { clientX: 400, clientY: 750 })
    fireEvent.mouseUp(document)

    expect(onDragClose).toHaveBeenCalledTimes(1)
  })

  it('marks maximized state above docked right panes and hides the horizontal splitter', () => {
    const { container } = render(
      <BottomPaneHost open maximized>
        <div>Maximized bottom</div>
      </BottomPaneHost>
    )

    const pane = container.querySelector<HTMLElement>('[data-bottom-pane]')
    expect(pane).toHaveAttribute('data-maximized', 'true')
    expect(pane).toHaveAttribute('data-shell-maximized-overlay', '')
    expect(pane?.className).toContain('z-[42]')
    expect(container.querySelector('[data-bottom-pane-resize-handle]')).toBeNull()
  })
})
