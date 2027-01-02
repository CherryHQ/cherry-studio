import type { GraphEdgeKind, GraphPoint, GraphRect } from './types'

export interface SmoothStepGeometry {
  readonly kind: 'smoothstep'
  readonly points: readonly GraphPoint[]
  readonly borderRadius: number
  readonly labelPosition: GraphPoint
  readonly endAngle: number
  readonly endPoint: GraphPoint
  readonly bounds: GraphRect
}

export interface BezierGeometry {
  readonly kind: 'bezier'
  readonly start: GraphPoint
  readonly cp1: GraphPoint
  readonly cp2: GraphPoint
  readonly end: GraphPoint
  readonly samples: readonly GraphPoint[]
  readonly labelPosition: GraphPoint
  readonly endAngle: number
  readonly endPoint: GraphPoint
  readonly bounds: GraphRect
}

export type ComputedEdgeGeometry = SmoothStepGeometry | BezierGeometry

const DEFAULT_SMOOTHSTEP_OFFSET = 20
const DEFAULT_BORDER_RADIUS = 8
const BEZIER_HIT_SAMPLES = 20

function computeBounds(points: readonly GraphPoint[], pad = 12): GraphRect {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  for (const point of points) {
    if (point.x < minX) minX = point.x
    if (point.y < minY) minY = point.y
    if (point.x > maxX) maxX = point.x
    if (point.y > maxY) maxY = point.y
  }

  return {
    x: minX - pad,
    y: minY - pad,
    width: Math.max(1, maxX - minX + pad * 2),
    height: Math.max(1, maxY - minY + pad * 2)
  }
}

function deduplicatePoints(points: readonly GraphPoint[]): GraphPoint[] {
  const result: GraphPoint[] = []
  for (const point of points) {
    const prev = result.at(-1)
    if (prev && Math.abs(prev.x - point.x) < 0.01 && Math.abs(prev.y - point.y) < 0.01) continue
    result.push(point)
  }
  return result
}

function polylineMidpoint(points: readonly GraphPoint[]): GraphPoint {
  if (points.length === 0) return { x: 0, y: 0 }
  if (points.length === 1) return points[0]

  let totalLength = 0
  const lengths: number[] = []
  for (let i = 1; i < points.length; i += 1) {
    const segLen = Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y)
    lengths.push(segLen)
    totalLength += segLen
  }

  const half = totalLength / 2
  let walked = 0
  for (let i = 0; i < lengths.length; i += 1) {
    const len = lengths[i]
    if (walked + len >= half && len > 0) {
      const ratio = (half - walked) / len
      return {
        x: points[i].x + (points[i + 1].x - points[i].x) * ratio,
        y: points[i].y + (points[i + 1].y - points[i].y) * ratio
      }
    }
    walked += len
  }

  return points[Math.floor(points.length / 2)]
}

export function computeSmoothStepGeometry(
  source: GraphPoint,
  target: GraphPoint,
  offset = DEFAULT_SMOOTHSTEP_OFFSET,
  borderRadius = DEFAULT_BORDER_RADIUS
): SmoothStepGeometry {
  const dx = target.x - source.x
  const dy = target.y - source.y

  let rawPoints: GraphPoint[]
  if (Math.abs(dx) < 0.5 && dy >= 0) {
    rawPoints = [source, target]
  } else if (dy >= offset * 2) {
    const midY = source.y + dy / 2
    rawPoints = [source, { x: source.x, y: midY }, { x: target.x, y: midY }, target]
  } else {
    // Wrap-around orthogonal routing when target is above or nearly level with source.
    const outY = source.y + offset
    const inY = target.y - offset
    const sideX = dx >= 0 ? Math.max(source.x, target.x) + offset * 2 : Math.min(source.x, target.x) - offset * 2
    rawPoints = [
      source,
      { x: source.x, y: outY },
      { x: sideX, y: outY },
      { x: sideX, y: inY },
      { x: target.x, y: inY },
      target
    ]
  }

  const points = deduplicatePoints(rawPoints)
  const prev = points.at(-2) ?? source
  const end = points.at(-1) ?? target
  const endAngle = Math.atan2(end.y - prev.y, end.x - prev.x)

  return {
    kind: 'smoothstep',
    points,
    borderRadius,
    labelPosition: polylineMidpoint(points),
    endAngle,
    endPoint: end,
    bounds: computeBounds(points)
  }
}

function evaluateCubicBezier(p0: GraphPoint, p1: GraphPoint, p2: GraphPoint, p3: GraphPoint, t: number): GraphPoint {
  const u = 1 - t
  const u2 = u * u
  const t2 = t * t
  return {
    x: u2 * u * p0.x + 3 * u2 * t * p1.x + 3 * u * t2 * p2.x + t2 * t * p3.x,
    y: u2 * u * p0.y + 3 * u2 * t * p1.y + 3 * u * t2 * p2.y + t2 * t * p3.y
  }
}

