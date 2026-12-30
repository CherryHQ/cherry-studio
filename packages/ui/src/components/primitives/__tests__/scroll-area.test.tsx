// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { ScrollArea } from '../scroll-area'

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
})

afterEach(() => {
  cleanup()
})

describe('ScrollArea', () => {
  it('hides viewport overflow and mounts no scrollbar when orientation is none', () => {
    const { container } = render(
      <ScrollArea type="always" orientation="none">
        <div>Content</div>
      </ScrollArea>
    )

    const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    const content = container.querySelector<HTMLElement>('[data-slot="scroll-area-content"]')

    expect(viewport).not.toBeNull()
    expect(viewport?.style.overflowX).toBe('hidden')
    expect(viewport?.style.overflowY).toBe('hidden')
    expect(content?.style.display).not.toBe('table')
    expect(container.querySelector('[data-slot="scroll-area-scrollbar"]')).toBeNull()
  })

  it('toggles viewport overflow and scrollbar mounting synchronously when orientation changes between vertical and none', () => {
    const { container, rerender } = render(
      <ScrollArea type="always" orientation="vertical">
        <div>Content</div>
      </ScrollArea>
    )

    const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')
    expect(viewport?.style.overflowY).toBe('scroll')
    expect(container.querySelector('[data-slot="scroll-area-scrollbar"][data-orientation="vertical"]')).not.toBeNull()

    rerender(
      <ScrollArea type="always" orientation="none">
        <div>Content</div>
      </ScrollArea>
    )

    expect(viewport?.style.overflowY).toBe('hidden')
    expect(viewport?.style.overflowX).toBe('hidden')
    expect(container.querySelector('[data-slot="scroll-area-scrollbar"]')).toBeNull()
  })

  it('defers animationName style reads out of synchronous ref attach and mount layout effects', () => {
    let totalAnimationNameReads = 0
    const originalGetComputedStyle = window.getComputedStyle
    const spy = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => {
      const style = originalGetComputedStyle.call(window, element, pseudo)
      return new Proxy(style, {
        get(target, prop, receiver) {
          if (prop === 'animationName') {
            totalAnimationNameReads += 1
          }
          const value = Reflect.get(target, prop, receiver)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
    })

    try {
      const { container } = render(
        <ScrollArea orientation="vertical">
          <div>Content</div>
        </ScrollArea>
      )
      const viewport = container.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!
      expect(container.querySelector('[data-slot="scroll-area-scrollbar"]')).toBeNull()

      viewport.scrollTop = 40
      fireEvent.scroll(viewport)

      expect(container.querySelector('[data-slot="scroll-area-scrollbar"]')).not.toBeNull()
      // Patched Presence skips animationName reads in ref attach and present=true layout effect,
      // leaving only the single passive useEffect read after mount (unpatched performs 2 sync reads).
      expect(totalAnimationNameReads).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })
})
