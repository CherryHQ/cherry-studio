import { type KeyboardEvent, type PointerEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { CaptionLook } from '@renderer/components/interpretation/captionStyle'
import { cn } from '@renderer/utils/style'
import type { CaptionPlace, ScreenRect } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'
import { captionBoxWidth, minCaptionWidthPercent } from '@shared/utils/interpretationCaption'

import { linesOf, moveBox, widenBox } from './captionPlaces'
import { CaptionBox } from './CaptionPreview'
import type { PlaceChange } from './useCaptionPlace'

const STEP = 10
const LARGE_STEP = 40
/** How near a stop has to be to pull the captions, in pixels of the preview. */
const REACH = 14
const ARROWS: Readonly<Record<string, readonly [x: number, y: number]>> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1]
}

export type Scene = 'light' | 'dark'
type Grip = 'move' | 'left' | 'right'
type Drag = { readonly grip: Grip; readonly x: number; readonly y: number }

interface Props {
  readonly look: CaptionLook
  readonly pair: InterpretationLanguagePair
  readonly scene: Scene
  readonly place: CaptionPlace
  readonly box: ScreenRect
  /** While the pointer moves the captions, and without an argument when it lets go. */
  readonly onPreview: (change?: Draft) => void
  readonly onPlace: (change: PlaceChange) => void
}

/** A place that is not saved yet. */
export type Draft = PlaceChange & { readonly box: ScreenRect }

/** The screen made small, with the captions where they will be. They can be dragged and widened there. */
export function CaptionScreen({ look, pair, scene, place, box, onPreview, onPlace }: Props) {
  const { t } = useTranslation()
  const { workArea } = place
  const [screenRef, scale] = useScale(workArea.width)
  const drag = useRef<Drag & { readonly from: ScreenRect; last?: Draft }>(undefined)
  const [dragging, setDragging] = useState(false)
  const lines = dragging ? linesOf(box, workArea) : {}

  const dragged = (event: PointerEvent): Draft | undefined => {
    if (!drag.current || !scale) return
    const { grip, from, x, y } = drag.current
    const byX = (event.clientX - x) / scale
    const byY = (event.clientY - y) / scale
    if (grip === 'move') {
      return {
        box: moveBox({ ...from, x: from.x + byX, y: from.y + byY }, workArea, REACH / scale),
        width: place.width
      }
    }
    // Centred captions stay centred, so both sides move.
    const centred = linesOf(from, workArea).column === 'center'
    const wider = (grip === 'left' ? -byX : byX) * (centred ? 2 : 1)
    const percent = Math.round(((from.width + wider) / workArea.width) * 100)
    const width = Math.min(100, Math.max(minCaptionWidthPercent(workArea), percent))
    const held = centred ? 'center' : grip === 'left' ? 'right' : 'left'
    return { box: widenBox(from, captionBoxWidth(workArea, width), workArea, held), width }
  }
  const finish = () => {
    const change = drag.current?.last
    drag.current = undefined
    setDragging(false)
    onPreview()
    return change
  }
  const handlers = (grip: Grip) => ({
    onPointerDown: (event: PointerEvent) => {
      if (event.button !== 0) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { grip, x: event.clientX, y: event.clientY, from: box }
      setDragging(true)
    },
    onPointerMove: (event: PointerEvent) => {
      const change = dragged(event)
      if (!change || !drag.current) return
      drag.current.last = change
      onPreview(change)
    },
    onPointerUp: () => {
      const change = finish()
      if (change) onPlace(change)
    },
    onPointerCancel: finish
  })
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && drag.current) {
      event.preventDefault()
      finish()
      return
    }
    const direction = ARROWS[event.key]
    if (!direction) return
    event.preventDefault()
    const step = event.shiftKey ? LARGE_STEP : STEP
    const next = { ...box, x: box.x + direction[0] * step, y: box.y + direction[1] * step }
    onPlace({ box: moveBox(next, workArea), width: place.width })
  }

  return (
    <div
      ref={screenRef}
      className="relative overflow-hidden rounded-lg border border-border-subtle"
      style={{ aspectRatio: `${workArea.width} / ${workArea.height}` }}>
      <SceneBehind scene={scene} />
      {lines.column === 'center' && <Guide className="inset-y-0 left-1/2 border-l" />}
      {lines.row === 'middle' && <Guide className="inset-x-0 top-1/2 border-t" />}
      {scale > 0 && (
        <div
          className="absolute"
          style={{
            left: (box.x - workArea.x) * scale,
            top: (box.y - workArea.y) * scale,
            width: box.width * scale,
            height: box.height * scale
          }}>
          <CaptionBox look={look} pair={pair} scale={scale} />
          <button
            type="button"
            aria-label={t('interpretation.settings.move_captions')}
            title={t('interpretation.caption.move_hint')}
            className={cn(
              'absolute -inset-0.5 touch-none rounded-md outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50',
              dragging ? 'cursor-grabbing' : 'cursor-grab'
            )}
            {...handlers('move')}
            onKeyDown={onKeyDown}
          />
          {/* The keyboard changes the width with the slider below. */}
          <SideHandle className="-left-2.5" {...handlers('left')} />
          <SideHandle className="-right-2.5" {...handlers('right')} />
        </div>
      )}
    </div>
  )
}

/** Pixels of the preview for one pixel of the screen. Zero until it is measured. */
function useScale(screenWidth: number) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!ref.current) return
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [])
  return [ref, width / screenWidth] as const
}

function SideHandle({ className, ...handlers }: { readonly className: string } & Partial<Record<string, unknown>>) {
  return (
    <span
      aria-hidden
      data-slot="caption-width-handle"
      className={cn('absolute inset-y-0 flex w-5 cursor-ew-resize touch-none items-center justify-center', className)}
      {...handlers}>
      <span className="h-4 w-1.5 rounded-full border border-black/30 bg-white shadow-sm" />
    </span>
  )
}

function Guide({ className }: { readonly className: string }): ReactNode {
  return <span aria-hidden className={cn('absolute border-dashed border-neutral-400', className)} />
}

/** Stands for whatever is on the screen, so like the captions it does not follow the theme. */
function SceneBehind({ scene }: { readonly scene: Scene }) {
  const dark = scene === 'dark'
  const strong = dark ? 'bg-white/45' : 'bg-black/55'
  const faint = dark ? 'bg-white/20' : 'bg-black/15'
  return (
    <div aria-hidden className={cn('absolute inset-0 flex gap-[6%] p-[7%]', dark ? 'bg-[#22272e]' : 'bg-[#f3f5f1]')}>
      <div className="flex-1 space-y-[4%]">
        <div className={cn('h-[7%] w-3/5 rounded-sm', strong)} />
        <div className={cn('h-[4%] w-11/12 rounded-sm', faint)} />
        <div className={cn('h-[4%] w-4/5 rounded-sm', faint)} />
        <div className={cn('h-[4%] w-10/12 rounded-sm', faint)} />
      </div>
      <div className="flex w-1/4 flex-col gap-[6%]">
        <div className={cn('flex-1 rounded-md', dark ? 'bg-[#3d5a80]' : 'bg-[#9db4c8]')} />
        <div className={cn('flex-1 rounded-md', dark ? 'bg-[#5c4d3c]' : 'bg-[#d9c7ae]')} />
      </div>
    </div>
  )
}
