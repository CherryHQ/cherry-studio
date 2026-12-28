import { Check, Terminal, Workflow } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, ScrollArea } from '@cherrystudio/ui'
import { PlaceholderShimmerText } from '@renderer/components/chat/messages/blocks/PlaceholderShimmerText'
import { LazyTerminalOutput } from '@renderer/components/chat/messages/tools/agent/LazyTerminalOutput'
import { ShellCommand, TerminalMetadataBadges } from '@renderer/components/chat/messages/tools/agent/TerminalChrome'
import { StreamingContext } from '@renderer/components/chat/messages/tools/shared/GenericTools'
import CopyIcon from '@renderer/components/icons/CopyIcon'
import { useOptionalTerminalResources } from '@renderer/components/terminal/TerminalResourcesProvider'
import { terminalTextSuffix } from '@renderer/components/terminal/terminalText'
import { useTemporaryValue } from '@renderer/hooks/useTemporaryValue'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'

import { RunTaskStopButton } from '../AgentRunTaskStops'
import type { AgentRunTask, AgentShellFlowProjection } from './agentRightPaneProjection'
import { TaskStatusIcon } from './AgentSessionDetailsSections'

function useLivePipeOutput(toolCallId: string, active: boolean) {
  const terminal = useOptionalTerminalResources()
  const resource = terminal?.resources.find((item) => item.toolCallId === toolCallId && item.kind === 'pipe')
  const [state, setState] = useState<{ key: string; output: string; truncated: boolean } | null>(null)
  const resourceId = resource?.id
  const conversationId = resource?.host.conversationId
  const generation = resource?.host.generation
  const exited = resource?.process.kind === 'exited'
  const key = resourceId && conversationId && generation ? `${generation}:${resourceId}` : null

  useEffect(() => {
    if (!active || !resourceId || !conversationId || !generation || !key) return
    let stopped = false
    let cursor = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    const read = async () => {
      try {
        const result = await ipcApi.request('terminal.read', {
          ref: { id: resourceId, host: { conversationId, generation } },
          cursor
        })
        if (stopped) return
        const advanced = result.next !== cursor
        cursor = result.next
        setState((prev) => {
          const base = prev?.key === key ? prev.output : ''
          const retained = terminalTextSuffix(base + result.output)
          return {
            key,
            output: retained.text,
            truncated: (prev?.key === key ? prev.truncated : false) || result.truncated || retained.truncated
          }
        })
        if (exited && !advanced) return
      } catch {
        return
      }
      if (!stopped) timer = setTimeout(() => void read(), 150)
    }

    void read()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, [active, resourceId, conversationId, generation, exited, key])

  if (!key || state?.key !== key) return { output: undefined, truncated: false }
  return { output: state.output.trim() ? state.output : undefined, truncated: state.truncated }
}

function getStatusLabel(status: AgentRunTask['status'], t: (key: string) => string): string {
  return {
    pending: t('message.tools.pending'),
    in_progress: t('message.tools.agent_background'),
    completed: t('common.completed'),
    error: t('message.tools.status.error'),
    stopped: t('message.tools.cancelled')
  }[status]
}

export function AgentShellFlowView({
  active,
  sessionId,
  toolCallId,
  projection,
  taskId,
  canStop
}: {
  active: boolean
  sessionId?: string
  toolCallId: string
  projection: AgentShellFlowProjection
  taskId?: string
  canStop?: boolean
}) {
  const { t } = useTranslation()
  const [copiedCommand, setCopiedCommand] = useTemporaryValue(false)
  const [copiedOutput, setCopiedOutput] = useTemporaryValue(false)
  const livePipe = useLivePipeOutput(toolCallId, active)
  const effectiveOutput = livePipe.output ?? projection.output
  const truncated = Boolean(projection.truncated || livePipe.truncated)
  const isRunning = projection.status === 'in_progress'
  const statusLabel = getStatusLabel(projection.status, t)

  const copyText = (text: string, onCopied: (value: boolean) => void) => {
    void navigator.clipboard?.writeText(text).then(
      () => onCopied(true),
      () => {}
    )
  }

  return (
    <div data-testid="agent-shell-flow-view" className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
      <div className="flex min-w-0 shrink-0 items-center justify-between gap-2">
        <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span
            className={cn(
              'inline-flex items-center gap-1.5 font-medium',
              projection.status === 'error' ? 'text-error' : 'text-muted-foreground'
            )}>
            <TaskStatusIcon compact status={projection.status} />
            {isRunning ? <PlaceholderShimmerText>{statusLabel}</PlaceholderShimmerText> : statusLabel}
          </span>
          {projection.exitCode !== undefined && (
            <span className={cn('tabular-nums', projection.exitCode !== 0 ? 'text-error' : 'text-muted-foreground')}>
              {t('terminal.blocks.exit', { code: projection.exitCode })}
            </span>
          )}
          {projection.durationMs !== undefined && (
            <span className="tabular-nums text-muted-foreground">{`${Math.round(projection.durationMs / 1000)}s`}</span>
          )}
          <TerminalMetadataBadges signal={projection.signal} truncated={truncated} />
        </div>
        {isRunning && sessionId && taskId && canStop !== false && (
          <RunTaskStopButton sessionId={sessionId} taskId={taskId} />
        )}
      </div>

      {(projection.command || projection.cwd || projection.description) && (
        <div className="flex min-w-0 shrink-0 flex-col gap-1.5 rounded-md border border-border-subtle bg-background-subtle px-3 py-2">
          <div className="flex min-h-6 items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
              <Terminal aria-hidden="true" className="size-3.5 shrink-0" />
              {t('message.tools.sections.command')}
            </span>
            {projection.command && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={copiedCommand ? t('common.copied') : t('terminal.blocks.copy_command')}
                onClick={() => copyText(projection.command!, setCopiedCommand)}>
                {copiedCommand ? <Check size={14} className="text-primary" /> : <CopyIcon size={14} />}
              </Button>
            )}
          </div>
          {projection.command && (
            <ScrollArea className="max-h-36">
              <ShellCommand command={projection.command} />
            </ScrollArea>
          )}
          {projection.cwd && (
            <div title={projection.cwd} className="truncate font-mono text-[11px] text-muted-foreground">
              {projection.cwd}
            </div>
          )}
          {projection.description && <div className="text-xs text-muted-foreground">{projection.description}</div>}
        </div>
      )}

      {effectiveOutput ? (
        <div className="flex min-h-0 flex-1 flex-col gap-1.5">
          <div className="flex min-h-6 shrink-0 items-center justify-between gap-2">
            <span className="text-[11px] font-medium text-muted-foreground">{t('message.tools.sections.output')}</span>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={copiedOutput ? t('common.copied') : t('terminal.blocks.copy_output')}
              onClick={() => copyText(effectiveOutput, setCopiedOutput)}>
              {copiedOutput ? <Check size={14} className="text-primary" /> : <CopyIcon size={14} />}
            </Button>
          </div>
          <div className="min-h-0 flex-1">
            <StreamingContext value={isRunning}>
              <LazyTerminalOutput content={effectiveOutput} maxHeight="100%" className="h-full" />
            </StreamingContext>
          </div>
        </div>
      ) : projection.errorText ? (
        <ScrollArea
          className="min-h-0 flex-1 rounded-md border border-error-border bg-error-subtle"
          contentProps={{
            role: 'alert',
            className: 'px-3 py-2 font-mono text-xs break-all whitespace-pre-wrap text-error-subtle-foreground'
          }}>
          {projection.errorText}
        </ScrollArea>
      ) : projection.summary ? (
        <ScrollArea
          className="min-h-0 flex-1 rounded-md border border-border-subtle bg-background-subtle"
          contentProps={{
            className: 'px-3 py-2 text-xs whitespace-pre-wrap text-foreground'
          }}>
          {projection.summary}
        </ScrollArea>
      ) : null}
    </div>
  )
}

