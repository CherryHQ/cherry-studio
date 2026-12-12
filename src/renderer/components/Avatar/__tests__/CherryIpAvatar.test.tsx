import { render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  CHERRY_IP_COLORS,
  CHERRY_IP_OUTFITS,
  CHERRY_IP_STATES,
  CherryIpAvatar,
  pickRandomCherryIpOutfit
} from '@renderer/components/Avatar/CherryIpAvatar'
import { CHERRY_IP_COLOR_IDS, CHERRY_IP_OUTFIT_IDS } from '@shared/avatar/cherryIpPresets'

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

  it('renders all 8 color palettes and does not schedule rAF when animated is false', () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')
    for (const colorId of CHERRY_IP_COLOR_IDS) {
      const { container, unmount } = render(<CherryIpAvatar outfit="sprout" color={colorId} animated={false} />)
      const root = container.querySelector(`[data-cherry-ip-color="${colorId}"]`)
      expect(root).not.toBeNull()
      expect(root?.querySelector(`path[fill="${CHERRY_IP_COLORS[colorId].body}"]`)).not.toBeNull()
      unmount()
    }
    expect(rafSpy).not.toHaveBeenCalled()
    rafSpy.mockRestore()
  })
})
