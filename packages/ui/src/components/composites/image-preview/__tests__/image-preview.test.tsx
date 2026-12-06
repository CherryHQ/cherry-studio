// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import * as React from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  ImagePreviewContextMenu,
  ImagePreviewDialog,
  type ImagePreviewItem,
  type ImagePreviewTransform,
  ImagePreviewTrigger,
  ImagePreviewViewport,
  useImagePreviewTransform
} from '../index'

const ITEMS: ImagePreviewItem[] = [
  { id: 'one', src: 'https://example.com/one.png', alt: 'One' },
  { id: 'two', src: 'https://example.com/two.png', alt: 'Two' }
]

const LABELS = {
  close: 'Close preview',
  flipHorizontal: 'Flip horizontal',
  flipVertical: 'Flip vertical',
  next: 'Next image',
  previous: 'Previous image',
  reset: 'Reset image',
  rotateLeft: 'Rotate left',
  rotateRight: 'Rotate right',
  zoomIn: 'Zoom in',
  zoomOut: 'Zoom out'
}

beforeAll(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }

  if (!HTMLElement.prototype.hasPointerCapture) {
    HTMLElement.prototype.hasPointerCapture = () => false
  }
  if (!HTMLElement.prototype.releasePointerCapture) {
    HTMLElement.prototype.releasePointerCapture = () => {}
  }
  if (!HTMLElement.prototype.setPointerCapture) {
    HTMLElement.prototype.setPointerCapture = () => {}
  }
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('useImagePreviewTransform', () => {
  // Track an asymmetric point relative to the image center in screen coordinates.
  const screenPoint = ({ rotation, flipX, flipY }: ImagePreviewTransform) => {
    const angle = (rotation * Math.PI) / 180
    const x = flipX ? -2 : 2
    const y = flipY ? -1 : 1
    return { x: x * Math.cos(angle) - y * Math.sin(angle), y: x * Math.sin(angle) + y * Math.cos(angle) }
  }

  it.each([0, 90, 180, 270, 30])('flips along screen axes at %s degrees', (rotation) => {
    const { result } = renderHook(() => useImagePreviewTransform({ initialTransform: { rotation } }))
    const before = screenPoint(result.current.transform)

    act(() => result.current.flipHorizontal())
    expect(screenPoint(result.current.transform).x).toBeCloseTo(-before.x)
    expect(screenPoint(result.current.transform).y).toBeCloseTo(before.y)

    act(() => result.current.flipVertical())
    expect(screenPoint(result.current.transform).x).toBeCloseTo(-before.x)
    expect(screenPoint(result.current.transform).y).toBeCloseTo(-before.y)

    act(() => result.current.flipHorizontal())
    expect(screenPoint(result.current.transform).x).toBeCloseTo(before.x)
    expect(screenPoint(result.current.transform).y).toBeCloseTo(-before.y)

    act(() => result.current.flipVertical())
    expect(screenPoint(result.current.transform).x).toBeCloseTo(before.x)
    expect(screenPoint(result.current.transform).y).toBeCloseTo(before.y)
  })

  it('keeps rotation directions after a horizontal flip', () => {
    const { result } = renderHook(() => useImagePreviewTransform())
    act(() => result.current.flipHorizontal())
    act(() => result.current.rotateRight())
    expect(screenPoint(result.current.transform).x).toBeCloseTo(-1)
    expect(screenPoint(result.current.transform).y).toBeCloseTo(-2)
    act(() => result.current.rotateLeft())
    expect(screenPoint(result.current.transform).x).toBeCloseTo(-2)
    expect(screenPoint(result.current.transform).y).toBeCloseTo(1)
  })

  it('clamps zoom and resets transform state', () => {
    const { result } = renderHook(() => useImagePreviewTransform({ maxZoom: 2, minZoom: 1, zoomStep: 0.5 }))

    expect(result.current.transform).toEqual({
      flipX: false,
      flipY: false,
      offsetX: 0,
      offsetY: 0,
      rotation: 0,
      zoom: 1
    })

    act(() => result.current.zoomOut())
    expect(result.current.transform.zoom).toBe(1)

    act(() => {
      result.current.zoomIn()
      result.current.zoomIn()
      result.current.zoomIn()
    })
    expect(result.current.transform.zoom).toBe(2)

    act(() => {
      result.current.rotateLeft()
      result.current.flipHorizontal()
      result.current.flipVertical()
    })
    expect(result.current.transform).toMatchObject({ flipX: true, flipY: true, rotation: 270 })

    act(() => result.current.reset())
    expect(result.current.transform).toEqual({
      flipX: false,
      flipY: false,
      offsetX: 0,
      offsetY: 0,
      rotation: 0,
      zoom: 1
    })
  })

  it('updates transform through a clamped patch API', () => {
    const { result } = renderHook(() => useImagePreviewTransform({ maxZoom: 2, minZoom: 1 }))

    act(() => result.current.update({ offsetX: 12, rotation: 450, zoom: -10 }))

    expect(result.current.transform).toMatchObject({ offsetX: 12, rotation: 90, zoom: 1 })
    expect(result.current.canZoomIn).toBe(true)
    expect(result.current.canZoomOut).toBe(false)
  })

  it('validates transform bounds at hook entry', () => {
    expect(() => renderHook(() => useImagePreviewTransform({ maxZoom: 1, minZoom: 2 }))).toThrow('minZoom <= maxZoom')
    expect(() => renderHook(() => useImagePreviewTransform({ zoomStep: 0 }))).toThrow('zoomStep > 0')
  })
})