export function AgentWorkflowPendingView({
  sessionId,
  title,
  task,
  taskId
}: {
  sessionId?: string
  title: string
  task?: AgentRunTask
  taskId?: string
}) {
  const { t } = useTranslation()
  const status = task?.status ?? 'in_progress'
  const isRunning = status === 'in_progress'
  const statusLabel = getStatusLabel(status, t)
  const detail = isRunning ? task?.activeText : task?.summary
  const stopTaskId = task?.id ?? taskId

  return (
    <div data-testid="agent-workflow-flow-view" className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div role="status" className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Workflow aria-hidden="true" className="size-3.5 shrink-0" />
          <TaskStatusIcon compact status={status} />
          {isRunning ? <PlaceholderShimmerText>{statusLabel}</PlaceholderShimmerText> : statusLabel}
        </div>
        {isRunning && sessionId && stopTaskId && task?.canStop !== false && (
          <RunTaskStopButton sessionId={sessionId} taskId={stopTaskId} />
        )}
      </div>
      <div className="rounded-md border border-border-subtle bg-background-subtle px-3 py-2 text-xs text-foreground">
        <div className="font-medium break-words">{task?.workflowName ?? task?.title ?? title}</div>
        {detail && detail !== title && detail !== task?.workflowName && (
          <div className="mt-1 whitespace-pre-wrap text-muted-foreground">{detail}</div>
        )}
      </div>
    </div>
  )
}
