import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { CHERRY_CODE_THEME } from '@cherrystudio/ui/code-highlight'

import FileEditor from '../FileEditor'

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock('@data/hooks/usePreference', () => ({
  usePreference: (key: string) => [key === 'chat.message.font_size' ? 14 : true, vi.fn()]
}))
vi.mock('@renderer/hooks/useCodeStyle', () => ({
  useCodeStyle: () => ({ activeCodeTheme: CHERRY_CODE_THEME, isCodeThemeDark: false })
}))
vi.mock('@pierre/diffs/edit', () => ({
  Editor: class {
    setOptions() {}
    edit() {
      return () => {}
    }
    cleanUp() {}
  }
}))

const originalScrollTo = HTMLElement.prototype.scrollTo
const resizeObservers: Array<{ callback: ResizeObserverCallback; targets: Set<Element> }> = []

beforeAll(() => {
  vi.stubGlobal('Worker', undefined)
  HTMLElement.prototype.scrollTo = function (options?: ScrollToOptions | number) {
    if (typeof options === 'object') this.scrollTop = options.top ?? this.scrollTop
  }
  vi.stubGlobal(
    'CSSStyleSheet',
    class extends CSSStyleSheet {
      replaceSync() {}
    }
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      targets = new Set<Element>()
      constructor(callback: ResizeObserverCallback) {
        resizeObservers.push({ callback, targets: this.targets })
      }
      observe(target: Element) {
        this.targets.add(target)
      }
      unobserve(target: Element) {
        this.targets.delete(target)
      }
      disconnect() {
        this.targets.clear()
      }
    }
  )
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        queueMicrotask(() =>
          this.callback(
            [{ target, isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver
          )
        )
      }
      unobserve() {}
      disconnect() {}
    }
  )
})
afterAll(() => {
  HTMLElement.prototype.scrollTo = originalScrollTo
  vi.unstubAllGlobals()
})

describe('FileEditor scrolling', () => {
  it('renders the last lines after content grows without resizing the viewport', async () => {
    let contentHeight = 2000
    const geometry = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        const viewport = screen.queryByRole('region', { name: 'Editor' })
        const line = Number(this.getAttribute('data-line') ?? this.getAttribute('data-column-number'))
        const top = this === viewport ? 0 : (line ? (line - 1) * 21 : 0) - (viewport?.scrollTop ?? 0)
        const height = this === viewport ? 300 : line ? 21 : contentHeight
        return { x: 0, y: top, top, bottom: top + height, left: 0, right: 280, width: 280, height, toJSON() {} }
      })
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(300)
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => contentHeight)
    try {
      const { container } = render(
        <FileEditor
          fileName="long.md"
          value={Array.from({ length: 482 }, (_, index) => `Line ${index + 1}`).join('\n')}
          scrollViewportLabel="Editor"
        />
      )
      await waitFor(() =>
        expect(container.querySelector('diffs-container')?.shadowRoot?.querySelector('[data-line="1"]')).toBeTruthy()
      )
      const viewport = screen.getByRole('region', { name: 'Editor' })
      const resizeContent = () => {
        for (const observer of resizeObservers) {
          const entries = [...observer.targets].map(
            (target) =>
              ({
                target,
                borderBoxSize: [{ inlineSize: 280, blockSize: target === viewport ? 300 : contentHeight }],
                contentBoxSize: [{ inlineSize: 280, blockSize: target === viewport ? 300 : contentHeight }]
              }) as unknown as ResizeObserverEntry
          )
          observer.callback(entries, {} as ResizeObserver)
        }
      }
      await act(async () => {
        resizeContent()
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      })
      await act(async () => {
        contentHeight = 482 * 21
        resizeContent()
      })
      viewport.scrollTop = contentHeight - 300
      fireEvent.scroll(viewport)
      await waitFor(() =>
        expect(container.querySelector('diffs-container')?.shadowRoot?.querySelector('[data-line="482"]')).toBeTruthy()
      )
    } finally {
      geometry.mockRestore()
      height.mockRestore()
      scrollHeight.mockRestore()
    }
  })
})
