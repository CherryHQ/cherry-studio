import { type Canvas, createCanvas, type Image as RasterImage, loadImage } from '@napi-rs/canvas'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { PaintingMaskEditorDialog } from '../PaintingMaskEditorDialog'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key })
}))

// jsdom has no 2D canvas: back every <canvas> with a real raster so the exported
// PNG is the actual pixels the editor produced.
const rasters = new WeakMap<HTMLCanvasElement, Canvas>()
function rasterOf(element: HTMLCanvasElement): Canvas {
  let raster = rasters.get(element)
  if (!raster || raster.width !== element.width || raster.height !== element.height) {
    raster = createCanvas(element.width, element.height)
    rasters.set(element, raster)
  }
  return raster
}

class RasterBackedImage {
  raster?: RasterImage
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  set src(value: string) {
    void loadImage(Buffer.from(value.split(',')[1], 'base64')).then((image) => {
      this.raster = image
      this.onload?.()
    })
  }
}

function toRasterSource(source: unknown) {
  if (source instanceof HTMLCanvasElement) return rasterOf(source)
  if (source instanceof RasterBackedImage) return source.raster
  return source
}

async function readPixels(dataUrl: string) {
  const image = await loadImage(Buffer.from(dataUrl.split(',')[1], 'base64'))
  const canvas = createCanvas(image.width, image.height)
  const ctx = canvas.getContext('2d')
  ctx.drawImage(image, 0, 0)
  const pixels = ctx.getImageData(0, 0, image.width, image.height)
  return {
    width: image.width,
    height: image.height,
    at: (x: number, y: number) =>
      Array.from(pixels.data.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 3))
  }
}

const WHITE = [255, 255, 255]
const BLACK = [0, 0, 0]

function firePointer(element: Element, type: string, init: Record<string, number>) {
  const event = new Event(type, { bubbles: true, cancelable: true })
  for (const [key, value] of Object.entries({ button: 0, pointerId: 1, ...init })) {
    Object.defineProperty(event, key, { value })
  }
  fireEvent(element, event)
}

/** The base image is 200×100 natural pixels, displayed at 100×50 (scale 2). */
function loadBaseImage(container: HTMLElement) {
  const image = container.querySelector('img')
  if (!image) throw new Error('Expected the base image')
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: 200 },
    naturalHeight: { configurable: true, value: 100 }
  })
  fireEvent.load(image)
  const canvas = screen.getByTestId('painting-mask-canvas')
  canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 50 }) as DOMRect
  return canvas
}

function paintDot(canvas: Element, clientX: number, clientY: number) {
  firePointer(canvas, 'pointerdown', { clientX, clientY })
  firePointer(canvas, 'pointerup', { clientX, clientY })
}

function renderEditor(props: Partial<Parameters<typeof PaintingMaskEditorDialog>[0]> = {}) {
  const onApply = vi.fn()
  const onOpenChange = vi.fn()
  const view = render(
    <PaintingMaskEditorDialog
      open
      onOpenChange={onOpenChange}
      imageUrl="file:///tmp/base.png"
      onApply={onApply}
      {...props}
    />
  )
  return { ...view, onApply, onOpenChange }
}

