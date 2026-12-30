import { act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ConversationIdentityCapsule } from '../ConversationIdentityCapsule'
import { ConversationTopBarLayout } from '../ConversationTopBarLayout'

vi.unmock('@cherrystudio/ui')

const NAME = 'Travel assistant'
const TITLE = 'A weekend in Hangzhou'
// Room the capsule needs for its avatar, plus the smallest name and title it may be clipped to.
const AVATAR = 30
const MIN_NAME = 60
const MIN_TITLE = 60

let barWidth = 0
let endWidth = 0
let clippedText: string | undefined
let resizeCallbacks: Set<() => void>

const isCapsule = (element: HTMLElement) => element.matches('[data-ui~="chat.identity-capsule"]')

/** jsdom has no layout, so this answers the measurements a browser would give at the current widths. */
function stubLayout() {
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => endWidth)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute('data-conversation-shell-topbar')) return barWidth
    return isCapsule(this) ? barWidth - endWidth : 100
  })
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
    if (!isCapsule(this)) return this.textContent === clippedText ? 200 : 100
    const nameShown = !this.querySelector('.sr-only')
    const titleShown = this.textContent?.includes(TITLE)
    return Math.max(this.clientWidth, AVATAR + (nameShown ? MIN_NAME : 0) + (titleShown ? MIN_TITLE : 0))
  })
}

const renderBar = (title: string | undefined = TITLE) => (
  <ConversationTopBarLayout
    end={<button type="button">Tools</button>}
    center={
      <ConversationIdentityCapsule name={NAME} title={title}>
        {({ iconOnly, nameRef }) => (
          <button type="button">
            <span ref={nameRef} className={iconOnly ? 'sr-only' : undefined}>
              {NAME}
            </span>
          </button>
        )}
      </ConversationIdentityCapsule>
    }
  />
)

const resizeTo = (width: number, end = endWidth) => {
  barWidth = width
  endWidth = end
  act(() => resizeCallbacks.forEach((callback) => callback()))
}
const nameHidden = () => screen.getByText(NAME).classList.contains('sr-only')

describe('ConversationIdentityCapsule', () => {
  beforeEach(() => {
    barWidth = 500
    endWidth = 50
    clippedText = undefined
    resizeCallbacks = new Set()
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly callback: () => void
        constructor(callback: ResizeObserverCallback) {
          this.callback = () => callback([], this)
        }
        observe() {
          resizeCallbacks.add(this.callback)
        }
        unobserve() {}
        disconnect() {
          resizeCallbacks.delete(this.callback)
        }
      }
    )
    stubLayout()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('drops the title before the name as the bar narrows, and restores both when it widens', () => {
    render(renderBar())
    expect(screen.getByText(TITLE)).toBeInTheDocument()

    resizeTo(160)
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument()
    expect(nameHidden()).toBe(false)

    resizeTo(100)
    expect(nameHidden()).toBe(true)
    expect(screen.getByRole('button', { name: NAME })).toBeInTheDocument()

    resizeTo(500)
    expect(screen.getByText(TITLE)).toBeInTheDocument()
    expect(nameHidden()).toBe(false)
  })

  it('makes room when only the tools at the end grow', () => {
    render(renderBar())
    resizeTo(500, 380)
    expect(screen.queryByText(TITLE)).not.toBeInTheDocument()
    resizeTo(500, 50)
    expect(screen.getByText(TITLE)).toBeInTheDocument()
  })

  it.each(['hover', 'keyboard focus'])('shows the full name and title on %s when text is clipped', async (input) => {
    clippedText = TITLE
    const user = userEvent.setup()
    render(renderBar())

    if (input === 'hover') await user.hover(screen.getByRole('button', { name: NAME }))
    else await user.tab()
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip).toHaveTextContent(NAME)
    expect(tooltip).toHaveTextContent(TITLE)
  })

  it('has no tooltip when everything is readable', async () => {
    const user = userEvent.setup()
    render(renderBar())
    await user.tab()
    expect(screen.getByRole('button', { name: NAME })).toHaveFocus()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })
})
