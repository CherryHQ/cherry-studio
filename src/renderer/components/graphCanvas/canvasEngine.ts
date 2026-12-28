import {
  clampZoom,
  computeFitViewport,
  computeZoomAroundPoint,
  DEFAULT_MAX_ZOOM,
  DEFAULT_MIN_ZOOM,
  getVisibleWorldBounds,
  interpolateViewport,
  rectsIntersect,
  screenToWorld,
  worldRectToScreenRect
} from './camera'
import {
  type ComputedEdgeGeometry,
  computeEdgeGeometry,
  drawArrowClosed,
  hitTestEdgeGeometry,
  traceEdgePath
} from './edgeGeometry'
import { traceRoundedRect } from './textLayout'
import type {
  GraphEdge,
  GraphFitViewOptions,
  GraphNode,
  GraphNodePainter,
  GraphScene,
  GraphThemePalette,
  GraphViewport,
  GraphViewportTransitionOptions
} from './types'

interface ViewportTransition {
  readonly from: GraphViewport
  readonly to: GraphViewport
  readonly startTime: number
  readonly duration: number
}

interface CachedEdgeEntry<TEdge> {
  readonly edge: GraphEdge<TEdge>
  readonly geometry: ComputedEdgeGeometry
}

export interface GraphCanvasEngineCallbacks<TNode, TEdge> {
  readonly onViewportFrame?: (viewport: GraphViewport) => void
  readonly onViewportSettled?: (viewport: GraphViewport) => void
  readonly onHoverNodeChange?: (node: GraphNode<TNode> | null) => void
  readonly onHoverEdgeChange?: (edge: GraphEdge<TEdge> | null) => void
}

export interface GraphCanvasEngineOptions<TNode, TEdge> {
  readonly minZoom?: number
  readonly maxZoom?: number
  readonly drawNode: GraphNodePainter<TNode>
  readonly theme: GraphThemePalette
  readonly callbacks?: GraphCanvasEngineCallbacks<TNode, TEdge>
}

const DASH_ANIMATION_SPEED_PX_PER_SEC = 28
const SETTLE_DEBOUNCE_MS = 110

export class GraphCanvasEngine<TNode = unknown, TEdge = unknown> {
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private scene: GraphScene<TNode, TEdge> = { nodes: [], edges: [] }
  private nodeById = new Map<string, GraphNode<TNode>>()
  private edgeEntries: CachedEdgeEntry<TEdge>[] = []
  private viewport: GraphViewport = { x: 0, y: 0, zoom: 1 }
  private minZoom: number
  private maxZoom: number
  private width = 0
  private height = 0
  private dpr = 1
  private drawNode: GraphNodePainter<TNode>
  private theme: GraphThemePalette
  private callbacks: GraphCanvasEngineCallbacks<TNode, TEdge>

  private hoveredNodeId: string | null = null
  private focusedNodeId: string | null = null
  private hoveredEdgeId: string | null = null

  private dirty = false
  private rafId: number | null = null
  private settleTimer: ReturnType<typeof setTimeout> | null = null
  private transition: ViewportTransition | null = null
  private animationStartTime = 0
  private reducedMotion = false
  private documentHidden = false
  private disposed = false
  private paintedFrames = 0

  constructor(options: GraphCanvasEngineOptions<TNode, TEdge>) {
    this.minZoom = options.minZoom ?? DEFAULT_MIN_ZOOM
    this.maxZoom = options.maxZoom ?? DEFAULT_MAX_ZOOM
    this.drawNode = options.drawNode
    this.theme = options.theme
    this.callbacks = options.callbacks ?? {}
  }

  attachCanvas(canvas: HTMLCanvasElement | null): void {
    this.canvas = canvas
    this.ctx = canvas ? this.tryGet2DContext(canvas) : null
    if (canvas) {
      this.syncBackingStore()
      this.markDirty()
    }
  }

