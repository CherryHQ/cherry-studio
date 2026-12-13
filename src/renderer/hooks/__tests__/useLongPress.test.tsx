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

function touch(element: Element, type: 'touchstart' | 'touchend' | 'touchcancel', identifier = 7) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'changedTouches', { value: [{ target: element, identifier }] })
  fireEvent(element, event)
  return event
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
      screen.getByRole('button', { name: 'Row' }).focus()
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

  it.each([{ key: 'Escape' }, { key: 'F', metaKey: true, shiftKey: true }])(
    'cancels a pending hold when interrupted by $key',
    (key) => {
      vi.useFakeTimers()
      try {
        render(<Host />)
        const row = screen.getByRole('button', { name: 'Row' })
        const onContextMenu = vi.fn()
        row.addEventListener('contextmenu', onContextMenu)

        pointer(row, 'pointerdown')
        void act(() => vi.advanceTimersByTime(120))
        fireEvent.keyDown(document, key)
        void act(() => vi.advanceTimersByTime(500))
        pointer(row, 'pointerup')
        expect(onContextMenu).not.toHaveBeenCalled()

        pointer(row, 'pointerdown')
        void act(() => vi.advanceTimersByTime(500))
        expect(onContextMenu).toHaveBeenCalledOnce()
      } finally {
        vi.useRealTimers()
      }
    }
  )

  it('keeps focus in search when focus leaves a pending hold', () => {
    vi.useFakeTimers()
    try {
      render(
        <>
          <Host />
          <input aria-label="Search" />
        </>
      )
      const row = screen.getByRole('button', { name: 'Row' })
      const search = screen.getByRole('textbox', { name: 'Search' })
      const onContextMenu = vi.fn(() => row.focus())
      row.addEventListener('contextmenu', onContextMenu)

      pointer(row, 'pointerdown')
      touch(row, 'touchstart')
      touch(search, 'touchstart', 8)
      row.focus()
      void act(() => vi.advanceTimersByTime(120))
      search.focus()
      void act(() => vi.advanceTimersByTime(500))
      pointer(row, 'pointerup')
      expect(onContextMenu).not.toHaveBeenCalled()
      expect(search).toHaveFocus()
      expect(touch(row, 'touchend', 8).defaultPrevented).toBe(false)
      expect(touch(row, 'touchend').defaultPrevented).toBe(true)
      expect(touch(row, 'touchend').defaultPrevented).toBe(false)
      pointer(search, 'pointerdown', { pointerType: 'mouse' })
      expect(fireEvent.click(search)).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['new press', 'touch cancellation', 'unmount'])('releases interrupted-touch suppression on %s', (cleanup) => {
    const renderResult = render(<Host />)
    const row = screen.getByRole('button', { name: 'Row' })
    pointer(row, 'pointerdown')
    touch(row, 'touchstart')
    fireEvent.keyDown(document, { key: 'Escape' })

    if (cleanup === 'new press') pointer(row, 'pointerdown', { pointerType: 'mouse' })
    if (cleanup === 'touch cancellation') touch(row, 'touchcancel')
    if (cleanup === 'unmount') renderResult.unmount()
    expect(touch(row, 'touchend').defaultPrevented).toBe(false)
  })

  it('cancels a pending hold when the window loses focus', () => {
    vi.useFakeTimers()
    try {
      render(<Host />)
      const row = screen.getByRole('button', { name: 'Row' })
      const onContextMenu = vi.fn()
      row.addEventListener('contextmenu', onContextMenu)

      pointer(row, 'pointerdown')
      fireEvent.blur(window)
      void act(() => vi.advanceTimersByTime(500))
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
