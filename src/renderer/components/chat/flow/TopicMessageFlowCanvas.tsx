import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  GraphCanvas,
  type GraphCanvasHandle,
  type GraphEdge,
  type GraphNode,
  type GraphNodePaintContext,
  type GraphScene,
  type GraphThemePalette,
  type GraphViewport
} from '@renderer/components/graphCanvas'
import { cn } from '@renderer/utils/style'

import { TOPIC_MESSAGE_FLOW_INACTIVE_EDGE_COLOR, TOPIC_MESSAGE_FLOW_NODE_SIZE } from './topicMessageFlowLayout'
import TopicMessageFlowLegend from './TopicMessageFlowLegend'
import { TopicMessageFlowHoverPopover } from './TopicMessageFlowNode'
import { formatNodeTime, getRoleLabel, getStatusLabel, paintTopicMessageFlowNode } from './topicMessageFlowPresentation'
import type {
  TopicMessageFlowEdgeData,
  TopicMessageFlowEdgeModel,
  TopicMessageFlowLayout,
  TopicMessageFlowNodeData,
  TopicMessageFlowNodeModel
} from './types'

interface TopicMessageFlowCanvasProps {
  graph: TopicMessageFlowLayout
  onNodeSelect: (messageId: string) => void
  onNodeContextMenu?: (messageId: string) => void
  className?: string
  focusKey?: string | number
  focusReady?: boolean
  layoutReady?: boolean
}

const rootFocusViewport: GraphViewport = { x: 0, y: 0, zoom: 0.85 }
const ROOT_TOP_OFFSET = 64
const rootFocusOptions = { duration: 0 } as const

function getMiniMapNodeColor(node: GraphNode<TopicMessageFlowNodeData>, theme: GraphThemePalette): string {
  const data = node.data
  if (data.isContextBoundary) return theme.muted
  if (data.role === 'user') return theme.success
  if (data.role === 'assistant') return theme.info
  return theme.muted
}

function parseDashArray(raw?: string): readonly number[] | undefined {
  if (!raw) return undefined
  const values = raw
    .trim()
    .split(/[\s,]+/u)
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0)
  return values.length > 0 ? values : undefined
}

function getRootFocusNode(nodes: readonly TopicMessageFlowNodeModel[]): TopicMessageFlowNodeModel | null {
  return nodes.reduce<TopicMessageFlowNodeModel | null>((rootNode, node) => {
    if (!rootNode) return node
    if (node.position.y !== rootNode.position.y) return node.position.y < rootNode.position.y ? node : rootNode
    if (node.data.isOnActivePath !== rootNode.data.isOnActivePath) return node.data.isOnActivePath ? node : rootNode
    return node.position.x < rootNode.position.x ? node : rootNode
  }, null)
}

function getNodeCenter(node: TopicMessageFlowNodeModel) {
  const width = node.width ?? node.measured?.width ?? TOPIC_MESSAGE_FLOW_NODE_SIZE.width
  const height = node.height ?? node.measured?.height ?? TOPIC_MESSAGE_FLOW_NODE_SIZE.height

  return {
    x: node.position.x + width / 2,
    y: node.position.y + height / 2
  }
}

function getRootFocusViewport(containerWidth: number, centerX: number, positionY: number): GraphViewport {
  const zoom = rootFocusViewport.zoom
  return {
    x: containerWidth / 2 - centerX * zoom,
    y: ROOT_TOP_OFFSET - positionY * zoom,
    zoom
  }
}

function toGraphEdge(edge: TopicMessageFlowEdgeModel): GraphEdge<TopicMessageFlowEdgeData> {
  const data = edge.data ?? {
    isActivePath: false,
    isSiblingBranch: false,
    isInactiveBranch: false
  }
  const stroke =
    edge.style?.stroke ??
    (data.isActivePath
      ? 'var(--success)'
      : data.isInactiveBranch
        ? TOPIC_MESSAGE_FLOW_INACTIVE_EDGE_COLOR
        : 'var(--border)')
  const strokeWidth = edge.style?.strokeWidth ?? (data.isActivePath ? 2.25 : 1.5)
  const dashArray =
    parseDashArray(edge.style?.strokeDasharray) ??
    (data.isActivePath || data.isSiblingBranch || data.isInactiveBranch ? [4, 4] : undefined)

  return {
    id: edge.id,
    source: edge.source,
    target: edge.target,
    kind: edge.type ?? 'smoothstep',
    animated: edge.animated ?? false,
    selectable: false,
    interactionWidth: edge.interactionWidth,
    markerEnd: edge.markerEnd
      ? { color: edge.markerEnd.color, size: edge.markerEnd.width }
      : { color: stroke, size: 16 },
    style: {
      stroke,
      strokeWidth,
      dashArray,
      opacity: edge.style?.opacity ?? 1
    },
    data
  }
}

