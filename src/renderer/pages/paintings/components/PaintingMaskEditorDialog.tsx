import { Brush, Eraser, Trash2, Undo2 } from 'lucide-react'
import { type FC, type PointerEvent, useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  SegmentedControl,
  Slider
} from '@cherrystudio/ui'
import { loggerService } from '@logger'

const logger = loggerService.withContext('paintings/PaintingMaskEditorDialog')

/** Export colors are the mask contract: white marks the area to edit, black is preserved. */
const MASK_EDIT_COLOR = '#FFFFFF'
const MASK_PRESERVE_COLOR = '#000000'
const MIN_BRUSH_SIZE = 4
const MAX_BRUSH_SIZE = 160
const DEFAULT_BRUSH_SIZE = 40

type MaskTool = 'brush' | 'eraser'
type MaskPoint = { x: number; y: number }
type MaskStroke = { tool: MaskTool; size: number; points: MaskPoint[] }
/** Undo unit: an imported mask (edit area opaque) plus the strokes drawn over it. */
type MaskSnapshot = { base: HTMLCanvasElement | null; strokes: MaskStroke[] }
type NaturalSize = { width: number; height: number }

const EMPTY_SNAPSHOT: MaskSnapshot = { base: null, strokes: [] }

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

const MaskEditorBody: FC<Omit<PaintingMaskEditorDialogProps, 'open'>> = ({
  onOpenChange,
  imageUrl,
  initialMaskDataUrl,
  onApply
}) => {
  const { t } = useTranslation()
  const [naturalSize, setNaturalSize] = useState<NaturalSize | null>(null)
  const [tool, setTool] = useState<MaskTool>('brush')
  const [brushSize, setBrushSize] = useState(DEFAULT_BRUSH_SIZE)
  const [snapshot, setSnapshot] = useState<MaskSnapshot>(EMPTY_SNAPSHOT)
  const [history, setHistory] = useState<MaskSnapshot[]>([])
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const activeStrokeRef = useRef<{ pointerId: number; stroke: MaskStroke } | null>(null)

  const overlayColor = useCallback(() => {
    // The overlay follows the theme's primary role; the exported mask never uses it.
    const canvas = canvasRef.current
    return (canvas && getComputedStyle(canvas).color) || MASK_EDIT_COLOR
  }, [])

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
    if (event.button !== 0 || !naturalSize) return
    event.preventDefault()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    const { point, scale } = toCanvasPoint(event)
    // Brush size is chosen in screen pixels; strokes are stored at the image's natural scale.
    const stroke: MaskStroke = { tool, size: brushSize * scale, points: [point] }
    activeStrokeRef.current = { pointerId: event.pointerId, stroke }
    const ctx = event.currentTarget.getContext('2d')
    if (ctx) drawStroke(ctx, stroke, overlayColor())
  }

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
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

  const undo = () => {
    const previous = history[history.length - 1]
    if (!previous) return
    setHistory(history.slice(0, -1))
    setSnapshot(previous)
  }

  const clear = () => {
    setHistory([...history, snapshot])
    setSnapshot(EMPTY_SNAPSHOT)
  }

  const isEmpty = !snapshot.base && snapshot.strokes.length === 0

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
    <>
      <DialogHeader>
        <DialogTitle>{t('paintings.mask.title')}</DialogTitle>
        <DialogDescription>{t('paintings.mask.description')}</DialogDescription>
      </DialogHeader>

      <div className="flex flex-wrap items-center gap-3">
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
        <label className="flex min-w-40 flex-1 items-center gap-2 text-xs text-muted-foreground">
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
          <span className="w-8 shrink-0 text-right tabular-nums">{brushSize}</span>
        </label>
        <div className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="sm" disabled={history.length === 0} onClick={undo}>
            <Undo2 className="size-4" aria-hidden />
            {t('common.undo')}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={isEmpty} onClick={clear}>
            <Trash2 className="size-4" aria-hidden />
            {t('common.clear')}
          </Button>
        </div>
      </div>

      <div className="flex min-h-0 items-center justify-center overflow-hidden rounded-md bg-muted p-2">
        <div className="relative inline-block max-w-full">
          <img
            src={imageUrl}
            alt=""
            draggable={false}
            className="block max-h-[60vh] max-w-full object-contain select-none"
            onLoad={(event) => {
              const { naturalWidth, naturalHeight } = event.currentTarget
              if (naturalWidth > 0 && naturalHeight > 0) setNaturalSize({ width: naturalWidth, height: naturalHeight })
            }}
          />
          {naturalSize && (
            <canvas
              ref={canvasRef}
              data-testid="painting-mask-canvas"
              aria-label={t('paintings.mask.canvas')}
              width={naturalSize.width}
              height={naturalSize.height}
              className="absolute inset-0 size-full cursor-crosshair touch-none text-primary opacity-55"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={finishStroke}
              onPointerCancel={finishStroke}
            />
          )}
        </div>
      </div>

      <DialogFooter>
        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
          {t('common.cancel')}
        </Button>
        <Button type="button" disabled={!naturalSize || isEmpty} onClick={apply}>
          {t('paintings.mask.apply')}
        </Button>
      </DialogFooter>
    </>
  )
}

/**
 * Hard-mask editor for Nano Banana 3 edits: paint the area to change over the first
 * reference image, then export a same-size black/white PNG onto the draft.
 */
export const PaintingMaskEditorDialog: FC<PaintingMaskEditorDialogProps> = ({ open, onOpenChange, ...props }) => {
  const { t } = useTranslation()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="xl" closeLabel={t('common.close')} className="flex max-h-[90vh] flex-col gap-4">
        <MaskEditorBody onOpenChange={onOpenChange} {...props} />
      </DialogContent>
    </Dialog>
  )
}

export default PaintingMaskEditorDialog
