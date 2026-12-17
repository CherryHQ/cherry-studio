import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PopupHost } from '@renderer/components/PopupHost'
import { POPUP_EXIT_MS, popupService } from '@renderer/services/popup'

import { ImagePreviewService } from '../ImagePreviewService'

vi.mock('@renderer/services/popup', async (importOriginal) => await importOriginal())
vi.mock('@cherrystudio/ui', async (importOriginal) => await importOriginal())

const svgSource = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100" viewBox="0 0 160 100"/>'

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600))
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => 'blob:preview')
      static revokeObjectURL = vi.fn()
    }
  )
})

afterEach(async () => {
  cleanup()
  vi.useFakeTimers()
  for (const entry of [...popupService.getSnapshot()]) popupService.settle(entry.instanceId, undefined)
  vi.advanceTimersByTime(POPUP_EXIT_MS)
  vi.useRealTimers()
  await Promise.resolve()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('ImagePreviewService fitting', () => {
  it.each(['svg element', 'svg blob', 'svg data URL', 'png blob'] as const)(
    'fits %s while keeping small bitmap previews at their original size',
    async (source) => {
      const svg = new DOMParser().parseFromString(svgSource, 'image/svg+xml').documentElement as unknown as SVGElement
      const input =
        source === 'svg element'
          ? svg
          : source === 'svg data URL'
            ? `data:image/svg+xml,${encodeURIComponent(svgSource)}`
            : new Blob([source === 'svg blob' ? svgSource : 'png'], {
                type: source === 'svg blob' ? 'image/svg+xml;charset=utf-8' : 'image/png'
              })
      render(<PopupHost />)

      let closed: Promise<void>
      await act(async () => {
        closed = ImagePreviewService.show(input, { format: 'svg' })
      })
      const image = screen.getByAltText('')
      Object.defineProperties(image, {
        naturalWidth: { configurable: true, value: 160 },
        naturalHeight: { configurable: true, value: 100 }
      })
      fireEvent.load(image)

      // #28323: equivalent SVG inputs must fill the viewport; small bitmaps must not grow.
      const scale = Number(image.style.transform.match(/scale\(([^)]+)\)/)?.[1])
      expect(parseFloat(image.style.width) * scale).toBeCloseTo(source === 'png blob' ? 160 : 800)
      expect(parseFloat(image.style.height) * scale).toBeCloseTo(source === 'png blob' ? 100 : 500)

      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
      await act(async () => await closed!)
      if (source !== 'svg data URL') expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:preview')
    }
  )
})