describe('PaintingMaskEditorDialog', () => {
  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
      const ctx = rasterOf(this).getContext('2d')
      return new Proxy(ctx, {
        get(target, property) {
          if (property === 'drawImage') {
            return (source: unknown, ...rest: number[]) =>
              (target.drawImage as (...args: unknown[]) => void)(toRasterSource(source), ...rest)
          }
          const value = Reflect.get(target, property)
          return typeof value === 'function' ? value.bind(target) : value
        },
        set(target, property, value) {
          return Reflect.set(target, property, value)
        }
      }) as unknown as CanvasRenderingContext2D
    })
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(function (this: HTMLCanvasElement) {
      return `data:image/png;base64,${rasterOf(this).encodeSync('png').toString('base64')}`
    })
    vi.stubGlobal('Image', RasterBackedImage)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('exports a black/white PNG at the base image natural size with painted areas white', async () => {
    const { container, onApply, onOpenChange } = renderEditor()
    const canvas = loadBaseImage(container)

    // Screen (25, 25) maps to natural (50, 50); the 40px brush covers 80 natural px.
    paintDot(canvas, 25, 25)
    fireEvent.click(screen.getByRole('button', { name: 'paintings.mask.apply' }))

    expect(onApply).toHaveBeenCalledTimes(1)
    const mask = await readPixels(onApply.mock.calls[0][0])
    expect([mask.width, mask.height]).toEqual([200, 100])
    expect(mask.at(50, 50)).toEqual(WHITE)
    expect(mask.at(195, 95)).toEqual(BLACK)
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('erases painted areas back to preserved black', async () => {
    const { container, onApply } = renderEditor()
    const canvas = loadBaseImage(container)

    paintDot(canvas, 25, 25)
    paintDot(canvas, 75, 25)
    fireEvent.click(screen.getByRole('button', { name: 'paintings.mask.eraser' }))
    paintDot(canvas, 75, 25)
    fireEvent.click(screen.getByRole('button', { name: 'paintings.mask.apply' }))

    const mask = await readPixels(onApply.mock.calls[0][0])
    expect(mask.at(50, 50)).toEqual(WHITE)
    expect(mask.at(150, 50)).toEqual(BLACK)
  })

  it('undoes strokes and clears, refusing to apply an empty mask', async () => {
    const { container, onApply } = renderEditor()
    const canvas = loadBaseImage(container)
    const apply = screen.getByRole('button', { name: 'paintings.mask.apply' })
    expect(apply).toBeDisabled()

    paintDot(canvas, 25, 25)
    paintDot(canvas, 75, 25)
    fireEvent.click(screen.getByRole('button', { name: 'common.undo' }))
    fireEvent.click(apply)
    const mask = await readPixels(onApply.mock.calls[0][0])
    expect(mask.at(50, 50)).toEqual(WHITE)
    expect(mask.at(150, 50)).toEqual(BLACK)

    fireEvent.click(screen.getByRole('button', { name: 'common.clear' }))
    expect(apply).toBeDisabled()
  })

  it('reopens a previously applied mask as the editable starting point', async () => {
    const initial = createCanvas(200, 100)
    const initialCtx = initial.getContext('2d')
    initialCtx.fillStyle = '#000000'
    initialCtx.fillRect(0, 0, 200, 100)
    initialCtx.fillStyle = '#FFFFFF'
    initialCtx.fillRect(150, 0, 50, 100)
    const { container, onApply } = renderEditor({
      initialMaskDataUrl: `data:image/png;base64,${initial.encodeSync('png').toString('base64')}`
    })
    loadBaseImage(container)

    const apply = screen.getByRole('button', { name: 'paintings.mask.apply' })
    await waitFor(() => expect(apply).toBeEnabled())
    fireEvent.click(apply)

    const mask = await readPixels(onApply.mock.calls[0][0])
    expect(mask.at(175, 50)).toEqual(WHITE)
    expect(mask.at(50, 50)).toEqual(BLACK)
  })

  it('cancels without applying', () => {
    const { container, onApply, onOpenChange } = renderEditor()
    paintDot(loadBaseImage(container), 25, 25)

    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }))

    expect(onApply).not.toHaveBeenCalled()
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('zooms in and resets the stage transform from toolbar controls', () => {
    const { container } = renderEditor()
    loadBaseImage(container)

    const zoomOut = screen.getByRole('button', { name: 'preview.zoom_out' })
    const zoomIn = screen.getByRole('button', { name: 'preview.zoom_in' })
    const reset = screen.getByRole('button', { name: 'preview.reset' })
    const stage = screen.getByTestId('painting-mask-stage')

    expect(zoomOut).toBeDisabled()
    expect(reset).toBeDisabled()
    expect(stage.style.transform).toContain('scale(1)')

    fireEvent.click(zoomIn)

    expect(zoomOut).toBeEnabled()
    expect(reset).toBeEnabled()
    expect(stage.style.transform).toContain('scale(1.25)')

    fireEvent.click(reset)

    expect(zoomOut).toBeDisabled()
    expect(reset).toBeDisabled()
    expect(stage.style.transform).toContain('scale(1)')
  })

  it('pans without painting while Space is held, then paints normally after release', async () => {
    const { container, onApply } = renderEditor()
    const canvas = loadBaseImage(container)
    const apply = screen.getByRole('button', { name: 'paintings.mask.apply' })

    fireEvent.keyDown(window, { code: 'Space' })
    firePointer(canvas, 'pointerdown', { clientX: 25, clientY: 25 })
    firePointer(canvas, 'pointermove', { clientX: 60, clientY: 35 })
    firePointer(canvas, 'pointerup', { clientX: 60, clientY: 35 })
    expect(apply).toBeDisabled()

    fireEvent.keyUp(window, { code: 'Space' })
    paintDot(canvas, 25, 25)
    expect(apply).toBeEnabled()
    fireEvent.click(apply)

    const mask = await readPixels(onApply.mock.calls[0][0])
    expect(mask.at(50, 50)).toEqual(WHITE)
    expect(mask.at(195, 95)).toEqual(BLACK)
  })
})
