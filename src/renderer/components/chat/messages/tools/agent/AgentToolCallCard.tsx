import { useTranslation } from 'react-i18next'

import type { CanonicalToolCall } from '@cherrystudio/agent-runtime/tools'
import { SESSION_CREATE_TOOL_NAME, SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { isDeferredToolOutput, isPersistedToolOutput } from '@shared/ai/transport'

import { useOptionalMessageListActions } from '../../MessageListProvider'
import {
  AgentToolsType,
  TO_MARKDOWN_RUNTIME_TOOL_NAME,
  type ToolInput,
  type ToolOutput
} from '../shared/agentToolTypes'
import { DeferredToolDetails } from '../shared/DeferredToolDetails'
import { type ToolStatus, ToolStatusIndicator } from '../shared/GenericTools'
import type { ToolDisclosureItem } from '../shared/ToolDisclosure'
import { extractToolErrorText } from '../toolError'
import { useToolOutputReference } from '../useToolResponsePreview'
import { AgentToolDisclosure, AgentToolDisclosureLabel } from './AgentToolDisclosure'
import { SessionCreateTool } from './SessionCreateTool'
import { SessionSendTool } from './SessionSendTool'
import { SubagentTaskRow } from './SubagentTaskRow'
import { ToMarkdownTool } from './ToMarkdownTool'
import { isValidAgentToolsType, renderCanonicalTool, renderTool } from './toolRendererRegistry'
import { UnknownToolRenderer } from './UnknownToolRenderer'

function shouldShowHeaderErrorText(
  toolName: string | undefined,
  canonicalTool: CanonicalToolCall | undefined,
  renderedItem: ToolDisclosureItem
) {
  return (
    renderedItem.children === undefined ||
    renderedItem.children === null ||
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

type AgentToolCallCardProps = {
  toolCallId?: string
  toolName?: string
  input?: ToolInput | Record<string, unknown>
  output?: ToolOutput
  canonicalTool?: CanonicalToolCall
  isStreaming?: boolean
  status?: ToolStatus
  hasError?: boolean
  isCherrySessionTool?: boolean
  openFlowOnClick?: boolean
  showInlineDetails?: boolean
}

export function AgentToolCallCard(props: AgentToolCallCardProps) {
  // Tool-specific renderers may use different hooks as a call gains metadata.
  const canonicalKeySuffix =
    props.canonicalTool?.kind === 'custom'
      ? props.canonicalTool.customType
      : props.canonicalTool?.kind === 'task_control'
        ? props.canonicalTool.action
        : ''
  const renderer = props.canonicalTool
    ? `canonical:${props.canonicalTool.kind}:${canonicalKeySuffix}:${Boolean(props.openFlowOnClick)}`
    : JSON.stringify([props.toolName, props.isCherrySessionTool, Boolean(props.openFlowOnClick)])
  return <AgentToolCallCardContent key={renderer} {...props} />
}

function AgentToolCallCardContent({
  toolCallId,
  toolName,
  input,
  output: rawOutput,
  canonicalTool,
  isStreaming = false,
  status,
  hasError = false,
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
  const renderedItem =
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
            ? renderCanonicalTool(canonicalTool, { output, hasError, toolCallId, status: displayStatus ?? status })
            : isValidAgentToolsType(toolName)
              ? renderTool(toolName, input ?? {}, output, hasError)
              : UnknownToolRenderer({ toolName: toolName ?? 'Tool', input, output })

  const errorText = shouldShowHeaderErrorText(toolName, canonicalTool, renderedItem)
    ? extractToolErrorText(output)
    : undefined
  const bodyContent = deferredOutput ? (
    <DeferredToolDetails resultRef={deferredOutput.$deferredToolResult} />
  ) : hasError && errorText && renderedItem.children !== undefined && renderedItem.children !== null ? (
    <>
      <div
        role="alert"
        className="mb-2 whitespace-pre-wrap break-words rounded-md bg-destructive/10 px-2.5 py-1.5 text-destructive text-xs">
        {errorText}
      </div>
      {renderedItem.children}
    </>
  ) : (
    renderedItem.children
  )

  const toolContentItem: ToolDisclosureItem = {
    ...renderedItem,
    ...(bodyContent !== undefined ? { children: bodyContent } : {}),
    label: (
      <AgentToolDisclosureLabel
        label={
          <div className="flex min-w-0 items-center gap-1.5">
            <div className="min-w-0">{renderedItem.label}</div>
            {canonicalTool?.turnEnded ? (
              <span className="text-muted-foreground text-xs">{t('local_agents.tool_result_unknown')}</span>
            ) : (
              status &&
              (status !== 'done' || hasError || openFlowOnClick) && (
                <ToolStatusIndicator status={displayStatus ?? status} hasError={hasError} errorText={errorText} />
              )
            )}
          </div>
        }
      />
    ),
    classNames: {
      header: 'min-h-7 px-0 py-0.5 font-normal text-[13px] leading-5 text-muted-foreground'
    }
  }
  const canShowInlineDetails =
    showInlineDetails && toolContentItem.children !== undefined && toolContentItem.children !== null

  return (
    <AgentToolDisclosure
      className="w-full max-w-full rounded-none border-0 bg-transparent"
      defaultActiveKey={isStreaming && toolName === AgentToolsType.Workflow ? [String(renderedItem.key)] : []}
      isStreaming={isStreaming && !canonicalTool?.turnEnded}
      item={toolContentItem}
      onOpenDetails={openToolFlow}
      stateId={toolCallId}
      showInlineDetails={canShowInlineDetails}
    />
  )
}
