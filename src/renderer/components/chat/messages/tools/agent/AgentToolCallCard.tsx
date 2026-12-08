import { useTranslation } from 'react-i18next'

import { SESSION_CREATE_TOOL_NAME, SESSION_SEND_TOOL_NAME } from '@shared/ai/agentSessionDelivery'
import { type ExternalToolPresentation, readExternalTool } from '@shared/ai/externalTool'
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
import { getExternalToolDisclosure } from './ExternalTool'
import { SessionCreateTool } from './SessionCreateTool'
import { SessionSendTool } from './SessionSendTool'
import { SubagentTaskRow } from './SubagentTaskRow'
import { ToMarkdownTool } from './ToMarkdownTool'
import { isValidAgentToolsType, renderTool } from './toolRendererRegistry'
import { UnknownToolRenderer } from './UnknownToolRenderer'

function shouldShowHeaderErrorText(toolName: string | undefined, renderedItem: ToolDisclosureItem) {
  return renderedItem.children === undefined || renderedItem.children === null || toolName === AgentToolsType.Write
}

function getAgentToolFlowTitle(toolName: string | undefined, input: ToolInput | Record<string, unknown> | undefined) {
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
  isStreaming?: boolean
  status?: ToolStatus
  hasError?: boolean
  isCherrySessionTool?: boolean
  openFlowOnClick?: boolean
  showInlineDetails?: boolean
}

export function AgentToolCallCard(props: AgentToolCallCardProps) {
  const externalTool = readExternalTool(props.toolName, props.input)
  // Tool-specific renderers may use different hooks as a call gains metadata.
  const renderer = externalTool ? 'external' : JSON.stringify([props.toolName, props.isCherrySessionTool])
  return <AgentToolCallCardContent key={renderer} {...props} externalTool={externalTool} />
}

function AgentToolCallCardContent({
  toolCallId,
  toolName,
  input,
  output: rawOutput,
  isStreaming = false,
  status,
  hasError = false,
  isCherrySessionTool = false,
  openFlowOnClick = false,
  showInlineDetails = true,
  externalTool
}: AgentToolCallCardProps & { externalTool: ExternalToolPresentation | undefined }) {
  const deferredOutput = useToolOutputReference(rawOutput, toolCallId)
  const output = isDeferredToolOutput(rawOutput) || isPersistedToolOutput(rawOutput) ? undefined : rawOutput
  const actions = useOptionalMessageListActions()
  const { t } = useTranslation()
  const displayStatus = status === 'invoking' && externalTool?.status === 'pending' ? 'pending' : status
  const renderedItem = externalTool
    ? getExternalToolDisclosure({ tool: externalTool, output: output ?? externalTool.rawOutput, toolCallId })
    : isCherrySessionTool &&
        (toolName === SESSION_CREATE_TOOL_NAME || toolName === `mcp__cherry-tools__${SESSION_CREATE_TOOL_NAME}`)
      ? SessionCreateTool({ input, output, hasError, isStreaming, status })
      : isCherrySessionTool &&
          (toolName === SESSION_SEND_TOOL_NAME || toolName === `mcp__cherry-tools__${SESSION_SEND_TOOL_NAME}`)
        ? SessionSendTool({ input, output, hasError, isStreaming, status })
        : isValidAgentToolsType(toolName)
          ? renderTool(toolName, input ?? {}, output, hasError)
          : toolName === TO_MARKDOWN_RUNTIME_TOOL_NAME
            ? ToMarkdownTool({ input, output })
            : UnknownToolRenderer({ toolName: toolName ?? 'Tool', input, output })
  const openToolFlow =
    openFlowOnClick && actions?.openAgentToolFlow && toolCallId
      ? () =>
          actions.openAgentToolFlow?.({
            toolCallId,
            toolName,
            title: getAgentToolFlowTitle(toolName, input)
          })
      : undefined
  if (openToolFlow) {
    const title = getAgentToolFlowTitle(toolName, input) ?? t('agent.right_pane.info.subagents')
    const selected = actions?.isAgentToolFlowActive?.(toolCallId ?? '') ?? false
    return (
      <SubagentTaskRow
        toolCallId={toolCallId}
        toolName={toolName}
        title={title}
        input={input}
        status={status}
        hasError={hasError}
        selected={selected}
        onOpenFlow={openToolFlow}
      />
    )
  }

  const errorText = shouldShowHeaderErrorText(toolName, renderedItem) ? extractToolErrorText(output) : undefined

  const toolContentItem: ToolDisclosureItem = {
    ...renderedItem,
    ...(deferredOutput ? { children: <DeferredToolDetails resultRef={deferredOutput.$deferredToolResult} /> } : {}),
    label: (
      <AgentToolDisclosureLabel
        label={
          <div className="flex min-w-0 items-center gap-1.5">
            <div className="min-w-0">{renderedItem.label}</div>
            {externalTool?.turnEnded ? (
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
      isStreaming={isStreaming && !externalTool?.turnEnded}
      item={toolContentItem}
      onOpenDetails={openToolFlow}
      stateId={toolCallId}
      showInlineDetails={canShowInlineDetails}
      unmountOnClose={!!deferredOutput}
    />
  )
}
