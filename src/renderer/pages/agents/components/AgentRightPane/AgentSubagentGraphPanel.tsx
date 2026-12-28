import '@renderer/assets/styles/vendor/xyflow.css'
import {
  Background,
  BackgroundVariant,
  type EdgeMouseHandler,
  MiniMap,
  type NodeMouseHandler,
  type NodeTypes,
  PanOnScrollMode,
  ReactFlow,
  type ReactFlowInstance,
  type ReactFlowProps
} from '@xyflow/react'
import { ArrowRight, ArrowUpRight, GitBranch, MessageSquare, Minus, Network, Plus, Scan, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea, Tooltip } from '@cherrystudio/ui'
import { SubagentAvatar } from '@renderer/components/Avatar/SubagentAvatar'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import { cn } from '@renderer/utils/style'
import type { CherryUIMessage } from '@shared/data/types/message'

import type { AgentRunTask, AgentToolFlowOpenInput } from './agentRightPaneProjection'
import { TaskStatusIcon } from './AgentSessionDetailsSections'
import AgentSubagentGraphNode, { AgentSubagentGraphGroupNode } from './AgentSubagentGraphNode'
import {
  buildSubagentGraphLayout,
  SUBAGENT_GRAPH_GROUP_NODE_TYPE,
  SUBAGENT_GRAPH_NODE_TYPE,
  type SubagentGraphAnyNodeModel,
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
  [SUBAGENT_GRAPH_NODE_TYPE]: AgentSubagentGraphNode,
  [SUBAGENT_GRAPH_GROUP_NODE_TYPE]: AgentSubagentGraphGroupNode
} satisfies NodeTypes

const proOptions: ReactFlowProps<SubagentGraphAnyNodeModel, SubagentGraphEdgeModel>['proOptions'] = {
  hideAttribution: true
}

function getMiniMapNodeColor(node: SubagentGraphAnyNodeModel): string {
  if (node.type === SUBAGENT_GRAPH_GROUP_NODE_TYPE) return 'transparent'
  if (node.data.isRoot) return 'var(--primary)'
  switch (node.data.status) {
    case 'in_progress':
    case 'pending':
      return 'var(--info)'
    case 'completed':
      return 'var(--success)'
    case 'error':
      return 'var(--error)'
    default:
      return 'var(--muted)'
  }
}

function isWorkerOrRootNode(node: SubagentGraphAnyNodeModel): node is SubagentGraphNodeModel {
  return node.type === SUBAGENT_GRAPH_NODE_TYPE
}

