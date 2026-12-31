import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  CHERRY_IP_COLORS,
  CHERRY_IP_OUTFITS,
  CHERRY_IP_STATES,
  CherryIpAvatar,
  pickRandomCherryIpOutfit
} from '@renderer/components/Avatar/CherryIpAvatar'
import { CHERRY_IP_COLOR_IDS, CHERRY_IP_OUTFIT_IDS } from '@shared/utils/cherryIpAvatar'

describe('CherryIpAvatar', () => {
  it('renders every one of the 11 minimal-face shapes with transparent background and valid metadata', () => {
    for (const outfitId of CHERRY_IP_OUTFIT_IDS) {
      expect(CHERRY_IP_OUTFITS[outfitId]).toBeDefined()
      const { container, unmount } = render(<CherryIpAvatar outfit={outfitId} animated={false} size={36} />)
      const root = container.querySelector<HTMLElement>(`[data-cherry-ip-outfit="${outfitId}"]`)
      expect(root).not.toBeNull()
      expect(root?.getAttribute('data-cherry-ip-state')).toBe('idle')
      expect(root?.style.backgroundColor).toBe('')
      const svg = root?.querySelector('svg')
      expect(svg).not.toBeNull()
      expect(svg?.getAttribute('viewBox')).toBe('8 14 184 172')
      unmount()
    }
  })

  it('updates rendered silhouette immediately when the outfit prop changes', () => {
    const { container, rerender } = render(<CherryIpAvatar outfit="sprout" animated={false} size={48} />)
    const root = container.querySelector('[data-cherry-ip-outfit]')!
    expect(root.getAttribute('data-cherry-ip-outfit')).toBe('sprout')
    const sproutHtml = root.innerHTML

    rerender(<CherryIpAvatar outfit="whale" animated={false} size={48} />)
    expect(root.getAttribute('data-cherry-ip-outfit')).toBe('whale')
    expect(root.innerHTML).not.toBe(sproutHtml)

    rerender(<CherryIpAvatar outfit="fox" color="emerald" animated={false} size={48} />)
    expect(root.getAttribute('data-cherry-ip-outfit')).toBe('fox')
    expect(root.getAttribute('data-cherry-ip-color')).toBe('emerald')
    expect(root.querySelector('path[fill="#10B981"]')).not.toBeNull()
  })

  it('renders Cute Bot eyes, rosy blush, and X X error eyes across all 8 states', () => {
    for (const state of CHERRY_IP_STATES) {
      const { container, unmount } = render(<CherryIpAvatar outfit="sprout" state={state} animated={false} />)
      const root = container.querySelector(`[data-cherry-ip-state="${state}"]`)
      expect(root).not.toBeNull()
      unmount()
    }

    // Error state shows X X eyes (opacity 1)
    const { container: errorContainer } = render(<CherryIpAvatar outfit="sprout" state="error" animated={false} />)
    const xEyesPath = errorContainer.querySelector('path[d="M 86 90 L 104 108 M 104 90 L 86 108"]')
    expect(xEyesPath?.parentElement?.getAttribute('opacity')).toBe('1')

    // Idle state hides X X eyes (opacity 0) and shows rosy blush
    const { container: idleContainer } = render(<CherryIpAvatar outfit="sprout" state="idle" animated={false} />)
    const idleXEyes = idleContainer.querySelector('path[d="M 86 90 L 104 108 M 104 90 L 86 108"]')
    expect(idleXEyes?.parentElement?.getAttribute('opacity')).toBe('0')
    const blush = idleContainer.querySelector('ellipse[fill="#FF9EB5"]')
    expect(Number(blush?.getAttribute('opacity'))).toBeGreaterThan(0)
  })

  it('registers and cleans up window pointer/mouse listeners only when eyeTrackMouse & animated are true', () => {
    const addSpy = vi.spyOn(window, 'addEventListener')
    const removeSpy = vi.spyOn(window, 'removeEventListener')

    const { unmount: unmountDisabled } = render(<CherryIpAvatar outfit="sprout" eyeTrackMouse={false} animated />)
    expect(addSpy).not.toHaveBeenCalledWith('pointermove', expect.any(Function), expect.anything())
    unmountDisabled()

    const { unmount: unmountEnabled } = render(<CherryIpAvatar outfit="sprout" eyeTrackMouse animated />)
    expect(addSpy).toHaveBeenCalledWith('pointermove', expect.any(Function), { passive: true })
    expect(addSpy).toHaveBeenCalledWith('mousemove', expect.any(Function), { passive: true })
    unmountEnabled()
    expect(removeSpy).toHaveBeenCalledWith('pointermove', expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith('mousemove', expect.any(Function))

    addSpy.mockRestore()
    removeSpy.mockRestore()
  })

  it('pickRandomCherryIpOutfit never repeats the current shape', () => {
    for (let i = 0; i < 20; i += 1) {
      const next = pickRandomCherryIpOutfit('sprout')
      expect(CHERRY_IP_OUTFIT_IDS).toContain(next)
      expect(next).not.toBe('sprout')
    }
  })

  it('renders all 8 color palettes and defaults animated to false without scheduling rAF', () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
    for (const colorId of CHERRY_IP_COLOR_IDS) {
      const { container, unmount } = render(<CherryIpAvatar outfit="sprout" color={colorId} />)
      const root = container.querySelector(`[data-cherry-ip-color="${colorId}"]`)
      expect(root).not.toBeNull()
      expect(root?.querySelector(`path[fill="${CHERRY_IP_COLORS[colorId].body}"]`)).not.toBeNull()
      unmount()
    }
    expect(rafSpy).not.toHaveBeenCalled()
    rafSpy.mockRestore()
  })

  it('does not leak stroke attributes when switching an animated avatar from orbit to sprout', () => {
    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      const { container, rerender } = render(<CherryIpAvatar outfit="orbit" animated size={64} />)
      const { container: freshSprout } = render(<CherryIpAvatar outfit="sprout" animated size={64} />)

      rerender(<CherryIpAvatar outfit="sprout" animated size={64} />)
      const nextCb = rafCallbacks.at(-1)
      nextCb?.(performance.now() + 16)

      const switchedExtraPath = container.querySelector('g > g > path')
      const freshExtraPath = freshSprout.querySelector('g > g > path')
      expect(switchedExtraPath).not.toBeNull()
      expect(freshExtraPath).not.toBeNull()
      expect(switchedExtraPath?.getAttribute('stroke')).toBeNull()
      expect(switchedExtraPath?.getAttribute('stroke-width')).toBeNull()
      expect(switchedExtraPath?.getAttribute('stroke-linecap')).toBeNull()
      expect(switchedExtraPath?.getAttribute('fill')).toBe(freshExtraPath?.getAttribute('fill'))
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })

  it('repaints geometry and eye opacity on prop changes when prefers-reduced-motion is enabled', () => {
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn()
    }))
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')

    try {
      const { container, rerender } = render(<CherryIpAvatar outfit="sprout" state="thinking" animated size={64} />)
      const initialBodyD = container.querySelector('g > path')?.getAttribute('d')
      const xEyesSelector = 'path[d="M 86 90 L 104 108 M 104 90 L 86 108"]'
      expect(container.querySelector(xEyesSelector)?.parentElement?.getAttribute('opacity')).toBe('0')

      rerender(<CherryIpAvatar outfit="whale" state="error" animated size={64} />)
      const updatedBodyD = container.querySelector('g > path')?.getAttribute('d')
      expect(updatedBodyD).not.toBe(initialBodyD)
      expect(container.querySelector(xEyesSelector)?.parentElement?.getAttribute('opacity')).toBe('1')
      expect(rafSpy).not.toHaveBeenCalled()
    } finally {
      window.matchMedia = originalMatchMedia
      rafSpy.mockRestore()
    }
  })

  it('stops scheduling requestAnimationFrame once a stationary state settles', () => {
    const rafCallbacks: FrameRequestCallback[] = []
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb)
      return rafCallbacks.length
    })
    const cancelSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    try {
      render(<CherryIpAvatar outfit="sprout" state="paused" animated size={64} />)
      let now = performance.now()
      for (let i = 0; i < 60 && rafCallbacks.length > 0; i += 1) {
        const cb = rafCallbacks.shift()!
        now += 50
        cb(now)
      }
      // Once settled (> 1.42s), tick() stops scheduling further rAF callbacks.
      expect(rafCallbacks).toHaveLength(0)
    } finally {
      rafSpy.mockRestore()
      cancelSpy.mockRestore()
    }
  })
})
