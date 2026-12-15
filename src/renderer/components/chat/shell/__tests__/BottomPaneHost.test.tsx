import { fireEvent, render, screen } from '@testing-library/react'
import type { PropsWithChildren } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { BottomPaneHost } from '../BottomPaneHost'

const persistCacheMock = vi.hoisted(() => ({
  byKey: {} as Record<string, unknown>,
  windowByKey: {} as Record<string, unknown>
}))

vi.mock('@renderer/utils/style', () => ({
  cn: (...inputs: unknown[]) => inputs.filter(Boolean).join(' ')
}))

vi.mock('@renderer/components/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: PropsWithChildren) => <>{children}</>
}))

vi.mock('@renderer/hooks/useWindowScopedPersistCache', () => ({
  useWindowScopedPersistCache: vi.fn((key: string) => [
    persistCacheMock.byKey[key] ?? null,
    (value: unknown) => {
      persistCacheMock.byKey[key] = value
    }
  ])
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
  beforeEach(() => {
    persistCacheMock.byKey = {}
    persistCacheMock.windowByKey = {}
  })

  it('persists bottom height via keyboard resize and double-click resets only bottom axis', () => {
    persistCacheMock.byKey['ui.chat.artifact_pane.width'] = 520
    persistCacheMock.byKey['ui.agent.workbench.right_width_custom'] = true
    persistCacheMock.byKey['ui.agent.workbench.bottom_height'] = 250

    render(
      <div data-chat-app-shell-main-region style={{ height: 700, width: 1000 }}>
        <BottomPaneHost open>
          <div data-testid="bottom-child">Bottom terminal</div>
        </BottomPaneHost>
      </div>
    )

    const pane = document.querySelector<HTMLElement>('[data-bottom-pane]')
    expect(pane).toHaveAttribute('data-open', 'true')
    expect(screen.getByTestId('bottom-child')).toBeInTheDocument()

    const handle = document.querySelector<HTMLElement>('[data-bottom-pane-resize-handle]')
    expect(handle).not.toBeNull()
    expect(handle).toHaveAttribute('role', 'separator')
    expect(handle).toHaveAttribute('aria-orientation', 'horizontal')

    fireEvent.keyDown(handle!, { key: 'ArrowUp' })
    expect(persistCacheMock.byKey['ui.agent.workbench.bottom_height']).toBe(266)
    expect(persistCacheMock.byKey['ui.chat.artifact_pane.width']).toBe(520)

    fireEvent.doubleClick(handle!)
    expect(persistCacheMock.byKey['ui.agent.workbench.bottom_height']).toBeNull()
    expect(persistCacheMock.byKey['ui.agent.workbench.right_width_custom']).toBe(true)
    expect(persistCacheMock.byKey['ui.chat.artifact_pane.width']).toBe(520)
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
