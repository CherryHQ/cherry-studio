// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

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
})
