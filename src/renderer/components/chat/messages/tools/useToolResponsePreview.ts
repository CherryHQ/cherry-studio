import { useMemo } from 'react'

import { useToolResult } from '@renderer/hooks/useToolResult'
import { normalizeToolOutputResponse } from '@renderer/utils/message/toolOutput'
import {
  type DeferredToolOutput,
  envelopeDisplayExcerpt,
  isDeferredToolOutput,
  isPersistedToolOutput
} from '@shared/ai/transport'

import { useMessagePartsScopeId } from '../blocks/MessagePartsContext'
import { useOptionalMessageListTopicId } from '../MessageListProvider'
import { normalizeToolOutput } from './model/normalizeToolOutput'
import { getToolCallRawOutput, type ToolCallView, type ToolExecutionState } from './model/toolCallView'
import type { ToolResponseLike } from './toolResponse'

export function useToolOutputReference(response: unknown, toolCallId?: string): DeferredToolOutput | undefined {
  const scopeMessageId = useMessagePartsScopeId()
  const topicId = useOptionalMessageListTopicId()
  return useMemo(() => {
    if (isDeferredToolOutput(response)) return response
    if (isPersistedToolOutput(response) && topicId && scopeMessageId && toolCallId) {
      const ref = response.$persistedToolOutput
      return {
        $deferredToolResult: { topicId, messageId: scopeMessageId, toolCallId },
        excerpt: envelopeDisplayExcerpt(ref),
        ...(ref.shape === 'entities' ? { skeleton: ref.skeleton } : {})
      }
    }
    return undefined
  }, [response, scopeMessageId, toolCallId, topicId])
}

export function useToolResponsePreview<T extends ToolResponseLike>(toolResponse: T, enabled = true) {
  const deferredOutput = useToolOutputReference(toolResponse.response, toolResponse.toolCallId)
  const { output, generation } = useToolResult(enabled ? deferredOutput?.$deferredToolResult : undefined, 'preview')
  const preview = useMemo(() => {
    if (!enabled || !deferredOutput) return toolResponse
    const preview = output ?? deferredOutput.skeleton
    if (preview !== undefined) return { ...toolResponse, response: normalizeToolOutputResponse(preview) }
    const excerpt = deferredOutput.excerpt
    return {
      ...toolResponse,
      response: excerpt
        ? normalizeToolOutputResponse([excerpt.head, '…', excerpt.tail].filter(Boolean).join('\n'))
        : undefined
    }
  }, [deferredOutput, enabled, output, toolResponse])
  return { toolResponse: preview, deferredOutput, generation }
}

/** Resolve any deferred tool output ref inside `view.execution` to an inline normalized preview. */
export function useToolCallPreview(view: ToolCallView, enabled = true): ToolCallView {
  const rawOutput = getToolCallRawOutput(view)
  const deferredOutput = useToolOutputReference(rawOutput, view.identity.toolCallId)
  const { output } = useToolResult(enabled ? deferredOutput?.$deferredToolResult : undefined, 'preview')

  return useMemo(() => {
    if (!enabled || !deferredOutput) return view
    const resolved = output ?? deferredOutput.skeleton
    const excerpt = deferredOutput.excerpt
    const fallbackText = excerpt ? [excerpt.head, '…', excerpt.tail].filter(Boolean).join('\n') : undefined
    const nextRaw =
      resolved !== undefined
        ? normalizeToolOutputResponse(resolved)
        : fallbackText
          ? normalizeToolOutputResponse(fallbackText)
          : undefined
    const nextOutput = normalizeToolOutput({ rawOutput: nextRaw }) ?? {
      storage: 'inline',
      raw: undefined,
      isError: view.execution.phase === 'error'
    }

    let nextExecution: ToolExecutionState
    switch (view.execution.phase) {
      case 'running':
        nextExecution = { phase: 'running', preliminaryOutput: nextOutput }
        break
      case 'done':
        nextExecution = { phase: 'done', output: nextOutput }
        break
      case 'error':
        nextExecution = {
          phase: 'error',
          ...(view.execution.errorText ? { errorText: view.execution.errorText } : {}),
          output: nextOutput
        }
        break
      case 'denied':
        nextExecution = {
          phase: 'denied',
          ...(view.execution.reason ? { reason: view.execution.reason } : {}),
          output: nextOutput
        }
        break
      case 'aborted':
        nextExecution = { phase: 'aborted', output: nextOutput }
        break
      default:
        return view
    }
    return { ...view, execution: nextExecution }
  }, [deferredOutput, enabled, output, view])
}
