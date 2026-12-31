// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { VoiceInputIcon } from '../voice-input-icon'

let prefersReducedMotion = false
let mediaListeners: Set<() => void>

function setReducedMotion(reduced: boolean) {
  prefersReducedMotion = reduced
  act(() => mediaListeners.forEach((listener) => listener()))
}

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => hidden
  })
  document.dispatchEvent(new Event('visibilitychange'))
}

describe('VoiceInputIcon', () => {
  const originalRaf = window.requestAnimationFrame
  const originalCancelRaf = window.cancelAnimationFrame
  const originalHidden = Object.getOwnPropertyDescriptor(document, 'hidden')
  let rafCallbacks: Map<number, FrameRequestCallback>
  let nextFrameId: number
  let requestAnimationFrameSpy: ReturnType<typeof vi.fn<typeof window.requestAnimationFrame>>
  let cancelAnimationFrameSpy: ReturnType<typeof vi.fn<typeof window.cancelAnimationFrame>>

  beforeEach(() => {
    rafCallbacks = new Map()
    nextFrameId = 1
    prefersReducedMotion = false
    mediaListeners = new Set()
    vi.stubGlobal('matchMedia', () => ({
      get matches() {
        return prefersReducedMotion
      },
      addEventListener: (_type: string, listener: () => void) => mediaListeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => mediaListeners.delete(listener)
    }))
    setDocumentHidden(false)
    requestAnimationFrameSpy = vi.fn((callback: FrameRequestCallback) => {
      const id = nextFrameId++
      rafCallbacks.set(id, callback)
      return id
    })
    cancelAnimationFrameSpy = vi.fn((id: number) => {
      rafCallbacks.delete(id)
    })
    window.requestAnimationFrame = requestAnimationFrameSpy
    window.cancelAnimationFrame = cancelAnimationFrameSpy
  })

  afterEach(() => {
    window.requestAnimationFrame = originalRaf
    window.cancelAnimationFrame = originalCancelRaf
    if (originalHidden) {
      Object.defineProperty(document, 'hidden', originalHidden)
    } else {
      Reflect.deleteProperty(document, 'hidden')
    }
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('renders an idle accessible-hidden SVG inheriting currentColor without starting RAF', () => {
    const { container } = render(<VoiceInputIcon />)
    const svg = container.querySelector('svg')

    expect(svg).toHaveAttribute('data-slot', 'voice-input-icon')
    expect(svg).toHaveAttribute('data-state', 'idle')
    expect(svg).toHaveAttribute('stroke', 'currentColor')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
    expect(svg).toHaveAttribute('width', '24')
    expect(svg).toHaveAttribute('height', '24')
    expect(svg).toHaveAttribute('stroke-width', '2')
    expect(svg?.querySelectorAll('rect')).toHaveLength(1)
    expect(svg?.querySelectorAll('path')).toHaveLength(6)
    expect(requestAnimationFrameSpy).not.toHaveBeenCalled()
  })

  it('runs the breathing clock only while listening and visible, then stops on idle or unmount', () => {
    const { container, rerender, unmount } = render(<VoiceInputIcon listening />)
    const svg = container.querySelector('svg')

    expect(svg).toHaveAttribute('data-state', 'listening')
    expect(requestAnimationFrameSpy).toHaveBeenCalled()
    expect(rafCallbacks.size).toBeGreaterThan(0)

    setDocumentHidden(true)
    expect(cancelAnimationFrameSpy).toHaveBeenCalled()
    expect(rafCallbacks.size).toBe(0)

    setDocumentHidden(false)
    expect(rafCallbacks.size).toBeGreaterThan(0)

    rerender(<VoiceInputIcon listening={false} />)
    expect(svg).toHaveAttribute('data-state', 'idle')
    expect(rafCallbacks.size).toBe(0)

    rerender(<VoiceInputIcon listening />)
    expect(rafCallbacks.size).toBeGreaterThan(0)

    unmount()
    expect(rafCallbacks.size).toBe(0)
  })

  it('suppresses the breathing RAF loop when prefers-reduced-motion is enabled', () => {
    prefersReducedMotion = true
    const { container } = render(<VoiceInputIcon listening />)
    const svg = container.querySelector('svg')

    expect(svg).toHaveAttribute('data-state', 'listening')
    expect(requestAnimationFrameSpy).not.toHaveBeenCalled()
  })

  it('follows prefers-reduced-motion changes while mounted', () => {
    const { rerender, unmount } = render(<VoiceInputIcon listening />)
    expect(rafCallbacks.size).toBeGreaterThan(0)

    setReducedMotion(true)
    expect(rafCallbacks.size).toBe(0)

    rerender(<VoiceInputIcon listening={false} />)
    rerender(<VoiceInputIcon listening />)
    expect(rafCallbacks.size).toBe(0)

    setReducedMotion(false)
    expect(rafCallbacks.size).toBeGreaterThan(0)

    unmount()
    expect(mediaListeners.size).toBe(0)
  })

  it('forwards custom size, strokeWidth, and className', () => {
    const { container } = render(<VoiceInputIcon size={18} strokeWidth={1.75} className="text-primary" />)
    const svg = container.querySelector('svg')

    expect(svg).toHaveAttribute('width', '18')
    expect(svg).toHaveAttribute('height', '18')
    expect(svg).toHaveAttribute('stroke-width', '1.75')
    expect(svg).toHaveClass('shrink-0', 'text-primary')
  })
})
