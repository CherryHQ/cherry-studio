import type { MessageRole, MessageStatus } from '@shared/data/types/message'

export const TOPIC_MESSAGE_FLOW_NODE_TYPE = 'topicMessage'

export type TopicMessageFlowEdgeState = 'active' | 'default' | 'inactive' | 'sibling'

export interface TopicMessageFlowNodeData extends Record<string, unknown> {
  messageId: string
  role: MessageRole
  isContextBoundary?: boolean
  status: MessageStatus
  preview: string
  modelId?: string | null
  createdAt: string
  isActive: boolean
  isOnActivePath: boolean
  isInactiveBranch: boolean
  isAwaitingInput?: boolean
  siblingsGroupId?: number
}

export interface TopicMessageFlowEdgeData extends Record<string, unknown> {
  isActivePath: boolean
  isSiblingBranch: boolean
  isInactiveBranch: boolean
  state?: TopicMessageFlowEdgeState
}

export interface TopicMessageFlowGraphNode {
  id: string
  parentId: string | null
  data: TopicMessageFlowNodeData
}

export interface TopicMessageFlowGraphEdge {
  id: string
  source: string
  target: string
  data: TopicMessageFlowEdgeData
}

export interface TopicMessageFlowStats {
  nodeCount: number
  branchCount: number
  activePathLength: number
}

export interface TopicMessageFlowGraph {
  nodes: TopicMessageFlowGraphNode[]
  edges: TopicMessageFlowGraphEdge[]
  activeNodeId: string | null
  stats: TopicMessageFlowStats
}

export interface TopicMessageFlowNodeModel {
  id: string
  type: typeof TOPIC_MESSAGE_FLOW_NODE_TYPE
  position: { x: number; y: number }
  width?: number
  height?: number
  measured?: { width?: number; height?: number }
  selected?: boolean
  data: TopicMessageFlowNodeData
}

export interface TopicMessageFlowEdgeStyle {
  stroke?: string
  strokeWidth?: number
  strokeDasharray?: string
  opacity?: number
}

export interface TopicMessageFlowEdgeModel {
  id: string
  source: string
  target: string
  type?: 'smoothstep'
  animated?: boolean
  selectable?: boolean
  interactionWidth?: number
  markerEnd?: {
    color: string
    width: number
    height: number
  }
  style?: TopicMessageFlowEdgeStyle
  data?: TopicMessageFlowEdgeData
}

export interface TopicMessageFlowLayout {
  nodes: TopicMessageFlowNodeModel[]
  edges: TopicMessageFlowEdgeModel[]
  activeNodeId: string | null
  stats: TopicMessageFlowStats
}
