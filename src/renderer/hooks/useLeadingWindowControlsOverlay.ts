import { useEffect, useLayoutEffect, useState } from 'react'

import { isLinux, isMac } from '@renderer/utils/platform'

// Chromium's Window Controls Overlay API; not in TypeScript's DOM lib yet.
interface WindowControlsOverlay extends EventTarget {
  readonly visible: boolean
  getTitlebarAreaRect(): DOMRect
}

function getOverlay(): WindowControlsOverlay | undefined {
  return (navigator as Navigator & { windowControlsOverlay?: WindowControlsOverlay }).windowControlsOverlay
}

function readIsLeading(): boolean {
  const overlay = getOverlay()
  return !!overlay?.visible && overlay.getTitlebarAreaRect().x > 0
}

/**
 * Whether Linux's Electron-drawn window controls (WCO) sit at the leading edge, e.g. a GNOME
 * `button-layout` with buttons on the left. Callers then reserve that corner the way macOS
 * reserves its traffic lights. Tracks layout changes live via `geometrychange`.
 *
 * @returns `true` only on Linux while the overlay is visible with controls on the left.
 */
export function useLeadingWindowControlsOverlay(): boolean {
  const [isLeading, setIsLeading] = useState(() => isLinux && readIsLeading())

  useEffect(() => {
    const overlay = getOverlay()
    if (!isLinux || !overlay) return

    const update = () => setIsLeading(readIsLeading())
    overlay.addEventListener('geometrychange', update)
    return () => overlay.removeEventListener('geometrychange', update)
  }, [])

  return isLeading
}

export function useMacWindowControlsWidth(): string {
  const [controls, setControls] = useState<{ width: number; height: number; scale: number } | null>(null)

  useLayoutEffect(() => {
    const overlay = getOverlay()
    if (!isMac || !overlay) return

    const update = () => {
      const { x, width, height } = overlay.getTitlebarAreaRect()
      if (!overlay.visible || height <= 0 || Math.abs(x + width - window.innerWidth) > 1) return

      const scale = window.devicePixelRatio
      // Native resize shifts x and rounds width; reserve stays fixed until titlebar height or scale changes.
      setControls((current) =>
        current?.height === height && current.scale === scale
          ? current
          : { width: window.innerWidth - width, height, scale }
      )
    }

    update()
    overlay.addEventListener('geometrychange', update)
    window.addEventListener('resize', update)
    return () => {
      overlay.removeEventListener('geometrychange', update)
      window.removeEventListener('resize', update)
    }
  }, [])

  return controls ? `${controls.width}px` : 'env(titlebar-area-x, 0px)'
}