describe('ImagePreviewViewport', () => {
  it('owns Ctrl-wheel image zoom while plain wheel still bubbles to the window', () => {
    function Preview() {
      const controls = useImagePreviewTransform()
      return (
        <>
          <ImagePreviewViewport item={ITEMS[0]} transformControls={controls} />
          <output aria-label="Image zoom">{controls.transform.zoom}</output>
        </>
      )
    }
    const windowWheel = vi.fn()
    window.addEventListener('wheel', windowWheel, { capture: false })
    try {
      render(<Preview />)
      const viewport = screen.getByTestId('image-preview-viewport')
      fireEvent.wheel(viewport, { ctrlKey: true, deltaY: -100 })
      expect(Number(screen.getByLabelText('Image zoom').textContent)).toBeGreaterThan(1)
      expect(windowWheel).not.toHaveBeenCalled()

      fireEvent.wheel(viewport, { deltaY: -100 })
      expect(windowWheel).toHaveBeenCalledOnce()
    } finally {
      window.removeEventListener('wheel', windowWheel, { capture: false })
    }
  })
})

describe('ImagePreviewDialog', () => {
  it('renders the active item and switches between images', () => {
    function Demo() {
      const [index, setIndex] = React.useState(0)
      return (
        <ImagePreviewDialog
          open
          items={ITEMS}
          activeIndex={index}
          onActiveIndexChange={setIndex}
          onOpenChange={vi.fn()}
          labels={LABELS}
        />
      )
    }

    render(<Demo />)

    expect(screen.getByAltText('One')).toHaveAttribute('src', ITEMS[0].src)

    fireEvent.click(screen.getByRole('button', { name: 'Next image' }))
    expect(screen.getByAltText('Two')).toHaveAttribute('src', ITEMS[1].src)

    fireEvent.click(screen.getByRole('button', { name: 'Previous image' }))
    expect(screen.getByAltText('One')).toHaveAttribute('src', ITEMS[0].src)
  })

  it('fades the full-screen preview and overlay without moving the image', () => {
    render(<ImagePreviewDialog open items={ITEMS} labels={LABELS} onOpenChange={vi.fn()} />)

    // Full-screen previews share the Dialog fade contract without directional translation.
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveClass('data-[state=open]:fade-in-0', 'data-[state=closed]:fade-out-0')
    expect(dialog).not.toHaveClass('data-[state=open]:animate-none', 'data-[state=closed]:animate-none')
    expect(dialog).not.toHaveClass(
      'data-[state=open]:slide-in-from-bottom-4',
      'data-[state=closed]:slide-out-to-bottom-4'
    )
    const overlay = document.querySelector('[data-slot="dialog-overlay"]')
    expect(overlay).toHaveClass('data-[state=open]:fade-in-0', 'data-[state=closed]:fade-out-0')
    expect(overlay).not.toHaveClass('data-[state=open]:animate-none', 'data-[state=closed]:animate-none')
    expect(screen.getByAltText('One')).not.toHaveClass('transition-transform')
  })

  it('reveals the image only after its fitted geometry is ready', () => {
    const getBoundingClientRect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      bottom: 600,
      height: 600,
      left: 0,
      right: 800,
      top: 0,
      width: 800,
      x: 0,
      y: 0,
      toJSON: () => ({})
    })

    render(<ImagePreviewDialog open items={ITEMS} labels={LABELS} onOpenChange={vi.fn()} />)

    const image = screen.getByAltText('One')
    expect(image).toHaveStyle({ visibility: 'hidden' })

    Object.defineProperties(image, {
      naturalHeight: { configurable: true, value: 1200 },
      naturalWidth: { configurable: true, value: 1600 }
    })
    fireEvent.load(image)

    expect(image).toHaveStyle({
      height: '1200px',
      transform: 'translate3d(0px, 0px, 0) rotate(0deg) scale(0.5) scaleX(1) scaleY(1)',
      visibility: 'visible',
      width: '1600px'
    })

    getBoundingClientRect.mockRestore()
  })

  it('runs injected toolbar actions with the active item', async () => {
    const onSelect = vi.fn()

    render(
      <ImagePreviewDialog
        open
        items={ITEMS}
        labels={LABELS}
        onOpenChange={vi.fn()}
        toolbarActions={[{ id: 'open-external', label: 'Open externally', onSelect }]}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Open externally' }))

    await act(async () => {
      await Promise.resolve()
    })

    expect(onSelect).toHaveBeenCalledWith(ITEMS[0], expect.objectContaining({ index: 0 }))
  })

  it('uses the viewport backdrop to close the dialog', () => {
    const onOpenChange = vi.fn()

    render(<ImagePreviewDialog open items={ITEMS} labels={LABELS} onOpenChange={onOpenChange} />)

    fireEvent.click(screen.getByTestId('image-preview-viewport'))

    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it.each(['Win32', 'Linux x86_64'])('zooms with a plain wheel on %s and resets from the icon control', (platform) => {
    using platformSpy = vi.spyOn(navigator, 'platform', 'get')
    platformSpy.mockReturnValue(platform)
    render(<ImagePreviewDialog open items={ITEMS} labels={LABELS} onOpenChange={vi.fn()} />)

    const viewport = screen.getByTestId('image-preview-viewport')
    const image = screen.getByAltText('One')
    fireEvent.wheel(viewport, { clientX: 0, clientY: 0, deltaY: -120 })

    expect(image).not.toHaveStyle({
      transform: 'translate3d(0px, 0px, 0) rotate(0deg) scale(1) scaleX(1) scaleY(1)'
    })

    fireEvent.click(screen.getByRole('button', { name: LABELS.reset }))
    expect(image).toHaveStyle({
      transform: 'translate3d(0px, 0px, 0) rotate(0deg) scale(1) scaleX(1) scaleY(1)'
    })
  })

  it('pans on macOS scroll and consumes cursor-anchored pinch events', () => {
    using platformSpy = vi.spyOn(navigator, 'platform', 'get')
    platformSpy.mockReturnValue('MacIntel')
    using viewportRect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    viewportRect.mockReturnValue(new DOMRect(0, 0, 800, 600))

    render(<ImagePreviewDialog open items={ITEMS} labels={LABELS} onOpenChange={vi.fn()} />)

    const image = screen.getByAltText<HTMLImageElement>('One')
    const viewport = screen.getByTestId('image-preview-viewport')
    Object.defineProperties(image, {
      naturalHeight: { value: 1200 },
      naturalWidth: { value: 1600 }
    })
    fireEvent.load(image)
    fireEvent.click(screen.getByRole('button', { name: LABELS.zoomIn }))
    fireEvent.wheel(viewport, { clientX: 400, clientY: 300, deltaX: 25, deltaY: 30 })

    expect(image.style.transform).toBe('translate3d(-25px, -30px, 0) rotate(0deg) scale(0.625) scaleX(1) scaleY(1)')

    const appWheelHandler = vi.fn()
    window.addEventListener('wheel', appWheelHandler)
    const pinch = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      clientX: 500,
      clientY: 300,
      ctrlKey: true,
      deltaY: -120
    })
    try {
      fireEvent(viewport, pinch)
      expect(pinch.defaultPrevented).toBe(true)
      expect(appWheelHandler).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('wheel', appWheelHandler)
    }

    const [, x, scale] = image.style.transform.match(/translate3d\(([^p]+)px, .* scale\(([^)]+)\)/) ?? []
    expect(Number(scale)).toBeGreaterThan(0.625)
    expect((100 - Number(x)) / Number(scale)).toBeCloseTo((100 + 25) / 0.625)
  })

  it('pinch-zooms with two touch points instead of panning', () => {
    // jsdom has no PointerEvent, so fired pointer events would carry neither pointerId nor pointerType.
    class TestPointerEvent extends MouseEvent {
      readonly pointerId: number
      readonly pointerType: string
      constructor(type: string, init: MouseEventInit & { pointerId?: number; pointerType?: string } = {}) {
        super(type, init)
        this.pointerId = init.pointerId ?? 1
        this.pointerType = init.pointerType ?? 'mouse'
      }
    }
    vi.stubGlobal('PointerEvent', TestPointerEvent)
    render(<ImagePreviewDialog open items={ITEMS} labels={LABELS} onOpenChange={vi.fn()} />)

    const viewport = screen.getByTestId('image-preview-viewport')
    const image = screen.getByAltText('One')
    const touch = (pointerId: number, clientX: number) => ({ pointerId, pointerType: 'touch', clientX, clientY: 0 })
    fireEvent.pointerDown(viewport, touch(1, -50))
    fireEvent.pointerDown(viewport, touch(2, 50))
    fireEvent.pointerMove(viewport, touch(2, 150))

    expect(image.style.transform).toContain('scale(2)')

    fireEvent.pointerUp(viewport, touch(2, 150))
    fireEvent.pointerMove(viewport, touch(1, 300))
    expect(image.style.transform).toContain('scale(2)')
    vi.unstubAllGlobals()
  })

  it('stops navigation at the first and last image', () => {
    render(<ImagePreviewDialog open items={ITEMS} labels={LABELS} onOpenChange={vi.fn()} />)

    expect(screen.getByRole('button', { name: LABELS.previous })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: LABELS.next }))
    expect(screen.getByAltText('Two')).toHaveAttribute('src', ITEMS[1].src)
    expect(screen.getByRole('button', { name: LABELS.next })).toBeDisabled()
  })

  it('clamps active index when the items list shrinks', () => {
    const { rerender } = render(
      <ImagePreviewDialog open defaultActiveIndex={1} items={ITEMS} labels={LABELS} onOpenChange={vi.fn()} />
    )

    expect(screen.getByAltText('Two')).toHaveAttribute('src', ITEMS[1].src)

    rerender(
      <ImagePreviewDialog open defaultActiveIndex={1} items={[ITEMS[0]]} labels={LABELS} onOpenChange={vi.fn()} />
    )

    expect(screen.getByAltText('One')).toHaveAttribute('src', ITEMS[0].src)
  })
})

