import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { useLongPressToContextMenu } from '@renderer/hooks/useLongPress'

function Host({ enabled = true, delay = 500 }: { enabled?: boolean; delay?: number }) {
  const longPress = useLongPressToContextMenu({ enabled, delay })
  return (
    <div
      data-testid="press-area"
      onClickCapture={longPress.onClickCapture}
      onPointerCancel={longPress.onPointerCancel}
      onPointerDown={longPress.onPointerDown}
      onPointerMove={longPress.onPointerMove}
      onPointerUp={longPress.onPointerUp}>
      <button type="button">Row</button>
    </div>
  )
}

function pointer(
  element: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
  init: { clientX?: number; clientY?: number; pointerId?: number; pointerType?: string; isPrimary?: boolean } = {}
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 10,
    clientY: init.clientY ?? 20
  })
  Object.defineProperties(event, {
    pointerId: { value: init.pointerId ?? 1 },
    pointerType: { value: init.pointerType ?? 'touch' },
    isPrimary: { value: init.isPrimary ?? true }
  })
  fireEvent(element, event)
}

describe('useLongPressToContextMenu', () => {
  it('dispatches a synthetic contextmenu after a sustained touch hold', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(<Host />)
      const area = screen.getByTestId('press-area')
      area.addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown', { clientX: 11, clientY: 22 })
      expect(onContextMenu).not.toHaveBeenCalled()

      void act(() => vi.advanceTimersByTime(500))

      expect(onContextMenu).toHaveBeenCalledOnce()
      const dispatched = onContextMenu.mock.calls[0][0] as MouseEvent
      expect(dispatched.clientX).toBe(11)
      expect(dispatched.clientY).toBe(22)
    } finally {
      vi.useRealTimers()
    }
  })

  it('ignores mouse pointers so right-click and drag keep working', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(<Host />)
      const area = screen.getByTestId('press-area')
      area.addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown', { pointerType: 'mouse' })
      void act(() => vi.advanceTimersByTime(1000))

      expect(onContextMenu).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels when the pointer moves beyond tolerance or lifts early', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(<Host />)
      const area = screen.getByTestId('press-area')
      area.addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown', { clientX: 10, clientY: 20 })
      pointer(screen.getByText('Row'), 'pointermove', { clientX: 10 + 11, clientY: 20 })
      void act(() => vi.advanceTimersByTime(1000))
      expect(onContextMenu).not.toHaveBeenCalled()

      pointer(screen.getByText('Row'), 'pointerdown', { clientX: 10, clientY: 20 })
      pointer(screen.getByText('Row'), 'pointerup')
      void act(() => vi.advanceTimersByTime(1000))
      expect(onContextMenu).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels when the pointer is captured away from the row, as drag sensors do', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(<Host />)
      screen.getByTestId('press-area').addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown', { clientX: 10, clientY: 20 })
      // dnd-kit captures the pointer on <body> during a drag, so the row never
      // sees the move: the window-level observer must still cancel the hold.
      const move = new MouseEvent('pointermove', { bubbles: true, cancelable: true, clientX: 10 + 11, clientY: 20 })
      Object.defineProperties(move, {
        pointerId: { value: 1 },
        pointerType: { value: 'touch' },
        isPrimary: { value: true }
      })
      window.dispatchEvent(move)
      void act(() => vi.advanceTimersByTime(1000))

      expect(onContextMenu).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses the release click after a long-press fires', () => {
    vi.useFakeTimers()
    try {
      const onClick = vi.fn()
      render(<Host />)
      const area = screen.getByTestId('press-area')
      area.addEventListener('click', onClick)

      pointer(screen.getByText('Row'), 'pointerdown')
      void act(() => vi.advanceTimersByTime(500))
      fireEvent.click(screen.getByText('Row'))

      expect(onClick).not.toHaveBeenCalled()

      // The next ordinary tap clicks through normally.
      fireEvent.click(screen.getByText('Row'))
      expect(onClick).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('stays idle when disabled', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(<Host enabled={false} />)
      screen.getByTestId('press-area').addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown')
      void act(() => vi.advanceTimersByTime(1000))

      expect(onContextMenu).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
