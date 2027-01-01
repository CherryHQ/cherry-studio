import { use, useDeferredValue, useMemo } from 'react'

import { TO_MARKDOWN_TOOL_NAME, WEB_FETCH_TOOL_NAME } from '@shared/ai/builtinTools'
import {
  CHERRY_CUSTOM_TOOL_TYPE,
  CHERRY_MCP_SERVER,
  LEGACY_CHERRY_MCP_SERVER,
  matchesCherryServer,
  stripCherryBuiltinPrefixes
} from '@shared/ai/tools/cherryToolIdentity'
import { isPlainRecord } from '@shared/utils/type'

import { SubagentStatusContext } from '../../blocks/SubagentStatusContext'
import { parsePartialToolInput } from '../model/textBudget'
import { getToolCallErrorText, getToolCallRawOutput, isToolCallError, type ToolCallView } from '../model/toolCallView'
import { NavigateToolInline } from '../NavigateTool'
import { AgentToolsType, isAskUserQuestionToolName, type ToolOutput } from '../shared/agentToolTypes'
import { StreamingContext, toolPhaseToStatus } from '../shared/GenericTools'
import { shouldPreviewDeferredToolMedia } from '../shared/mcpResultMedia'
import { ToolApprovalOutcome } from '../shared/ToolApprovalOutcome'
import { isSubagentToolCall } from '../toolResponse'
import { useToolCallPreview } from '../useToolCallPreview'
import { AgentToolCallCard } from './AgentToolCallCard'
import { AskUserQuestionCard } from './AskUserQuestionCard'
import { shouldPreviewDeferredReadImage } from './readToolImages'
import { isCherrySessionToolResponse } from './sessionToolResult'

export function AgentExecutionTimeline({ view: originalView }: { view: ToolCallView }) {
  const { wireName, displayName } = originalView.identity
  const webFetch = displayName === WEB_FETCH_TOOL_NAME || wireName === 'builtin_web_fetch'
  const shouldPreview =
    webFetch ||
    isAskUserQuestionToolName(wireName) ||
    isAskUserQuestionToolName(displayName) ||
    isSubagentToolCall(originalView) ||
    displayName === 'WebFetch' ||
    displayName === 'ToolSearch' ||
    wireName === 'mcp__app__navigate' ||
    displayName === 'mcp__app__navigate' ||
    wireName === 'mcp__assistant__navigate' ||
    displayName === 'mcp__assistant__navigate' ||
    isCherrySessionToolResponse(originalView) ||
    shouldPreviewDeferredReadImage(originalView) ||
    shouldPreviewDeferredToolMedia(originalView)

  const { view, deferredOutput, previewTruncated } = useToolCallPreview(originalView, shouldPreview)
  const { identity, canonical, execution, input, approval } = view
  const preview = getToolCallRawOutput(view)
  // The bounded text preview may drop entire pages. The citation skeleton retains their identities.
  const skeleton = deferredOutput?.skeleton
  const rawOutput =
    webFetch && Array.isArray(skeleton) && (!Array.isArray(preview) || skeleton.length > preview.length)
      ? skeleton
      : preview
  const isSubagentTool = isSubagentToolCall(view)
  const legacyStatus = toolPhaseToStatus(execution.phase)
  const lookupTaskStatus = use(SubagentStatusContext)
  const isShellTool =
    canonical?.kind === 'shell' ||
    identity.displayName === AgentToolsType.Bash ||
    identity.displayName === AgentToolsType.BashOutput
  const taskStatus = isSubagentTool || isShellTool ? lookupTaskStatus(identity.toolCallId, legacyStatus) : undefined

  const partialInput = execution.phase === 'streaming-input' ? execution.partialInput : undefined
  const deferredPartialInput = useDeferredValue(partialInput)
  const parsedPartialArgs = useMemo(() => {
    const parsed = parsePartialToolInput(deferredPartialInput)
    return isPlainRecord(parsed) ? parsed : undefined
  }, [deferredPartialInput])

  if (
    identity.wireName === 'mcp__app__navigate' ||
    identity.displayName === 'mcp__app__navigate' ||
    identity.wireName === 'mcp__assistant__navigate' ||
    identity.displayName === 'mcp__assistant__navigate'
  ) {
    const effectiveNavInput =
      input !== undefined && input !== null ? (input as Record<string, unknown>) : parsedPartialArgs
    return <NavigateToolInline variant="card" input={effectiveNavInput} output={rawOutput} />
  }

  if (isAskUserQuestionToolName(identity.wireName) || isAskUserQuestionToolName(identity.displayName)) {
    if (execution.phase === 'denied' || approval?.approved === false) {
      return (
        <ToolApprovalOutcome
          approval={
            approval ?? {
              approved: false,
              ...(execution.phase === 'denied' && execution.reason ? { reason: execution.reason } : {})
            }
          }
        />
      )
    }
    const isLoading = execution.phase === 'streaming-input' || execution.phase === 'running'
    return (
      <StreamingContext value={isLoading}>
        <AskUserQuestionCard view={view} />
      </StreamingContext>
    )
  }

  if (execution.phase === 'awaiting-approval') {
    return null
  }

  const effectiveStatus = taskStatus ?? legacyStatus
  const isLoading = effectiveStatus === 'streaming' || effectiveStatus === 'invoking'
  const hasError = isToolCallError(view) || effectiveStatus === 'error'
  const effectiveInput =
    input !== undefined && input !== null ? (input as Record<string, unknown> | string) : parsedPartialArgs

  const deniedApproval =
    approval ??
    (execution.phase === 'denied'
      ? { approved: false, ...(execution.reason ? { reason: execution.reason } : {}) }
      : undefined)

  const isCherryToMarkdownTool =
    (canonical?.kind === 'custom' && canonical.customType === CHERRY_CUSTOM_TOOL_TYPE.TO_MARKDOWN) ||
    ((!identity.mcp ||
      matchesCherryServer(identity.mcp.serverId, CHERRY_MCP_SERVER.FILES, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS]) ||
      matchesCherryServer(identity.mcp.serverName, CHERRY_MCP_SERVER.FILES, [LEGACY_CHERRY_MCP_SERVER.CHERRY_TOOLS])) &&
      stripCherryBuiltinPrefixes(identity.wireName) === TO_MARKDOWN_TOOL_NAME)

  return (
    <>
      <AgentToolCallCard
        toolCallId={identity.toolCallId}
        toolTaskId={wireName === 'bash' || wireName === 'powershell' ? identity.toolTaskId : undefined}
        toolName={webFetch ? AgentToolsType.WebFetch : identity.displayName}
        input={effectiveInput}
        output={rawOutput as ToolOutput | undefined}
        outputTruncated={previewTruncated}
        canonicalTool={canonical}
        isStreaming={isLoading}
        status={effectiveStatus}
        hasError={hasError}
        errorText={getToolCallErrorText(view)}
        isCherrySessionTool={isCherrySessionToolResponse(view)}
        isCherryToMarkdownTool={isCherryToMarkdownTool}
        openFlowOnClick={isSubagentTool}
        showInlineDetails={!isSubagentTool}
      />
      <ToolApprovalOutcome approval={deniedApproval} />
    </>
  )
}
