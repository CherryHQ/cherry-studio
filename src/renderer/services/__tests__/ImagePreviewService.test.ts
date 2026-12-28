import { fireEvent, render, cleanup } from '@testing-library/react'
import { createElement, type ComponentType } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as ImageUtils from '@renderer/utils/image'

import { ImagePreviewService } from '../ImagePreviewService'

vi.unmock('@cherrystudio/ui')

const mocks = vi.hoisted(() => ({
  imageInputToPreviewUrl: vi.fn(),
  popupShow: vi.fn<(props: { src: string; mediaType?: string }) => Promise<void>>(),
  container: undefined as
    | ComponentType<{ src: string; mediaType?: string; open: boolean; resolve: () => void }>
    | undefined
}))

vi.mock('@renderer/utils/image', () => ({
  imageInputToPreviewUrl: mocks.imageInputToPreviewUrl
}))

// Opt out of the global popup mock with a locally controllable createPopup so the test
// can observe the URL forwarded to the popup's show().
vi.mock('@renderer/services/popup', () => ({
  createPopup: vi.fn((container) => {
    mocks.container = container
    return { show: mocks.popupShow, hide: vi.fn() }
  })
}))

describe('ImagePreviewService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.imageInputToPreviewUrl.mockResolvedValue('blob:mock-url')
    mocks.popupShow.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  describe('show', () => {
    it('should delegate SVG element input with PNG format/scale to imageInputToPreviewUrl and show the popup', async () => {
      const mockSvgElement = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      const options = { format: 'png', scale: 2 } as const

      await expect(ImagePreviewService.show(mockSvgElement, options)).resolves.toBeUndefined()

      expect(mocks.imageInputToPreviewUrl).toHaveBeenCalledWith(mockSvgElement, options)
      expect(mocks.popupShow).toHaveBeenCalledWith({ src: 'blob:mock-url' })
    })

    it.each([
      ['element', 'image/svg+xml', 800, 500],
      ['blob', 'image/svg+xml', 800, 500],
      ['data', undefined, 800, 500],
      ['png', 'image/png', 160, 100]
    ] as const)('fits the converted %s input in the preview dialog', async (kind, mediaType, width, height) => {
      const { imageInputToPreviewUrl } = await vi.importActual<typeof ImageUtils>('@renderer/utils/image')
      mocks.imageInputToPreviewUrl.mockImplementationOnce(imageInputToPreviewUrl)
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"/>'
      const data = 'data:image/svg+xml,' + encodeURIComponent(svg)
      const input =
        kind === 'element'
          ? new DOMParser().parseFromString(svg, 'image/svg+xml').querySelector('svg')!
          : kind === 'data'
            ? data
            : new Blob([kind === 'png' ? new Uint8Array([137, 80, 78, 71]) : svg], { type: mediaType })
      vi.stubGlobal(
        'URL',
        class extends URL {
          static createObjectURL() {
            return 'blob:converted'
          }
        }
      )
      const bounds = vi
        .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(0, 0, 800, 600))
      try {
        await ImagePreviewService.show(input, { format: 'svg' })
        const [props] = mocks.popupShow.mock.calls[0]
        expect(props.src).toBe(kind === 'data' ? data : 'blob:converted')
        expect(props.mediaType).toBe(mediaType)
        const view = render(createElement(mocks.container!, { ...props, open: true, resolve: vi.fn() }))
        const image = view.getByAltText('')
        Object.defineProperties(image, { naturalWidth: { value: 160 }, naturalHeight: { value: 100 } })
        fireEvent.load(image)
        const scale = Number(image.style.transform.match(/scale\(([^)]+)\)/)?.[1])
        expect(parseFloat(image.style.width) * scale).toBeCloseTo(width)
        expect(parseFloat(image.style.height) * scale).toBeCloseTo(height)
      } finally {
        cleanup()
        bounds.mockRestore()
        vi.unstubAllGlobals()
      }
    })

    it('should reject and not show the popup when imageInputToPreviewUrl rejects (unsupported input type)', async () => {
      mocks.imageInputToPreviewUrl.mockRejectedValueOnce(new Error('Unsupported input type'))
      const unsupportedInput = { invalid: 'input' } as any

      await expect(ImagePreviewService.show(unsupportedInput)).rejects.toThrow('Unsupported input type')

      expect(mocks.popupShow).not.toHaveBeenCalled()
    })
  })
})

it('releases the popup-owned URL after dismissal, including popup errors', async () => {
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  mocks.imageInputToPreviewUrl.mockResolvedValueOnce('blob:popup-copy')
  mocks.popupShow.mockRejectedValueOnce(new Error('popup dismissed unexpectedly'))
  try {
    await expect(ImagePreviewService.show('blob:thumbnail-owner')).rejects.toThrow('popup dismissed unexpectedly')
    expect(revoke).toHaveBeenCalledWith('blob:popup-copy')
    expect(revoke).not.toHaveBeenCalledWith('blob:thumbnail-owner')
  } finally {
    revoke.mockRestore()
  }
})
