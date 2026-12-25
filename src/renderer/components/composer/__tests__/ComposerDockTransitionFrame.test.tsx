import { act, render, screen, waitFor } from '@testing-library/react'
import { type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useChatBottomOverlayInset } from '@renderer/components/chat/layout/ChatViewportInsetContext'
import { TabIdContext } from '@renderer/hooks/tab'
import useMacTransparentWindow from '@renderer/hooks/useMacTransparentWindow'
import { MinimalModeContext } from '@renderer/hooks/useMinimalMode'

import ComposerDockTransitionFrame from '../ComposerDockTransitionFrame'
import { ComposerSurfaceFrame } from '../ComposerSurfaceFrame'

vi.mock('@renderer/hooks/useMacTransparentWindow', () => ({ default: vi.fn(() => false) }))

function rect(top: number, bottom: number, left = 0, right = 1020): DOMRect {
  return {
    bottom,
    height: bottom - top,
    left,
    right,
    top,
    width: right - left,
    x: left,
    y: top,
    toJSON: () => ({})
  }
}

function InsetProbe() {
  const insets = useChatBottomOverlayInset()
  return (
    <>
      <div data-testid="content-bottom-padding">{String(insets?.contentBottomPadding)}</div>
      <div data-testid="scroller-bottom-margin">{String(insets?.scrollerBottomMargin)}</div>
    </>
  )
}

