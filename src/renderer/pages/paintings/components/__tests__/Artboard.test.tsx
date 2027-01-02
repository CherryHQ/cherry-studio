import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ImgHTMLAttributes, ReactNode } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as CherryStudioUI from '@cherrystudio/ui'
import type { FileMetadata } from '@renderer/types/file'

import type { PaintingData } from '../../model/types/paintingData'

vi.mock('@cherrystudio/ui', async () => {
  const actual = await vi.importActual<typeof CherryStudioUI>('@cherrystudio/ui')
  return {
    ...actual,
    Tooltip: ({ children }: { children: ReactNode }) => children
  }
})

vi.mock('@renderer/components/ImageViewer', async () => {
  const React = await import('react')

  return {
    default: function MockImageViewer({
      contextMenuTransform,
      onClick,
      onContextMenu,
      preview,
      ...props
    }: ImgHTMLAttributes<HTMLImageElement> & {
      contextMenuTransform?: { rotation?: number }
      preview?: unknown
    }) {
      const [showContextActions, setShowContextActions] = React.useState(false)
      const [previewOpen, setPreviewOpen] = React.useState(false)
      const previewEnabled = preview !== false

      return (
        <>
          <img
            {...props}
            data-context-menu-rotation={contextMenuTransform?.rotation}
            data-preview-enabled={previewEnabled ? 'true' : 'false'}
            onClick={(event) => {
              onClick?.(event)
              if (!event.defaultPrevented && previewEnabled) {
                setPreviewOpen(true)
              }
            }}
            onContextMenu={(event) => {
              onContextMenu?.(event)
              setShowContextActions(true)
            }}
          />
          {previewOpen && <div data-testid="image-preview-dialog" role="dialog" aria-label="preview.label" />}
          {showContextActions && (
            <>
              <button type="button">common.copy</button>
              <button type="button">preview.copy.src</button>
              <button type="button">common.download</button>
            </>
          )}
        </>
      )
    }
  }
})

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => (key === 'paintings.generating' ? '绘图进行中，请不要离开页面' : key)
  })
}))

vi.mock('@renderer/utils/image', () => ({
  convertImageToPng: vi.fn()
}))

vi.mock('@renderer/hooks/useModel', () => ({
  useModels: () => ({
    models: [
      { providerId: 'other-provider', apiModelId: 'flux-schnell', name: 'Other Flux' },
      { providerId: 'silicon', apiModelId: 'flux-schnell', name: 'Flux Schnell' }
    ]
  })
}))

const mockComputeImageNaturalSize = vi.hoisted(() => vi.fn())
const mockWriteText = vi.hoisted(() => vi.fn())
vi.mock('../../utils/computeImageNaturalSize', () => ({
  computeImageNaturalSize: mockComputeImageNaturalSize
}))

// The skeleton owns its own aspect-ratio + registry-support logic (covered by
// PaintingImageSkeleton.test.tsx); here we only assert Artboard swaps to it
// while generating, so a lightweight stand-in keeps this test off the data layer.
const mockSkeletonProps = vi.hoisted(() => vi.fn())
vi.mock('../PaintingImageSkeleton', () => ({
  default: (props: {
    imageUrl?: string
    naturalWidth?: number
    naturalHeight?: number
    onRevealReady?: () => void
    topBar?: React.ReactNode
    footerReserve?: number
  }) => {
    mockSkeletonProps(props)
    return (
      <div>
        {props.topBar}
        <button
          type="button"
          data-testid="painting-image-skeleton"
          data-image-url={props.imageUrl ?? ''}
          data-natural-width={props.naturalWidth ?? ''}
          data-natural-height={props.naturalHeight ?? ''}
          data-footer-reserve={props.footerReserve ?? ''}
          onClick={() => props.onRevealReady?.()}
        />
      </div>
    )
  }
}))

// usePaintingSizeInfo (aspect ratio + size label) is unit-tested via
// form/__tests__/paintingSize.test.ts; here it's just the prompt bar's size-text
// source, so a hoisted stub keeps that assertion simple.
const mockUsePaintingSizeInfo = vi.hoisted(() =>
  vi.fn(() => ({ ratio: null as number | null, sizeLabel: undefined as string | undefined }))
)
vi.mock('../../hooks/usePaintingSizeInfo', () => ({
  usePaintingSizeInfo: mockUsePaintingSizeInfo
}))

const { default: Artboard } = await import('../Artboard')

const makeFile = (id: string): FileMetadata => ({
  id,
  name: `${id}.png`,
  origin_name: `${id}.png`,
  path: `/tmp/${id}.png`,
  size: 100,
  ext: '.png',
  type: 'image',
  created_at: '2026-01-01T00:00:00.000Z',
  count: 1
})

const makePainting = (overrides: Partial<PaintingData> = {}): PaintingData => ({
  id: 'painting-1',
  providerId: 'openai',
  mode: 'generate',
  prompt: '',
  files: [makeFile('image-1'), makeFile('image-2')],
  ...overrides
})

const firePointer = (element: Element, type: string, init: Record<string, number | string>) => {
  const event = new Event(type, { bubbles: true, cancelable: true })

  for (const [key, value] of Object.entries(init)) {
    Object.defineProperty(event, key, { value })
  }

  fireEvent(element, event)
}

