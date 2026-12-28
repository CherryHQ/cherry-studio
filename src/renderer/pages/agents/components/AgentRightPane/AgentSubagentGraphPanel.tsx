import '@renderer/assets/styles/vendor/xyflow.css'
import {
  Controls,
  type EdgeMouseHandler,
  MiniMap,
  type NodeMouseHandler,
  type NodeTypes,
  PanOnScrollMode,
  ReactFlow,
  type ReactFlowInstance,
  type ReactFlowProps
} from '@xyflow/react'
import { ArrowRight, ArrowUpRight, GitBranch, MessageSquare, Network, Scan, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { SubagentAvatar } from '@renderer/components/Avatar/SubagentAvatar'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { CherryUIMessage } from '@shared/data/types/message'

import type { AgentRunTask, AgentToolFlowOpenInput } from './agentRightPaneProjection'
import { TaskStatusIcon } from './AgentSessionDetailsSections'
import AgentSubagentGraphNode from './AgentSubagentGraphNode'
import {
  buildSubagentGraphLayout,
  SUBAGENT_GRAPH_NODE_TYPE,
  type SubagentGraphEdgeModel,
  type SubagentGraphFilter,
  type SubagentGraphMessageItem,
  type SubagentGraphNodeModel
} from './agentSubagentGraphProjection'

export interface AgentSubagentGraphPanelProps {
  readonly messages: readonly CherryUIMessage[]
  readonly partsByMessageId: MessagePartRows
  readonly runTasks: readonly AgentRunTask[]
  readonly rootLabel: string
  readonly onOpenFlow?: (input: AgentToolFlowOpenInput) => void
}

const nodeTypes = {
  [SUBAGENT_GRAPH_NODE_TYPE]: AgentSubagentGraphNode
} satisfies NodeTypes

const proOptions: ReactFlowProps<SubagentGraphNodeModel, SubagentGraphEdgeModel>['proOptions'] = {
  hideAttribution: true
}

function getMiniMapNodeColor(node: SubagentGraphNodeModel): string {
  if (node.data.isRoot) return 'var(--primary)'
  switch (node.data.status) {
    case 'in_progress':
    case 'pending':
      return 'var(--primary)'
    case 'completed':
      return 'var(--success)'
    case 'error':
      return 'var(--error)'
    default:
      return 'var(--muted)'
  }
}

function MessageLogList({ messages }: { readonly messages: readonly SubagentGraphMessageItem[] }) {
  return (
    <div className="divide-y divide-border-subtle">
      {messages.map((item) => (
        <div key={item.id} className="space-y-0.5 py-1.5 first:pt-0 last:pb-0">
          <div className="flex items-center gap-1 text-[11px] text-muted-foreground">
            <span className="truncate font-medium text-foreground">{item.senderLabel}</span>
            <ArrowRight className="size-3 shrink-0 text-foreground-tertiary" aria-hidden="true" />
            <span className="truncate font-medium text-foreground">{item.recipientLabel}</span>
          </div>
          <p className="line-clamp-3 text-xs leading-4 wrap-break-word whitespace-pre-wrap text-muted-foreground">
            {item.text}
          </p>
        </div>
      ))}
    </div>
  )
}

export default function AgentSubagentGraphPanel({
  messages,
  partsByMessageId,
  runTasks,
  rootLabel,
  onOpenFlow
}: AgentSubagentGraphPanelProps) {
  const { t } = useTranslation()
  const [filter, setFilter] = useState<SubagentGraphFilter>('all')
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null)
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
  const [flowInstance, setFlowInstance] = useState<ReactFlowInstance<
    SubagentGraphNodeModel,
    SubagentGraphEdgeModel
  > | null>(null)

  const layout = useMemo(
    () =>
      buildSubagentGraphLayout({
        messages,
        partsByMessageId,
        runTasks,
        rootLabel,
        filter
      }),
    [messages, partsByMessageId, runTasks, rootLabel, filter]
  )

  const effectiveSelectedNode = useMemo(
    () => (selectedNodeId ? (layout.nodes.find((node) => node.id === selectedNodeId) ?? null) : null),
    [layout.nodes, selectedNodeId]
  )
  const effectiveSelectedEdge = useMemo(
    () => (selectedEdgeId ? (layout.edges.find((edge) => edge.id === selectedEdgeId) ?? null) : null),
    [layout.edges, selectedEdgeId]
  )

  const styledNodes = useMemo(
    () =>
      layout.nodes.map((node) => ({
        ...node,
        selected: node.id === effectiveSelectedNode?.id
      })),
    [layout.nodes, effectiveSelectedNode?.id]
  )

  const styledEdges = useMemo(() => {
    const activeNodeId = effectiveSelectedNode?.id
    const activeEdgeId = effectiveSelectedEdge?.id
    return layout.edges.map((edge) => {
      const isMessageEdge = edge.data?.kind === 'message'
      const isPeer = Boolean(edge.data?.isPeer)
      const connectedToSelectedNode = Boolean(
        activeNodeId && (edge.source === activeNodeId || edge.target === activeNodeId)
      )
      const isSelectedEdge = edge.id === activeEdgeId
      const dimmed = Boolean((activeNodeId && !connectedToSelectedNode) || (activeEdgeId && !isSelectedEdge))
      const baseColor = isMessageEdge
        ? isPeer
          ? 'var(--info)'
          : 'var(--muted-foreground)'
        : edge.data?.active
          ? 'var(--primary)'
          : 'var(--border-strong)'

      return {
        ...edge,
        selected: isSelectedEdge,
        style: {
          stroke: isSelectedEdge || connectedToSelectedNode ? (isPeer ? 'var(--info)' : 'var(--primary)') : baseColor,
          strokeWidth: isSelectedEdge || connectedToSelectedNode ? 2.2 : isMessageEdge ? 1.5 : 1.75,
          strokeDasharray: isMessageEdge ? '4 3' : undefined,
          opacity: dimmed ? 0.28 : 1
        },
        ...(edge.label
          ? {
              labelStyle: {
                fill: 'var(--foreground)',
                fontSize: 11,
                fontWeight: 500
              },
              labelBgStyle: {
                fill: 'var(--card)',
                stroke: 'var(--border)',
                strokeWidth: 1
              },
              labelBgPadding: [4, 2] as [number, number],
              labelBgBorderRadius: 6
            }
          : {})
      }
    })
  }, [layout.edges, effectiveSelectedEdge?.id, effectiveSelectedNode?.id])

  const fitGraph = useCallback(() => {
    void flowInstance?.fitView({ padding: 0.2, duration: 150, maxZoom: 1.15 })
  }, [flowInstance])

  useEffect(() => {
    if (!flowInstance || layout.nodes.length === 0) return
    const frame = requestAnimationFrame(() => {
      void flowInstance.fitView({ padding: 0.2, duration: 0, maxZoom: 1.15 })
    })
    return () => cancelAnimationFrame(frame)
  }, [flowInstance, layout.nodes.length, filter])

  const openWorkerFlow = useCallback(
    (node: SubagentGraphNodeModel) => {
      if (!onOpenFlow || node.data.isRoot || !node.data.toolCallId) return
      onOpenFlow({
        toolCallId: node.data.toolCallId,
        title: node.data.label,
        flowKind: 'subagent',
        ...(node.data.agentId ? { agentId: node.data.agentId } : {}),
        ...(node.data.role ? { role: node.data.role } : {})
      })
    },
    [onOpenFlow]
  )

  const handleNodeClick = useCallback<NodeMouseHandler<SubagentGraphNodeModel>>((_event, node) => {
    setSelectedEdgeId(null)
    setSelectedNodeId((prev) => (prev === node.id ? null : node.id))
  }, [])

  const handleNodeDoubleClick = useCallback<NodeMouseHandler<SubagentGraphNodeModel>>(
    (_event, node) => {
      openWorkerFlow(node)
    },
    [openWorkerFlow]
  )

  const handleEdgeClick = useCallback<EdgeMouseHandler<SubagentGraphEdgeModel>>((_event, edge) => {
    setSelectedNodeId(null)
    setSelectedEdgeId((prev) => (prev === edge.id ? null : edge.id))
  }, [])

  const handlePaneClick = useCallback(() => {
    setSelectedNodeId(null)
    setSelectedEdgeId(null)
  }, [])

  const selectedNodeMessages = effectiveSelectedNode
    ? (layout.messagesByNodeId.get(effectiveSelectedNode.id) ?? [])
    : []
  const selectedEdgeMessages = effectiveSelectedEdge?.data?.messages ?? []

  if (layout.stats.total === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-muted-foreground">
        <Network className="size-6 text-foreground-tertiary" aria-hidden="true" />
        <p className="text-xs">{t('agent.right_pane.subagent_graph.empty')}</p>
      </div>
    )
  }

  return (
    <div data-testid="agent-subagent-graph-panel" className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b-[0.5px] border-border px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
          <span>
            {t('agent.right_pane.subagent_graph.stats_total', {
              count: layout.stats.total
            })}
          </span>
          {layout.stats.active > 0 && (
            <span className="text-primary">
              {t('agent.right_pane.subagent_graph.active_count', { count: layout.stats.active })}
            </span>
          )}
          {layout.stats.messages > 0 && (
            <span className="inline-flex items-center gap-1">
              <MessageSquare className="size-3" aria-hidden="true" />
              {layout.stats.messages}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1">
          <div
            role="group"
            aria-label={t('agent.right_pane.subagent_graph.filter_label')}
            className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
            <Button
              type="button"
              size="sm"
              variant={filter === 'all' ? 'secondary' : 'ghost'}
              className="h-5 px-2 text-[11px]"
              onClick={() => setFilter('all')}>
              {t('agent.right_pane.subagent_graph.filter_all')}
            </Button>
            {layout.stats.active > 0 && (
              <Button
                type="button"
                size="sm"
                variant={filter === 'active' ? 'secondary' : 'ghost'}
                className="h-5 px-2 text-[11px]"
                onClick={() => setFilter('active')}>
                {t('agent.right_pane.subagent_graph.filter_active')}
              </Button>
            )}
            {layout.stats.stopped > 0 && (
              <Button
                type="button"
                size="sm"
                variant={filter === 'hideStopped' ? 'secondary' : 'ghost'}
                className="h-5 px-2 text-[11px]"
                onClick={() => setFilter('hideStopped')}>
                {t('agent.right_pane.subagent_graph.filter_hide_stopped')}
              </Button>
            )}
          </div>
          <Tooltip content={t('agent.right_pane.subagent_graph.fit_view')} asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="size-6"
              aria-label={t('agent.right_pane.subagent_graph.fit_view')}
              onClick={fitGraph}>
              <Scan className="size-3.5" aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {layout.groups.length > 0 && (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b-[0.5px] border-border-subtle px-3 py-1.5">
          {layout.groups.map((group) => (
            <span
              key={group.id}
              className="inline-flex items-center gap-1 rounded-md border border-border-subtle bg-card px-2 py-0.5 text-[11px] text-muted-foreground tabular-nums">
              <span className="max-w-44 truncate text-foreground">{group.title}</span>
              <span>
                {group.completed}/{group.total}
              </span>
            </span>
          ))}
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <ReactFlow
          nodes={styledNodes}
          edges={styledEdges}
          nodeTypes={nodeTypes}
          onInit={setFlowInstance}
          onNodeClick={handleNodeClick}
          onNodeDoubleClick={handleNodeDoubleClick}
          onEdgeClick={handleEdgeClick}
          onPaneClick={handlePaneClick}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable
          panOnScroll
          panOnScrollMode={PanOnScrollMode.Free}
          minZoom={0.25}
          maxZoom={1.6}
          fitView
          fitViewOptions={{ padding: 0.2, maxZoom: 1.15 }}
          proOptions={proOptions}>
          <Controls showInteractive={false} />
          {layout.nodes.length > 6 && <MiniMap nodeColor={getMiniMapNodeColor} pannable zoomable />}
        </ReactFlow>
      </div>

      {effectiveSelectedNode && (
        <div
          data-testid="subagent-graph-node-inspector"
          className="flex max-h-48 shrink-0 flex-col border-t border-border bg-card">
          <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-border-subtle px-3 py-1.5">
            <div className="flex min-w-0 items-center gap-2">
              {!effectiveSelectedNode.data.isRoot && (
                <SubagentAvatar
                  toolCallId={effectiveSelectedNode.data.toolCallId}
                  title={effectiveSelectedNode.data.label}
                  agentId={effectiveSelectedNode.data.agentId}
                  role={effectiveSelectedNode.data.role}
                  size={16}
                />
              )}
              <span className="truncate text-xs font-medium text-foreground">{effectiveSelectedNode.data.label}</span>
              <TaskStatusIcon compact status={effectiveSelectedNode.data.status} />
              {effectiveSelectedNode.data.model && (
                <span className="truncate text-[11px] text-muted-foreground">{effectiveSelectedNode.data.model}</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {!effectiveSelectedNode.data.isRoot && effectiveSelectedNode.data.toolCallId && onOpenFlow && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="h-6 gap-1 px-2 text-[11px]"
                  onClick={() => openWorkerFlow(effectiveSelectedNode)}>
                  <span>{t('agent.right_pane.subagent_graph.open_flow')}</span>
                  <ArrowUpRight className="size-3" aria-hidden="true" />
                </Button>
              )}
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                className="size-6"
                aria-label={t('common.close')}
                onClick={() => setSelectedNodeId(null)}>
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          </div>

          <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'space-y-2 px-3 py-2' }}>
            {effectiveSelectedNode.data.cwd && (
              <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                <GitBranch className="size-3 shrink-0" aria-hidden="true" />
                <span className="truncate font-mono" title={effectiveSelectedNode.data.cwd}>
                  {effectiveSelectedNode.data.cwd}
                </span>
              </div>
            )}
            {effectiveSelectedNode.data.summary && (
              <p className="line-clamp-3 text-xs leading-4 wrap-break-word text-muted-foreground">
                {effectiveSelectedNode.data.summary}
              </p>
            )}
            {selectedNodeMessages.length > 0 && <MessageLogList messages={selectedNodeMessages} />}
          </ScrollArea>
        </div>
      )}

      {effectiveSelectedEdge && (
        <div
          data-testid="subagent-graph-edge-inspector"
          className="flex max-h-48 shrink-0 flex-col border-t border-border bg-card">
          <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-border-subtle px-3 py-1.5">
            <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
              <MessageSquare className="size-3.5 shrink-0" aria-hidden="true" />
              <span className="truncate font-medium text-foreground">
                {t('agent.right_pane.subagent_graph.edge_messages', { count: selectedEdgeMessages.length })}
              </span>
            </div>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="size-6"
              aria-label={t('common.close')}
              onClick={() => setSelectedEdgeId(null)}>
              <X className="size-3.5" aria-hidden="true" />
            </Button>
          </div>
          <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'px-3 py-2' }}>
            {selectedEdgeMessages.length > 0 ? (
              <MessageLogList messages={selectedEdgeMessages} />
            ) : (
              <p className="text-xs text-muted-foreground">{t('agent.right_pane.subagent_graph.spawn_edge_only')}</p>
            )}
          </ScrollArea>
        </div>
      )}
    </div>
  )
}
