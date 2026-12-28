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
import type { TerminalResourceView } from '@shared/types/terminal'

import { RunTaskStopButton } from '../AgentRunTaskStops'
import type {
  AgentRunTask,
  AgentShellOutputSource,
  AgentShellTaskInspectorModel,
  AgentWorkflowTaskInspectorModel
} from './agentRightPaneProjection'
import { TaskStatusIcon } from './AgentSessionDetailsSections'

type EffectiveShellOutputSource =
  | { readonly type: 'pipe-terminal'; readonly resource: TerminalResourceView }
  | AgentShellOutputSource

function usePipeTerminalOutput(resource: TerminalResourceView | undefined, active: boolean) {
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

function resolveRenderedShellOutput(
  source: EffectiveShellOutputSource,
  pipe: { output?: string; truncated: boolean }
): { text?: string; truncated: boolean; loadingDeferred: boolean } {
  switch (source.type) {
    case 'pipe-terminal':
      return { text: pipe.output, truncated: pipe.truncated, loadingDeferred: false }
    case 'inline-stream':
      return { text: source.text, truncated: Boolean(source.truncated), loadingDeferred: false }
    case 'deferred-result':
      return { text: undefined, truncated: false, loadingDeferred: true }
    case 'none':
      return { text: undefined, truncated: false, loadingDeferred: false }
  }
}

export function AgentShellFlowView({
  active,
  sessionId,
  model
}: {
  active: boolean
  sessionId?: string
  model: AgentShellTaskInspectorModel
}) {
  const { t } = useTranslation()
  const [copiedCommand, setCopiedCommand] = useTemporaryValue(false)
  const [copiedOutput, setCopiedOutput] = useTemporaryValue(false)
  const terminal = useOptionalTerminalResources()
  const pipeResource = terminal?.resources.find((item) => item.toolCallId === model.toolCallId && item.kind === 'pipe')
  const effectiveSource: EffectiveShellOutputSource = pipeResource
    ? { type: 'pipe-terminal', resource: pipeResource }
    : model.outputSource
  const pipe = usePipeTerminalOutput(pipeResource, active)
  const rendered = resolveRenderedShellOutput(effectiveSource, pipe)
  const effectiveOutput =
    rendered.text ?? (model.outputSource.type === 'inline-stream' ? model.outputSource.text : undefined)
  const truncated = Boolean(model.truncated || rendered.truncated)
  const isRunning = model.status === 'in_progress'
  const statusLabel = getStatusLabel(model.status, t)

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
              model.status === 'error' ? 'text-error' : 'text-muted-foreground'
            )}>
            <TaskStatusIcon compact status={model.status} />
            {isRunning ? <PlaceholderShimmerText>{statusLabel}</PlaceholderShimmerText> : statusLabel}
          </span>
          {model.exitCode !== undefined && (
            <span className={cn('tabular-nums', model.exitCode !== 0 ? 'text-error' : 'text-muted-foreground')}>
              {t('terminal.blocks.exit', { code: model.exitCode })}
            </span>
          )}
          {model.durationMs !== undefined && (
            <span className="text-muted-foreground tabular-nums">{`${Math.round(model.durationMs / 1000)}s`}</span>
          )}
          <TerminalMetadataBadges signal={model.signal} truncated={truncated} />
        </div>
        {isRunning && sessionId && model.taskId && model.canStop !== false && (
          <RunTaskStopButton sessionId={sessionId} taskId={model.taskId} />
        )}
      </div>

      {(model.command || model.cwd || model.description) && (
        <div className="flex min-w-0 shrink-0 flex-col gap-1.5 rounded-md border border-border-subtle bg-background-subtle px-3 py-2">
          <div className="flex min-h-6 items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
              <Terminal aria-hidden="true" className="size-3.5 shrink-0" />
              {t('message.tools.sections.command')}
            </span>
            {model.command && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={copiedCommand ? t('common.copied') : t('terminal.blocks.copy_command')}
                onClick={() => copyText(model.command!, setCopiedCommand)}>
                {copiedCommand ? <Check size={14} className="text-primary" /> : <CopyIcon size={14} />}
              </Button>
            )}
          </div>
          {model.command && (
            <ScrollArea className="max-h-36">
              <ShellCommand command={model.command} maxLines={Infinity} />
            </ScrollArea>
          )}
          {model.cwd && (
            <div title={model.cwd} className="truncate font-mono text-[11px] text-muted-foreground">
              {model.cwd}
            </div>
          )}
          {model.description && <div className="text-xs text-muted-foreground">{model.description}</div>}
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
      ) : rendered.loadingDeferred ? (
        <div role="status" className="text-xs text-muted-foreground">
          {t('common.loading')}
        </div>
      ) : model.errorText ? (
        <ScrollArea
          className="min-h-0 flex-1 rounded-md border border-error-border bg-error-subtle"
          contentProps={{
            role: 'alert',
            className: 'px-3 py-2 font-mono text-xs break-all whitespace-pre-wrap text-error-subtle-foreground'
          }}>
          {model.errorText}
        </ScrollArea>
      ) : model.summary ? (
        <ScrollArea
          className="min-h-0 flex-1 rounded-md border border-border-subtle bg-background-subtle"
          contentProps={{
            className: 'px-3 py-2 text-xs whitespace-pre-wrap text-foreground'
          }}>
          {model.summary}
        </ScrollArea>
      ) : null}
    </div>
  )
}

export function AgentWorkflowPendingView({
  sessionId,
  model
}: {
  sessionId?: string
  model: AgentWorkflowTaskInspectorModel
}) {
  const { t } = useTranslation()
  const isRunning = model.status === 'in_progress'
  const statusLabel = getStatusLabel(model.status, t)
  const detail = isRunning ? model.activeText : model.summary

  return (
    <div data-testid="agent-workflow-flow-view" className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div role="status" className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Workflow aria-hidden="true" className="size-3.5 shrink-0" />
          <TaskStatusIcon compact status={model.status} />
          {isRunning ? <PlaceholderShimmerText>{statusLabel}</PlaceholderShimmerText> : statusLabel}
        </div>
        {isRunning && sessionId && model.taskId && model.canStop !== false && (
          <RunTaskStopButton sessionId={sessionId} taskId={model.taskId} />
        )}
      </div>
      <div className="rounded-md border border-border-subtle bg-background-subtle px-3 py-2 text-xs text-foreground">
        <div className="font-medium break-words">{model.workflowName ?? model.title}</div>
        {detail && detail !== model.title && detail !== model.workflowName && (
          <div className="mt-1 whitespace-pre-wrap text-muted-foreground">{detail}</div>
        )}
      </div>
    </div>
  )
}