function loadDisplayedImage(width: number, height: number) {
  const image = screen.getByTestId('artboard-image-transform')
  Object.defineProperties(image, {
    naturalWidth: { configurable: true, value: width },
    naturalHeight: { configurable: true, value: height }
  })
  fireEvent.load(image)
}

describe('Artboard', () => {
  beforeAll(() => {
    HTMLElement.prototype.setPointerCapture ??= vi.fn()
    HTMLElement.prototype.releasePointerCapture ??= vi.fn()
    HTMLElement.prototype.hasPointerCapture ??= vi.fn(() => true)
  })

  beforeEach(() => {
    mockComputeImageNaturalSize.mockReset()
    mockWriteText.mockReset()
    mockWriteText.mockResolvedValue(undefined)
    mockSkeletonProps.mockClear()
    mockUsePaintingSizeInfo.mockReset()
    mockUsePaintingSizeInfo.mockReturnValue({ ratio: null, sizeLabel: undefined })
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: mockWriteText } })
  })

  it('renders the shimmer skeleton while generating', () => {
    render(<Artboard painting={makePainting()} isLoading={true} />)

    expect(screen.getByTestId('painting-image-skeleton')).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
    expect(screen.queryByRole('img', { name: 'paintings.image_placeholder' })).not.toBeInTheDocument()
  })

  it('renders the generated image and no skeleton when idle', () => {
    render(<Artboard painting={makePainting()} isLoading={false} />)

    expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument()
    expect(document.querySelector('img')).not.toBeNull()
    expect(screen.queryByRole('img', { name: 'paintings.image_placeholder' })).not.toBeInTheDocument()
  })

  it('renders the page counter as a static footer below the image, not an overlay', () => {
    // Regression (#20647): the counter must never cover the bottom strip of a generation.
    render(<Artboard painting={makePainting()} isLoading={false} />)

    const indicator = screen.getByTestId('artboard-page-indicator')
    expect(indicator).toBeInTheDocument()
    expect(indicator).toHaveTextContent('1 / 2')
    // Static flow: no absolute positioning to overlay image pixels.
    expect(indicator.className).not.toMatch(/absolute/)
    expect(indicator.className).toMatch(/shrink-0/)
  })

  it('shares the footer reservation with the reveal skeleton so height-limited images do not shrink on handoff', () => {
    // Regression (#25249 review): the skeleton and the final viewer must deduct
    // the same footer space, otherwise the image shrinks when the reveal finishes.
    render(<Artboard painting={makePainting()} isLoading={true} />)

    const skeleton = screen.getByTestId('painting-image-skeleton')
    const reserve = Number(skeleton.getAttribute('data-footer-reserve'))
    expect(Number.isFinite(reserve)).toBe(true)
    expect(reserve).toBeGreaterThan(0)
  })

  it('enters reveal skeleton before showing a newly generated image', () => {
    mockComputeImageNaturalSize.mockReturnValue(new Promise(() => {}))
    const painting = makePainting({ files: [] })
    const { rerender } = render(<Artboard painting={painting} isLoading={true} />)

    rerender(<Artboard painting={makePainting()} isLoading={false} />)

    expect(screen.getByTestId('painting-image-skeleton')).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
    expect(mockComputeImageNaturalSize).toHaveBeenCalledWith('file:///tmp/image-1.png')
    // Pending: the natural size is still decoding, so the image url (and the whole
    // reveal transition it drives) is withheld from the skeleton until `ready`.
    expect(screen.getByTestId('painting-image-skeleton')).toHaveAttribute('data-image-url', '')
  })

  it('keeps the reveal skeleton when loading finishes before the image arrives', async () => {
    mockComputeImageNaturalSize.mockResolvedValue({ naturalWidth: 512, naturalHeight: 512 })
    const painting = makePainting({ files: [] })
    const { rerender } = render(<Artboard painting={painting} isLoading={true} />)

    rerender(<Artboard painting={painting} isLoading={false} />)

    expect(screen.getByTestId('painting-image-skeleton')).toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
    expect(mockComputeImageNaturalSize).not.toHaveBeenCalled()

    rerender(<Artboard painting={makePainting()} isLoading={false} />)

    await waitFor(() =>
      expect(screen.getByTestId('painting-image-skeleton')).toHaveAttribute('data-image-url', 'file:///tmp/image-1.png')
    )
    expect(document.querySelector('img')).toBeNull()
  })

  it('clears the reveal skeleton when generation is canceled before any image exists', () => {
    const painting = makePainting({ files: [] })
    const { rerender } = render(<Artboard painting={painting} isLoading={true} />)

    // A canceled generation never produces a file, so the reveal machine must
    // escape `{ status: 'awaiting' }` on the generationStatus change alone —
    // nothing else changes to escape it, since `files` stays empty after a cancel.
    rerender(<Artboard painting={{ ...painting, generationStatus: 'canceled' }} isLoading={false} />)

    expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
  })

  it('clears the reveal skeleton when generation fails before any image exists', () => {
    const painting = makePainting({ files: [] })
    const { rerender } = render(<Artboard painting={painting} isLoading={true} />)

    rerender(<Artboard painting={{ ...painting, generationStatus: 'failed' }} isLoading={false} />)

    expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument()
    expect(document.querySelector('img')).toBeNull()
  })

  it('passes the image url and natural size to the reveal skeleton before showing the image', async () => {
    mockComputeImageNaturalSize.mockResolvedValue({ naturalWidth: 512, naturalHeight: 768 })
    const painting = makePainting({ files: [] })
    const { rerender } = render(<Artboard painting={painting} isLoading={true} />)

    rerender(<Artboard painting={makePainting()} isLoading={false} />)

    await waitFor(() =>
      expect(screen.getByTestId('painting-image-skeleton')).toHaveAttribute('data-image-url', 'file:///tmp/image-1.png')
    )
    const skeleton = screen.getByTestId('painting-image-skeleton')
    expect(skeleton).toHaveAttribute('data-natural-width', '512')
    expect(skeleton).toHaveAttribute('data-natural-height', '768')
    expect(document.querySelector('img')).toBeNull()

    fireEvent.click(screen.getByTestId('painting-image-skeleton'))

    expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument()
    expect(document.querySelector('img')).not.toBeNull()
  })

  it('shows the image immediately when natural size computation returns null', async () => {
    mockComputeImageNaturalSize.mockResolvedValue(null)
    const painting = makePainting({ files: [] })
    const { rerender } = render(<Artboard painting={painting} isLoading={true} />)

    rerender(<Artboard painting={makePainting()} isLoading={false} />)

    await waitFor(() => expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument())
    expect(document.querySelector('img')).not.toBeNull()
  })

  it('shows the image immediately when natural size computation rejects', async () => {
    mockComputeImageNaturalSize.mockRejectedValue(new Error('decode failed'))
    const painting = makePainting({ files: [] })
    const { rerender } = render(<Artboard painting={painting} isLoading={true} />)

    rerender(<Artboard painting={makePainting()} isLoading={false} />)

    await waitFor(() => expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument())
    expect(document.querySelector('img')).not.toBeNull()
  })

  describe('reveal state isolation across paintings', () => {
    it('does not strand a newly selected file-less painting in a fake generating skeleton', () => {
      mockComputeImageNaturalSize.mockReturnValue(new Promise(() => {}))
      // Painting A is generating (no files yet).
      const { rerender } = render(<Artboard painting={makePainting({ id: 'A', files: [] })} isLoading={true} />)
      expect(screen.getByTestId('painting-image-skeleton')).toBeInTheDocument()

      // Selecting a different, file-less painting B (which is not generating) must
      // not leak A's loading state and pin B in a permanent "awaiting" skeleton.
      rerender(<Artboard painting={makePainting({ id: 'B', files: [] })} isLoading={false} />)

      expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument()
      expect(document.querySelector('img')).toBeNull()
    })

    it('shows an already-generated painting immediately instead of replaying a reveal on switch', () => {
      mockComputeImageNaturalSize.mockReturnValue(new Promise(() => {}))
      const { rerender } = render(<Artboard painting={makePainting({ id: 'A', files: [] })} isLoading={true} />)

      // Switch mid-generation to a different painting that already has files.
      rerender(<Artboard painting={makePainting({ id: 'C' })} isLoading={false} />)

      // The finished image shows at once — no reveal skeleton, no redundant natural-size pass.
      expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument()
      expect(document.querySelector('img')).not.toBeNull()
      expect(mockComputeImageNaturalSize).not.toHaveBeenCalled()
    })

    it('drops an in-flight reveal when the painting changes mid-reveal', async () => {
      mockComputeImageNaturalSize.mockResolvedValue({ naturalWidth: 512, naturalHeight: 512 })
      const { rerender } = render(<Artboard painting={makePainting({ id: 'A', files: [] })} isLoading={true} />)
      // A finishes generating and enters its reveal (natural size resolves).
      rerender(<Artboard painting={makePainting({ id: 'A' })} isLoading={false} />)
      await waitFor(() =>
        expect(screen.getByTestId('painting-image-skeleton')).toHaveAttribute(
          'data-image-url',
          'file:///tmp/image-1.png'
        )
      )

      // Switching to a different, already-generated painting cancels A's reveal.
      rerender(<Artboard painting={makePainting({ id: 'C' })} isLoading={false} />)

      expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument()
      expect(document.querySelector('img')).not.toBeNull()
    })

    it('shows a plain generating skeleton (no stale reveal) while an already-revealed painting regenerates', async () => {
      mockComputeImageNaturalSize.mockResolvedValue({ naturalWidth: 512, naturalHeight: 512 })
      const { rerender } = render(<Artboard painting={makePainting({ files: [] })} isLoading={true} />)
      rerender(<Artboard painting={makePainting()} isLoading={false} />)
      await waitFor(() =>
        expect(screen.getByTestId('painting-image-skeleton')).toHaveAttribute(
          'data-image-url',
          'file:///tmp/image-1.png'
        )
      )

      // Regenerating the same painting drops back to a plain generating skeleton —
      // the previous run's reveal payload never bleeds through while loading.
      rerender(<Artboard painting={makePainting()} isLoading={true} />)

      expect(screen.getByTestId('painting-image-skeleton')).toHaveAttribute('data-image-url', '')
    })
  })

  describe('prompt bar', () => {
    const hasExactText =
      (expected: string) =>
      (_content: string, element: Element | null): boolean =>
        element?.textContent === expected &&
        Array.from(element.children).every((child) => child.textContent !== expected)

    it.each([
      ['2.5K', '2.5K → 2560×2560'],
      [undefined, '2560×2560']
    ])('shows only the saved FLUX resolution (%s) alongside returned pixels', (requestedSize, label) => {
      const outputModel = { providerId: 'openrouter', model: 'black-forest-labs/flux-3-1-image' }
      const painting = makePainting({ ...outputModel, requestedSize, params: { resolution: '2.5K' } })
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: null, sizeLabel: '2.5K' })
      const { rerender } = render(<Artboard painting={painting} isLoading={false} outputModel={outputModel} />)
      loadDisplayedImage(2560, 2560)
      expect(screen.getByText(hasExactText(outputModel.model + ' · ' + label))).toBeVisible()
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: null, sizeLabel: '4K' })
      rerender(
        <Artboard
          painting={{ ...painting, params: { resolution: '4K' } }}
          isLoading={false}
          outputModel={outputModel}
        />
      )
      expect(screen.getByText(hasExactText(outputModel.model + ' · ' + label))).toBeVisible()
      if (!requestedSize) expect(screen.queryByText(/→/)).toBeNull()
    })

    it('keeps 1792×1024 after switching away and back twice without submitting', () => {
      const outputModel = { providerId: 'openai', model: 'dall-e-3' }
      const painting = makePainting({ ...outputModel, requestedSize: '1792x1024' })
      const board = <Artboard painting={painting} isLoading={false} outputModel={outputModel} />
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1.75, sizeLabel: '1792×1024' })
      const { rerender } = render(board)
      loadDisplayedImage(1792, 1024)
      const image = document.querySelector('img')
      expect(screen.getByText(hasExactText('dall-e-3 · 1792×1024'))).toBeVisible()

      for (let i = 0; i < 2; i++) {
        mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1664 / 928, sizeLabel: '1664×928' })
        rerender(
          <Artboard
            painting={{ ...painting, providerId: 'alibaba', model: 'qwen-image' }}
            isLoading={false}
            outputModel={outputModel}
          />
        )
        expect(screen.getByText(hasExactText('dall-e-3 · 1792×1024'))).toBeVisible()
        mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1, sizeLabel: '1024×1024' })
        rerender(board)
        expect(document.querySelector('img')).toBe(image)
        expect(screen.getByText(hasExactText('dall-e-3 · 1792×1024'))).toBeVisible()
      }
    })

    it.each([
      [1792, 1024, '1792×1024'],
      [4096, 2048, '1792×1024 → 4096×2048']
    ] as const)('ignores same-model draft edits and reopened defaults for %s×%s', (width, height, label) => {
      const outputModel = { providerId: 'openai', model: 'dall-e-3' }
      const painting = makePainting({ ...outputModel, requestedSize: '1792x1024' })
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1.75, sizeLabel: '1792×1024' })
      const board = <Artboard painting={painting} isLoading={false} outputModel={outputModel} />
      const { rerender, unmount } = render(board)
      loadDisplayedImage(width, height)
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1024 / 1792, sizeLabel: '1024×1792' })
      rerender(
        <Artboard
          painting={{ ...painting, params: { size: '1024x1792' } }}
          isLoading={false}
          outputModel={outputModel}
        />
      )
      expect(screen.getByText(hasExactText('dall-e-3 · ' + label))).toBeVisible()
      rerender(
        <Artboard
          painting={{ ...painting, providerId: 'alibaba', model: 'qwen-image' }}
          isLoading={false}
          outputModel={outputModel}
        />
      )
      expect(screen.getByText(hasExactText('dall-e-3 · ' + label))).toBeVisible()
      unmount()
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1, sizeLabel: '1024×1024' })
      render(board)
      loadDisplayedImage(width, height)
      expect(screen.getByText(hasExactText('dall-e-3 · ' + label))).toBeVisible()
    })

    it('shows the recorded model with the requested size alongside returned pixels', () => {
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1, sizeLabel: '1024×1792' })
      render(
        <Artboard
          painting={makePainting({
            requestedSize: '1024x1024',
            prompt: 'a landscape',
            providerId: 'silicon',
            model: 'flux-schnell'
          })}
          isLoading={false}
          outputModel={{ providerId: 'silicon', model: 'flux-schnell' }}
        />
      )

      loadDisplayedImage(4096, 2048)

      expect(screen.getByText(hasExactText('Flux Schnell · 1024×1024 → 4096×2048'))).toBeVisible()
    })

    it.each([
      ['silicon', 'other-model'],
      ['other-provider', 'flux-schnell']
    ])('keeps the displayed pixels when the next request switches to %s/%s', (providerId, model) => {
      const outputModel = { providerId: 'silicon', model: 'flux-schnell' }
      const painting = makePainting(outputModel)
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1, sizeLabel: '1024×1024' })
      const { rerender } = render(<Artboard painting={painting} isLoading={false} outputModel={outputModel} />)
      loadDisplayedImage(1024, 1024)
      expect(screen.getByText(hasExactText('Flux Schnell · 1024×1024'))).toBeVisible()

      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1, sizeLabel: 'Auto' })
      rerender(<Artboard painting={{ ...painting, providerId, model }} isLoading={false} outputModel={outputModel} />)

      expect(screen.getByText(hasExactText('Flux Schnell · 1024×1024'))).toBeVisible()
      expect(screen.queryByText(/Auto →/)).not.toBeInTheDocument()
    })

    it('shows matching requested and returned sizes only once without an arrow', () => {
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1, sizeLabel: '4096×2048' })
      render(
        <Artboard
          painting={makePainting({ prompt: 'a landscape', providerId: 'silicon', model: 'flux-schnell' })}
          isLoading={false}
          outputModel={{ providerId: 'silicon', model: 'flux-schnell' }}
        />
      )

      loadDisplayedImage(4096, 2048)

      expect(screen.getByText(hasExactText('Flux Schnell · 4096×2048'))).toBeVisible()
      expect(screen.queryByText(/→/)).toBeNull()
    })

    it('shows the recorded model and returned pixels without an arrow when the requested size is unavailable', () => {
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: null, sizeLabel: undefined })
      render(
        <Artboard
          painting={makePainting({ prompt: 'a landscape' })}
          isLoading={false}
          outputModel={{ providerId: 'silicon', model: 'flux-schnell' }}
        />
      )

      loadDisplayedImage(4096, 2048)

      expect(screen.getByText(hasExactText('Flux Schnell · 4096×2048'))).toBeVisible()
      expect(screen.queryByText(/→/)).toBeNull()
    })

    it('shows only returned pixels when there is no recorded output model', () => {
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1, sizeLabel: '1024×1024' })
      render(<Artboard painting={makePainting({ prompt: 'a landscape', model: 'flux-schnell' })} isLoading={false} />)

      loadDisplayedImage(4096, 2048)

      expect(screen.getByText('4096×2048')).toBeVisible()
      expect(screen.queryByText(/Flux Schnell|flux-schnell/)).not.toBeInTheDocument()
    })

    it('clears returned pixels when switching files until the next image loads', async () => {
      const user = userEvent.setup()
      render(
        <Artboard painting={makePainting({ prompt: 'a landscape', requestedSize: '1792x1024' })} isLoading={false} />
      )
      loadDisplayedImage(4096, 2048)
      expect(screen.getByText('1792×1024 → 4096×2048')).toBeVisible()

      await user.click(screen.getByRole('button', { name: 'preview.next' }))

      expect(screen.queryByText(/4096×2048/)).not.toBeInTheDocument()
      expect(screen.getByText('1792×1024')).toBeVisible()
      loadDisplayedImage(2048, 4096)
      expect(screen.getByText('1792×1024 → 2048×4096')).toBeVisible()
    })

    it('shows output metadata without an empty prompt trigger', () => {
      render(
        <Artboard
          painting={makePainting()}
          isLoading={false}
          outputModel={{ providerId: 'silicon', model: 'flux-schnell' }}
        />
      )
      loadDisplayedImage(4096, 2048)

      expect(screen.getByText(hasExactText('Flux Schnell · 4096×2048'))).toBeVisible()
      expect(screen.queryByRole('button', { name: '' })).not.toBeInTheDocument()
      expect(screen.queryByRole('dialog', { name: 'common.prompt' })).not.toBeInTheDocument()
    })

    it('protects the prompt slot and requested-to-returned size suffix for portrait output (#28258)', () => {
      const prompt = 'a portrait'
      const sizeSuffix = '1536×1024 → 1024×1536'
      const metadataLabel = `Flux Schnell · ${sizeSuffix}`
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1024 / 1536, sizeLabel: '1536×1024' })
      render(
        <Artboard
          painting={makePainting({
            prompt,
            requestedSize: '1536x1024',
            providerId: 'silicon',
            model: 'flux-schnell'
          })}
          isLoading={false}
          outputModel={{ providerId: 'silicon', model: 'flux-schnell' }}
        />
      )
      loadDisplayedImage(1024, 1536)

      const metadata = screen.getByText(hasExactText(metadataLabel))
      expect(metadata).toBeVisible()
      expect(metadata).toHaveAttribute('title', metadataLabel)
      expect(metadata.textContent).toBe(metadataLabel)

      // In #28258, a portrait result at 130% zoom squeezed the prompt button to 0px
      // and pushed the size receipt past the image edge.
      expect(screen.getByRole('button', { name: prompt }).parentElement).toHaveClass('min-w-5')
      expect(metadata).not.toHaveClass('shrink-0')
      expect(metadata).toHaveClass('min-w-0', 'overflow-hidden')
      const suffix = Array.from(metadata.children).find((child) => child.textContent?.includes(sizeSuffix))
      expect(suffix).toHaveClass('shrink-0', 'whitespace-pre')
      expect(screen.getByText('Flux Schnell')).toHaveClass('min-w-0', 'truncate')
    })

    it('protects the prompt slot and returned-size suffix for portrait output without a requested size (#27359)', () => {
      const prompt = 'a portrait'
      // Auto submissions record no requested size (see requestedSizeFromParams), so the
      // receipt is model + returned pixels only.
      const sizeSuffix = '864×1536'
      const metadataLabel = `Flux Schnell · ${sizeSuffix}`
      render(
        <Artboard
          painting={makePainting({ prompt })}
          isLoading={false}
          outputModel={{ providerId: 'silicon', model: 'flux-schnell' }}
        />
      )
      loadDisplayedImage(864, 1536)

      const metadata = screen.getByText(hasExactText(metadataLabel))
      expect(metadata).toBeVisible()
      expect(metadata).toHaveAttribute('title', metadataLabel)
      expect(metadata.textContent).toBe(metadataLabel)

      // In #27359, portrait metadata collapsed the prompt button and overflowed the image edge.
      expect(screen.getByRole('button', { name: prompt }).parentElement).toHaveClass('min-w-5')
      expect(metadata).not.toHaveClass('shrink-0')
      expect(metadata).toHaveClass('min-w-0', 'overflow-hidden')
      const suffix = Array.from(metadata.children).find((child) => child.textContent?.includes(sizeSuffix))
      expect(suffix).toHaveClass('shrink-0', 'whitespace-pre')
      expect(screen.getByText('Flux Schnell')).toHaveClass('min-w-0', 'truncate')
    })

    it('keeps the requested size while generating without output', () => {
      mockUsePaintingSizeInfo.mockReturnValue({ ratio: 1, sizeLabel: '1024×1024' })
      render(<Artboard painting={makePainting({ prompt: 'a landscape', files: [] })} isLoading={true} />)

      expect(screen.getByText('1024×1024')).toBeVisible()
      expect(screen.queryByText('4096×2048')).not.toBeInTheDocument()
    })

    it('opens and copies the complete painting prompt', async () => {
      const prompt = 'a red cat wearing a tiny hat'
      render(<Artboard painting={makePainting({ prompt })} isLoading={false} />)

      const preview = document.querySelector('.truncate') as HTMLElement
      // The full prompt stays in the DOM (and popover); the `.truncate` class clips
      // it to the available width via CSS rather than a fixed-length JS slice.
      expect(preview.textContent).toBe(prompt)

      const trigger = screen.getByRole('button', { name: prompt })
      expect(trigger).toHaveAttribute('type', 'button')

      const zoomButton = screen.getByRole('button', { name: 'preview.zoom_in' })
      zoomButton.focus()
      firePointer(trigger, 'pointerover', { pointerType: 'mouse' })

      const popoverContent = await screen.findByRole('dialog', { name: 'common.prompt' })
      const copyButtons = screen.getAllByRole('button', { name: 'common.copy' })
      expect(copyButtons).toHaveLength(1)
      const copyButton = copyButtons[0]
      expect(zoomButton).toHaveFocus()
      expect(popoverContent).toHaveTextContent(prompt)

      fireEvent.click(copyButton)

      await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(prompt))
    })

    it.each(['Enter', ' '])('opens from the keyboard with %j and focuses the copy action', async (key) => {
      const prompt = 'a red cat wearing a tiny hat'
      render(<Artboard painting={makePainting({ prompt })} isLoading={false} />)

      const trigger = screen.getByRole('button', { name: prompt })
      trigger.focus()
      expect(screen.queryByRole('dialog', { name: 'common.prompt' })).not.toBeInTheDocument()

      fireEvent.keyDown(trigger, { key })

      const popoverContent = await screen.findByRole('dialog', { name: 'common.prompt' })
      expect(popoverContent).toHaveAccessibleName('common.prompt')
      await waitFor(() => expect(screen.getByRole('button', { name: 'common.copy' })).toHaveFocus())
    })

    it('closes with Escape, returns focus to the trigger, and does not reopen on restored focus', async () => {
      const prompt = 'a red cat wearing a tiny hat'
      render(<Artboard painting={makePainting({ prompt })} isLoading={false} />)

      const trigger = screen.getByRole('button', { name: prompt })
      trigger.focus()
      fireEvent.keyDown(trigger, { key: 'Enter' })

      const copyButton = await screen.findByRole('button', { name: 'common.copy' })
      await waitFor(() => expect(copyButton).toHaveFocus())
      fireEvent.keyDown(copyButton, { key: 'Escape' })

      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'common.prompt' })).not.toBeInTheDocument())
      expect(trigger).toHaveFocus()
      expect(screen.queryByRole('dialog', { name: 'common.prompt' })).not.toBeInTheDocument()
    })

    it('does not open or redirect focus when tabbing from the trigger', () => {
      const prompt = 'a red cat wearing a tiny hat'
      render(<Artboard painting={makePainting({ prompt })} isLoading={false} />)

      const trigger = screen.getByRole('button', { name: prompt })
      trigger.focus()
      const tabEvent = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Tab' })
      fireEvent(trigger, tabEvent)

      expect(tabEvent.defaultPrevented).toBe(false)
      expect(screen.queryByRole('dialog', { name: 'common.prompt' })).not.toBeInTheDocument()
    })
  })

  it('resets image transform when switching generated images', () => {
    render(<Artboard painting={makePainting()} isLoading={false} />)

    const image = document.querySelector('img') as HTMLImageElement
    const transformTarget = screen.getByTestId('artboard-image-transform')

    fireEvent.click(screen.getByRole('button', { name: 'preview.zoom_in' }))
    fireEvent.click(screen.getByRole('button', { name: 'preview.rotate_right' }))
    firePointer(image, 'pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 1 })
    firePointer(image, 'pointermove', { clientX: 35, clientY: 45, pointerId: 1 })

    expect(transformTarget.style.transform).toBe('translate(25px, 35px) scale(1.25) rotate(90deg)')

    fireEvent.click(screen.getByRole('button', { name: 'preview.next' }))

    expect(image).toHaveAttribute('src', 'file:///tmp/image-2.png')
    expect(transformTarget.style.transform).toBe('translate(0px, 0px) scale(1) rotate(0deg)')
  })

  it('transforms only the image while keeping the prompt fixed', () => {
    render(
      <Artboard painting={makePainting({ prompt: 'a long prompt that must stay above the image' })} isLoading={false} />
    )

    const image = document.querySelector('img') as HTMLImageElement
    const transformTarget = screen.getByTestId('artboard-image-transform')
    const promptBar = screen.getByTestId('artboard-prompt-bar-measure')

    fireEvent.click(screen.getByRole('button', { name: 'preview.rotate_left' }))
    firePointer(image, 'pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 1 })
    firePointer(image, 'pointermove', { clientX: 35, clientY: 45, pointerId: 1 })

    expect(transformTarget.style.transform).toBe('translate(25px, 35px) scale(1) rotate(-90deg)')
    expect(image).toHaveAttribute('data-context-menu-rotation', '-90')
    expect(promptBar.style.transform).toBe('')

    fireEvent.click(screen.getByRole('button', { name: 'preview.reset' }))
    fireEvent.click(screen.getByRole('button', { name: 'preview.rotate_right' }))

    expect(transformTarget.style.transform).toBe('translate(0px, 0px) scale(1) rotate(90deg)')
    expect(image).toHaveAttribute('data-context-menu-rotation', '90')
    expect(promptBar.style.transform).toBe('')
  })

  it('ignores non-left-button image drag attempts', () => {
    render(<Artboard painting={makePainting()} isLoading={false} />)

    const image = document.querySelector('img') as HTMLImageElement
    const transformTarget = screen.getByTestId('artboard-image-transform')

    firePointer(image, 'pointerdown', { button: 1, clientX: 10, clientY: 10, pointerId: 1 })
    firePointer(image, 'pointermove', { clientX: 35, clientY: 45, pointerId: 1 })

    expect(transformTarget.style.transform).toBe('translate(0px, 0px) scale(1) rotate(0deg)')
  })

  it('disables zoom controls at image scale boundaries', () => {
    render(<Artboard painting={makePainting()} isLoading={false} />)

    const transformTarget = screen.getByTestId('artboard-image-transform')
    const zoomInButton = screen.getByRole('button', { name: 'preview.zoom_in' })
    const zoomOutButton = screen.getByRole('button', { name: 'preview.zoom_out' })

    expect(zoomOutButton).not.toBeDisabled()

    for (let i = 0; i < 3; i++) {
      fireEvent.click(zoomOutButton)
    }

    expect(transformTarget.style.transform).toBe('translate(0px, 0px) scale(0.25) rotate(0deg)')
    expect(zoomInButton).not.toBeDisabled()
    expect(zoomOutButton).toBeDisabled()

    for (let i = 0; i < 15; i++) {
      fireEvent.click(zoomInButton)
    }

    expect(transformTarget.style.transform).toBe('translate(0px, 0px) scale(4) rotate(0deg)')
    expect(zoomInButton).toBeDisabled()
    expect(zoomOutButton).not.toBeDisabled()
  })

  describe('generated image inspection (#20739)', () => {
    it('zooms with the mouse wheel over the artboard and clamps at the toolbar limits', async () => {
      // Regression: generated images were only zoomable via toolbar clicks; wheel
      // over the artboard must zoom in/out and stay within 0.25x–4x.
      render(<Artboard painting={makePainting()} isLoading={false} />)

      const transformTarget = screen.getByTestId('artboard-image-transform')
      const viewer = await screen.findByTestId('artboard-viewer')

      act(() => {
        const zoomInEvent = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true })
        viewer.dispatchEvent(zoomInEvent)
        expect(zoomInEvent.defaultPrevented).toBe(true)
      })
      expect(transformTarget.style.transform).toBe('translate(0px, 0px) scale(1.25) rotate(0deg)')

      act(() => {
        viewer.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }))
      })
      expect(transformTarget.style.transform).toBe('translate(0px, 0px) scale(1) rotate(0deg)')

      act(() => {
        for (let i = 0; i < 20; i++) {
          viewer.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))
        }
      })
      expect(transformTarget.style.transform).toBe('translate(0px, 0px) scale(4) rotate(0deg)')

      act(() => {
        for (let i = 0; i < 30; i++) {
          viewer.dispatchEvent(new WheelEvent('wheel', { deltaY: 100, bubbles: true, cancelable: true }))
        }
      })
      expect(transformTarget.style.transform).toBe('translate(0px, 0px) scale(0.25) rotate(0deg)')
    })

    it('opens the shared image preview on click without a drag', () => {
      // Regression: preview={false} blocked the standard click-to-open viewer.
      render(<Artboard painting={makePainting()} isLoading={false} />)

      const image = document.querySelector('img') as HTMLImageElement
      expect(image).toHaveAttribute('data-preview-enabled', 'true')

      firePointer(image, 'pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 1 })
      firePointer(image, 'pointerup', { clientX: 10, clientY: 10, pointerId: 1 })
      fireEvent.click(image)

      expect(screen.getByTestId('image-preview-dialog')).toBeInTheDocument()
    })

    it('does not open the preview after a drag-pan', () => {
      // Regression: enabling preview must not steal the existing drag-to-pan gesture.
      render(<Artboard painting={makePainting()} isLoading={false} />)

      const image = document.querySelector('img') as HTMLImageElement
      const transformTarget = screen.getByTestId('artboard-image-transform')

      firePointer(image, 'pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 1 })
      firePointer(image, 'pointermove', { clientX: 40, clientY: 50, pointerId: 1 })
      firePointer(image, 'pointerup', { clientX: 40, clientY: 50, pointerId: 1 })
      fireEvent.click(image)

      expect(transformTarget.style.transform).toBe('translate(30px, 40px) scale(1) rotate(0deg)')
      expect(screen.queryByTestId('image-preview-dialog')).not.toBeInTheDocument()
    })
  })
})