describe('ComposerDockTransitionFrame', () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function getBoundingClientRect(this: HTMLElement) {
        if (this.hasAttribute('data-composer-inputbar')) {
          return rect(620, 820)
        }
        if (this.hasAttribute('data-composer-viewport-inset-target')) {
          return rect(640, 840)
        }
        if (this.hasAttribute('data-composer-dock-surface')) {
          return rect(600, 820)
        }
        if (this.hasAttribute('data-message-virtual-list-scroller')) {
          return rect(0, 900, 8, 1008)
        }

        return rect(0, 900)
      }
    )
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function clientWidth(this: HTMLElement) {
      if (this.hasAttribute('data-message-virtual-list-scroller')) return 988
      return 1020
    })
  })

  afterEach(() => {
    vi.mocked(useMacTransparentWindow).mockReset()
    vi.restoreAllMocks()
  })

  it('separates message content padding from scroll container bottom margin', async () => {
    render(
      <ComposerDockTransitionFrame
        placement="docked"
        main={<InsetProbe />}
        composer={<div data-composer-inputbar="" />}
        mainVisible
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('content-bottom-padding')).toHaveTextContent('236')
      expect(screen.getByTestId('scroller-bottom-margin')).toHaveTextContent('80')
    })
  })

  it('keeps the message viewport open below the floating composer in minimal mode', () => {
    render(
      <MinimalModeContext value={{ enabled: true, homeTabId: 'agent' }}>
        <TabIdContext value="agent">
          <ComposerDockTransitionFrame
            placement="docked"
            main={<InsetProbe />}
            composer={<div data-composer-inputbar="" />}
          />
        </TabIdContext>
      </MinimalModeContext>
    )

    expect(screen.getByTestId('scroller-bottom-margin')).toHaveTextContent(/^0$/)
    expect(screen.getByTestId('content-bottom-padding')).toHaveTextContent(/^316$/)
  })

  it('keeps messages above a transparent input without adding a second gap below the last message', async () => {
    vi.mocked(useMacTransparentWindow).mockReturnValue(true)
    const frame = () => (
      <ComposerDockTransitionFrame placement="docked" main={<InsetProbe />} composer={<ComposerSurfaceFrame />} />
    )
    const view = render(frame())
    const padding = screen.getByTestId('content-bottom-padding')
    const main = padding.parentElement
    expect(main).toHaveStyle({ marginBottom: '200px' })
    expect(padding).toHaveTextContent(/^36$/)
    expect(screen.getByTestId('scroller-bottom-margin')).toHaveTextContent(/^80$/)

    vi.mocked(useMacTransparentWindow).mockReturnValue(false)
    view.rerender(frame())
    await waitFor(() => expect(padding).toHaveTextContent(/^236$/))
    expect(main).not.toHaveStyle({ marginBottom: '200px' })
  })

  it('keeps the last good insets while the composer measures as a zero rect', async () => {
    const { rerender } = render(
      <ComposerDockTransitionFrame
        placement="docked"
        main={<InsetProbe />}
        composer={<div data-composer-inputbar="" />}
        mainVisible
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('scroller-bottom-margin')).toHaveTextContent('80')
    })

    // A mid-swap composer (lazy chunk still loading behind Suspense) is hidden
    // and measures as a zero rect. Insets must hold instead of collapsing the
    // message list with a full-height bottom margin.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function getBoundingClientRect(this: HTMLElement) {
        if (this.hasAttribute('data-composer-inputbar')) {
          return rect(0, 0, 0, 0)
        }
        if (this.hasAttribute('data-composer-dock-surface')) {
          return rect(600, 820)
        }
        return rect(0, 900)
      }
    )
    rerender(
      <ComposerDockTransitionFrame
        placement="docked"
        main={<InsetProbe />}
        composer={
          <div>
            <div data-composer-inputbar="" />
          </div>
        }
        mainVisible
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('content-bottom-padding')).toHaveTextContent('236')
      expect(screen.getByTestId('scroller-bottom-margin')).toHaveTextContent('80')
    })
  })

  it('uses the generic composer viewport inset target when no inputbar is rendered', async () => {
    render(
      <ComposerDockTransitionFrame
        placement="docked"
        main={<InsetProbe />}
        composer={<div data-composer-viewport-inset-target="" />}
        mainVisible
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('content-bottom-padding')).toHaveTextContent('256')
      expect(screen.getByTestId('scroller-bottom-margin')).toHaveTextContent('60')
    })
  })

  it('measures only the active composer layer while the primary composer stays mounted', async () => {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function getBoundingClientRect(this: HTMLElement) {
        if (this.hasAttribute('data-composer-viewport-inset-target')) {
          return this.closest('[data-testid="primary-layer"]') ? rect(620, 820) : rect(640, 840)
        }
        if (this.hasAttribute('data-composer-dock-surface')) {
          return rect(600, 820)
        }
        return rect(0, 900)
      }
    )

    const composer = (overrideActive: boolean) => (
      <div data-composer-active-override={overrideActive ? 'tool-permission:approval-1' : undefined}>
        <div
          data-testid="primary-layer"
          data-composer-active-layer={overrideActive ? undefined : ''}
          aria-hidden={overrideActive || undefined}>
          <div data-composer-viewport-inset-target="" />
        </div>
        {overrideActive ? (
          <div data-testid="override-layer" data-composer-active-layer="">
            <div data-composer-viewport-inset-target="" />
          </div>
        ) : null}
      </div>
    )

    const view = render(
      <ComposerDockTransitionFrame placement="docked" main={<InsetProbe />} composer={composer(false)} mainVisible />
    )

    await waitFor(() => {
      expect(screen.getByTestId('content-bottom-padding')).toHaveTextContent('236')
      expect(screen.getByTestId('scroller-bottom-margin')).toHaveTextContent('80')
    })

    view.rerender(
      <ComposerDockTransitionFrame placement="docked" main={<InsetProbe />} composer={composer(true)} mainVisible />
    )

    await waitFor(() => {
      expect(screen.getByTestId('content-bottom-padding')).toHaveTextContent('256')
      expect(screen.getByTestId('scroller-bottom-margin')).toHaveTextContent('60')
    })
  })

  it('aligns composer width to the message scroller viewport', async () => {
    const { container } = render(
      <ComposerDockTransitionFrame
        placement="docked"
        main={
          <>
            <InsetProbe />
            <div data-message-virtual-list-scroller="" />
          </>
        }
        composer={<div data-composer-inputbar="" />}
        mainVisible
      />
    )

    await waitFor(() => {
      const dockLayer = container.querySelector<HTMLElement>('[data-composer-dock-layer]')
      expect(dockLayer).toHaveStyle({ paddingInlineStart: '8px', paddingInlineEnd: '24px' })
    })
  })

  it('measures inset target getBoundingClientRect once instead of twice on initial docked mount', () => {
    let insetRectCalls = 0
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      function getBoundingClientRect(this: HTMLElement) {
        if (this.hasAttribute('data-composer-viewport-inset-target')) {
          insetRectCalls += 1
          return rect(620, 820)
        }
        return rect(0, 900)
      }
    )

    render(
      <ComposerDockTransitionFrame
        placement="docked"
        main={<InsetProbe />}
        composer={<div data-composer-viewport-inset-target="" />}
        mainVisible
      />
    )

    expect(insetRectCalls).toBe(1)
  })

  describe('docked scroller alignment', () => {
    beforeEach(() => {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
        function getBoundingClientRect(this: HTMLElement) {
          if (this.hasAttribute('data-composer-inputbar')) return rect(400, 558, 262, 960)
          if (this.hasAttribute('data-composer-dock-surface')) return rect(380, 578, 262, 960)
          return this.hidden ? rect(0, 0, 0, 0) : rect(0, 578, 262, 960)
        }
      )
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function clientWidth(this: HTMLElement) {
        return this.hidden ? 0 : Number(this.dataset.clientWidth ?? 698)
      })
    })

    const dockedFrame = (main: ReactNode) => (
      <ComposerDockTransitionFrame
        placement="docked"
        main={main}
        composer={<div data-composer-inputbar="" data-testid="inset-target" />}
      />
    )

    function expectInlineInsets(dockLayer: HTMLElement | null, paddingInlineEnd: string) {
      // jsdom preserves React's unitless zero for logical padding.
      expect({
        paddingInlineStart: dockLayer?.style.paddingInlineStart.replace(/^0$/, '0px'),
        paddingInlineEnd: dockLayer?.style.paddingInlineEnd.replace(/^0$/, '0px')
      }).toEqual({ paddingInlineStart: '0px', paddingInlineEnd })
    }

    function mockScrollerResize() {
      const observers = new Set<TestResizeObserver>()

      class TestResizeObserver {
        readonly targets = new Set<Element>()

        constructor(readonly callback: ResizeObserverCallback) {
          observers.add(this)
        }

        observe(target: Element) {
          this.targets.add(target)
        }

        unobserve(target: Element) {
          this.targets.delete(target)
        }

        disconnect() {
          this.targets.clear()
          observers.delete(this)
        }
      }

      vi.spyOn(globalThis, 'ResizeObserver').mockImplementation(TestResizeObserver)

      return (target: Element) =>
        act(async () => {
          for (const observer of observers) {
            if (observer.targets.has(target)) observer.callback([], observer)
          }
          await new Promise((resolve) => requestAnimationFrame(resolve))
        })
    }

    it('skips hidden scrollers and aligns to the first laid-out scroller', () => {
      const { container } = render(
        dockedFrame(
          <>
            <div data-message-virtual-list-scroller="" hidden />
            <div data-message-virtual-list-scroller="" data-client-width={683} />
          </>
        )
      )

      // A hidden slot's zero rect must not turn the stage's right edge into padding.
      const dockLayer = container.querySelector<HTMLElement>('[data-composer-dock-layer]')
      expectInlineInsets(dockLayer, '15px')
    })

    it('falls back to zero inline insets when only hidden scrollers or no scrollers exist', async () => {
      const triggerResize = mockScrollerResize()
      const visibleScroller = <div data-message-virtual-list-scroller="" data-client-width={683} />
      const { container, rerender } = render(dockedFrame(visibleScroller))
      const dockLayer = container.querySelector<HTMLElement>('[data-composer-dock-layer]')
      const insetTarget = screen.getByTestId('inset-target')

      expectInlineInsets(dockLayer, '15px')
      rerender(dockedFrame(null))
      await triggerResize(insetTarget)
      expectInlineInsets(dockLayer, '0px')

      rerender(dockedFrame(visibleScroller))
      await triggerResize(insetTarget)
      expectInlineInsets(dockLayer, '15px')
      rerender(dockedFrame(<div data-message-virtual-list-scroller="" hidden />))
      await triggerResize(insetTarget)
      expectInlineInsets(dockLayer, '0px')
    })

    it('rebinds ResizeObserver to the newly active scroller after switching visible targets', async () => {
      const triggerResize = mockScrollerResize()
      const scrollers = (switched: boolean) => (
        <>
          <div
            data-message-virtual-list-scroller=""
            data-testid="scroller-a"
            data-client-width={683}
            hidden={switched}
          />
          {switched && <div data-message-virtual-list-scroller="" data-testid="scroller-b" data-client-width={680} />}
        </>
      )
      const { container, rerender } = render(dockedFrame(scrollers(false)))
      const dockLayer = container.querySelector<HTMLElement>('[data-composer-dock-layer]')
      const scrollerA = screen.getByTestId('scroller-a')

      expectInlineInsets(dockLayer, '15px')
      rerender(dockedFrame(scrollers(true)))
      await triggerResize(scrollerA)
      expectInlineInsets(dockLayer, '18px')

      const scrollerB = screen.getByTestId('scroller-b')
      scrollerB.dataset.clientWidth = '660'
      await triggerResize(scrollerB)
      expectInlineInsets(dockLayer, '38px')
    })
  })
})
