import { fireEvent, render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { TerminalOutput } from '../TerminalOutput'

function renderOutput(streaming: boolean) {
  const { container, rerender } = render(<TerminalOutput content="first" streaming={streaming} />)
  const viewport = container.querySelector<HTMLDivElement>('[data-slot="scroll-area-viewport"]')!
  // Give jsdom a two-line viewport with a fixed line height.
  Object.defineProperties(viewport, {
    clientHeight: { value: 40 },
    scrollHeight: { get: () => (viewport.textContent?.split('\n').length ?? 0) * 20 }
  })
  return {
    viewport,
    update(lines: number, live = streaming) {
      rerender(
        <TerminalOutput content={Array.from({ length: lines }, (_, i) => String(i)).join('\n')} streaming={live} />
      )
    }
  }
}

describe('TerminalOutput', () => {
  it('follows live output until the reader scrolls up, then resumes at the bottom through the last line', () => {
    const { viewport, update } = renderOutput(true)
    update(6)
    expect(viewport.scrollTop).toBe(80)
    fireEvent.scroll(viewport, { target: { scrollTop: 20 } })
    update(8)
    expect(viewport.scrollTop).toBe(20)
    // The next chunk can render before the browser dispatches the scroll event.
    viewport.scrollTop = 119.5
    update(9)
    expect(viewport.scrollTop).toBe(140)
    update(10, false)
    expect(viewport.scrollTop).toBe(160)
  })

  it('preserves the reading position when a paused command finishes', () => {
    const { viewport, update } = renderOutput(true)
    update(6)
    fireEvent.scroll(viewport, { target: { scrollTop: 30 } })
    update(10, false)
    expect(viewport.scrollTop).toBe(30)
  })

  it('opens a completed result at the start even when its contents load later', () => {
    const { viewport, update } = renderOutput(false)
    update(10)
    expect(viewport.scrollTop).toBe(0)
  })
})
