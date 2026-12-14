import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { translation } from '../settings'
import { StreamText } from '../StreamText'

describe('stream presentation', () => {
  afterEach(() => vi.useRealTimers())

  it('holds the announcement until the unpunctuated tail is visible and keeps settled edits immediate', async () => {
    vi.useFakeTimers()
    const settled = vi.fn()
    const text = 'A final phrase without a stop'
    const view = render(<StreamText settings={translation} source={text} live onSettled={settled} />)
    const region = view.container.querySelector('[aria-live="polite"]')
    expect(region).toHaveAttribute('aria-busy', 'true')
    expect(region).toHaveAttribute('aria-atomic', 'true')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(650)
    })
    expect(region).toBeEmptyDOMElement()
    view.rerender(<StreamText settings={translation} source={text} live={false} onSettled={settled} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(305)
    })
    expect(region).toHaveTextContent(text)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(64)
    })
    expect(region).toHaveAttribute('aria-busy', 'false')
    view.rerender(<StreamText settings={translation} source="Edited answer" live={false} onSettled={settled} />)
    expect(region).toHaveTextContent('Edited answer')
    expect(settled.mock.calls).toEqual([[false], [true]])
  })

  it('shows history immediately without replaying the answer on a parent render', () => {
    const view = render(<StreamText source="Saved reply" live={false} />)
    expect(view.container).toHaveTextContent('Saved reply')
    view.rerender(<StreamText source="Saved reply" live={false} />)
    expect(view.container.querySelector('[aria-busy=true]')).toBeNull()
    expect(view.container).toHaveTextContent('Saved reply')
  })
})
