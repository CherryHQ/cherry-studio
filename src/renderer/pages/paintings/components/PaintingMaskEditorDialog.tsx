import { Brush, Eraser, RefreshCcw, Trash2, Undo2, X, ZoomIn, ZoomOut } from 'lucide-react'
import {
  type FC,
  type PointerEvent,
  type ReactNode,
  type WheelEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  SegmentedControl,
  Slider,
  Tooltip,
  useImagePreviewTransform
} from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { loggerService } from '@logger'
import { isWin } from '@renderer/utils/platform'

const logger = loggerService.withContext('paintings/PaintingMaskEditorDialog')

/** Export colors are the mask contract: white marks the area to edit, black is preserved. */
const MASK_EDIT_COLOR = '#FFFFFF'
const MASK_PRESERVE_COLOR = '#000000'
const MIN_BRUSH_SIZE = 4
const MAX_BRUSH_SIZE = 160
const DEFAULT_BRUSH_SIZE = 40
const MIN_ZOOM = 1
const MAX_ZOOM = 5
const ZOOM_STEP = 0.25
const MAX_FIT_SCALE = 2

type MaskTool = 'brush' | 'eraser'
type MaskPoint = { x: number; y: number }
type MaskStroke = { tool: MaskTool; size: number; points: MaskPoint[] }
/** Undo unit: an imported mask (edit area opaque) plus the strokes drawn over it. */
type MaskSnapshot = { base: HTMLCanvasElement | null; strokes: MaskStroke[] }
type NaturalSize = { width: number; height: number }
type PanState = { pointerId: number; startX: number; startY: number; offsetX: number; offsetY: number }

const EMPTY_SIZE: NaturalSize = { width: 0, height: 0 }
const EMPTY_SNAPSHOT: MaskSnapshot = { base: null, strokes: [] }

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function getMaskViewportGeometry(naturalSize: NaturalSize | null, viewportSize: NaturalSize, zoom: number) {
  if (
    !naturalSize ||
    naturalSize.width <= 0 ||
    naturalSize.height <= 0 ||
    viewportSize.width <= 0 ||
    viewportSize.height <= 0
  ) {
    return { fitScale: 1, maxOffsetX: 0, maxOffsetY: 0 }
  }
  const fitScale = Math.min(
    MAX_FIT_SCALE,
    viewportSize.width / naturalSize.width,
    viewportSize.height / naturalSize.height
  )
  const renderedWidth = naturalSize.width * fitScale * zoom
  const renderedHeight = naturalSize.height * fitScale * zoom
  return {
    fitScale,
    maxOffsetX: Math.max(0, (renderedWidth - viewportSize.width) / 2),
    maxOffsetY: Math.max(0, (renderedHeight - viewportSize.height) / 2)
  }
}

function clampMaskOffsets(
  offsetX: number,
  offsetY: number,
  naturalSize: NaturalSize | null,
  viewportSize: NaturalSize,
  zoom: number
) {
  const { maxOffsetX, maxOffsetY } = getMaskViewportGeometry(naturalSize, viewportSize, zoom)
  return {
    offsetX: clamp(offsetX, -maxOffsetX, maxOffsetX),
    offsetY: clamp(offsetY, -maxOffsetY, maxOffsetY)
  }
}

function isEditableTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    !!target.closest('input, textarea, [contenteditable]:not([contenteditable="false"]), [role="slider"]')
  )
}

function createCanvas({ width, height }: NaturalSize): HTMLCanvasElement {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  return canvas
}

function drawStroke(ctx: CanvasRenderingContext2D, stroke: MaskStroke, color: string) {
  ctx.globalCompositeOperation = stroke.tool === 'eraser' ? 'destination-out' : 'source-over'
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = stroke.size
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  const [first, ...rest] = stroke.points
  if (!first) return
  if (rest.length === 0) {
    ctx.beginPath()
    ctx.arc(first.x, first.y, stroke.size / 2, 0, Math.PI * 2)
    ctx.fill()
  } else {
    ctx.beginPath()
    ctx.moveTo(first.x, first.y)
    for (const point of rest) ctx.lineTo(point.x, point.y)
    ctx.stroke()
  }
  ctx.globalCompositeOperation = 'source-over'
}

