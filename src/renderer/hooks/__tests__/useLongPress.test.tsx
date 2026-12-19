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

  it('cancels when Escape is pressed during a hold', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(<Host />)
      screen.getByTestId('press-area').addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown')
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      void act(() => vi.advanceTimersByTime(500))

      expect(onContextMenu).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels when another shortcut such as Meta+Shift+F is pressed during a hold', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(<Host />)
      screen.getByTestId('press-area').addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown')
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true, bubbles: true, cancelable: true })
      )
      void act(() => vi.advanceTimersByTime(500))

      expect(onContextMenu).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels when focus moves outside the press area during a hold', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(
        <>
          <Host />
          <input data-testid="outside" />
        </>
      )
      screen.getByTestId('press-area').addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown')
      fireEvent.focusIn(screen.getByTestId('outside'))
      void act(() => vi.advanceTimersByTime(500))

      expect(onContextMenu).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the hold alive when focus stays inside the press area', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(<Host />)
      screen.getByTestId('press-area').addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown')
      fireEvent.focusIn(screen.getByText('Row'))
      void act(() => vi.advanceTimersByTime(500))

      expect(onContextMenu).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels when the window loses focus during a hold', () => {
    vi.useFakeTimers()
    try {
      const onContextMenu = vi.fn()
      render(<Host />)
      screen.getByTestId('press-area').addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown')
      window.dispatchEvent(new Event('blur'))
      void act(() => vi.advanceTimersByTime(500))

      expect(onContextMenu).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('suppresses compatibility mousedown and click on a new overlay when an interrupted hold is released', () => {
    vi.useFakeTimers()
    const observedDefaultPrevented: boolean[] = []
    const observeMouseDown = (event: MouseEvent) => {
      observedDefaultPrevented.push(event.defaultPrevented)
    }
    try {
      const onContextMenu = vi.fn()
      const mdSpy = vi.fn()
      const clickSpy = vi.fn()
      render(
        <>
          <Host />
          <div data-testid="overlay" onMouseDown={mdSpy} onClick={clickSpy} />
        </>
      )
      screen.getByTestId('press-area').addEventListener('contextmenu', onContextMenu)

      pointer(screen.getByText('Row'), 'pointerdown')
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true, bubbles: true, cancelable: true })
      )
      void act(() => vi.advanceTimersByTime(600))
      expect(onContextMenu).not.toHaveBeenCalled()

      pointer(screen.getByText('Row'), 'pointerup')
      window.addEventListener('mousedown', observeMouseDown, { capture: true })

      const overlay = screen.getByTestId('overlay')
      fireEvent.mouseDown(overlay)
      fireEvent.click(overlay)

      expect(mdSpy).not.toHaveBeenCalled()
      expect(clickSpy).not.toHaveBeenCalled()
      expect(observedDefaultPrevented).toEqual([true])
    } finally {
      window.removeEventListener('mousedown', observeMouseDown, { capture: true })
      vi.useRealTimers()
    }
  })

  it('disarms release suppression after one suppressed click or on the next pointerdown', () => {
    vi.useFakeTimers()
    try {
      const clickSpy = vi.fn()
      render(
        <>
          <Host />
          <div data-testid="overlay" onClick={clickSpy} />
        </>
      )
      const overlay = screen.getByTestId('overlay')

      pointer(screen.getByText('Row'), 'pointerdown')
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true, bubbles: true, cancelable: true })
      )
      pointer(screen.getByText('Row'), 'pointerup')
      fireEvent.click(overlay)
      expect(clickSpy).not.toHaveBeenCalled()

      fireEvent.click(overlay)
      expect(clickSpy).toHaveBeenCalledTimes(1)

      pointer(screen.getByText('Row'), 'pointerdown')
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true, bubbles: true, cancelable: true })
      )
      pointer(screen.getByText('Row'), 'pointerup')
      pointer(overlay, 'pointerdown', { pointerType: 'mouse' })
      fireEvent.click(overlay)
      expect(clickSpy).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not suppress clicks when an interrupted hold ends with pointercancel', () => {
    vi.useFakeTimers()
    try {
      const clickSpy = vi.fn()
      render(
        <>
          <Host />
          <div data-testid="overlay" onClick={clickSpy} />
        </>
      )

      pointer(screen.getByText('Row'), 'pointerdown', { pointerId: 1 })
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      pointer(screen.getByText('Row'), 'pointercancel', { pointerId: 1 })

      fireEvent.click(screen.getByTestId('overlay'))
      expect(clickSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('disarms release suppression after 400ms if no compatibility click arrives', () => {
    vi.useFakeTimers()
    try {
      const clickSpy = vi.fn()
      render(
        <>
          <Host />
          <div data-testid="overlay" onClick={clickSpy} />
        </>
      )

      pointer(screen.getByText('Row'), 'pointerdown')
      window.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true, bubbles: true, cancelable: true })
      )
      pointer(screen.getByText('Row'), 'pointerup')

      void act(() => vi.advanceTimersByTime(400))

      fireEvent.click(screen.getByTestId('overlay'))
      expect(clickSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
