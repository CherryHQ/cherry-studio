import { describe, expect, it } from 'vitest'

import { createOutputScrollHandler, handleScrollSync } from '../scrollSync'

const createElementWithScrollMetrics = (scrollHeight: number, clientHeight: number, scrollTop = 0) => {
  const element = document.createElement('div')
  element.scrollTop = scrollTop
  Object.defineProperty(element, 'scrollHeight', { configurable: true, value: scrollHeight })
  Object.defineProperty(element, 'clientHeight', { configurable: true, value: clientHeight })
  return element
}

const createScrollFixture = (isProgrammaticScroll = false) => {
  const source = createElementWithScrollMetrics(240, 120, 20)
  const input = createElementWithScrollMetrics(300, 150)
  const sourceRef = { current: source }
  const inputRef = { current: input }
  const isProgrammaticScrollRef = { current: isProgrammaticScroll }

  return { sourceRef, input, inputRef, isProgrammaticScrollRef }
}

describe('createOutputScrollHandler', () => {
  it('syncs the proportional scroll position from source to target', () => {
    const { sourceRef, input, inputRef, isProgrammaticScrollRef } = createScrollFixture()
    const onScroll = createOutputScrollHandler(sourceRef, inputRef, isProgrammaticScrollRef, true)
    onScroll()

    // ratio = 20 / (240 - 120) = 1/6; target position = 1/6 * (300 - 150) = 25.
    expect(input.scrollTop).toBe(25)
  })

  it.each([
    ['top', 0, 0],
    ['bottom', 120, 150]
  ])('maps the source %s boundary to the target', (_name, sourceScrollTop, expectedTargetScrollTop) => {
    const { sourceRef, input, inputRef, isProgrammaticScrollRef } = createScrollFixture()
    input.scrollTop = 75
    sourceRef.current.scrollTop = sourceScrollTop
    const onScroll = createOutputScrollHandler(sourceRef, inputRef, isProgrammaticScrollRef, true)
    onScroll()

    expect(input.scrollTop).toBe(expectedTargetScrollTop)
  })

  it.each([
    ['scroll sync is disabled', false, false],
    ['the programmatic scroll guard is active', true, true]
  ])('short-circuits when %s', (_name, isProgrammaticScroll, isScrollSyncEnabled) => {
    const { sourceRef, input, inputRef, isProgrammaticScrollRef } = createScrollFixture(isProgrammaticScroll)
    const onScroll = createOutputScrollHandler(sourceRef, inputRef, isProgrammaticScrollRef, isScrollSyncEnabled)
    onScroll()

    expect(input.scrollTop).toBe(0)
  })
})

describe('handleScrollSync', () => {
  it('refuses to sync while the programmatic-scroll guard is held', () => {
    const { sourceRef, input, isProgrammaticScrollRef } = createScrollFixture(true)
    handleScrollSync(sourceRef.current, input, isProgrammaticScrollRef)

    expect(input.scrollTop).toBe(0)
  })

  it('holds the guard for the animation frame of a sync, then releases it', async () => {
    const { sourceRef, input, isProgrammaticScrollRef } = createScrollFixture()
    handleScrollSync(sourceRef.current, input, isProgrammaticScrollRef)

    // The sync marks the programmatic window so the resulting target scroll event
    // is not fed back as another sync.
    expect(isProgrammaticScrollRef.current).toBe(true)
    expect(input.scrollTop).toBe(25)

    sourceRef.current.scrollTop = 60
    handleScrollSync(sourceRef.current, input, isProgrammaticScrollRef)
    expect(input.scrollTop).toBe(25)

    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    expect(isProgrammaticScrollRef.current).toBe(false)
  })
})
