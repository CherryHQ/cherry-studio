import { useTranslation } from 'react-i18next'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { ShellExecutionActions } from '@renderer/components/terminal/ShellExecutionActions'
import { SESSION_CREATE_TOOL_NAME, SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'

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
    toolName === AgentToolsType.Write ||
    toolName === AgentToolsType.Edit ||
    toolName === AgentToolsType.MultiEdit ||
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

  const isCustomSessionCreate = canonicalTool?.kind === 'custom' && canonicalTool.customType === 'cherry:session_create'
  const isCustomSessionSend = canonicalTool?.kind === 'custom' && canonicalTool.customType === 'cherry:session_send'
  const isCustomToMarkdown = canonicalTool?.kind === 'custom' && canonicalTool.customType === 'cherry:to_markdown'

  const presentation: ResolvedAgentToolPresentation =
    isCustomSessionCreate ||
    (isCherrySessionTool &&
      (toolName === SESSION_CREATE_TOOL_NAME || toolName === `mcp__cherry-tools__${SESSION_CREATE_TOOL_NAME}`))
      ? SessionCreateTool({ input, output, hasError, isStreaming, status })
      : isCustomSessionSend ||
          (isCherrySessionTool &&
            (toolName === SESSION_SEND_TOOL_NAME || toolName === `mcp__cherry-tools__${SESSION_SEND_TOOL_NAME}`))
        ? SessionSendTool({ input, output, hasError, isStreaming, status })
        : isCustomToMarkdown || toolName === TO_MARKDOWN_RUNTIME_TOOL_NAME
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

  const statusIndicator = canonicalTool?.turnEnded ? (
    <span className="text-muted-foreground text-xs">{t('local_agents.tool_result_unknown')}</span>
  ) : status && (status !== 'done' || hasError || openFlowOnClick) ? (
    <ToolStatusIndicator status={displayStatus ?? status} hasError={hasError} errorText={errorText} />
  ) : null

  return (
    <ToolRowFrame
      phase={mapStatusToPhase(displayStatus ?? status, hasError)}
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
      actions={
        toolTaskId ? (
          <div className="flex items-center gap-1">
            {presentation.actions}
            <ShellExecutionActions toolCallId={toolCallId} toolTaskId={toolTaskId} running={isStreaming} />
          </div>
        ) : (
          presentation.actions
        )
      }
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
