import type { KeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@renderer/utils/style'

import { DEFAULT_MAX_ZOOM, DEFAULT_MIN_ZOOM } from './camera'
import { GraphCanvasEngine } from './canvasEngine'
import GraphControls from './GraphControls'
import GraphMiniMap from './GraphMiniMap'
import { observeGraphThemeChanges, resolveGraphThemePalette } from './themeTokens'
import type { GraphCanvasHandle, GraphCanvasProps, GraphNode, GraphThemePalette, GraphViewport } from './types'

const DRAG_THRESHOLD_PX = 4
const ZOOM_BUTTON_FACTOR = 1.2
const ZOOM_BUTTON_DURATION_MS = 140
const MAX_VISIBLE_PROXY_NODES = 160

function findDirectionalNeighbor<TNode>(
  nodes: readonly GraphNode<TNode>[],
  current: GraphNode<TNode>,
  key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'
): GraphNode<TNode> | null {
  const cx = current.x + current.width / 2
  const cy = current.y + current.height / 2
  let best: GraphNode<TNode> | null = null
  let bestScore = Infinity

  for (const candidate of nodes) {
    if (candidate.id === current.id) continue
    const dx = candidate.x + candidate.width / 2 - cx
    const dy = candidate.y + candidate.height / 2 - cy

    const matches =
      (key === 'ArrowUp' && dy < -8) ||
      (key === 'ArrowDown' && dy > 8) ||
      (key === 'ArrowLeft' && dx < -8) ||
      (key === 'ArrowRight' && dx > 8)
    if (!matches) continue

    const primary = key === 'ArrowUp' || key === 'ArrowDown' ? Math.abs(dy) : Math.abs(dx)
    const secondary = key === 'ArrowUp' || key === 'ArrowDown' ? Math.abs(dx) : Math.abs(dy)
    const score = primary + secondary * 2.2
    if (score < bestScore) {
      bestScore = score
      best = candidate
    }
  }

  return best
}

export default function GraphCanvas<TNode = unknown, TEdge = unknown>({
  scene,
  drawNode,
  className,
  ariaLabel,
  testId = 'graph-canvas',
  minZoom = DEFAULT_MIN_ZOOM,
  maxZoom = DEFAULT_MAX_ZOOM,
  initialViewport,
  fitViewOnInit = false,
  fitViewOptions,
  panOnDrag = true,
  panOnScroll = true,
  zoomOnScroll = false,
  zoomOnPinch = true,
  zoomOnDoubleClick = false,
  minimap = false,
  controls = { visible: true },
  onInit,
  onViewportChange,
  onNodeClick,
  onNodeDoubleClick,
  onNodeContextMenu,
  onNodeHoverChange,
  onEdgeClick,
  onPaneClick,
  renderNodeOverlay,
  children
}: GraphCanvasProps<TNode, TEdge>) {
  const { t } = useTranslation()
  const rootRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const proxyLayerRef = useRef<HTMLDivElement>(null)

  const [theme, setTheme] = useState<GraphThemePalette>(() => resolveGraphThemePalette(null))
  const [settledViewport, setSettledViewport] = useState<GraphViewport>(
    () => initialViewport ?? { x: 0, y: 0, zoom: 1 }
  )
  const [containerSize, setContainerSize] = useState<{ width: number; height: number }>({ width: 0, height: 0 })
  const [hoveredNode, setHoveredNode] = useState<GraphNode<TNode> | null>(null)
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null)
  const focusedNodeIdRef = useRef<string | null>(null)
  const [pointerCursor, setPointerCursor] = useState<'default' | 'pointer' | 'grabbing'>('default')

  const onViewportChangeRef = useRef(onViewportChange)
  onViewportChangeRef.current = onViewportChange
  const onNodeHoverChangeRef = useRef(onNodeHoverChange)
  onNodeHoverChangeRef.current = onNodeHoverChange
  const onInitRef = useRef(onInit)
  onInitRef.current = onInit

  const dragStateRef = useRef<{
    pointerId: number
    startX: number
    startY: number
    lastX: number
    lastY: number
    didDrag: boolean
  } | null>(null)
  const suppressNextClickRef = useRef(false)
  const initialViewportAppliedRef = useRef(false)

  const applyViewportToDom = useCallback((viewport: GraphViewport) => {
    const root = rootRef.current
    if (root) {
      root.dataset.viewportX = String(viewport.x)
      root.dataset.viewportY = String(viewport.y)
      root.dataset.viewportZoom = String(viewport.zoom)
    }
    const proxyLayer = proxyLayerRef.current
    if (proxyLayer) {
      proxyLayer.style.transform = `translate3d(${viewport.x}px, ${viewport.y}px, 0) scale(${viewport.zoom})`
    }
  }, [])

  const engineRef = useRef<GraphCanvasEngine<TNode, TEdge> | null>(null)
  if (!engineRef.current) {
    engineRef.current = new GraphCanvasEngine<TNode, TEdge>({
      minZoom,
      maxZoom,
      drawNode,
      theme
    })
  }
  const engine = engineRef.current

  useEffect(() => {
    engine.setCallbacks({
      onViewportFrame: (viewport) => {
        applyViewportToDom(viewport)
      },
      onViewportSettled: (viewport) => {
        applyViewportToDom(viewport)
        setSettledViewport(viewport)
        onViewportChangeRef.current?.(viewport)
      },
      onHoverNodeChange: (node) => {
        setHoveredNode(node)
        onNodeHoverChangeRef.current?.(node)
      }
    })
  }, [applyViewportToDom, engine])

  useEffect(() => {
    engine.setZoomBounds(minZoom, maxZoom)
  }, [engine, maxZoom, minZoom])

  useEffect(() => {
    engine.setDrawNode(drawNode)
  }, [drawNode, engine])

  useEffect(() => {
    engine.setTheme(theme)
  }, [engine, theme])

  useEffect(() => {
    engine.setScene(scene)
  }, [engine, scene])

  const handle = useMemo<GraphCanvasHandle>(
    () => ({
      setViewport: (viewport, options) => engine.setViewport(viewport, options),
      fitView: (options) => engine.fitView(options ?? fitViewOptions),
      zoomIn: (options) => engine.zoomByCenter(ZOOM_BUTTON_FACTOR, options ?? { duration: ZOOM_BUTTON_DURATION_MS }),
      zoomOut: (options) =>
        engine.zoomByCenter(1 / ZOOM_BUTTON_FACTOR, options ?? { duration: ZOOM_BUTTON_DURATION_MS }),
      getViewport: () => engine.getViewport(),
      getNodeScreenRect: (nodeId) => engine.getNodeScreenRect(nodeId)
    }),
    [engine, fitViewOptions]
  )

  useEffect(() => {
    const canvas = canvasRef.current
    const root = rootRef.current
    engine.attachCanvas(canvas)

    const refreshTheme = () => {
      setTheme(resolveGraphThemePalette(root))
    }
    refreshTheme()

    const stopThemeObserver = observeGraphThemeChanges(refreshTheme)

    const motionQuery =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null
    const syncReducedMotion = () => engine.setReducedMotion(Boolean(motionQuery?.matches))
    syncReducedMotion()
    motionQuery?.addEventListener?.('change', syncReducedMotion)

    const syncVisibility = () => engine.setDocumentHidden(document.visibilityState === 'hidden')
    syncVisibility()
    document.addEventListener('visibilitychange', syncVisibility)

    const syncSize = () => {
      if (!root) return
      const width = root.clientWidth
      const height = root.clientHeight
      const dpr = window.devicePixelRatio || 1
      engine.setSize(width, height, dpr)
      setContainerSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
    }

    syncSize()
    let resizeObserver: ResizeObserver | null = null
    if (root && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(syncSize)
      resizeObserver.observe(root)
    }

    if (!initialViewportAppliedRef.current) {
      initialViewportAppliedRef.current = true
      if (initialViewport) {
        engine.setViewport(initialViewport, { duration: 0 })
      } else if (fitViewOnInit) {
        engine.fitView({ ...fitViewOptions, duration: 0 })
      } else {
        applyViewportToDom(engine.getViewport())
      }
    }

    onInitRef.current?.(handle)

    return () => {
      stopThemeObserver()
      motionQuery?.removeEventListener?.('change', syncReducedMotion)
      document.removeEventListener('visibilitychange', syncVisibility)
      resizeObserver?.disconnect()
      engine.dispose()
    }
    // Mount/unmount lifecycle only; dynamic props synchronize in dedicated effects above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [engine, handle])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return

    const handleWheel = (event: WheelEvent) => {
      const target = event.target
      if (
        target instanceof Element &&
        target.closest('[data-testid="graph-minimap"], [data-testid="graph-controls"]')
      ) {
        return
      }

      const isPinchOrCtrl = event.ctrlKey || event.metaKey
      if (isPinchOrCtrl && zoomOnPinch) {
        event.preventDefault()
        const rect = root.getBoundingClientRect()
        const factor = Math.exp(-event.deltaY * 0.005)
        engine.zoomAt(factor, event.clientX - rect.left, event.clientY - rect.top)
        return
      }

      if (zoomOnScroll && !panOnScroll) {
        event.preventDefault()
        const rect = root.getBoundingClientRect()
        const factor = Math.exp(-event.deltaY * 0.0025)
        engine.zoomAt(factor, event.clientX - rect.left, event.clientY - rect.top)
        return
      }

      if (panOnScroll) {
        event.preventDefault()
        engine.panBy(-event.deltaX, -event.deltaY)
      }
    }

    root.addEventListener('wheel', handleWheel, { passive: false })
    return () => root.removeEventListener('wheel', handleWheel)
  }, [engine, panOnScroll, zoomOnPinch, zoomOnScroll])

  const getLocalPoint = useCallback((clientX: number, clientY: number) => {
    const rect = rootRef.current?.getBoundingClientRect()
    return {
      x: clientX - (rect?.left ?? 0),
      y: clientY - (rect?.top ?? 0)
    }
  }, [])

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!panOnDrag || event.button !== 0) return
      const target = event.target
      if (
        target instanceof Element &&
        target.closest('[data-testid="graph-minimap"], [data-testid="graph-controls"]')
      ) {
        return
      }

      dragStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        didDrag: false
      }
    },
    [panOnDrag]
  )

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragStateRef.current
      if (drag && drag.pointerId === event.pointerId) {
        const dxFromStart = event.clientX - drag.startX
        const dyFromStart = event.clientY - drag.startY
        if (!drag.didDrag && Math.hypot(dxFromStart, dyFromStart) >= DRAG_THRESHOLD_PX) {
          drag.didDrag = true
          suppressNextClickRef.current = true
          setPointerCursor('grabbing')
          event.currentTarget.setPointerCapture?.(event.pointerId)
        }
        if (drag.didDrag) {
          engine.panBy(event.clientX - drag.lastX, event.clientY - drag.lastY)
          drag.lastX = event.clientX
          drag.lastY = event.clientY
          return
        }
      }

      const local = getLocalPoint(event.clientX, event.clientY)
      const node = engine.hitTestNode(local.x, local.y)
      engine.setHoveredNodeId(node?.id ?? null)
      if (node) {
        engine.setHoveredEdgeId(null)
        setPointerCursor('pointer')
        return
      }

      const edge = engine.hitTestEdge(local.x, local.y)
      engine.setHoveredEdgeId(edge?.id ?? null)
      setPointerCursor(edge ? 'pointer' : 'default')
    },
    [engine, getLocalPoint]
  )

  const handlePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    if (drag.didDrag) {
      event.currentTarget.releasePointerCapture?.(event.pointerId)
      setPointerCursor('default')
    }
    dragStateRef.current = null
  }, [])

  const handlePointerLeave = useCallback(() => {
    if (dragStateRef.current?.didDrag) return
    engine.setHoveredNodeId(null)
    engine.setHoveredEdgeId(null)
    setPointerCursor('default')
  }, [engine])

  const handleCanvasClick = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>) => {
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false
        return
      }
      const local = getLocalPoint(event.clientX, event.clientY)
      const node = engine.hitTestNode(local.x, local.y)
      if (node) {
        onNodeClick?.(node)
        return
      }
      const edge = engine.hitTestEdge(local.x, local.y)
      if (edge) {
        onEdgeClick?.(edge)
        return
      }
      onPaneClick?.()
    },
    [engine, getLocalPoint, onEdgeClick, onNodeClick, onPaneClick]
  )

  const handleCanvasDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>) => {
      const local = getLocalPoint(event.clientX, event.clientY)
      const node = engine.hitTestNode(local.x, local.y)
      if (node) {
        onNodeDoubleClick?.(node)
        return
      }
      if (zoomOnDoubleClick) {
        engine.zoomAt(ZOOM_BUTTON_FACTOR, local.x, local.y)
      }
    },
    [engine, getLocalPoint, onNodeDoubleClick, zoomOnDoubleClick]
  )

  const handleCanvasContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>) => {
      engine.setHoveredNodeId(null)
      const local = getLocalPoint(event.clientX, event.clientY)
      const node = engine.hitTestNode(local.x, local.y)
      if (node) {
        onNodeContextMenu?.(node, event)
      }
    },
    [engine, getLocalPoint, onNodeContextMenu]
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === '+' || event.key === '=') {
        event.preventDefault()
        handle.zoomIn()
        return
      }
      if (event.key === '-') {
        event.preventDefault()
        handle.zoomOut()
        return
      }
      if (event.key === '0') {
        event.preventDefault()
        handle.fitView(fitViewOptions)
        return
      }

      if (
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown' ||
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight'
      ) {
        const activeDomNodeId =
          document.activeElement instanceof HTMLElement ? document.activeElement.dataset.graphNodeId : undefined
        const currentId = activeDomNodeId ?? focusedNodeIdRef.current ?? focusedNodeId
        const current = (currentId ? scene.nodes.find((node) => node.id === currentId) : undefined) ?? scene.nodes[0]
        if (!current) return

        const next = findDirectionalNeighbor(scene.nodes, current, event.key)
        if (!next) return
        event.preventDefault()
        focusedNodeIdRef.current = next.id
        setFocusedNodeId(next.id)
        engine.setFocusedNodeId(next.id)
        const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(next.id) : next.id
        const proxy = proxyLayerRef.current?.querySelector<HTMLButtonElement>(`[data-graph-node-id="${escapedId}"]`)
        proxy?.focus({ preventScroll: true })
      }
    },
    [engine, fitViewOptions, focusedNodeId, handle, scene.nodes]
  )

  const visibleProxyNodes = useMemo(() => {
    const visible =
      containerSize.width > 0 && containerSize.height > 0 ? engine.getVisibleNodes(120, settledViewport) : scene.nodes
    if (visible.length <= MAX_VISIBLE_PROXY_NODES) return visible

    const pinned = new Map<string, GraphNode<TNode>>()
    for (const node of visible) {
      if (node.selected || node.id === focusedNodeId || node.id === hoveredNode?.id) {
        pinned.set(node.id, node)
      }
    }
    for (const node of visible) {
      if (pinned.size >= MAX_VISIBLE_PROXY_NODES) break
      if (!pinned.has(node.id)) pinned.set(node.id, node)
    }
    return [...pinned.values()]
  }, [containerSize.height, containerSize.width, engine, focusedNodeId, hoveredNode?.id, scene.nodes, settledViewport])

  const activeRovingId =
    (focusedNodeId && visibleProxyNodes.some((node) => node.id === focusedNodeId) ? focusedNodeId : null) ??
    visibleProxyNodes.find((node) => node.selected)?.id ??
    visibleProxyNodes[0]?.id ??
    null

  const handleMiniMapCenter = useCallback(
    (worldX: number, worldY: number) => {
      const current = engine.getViewport()
      const size = engine.getContainerSize()
      engine.setViewport(
        {
          x: size.width / 2 - worldX * current.zoom,
          y: size.height / 2 - worldY * current.zoom,
          zoom: current.zoom
        },
        { duration: 0 }
      )
    },
    [engine]
  )

  const handleMiniMapWheelZoom = useCallback(
    (deltaY: number) => {
      const factor = Math.exp(-deltaY * 0.0025)
      engine.zoomByCenter(factor, { duration: 0 })
    },
    [engine]
  )

  const showControls = controls !== false && controls.visible !== false
  const showMiniMap = minimap !== false && minimap.visible !== false
  const liveViewport = engine.getViewport()

  return (
    <div
      ref={rootRef}
      className={cn('relative size-full overflow-hidden bg-background select-none', className)}
      data-testid={testId}
      data-viewport-x={liveViewport.x}
      data-viewport-y={liveViewport.y}
      data-viewport-zoom={liveViewport.zoom}
      role="region"
      aria-label={ariaLabel ?? t('graph.canvas.region_label', { defaultValue: 'Interactive graph' })}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onPointerLeave={handlePointerLeave}
      onKeyDown={handleKeyDown}>
      <canvas
        ref={canvasRef}
        data-graph-pane="true"
        className={cn(
          'block size-full',
          pointerCursor === 'grabbing'
            ? 'cursor-grabbing'
            : pointerCursor === 'pointer'
              ? 'cursor-pointer'
              : panOnDrag
                ? 'cursor-grab'
                : 'cursor-default'
        )}
        onClick={handleCanvasClick}
        onDoubleClick={handleCanvasDoubleClick}
        onContextMenu={handleCanvasContextMenu}
      />

      <div
        ref={proxyLayerRef}
        className="pointer-events-none absolute top-0 left-0 origin-top-left will-change-transform"
        style={{
          transform: `translate3d(${liveViewport.x}px, ${liveViewport.y}px, 0) scale(${liveViewport.zoom})`
        }}>
        {visibleProxyNodes.map((node) => (
          <button
            key={node.id}
            type="button"
            tabIndex={node.id === activeRovingId ? 0 : -1}
            aria-label={node.ariaLabel ?? node.id}
            data-graph-node-id={node.id}
            {...node.dataAttributes}
            className="pointer-events-auto absolute rounded-md border-0 bg-transparent p-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            style={{
              left: node.x,
              top: node.y,
              width: node.width,
              height: node.height
            }}
            onFocus={() => {
              focusedNodeIdRef.current = node.id
              setFocusedNodeId(node.id)
              engine.setFocusedNodeId(node.id)
            }}
            onBlur={() => {
              if (focusedNodeIdRef.current === node.id) focusedNodeIdRef.current = null
              setFocusedNodeId((prev) => (prev === node.id ? null : prev))
              engine.setFocusedNodeId(null)
            }}
            onMouseEnter={() => engine.setHoveredNodeId(node.id)}
            onMouseLeave={() => engine.setHoveredNodeId(null)}
            onClick={(event) => {
              event.stopPropagation()
              if (suppressNextClickRef.current) {
                suppressNextClickRef.current = false
                return
              }
              onNodeClick?.(node)
            }}
            onDoubleClick={(event) => {
              event.stopPropagation()
              onNodeDoubleClick?.(node)
            }}
            onContextMenu={(event) => {
              engine.setHoveredNodeId(null)
              onNodeContextMenu?.(node, event)
            }}
          />
        ))}
      </div>

      {renderNodeOverlay?.({
        hoveredNode,
        getNodeScreenRect: handle.getNodeScreenRect
      })}

      {children}

      {showMiniMap && (
        <GraphMiniMap
          className={minimap.className}
          containerHeight={containerSize.height}
          containerWidth={containerSize.width}
          getNodeColor={minimap.getNodeColor}
          nodes={scene.nodes}
          onCenterWorldPoint={handleMiniMapCenter}
          onWheelZoom={minimap.zoomable === false ? undefined : handleMiniMapWheelZoom}
          pannable={minimap.pannable}
          theme={theme}
          viewport={settledViewport}
          zoomable={minimap.zoomable}
        />
      )}

      {showControls && (
        <GraphControls
          className={controls.className}
          onFitView={() => handle.fitView(controls.fitViewOptions ?? fitViewOptions)}
          onZoomIn={() => handle.zoomIn()}
          onZoomOut={() => handle.zoomOut()}
        />
      )}
    </div>
  )
}
