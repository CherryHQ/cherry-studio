import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  clampZoom,
  computeFitViewport,
  computeZoomAroundPoint,
  getGraphBounds,
  getVisibleWorldBounds,
  interpolateViewport,
  rectsIntersect,
  screenToWorld,
  worldToScreen
} from '../camera'
import { computeBezierGeometry, computeSmoothStepGeometry, hitTestEdgeGeometry } from '../edgeGeometry'
import { clearTextLayoutCache, truncateSingleLine, wrapClampedLines } from '../textLayout'
import { resolveGraphThemePalette } from '../themeTokens'
import type { GraphNode } from '../types'

function makeNode(id: string, x: number, y: number, width = 220, height = 112): GraphNode {
  return { id, x, y, width, height, data: {} }
}

function makeMeasureCtx(charWidth = 8): CanvasRenderingContext2D {
  return {
    font: '12px sans-serif',
    measureText: (text: string) => ({ width: Array.from(text).length * charWidth }) as TextMetrics
  } as unknown as CanvasRenderingContext2D
}

describe('graphCanvas camera helpers', () => {
  it('round-trips screen and world coordinates under arbitrary zoom and pan', () => {
    const viewport = { x: -145.5, y: 82.25, zoom: 0.85 }
    const world = { x: 420, y: 1280 }
    const screen = worldToScreen(world, viewport)
    const back = screenToWorld(screen, viewport)

    expect(back.x).toBeCloseTo(world.x, 8)
    expect(back.y).toBeCloseTo(world.y, 8)
  })

  it('keeps the cursor world point pinned when zooming around a screen point', () => {
    const initial = { x: 100, y: 50, zoom: 0.8 }
    const anchor = { x: 320, y: 240 }
    const worldBefore = screenToWorld(anchor, initial)

    const zoomed = computeZoomAroundPoint(initial, 1.5, anchor.x, anchor.y, 0.1, 2)
    const worldAfter = screenToWorld(anchor, zoomed)

    expect(zoomed.zoom).toBeCloseTo(1.2, 8)
    expect(worldAfter.x).toBeCloseTo(worldBefore.x, 8)
    expect(worldAfter.y).toBeCloseTo(worldBefore.y, 8)
  })

  it('computes a centered fit viewport bounded by maxZoom and padding', () => {
    const nodes = [makeNode('a', 0, 0, 200, 100), makeNode('b', 400, 300, 200, 100)]
    const bounds = getGraphBounds(nodes)
    expect(bounds).toEqual({ x: 0, y: 0, width: 600, height: 400 })

    const fitted = computeFitViewport(nodes, 800, 600, 0.1, 1.4, { padding: 0.1, maxZoom: 1.15 })
    expect(fitted.zoom).toBeCloseTo(1.0666667, 4)

    const centerScreen = worldToScreen({ x: 300, y: 200 }, fitted)
    expect(centerScreen.x).toBeCloseTo(400, 6)
    expect(centerScreen.y).toBeCloseTo(300, 6)
  })

  it('clamps invalid zoom values and computes visible world bounds for culling', () => {
    expect(clampZoom(Number.NaN, 0.2, 1.4)).toBe(1)
    expect(clampZoom(0.01, 0.2, 1.4)).toBe(0.2)
    expect(clampZoom(5, 0.2, 1.4)).toBe(1.4)

    const visible = getVisibleWorldBounds({ x: 0, y: 0, zoom: 1 }, 400, 300, 0)
    expect(rectsIntersect({ x: 10, y: 10, width: 50, height: 50 }, visible)).toBe(true)
    expect(rectsIntersect({ x: 500, y: 500, width: 50, height: 50 }, visible)).toBe(false)

    const mid = interpolateViewport({ x: 0, y: 0, zoom: 1 }, { x: 100, y: 200, zoom: 2 }, 1)
    expect(mid).toEqual({ x: 100, y: 200, zoom: 2 })
  })
})

describe('graphCanvas edgeGeometry', () => {
  it('builds orthogonal smoothstep geometry and hit-tests near the segments only', () => {
    const geometry = computeSmoothStepGeometry({ x: 100, y: 100 }, { x: 300, y: 300 })

    expect(geometry.kind).toBe('smoothstep')
    expect(geometry.points).toHaveLength(4)
    expect(geometry.labelPosition).toEqual({ x: 200, y: 200 })
    expect(hitTestEdgeGeometry(200, 200, geometry, 8)).toBe(true)
    expect(hitTestEdgeGeometry(200, 220, geometry, 8)).toBe(false)
  })

  it('wraps around cleanly when target is above or level with source', () => {
    const geometry = computeSmoothStepGeometry({ x: 100, y: 300 }, { x: 300, y: 100 })
    expect(geometry.points.length).toBeGreaterThanOrEqual(5)
    expect(geometry.endPoint).toEqual({ x: 300, y: 100 })
  })

  it('builds cubic bezier geometry with midpoint label and curve hit-testing', () => {
    const geometry = computeBezierGeometry({ x: 0, y: 0 }, { x: 200, y: 200 })

    expect(geometry.kind).toBe('bezier')
    expect(hitTestEdgeGeometry(geometry.labelPosition.x, geometry.labelPosition.y, geometry, 6)).toBe(true)
    expect(hitTestEdgeGeometry(0, 200, geometry, 6)).toBe(false)
  })
})

describe('graphCanvas textLayout and themeTokens', () => {
  afterEach(() => {
    clearTextLayoutCache()
  })

  it('truncates single lines and clamps mixed CJK and emoji text to maxLines', () => {
    const ctx = makeMeasureCtx(10)

    expect(truncateSingleLine(ctx, 'openai/gpt-5-codex', 100)).toBe('openai/gp…')

    const lines = wrapClampedLines(ctx, '第一行中文内容测试第二行继续输出更多字符🔥✨', 80, 2)
    expect(lines).toHaveLength(2)
    expect(lines[1].endsWith('…')).toBe(true)
  })

  it('resolves CSS custom properties from the host element and preserves literal oklch values', () => {
    const host = document.createElement('div')
    const tokenValues: Record<string, string> = {
      background: 'oklch(0.98 0 0)',
      success: 'oklch(0.62 0.17 145)'
    }
    const spy = vi.spyOn(window, 'getComputedStyle').mockReturnValue({
      getPropertyValue: (name: string) => tokenValues[name.replace(/^--/, '')] ?? ''
    } as CSSStyleDeclaration)

    try {
      const theme = resolveGraphThemePalette(host)
      expect(theme.background).toBe('oklch(0.98 0 0)')
      expect(theme.resolveColor('var(--success)')).toBe('oklch(0.62 0.17 145)')
      expect(theme.resolveColor('oklch(0.71 0.02 261)')).toBe('oklch(0.71 0.02 261)')
    } finally {
      spy.mockRestore()
    }
  })
})
