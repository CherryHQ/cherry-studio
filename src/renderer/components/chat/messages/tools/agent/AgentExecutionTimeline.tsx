import { use, useDeferredValue, useMemo } from 'react'

import { useScopedPartsMap } from '@renderer/components/chat/messages/blocks/MessagePartsContext'
import type { NormalToolResponse } from '@renderer/types/mcpTool'
import { isPlainRecord } from '@shared/utils/type'

import { SubagentStatusContext } from '../../blocks/SubagentStatusContext'
import { parsePartialToolInput } from '../model/textBudget'
import { AgentToolsType, isAskUserQuestionToolName } from '../shared/agentToolTypes'
import { getEffectiveStatus, StreamingContext } from '../shared/GenericTools'
import { ToolApprovalOutcome } from '../shared/ToolApprovalOutcome'
import { isSubagentToolResponse, isToolPartAwaitingApproval } from '../toolResponse'
import { useToolResponsePreview } from '../useToolResponsePreview'
import { AgentToolCallCard } from './AgentToolCallCard'
import { AskUserQuestionCard } from './AskUserQuestionCard'
import { isCherrySessionToolResponse } from './sessionToolResult'

export function AgentExecutionTimeline({ toolResponse: originalResponse }: { toolResponse: NormalToolResponse }) {
  const name = originalResponse.tool.name
  const { toolResponse } = useToolResponsePreview(
    originalResponse,
    isAskUserQuestionToolName(name) ||
      isSubagentToolResponse(originalResponse) ||
      name === AgentToolsType.WebSearch ||
      name === AgentToolsType.WebFetch ||
      name === AgentToolsType.ToolSearch ||
      isCherrySessionToolResponse(originalResponse)
  )
  const { arguments: args, response, tool, status, partialArguments } = toolResponse

  const partsMap = useScopedPartsMap()
  const awaitingApproval = isToolPartAwaitingApproval(partsMap, toolResponse.toolCallId)

  const isSubagentTool = isSubagentToolResponse(toolResponse)
  const taskStatus = isSubagentTool ? use(SubagentStatusContext)(toolResponse.toolCallId, status) : undefined

  const deferredPartialArguments = useDeferredValue(partialArguments)
  const parsedPartialArgs = useMemo(() => {
    const parsed = parsePartialToolInput(deferredPartialArguments)
    return isPlainRecord(parsed) ? parsed : undefined
  }, [deferredPartialArguments])

  if (isAskUserQuestionToolName(tool?.name)) {
    if (toolResponse.approval?.approved === false) {
      return <ToolApprovalOutcome approval={toolResponse.approval} />
    }
    const isLoading = status === 'streaming' || status === 'invoking'
    return (
      <StreamingContext value={isLoading}>
        <AskUserQuestionCard toolResponse={toolResponse} />
      </StreamingContext>
    )
  }

  const effectiveStatus = taskStatus ?? getEffectiveStatus(status, awaitingApproval)

  if (effectiveStatus === 'waiting') {
    return null
  }

  const isLoading = effectiveStatus === 'streaming' || effectiveStatus === 'invoking'
  const hasError =
    effectiveStatus === 'error' ||
    toolResponse.canonicalTool?.status === 'failed' ||
    (isPlainRecord(response) && response.isError === true)

  return (
    <>
      <AgentToolCallCard
        toolCallId={toolResponse.toolCallId}
        toolName={tool?.name}
        input={args ?? parsedPartialArgs}
        output={response}
        canonicalTool={toolResponse.canonicalTool}
        isStreaming={isLoading}
        status={effectiveStatus}
        hasError={hasError}
        isCherrySessionTool={isCherrySessionToolResponse(toolResponse)}
        openFlowOnClick={isSubagentTool}
        showInlineDetails={!isSubagentTool}
      />
      <ToolApprovalOutcome approval={toolResponse.approval} />
    </>
  )
}