/** Paint the edit area in `color` on a transparent canvas (erased/unpainted pixels stay clear). */
function renderMaskLayer(ctx: CanvasRenderingContext2D, size: NaturalSize, snapshot: MaskSnapshot, color: string) {
  ctx.clearRect(0, 0, size.width, size.height)
  if (snapshot.base) {
    ctx.drawImage(snapshot.base, 0, 0, size.width, size.height)
    ctx.globalCompositeOperation = 'source-in'
    ctx.fillStyle = color
    ctx.fillRect(0, 0, size.width, size.height)
    ctx.globalCompositeOperation = 'source-over'
  }
  for (const stroke of snapshot.strokes) drawStroke(ctx, stroke, color)
}

/** Black-and-white PNG at the base image's natural size: white = edit, black = preserve. */
function exportMaskDataUrl(size: NaturalSize, snapshot: MaskSnapshot): string {
  const layer = createCanvas(size)
  const layerCtx = layer.getContext('2d')
  const output = createCanvas(size)
  const ctx = output.getContext('2d')
  if (!layerCtx || !ctx) throw new Error('Canvas 2D context is unavailable')
  renderMaskLayer(layerCtx, size, snapshot, MASK_EDIT_COLOR)
  ctx.fillStyle = MASK_PRESERVE_COLOR
  ctx.fillRect(0, 0, size.width, size.height)
  ctx.drawImage(layer, 0, 0)
  return output.toDataURL('image/png')
}

/** Turn a previously exported black/white mask into an editable layer (white → opaque). */
function maskImageToLayer(image: HTMLImageElement, size: NaturalSize): HTMLCanvasElement | null {
  const layer = createCanvas(size)
  const ctx = layer.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(image, 0, 0, size.width, size.height)
  const pixels = ctx.getImageData(0, 0, size.width, size.height)
  const { data } = pixels
  for (let index = 0; index < data.length; index += 4) {
    data[index + 3] = data[index]
    data[index] = 255
    data[index + 1] = 255
    data[index + 2] = 255
  }
  ctx.putImageData(pixels, 0, 0)
  return layer
}

export interface PaintingMaskEditorDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Renderable URL of the base (first reference) image the mask is drawn over. */
  imageUrl: string
  /** Mask applied earlier for the same base image; reopened as an editable layer. */
  initialMaskDataUrl?: string
  onApply: (maskDataUrl: string) => void
}

interface ToolbarIconButtonProps {
  children: ReactNode
  disabled?: boolean
  label: string
  onClick: () => void
}

const ToolbarIconButton: FC<ToolbarIconButtonProps> = ({ children, disabled, label, onClick }) => (
  <Tooltip content={label} delay={300}>
    <Button
      aria-label={label}
      className="size-8 rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
      disabled={disabled}
      onClick={onClick}
      size="icon"
      type="button"
      variant="ghost">
      {children}
    </Button>
  </Tooltip>
)

