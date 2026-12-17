import { FileDiff } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { Tooltip } from '@cherrystudio/ui'
import { ShellExecutionActions } from '@renderer/components/terminal/ShellExecutionActions'
import { SESSION_CREATE_TOOL_NAME, SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { TO_MARKDOWN_TOOL_NAME } from '@shared/ai/builtinTools'
import {
  buildRawMcpToolName,
  CHERRY_CUSTOM_TOOL_TYPE,
  isFileMutationToolName
} from '@shared/ai/tools/cherryToolIdentity'
import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'
import { isPlainRecord } from '@shared/utils/type'

import { useOptionalMessageListActions } from '../../MessageListProvider'
import { ToolRowFrame } from '../frame/ToolRowFrame'
import type { ToolExecutionState } from '../model/toolCallView'
import {
  AgentToolsType,
  type ResolvedAgentToolPresentation,
  TO_MARKDOWN_RUNTIME_TOOL_NAME,
  type ToolInput,
  type ToolOutput
} from '../shared/agentToolTypes'
import { DeferredToolDetails } from '../shared/DeferredToolDetails'
import { type ToolStatus, ToolStatusIndicator } from '../shared/GenericTools'
import { extractToolErrorText } from '../toolError'
import { useToolOutputReference } from '../useToolCallPreview'
import { SessionCreateTool } from './SessionCreateTool'
import { SessionSendTool } from './SessionSendTool'
import { SubagentTaskRow } from './SubagentTaskRow'
import { ToMarkdownTool } from './ToMarkdownTool'
import {
  isValidAgentToolsType,
  resolveAgentToolPresentation,
  resolveCanonicalToolPresentation
} from './toolRendererRegistry'
import { UnknownToolRenderer } from './UnknownToolRenderer'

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

function getCanonicalDiffBlocks(canonicalTool: CanonicalToolCall | undefined): { path: string }[] {
  const target = canonicalTool?.kind === 'custom' ? canonicalTool.fallback : canonicalTool
  if (target?.kind !== 'generic' || !Array.isArray(target.blocks)) return []
  return target.blocks.filter(
    (b): b is { type: 'diff'; path: string; newText: string } => b.type === 'diff' && Boolean(b.path?.trim())
  )
}

const LEGACY_DIFF_TOOL_NAMES = new Set<string>(['edit', 'multi_edit', 'multiedit', 'write'])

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
  const deferredOutput = useToolOutputReference(rawOutput, toolCallId)
  const output = isDeferredToolOutput(rawOutput) || isPersistedToolOutput(rawOutput) ? undefined : rawOutput
  const actions = useOptionalMessageListActions()
  const { t } = useTranslation()
  const displayStatus = status === 'invoking' && canonicalTool?.status === 'pending' ? 'pending' : status
  const openToolFlow =
    openFlowOnClick && actions?.openAgentToolFlow && toolCallId
      ? () =>
          actions.openAgentToolFlow?.({
            toolCallId,
            toolName,
            title: getAgentToolFlowTitle(toolName, input, canonicalTool)
          })
      : undefined
  if (openToolFlow) {
    const title = getAgentToolFlowTitle(toolName, input, canonicalTool) ?? t('agent.right_pane.info.subagents')
    const selected = actions?.isAgentToolFlowActive ? actions.isAgentToolFlowActive(toolCallId ?? '') : undefined
    return (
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
      />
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
    toolName === buildRawMcpToolName('cherry_tools', TO_MARKDOWN_TOOL_NAME) ||
    toolName === `builtin_${TO_MARKDOWN_TOOL_NAME}`
  const isCherryToMarkdown = isCustomToMarkdown || isCherryToMarkdownTool || isQualifiedToMarkdown

  const presentation: ResolvedAgentToolPresentation =
    isCustomSessionCreate || (isCherrySessionTool && toolName === SESSION_CREATE_TOOL_NAME)
      ? SessionCreateTool({ input, output, hasError, isStreaming, status })
      : isCustomSessionSend || (isCherrySessionTool && toolName === SESSION_SEND_TOOL_NAME)
        ? SessionSendTool({ input, output, hasError, isStreaming, status })
        : isCherryToMarkdown
          ? ToMarkdownTool({ input, output })
          : canonicalTool
            ? resolveCanonicalToolPresentation(canonicalTool, {
                output,
                hasError,
                toolCallId,
                status: displayStatus ?? status
              })
            : isValidAgentToolsType(toolName)
              ? resolveAgentToolPresentation(toolName, input ?? {}, output, hasError)
              : UnknownToolRenderer({ toolName: toolName ?? 'Tool', input, output })

  const hasPresentationBody = Boolean(deferredOutput) || Boolean(presentation.renderBody)
  const hasMissingFallbackOutput = presentation.key === 'unknown-tool' && !deferredOutput && output == null
  const errorText =
    hasMissingFallbackOutput || shouldShowHeaderErrorText(toolName, canonicalTool, hasPresentationBody)
      ? (propErrorText ?? extractToolErrorText(output))
      : undefined
  const renderBody = deferredOutput
    ? () => <DeferredToolDetails resultRef={deferredOutput.$deferredToolResult} />
    : presentation.renderBody
  const canShowInlineDetails = showInlineDetails && Boolean(renderBody)

  const phase = mapStatusToPhase(displayStatus ?? status, hasError)
  const canonicalDiffBlocks = getCanonicalDiffBlocks(canonicalTool)
  const lowerToolName = toolName?.toLowerCase()
  const isFileEditTool =
    canonicalTool?.kind === 'edit' ||
    canonicalTool?.kind === 'multi_edit' ||
    canonicalTool?.kind === 'write' ||
    canonicalDiffBlocks.length > 0 ||
    (lowerToolName ? LEGACY_DIFF_TOOL_NAMES.has(lowerToolName) : false)
  const rawInput: unknown = input
  const editFilePath =
    canonicalTool &&
    (canonicalTool.kind === 'edit' || canonicalTool.kind === 'multi_edit' || canonicalTool.kind === 'write')
      ? canonicalTool.filePath
      : canonicalDiffBlocks[0]?.path
        ? canonicalDiffBlocks[0].path
        : isPlainRecord(rawInput) && typeof rawInput.file_path === 'string'
          ? rawInput.file_path
          : isPlainRecord(rawInput) && typeof rawInput.path === 'string'
            ? rawInput.path
            : undefined
  const openDiffAction =
    isFileEditTool &&
    actions?.openDiffReview &&
    toolCallId &&
    !hasError &&
    !isStreaming &&
    !canonicalTool?.turnEnded &&
    phase === 'done' ? (
      <Tooltip content={t('agent.diff.open_in_panel')} delay={600}>
        <button
          type="button"
          data-testid={`open-tool-diff-${toolCallId}`}
          aria-label={t('agent.diff.open_in_panel')}
          onClick={(event) => {
            event.stopPropagation()
            actions.openDiffReview?.({
              kind: 'tool-call',
              toolCallId,
              filePath: editFilePath
            })
          }}
          className="inline-flex size-6 cursor-pointer items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent/60 hover:text-foreground">
          <FileDiff aria-hidden="true" className="size-3.5 shrink-0" />
        </button>
      </Tooltip>
    ) : null
  const shellExecutionAction = toolTaskId ? (
    <ShellExecutionActions toolCallId={toolCallId} toolTaskId={toolTaskId} running={isStreaming} />
  ) : null
  const hasMultipleActions = [presentation.actions, openDiffAction, shellExecutionAction].filter(Boolean).length > 1
  const combinedActions =
    hasMultipleActions || shellExecutionAction ? (
      <div className="flex items-center gap-1">
        {presentation.actions}
        {openDiffAction}
        {shellExecutionAction}
      </div>
    ) : (
      (presentation.actions ?? openDiffAction)
    )

  const statusIndicator = canonicalTool?.turnEnded ? (
    <span className="text-muted-foreground text-xs">{t('local_agents.tool_result_unknown')}</span>
  ) : status && (status !== 'done' || hasError || openFlowOnClick) ? (
    <ToolStatusIndicator status={displayStatus ?? status} hasError={hasError} errorText={errorText} />
  ) : null

  return (
    <ToolRowFrame
      phase={phase}
      variant="agent"
      chevron="none"
      isStreaming={isStreaming && !canonicalTool?.turnEnded}
      disclosureKey={toolCallId ? `agent-tool:${toolCallId}` : undefined}
      defaultExpanded={isStreaming && toolName === AgentToolsType.Workflow}
      expandable={canShowInlineDetails}
      errorText={hasError ? errorText : undefined}
      contentTestId={`collapse-content-${presentation.key}`}
      headerClassName={presentation.headerClassName}
      bodyClassName={presentation.bodyClassName}
      actions={combinedActions}
      headerLink={presentation.headerLink}
      headerTrailing={
        presentation.headerTrailing || (presentation.headerLink && statusIndicator) ? (
          <div className="flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
            {presentation.headerTrailing}
            {presentation.headerLink ? statusIndicator : null}
          </div>
        ) : undefined
      }
      header={
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            <div className="min-w-0">{presentation.header}</div>
            {!presentation.headerLink && statusIndicator}
          </div>
        </div>
      }
      renderBody={canShowInlineDetails ? renderBody : undefined}
    />
  )
}
