import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import GraphCanvas from '../GraphCanvas'
import type { GraphCanvasHandle, GraphScene } from '../types'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key
  })
}))

const sampleScene: GraphScene<{ title: string }, { label?: string }> = {
  nodes: [
    {
      id: 'node-1',
      x: 0,
      y: 0,
      width: 220,
      height: 112,
      ariaLabel: 'First node',
      dataAttributes: { 'data-message-id': 'node-1' },
      data: { title: 'First node' }
    },
    {
      id: 'node-2',
      x: 0,
      y: 220,
      width: 220,
      height: 112,
      ariaLabel: 'Second node',
      selected: true,
      dataAttributes: { 'data-message-id': 'node-2', 'data-active': 'true' },
      data: { title: 'Second node' }
    }
  ],
  edges: [
    {
      id: 'edge-1',
      source: 'node-1',
      target: 'node-2',
      kind: 'smoothstep',
      selectable: true,
      interactionWidth: 16,
      data: {}
    }
  ]
}

describe('GraphCanvas', () => {
  let clientWidthSpy: ReturnType<typeof vi.spyOn>
  let clientHeightSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    clientWidthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800)
    clientHeightSpy = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
  })

  afterEach(() => {
    clientWidthSpy.mockRestore()
    clientHeightSpy.mockRestore()
  })

  it('renders accessible node proxies, controls, minimap, and fires node/edge/pane interactions', () => {
    const onNodeClick = vi.fn()
    const onNodeDoubleClick = vi.fn()
    const onNodeContextMenu = vi.fn()
    const onEdgeClick = vi.fn()
    const onPaneClick = vi.fn()
    let handle: GraphCanvasHandle | null = null

    render(
      <GraphCanvas
        drawNode={vi.fn()}
        initialViewport={{ x: 100, y: 50, zoom: 1 }}
        minimap={{ visible: true }}
        onEdgeClick={onEdgeClick}
        onInit={(instance) => {
          handle = instance
        }}
        onNodeClick={onNodeClick}
        onNodeContextMenu={onNodeContextMenu}
        onNodeDoubleClick={onNodeDoubleClick}
        onPaneClick={onPaneClick}
        scene={sampleScene}
      />
    )

    expect(handle).not.toBeNull()
    expect(screen.getByTestId('graph-canvas')).toHaveAttribute('data-viewport-x', '100')
    expect(screen.getByTestId('graph-minimap')).toBeInTheDocument()
    expect(screen.getByTestId('graph-controls')).toBeInTheDocument()

    const firstProxy = screen.getByRole('button', { name: 'First node' })
    fireEvent.click(firstProxy)
    expect(onNodeClick).toHaveBeenCalledWith(expect.objectContaining({ id: 'node-1' }))

    fireEvent.doubleClick(firstProxy)
    expect(onNodeDoubleClick).toHaveBeenCalledWith(expect.objectContaining({ id: 'node-1' }))

    fireEvent.contextMenu(firstProxy)
    expect(onNodeContextMenu).toHaveBeenCalledWith(expect.objectContaining({ id: 'node-1' }), expect.anything())

    const canvas = screen.getByTestId('graph-canvas').querySelector('canvas[data-graph-pane="true"]')!
    // Edge center at world (110, 166) -> screen (210, 216).
    fireEvent.click(canvas, { clientX: 210, clientY: 216 })
    expect(onEdgeClick).toHaveBeenCalledWith(expect.objectContaining({ id: 'edge-1' }))

    fireEvent.click(canvas, { clientX: 700, clientY: 500 })
    expect(onPaneClick).toHaveBeenCalledTimes(1)
  })

  it('supports free wheel panning, Ctrl+wheel pinch zooming, and keyboard navigation', () => {
    const handleRef: { current: GraphCanvasHandle | null } = { current: null }

    render(
      <GraphCanvas
        drawNode={vi.fn()}
        initialViewport={{ x: 0, y: 0, zoom: 1 }}
        onInit={(instance) => {
          handleRef.current = instance
        }}
        panOnScroll
        scene={sampleScene}
        zoomOnPinch
        zoomOnScroll={false}
      />
    )

    const root = screen.getByTestId('graph-canvas')

    fireEvent.wheel(root, { deltaX: 40, deltaY: 120 })
    expect(handleRef.current?.getViewport()).toEqual({ x: -40, y: -120, zoom: 1 })

    fireEvent.wheel(root, { ctrlKey: true, deltaY: 200, clientX: 400, clientY: 300 })
    expect(handleRef.current?.getViewport().zoom).toBeLessThan(1)

    const secondProxy = screen.getByRole('button', { name: 'Second node' })
    secondProxy.focus()
    fireEvent.keyDown(root, { key: 'ArrowUp' })
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'First node' }))
  })

  it('triggers fit view and zoom controls from toolbar buttons', () => {
    const handleRef: { current: GraphCanvasHandle | null } = { current: null }

    render(
      <GraphCanvas
        drawNode={vi.fn()}
        initialViewport={{ x: 0, y: 0, zoom: 1 }}
        onInit={(instance) => {
          handleRef.current = instance
        }}
        scene={sampleScene}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Fit View' }))
    expect(handleRef.current?.getViewport().zoom).toBeGreaterThan(0)
  })
})
