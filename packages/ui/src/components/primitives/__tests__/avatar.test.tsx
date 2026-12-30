// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { Avatar, AvatarFallback, AvatarImage } from '../avatar'

// Radix decides an image is `loaded` via `image.complete && image.naturalWidth > 0`. jsdom never
// actually loads images, so stub `window.Image` to drive sync-loaded, slow-loading, and errored paths.
const imageInstances: StubImage[] = []

class StubImage {
  complete = false
  naturalWidth = 0
  listeners: Record<string, Array<(event?: unknown) => void>> = {}
  private _src = ''
  constructor() {
    imageInstances.push(this)
  }
  addEventListener(type: string, fn: (event?: unknown) => void) {
    ;(this.listeners[type] ||= []).push(fn)
  }
  removeEventListener(type: string, fn: (event?: unknown) => void) {
    this.listeners[type] = (this.listeners[type] || []).filter((listener) => listener !== fn)
  }
  set src(value: string) {
    this._src = value
    if (value.startsWith('data:image/')) {
      this.complete = true
      this.naturalWidth = 1
    }
  }
  get src() {
    return this._src
  }
}

const FIRST_LOGO = 'data:image/png;base64,first'
const SECOND_LOGO = 'data:image/png;base64,second'
const SLOW_LOGO = 'https://example.invalid/slow.png'
const BROKEN_LOGO = 'https://example.invalid/broken.png'

beforeEach(() => {
  imageInstances.length = 0
  vi.stubGlobal('Image', StubImage)
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Avatar (Radix imageLoadingStatus reset)', () => {
  it('renders the loaded image and suppresses the fallback', () => {
    render(
      <Avatar>
        <AvatarImage src={FIRST_LOGO} />
        <AvatarFallback>F</AvatarFallback>
      </Avatar>
    )

    expect(document.querySelector('img')).toHaveAttribute('src', FIRST_LOGO)
    expect(screen.queryByText('F')).not.toBeInTheDocument()
  })

  it('shows the fallback after the image is removed from the tree without remounting Avatar.Root', () => {
    const { container, rerender } = render(
      <Avatar>
        <AvatarImage src={FIRST_LOGO} />
        <AvatarFallback>F</AvatarFallback>
      </Avatar>
    )
    const root = container.querySelector('[data-slot="avatar"]')
    expect(document.querySelector('img')).toHaveAttribute('src', FIRST_LOGO)

    rerender(
      <Avatar>
        <AvatarFallback>F</AvatarFallback>
      </Avatar>
    )

    expect(container.querySelector('[data-slot="avatar"]')).toBe(root)
    expect(screen.getByText('F')).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
  })

  it('switches image src without remounting Avatar.Root and shows fallback while loading or on error', () => {
    const { container, rerender } = render(
      <Avatar>
        <AvatarImage src={FIRST_LOGO} />
        <AvatarFallback>F</AvatarFallback>
      </Avatar>
    )
    const root = container.querySelector('[data-slot="avatar"]')
    expect(document.querySelector('img')).toHaveAttribute('src', FIRST_LOGO)

    rerender(
      <Avatar>
        <AvatarImage src={SECOND_LOGO} />
        <AvatarFallback>F</AvatarFallback>
      </Avatar>
    )
    expect(container.querySelector('[data-slot="avatar"]')).toBe(root)
    expect(document.querySelector('img')).toHaveAttribute('src', SECOND_LOGO)

    // Pending (slow-loading) image reveals fallback until load settles
    rerender(
      <Avatar>
        <AvatarImage src={SLOW_LOGO} />
        <AvatarFallback>F</AvatarFallback>
      </Avatar>
    )
    expect(container.querySelector('[data-slot="avatar"]')).toBe(root)
    expect(screen.getByText('F')).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()

    // Broken image keeps fallback visible on error
    rerender(
      <Avatar>
        <AvatarImage src={BROKEN_LOGO} />
        <AvatarFallback>F</AvatarFallback>
      </Avatar>
    )
    const brokenImg = imageInstances[imageInstances.length - 1]
    act(() => {
      brokenImg.listeners.error?.forEach((fn) => fn())
    })
    expect(container.querySelector('[data-slot="avatar"]')).toBe(root)
    expect(screen.getByText('F')).toBeInTheDocument()
  })
})
