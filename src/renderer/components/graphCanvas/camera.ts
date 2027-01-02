import type { GraphFitViewOptions, GraphNode, GraphPoint, GraphRect, GraphViewport } from './types'

export const DEFAULT_MIN_ZOOM = 0.08
export const DEFAULT_MAX_ZOOM = 1.6
export const DEFAULT_FIT_PADDING = 0.15

export function clampZoom(zoom: number, minZoom = DEFAULT_MIN_ZOOM, maxZoom = DEFAULT_MAX_ZOOM): number {
  if (!Number.isFinite(zoom)) return 1
  return Math.min(maxZoom, Math.max(minZoom, zoom))
}

export function worldToScreen(point: GraphPoint, viewport: GraphViewport): GraphPoint {
  return {
    x: point.x * viewport.zoom + viewport.x,
    y: point.y * viewport.zoom + viewport.y
  }
}

export function screenToWorld(point: GraphPoint, viewport: GraphViewport): GraphPoint {
  const safeZoom = viewport.zoom || 1
  return {
    x: (point.x - viewport.x) / safeZoom,
    y: (point.y - viewport.y) / safeZoom
  }
}

export function worldRectToScreenRect(rect: GraphRect, viewport: GraphViewport): GraphRect {
  return {
    x: rect.x * viewport.zoom + viewport.x,
    y: rect.y * viewport.zoom + viewport.y,
    width: rect.width * viewport.zoom,
    height: rect.height * viewport.zoom
  }
}

export function getVisibleWorldBounds(
  viewport: GraphViewport,
  containerWidth: number,
  containerHeight: number,
  marginPx = 80
): GraphRect {
  const topLeft = screenToWorld({ x: -marginPx, y: -marginPx }, viewport)
  const bottomRight = screenToWorld({ x: containerWidth + marginPx, y: containerHeight + marginPx }, viewport)
  return {
    x: topLeft.x,
    y: topLeft.y,
    width: bottomRight.x - topLeft.x,
    height: bottomRight.y - topLeft.y
  }
}

export function rectsIntersect(a: GraphRect, b: GraphRect): boolean {
  return a.x <= b.x + b.width && a.x + a.width >= b.x && a.y <= b.y + b.height && a.y + a.height >= b.y
}

export function getGraphBounds<TNode>(nodes: readonly GraphNode<TNode>[]): GraphRect | null {
  if (nodes.length === 0) return null

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  for (const node of nodes) {
    if (node.x < minX) minX = node.x
    if (node.y < minY) minY = node.y
    if (node.x + node.width > maxX) maxX = node.x + node.width
    if (node.y + node.height > maxY) maxY = node.y + node.height
  }

  return {
    x: minX,
    y: minY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY)
  }
}

export function computeFitViewport<TNode>(
  nodes: readonly GraphNode<TNode>[],
  containerWidth: number,
  containerHeight: number,
  minZoom = DEFAULT_MIN_ZOOM,
  maxZoom = DEFAULT_MAX_ZOOM,
  options?: GraphFitViewOptions
): GraphViewport {
  const bounds = getGraphBounds(nodes)
  if (!bounds || containerWidth <= 0 || containerHeight <= 0) {
    return { x: 0, y: 0, zoom: clampZoom(1, minZoom, maxZoom) }
  }

  const padding = Math.min(0.45, Math.max(0, options?.padding ?? DEFAULT_FIT_PADDING))
  const effectiveMaxZoom = options?.maxZoom !== undefined ? Math.min(maxZoom, options.maxZoom) : maxZoom
  const usableWidth = Math.max(1, containerWidth * (1 - padding * 2))
  const usableHeight = Math.max(1, containerHeight * (1 - padding * 2))
  const rawZoom = Math.min(usableWidth / bounds.width, usableHeight / bounds.height)
  const zoom = clampZoom(rawZoom, minZoom, effectiveMaxZoom)

  const centerX = bounds.x + bounds.width / 2
  const centerY = bounds.y + bounds.height / 2

  return {
    x: containerWidth / 2 - centerX * zoom,
    y: containerHeight / 2 - centerY * zoom,
    zoom
  }
}

export function computeZoomAroundPoint(
  viewport: GraphViewport,
  factor: number,
  anchorScreenX: number,
  anchorScreenY: number,
  minZoom = DEFAULT_MIN_ZOOM,
  maxZoom = DEFAULT_MAX_ZOOM
): GraphViewport {
  const nextZoom = clampZoom(viewport.zoom * factor, minZoom, maxZoom)
  if (nextZoom === viewport.zoom) return viewport

  const worldAnchor = screenToWorld({ x: anchorScreenX, y: anchorScreenY }, viewport)
  return {
    x: anchorScreenX - worldAnchor.x * nextZoom,
    y: anchorScreenY - worldAnchor.y * nextZoom,
    zoom: nextZoom
  }
}

export function interpolateViewport(from: GraphViewport, to: GraphViewport, progress: number): GraphViewport {
  const clamped = Math.min(1, Math.max(0, progress))
  const eased = 1 - (1 - clamped) ** 3
  return {
    x: from.x + (to.x - from.x) * eased,
    y: from.y + (to.y - from.y) * eased,
    zoom: from.zoom + (to.zoom - from.zoom) * eased
  }
}