export function computeBezierGeometry(source: GraphPoint, target: GraphPoint): BezierGeometry {
  const dy = target.y - source.y
  const dx = target.x - source.x
  const curvature = Math.max(36, Math.abs(dy) * 0.45, Math.abs(dx) * 0.25)

  const cp1: GraphPoint = { x: source.x, y: source.y + curvature }
  const cp2: GraphPoint = { x: target.x, y: target.y - curvature }

  const samples: GraphPoint[] = []
  for (let i = 0; i <= BEZIER_HIT_SAMPLES; i += 1) {
    samples.push(evaluateCubicBezier(source, cp1, cp2, target, i / BEZIER_HIT_SAMPLES))
  }

  const labelPosition = evaluateCubicBezier(source, cp1, cp2, target, 0.5)
  const tangentStart = samples.at(-2) ?? cp2
  const endAngle = Math.atan2(target.y - tangentStart.y, target.x - tangentStart.x)

  return {
    kind: 'bezier',
    start: source,
    cp1,
    cp2,
    end: target,
    samples,
    labelPosition,
    endAngle,
    endPoint: target,
    bounds: computeBounds(samples)
  }
}

export function computeEdgeGeometry(kind: GraphEdgeKind, source: GraphPoint, target: GraphPoint): ComputedEdgeGeometry {
  return kind === 'bezier' ? computeBezierGeometry(source, target) : computeSmoothStepGeometry(source, target)
}

export function traceEdgePath(ctx: CanvasRenderingContext2D, geometry: ComputedEdgeGeometry): void {
  ctx.beginPath()

  if (geometry.kind === 'bezier') {
    ctx.moveTo(geometry.start.x, geometry.start.y)
    ctx.bezierCurveTo(geometry.cp1.x, geometry.cp1.y, geometry.cp2.x, geometry.cp2.y, geometry.end.x, geometry.end.y)
    return
  }

  const { points, borderRadius } = geometry
  if (points.length === 0) return

  ctx.moveTo(points[0].x, points[0].y)
  if (points.length === 2) {
    ctx.lineTo(points[1].x, points[1].y)
    return
  }

  for (let i = 1; i < points.length - 1; i += 1) {
    const prev = points[i - 1]
    const curr = points[i]
    const next = points[i + 1]
    const lenPrev = Math.hypot(curr.x - prev.x, curr.y - prev.y)
    const lenNext = Math.hypot(next.x - curr.x, next.y - curr.y)
    const radius = Math.min(borderRadius, lenPrev / 2, lenNext / 2)

    if (radius > 0.25) {
      ctx.arcTo(curr.x, curr.y, next.x, next.y, radius)
    } else {
      ctx.lineTo(curr.x, curr.y)
    }
  }

  const last = points[points.length - 1]
  ctx.lineTo(last.x, last.y)
}

export function drawArrowClosed(
  ctx: CanvasRenderingContext2D,
  tip: GraphPoint,
  angle: number,
  size: number,
  color: string
): void {
  const halfWidth = size * 0.36
  const length = size * 0.72
  ctx.save()
  ctx.translate(tip.x, tip.y)
  ctx.rotate(angle)
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.lineTo(-length, -halfWidth)
  ctx.lineTo(-length, halfWidth)
  ctx.closePath()
  ctx.fillStyle = color
  ctx.fill()
  ctx.restore()
}

function distanceToSegment(px: number, py: number, a: GraphPoint, b: GraphPoint): number {
  const dx = b.x - a.x
  const dy = b.y - a.y
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) return Math.hypot(px - a.x, py - a.y)
  const t = Math.max(0, Math.min(1, ((px - a.x) * dx + (py - a.y) * dy) / lenSq))
  return Math.hypot(px - (a.x + t * dx), py - (a.y + t * dy))
}

export function hitTestEdgeGeometry(
  worldX: number,
  worldY: number,
  geometry: ComputedEdgeGeometry,
  tolerance: number
): boolean {
  const { bounds } = geometry
  if (
    worldX < bounds.x - tolerance ||
    worldX > bounds.x + bounds.width + tolerance ||
    worldY < bounds.y - tolerance ||
    worldY > bounds.y + bounds.height + tolerance
  ) {
    return false
  }

  const polyline = geometry.kind === 'bezier' ? geometry.samples : geometry.points
  for (let i = 1; i < polyline.length; i += 1) {
    if (distanceToSegment(worldX, worldY, polyline[i - 1], polyline[i]) <= tolerance) {
      return true
    }
  }
  return false
}
