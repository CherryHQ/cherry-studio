import { graphlib, layout, type OrderConstraint } from '@dagrejs/dagre'

import type { MessageStatus } from '@shared/data/types/message'

import type {
  TopicMessageFlowEdgeModel,
  TopicMessageFlowEdgeState,
  TopicMessageFlowGraph,
  TopicMessageFlowGraphEdge,
  TopicMessageFlowLayout,
  TopicMessageFlowNodeModel
} from './types'
import { TOPIC_MESSAGE_FLOW_NODE_TYPE } from './types'

export const TOPIC_MESSAGE_FLOW_NODE_SIZE = {
  width: 220,
  height: 112
} as const

// This reviewed visualization color belongs to the message-flow graph rather
// than the shared readable-content hierarchy.
export const TOPIC_MESSAGE_FLOW_INACTIVE_EDGE_COLOR = 'oklch(0.71 0.02 261)'

const GRAPH_SPACING = {
  nodesep: 56,
  ranksep: 96,
  edgesep: 24,
  marginx: 24,
  marginy: 24
} as const

const EDGE_COLORS: Record<TopicMessageFlowEdgeState, string> = {
  active: 'var(--success)',
  default: 'var(--border)',
  inactive: TOPIC_MESSAGE_FLOW_INACTIVE_EDGE_COLOR,
  sibling: 'var(--border)'
}

const MAX_TOPOLOGY_CACHE_ENTRIES = 12
const topologyPositionCache = new Map<string, ReadonlyMap<string, { readonly x: number; readonly y: number }>>()

export function clearTopicMessageFlowLayoutCache(): void {
  topologyPositionCache.clear()
}

function buildTopologyKey(
  orderedNodes: readonly TopicMessageFlowGraph['nodes'][number][],
  visibleEdges: readonly TopicMessageFlowGraphEdge[]
): string {
  const nodePart = orderedNodes.map((node) => `${node.id}:${node.parentId ?? ''}`).join('\x1f')
  const edgePart = visibleEdges.map((edge) => `${edge.source}>${edge.target}`).join('\x1f')
  return `${nodePart}\x1e${edgePart}`
}

function computePositions(
  orderedNodes: TopicMessageFlowGraph['nodes'],
  visibleEdges: TopicMessageFlowGraphEdge[]
): ReadonlyMap<string, { readonly x: number; readonly y: number }> {
  const topologyKey = buildTopologyKey(orderedNodes, visibleEdges)
  const cached = topologyPositionCache.get(topologyKey)
  if (cached) {
    // Refresh insertion order for LRU retention.
    topologyPositionCache.delete(topologyKey)
    topologyPositionCache.set(topologyKey, cached)
    return cached
  }

  const orderConstraints = buildSiblingOrderConstraints(orderedNodes)
  const dagreGraph = new graphlib.Graph()
    .setGraph({
      rankdir: 'TB',
      ...GRAPH_SPACING
    })
    .setDefaultEdgeLabel(() => ({}))

  for (const node of orderedNodes) {
    dagreGraph.setNode(node.id, { ...TOPIC_MESSAGE_FLOW_NODE_SIZE })
  }

  for (const edge of visibleEdges) {
    dagreGraph.setEdge(edge.source, edge.target)
  }

  layout(dagreGraph, { constraints: orderConstraints })

  const positions = new Map<string, { readonly x: number; readonly y: number }>()
  for (const node of orderedNodes) {
    const positioned = dagreGraph.node(node.id)
    positions.set(node.id, {
      x: positioned.x - TOPIC_MESSAGE_FLOW_NODE_SIZE.width / 2,
      y: positioned.y - TOPIC_MESSAGE_FLOW_NODE_SIZE.height / 2
    })
  }

  if (topologyPositionCache.size >= MAX_TOPOLOGY_CACHE_ENTRIES) {
    const oldestKey = topologyPositionCache.keys().next().value
    if (oldestKey !== undefined) topologyPositionCache.delete(oldestKey)
  }
  topologyPositionCache.set(topologyKey, positions)
  return positions
}

export function layoutTopicMessageFlowGraph(graph: TopicMessageFlowGraph): TopicMessageFlowLayout {
  const depthById = getDepthById(graph)
  const orderedNodes = [...graph.nodes].sort((a, b) => compareGraphNodes(a, b, depthById))
  const nodeOrder = new Map(orderedNodes.map((node, index) => [node.id, index]))
  const visibleEdges = getVisibleEdges({ ...graph, nodes: orderedNodes }).sort((a, b) =>
    compareGraphEdges(a, b, nodeOrder)
  )
  if (orderedNodes.length === 0) {
    return {
      nodes: [],
      edges: [],
      activeNodeId: graph.activeNodeId,
      stats: graph.stats
    }
  }

  const positions = computePositions(orderedNodes, visibleEdges)
  const statusByNodeId = new Map<string, MessageStatus>(orderedNodes.map((node) => [node.id, node.data.status]))

  const nodes = orderedNodes.map((node): TopicMessageFlowNodeModel => {
    const pos = positions.get(node.id) ?? { x: 0, y: 0 }
    return toFlowNode(node, { x: pos.x, y: pos.y })
  })

  return {
    nodes,
    edges: visibleEdges.map((edge) => toFlowEdge(edge, statusByNodeId)),
    activeNodeId: graph.activeNodeId,
    stats: graph.stats
  }
}