describe('ImagePreviewTrigger', () => {
  it('opens a multi-image dialog from a thumbnail', () => {
    render(<ImagePreviewTrigger alt="Open preview" item={ITEMS[0]} items={ITEMS} dialogProps={{ labels: LABELS }} />)

    fireEvent.click(screen.getByRole('img', { name: 'Open preview' }))

    expect(screen.getByAltText('One')).toHaveAttribute('src', ITEMS[0].src)

    fireEvent.click(screen.getByRole('button', { name: 'Next image' }))
    expect(screen.getByAltText('Two')).toHaveAttribute('src', ITEMS[1].src)
  })

  it('keeps the active image when parent rerenders with inline items', () => {
    const { rerender } = render(
      <ImagePreviewTrigger alt="Open preview" item={ITEMS[0]} items={[...ITEMS]} dialogProps={{ labels: LABELS }} />
    )

    fireEvent.click(screen.getByRole('img', { name: 'Open preview' }))
    fireEvent.click(screen.getByRole('button', { name: 'Next image' }))

    expect(screen.getByAltText('Two')).toHaveAttribute('src', ITEMS[1].src)

    rerender(
      <ImagePreviewTrigger alt="Open preview" item={ITEMS[0]} items={[...ITEMS]} dialogProps={{ labels: LABELS }} />
    )

    expect(screen.getByAltText('Two')).toHaveAttribute('src', ITEMS[1].src)
  })
})

describe('ImagePreviewContextMenu', () => {
  it('renders and invokes injected context-menu actions', async () => {
    const onSelect = vi.fn()
    const context = {
      close: vi.fn(),
      index: 0,
      items: ITEMS,
      resetTransform: vi.fn(),
      transform: { flipX: false, flipY: false, offsetX: 0, offsetY: 0, rotation: 0, zoom: 1 }
    }

    render(
      <ImagePreviewContextMenu
        item={ITEMS[0]}
        actions={[{ id: 'copy-src', label: 'Copy source', onSelect }]}
        context={context}>
        <img src={ITEMS[0].src} alt={ITEMS[0].alt} />
      </ImagePreviewContextMenu>
    )

    fireEvent.contextMenu(screen.getByRole('img', { name: 'One' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy source' }))

    await act(async () => {
      await Promise.resolve()
    })

    expect(onSelect).toHaveBeenCalledWith(ITEMS[0], context)
  })
})
