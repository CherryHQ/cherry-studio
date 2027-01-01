// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, render } from '@testing-library/react'
import { Profiler } from 'react'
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

function createAnalyser() {
  let amplitude = 0
  return {
    setVolume: (db: number) => {
      amplitude = Math.SQRT2 * 10 ** (db / 20)
    },
    node: {
      fftSize: 1024,
      getFloatTimeDomainData: vi.fn((samples: Float32Array) => {
        samples.forEach((_, index) => (samples[index] = amplitude * Math.sin(index / 5)))
      })
    } as unknown as AnalyserNode
  }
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

  let now = 0
  function runFrames(count: number) {
    for (let index = 0; index < count; index++) {
      now += 16
      const callbacks = [...rafCallbacks.values()]
      rafCallbacks.clear()
      callbacks.forEach((callback) => callback(now))
    }
  }

  // Motion writes attributes on its own frame loop, which uses the original requestAnimationFrame.
  const paint = () => new Promise((resolve) => originalRaf(() => originalRaf(resolve)))
  const middleBar = (container: HTMLElement) =>
    parseFloat(container.querySelector('rect')?.getAttribute('height') ?? '')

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

  it('raises the bars with the voice and keeps them low for silence and background noise', async () => {
    const analyser = createAnalyser()
    const { container } = render(<VoiceInputIcon listening analyser={analyser.node} />)
    const heightAt = async (db: number) => {
      analyser.setVolume(db)
      runFrames(80)
      await paint()
      return middleBar(container)
    }

    expect(await heightAt(-Infinity)).toBeLessThan(6.5)
    expect(await heightAt(-58)).toBeLessThan(6.5)
    expect(await heightAt(-42)).toBeGreaterThan(7)
    expect(await heightAt(-20)).toBeGreaterThan(10.5)
    expect(await heightAt(-Infinity)).toBeLessThan(6.5)
    expect(container.querySelectorAll('rect, g > path:nth-of-type(n + 3)')).toHaveLength(5)
  })

  it('reads the volume without rendering again, and only while listening and visible', async () => {
    const analyser = createAnalyser()
    const onRender = vi.fn()
    const tree = (listening: boolean) => (
      <Profiler id="icon" onRender={onRender}>
        <VoiceInputIcon listening={listening} analyser={analyser.node} />
      </Profiler>
    )
    const { rerender } = render(tree(true))
    onRender.mockClear()
    const read = vi.mocked(analyser.node.getFloatTimeDomainData)

    analyser.setVolume(-20)
    await act(async () => runFrames(60))
    expect(read.mock.calls.length).toBeGreaterThan(50)
    expect(onRender).not.toHaveBeenCalled()

    read.mockClear()
    setDocumentHidden(true)
    runFrames(10)
    expect(read).not.toHaveBeenCalled()

    setDocumentHidden(false)
    runFrames(10)
    expect(read).toHaveBeenCalled()

    rerender(tree(false))
    read.mockClear()
    runFrames(10)
    expect(read).not.toHaveBeenCalled()
  })

  it('keeps the bars low and still, whatever the volume, when motion is reduced', async () => {
    prefersReducedMotion = true
    const analyser = createAnalyser()
    analyser.setVolume(-20)
    const { container } = render(<VoiceInputIcon listening analyser={analyser.node} />)
    await paint()

    expect(middleBar(container)).toBeLessThan(6.5)
    expect(requestAnimationFrameSpy).not.toHaveBeenCalled()
    expect(analyser.node.getFloatTimeDomainData).not.toHaveBeenCalled()
  })

  it('unfolds the wave from the middle line after the spinner, without showing the microphone again', async () => {
    const { container, rerender } = render(<VoiceInputIcon />)
    const svg = container.querySelector('svg')
    const microphoneOpacity = () => Number(container.querySelector('g > path')?.getAttribute('opacity'))
    const capsuleWidth = () => parseFloat(container.querySelector('rect')?.getAttribute('width') ?? '')
    await paint()
    expect(microphoneOpacity()).toBe(1)

    rerender(<VoiceInputIcon busy />)
    await paint()
    expect(svg).toHaveAttribute('data-state', 'busy')
    expect(container.querySelector('g')).toHaveAttribute('visibility', 'hidden')

    rerender(<VoiceInputIcon listening />)
    expect(container.querySelector('svg')).toBe(svg)
    expect(container.querySelector('g')).not.toHaveAttribute('visibility')
    const widths = [capsuleWidth()]
    const heights = [middleBar(container)]
    for (let frame = 0; frame < 30; frame++) {
      expect(microphoneOpacity()).toBe(0)
      await paint()
      widths.push(capsuleWidth())
      heights.push(middleBar(container))
    }
    expect(widths[0]).toBeGreaterThan(1)
    expect(widths[0]).toBeLessThan(3)
    expect(widths.at(-1)).toBeLessThan(0.1)
    expect(new Set(widths).size).toBeGreaterThan(5)
    // In silence the line settles straight into a low bar.
    expect(Math.max(...heights)).toBe(heights[0])
    expect(heights.at(-1)).toBeLessThan(6.5)
  })

  it('returns to the microphone at once when the spinner ends without a recording', async () => {
    const { container, rerender } = render(<VoiceInputIcon busy />)
    rerender(<VoiceInputIcon />)
    await paint()
    expect(container.querySelector('rect')).toHaveAttribute('width', '6px')
    expect(container.querySelector('g > path')).toHaveAttribute('opacity', '1')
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
