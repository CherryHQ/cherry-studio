import { type ReactNode, use, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { extractSubagentAvatarIdentity } from '@renderer/components/Avatar/SubagentAvatar'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ShellExecutionActions } from '@renderer/components/terminal/ShellExecutionActions'
import { useToolChanges } from '@renderer/hooks/agent/useToolChanges'
import { useToolResult } from '@renderer/hooks/useToolResult'
import { loadRecordedEdits } from '@renderer/services/agentDiff'
import { cn } from '@renderer/utils/style'
import {
  SESSION_CREATE_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_SEND_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import { TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import {
  buildRawMcpToolName,
  CHERRY_CUSTOM_TOOL_TYPE,
  isFileMutationToolName
} from '@shared/ai/tools/cherryToolIdentity'
import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import { isPlainRecord } from '@shared/utils/type'

import { BackgroundShellContext } from '../../blocks/BackgroundShellContext'
import { formatPlaceholderElapsed, usePlaceholderElapsedMs } from '../../blocks/PlaceholderBlock'
import { CompactLivePreviewContext } from '../../hooks/useMessageDisclosureState'
import { useOptionalMessageListActions } from '../../MessageListProvider'
import { ToolRowFrame } from '../frame/ToolRowFrame'
import { isCodemodeToolName } from '../meta/metaToolNames'
import type { ToolExecutionState } from '../model/toolCallView'
import {
  AgentToolsType,
  type ResolvedAgentToolPresentation,
  TO_MARKDOWN_RUNTIME_TOOL_NAME,
  type ToolInput,
  type ToolOutput
} from '../shared/agentToolTypes'
import { ClickableFilePath } from '../shared/ClickableFilePath'
import { DeferredToolDetails } from '../shared/DeferredToolDetails'
import { type ToolStatus, ToolStatusIndicator } from '../shared/GenericTools'
import { TOOL_ACTION_CLASS } from '../shared/toolActionStyles'
import { extractToolErrorText } from '../toolError'
import { useToolOutputReference } from '../useToolCallPreview'
import { AgentFileDiffView } from './AgentFileDiffView'
import { CodemodeTool } from './CodemodeTool'
import { SessionCreateTool } from './SessionCreateTool'
import { SessionReadTool } from './SessionReadTool'
import { SessionSearchTool } from './SessionSearchTool'
import { SessionSendTool } from './SessionSendTool'
import { SubagentTaskRow } from './SubagentTaskRow'
import { ToMarkdownTool } from './ToMarkdownTool'
import {
  isValidAgentToolsType,
  resolveAgentToolPresentation,
  resolveCanonicalToolPresentation
} from './toolRendererRegistry'
import { UnknownToolRenderer } from './UnknownToolRenderer'

function BashElapsedTime() {
  const { t } = useTranslation()
  // Reattachment restarts observation because native execution timestamps are unavailable here.
  const [observedAt] = useState(() => new Date().toISOString())
  const elapsedMs = usePlaceholderElapsedMs(observedAt)
  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      {formatPlaceholderElapsed(elapsedMs, t)}
    </span>
  )
}

function RecordedEditBody({ output, filePath }: { output: unknown; filePath: string }) {
  const { t } = useTranslation()
  const [record, setRecord] = useState<{ output: unknown; hunks: Awaited<ReturnType<typeof loadRecordedEdits>> }>()
  useEffect(() => {
    let active = true
    void loadRecordedEdits(output)
      .catch(() => [])
      .then((hunks) => {
        if (active) setRecord({ output, hunks })
      })
    return () => {
      active = false
    }
  }, [output])
  if (!record || record.output !== output) return null
  return record.hunks.length ? (
    <AgentFileDiffView filePath={filePath} hunks={record.hunks} />
  ) : (
    <span>{t('agent.diff.no_patch_content')}</span>
  )
}

function shouldShowHeaderErrorText(
  toolName: string | undefined,
  canonicalTool: CanonicalToolCall | undefined,
  hasBody: boolean
) {
  return (
    !hasBody ||
    isFileMutationToolName(toolName) ||
    canonicalTool?.kind === 'write' ||
    canonicalTool?.kind === 'edit' ||
    canonicalTool?.kind === 'multi_edit'
  )
}

function getAgentToolFlowTitle(
  toolName: string | undefined,
  input: ToolInput | Record<string, unknown> | undefined,
  canonicalTool?: CanonicalToolCall
) {
  if (canonicalTool?.kind === 'subagent') {
    const firstPromptLine = canonicalTool.prompt
      ?.split(/\r?\n/)
      .find((line) => line.trim())
      ?.trim()
    return (
      canonicalTool.description?.trim() ||
      canonicalTool.title?.trim() ||
      firstPromptLine ||
      canonicalTool.rawName?.trim() ||
      toolName
    )
  }
  if (canonicalTool?.kind === 'generic' && canonicalTool.title.trim()) {
    return canonicalTool.title.trim()
  }
  if (canonicalTool?.kind === 'custom' && canonicalTool.fallback.title.trim()) {
    return canonicalTool.fallback.title.trim()
  }

  if (typeof input === 'string') return input.trim() || toolName
  if (!input || typeof input !== 'object' || Array.isArray(input)) return toolName

  const inputEntries = Object.entries(input)
  for (const key of ['description', 'subject', 'title', 'name']) {
    const value = inputEntries.find(([field]) => field === key)?.[1]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }

  const prompt = inputEntries.find(([field]) => field === 'prompt')?.[1]
  if (typeof prompt === 'string')
    return (
      prompt
        .split(/\r?\n/)
        .find((line) => line.trim())
        ?.trim() || toolName
    )

  return toolName
}

function mapStatusToPhase(status: ToolStatus | undefined, hasError: boolean): ToolExecutionState['phase'] {
  if (hasError || status === 'error') return 'error'
  if (status === 'waiting') return 'awaiting-approval'
  if (status === 'streaming') return 'streaming-input'
  if (status === 'invoking' || status === 'pending') return 'running'
  if (status === 'cancelled') return 'aborted'
  return 'done'
}

type AgentToolCallCardProps = {
  toolCallId?: string
  toolTaskId?: string
  toolName?: string
  input?: ToolInput | Record<string, unknown>
  output?: ToolOutput
  canonicalTool?: CanonicalToolCall
  isStreaming?: boolean
  status?: ToolStatus
  hasError?: boolean
  errorText?: string
  isCherrySessionTool?: boolean
  isCherryToMarkdownTool?: boolean
  openFlowOnClick?: boolean
  showInlineDetails?: boolean
}

export function AgentToolCallCard({
  toolCallId,
  toolTaskId,
  toolName,
  input,
  output: rawOutput,
  canonicalTool,
  isStreaming = false,
  status,
  hasError = false,
  errorText: propErrorText,
  isCherrySessionTool = false,
  isCherryToMarkdownTool = false,
  openFlowOnClick = false,
  showInlineDetails = true
}: AgentToolCallCardProps) {
  const phase = mapStatusToPhase(status, hasError)
  const changes = useToolChanges(
    toolCallId,
    phase === 'done' && !isStreaming && !canonicalTool?.turnEnded,
    canonicalTool,
    toolName ?? '',
    input
  )
  const deferredOutput = useToolOutputReference(rawOutput, toolCallId)
  const output = isDeferredToolOutput(rawOutput) || isPersistedToolOutput(rawOutput) ? undefined : rawOutput
  const actions = useOptionalMessageListActions('tool')
  const { t } = useTranslation()
  const failed = hasError || status === 'error'
  // An oversized failure arrives as a reference; Details reads its bounded preview for the cause.
  const {
    output: deferredFault,
    isLoading: faultLoading,
    state: faultState
  } = useToolResult(failed ? deferredOutput?.$deferredToolResult : undefined)
  const faultOutput = output ?? deferredFault
  const faultPending = failed && output === undefined && faultLoading
  const rawErrorText = failed ? extractToolErrorText(faultOutput) : undefined
  // Main drops a preview that still exceeds its budget; Details then reports what is known.
  const faultTooLarge = faultState.status === 'ready' && faultState.purpose === 'preview' && faultState.output == null
  const toolFault = useMemo(() => {
    if (!failed) return undefined
    if (rawErrorText) return rawErrorText
    if (faultOutput != null) return faultOutput
    return {
      status: 'error' as const,
      ...(toolName ? { name: toolName } : {}),
      ...(faultTooLarge ? { message: t('message.tools.error_output_too_large') } : {})
    }
  }, [failed, faultOutput, faultTooLarge, rawErrorText, t, toolName])
  // Details sits on the header row, even when the disclosure below it is expanded.
  const withToolFault = (node: ReactNode, headerHeightClass: string) =>
    toolFault ? (
      <div className="flex w-full min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">{node}</div>
        <div className={cn('flex shrink-0 items-center', headerHeightClass)}>
          <ErrorDetailAction
            error={toolFault}
            message={t('message.tools.error')}
            source="agent.tool"
            operation="agent.tool.call"
            recordId={toolCallId}
            pending={faultPending}
          />
        </div>
      </div>
    ) : (
      node
    )
  const displayStatus = status === 'invoking' && canonicalTool?.status === 'pending' ? 'pending' : status
  const openToolFlow =
    openFlowOnClick && actions?.openAgentToolFlow && toolCallId
      ? () => {
          const { agentId, role } = extractSubagentAvatarIdentity(input, canonicalTool)
          actions.openAgentToolFlow?.({
            toolCallId,
            toolName,
            title: getAgentToolFlowTitle(toolName, input, canonicalTool),
            ...(agentId ? { agentId } : {}),
            ...(role ? { role } : {})
          })
        }
      : undefined
  if (openToolFlow) {
    const title = getAgentToolFlowTitle(toolName, input, canonicalTool) ?? t('agent.right_pane.info.subagents')
    const selected = actions?.isAgentToolFlowActive ? actions.isAgentToolFlowActive(toolCallId ?? '') : undefined
    return withToolFault(
      <SubagentTaskRow
        toolCallId={toolCallId}
        toolName={toolName}
        title={title}
        input={input}
        canonicalTool={canonicalTool}
        status={displayStatus ?? status}
        hasError={hasError}
        selected={selected}
        onOpenFlow={openToolFlow}
      />,
      'h-8'
    )
  }

  const isCustomSessionCreate =
    canonicalTool?.kind === 'custom' && canonicalTool.customType === CHERRY_CUSTOM_TOOL_TYPE.SESSION_CREATE
  const isCustomSessionSend =
    canonicalTool?.kind === 'custom' && canonicalTool.customType === CHERRY_CUSTOM_TOOL_TYPE.SESSION_SEND
  const isCustomToMarkdown =
    canonicalTool?.kind === 'custom' && canonicalTool.customType === CHERRY_CUSTOM_TOOL_TYPE.TO_MARKDOWN
  const isQualifiedToMarkdown =
    toolName === TO_MARKDOWN_RUNTIME_TOOL_NAME ||
    toolName === buildRawMcpToolName('cherry-tools', TO_MARKDOWN_TOOL_NAME) ||
    toolName === buildRawMcpToolName('cherry_tools', TO_MARKDOWN_TOOL_NAME) ||
    toolName === `builtin_${TO_MARKDOWN_TOOL_NAME}`
  const isCherryToMarkdown = isCustomToMarkdown || isCherryToMarkdownTool || isQualifiedToMarkdown

  const presentation: ResolvedAgentToolPresentation =
    isCustomSessionCreate || (isCherrySessionTool && toolName === SESSION_CREATE_TOOL_NAME)
      ? SessionCreateTool({ input, output, hasError, isStreaming, status })
      : isCustomSessionSend || (isCherrySessionTool && toolName === SESSION_SEND_TOOL_NAME)
        ? SessionSendTool({ input, output, hasError, isStreaming, status })
        : isCherrySessionTool && toolName === SESSION_SEARCH_TOOL_NAME
          ? SessionSearchTool({ input, output, hasError, status })
          : isCherrySessionTool && toolName === SESSION_READ_TOOL_NAME
            ? SessionReadTool({ input, output, hasError, isStreaming, status })
            : isCherryToMarkdown
              ? ToMarkdownTool({ input, output })
              : canonicalTool
                ? resolveCanonicalToolPresentation(canonicalTool, {
                    output,
                    hasError,
                    toolCallId,
                    status: displayStatus ?? status
                  })
                : isCodemodeToolName(toolName)
                  ? CodemodeTool({ input, output, hasError })
                  : isValidAgentToolsType(toolName)
                    ? resolveAgentToolPresentation(toolName, input ?? {}, output, hasError)
                    : UnknownToolRenderer({ toolName: toolName ?? 'Tool', input, output })

  const fileMutation =
    presentation.key === AgentToolsType.Edit ||
    presentation.key === AgentToolsType.MultiEdit ||
    presentation.key === AgentToolsType.Write
  const isFile = fileMutation || presentation.key === AgentToolsType.Read
  const showPanel = !!toolCallId && !!actions?.openDiffReview && changes.length > 0
  const diffAction = (change: (typeof changes)[number]) => {
    const { additions: added, deletions: removed } = change.stats ?? { additions: 0, deletions: 0 }
    return (
      <button
        type="button"
        data-testid={`open-tool-diff-${toolCallId}`}
        title={t('agent.diff.open_in_panel')}
        aria-label={t('agent.diff.open_in_panel')}
        onClick={(event) => {
          event.stopPropagation()
          if (toolCallId) actions?.openDiffReview?.({ kind: 'tool-call', toolCallId, filePath: change.filePath })
        }}
        className={`inline-flex shrink-0 items-center gap-1 leading-4 tabular-nums ${TOOL_ACTION_CLASS}`}>
        {added || removed ? (
          <>
            {added > 0 && <span className="text-success">+{added}</span>}
            {removed > 0 && <span className="text-destructive">−{removed}</span>}
          </>
        ) : (
          t('agent.diff.turn_bar.review')
        )}
      </button>
    )
  }
  const openDiffAction = showPanel && changes.length === 1 ? diffAction(changes[0]) : null
  let renderBody = presentation.renderBody
  if (showPanel && changes.length > 1) {
    const generic = canonicalTool?.kind === 'custom' ? canonicalTool.fallback : canonicalTool
    const extras =
      generic?.kind === 'generic'
        ? resolveCanonicalToolPresentation(
            {
              ...generic,
              blocks: generic.blocks?.filter((block) => block.type !== 'diff' || block.changeKind === 'unknown'),
              locations: generic.locations?.filter(
                (loc) =>
                  !changes.some(
                    (change) =>
                      change.filePath === loc.path.trim() && (loc.line == null || change.changeKind === 'deleted')
                  )
              ),
              output: undefined,
              args: undefined
            },
            { toolCallId, hasError }
          ).renderBody
        : undefined
    renderBody = () => (
      <>
        {changes.map((change) => (
          <div key={change.filePath} className="flex items-center gap-2">
            <ClickableFilePath path={change.filePath} interactive={change.changeKind !== 'deleted'} />
            {diffAction(change)}
          </div>
        ))}
        {extras?.()}
      </>
    )
  } else if (showPanel && fileMutation) {
    renderBody = undefined
  } else if (changes[0]?.inOutput) {
    renderBody = () => <RecordedEditBody filePath={changes[0].filePath} output={rawOutput} />
  } else if (presentation.key === AgentToolsType.Write && changes.length) {
    renderBody = () => <AgentFileDiffView filePath={changes[0].filePath} hunks={changes[0].hunks} />
  } else if (deferredOutput && !isFile) {
    renderBody = () => <DeferredToolDetails resultRef={deferredOutput.$deferredToolResult} />
  }
  const hasMissingFallbackOutput = presentation.key === 'unknown-tool' && !deferredOutput && output == null
  const errorText =
    hasMissingFallbackOutput || shouldShowHeaderErrorText(toolName, canonicalTool, Boolean(renderBody))
      ? (propErrorText ?? extractToolErrorText(output))
      : undefined
  const { bodyInput } = presentation
  const renderDetails = bodyInput
    ? () => (
        <div className="flex flex-col gap-2">
          {bodyInput}
          {renderBody?.()}
        </div>
      )
    : renderBody
  const canShowInlineDetails = showInlineDetails && Boolean(renderDetails || (hasError && errorText?.trim()))
  const trailing =
    presentation.key === AgentToolsType.Write && phase === 'done' && !canonicalTool?.turnEnded && !changes.length ? (
      <span className="text-xs text-muted-foreground">{t('agent.diff.baseline_missing')}</span>
    ) : (
      presentation.headerTrailing
    )
  // Settled cards still refresh the terminal resource list when mounted.
  const shellExecutionAction = toolTaskId ? (
    <ShellExecutionActions
      toolCallId={toolCallId}
      toolTaskId={toolTaskId}
      running={isStreaming}
      hidden={phase !== 'running'}
    />
  ) : null
  const actionItems = [presentation.actions, openDiffAction, shellExecutionAction].filter(Boolean)
  const combinedActions =
    actionItems.length > 1 ? (
      <div className="flex items-center gap-1">
        {presentation.actions}
        {openDiffAction}
        {shellExecutionAction}
      </div>
    ) : (
      (actionItems[0] ?? null)
    )

  const shell = presentation.key === AgentToolsType.Bash || presentation.key === AgentToolsType.BashOutput
  const background = shell && toolCallId && use(BackgroundShellContext).has(toolCallId)
  const hasBackgroundTaskId = shell && isPlainRecord(output) && 'backgroundTaskId' in output && output.backgroundTaskId
  const statusIndicator =
    background && !hasError ? (
      <span className="shrink-0 text-xs">{t('message.tools.agent_background')}</span>
    ) : canonicalTool?.turnEnded || hasBackgroundTaskId ? (
      <span className="text-xs text-muted-foreground">{t('local_agents.tool_result_unknown')}</span>
    ) : shell && phase === 'running' ? (
      <span className="shrink-0 text-xs text-muted-foreground">{t('message.tools.status.running')}</span>
    ) : status && (status !== 'done' || hasError || openFlowOnClick) ? (
      <ToolStatusIndicator status={displayStatus ?? status} hasError={hasError} errorText={errorText} />
    ) : null
  const showBashElapsed =
    presentation.key === AgentToolsType.Bash &&
    status === 'invoking' &&
    !hasError &&
    !background &&
    !canonicalTool?.turnEnded &&
    !hasBackgroundTaskId
  const statusCluster =
    statusIndicator || showBashElapsed ? (
      <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
        {statusIndicator}
        {showBashElapsed && <BashElapsedTime key={toolCallId} />}
      </div>
    ) : null

  const compactPreview = use(CompactLivePreviewContext)
  const isLiveStreaming = isStreaming && !canonicalTool?.turnEnded
  const showPreview =
    !compactPreview && !canonicalTool?.turnEnded && !background && (isStreaming || phase === 'running')
  const inlineContent = !compactPreview ? presentation.inlineContent : undefined

  return withToolFault(
    <ToolRowFrame
      phase={phase}
      variant="agent"
      className={shell && showPreview ? 'rounded-lg bg-muted/50 px-3 py-1' : undefined}
      preview={inlineContent ?? (showPreview ? presentation.preview : undefined)}
      chevron={canShowInlineDetails ? 'always' : 'none'}
      isStreaming={isLiveStreaming}
      disclosureKey={toolCallId ? `agent-tool:${toolCallId}` : undefined}
      defaultExpanded={
        !compactPreview &&
        (presentation.key === AgentToolsType.ExitPlanMode || (isStreaming && toolName === AgentToolsType.Workflow))
      }
      expandable={canShowInlineDetails}
      errorText={hasError ? errorText : undefined}
      contentTestId={`collapse-content-${presentation.key}`}
      headerClassName={presentation.headerClassName}
      bodyClassName={cn(
        presentation.bodyClassName,
        shell && 'max-h-none overflow-visible',
        shell && showPreview && 'mt-0 rounded-none bg-transparent p-0'
      )}
      actions={combinedActions}
      interactiveHeader={presentation.interactiveHeader}
      headerLink={presentation.headerLink}
      headerTrailing={
        trailing || (presentation.headerLink && statusIndicator) ? (
          <div className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
            {trailing}
            {presentation.headerLink ? statusIndicator : null}
          </div>
        ) : undefined
      }
      header={
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <div className="min-w-0">{presentation.header}</div>
            {!presentation.headerLink && statusCluster}
          </div>
        </div>
      }
      renderBody={canShowInlineDetails ? renderDetails : undefined}
    />,
    'h-7'
  )
}