const MaskEditorBody: FC<Omit<PaintingMaskEditorDialogProps, 'open'>> = ({
  onOpenChange,
  imageUrl,
  initialMaskDataUrl,
  onApply
}) => {
  const { t } = useTranslation()
  const [naturalSize, setNaturalSize] = useState<NaturalSize | null>(null)
  const [viewportSize, setViewportSize] = useState<NaturalSize>(EMPTY_SIZE)
  const [tool, setTool] = useState<MaskTool>('brush')
  const [brushSize, setBrushSize] = useState(DEFAULT_BRUSH_SIZE)
  const [snapshot, setSnapshot] = useState<MaskSnapshot>(EMPTY_SNAPSHOT)
  const [history, setHistory] = useState<MaskSnapshot[]>([])
  const [isSpacePressed, setIsSpacePressed] = useState(false)
  const [isPanning, setIsPanning] = useState(false)
  const [cursorPos, setCursorPos] = useState<MaskPoint | null>(null)
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const activeStrokeRef = useRef<{ pointerId: number; stroke: MaskStroke } | null>(null)
  const panRef = useRef<PanState | null>(null)
  const transformControls = useImagePreviewTransform({ minZoom: MIN_ZOOM, maxZoom: MAX_ZOOM, zoomStep: ZOOM_STEP })
  const { reset: resetTransform, transform, update: updateTransform } = transformControls

  const overlayColor = useCallback(() => {
    // The overlay follows the theme's primary role; the exported mask never uses it.
    const canvas = canvasRef.current
    return (canvas && getComputedStyle(canvas).color) || MASK_EDIT_COLOR
  }, [])

  useEffect(() => {
    resetTransform()
  }, [imageUrl, resetTransform])

  useLayoutEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const updateSize = () => {
      const rect = viewport.getBoundingClientRect()
      setViewportSize((current) =>
        current.width === rect.width && current.height === rect.height
          ? current
          : { width: rect.width, height: rect.height }
      )
    }

    updateSize()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateSize)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    updateTransform(clampMaskOffsets(transform.offsetX, transform.offsetY, naturalSize, viewportSize, transform.zoom))
  }, [naturalSize, transform.offsetX, transform.offsetY, transform.zoom, updateTransform, viewportSize])

  useEffect(() => {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!naturalSize || !ctx) return
    renderMaskLayer(ctx, naturalSize, snapshot, overlayColor())
  }, [naturalSize, overlayColor, snapshot])

  useEffect(() => {
    if (!naturalSize || !initialMaskDataUrl) return
    let active = true
    const image = new Image()
    image.onload = () => {
      if (!active) return
      const base = maskImageToLayer(image, naturalSize)
      if (base) setSnapshot({ base, strokes: [] })
    }
    image.onerror = () => logger.warn('Failed to load the existing painting mask')
    image.src = initialMaskDataUrl
    return () => {
      active = false
    }
  }, [initialMaskDataUrl, naturalSize])

  const undo = useCallback(() => {
    const previous = history[history.length - 1]
    if (!previous) return
    setHistory(history.slice(0, -1))
    setSnapshot(previous)
  }, [history])

  const undoRef = useRef(undo)
  useEffect(() => {
    undoRef.current = undo
  }, [undo])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isEditableTarget(event.target)) return
      if (event.code === 'Space') {
        event.preventDefault()
        setIsSpacePressed(true)
        return
      }
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        undoRef.current()
      }
    }
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setIsSpacePressed(false)
    }
    const onBlur = () => setIsSpacePressed(false)

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [])

  const zoomAt = useCallback(
    (nextZoom: number, clientX: number, clientY: number) => {
      const viewport = viewportRef.current
      if (!viewport) return
      const rect = viewport.getBoundingClientRect()
      const anchorX = clientX - rect.left - rect.width / 2
      const anchorY = clientY - rect.top - rect.height / 2

      updateTransform((current) => {
        const zoom = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM)
        const ratio = zoom / current.zoom
        const nextOffsetX = anchorX - (anchorX - current.offsetX) * ratio
        const nextOffsetY = anchorY - (anchorY - current.offsetY) * ratio
        return {
          ...clampMaskOffsets(nextOffsetX, nextOffsetY, naturalSize, viewportSize, zoom),
          zoom
        }
      })
    },
    [naturalSize, updateTransform, viewportSize]
  )

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    if (event.ctrlKey) event.stopPropagation()
    event.preventDefault()
    zoomAt(transform.zoom * Math.exp(-event.deltaY * 0.002), event.clientX, event.clientY)
  }

  const onViewportPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    const wantsPan = isSpacePressed || event.button === 1
    if (!wantsPan || (event.button !== 0 && event.button !== 1)) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: transform.offsetX,
      offsetY: transform.offsetY
    }
    setIsPanning(true)
  }

  const onViewportPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    const nextOffsetX = pan.offsetX + event.clientX - pan.startX
    const nextOffsetY = pan.offsetY + event.clientY - pan.startY
    updateTransform(clampMaskOffsets(nextOffsetX, nextOffsetY, naturalSize, viewportSize, transform.zoom))
  }

  const finishPan = (event: PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    panRef.current = null
    setIsPanning(false)
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const toCanvasPoint = (event: PointerEvent<HTMLCanvasElement>) => {
    const canvas = event.currentTarget
    const rect = canvas.getBoundingClientRect()
    const scale = rect.width > 0 ? canvas.width / rect.width : 1
    return {
      point: { x: (event.clientX - rect.left) * scale, y: (event.clientY - rect.top) * scale },
      scale
    }
  }

  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!naturalSize) return
    if (panRef.current || isSpacePressed || event.button === 1) return
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    const { point, scale } = toCanvasPoint(event)
    // Brush size is chosen in screen pixels; strokes are stored at the image's natural scale.
    const stroke: MaskStroke = { tool, size: brushSize * scale, points: [point] }
    activeStrokeRef.current = { pointerId: event.pointerId, stroke }
    const ctx = event.currentTarget.getContext('2d')
    if (ctx) drawStroke(ctx, stroke, overlayColor())
  }

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    setCursorPos({ x: event.clientX, y: event.clientY })
    const active = activeStrokeRef.current
    if (!active || active.pointerId !== event.pointerId) return
    const { point } = toCanvasPoint(event)
    const previous = active.stroke.points[active.stroke.points.length - 1]
    active.stroke.points.push(point)
    const ctx = event.currentTarget.getContext('2d')
    if (ctx) drawStroke(ctx, { ...active.stroke, points: [previous, point] }, overlayColor())
  }

  const finishStroke = (event: PointerEvent<HTMLCanvasElement>) => {
    const active = activeStrokeRef.current
    if (!active || active.pointerId !== event.pointerId) return
    activeStrokeRef.current = null
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    setHistory((entries) => [...entries, snapshot])
    setSnapshot({ ...snapshot, strokes: [...snapshot.strokes, active.stroke] })
  }

  const clear = () => {
    setHistory([...history, snapshot])
    setSnapshot(EMPTY_SNAPSHOT)
  }

  const isEmpty = !snapshot.base && snapshot.strokes.length === 0
  const hasViewportSize = viewportSize.width > 0 && viewportSize.height > 0
  const { fitScale } = getMaskViewportGeometry(naturalSize, viewportSize, transform.zoom)
  const isTransformed = transform.zoom !== MIN_ZOOM || transform.offsetX !== 0 || transform.offsetY !== 0

  const apply = () => {
    if (!naturalSize || isEmpty) return
    try {
      onApply(exportMaskDataUrl(naturalSize, snapshot))
      onOpenChange(false)
    } catch (error) {
      logger.error('Failed to export the painting mask', error as Error)
    }
  }

  return (
    <div className="relative h-full w-full">
      <div className="pointer-events-none absolute top-[calc(1rem+var(--image-preview-titlebar-height,0px))] left-1/2 z-20 flex w-max max-w-[calc(100vw-7rem)] -translate-x-1/2 flex-wrap items-baseline justify-center gap-x-2 gap-y-0.5 rounded-xl border border-border bg-popover/95 px-3.5 py-1.5 text-popover-foreground shadow-md backdrop-blur-sm">
        <DialogTitle className="text-xs font-medium text-foreground">{t('paintings.mask.title')}</DialogTitle>
        <DialogDescription className="text-xs text-muted-foreground">
          {t('paintings.mask.description')}
        </DialogDescription>
      </div>

      <Button
        aria-label={t('common.close')}
        className="absolute top-[calc(1rem+var(--image-preview-titlebar-height,0px))] right-4 z-20 size-9 rounded-none bg-transparent p-0 text-white shadow-none transition-none hover:bg-transparent hover:text-white"
        onClick={() => onOpenChange(false)}
        size="icon"
        type="button"
        variant="ghost">
        <X className="size-5" />
      </Button>

      <div className="absolute inset-0 px-6 pt-16 pb-24 sm:px-16 sm:pt-16 sm:pb-24" onWheel={handleWheel}>
        <div
          ref={viewportRef}
          className={cn(
            'relative flex size-full touch-none items-center justify-center overflow-hidden',
            isPanning ? 'cursor-grabbing' : isSpacePressed && 'cursor-grab'
          )}
          onPointerDown={onViewportPointerDown}
          onPointerMove={onViewportPointerMove}
          onPointerUp={finishPan}
          onPointerCancel={finishPan}>
          <div
            data-testid="painting-mask-stage"
            className="relative shrink-0 ring-1 ring-white/15"
            style={{
              ...(naturalSize && hasViewportSize
                ? { width: naturalSize.width * fitScale, height: naturalSize.height * fitScale }
                : {}),
              transform: `translate3d(${transform.offsetX}px, ${transform.offsetY}px, 0) scale(${transform.zoom})`,
              transformOrigin: 'center'
            }}>
            <img
              src={imageUrl}
              alt=""
              draggable={false}
              className={cn(
                'block select-none',
                naturalSize && hasViewportSize ? 'size-full' : 'max-h-full max-w-full object-contain'
              )}
              onLoad={(event) => {
                const { naturalWidth, naturalHeight } = event.currentTarget
                if (naturalWidth > 0 && naturalHeight > 0)
                  setNaturalSize({ width: naturalWidth, height: naturalHeight })
              }}
            />
            {naturalSize && (
              <canvas
                ref={canvasRef}
                data-testid="painting-mask-canvas"
                aria-label={t('paintings.mask.canvas')}
                width={naturalSize.width}
                height={naturalSize.height}
                className={cn(
                  'absolute inset-0 size-full touch-none text-primary opacity-55',
                  isPanning ? 'cursor-grabbing' : isSpacePressed ? 'cursor-grab' : 'cursor-crosshair'
                )}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={finishStroke}
                onPointerCancel={finishStroke}
                onPointerLeave={() => setCursorPos(null)}
              />
            )}
          </div>
        </div>
      </div>

      {naturalSize && cursorPos && !isSpacePressed && !isPanning && (
        <div
          aria-hidden
          className="pointer-events-none fixed z-30 rounded-full border border-white/90 shadow-[0_0_0_1px_rgba(0,0,0,0.6)]"
          style={{
            width: brushSize,
            height: brushSize,
            left: cursorPos.x - brushSize / 2,
            top: cursorPos.y - brushSize / 2
          }}
        />
      )}

      <div className="absolute bottom-6 left-1/2 z-20 w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 sm:bottom-8">
        <div
          className="flex flex-wrap items-center justify-center gap-1 rounded-xl border border-border bg-popover px-1.5 py-1 text-popover-foreground shadow-md"
          onClick={(event) => event.stopPropagation()}>
          <div className="flex items-center gap-2">
            <SegmentedControl<MaskTool>
              size="sm"
              aria-label={t('paintings.mask.tool')}
              value={tool}
              onValueChange={setTool}
              options={[
                {
                  value: 'brush',
                  label: (
                    <>
                      <Brush className="size-3.5" aria-hidden />
                      {t('paintings.mask.brush')}
                    </>
                  )
                },
                {
                  value: 'eraser',
                  label: (
                    <>
                      <Eraser className="size-3.5" aria-hidden />
                      {t('paintings.mask.eraser')}
                    </>
                  )
                }
              ]}
            />
            <label className="flex w-36 items-center gap-2 px-1.5 text-xs text-muted-foreground">
              <span className="shrink-0">{t('paintings.mask.brush_size')}</span>
              <Slider
                aria-label={t('paintings.mask.brush_size')}
                min={MIN_BRUSH_SIZE}
                max={MAX_BRUSH_SIZE}
                step={1}
                value={[brushSize]}
                onValueChange={(values) => setBrushSize(values[0] ?? DEFAULT_BRUSH_SIZE)}
                className="flex-1"
              />
              <span className="w-6 shrink-0 text-right tabular-nums">{brushSize}</span>
            </label>
          </div>

          <div className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden />

          <div className="flex items-center gap-0.5">
            <ToolbarIconButton label={t('common.undo')} disabled={history.length === 0} onClick={undo}>
              <Undo2 className="size-4" aria-hidden />
            </ToolbarIconButton>
            <ToolbarIconButton label={t('common.clear')} disabled={isEmpty} onClick={clear}>
              <Trash2 className="size-4" aria-hidden />
            </ToolbarIconButton>
          </div>

          <div className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden />

          <div className="flex items-center gap-0.5">
            <ToolbarIconButton
              label={t('preview.zoom_out')}
              disabled={!transformControls.canZoomOut}
              onClick={transformControls.zoomOut}>
              <ZoomOut className="size-4" aria-hidden />
            </ToolbarIconButton>
            <ToolbarIconButton
              label={t('preview.zoom_in')}
              disabled={!transformControls.canZoomIn}
              onClick={transformControls.zoomIn}>
              <ZoomIn className="size-4" aria-hidden />
            </ToolbarIconButton>
            <ToolbarIconButton label={t('preview.reset')} disabled={!isTransformed} onClick={resetTransform}>
              <RefreshCcw className="size-4" aria-hidden />
            </ToolbarIconButton>
          </div>

          <div className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden />

          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => onOpenChange(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="button" variant="default" size="sm" disabled={!naturalSize || isEmpty} onClick={apply}>
              {t('paintings.mask.apply')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

/**
 * Hard-mask editor for Nano Banana 3 edits: paint the area to change over the first
 * reference image, then export a same-size black/white PNG onto the draft.
 */
export const PaintingMaskEditorDialog: FC<PaintingMaskEditorDialogProps> = ({ open, onOpenChange, ...props }) => {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        motion="fade-scale"
        showCloseButton={false}
        overlayClassName="bg-black/70"
        className={cn(
          'fixed top-0 left-0 z-[80] h-screen w-screen max-w-none translate-x-0 translate-y-0 overflow-hidden rounded-none border-0 bg-transparent p-0 shadow-none sm:max-w-none',
          isWin && '[--image-preview-titlebar-height:env(titlebar-area-height,0px)]'
        )}>
        <MaskEditorBody onOpenChange={onOpenChange} {...props} />
      </DialogContent>
    </Dialog>
  )
}

export default PaintingMaskEditorDialog