  private tryGet2DContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
    try {
      return canvas.getContext('2d')
    } catch {
      return null
    }
  }

  setZoomBounds(minZoom: number, maxZoom: number): void {
    this.minZoom = minZoom
    this.maxZoom = maxZoom
    const clamped = clampZoom(this.viewport.zoom, this.minZoom, this.maxZoom)
    if (clamped !== this.viewport.zoom) {
      this.viewport = { ...this.viewport, zoom: clamped }
      this.emitViewportFrame()
      this.markDirty()
    }
  }

  setDrawNode(drawNode: GraphNodePainter<TNode>): void {
    this.drawNode = drawNode
    this.markDirty()
  }

  setTheme(theme: GraphThemePalette): void {
    this.theme = theme
    this.markDirty()
  }

  setCallbacks(callbacks: GraphCanvasEngineCallbacks<TNode, TEdge>): void {
    this.callbacks = callbacks
  }

  setReducedMotion(reduced: boolean): void {
    if (this.reducedMotion === reduced) return
    this.reducedMotion = reduced
    if (reduced) {
      this.stopPendingFrameIfIdle()
    }
    this.markDirty()
  }

  setDocumentHidden(hidden: boolean): void {
    if (this.documentHidden === hidden) return
    this.documentHidden = hidden
    if (hidden) {
      this.cancelScheduledFrame()
    } else {
      this.markDirty()
    }
  }

  setSize(width: number, height: number, dpr = 1): void {
    const nextWidth = Math.max(0, width)
    const nextHeight = Math.max(0, height)
    const nextDpr = Math.max(1, dpr || 1)
    if (this.width === nextWidth && this.height === nextHeight && this.dpr === nextDpr) return
    this.width = nextWidth
    this.height = nextHeight
    this.dpr = nextDpr
    this.syncBackingStore()
    this.markDirty()
  }

  setScene(scene: GraphScene<TNode, TEdge>): void {
    this.scene = scene
    this.rebuildGeometryCache()
    if (this.hoveredNodeId && !this.nodeById.has(this.hoveredNodeId)) {
      this.setHoveredNodeId(null)
    }
    if (this.focusedNodeId && !this.nodeById.has(this.focusedNodeId)) {
      this.focusedNodeId = null
    }
    this.markDirty()
  }

  getScene(): GraphScene<TNode, TEdge> {
    return this.scene
  }

  getViewport(): GraphViewport {
    return this.viewport
  }

  getContainerSize(): { readonly width: number; readonly height: number } {
    return { width: this.width, height: this.height }
  }

  getPaintedFrameCount(): number {
    return this.paintedFrames
  }

  hasScheduledFrame(): boolean {
    return this.rafId !== null
  }

  setViewport(viewport: GraphViewport, options?: GraphViewportTransitionOptions): void {
    const target: GraphViewport = {
      x: viewport.x,
      y: viewport.y,
      zoom: clampZoom(viewport.zoom, this.minZoom, this.maxZoom)
    }

    const duration = this.reducedMotion ? 0 : Math.max(0, options?.duration ?? 0)
    if (duration <= 0) {
      this.transition = null
      this.viewport = target
      this.emitViewportFrame()
      this.scheduleViewportSettled(true)
      this.markDirty()
      return
    }

    this.transition = {
      from: this.viewport,
      to: target,
      startTime: performance.now(),
      duration
    }
    this.markDirty()
  }

  panBy(deltaX: number, deltaY: number): void {
    if (deltaX === 0 && deltaY === 0) return
    this.transition = null
    this.viewport = {
      x: this.viewport.x + deltaX,
      y: this.viewport.y + deltaY,
      zoom: this.viewport.zoom
    }
    this.emitViewportFrame()
    this.scheduleViewportSettled(false)
    this.markDirty()
  }

  zoomAt(factor: number, screenX: number, screenY: number): void {
    this.transition = null
    const next = computeZoomAroundPoint(this.viewport, factor, screenX, screenY, this.minZoom, this.maxZoom)
    if (next === this.viewport) return
    this.viewport = next
    this.emitViewportFrame()
    this.scheduleViewportSettled(false)
    this.markDirty()
  }

  zoomByCenter(factor: number, options?: GraphViewportTransitionOptions): void {
    const target = computeZoomAroundPoint(
      this.viewport,
      factor,
      this.width / 2,
      this.height / 2,
      this.minZoom,
      this.maxZoom
    )
    this.setViewport(target, options)
  }

  fitView(options?: GraphFitViewOptions): void {
    const target = computeFitViewport(this.scene.nodes, this.width, this.height, this.minZoom, this.maxZoom, options)
    this.setViewport(target, { duration: options?.duration ?? 0 })
  }

  setHoveredNodeId(nodeId: string | null): void {
    if (this.hoveredNodeId === nodeId) return
    this.hoveredNodeId = nodeId
    this.callbacks.onHoverNodeChange?.(nodeId ? (this.nodeById.get(nodeId) ?? null) : null)
    this.markDirty()
  }

  setFocusedNodeId(nodeId: string | null): void {
    if (this.focusedNodeId === nodeId) return
    this.focusedNodeId = nodeId
    this.markDirty()
  }

  setHoveredEdgeId(edgeId: string | null): void {
    if (this.hoveredEdgeId === edgeId) return
    this.hoveredEdgeId = edgeId
    const edge = edgeId ? (this.edgeEntries.find((entry) => entry.edge.id === edgeId)?.edge ?? null) : null
    this.callbacks.onHoverEdgeChange?.(edge)
    this.markDirty()
  }

  hitTestNode(screenX: number, screenY: number): GraphNode<TNode> | null {
    const world = screenToWorld({ x: screenX, y: screenY }, this.viewport)
    for (let i = this.scene.nodes.length - 1; i >= 0; i -= 1) {
      const node = this.scene.nodes[i]
      if (world.x >= node.x && world.x <= node.x + node.width && world.y >= node.y && world.y <= node.y + node.height) {
        return node
      }
    }
    return null
  }

  hitTestEdge(screenX: number, screenY: number): GraphEdge<TEdge> | null {
    const world = screenToWorld({ x: screenX, y: screenY }, this.viewport)
    const zoom = Math.max(this.viewport.zoom, 0.1)

    for (let i = this.edgeEntries.length - 1; i >= 0; i -= 1) {
      const { edge, geometry } = this.edgeEntries[i]
      if (edge.selectable === false) continue
      const tolerance = (edge.interactionWidth ?? 14) / 2 / zoom
      if (hitTestEdgeGeometry(world.x, world.y, geometry, tolerance)) {
        return edge
      }
    }
    return null
  }

  getNodeScreenRect(nodeId: string): DOMRect | null {
    const node = this.nodeById.get(nodeId)
    if (!node) return null

    const local = worldRectToScreenRect({ x: node.x, y: node.y, width: node.width, height: node.height }, this.viewport)
    const canvasRect = this.canvas?.getBoundingClientRect()
    const left = (canvasRect?.left ?? 0) + local.x
    const top = (canvasRect?.top ?? 0) + local.y

    if (typeof DOMRect !== 'undefined') {
      return new DOMRect(left, top, local.width, local.height)
    }

    return {
      x: left,
      y: top,
      left,
      top,
      width: local.width,
      height: local.height,
      right: left + local.width,
      bottom: top + local.height,
      toJSON: () => ({ left, top, width: local.width, height: local.height })
    }
  }

  getVisibleNodes(marginPx = 80, viewport: GraphViewport = this.viewport): readonly GraphNode<TNode>[] {
    if (this.width <= 0 || this.height <= 0) return []
    const visibleBounds = getVisibleWorldBounds(viewport, this.width, this.height, marginPx)
    return this.scene.nodes.filter((node) =>
      rectsIntersect({ x: node.x, y: node.y, width: node.width, height: node.height }, visibleBounds)
    )
  }

  markDirty(): void {
    if (this.disposed) return
    this.dirty = true
    if (this.documentHidden) return
    if (this.rafId !== null) return
    if (typeof window === 'undefined' || typeof window.requestAnimationFrame !== 'function') return

    this.rafId = window.requestAnimationFrame((timestamp) => this.onAnimationFrame(timestamp))
  }

  dispose(): void {
    this.disposed = true
    this.cancelScheduledFrame()
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
    this.canvas = null
    this.ctx = null
  }

  private cancelScheduledFrame(): void {
    if (this.rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(this.rafId)
    }
    this.rafId = null
  }

  private stopPendingFrameIfIdle(): void {
    if (!this.dirty && !this.transition) {
      this.cancelScheduledFrame()
    }
  }

  private syncBackingStore(): void {
    if (!this.canvas || this.width <= 0 || this.height <= 0) return
    const targetWidth = Math.max(1, Math.ceil(this.width * this.dpr))
    const targetHeight = Math.max(1, Math.ceil(this.height * this.dpr))
    if (this.canvas.width !== targetWidth) this.canvas.width = targetWidth
    if (this.canvas.height !== targetHeight) this.canvas.height = targetHeight
  }

  private rebuildGeometryCache(): void {
    this.nodeById.clear()
    for (const node of this.scene.nodes) {
      this.nodeById.set(node.id, node)
    }

    const entries: CachedEdgeEntry<TEdge>[] = []
    for (const edge of this.scene.edges) {
      const sourceNode = this.nodeById.get(edge.source)
      const targetNode = this.nodeById.get(edge.target)
      if (!sourceNode || !targetNode) continue

      const sourcePoint = { x: sourceNode.x + sourceNode.width / 2, y: sourceNode.y + sourceNode.height }
      const targetPoint = { x: targetNode.x + targetNode.width / 2, y: targetNode.y }
      const geometry = computeEdgeGeometry(edge.kind ?? 'smoothstep', sourcePoint, targetPoint)
      entries.push({ edge, geometry })
    }
    this.edgeEntries = entries
  }

  private emitViewportFrame(): void {
    this.callbacks.onViewportFrame?.(this.viewport)
  }

  private scheduleViewportSettled(immediate: boolean): void {
    if (this.settleTimer !== null) {
      clearTimeout(this.settleTimer)
      this.settleTimer = null
    }
    if (immediate) {
      this.callbacks.onViewportSettled?.(this.viewport)
      return
    }
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null
      if (!this.disposed) {
        this.callbacks.onViewportSettled?.(this.viewport)
      }
    }, SETTLE_DEBOUNCE_MS)
  }

  private onAnimationFrame(timestamp: number): void {
    this.rafId = null
    if (this.disposed || this.documentHidden) return

    let transitionActive = false
    if (this.transition) {
      const elapsed = timestamp - this.transition.startTime
      const progress = this.transition.duration > 0 ? elapsed / this.transition.duration : 1
      if (progress >= 1) {
        this.viewport = this.transition.to
        this.transition = null
        this.emitViewportFrame()
        this.scheduleViewportSettled(true)
      } else {
        this.viewport = interpolateViewport(this.transition.from, this.transition.to, progress)
        transitionActive = true
        this.emitViewportFrame()
      }
      this.dirty = true
    }

    const hasVisibleAnimatedEdges = this.paint(timestamp)
    this.dirty = false

    const keepAnimating = transitionActive || (hasVisibleAnimatedEdges && !this.reducedMotion && !this.documentHidden)
    if (keepAnimating) {
      this.rafId = window.requestAnimationFrame((nextTimestamp) => this.onAnimationFrame(nextTimestamp))
    }
  }

  private paint(timestamp: number): boolean {
    if (this.width <= 0 || this.height <= 0) return false

    const visibleBounds = getVisibleWorldBounds(this.viewport, this.width, this.height, 80)
    let hasVisibleAnimatedEdges = false

    for (const entry of this.edgeEntries) {
      if (entry.edge.animated && rectsIntersect(entry.geometry.bounds, visibleBounds)) {
        hasVisibleAnimatedEdges = true
        break
      }
    }

    const ctx = this.ctx
    if (!ctx) return hasVisibleAnimatedEdges

    this.paintedFrames += 1
    if (this.animationStartTime === 0) this.animationStartTime = timestamp
    const dashOffset = -(((timestamp - this.animationStartTime) / 1000) * DASH_ANIMATION_SPEED_PX_PER_SEC)

    ctx.save()
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0)
    ctx.clearRect(0, 0, this.width, this.height)
    ctx.fillStyle = this.theme.background
    ctx.fillRect(0, 0, this.width, this.height)

    const { x, y, zoom } = this.viewport
    ctx.setTransform(this.dpr * zoom, 0, 0, this.dpr * zoom, this.dpr * x, this.dpr * y)

    const regularEdges: CachedEdgeEntry<TEdge>[] = []
    const emphasizedEdges: CachedEdgeEntry<TEdge>[] = []
    for (const entry of this.edgeEntries) {
      if (!rectsIntersect(entry.geometry.bounds, visibleBounds)) continue
      if (entry.edge.selected || entry.edge.animated || entry.edge.id === this.hoveredEdgeId) {
        emphasizedEdges.push(entry)
      } else {
        regularEdges.push(entry)
      }
    }

    for (const entry of regularEdges) {
      this.paintEdge(ctx, entry, dashOffset)
    }
    for (const entry of emphasizedEdges) {
      this.paintEdge(ctx, entry, dashOffset)
    }

    for (const node of this.scene.nodes) {
      if (!rectsIntersect({ x: node.x, y: node.y, width: node.width, height: node.height }, visibleBounds)) continue
      ctx.save()
      this.drawNode(node, {
        ctx,
        theme: this.theme,
        zoom,
        hovered: node.id === this.hoveredNodeId,
        focused: node.id === this.focusedNodeId,
        selected: Boolean(node.selected)
      })
      ctx.restore()
    }

    ctx.restore()
    return hasVisibleAnimatedEdges
  }

  private paintEdge(ctx: CanvasRenderingContext2D, entry: CachedEdgeEntry<TEdge>, dashOffset: number): void {
    const { edge, geometry } = entry
    const style = edge.style
    const stroke = this.theme.resolveColor(style?.stroke ?? this.theme.border)
    const strokeWidth = style?.strokeWidth ?? 1.5
    const opacity = style?.opacity ?? 1
    const dashArray = style?.dashArray

    ctx.save()
    ctx.globalAlpha = opacity
    ctx.strokeStyle = stroke
    ctx.lineWidth = strokeWidth
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'

    if (dashArray && dashArray.length > 0) {
      ctx.setLineDash([...dashArray])
      if (edge.animated && !this.reducedMotion) {
        ctx.lineDashOffset = dashOffset
      }
    } else if (edge.animated && !this.reducedMotion) {
      ctx.setLineDash([5, 5])
      ctx.lineDashOffset = dashOffset
    }

    traceEdgePath(ctx, geometry)
    ctx.stroke()
    ctx.setLineDash([])

    if (edge.markerEnd) {
      const markerColor = this.theme.resolveColor(edge.markerEnd.color)
      drawArrowClosed(ctx, geometry.endPoint, geometry.endAngle, edge.markerEnd.size, markerColor)
    }

    if (edge.label) {
      this.paintEdgeLabel(ctx, edge, geometry)
    }

    ctx.restore()
  }

  private paintEdgeLabel(ctx: CanvasRenderingContext2D, edge: GraphEdge<TEdge>, geometry: ComputedEdgeGeometry): void {
    const text = edge.label
    if (!text) return

    ctx.save()
    ctx.font = `500 11px ${this.theme.fontSans}`
    const textWidth = ctx.measureText(text).width
    const padX = 5
    const padY = 2
    const pillWidth = Math.max(18, textWidth + padX * 2)
    const pillHeight = 16 + padY
    const rx = geometry.labelPosition.x - pillWidth / 2
    const ry = geometry.labelPosition.y - pillHeight / 2

    traceRoundedRect(ctx, rx, ry, pillWidth, pillHeight, 6)
    ctx.fillStyle = this.theme.resolveColor(edge.style?.labelBgColor ?? this.theme.card)
    ctx.fill()
    ctx.lineWidth = 1
    ctx.strokeStyle = this.theme.resolveColor(edge.style?.labelBorderColor ?? this.theme.border)
    ctx.stroke()

    ctx.fillStyle = this.theme.resolveColor(edge.style?.labelColor ?? this.theme.foreground)
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.fillText(text, geometry.labelPosition.x, geometry.labelPosition.y + 0.5)
    ctx.restore()
  }
}
