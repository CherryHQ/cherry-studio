// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Slider } from '../slider'

function Controlled({
  snapOnRelease = true,
  onValueCommit
}: {
  snapOnRelease?: boolean
  onValueCommit?: (value: number[]) => void
}) {
  const [value, setValue] = useState([0])
  return (
    <>
      <Slider
        aria-label="Effort track"
        getThumbAriaLabel={() => 'Effort'}
        min={0}
        max={5}
        value={value}
        snapOnRelease={snapOnRelease}
        onValueChange={setValue}
        onValueCommit={onValueCommit}
      />
      <output aria-label="Selected effort">{value[0]}</output>
    </>
  )
}

beforeEach(() => {
  vi.stubGlobal('PointerEvent', MouseEvent)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 500,
    bottom: 20,
    width: 500,
    height: 20,
    toJSON: () => ({})
  })
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  HTMLElement.prototype.setPointerCapture = vi.fn()
  HTMLElement.prototype.releasePointerCapture = vi.fn()
  HTMLElement.prototype.hasPointerCapture = () => true
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('Slider release snapping', () => {
  it('tracks fractional pointer positions without sending fractional selections, then settles on release', () => {
    render(<Controlled />)
    const thumb = screen.getByRole('slider', { name: 'Effort' })
    fireEvent.pointerDown(thumb, { button: 0, clientX: 0 })
    fireEvent.pointerMove(thumb, { clientX: 235 })
    expect(thumb).toHaveAttribute('aria-valuenow', '2.35')
    expect(screen.getByLabelText('Selected effort')).toHaveTextContent('2')
    fireEvent.pointerUp(thumb, { clientX: 235 })
    fireEvent.lostPointerCapture(thumb)
    expect(thumb).toHaveAttribute('aria-valuenow', '2')
  })

  it('settles after cancellation and still allows full-step keyboard changes', async () => {
    const user = userEvent.setup()
    render(<Controlled />)
    const thumb = screen.getByRole('slider', { name: 'Effort' })
    fireEvent.pointerDown(thumb, { button: 0 })
    fireEvent.pointerMove(thumb, { clientX: 270 })
    fireEvent.pointerCancel(thumb)
    expect(thumb).toHaveAttribute('aria-valuenow', '3')
    thumb.focus()
    await user.keyboard('{ArrowRight}')
    expect(screen.getByLabelText('Selected effort')).toHaveTextContent('4')
    await user.keyboard('{End}')
    expect(screen.getByLabelText('Selected effort')).toHaveTextContent('5')
  })

  it('keeps immediate step snapping when the option is disabled', () => {
    render(<Controlled snapOnRelease={false} />)
    const thumb = screen.getByRole('slider', { name: 'Effort' })
    fireEvent.pointerDown(thumb, { button: 0 })
    fireEvent.pointerMove(thumb, { clientX: 235 })
    expect(thumb).toHaveAttribute('aria-valuenow', '2')
    expect(screen.getByLabelText('Selected effort')).toHaveTextContent('2')
  })
  it('clicks the track and commits a snapped value exactly once', () => {
    const onValueChange = vi.fn()
    const onValueCommit = vi.fn()
    render(
      <Slider
        aria-label="Track"
        getThumbAriaLabel={() => 'Effort'}
        defaultValue={[0]}
        min={0}
        max={5}
        snapOnRelease
        onValueChange={onValueChange}
        onValueCommit={onValueCommit}
      />
    )
    const track = screen.getByLabelText('Track')
    fireEvent.pointerDown(track, { button: 0, clientX: 360 })
    fireEvent.pointerUp(track, { clientX: 360 })
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '4')
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith([4])
    expect(onValueCommit).toHaveBeenCalledExactlyOnceWith([4])
  })

  it.each(['pointerUp', 'pointerCancel', 'lostPointerCapture'] as const)(
    'restores a rejected controlled selection after %s',
    (finish) => {
      const onValueChange = vi.fn()
      const onValueCommit = vi.fn()
      render(
        <Slider value={[3]} min={0} max={5} snapOnRelease onValueChange={onValueChange} onValueCommit={onValueCommit} />
      )
      const thumb = screen.getByRole('slider')
      fireEvent.pointerDown(thumb, { button: 0, clientX: 300 })
      fireEvent.pointerMove(thumb, { clientX: 100 })
      expect(onValueChange).toHaveBeenLastCalledWith([1])
      fireEvent[finish](thumb)
      expect(thumb).toHaveAttribute('aria-valuenow', '3')
      expect(onValueCommit).not.toHaveBeenCalled()
    }
  )

  it.each([false, true])('does not commit without a net change (round trip: %s)', (roundTrip) => {
    const onValueCommit = vi.fn()
    render(<Slider defaultValue={[2]} min={0} max={5} snapOnRelease onValueCommit={onValueCommit} />)
    const thumb = screen.getByRole('slider')
    fireEvent.pointerDown(thumb, { button: 0, clientX: 200 })
    if (roundTrip) {
      fireEvent.pointerMove(thumb, { clientX: 450 })
      fireEvent.pointerMove(thumb, { clientX: 200 })
    }
    fireEvent.pointerUp(thumb)
    expect(thumb).toHaveAttribute('aria-valuenow', '2')
    expect(onValueCommit).not.toHaveBeenCalled()
  })

  it('commits an accepted controlled click when pointer events share a render batch', () => {
    const onValueCommit = vi.fn()
    render(<Controlled onValueCommit={onValueCommit} />)
    const track = screen.getByLabelText('Effort track')
    act(() => {
      fireEvent.pointerDown(track, { button: 0, clientX: 360 })
      fireEvent.pointerUp(track)
    })
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '4')
    expect(screen.getByLabelText('Selected effort')).toHaveTextContent('4')
    expect(onValueCommit).toHaveBeenCalledExactlyOnceWith([4])
  })

  it.each([{ dir: 'rtl' as const }, { inverted: true }])('preserves reversed pointer direction: %j', (props) => {
    const onValueChange = vi.fn()
    render(
      <Slider
        {...props}
        aria-label="Track"
        defaultValue={[0]}
        min={0}
        max={5}
        snapOnRelease
        onValueChange={onValueChange}
      />
    )
    const track = screen.getByLabelText('Track')
    fireEvent.pointerDown(track, { button: 0, clientX: 100 })
    fireEvent.pointerUp(track)
    expect(onValueChange).toHaveBeenLastCalledWith([4])
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuenow', '4')
  })

  it('preserves vertical pointer direction and ignores disabled input', () => {
    const onValueChange = vi.fn()
    const { rerender } = render(
      <Slider
        aria-label="Track"
        orientation="vertical"
        defaultValue={[0]}
        min={0}
        max={5}
        snapOnRelease
        onValueChange={onValueChange}
      />
    )
    fireEvent.pointerDown(screen.getByLabelText('Track'), { button: 0, clientY: 4 })
    fireEvent.pointerUp(screen.getByLabelText('Track'))
    expect(onValueChange).toHaveBeenLastCalledWith([4])
    rerender(
      <Slider
        aria-label="Track"
        orientation="vertical"
        value={[4]}
        disabled
        min={0}
        max={5}
        snapOnRelease
        onValueChange={onValueChange}
      />
    )
    onValueChange.mockClear()
    fireEvent.pointerDown(screen.getByLabelText('Track'), { button: 0, clientY: 18 })
    fireEvent.pointerMove(screen.getByLabelText('Track'), { clientY: 20 })
    fireEvent.pointerUp(screen.getByLabelText('Track'))
    expect(onValueChange).not.toHaveBeenCalled()
  })
})
