import { Handle, type NodeProps, Position } from '@xyflow/react'
import { Bot, GitBranch, MessageSquare } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'

import { SubagentAvatar } from '@renderer/components/Avatar/SubagentAvatar'
import { cn } from '@renderer/utils/style'

import { TaskStatusIcon } from './AgentSessionDetailsSections'
import type { SubagentGraphNodeModel } from './agentSubagentGraphProjection'

function formatCompactTokens(totalTokens: number | undefined): string | undefined {
  if (typeof totalTokens !== 'number' || totalTokens <= 0) return undefined
  if (totalTokens >= 1_000_000) return `${(totalTokens / 1_000_000).toFixed(1)}M`
  if (totalTokens >= 1_000) return `${(totalTokens / 1_000).toFixed(1)}k`
  return String(totalTokens)
}

const AgentSubagentGraphNode = memo(({ data, selected }: NodeProps<SubagentGraphNodeModel>) => {
  const { t } = useTranslation()
  const totalMessages = data.sentCount + data.receivedCount
  const tokenLabel = formatCompactTokens(data.usage?.totalTokens)
  const isStopped = data.status === 'stopped'
  const isError = data.status === 'error'
  const isRunning = data.status === 'in_progress' || data.status === 'pending'

  if (data.isRoot) {
    return (
      <div
        data-testid="subagent-graph-node-root"
        className={cn(
          'flex h-[76px] w-[236px] flex-col justify-center gap-1 rounded-lg border bg-card px-3 py-2 text-card-foreground transition-colors',
          selected ? 'border-border-selected ring-1 ring-ring' : 'border-border-strong'
        )}>
        <Handle
          id="target-top"
          type="target"
          position={Position.Top}
          className="pointer-events-none !size-1.5 !border-0 !bg-transparent"
        />
        <Handle
          id="target-left"
          type="target"
          position={Position.Left}
          className="pointer-events-none !size-1.5 !border-0 !bg-transparent"
        />
        <Handle
          id="target-right"
          type="target"
          position={Position.Right}
          className="pointer-events-none !size-1.5 !border-0 !bg-transparent"
        />
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-background-subtle text-muted-foreground">
            <Bot className="size-3.5" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{data.label}</span>
          <TaskStatusIcon compact status={data.status} />
        </div>
        <div className="flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
          <span>
            {t('agent.right_pane.subagent_graph.root_summary', {
              completed: data.completedWorkers ?? 0,
              total: data.totalWorkers ?? 0
            })}
          </span>
          {(data.activeWorkers ?? 0) > 0 && (
            <span className="text-primary">
              · {t('agent.right_pane.subagent_graph.active_count', { count: data.activeWorkers ?? 0 })}
            </span>
          )}
        </div>
        <Handle
          id="source-bottom"
          type="source"
          position={Position.Bottom}
          className="pointer-events-none !size-1.5 !border-0 !bg-border-strong"
        />
      </div>
    )
  }

  const secondaryLine = isRunning ? (data.activeText ?? data.summary) : (data.summary ?? data.activeText)

  return (
    <div
      data-testid={`subagent-graph-node-${data.nodeId}`}
      className={cn(
        'flex h-[108px] w-[244px] flex-col justify-between gap-1 rounded-lg border bg-card px-3 py-2 text-card-foreground transition-colors',
        selected
          ? 'border-border-selected ring-1 ring-ring'
          : isError
            ? 'border-error-border'
            : 'border-border hover:border-border-strong'
      )}>
      <Handle
        id="target-top"
        type="target"
        position={Position.Top}
        className="pointer-events-none !size-1.5 !border-0 !bg-border-strong"
      />
      <Handle
        id="source-top"
        type="source"
        position={Position.Top}
        className="pointer-events-none !size-1.5 !border-0 !bg-transparent"
      />
      <Handle
        id="target-left"
        type="target"
        position={Position.Left}
        className="pointer-events-none !size-1.5 !border-0 !bg-transparent"
      />
      <Handle
        id="source-left"
        type="source"
        position={Position.Left}
        className="pointer-events-none !size-1.5 !border-0 !bg-transparent"
      />
      <Handle
        id="target-right"
        type="target"
        position={Position.Right}
        className="pointer-events-none !size-1.5 !border-0 !bg-transparent"
      />
      <Handle
        id="source-right"
        type="source"
        position={Position.Right}
        className="pointer-events-none !size-1.5 !border-0 !bg-transparent"
      />

      <div className="flex min-w-0 items-center gap-1.5">
        <SubagentAvatar
          toolCallId={data.toolCallId}
          title={data.label}
          agentId={data.agentId}
          role={data.role}
          size={16}
        />
        <span
          title={data.label}
          className={cn(
            'min-w-0 flex-1 truncate text-[13px] font-medium',
            isError ? 'text-error' : isStopped ? 'text-muted-foreground' : 'text-foreground'
          )}>
          {data.label}
        </span>
        <TaskStatusIcon compact status={data.status} />
      </div>

      {(data.groupTitle || data.model) && (
        <div className="flex min-w-0 items-center gap-1 overflow-hidden">
          {data.groupTitle && (
            <span
              title={data.groupTitle}
              className="max-w-[55%] truncate rounded bg-background-subtle px-1.5 py-0.5 text-[10px] leading-3 text-muted-foreground">
              {data.groupTitle}
            </span>
          )}
          {data.model && (
            <span
              title={data.model}
              className="min-w-0 truncate rounded bg-background-subtle px-1.5 py-0.5 text-[10px] leading-3 text-foreground-tertiary">
              {data.model}
            </span>
          )}
        </div>
      )}

      <div
        title={secondaryLine}
        className={cn(
          'truncate text-[11px] leading-4',
          isRunning ? 'text-muted-foreground' : 'text-foreground-tertiary'
        )}>
        {secondaryLine || (data.subagentType ?? '\u00A0')}
      </div>

      <div className="flex items-center justify-between gap-2 text-[10px] text-foreground-tertiary tabular-nums">
        <div className="flex min-w-0 items-center gap-2">
          {data.shortCwd && (
            <span title={data.cwd} className="inline-flex min-w-0 items-center gap-0.5 truncate">
              <GitBranch className="size-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate font-mono">{data.shortCwd}</span>
            </span>
          )}
          {tokenLabel && <span className="shrink-0">{tokenLabel}</span>}
        </div>
        {totalMessages > 0 && (
          <span className="inline-flex shrink-0 items-center gap-0.5 text-muted-foreground">
            <MessageSquare className="size-2.5 shrink-0" aria-hidden="true" />
            <span>{totalMessages}</span>
          </span>
        )}
      </div>

      <Handle
        id="source-bottom"
        type="source"
        position={Position.Bottom}
        className="pointer-events-none !size-1.5 !border-0 !bg-border-strong"
      />
    </div>
  )
})

AgentSubagentGraphNode.displayName = 'AgentSubagentGraphNode'

export default AgentSubagentGraphNode
