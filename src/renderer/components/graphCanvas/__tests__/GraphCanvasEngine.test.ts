import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { GraphCanvasEngine } from '../canvasEngine'
import { resolveGraphThemePalette } from '../themeTokens'
import type { GraphScene } from '../types'

function createMockCanvas() {
  const ctx = {
    save: vi.fn(),
    restore: vi.fn(),
    setTransform: vi.fn(),
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    arcTo: vi.fn(),
    bezierCurveTo: vi.fn(),
    closePath: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    translate: vi.fn(),
    rotate: vi.fn(),
    setLineDash: vi.fn(),
    roundRect: vi.fn(),
    fillText: vi.fn(),
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    lineDashOffset: 0,
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic'
  } as unknown as CanvasRenderingContext2D

  const canvas = document.createElement('canvas')
  vi.spyOn(canvas, 'getContext').mockReturnValue(ctx)
  return { canvas, ctx }
}

const staticScene: GraphScene<{ label: string }, { kind: string }> = {
  nodes: [
    { id: 'n1', x: 0, y: 0, width: 220, height: 112, data: { label: 'Root' } },
    { id: 'n2', x: 0, y: 208, width: 220, height: 112, data: { label: 'Child' } }
  ],
  edges: [
    {
      id: 'e1',
      source: 'n1',
      target: 'n2',
      kind: 'smoothstep',
      animated: false,
      selectable: true,
      interactionWidth: 16,
      data: { kind: 'default' }
    }
  ]
}

describe('GraphCanvasEngine', () => {
  let frames: Map<number, FrameRequestCallback>
  let nextFrameId: number

  beforeEach(() => {
    frames = new Map()
    nextFrameId = 0
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      const id = ++nextFrameId
      frames.set(id, cb)
      return id
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      frames.delete(id)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function flushFrame(timestamp = 16) {
    const entries = [...frames.entries()]
    frames.clear()
    for (const [, cb] of entries) cb(timestamp)
  }

  it('schedules zero rAF callbacks once idle on a static graph', () => {
    const drawNode = vi.fn()
    const { canvas } = createMockCanvas()
    const engine = new GraphCanvasEngine({
      drawNode,
      theme: resolveGraphThemePalette(null)
    })

    engine.attachCanvas(canvas)
    engine.setSize(800, 600, 2)
    engine.setScene(staticScene)

    expect(engine.hasScheduledFrame()).toBe(true)
    expect(canvas.width).toBe(1600)
    expect(canvas.height).toBe(1200)

    flushFrame(16)

    expect(engine.getPaintedFrameCount()).toBe(1)
    expect(drawNode).toHaveBeenCalledTimes(2)
    expect(engine.hasScheduledFrame()).toBe(false)
    expect(frames.size).toBe(0)

    engine.dispose()
  })

  it('runs animation loop only while an animated edge is visible and motion is allowed', () => {
    const { canvas } = createMockCanvas()
    const engine = new GraphCanvasEngine({
      drawNode: vi.fn(),
      theme: resolveGraphThemePalette(null)
    })

    engine.attachCanvas(canvas)
    engine.setSize(800, 600, 1)
    engine.setScene({
      ...staticScene,
      edges: [{ ...staticScene.edges[0], animated: true }]
    })

    flushFrame(16)
    expect(engine.hasScheduledFrame()).toBe(true)

    // Pan the animated edge completely outside the viewport -> loop must stop.
    engine.setViewport({ x: 5000, y: 5000, zoom: 1 })
    flushFrame(32)
    expect(engine.hasScheduledFrame()).toBe(false)

    // Bring it back into view -> loop resumes.
    engine.setViewport({ x: 0, y: 0, zoom: 1 })
    flushFrame(48)
    expect(engine.hasScheduledFrame()).toBe(true)

    // Enabling reduced motion stops the loop after one repaint.
    engine.setReducedMotion(true)
    flushFrame(64)
    expect(engine.hasScheduledFrame()).toBe(false)

    // Re-enabling motion resumes, and hiding the document immediately cancels rAF.
    engine.setReducedMotion(false)
    flushFrame(80)
    expect(engine.hasScheduledFrame()).toBe(true)

    engine.setDocumentHidden(true)
    expect(engine.hasScheduledFrame()).toBe(false)
    expect(frames.size).toBe(0)

    engine.dispose()
  })

  it('hit-tests nodes and selectable edges in screen coordinates', () => {
    const { canvas } = createMockCanvas()
    const engine = new GraphCanvasEngine({
      drawNode: vi.fn(),
      theme: resolveGraphThemePalette(null)
    })

    engine.attachCanvas(canvas)
    engine.setSize(800, 600, 1)
    engine.setScene(staticScene)
    engine.setViewport({ x: 100, y: 50, zoom: 1 })

    expect(engine.hitTestNode(150, 80)?.id).toBe('n1')
    expect(engine.hitTestNode(10, 10)).toBeNull()

    // Edge runs vertically at world x = 110 from y = 112 to y = 208 -> screen x = 210, y = 210.
    expect(engine.hitTestEdge(210, 210)?.id).toBe('e1')
    expect(engine.hitTestEdge(350, 210)).toBeNull()

    engine.dispose()
  })

  it('degrades gracefully without throwing when 2D canvas context is unavailable', () => {
    const canvas = document.createElement('canvas')
    vi.spyOn(canvas, 'getContext').mockReturnValue(null)
    const engine = new GraphCanvasEngine({
      drawNode: vi.fn(),
      theme: resolveGraphThemePalette(null)
    })

    engine.attachCanvas(canvas)
    engine.setSize(800, 600, 1)
    engine.setScene(staticScene)
    expect(() => flushFrame(16)).not.toThrow()
    expect(engine.hitTestNode(50, 50)?.id).toBe('n1')

    engine.dispose()
  })
})