const TopicMessageFlowCanvas = ({
  className,
  graph,
  onNodeContextMenu,
  onNodeSelect,
  focusKey,
  focusReady = true,
  layoutReady = true
}: TopicMessageFlowCanvasProps) => {
  const { t } = useTranslation()
  const containerRef = useRef<HTMLDivElement>(null)
  const hasNodes = graph.nodes.length > 0
  const canvasHandleRef = useRef<GraphCanvasHandle | null>(null)
  const readyViewportRef = useRef<GraphViewport | null>(null)
  const appliedViewportRef = useRef<GraphViewport | null>(null)

  const normalizedNodes = useMemo(
    (): TopicMessageFlowNodeModel[] =>
      graph.nodes.map((node) => ({
        ...node,
        data: {
          ...node.data,
          isActive: node.data.isActive || node.data.messageId === graph.activeNodeId
        }
      })),
    [graph.activeNodeId, graph.nodes]
  )

  const scene = useMemo<GraphScene<TopicMessageFlowNodeData, TopicMessageFlowEdgeData>>(() => {
    const nodes: GraphNode<TopicMessageFlowNodeData>[] = normalizedNodes.map((node) => {
      const width = node.width ?? node.measured?.width ?? TOPIC_MESSAGE_FLOW_NODE_SIZE.width
      const height = node.height ?? node.measured?.height ?? TOPIC_MESSAGE_FLOW_NODE_SIZE.height
      const roleLabel = getRoleLabel(t, node.data.role, node.data.isContextBoundary)
      const statusLabel = getStatusLabel(t, node.data.status, node.data.isAwaitingInput)
      const timeLabel = formatNodeTime(node.data.createdAt)
      const preview = node.data.isContextBoundary ? t('chat.message.new.context') : node.data.preview || '-'

      return {
        id: node.id,
        x: node.position.x,
        y: node.position.y,
        width,
        height,
        selected: node.selected,
        ariaLabel: `${roleLabel}: ${preview} (${statusLabel}, ${timeLabel})`,
        dataAttributes: {
          'data-id': node.id,
          'data-message-id': node.data.messageId,
          'data-active': node.data.isActive ? 'true' : 'false',
          'data-on-active-path': node.data.isOnActivePath ? 'true' : 'false'
        },
        data: node.data
      }
    })

    return {
      nodes,
      edges: graph.edges.map(toGraphEdge)
    }
  }, [graph.edges, normalizedNodes, t])

  const drawNode = useCallback(
    (node: GraphNode<TopicMessageFlowNodeData>, context: GraphNodePaintContext) => {
      paintTopicMessageFlowNode(node, context, t)
    },
    [t]
  )

  const handleNodeClick = useCallback(
    (node: GraphNode<TopicMessageFlowNodeData>) => {
      onNodeSelect(node.data.messageId)
    },
    [onNodeSelect]
  )

  const handleNodeContextMenu = useCallback(
    (node: GraphNode<TopicMessageFlowNodeData>) => {
      onNodeContextMenu?.(node.data.messageId)
    },
    [onNodeContextMenu]
  )

  const rootFocusTarget = useMemo(() => {
    const activeNode = graph.activeNodeId ? normalizedNodes.find((node) => node.id === graph.activeNodeId) : undefined
    const rootNode = activeNode ?? getRootFocusNode(normalizedNodes)
    if (!rootNode) return null

    const center = getNodeCenter(rootNode)
    return {
      key: `${rootNode.id}:${rootNode.position.x}:${rootNode.position.y}`,
      centerX: center.x,
      centerY: center.y,
      isActive: Boolean(activeNode),
      positionY: rootNode.position.y
    }
  }, [graph.activeNodeId, normalizedNodes])

  const rootFocusKey = rootFocusTarget?.key
  const rootFocusCenterX = rootFocusTarget?.centerX
  const rootFocusPositionY = rootFocusTarget?.positionY
  const rootFocusCenterY = rootFocusTarget?.centerY
  const focusActive = rootFocusTarget?.isActive
  const focusSignature =
    focusReady === true && rootFocusKey ? `${focusKey ?? 'initial'}:${graph.activeNodeId ?? 'root'}` : null
  const [readyViewport, setReadyViewport] = useState<GraphViewport | null>(null)
  readyViewportRef.current = readyViewport
  const initialViewportSignatureRef = useRef<string | null>(null)

  useEffect(() => {
    if (
      focusReady !== true ||
      !layoutReady ||
      !focusSignature ||
      rootFocusCenterX === undefined ||
      rootFocusCenterY === undefined ||
      rootFocusPositionY === undefined
    ) {
      return
    }
    if (initialViewportSignatureRef.current === focusSignature) return

    let frame = 0
    let cancelled = false

    const measure = () => {
      if (cancelled) return
      const containerWidth = containerRef.current?.clientWidth ?? 0
      const containerHeight = containerRef.current?.clientHeight ?? 0
      if (containerWidth <= 0 || containerHeight <= 0) {
        frame = window.requestAnimationFrame(measure)
        return
      }

      initialViewportSignatureRef.current = focusSignature
      setReadyViewport(
        focusActive
          ? {
              x: containerWidth / 2 - rootFocusCenterX * rootFocusViewport.zoom,
              y: containerHeight / 2 - rootFocusCenterY * rootFocusViewport.zoom,
              zoom: rootFocusViewport.zoom
            }
          : getRootFocusViewport(containerWidth, rootFocusCenterX, rootFocusPositionY)
      )
    }

    frame = window.requestAnimationFrame(measure)

    return () => {
      cancelled = true
      window.cancelAnimationFrame(frame)
    }
  }, [focusSignature, focusReady, layoutReady, rootFocusCenterX, rootFocusCenterY, rootFocusPositionY, focusActive])

  const handleCanvasInit = useCallback((handle: GraphCanvasHandle) => {
    canvasHandleRef.current = handle
    const pending = readyViewportRef.current
    if (pending && appliedViewportRef.current !== pending) {
      appliedViewportRef.current = pending
      handle.setViewport(pending, rootFocusOptions)
    }
  }, [])

  useEffect(() => {
    if (!canvasHandleRef.current || !readyViewport || appliedViewportRef.current === readyViewport) return

    appliedViewportRef.current = readyViewport
    canvasHandleRef.current.setViewport(readyViewport, rootFocusOptions)
  }, [readyViewport])

  const minimapConfig = useMemo(
    () => ({
      visible: true,
      getNodeColor: getMiniMapNodeColor,
      pannable: true,
      zoomable: true
    }),
    []
  )

  const controlsConfig = useMemo(() => ({ visible: true }), [])

  const renderNodeOverlay = useCallback(
    ({
      hoveredNode,
      getNodeScreenRect
    }: {
      readonly hoveredNode: GraphNode<TopicMessageFlowNodeData> | null
      readonly getNodeScreenRect: (nodeId: string) => DOMRect | null
    }) => (
      <TopicMessageFlowHoverPopover
        anchorRect={hoveredNode ? getNodeScreenRect(hoveredNode.id) : null}
        hoveredNode={hoveredNode?.data ?? null}
      />
    ),
    []
  )

  if (!hasNodes) {
    return (
      <div
        className={cn(
          'relative flex h-full min-h-[320px] items-center justify-center rounded-md border border-border bg-muted/20 text-sm text-foreground-tertiary',
          className
        )}
        data-testid="topic-message-flow-empty">
        {t('common.no_results')}
      </div>
    )
  }

  return (
    <div
      ref={containerRef}
      className={cn(
        'relative h-full min-h-[320px] overflow-hidden rounded-md border border-border bg-background',
        className
      )}>
      {layoutReady && readyViewport && (
        <GraphCanvas<TopicMessageFlowNodeData, TopicMessageFlowEdgeData>
          ariaLabel={t('chat.message.flow.title')}
          controls={controlsConfig}
          drawNode={drawNode}
          initialViewport={readyViewport}
          maxZoom={1.4}
          minZoom={0.08}
          minimap={minimapConfig}
          onInit={handleCanvasInit}
          onNodeClick={handleNodeClick}
          onNodeContextMenu={handleNodeContextMenu}
          panOnDrag
          panOnScroll
          renderNodeOverlay={renderNodeOverlay}
          scene={scene}
          testId="topic-message-flow-canvas"
          zoomOnDoubleClick={false}
          zoomOnPinch
          zoomOnScroll={false}>
          <TopicMessageFlowLegend />
        </GraphCanvas>
      )}
    </div>
  )
}

export default TopicMessageFlowCanvas
