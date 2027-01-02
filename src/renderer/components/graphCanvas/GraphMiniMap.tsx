import { useCallback, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'

import { getGraphBounds } from './camera'
import type { GraphNode, GraphThemePalette, GraphViewport } from './types'

const MINIMAP_WIDTH = 160
const MINIMAP_HEIGHT = 104
const MINIMAP_PADDING = 10

interface GraphMiniMapProps<TNode> {
  readonly nodes: readonly GraphNode<TNode>[]
  readonly viewport: GraphViewport
  readonly containerWidth: number
  readonly containerHeight: number
  readonly theme: GraphThemePalette
  readonly getNodeColor?: (node: GraphNode<TNode>, theme: GraphThemePalette) => string
  readonly pannable?: boolean
  readonly zoomable?: boolean
  readonly className?: string
  readonly onCenterWorldPoint: (worldX: number, worldY: number) => void
  readonly onWheelZoom?: (deltaY: number) => void
}

interface MiniMapProjection {
  readonly scale: number
  readonly offsetX: number
  readonly offsetY: number
  readonly worldX: number
  readonly worldY: number
}

function computeMiniMapProjection<TNode>(
  nodes: readonly GraphNode<TNode>[],
  viewport: GraphViewport,
  containerWidth: number,
  containerHeight: number
): MiniMapProjection | null {
  const graphBounds = getGraphBounds(nodes)
  if (!graphBounds) return null

  const safeZoom = viewport.zoom || 1
  const viewLeft = -viewport.x / safeZoom
  const viewTop = -viewport.y / safeZoom
  const viewRight = viewLeft + Math.max(1, containerWidth) / safeZoom
  const viewBottom = viewTop + Math.max(1, containerHeight) / safeZoom

  const minX = Math.min(graphBounds.x, viewLeft)
  const minY = Math.min(graphBounds.y, viewTop)
  const maxX = Math.max(graphBounds.x + graphBounds.width, viewRight)
  const maxY = Math.max(graphBounds.y + graphBounds.height, viewBottom)

  const worldWidth = Math.max(1, maxX - minX)
  const worldHeight = Math.max(1, maxY - minY)
  const innerWidth = MINIMAP_WIDTH - MINIMAP_PADDING * 2
  const innerHeight = MINIMAP_HEIGHT - MINIMAP_PADDING * 2
  const scale = Math.min(innerWidth / worldWidth, innerHeight / worldHeight)
  const offsetX = MINIMAP_PADDING + (innerWidth - worldWidth * scale) / 2
  const offsetY = MINIMAP_PADDING + (innerHeight - worldHeight * scale) / 2

  return { scale, offsetX, offsetY, worldX: minX, worldY: minY }
}

export default function GraphMiniMap<TNode>({
  nodes,
  viewport,
  containerWidth,
  containerHeight,
  theme,
  getNodeColor,
  pannable = true,
  zoomable = true,
  className,
  onCenterWorldPoint,
  onWheelZoom
}: GraphMiniMapProps<TNode>) {
  const { t } = useTranslation()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const draggingRef = useRef(false)
  const projectionRef = useRef<MiniMapProjection | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return

    let ctx: CanvasRenderingContext2D | null = null
    try {
      ctx = canvas.getContext('2d')
    } catch {
      ctx = null
    }
    const projection = computeMiniMapProjection(nodes, viewport, containerWidth, containerHeight)
    projectionRef.current = projection
    if (!ctx) return

    const dpr = Math.max(1, window.devicePixelRatio || 1)
    const targetW = Math.ceil(MINIMAP_WIDTH * dpr)
    const targetH = Math.ceil(MINIMAP_HEIGHT * dpr)
    if (canvas.width !== targetW) canvas.width = targetW
    if (canvas.height !== targetH) canvas.height = targetH

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, MINIMAP_WIDTH, MINIMAP_HEIGHT)
    ctx.fillStyle = theme.card
    ctx.fillRect(0, 0, MINIMAP_WIDTH, MINIMAP_HEIGHT)

    if (projection) {
      const toMiniX = (wx: number) => projection.offsetX + (wx - projection.worldX) * projection.scale
      const toMiniY = (wy: number) => projection.offsetY + (wy - projection.worldY) * projection.scale

      for (const node of nodes) {
        const rawColor = getNodeColor ? getNodeColor(node, theme) : theme.muted
        ctx.fillStyle = theme.resolveColor(rawColor)
        ctx.fillRect(
          toMiniX(node.x),
          toMiniY(node.y),
          Math.max(2, node.width * projection.scale),
          Math.max(1.5, node.height * projection.scale)
        )
      }

      if (containerWidth > 0 && containerHeight > 0) {
        const safeZoom = viewport.zoom || 1
        const vx = toMiniX(-viewport.x / safeZoom)
        const vy = toMiniY(-viewport.y / safeZoom)
        const vw = (containerWidth / safeZoom) * projection.scale
        const vh = (containerHeight / safeZoom) * projection.scale

        ctx.save()
        ctx.fillStyle = theme.background
        ctx.globalAlpha = 0.65
        ctx.beginPath()
        ctx.rect(0, 0, MINIMAP_WIDTH, MINIMAP_HEIGHT)
        ctx.rect(vx, vy, vw, vh)
        ctx.fill('evenodd')
        ctx.restore()

        ctx.strokeStyle = theme.borderStrong
        ctx.lineWidth = 1
        ctx.strokeRect(vx, vy, vw, vh)
      }
    }

    ctx.restore()
  }, [containerHeight, containerWidth, getNodeColor, nodes, theme, viewport])

  const navigateFromClientPoint = useCallback(
    (clientX: number, clientY: number) => {
      if (!pannable) return
      const canvas = canvasRef.current
      const projection = projectionRef.current
      if (!canvas || !projection) return
      const rect = canvas.getBoundingClientRect()
      const localX = clientX - rect.left
      const localY = clientY - rect.top
      const worldX = projection.worldX + (localX - projection.offsetX) / projection.scale
      const worldY = projection.worldY + (localY - projection.offsetY) / projection.scale
      onCenterWorldPoint(worldX, worldY)
    },
    [onCenterWorldPoint, pannable]
  )

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !zoomable || !onWheelZoom) return

    const handleWheel = (event: WheelEvent) => {
      event.preventDefault()
      event.stopPropagation()
      onWheelZoom(event.deltaY)
    }

    canvas.addEventListener('wheel', handleWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', handleWheel)
  }, [onWheelZoom, zoomable])

  return (
    <div
      className={cn(
        'absolute right-4 bottom-4 z-10 overflow-hidden rounded-md border border-border bg-card shadow-sm',
        className
      )}
      data-testid="graph-minimap"
      aria-label={t('graph.minimap.label', { defaultValue: 'Graph minimap' })}>
      <canvas
        ref={canvasRef}
        className={cn('block', pannable && 'cursor-grab active:cursor-grabbing')}
        style={{ width: MINIMAP_WIDTH, height: MINIMAP_HEIGHT }}
        onPointerDown={(event) => {
          if (!pannable || event.button !== 0) return
          event.stopPropagation()
          draggingRef.current = true
          event.currentTarget.setPointerCapture?.(event.pointerId)
          navigateFromClientPoint(event.clientX, event.clientY)
        }}
        onPointerMove={(event) => {
          if (!draggingRef.current) return
          event.stopPropagation()
          navigateFromClientPoint(event.clientX, event.clientY)
        }}
        onPointerUp={(event) => {
          if (!draggingRef.current) return
          event.stopPropagation()
          draggingRef.current = false
          event.currentTarget.releasePointerCapture?.(event.pointerId)
        }}
        onPointerCancel={() => {
          draggingRef.current = false
        }}
      />
    </div>
  )
}