describe('Artboard layered SVG output', () => {
  const svgSource = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><g id="layer-1"/></svg>'
  const svgFile = (id: string): FileMetadata => ({
    ...makeFile(id),
    name: `${id}.svg`,
    origin_name: 'Poster.svg',
    path: `/tmp/${id}.svg`,
    ext: '.svg'
  })
  const readSvg = vi.fn()
  const save = vi.fn()

  beforeEach(() => {
    readSvg.mockReset()
    readSvg.mockResolvedValue({ content: new TextEncoder().encode(svgSource), mime: 'image/svg+xml' })
    save.mockReset()
    save.mockResolvedValue('/Users/me/Poster.svg')
    mockWriteText.mockReset()
    mockWriteText.mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: mockWriteText } })
    ;(window as unknown as { api: unknown }).api = {
      file: { save },
      ipcApi: {
        request: async (route: string, input: { handle: { entryId: string } }) => {
          if (route !== 'file.read') throw new Error(`Unexpected request: ${route}`)
          return { ok: true, data: await readSvg(input.handle.entryId) }
        }
      }
    }
  })

  it('renders the SVG markup through a script-free data URL with an SVG badge', async () => {
    render(<Artboard painting={makePainting({ files: [svgFile('svg-1')] })} isLoading={false} />)

    const image = await screen.findByTestId('artboard-image-transform')
    expect(readSvg).toHaveBeenCalledWith('svg-1')
    expect(image).toHaveAttribute('src', `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgSource)}`)
    expect(screen.getByTestId('artboard-format-badge')).toHaveTextContent('SVG')
  })

  it('returns to the placeholder when the generated SVG cannot be read and shows the next file immediately', async () => {
    readSvg.mockRejectedValueOnce(new Error('Missing SVG entry'))
    const painting = makePainting({ files: [] })
    const { rerender } = render(<Artboard painting={painting} isLoading={true} />)

    rerender(<Artboard painting={{ ...painting, files: [svgFile('missing-svg')] }} isLoading={false} />)
    expect(screen.getByTestId('painting-image-skeleton')).toBeInTheDocument()

    expect(await screen.findByRole('img', { name: 'paintings.image_placeholder' })).toBeInTheDocument()
    expect(screen.queryByTestId('painting-image-skeleton')).not.toBeInTheDocument()

    rerender(<Artboard painting={{ ...painting, files: [makeFile('later')] }} isLoading={false} />)
    expect(document.querySelector('img')).toHaveAttribute('src', 'file:///tmp/later.png')
  })

  it('downloads and copies the SVG source in one click each', async () => {
    render(<Artboard painting={makePainting({ files: [svgFile('svg-1')] })} isLoading={false} />)
    await screen.findByTestId('artboard-image-transform')

    fireEvent.click(screen.getByRole('button', { name: 'paintings.svg.download' }))
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith('Poster.svg', svgSource, { filters: [{ name: 'SVG', extensions: ['svg'] }] })
    )

    fireEvent.click(screen.getByRole('button', { name: 'paintings.svg.copy_source' }))
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledWith(svgSource))
  })

  it('labels each format of an SVG + PNG preview pair while switching between them', async () => {
    const user = userEvent.setup()
    render(<Artboard painting={makePainting({ files: [svgFile('svg-1'), makeFile('preview')] })} isLoading={false} />)
    await screen.findByTestId('artboard-image-transform')
    expect(screen.getByTestId('artboard-format-badge')).toHaveTextContent('SVG')

    await user.click(screen.getByRole('button', { name: 'preview.next' }))

    expect(screen.getByTestId('artboard-image-transform')).toHaveAttribute('src', 'file:///tmp/preview.png')
    expect(screen.getByTestId('artboard-format-badge')).toHaveTextContent('PNG')
    expect(screen.queryByRole('button', { name: 'paintings.svg.download' })).not.toBeInTheDocument()
  })

  it('keeps single-format raster output free of format badges and SVG actions', () => {
    render(<Artboard painting={makePainting()} isLoading={false} />)

    expect(screen.queryByTestId('artboard-format-badge')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'paintings.svg.download' })).not.toBeInTheDocument()
  })
})