function toFlowNode(
  node: TopicMessageFlowGraph['nodes'][number],
  position: TopicMessageFlowNodeModel['position']
): TopicMessageFlowNodeModel {
  return {
    id: node.id,
    type: TOPIC_MESSAGE_FLOW_NODE_TYPE,
    position,
    data: { ...node.data },
    width: TOPIC_MESSAGE_FLOW_NODE_SIZE.width,
    height: TOPIC_MESSAGE_FLOW_NODE_SIZE.height
  }
}

function toFlowEdge(
  edge: TopicMessageFlowGraphEdge,
  statusByNodeId: ReadonlyMap<string, MessageStatus>
): TopicMessageFlowEdgeModel {
  const state = getEdgeState(edge)
  const color = EDGE_COLORS[state]
  const isActivelyStreaming =
    state === 'active' &&
    (statusByNodeId.get(edge.source) === 'pending' || statusByNodeId.get(edge.target) === 'pending')

  return {
    id: edge.id,
    type: 'smoothstep',
    source: edge.source,
    target: edge.target,
    data: {
      ...edge.data,
      state
    },
    animated: isActivelyStreaming,
    selectable: false,
    interactionWidth: state === 'active' ? 20 : 12,
    markerEnd: {
      color,
      width: 16,
      height: 16
    },
    style: {
      stroke: color,
      strokeWidth: state === 'active' ? 2.25 : 1.5,
      strokeDasharray: state === 'active' || state === 'sibling' || state === 'inactive' ? '4 4' : undefined,
      opacity: 1
    }
  }
}

function getDepthById(graph: TopicMessageFlowGraph): Map<string, number> {
  const parentById = new Map(graph.nodes.map((node) => [node.id, node.parentId]))
  const depthById = new Map<string, number>()

  const getDepth = (id: string): number => {
    if (depthById.has(id)) return depthById.get(id)!

    const parentId = parentById.get(id)
    if (!parentId || !parentById.has(parentId)) {
      depthById.set(id, 0)
      return 0
    }

    const depth = getDepth(parentId) + 1
    depthById.set(id, depth)
    return depth
  }

  for (const node of graph.nodes) {
    getDepth(node.id)
  }

  return depthById
}

function compareGraphNodes(
  a: TopicMessageFlowGraph['nodes'][number],
  b: TopicMessageFlowGraph['nodes'][number],
  depthById: Map<string, number>
) {
  const depth = (depthById.get(a.id) ?? 0) - (depthById.get(b.id) ?? 0)
  if (depth !== 0) return depth

  const createdAt = Date.parse(a.data.createdAt) - Date.parse(b.data.createdAt)
  if (createdAt !== 0) return createdAt

  return a.id.localeCompare(b.id)
}

function buildSiblingOrderConstraints(orderedNodes: TopicMessageFlowGraph['nodes']): OrderConstraint[] {
  const constraints: OrderConstraint[] = []
  const nodesByParent = new Map<string, TopicMessageFlowGraph['nodes']>()

  for (const node of orderedNodes) {
    const parentKey = node.parentId ?? '__root__'
    const siblings = nodesByParent.get(parentKey)
    if (siblings) {
      siblings.push(node)
    } else {
      nodesByParent.set(parentKey, [node])
    }
  }

  for (const siblings of nodesByParent.values()) {
    for (let i = 1; i < siblings.length; i++) {
      constraints.push({ left: siblings[i - 1].id, right: siblings[i].id })
    }
  }

  return constraints
}

function compareGraphEdges(a: TopicMessageFlowGraphEdge, b: TopicMessageFlowGraphEdge, nodeOrder: Map<string, number>) {
  const source = (nodeOrder.get(a.source) ?? 0) - (nodeOrder.get(b.source) ?? 0)
  if (source !== 0) return source

  const target = (nodeOrder.get(a.target) ?? 0) - (nodeOrder.get(b.target) ?? 0)
  if (target !== 0) return target

  return a.id.localeCompare(b.id)
}

function getVisibleEdges(graph: TopicMessageFlowGraph): TopicMessageFlowGraphEdge[] {
  const nodeIds = new Set(graph.nodes.map((node) => node.id))

  return graph.edges.filter((edge) => nodeIds.has(edge.source) && nodeIds.has(edge.target))
}

function getEdgeState(edge: TopicMessageFlowGraphEdge): TopicMessageFlowEdgeState {
  if (edge.data.isActivePath) return 'active'
  if (edge.data.isInactiveBranch) return 'inactive'
  if (edge.data.isSiblingBranch) return 'sibling'
  return 'default'
}