function MessageBoardList({
  messages,
  onSelectMessage
}: {
  readonly messages: readonly SubagentGraphMessageItem[]
  readonly onSelectMessage?: (item: SubagentGraphMessageItem) => void
}) {
  const { t } = useTranslation()

  if (messages.length === 0) {
    return (
      <p className="py-4 text-center text-xs text-muted-foreground">
        {t('agent.right_pane.subagent_graph.no_messages')}
      </p>
    )
  }

  return (
    <div className="space-y-2">
      {messages.map((item) => (
        <div
          key={item.id}
          onClick={onSelectMessage ? () => onSelectMessage(item) : undefined}
          className={cn(
            'rounded-lg border border-border-subtle bg-card px-3 py-2 transition-colors',
            onSelectMessage && 'cursor-pointer hover:border-border-strong'
          )}>
          <div className="mb-1 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 text-[11px]">
              <span className="truncate font-medium text-foreground">{item.senderLabel}</span>
              <ArrowRight className="size-3 shrink-0 text-foreground-tertiary" aria-hidden="true" />
              <span className="truncate font-medium text-foreground">{item.recipientLabel}</span>
            </div>
            {item.isPeer && (
              <span className="shrink-0 rounded-full bg-info-subtle px-1.5 py-0.5 text-[10px] leading-3 font-medium text-info-subtle-foreground">
                {t('agent.right_pane.subagent_graph.peer_badge')}
              </span>
            )}
          </div>
          <p className="line-clamp-4 text-xs leading-[18px] wrap-break-word whitespace-pre-wrap text-muted-foreground">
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
    SubagentGraphAnyNodeModel,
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

  const styledNodes = useMemo<SubagentGraphAnyNodeModel[]>(
    () => [
      ...layout.groupNodes,
      ...layout.nodes.map((node) => ({
        ...node,
        selected: node.id === effectiveSelectedNode?.id
      }))
    ],
    [layout.groupNodes, layout.nodes, effectiveSelectedNode?.id]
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
          ? 'var(--info)'
          : 'var(--border-strong)'

      return {
        ...edge,
        selected: isSelectedEdge,
        style: {
          stroke: isSelectedEdge || connectedToSelectedNode ? (isPeer ? 'var(--info)' : 'var(--primary)') : baseColor,
          strokeWidth: isSelectedEdge || connectedToSelectedNode ? 2 : isMessageEdge ? 1.5 : 1.5,
          strokeDasharray: isMessageEdge ? '4 3' : undefined,
          opacity: dimmed ? 0.25 : 1
        },
        ...(edge.label
          ? {
              labelStyle: {
                fill: isPeer ? 'var(--info-subtle-foreground)' : 'var(--foreground)',
                fontSize: 10.5,
                fontWeight: 500
              },
              labelBgStyle: {
                fill: isPeer ? 'var(--info-subtle)' : 'var(--card)',
                stroke: isPeer ? 'var(--info)' : 'var(--border)',
                strokeWidth: 0.75
              },
              labelBgPadding: [6, 2] as [number, number],
              labelBgBorderRadius: 999
            }
          : {})
      }
    })
  }, [layout.edges, effectiveSelectedEdge?.id, effectiveSelectedNode?.id])

  const fitGraph = useCallback(() => {
    void flowInstance?.fitView({ padding: 0.22, duration: 150, maxZoom: 1.05 })
  }, [flowInstance])

  const zoomIn = useCallback(() => {
    void flowInstance?.zoomIn({ duration: 120 })
  }, [flowInstance])

  const zoomOut = useCallback(() => {
    void flowInstance?.zoomOut({ duration: 120 })
  }, [flowInstance])

  useEffect(() => {
    if (!flowInstance || layout.nodes.length === 0) return
    const frame = requestAnimationFrame(() => {
      void flowInstance.fitView({ padding: 0.22, duration: 0, maxZoom: 1.05 })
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

  const handleNodeClick = useCallback<NodeMouseHandler<SubagentGraphAnyNodeModel>>((_event, node) => {
    if (!isWorkerOrRootNode(node)) return
    setSelectedEdgeId(null)
    setSelectedNodeId((prev) => (prev === node.id ? null : node.id))
  }, [])

  const handleNodeDoubleClick = useCallback<NodeMouseHandler<SubagentGraphAnyNodeModel>>(
    (_event, node) => {
      if (!isWorkerOrRootNode(node)) return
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

  const handleSelectBoardMessage = useCallback(
    (item: SubagentGraphMessageItem) => {
      const msgEdgeId = `msg:${item.senderId}:${item.recipientId}`
      const spawnEdgeId = `spawn:${item.senderId}:${item.recipientId}`
      const match = layout.edges.find((edge) => edge.id === msgEdgeId || edge.id === spawnEdgeId)
      if (match) {
        setSelectedNodeId(null)
        setSelectedEdgeId(match.id)
      }
    },
    [layout.edges]
  )

  const selectedNodeMessages = effectiveSelectedNode
    ? (layout.messagesByNodeId.get(effectiveSelectedNode.id) ?? [])
    : []
  const selectedEdgeMessages = effectiveSelectedEdge?.data?.messages ?? []
  const showBottomBoard =
    Boolean(effectiveSelectedNode) || Boolean(effectiveSelectedEdge) || layout.allMessages.length > 0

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
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b-[0.5px] border-border px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-2.5 text-xs text-muted-foreground tabular-nums">
          <span className="font-medium text-foreground">
            {t('agent.right_pane.subagent_graph.stats_total', {
              count: layout.stats.total
            })}
          </span>
          {layout.stats.active > 0 && (
            <span className="inline-flex items-center gap-1 rounded-full bg-info-subtle px-2 py-0.5 text-[11px] font-medium text-info-subtle-foreground">
              <span className="size-1.5 rounded-full bg-info" aria-hidden="true" />
              {t('agent.right_pane.subagent_graph.active_count', { count: layout.stats.active })}
            </span>
          )}
          {layout.stats.messages > 0 && (
            <span className="inline-flex items-center gap-1 text-foreground-tertiary">
              <MessageSquare className="size-3" aria-hidden="true" />
              {layout.stats.messages}
            </span>
          )}
        </div>

        {(layout.stats.active > 0 || layout.stats.stopped > 0) && (
          <div
            role="group"
            aria-label={t('agent.right_pane.subagent_graph.filter_label')}
            className="flex items-center gap-0.5 rounded-lg bg-background-subtle p-0.5">
            <Button
              type="button"
              size="sm"
              variant={filter === 'all' ? 'secondary' : 'ghost'}
              className="h-5 rounded-md px-2 text-[11px]"
              onClick={() => setFilter('all')}>
              {t('agent.right_pane.subagent_graph.filter_all')}
            </Button>
            {layout.stats.active > 0 && (
              <Button
                type="button"
                size="sm"
                variant={filter === 'active' ? 'secondary' : 'ghost'}
                className="h-5 rounded-md px-2 text-[11px]"
                onClick={() => setFilter('active')}>
                {t('agent.right_pane.subagent_graph.filter_active')}
              </Button>
            )}
            {layout.stats.stopped > 0 && (
              <Button
                type="button"
                size="sm"
                variant={filter === 'hideStopped' ? 'secondary' : 'ghost'}
                className="h-5 rounded-md px-2 text-[11px]"
                onClick={() => setFilter('hideStopped')}>
                {t('agent.right_pane.subagent_graph.filter_hide_stopped')}
              </Button>
            )}
          </div>
        )}
      </div>

      <div className="relative min-h-[220px] flex-1 bg-background-subtle">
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
          maxZoom={1.5}
          fitView
          fitViewOptions={{ padding: 0.22, maxZoom: 1.05 }}
          proOptions={proOptions}>
          <Background variant={BackgroundVariant.Dots} gap={18} size={1} color="var(--border)" />
          {layout.nodes.length > 6 && (
            <MiniMap
              nodeColor={getMiniMapNodeColor}
              pannable
              zoomable
              className="!rounded-lg !border !border-border !bg-card/90 !shadow-xs"
            />
          )}
        </ReactFlow>

        <div className="absolute right-3 bottom-3 z-10 flex items-center gap-0.5 rounded-lg border border-border bg-card/95 p-0.5 shadow-xs">
          <Tooltip content={t('agent.right_pane.subagent_graph.zoom_out')} asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="size-6 text-muted-foreground hover:text-foreground"
              aria-label={t('agent.right_pane.subagent_graph.zoom_out')}
              onClick={zoomOut}>
              <Minus className="size-3.5" aria-hidden="true" />
            </Button>
          </Tooltip>
          <Tooltip content={t('agent.right_pane.subagent_graph.zoom_in')} asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="size-6 text-muted-foreground hover:text-foreground"
              aria-label={t('agent.right_pane.subagent_graph.zoom_in')}
              onClick={zoomIn}>
              <Plus className="size-3.5" aria-hidden="true" />
            </Button>
          </Tooltip>
          <span className="mx-0.5 h-3.5 w-px bg-border-subtle" aria-hidden="true" />
          <Tooltip content={t('agent.right_pane.subagent_graph.fit_view')} asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="size-6 text-muted-foreground hover:text-foreground"
              aria-label={t('agent.right_pane.subagent_graph.fit_view')}
              onClick={fitGraph}>
              <Scan className="size-3.5" aria-hidden="true" />
            </Button>
          </Tooltip>
        </div>
      </div>

      {showBottomBoard && (
        <div
          data-testid={
            effectiveSelectedNode
              ? 'subagent-graph-node-inspector'
              : effectiveSelectedEdge
                ? 'subagent-graph-edge-inspector'
                : 'subagent-graph-board'
          }
          className="flex h-[42%] max-h-[340px] min-h-[176px] shrink-0 flex-col border-t border-border bg-background">
          {effectiveSelectedNode ? (
            <>
              <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-border-subtle px-3.5 py-2">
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
                  <span className="truncate text-xs font-medium text-foreground">
                    {effectiveSelectedNode.data.label}
                  </span>
                  <TaskStatusIcon compact status={effectiveSelectedNode.data.status} />
                  {effectiveSelectedNode.data.model && (
                    <span className="truncate text-[11px] text-muted-foreground">
                      {effectiveSelectedNode.data.model}
                    </span>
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
                    className="size-6 text-muted-foreground hover:text-foreground"
                    aria-label={t('common.close')}
                    onClick={() => setSelectedNodeId(null)}>
                    <X className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              </div>

              <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'space-y-2.5 px-3.5 py-2.5' }}>
                {effectiveSelectedNode.data.cwd && (
                  <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                    <GitBranch className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate font-mono" title={effectiveSelectedNode.data.cwd}>
                      {effectiveSelectedNode.data.cwd}
                    </span>
                  </div>
                )}
                <MessageBoardList messages={selectedNodeMessages} />
              </ScrollArea>
            </>
          ) : effectiveSelectedEdge ? (
            <>
              <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-border-subtle px-3.5 py-2">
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
                  className="size-6 text-muted-foreground hover:text-foreground"
                  aria-label={t('common.close')}
                  onClick={() => setSelectedEdgeId(null)}>
                  <X className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
              <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'px-3.5 py-2.5' }}>
                {selectedEdgeMessages.length > 0 ? (
                  <MessageBoardList messages={selectedEdgeMessages} />
                ) : (
                  <p className="text-xs text-muted-foreground">
                    {t('agent.right_pane.subagent_graph.spawn_edge_only')}
                  </p>
                )}
              </ScrollArea>
            </>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2 border-b-[0.5px] border-border-subtle px-3.5 py-2">
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="font-medium text-foreground">
                    {t('agent.right_pane.subagent_graph.board_title')}
                  </span>
                  <span className="rounded-full bg-background-subtle px-1.5 py-0.5 text-[10px] leading-3 text-muted-foreground tabular-nums">
                    {layout.allMessages.length}
                  </span>
                </div>
              </div>
              <ScrollArea className="min-h-0 flex-1" contentProps={{ className: 'px-3.5 py-2.5' }}>
                <MessageBoardList messages={layout.allMessages} onSelectMessage={handleSelectBoardMessage} />
              </ScrollArea>
            </>
          )}
        </div>
      )}
    </div>
  )
}
