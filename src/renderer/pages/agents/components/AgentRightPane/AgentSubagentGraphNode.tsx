import { Handle, type NodeProps, Position } from '@xyflow/react'
import { Bot, GitBranch, MessageSquare } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'

import { SubagentAvatar } from '@renderer/components/Avatar/SubagentAvatar'
import { cn } from '@renderer/utils/style'

import type {
  SubagentGraphGroupNodeModel,
  SubagentGraphNodeModel,
  SubagentGraphNodeStatus
} from './agentSubagentGraphProjection'

function formatCompactTokens(totalTokens: number | undefined): string | undefined {
  if (typeof totalTokens !== 'number' || totalTokens <= 0) return undefined
  if (totalTokens >= 1_000_000) return `${(totalTokens / 1_000_000).toFixed(1)}M`
  if (totalTokens >= 1_000) return `${(totalTokens / 1_000).toFixed(1)}k`
  return String(totalTokens)
}

function StatusPill({ status }: { readonly status: SubagentGraphNodeStatus }) {
  const { t } = useTranslation()
  const config = {
    in_progress: {
      label: t('message.tools.status.running'),
      pill: 'bg-info-subtle text-info-subtle-foreground',
      dot: 'bg-info'
    },
    pending: {
      label: t('message.tools.pending'),
      pill: 'bg-muted text-muted-foreground',
      dot: 'bg-muted-foreground'
    },
    completed: {
      label: t('common.completed'),
      pill: 'bg-success-subtle text-success-subtle-foreground',
      dot: 'bg-success'
    },
    error: {
      label: t('message.tools.status.error'),
      pill: 'bg-error-subtle text-error-subtle-foreground',
      dot: 'bg-error'
    },
    stopped: {
      label: t('message.tools.cancelled'),
      pill: 'bg-muted text-muted-foreground',
      dot: 'bg-foreground-tertiary'
    }
  }[status]

  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] leading-3 font-medium',
        config.pill
      )}>
      <span className={cn('size-1.5 rounded-full', config.dot)} aria-hidden="true" />
      <span>{config.label}</span>
    </span>
  )
}

export const AgentSubagentGraphGroupNode = memo(({ data }: NodeProps<SubagentGraphGroupNodeModel>) => {
  const allDone = data.total > 0 && data.completed >= data.total
  const hasActive = data.active > 0

  return (
    <div
      data-testid={`subagent-graph-group-${data.groupId}`}
      style={{ width: data.width, height: data.height }}
      className="pointer-events-none flex flex-col rounded-2xl border border-dashed border-border bg-background/70 px-3.5 pt-2.5 pb-3 select-none">
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[11px] font-medium text-muted-foreground">{data.title}</span>
        <span
          className={cn(
            'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-3 font-medium tabular-nums',
            allDone
              ? 'bg-success-subtle text-success-subtle-foreground'
              : hasActive
                ? 'bg-info-subtle text-info-subtle-foreground'
                : 'bg-muted text-muted-foreground'
          )}>
          {data.completed}/{data.total}
        </span>
      </div>
    </div>
  )
})

AgentSubagentGraphGroupNode.displayName = 'AgentSubagentGraphGroupNode'

const AgentSubagentGraphNode = memo(({ data, selected }: NodeProps<SubagentGraphNodeModel>) => {
  const { t } = useTranslation()
  const totalMessages = data.sentCount + data.receivedCount
  const tokenLabel = formatCompactTokens(data.usage?.totalTokens)
  const isStopped = data.status === 'stopped'
  const isError = data.status === 'error'
  const isRunning = data.status === 'in_progress' || data.status === 'pending'

  if (data.isRoot) {
    const total = data.totalWorkers ?? 0
    const completed = data.completedWorkers ?? 0
    const active = data.activeWorkers ?? 0
    const progressPct = total > 0 ? Math.min(100, Math.round((completed / total) * 100)) : 0

    return (
      <div
        data-testid="subagent-graph-node-root"
        className={cn(
          'flex h-[70px] w-[268px] flex-col justify-between rounded-xl border bg-card px-3.5 py-2.5 text-card-foreground shadow-xs transition-[border-color,box-shadow] duration-150',
          selected ? 'border-border-selected shadow-sm ring-1 ring-ring' : 'border-border-strong hover:shadow-sm'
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
          <span className="flex size-6 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-background-subtle text-muted-foreground">
            <Bot className="size-3.5" aria-hidden="true" />
          </span>
          <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-foreground">{data.label}</span>
          <span
            className={cn(
              'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] leading-3 font-medium tabular-nums',
              active > 0
                ? 'bg-info-subtle text-info-subtle-foreground'
                : completed === total && total > 0
                  ? 'bg-success-subtle text-success-subtle-foreground'
                  : 'bg-muted text-muted-foreground'
            )}>
            {active > 0
              ? t('agent.right_pane.subagent_graph.active_count', { count: active })
              : t('agent.right_pane.subagent_graph.root_summary', { completed, total })}
          </span>
        </div>

        <div className="h-1 w-full overflow-hidden rounded-full bg-background-subtle">
          <div
            className={cn('h-full rounded-full transition-[width] duration-200', active > 0 ? 'bg-info' : 'bg-success')}
            style={{ width: `${progressPct}%` }}
          />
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
        'flex h-[118px] w-[260px] flex-col justify-between rounded-xl border bg-card px-3.5 py-2.5 text-card-foreground shadow-xs transition-[border-color,box-shadow] duration-150',
        selected
          ? 'border-border-selected shadow-sm ring-1 ring-ring'
          : isError
            ? 'border-error-border hover:shadow-sm'
            : 'border-border hover:border-border-strong hover:shadow-sm'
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

      <div className="flex min-w-0 items-center gap-2">
        <SubagentAvatar
          toolCallId={data.toolCallId}
          title={data.label}
          agentId={data.agentId}
          role={data.role}
          size={18}
        />
        <span
          title={data.label}
          className={cn(
            'min-w-0 flex-1 truncate text-[13px] font-medium',
            isError ? 'text-error' : isStopped ? 'text-muted-foreground' : 'text-foreground'
          )}>
          {data.label}
        </span>
        <StatusPill status={data.status} />
      </div>

      <p
        title={secondaryLine}
        className={cn(
          'line-clamp-2 min-h-[32px] text-[11.5px] leading-[16px] wrap-break-word',
          isRunning ? 'text-foreground' : 'text-muted-foreground'
        )}>
        {secondaryLine || (data.subagentType ?? '\u00A0')}
      </p>

      <div className="flex items-center justify-between gap-2 border-t border-border-subtle pt-1.5 text-[10.5px] text-foreground-tertiary tabular-nums">
        <div className="flex min-w-0 items-center gap-1.5">
          {data.model && (
            <span title={data.model} className="min-w-0 truncate text-muted-foreground">
              {data.model}
            </span>
          )}
          {data.shortCwd && (
            <span
              title={data.cwd}
              className="inline-flex max-w-[96px] shrink-0 items-center gap-0.5 truncate rounded bg-background-subtle px-1 py-0.5 font-mono text-[10px]">
              <GitBranch className="size-2.5 shrink-0" aria-hidden="true" />
              <span className="truncate">{data.shortCwd}</span>
            </span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {tokenLabel && <span>{tokenLabel}</span>}
          {totalMessages > 0 && (
            <span className="inline-flex items-center gap-0.5 text-muted-foreground">
              <MessageSquare className="size-2.5 shrink-0" aria-hidden="true" />
              <span>{totalMessages}</span>
            </span>
          )}
        </div>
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
