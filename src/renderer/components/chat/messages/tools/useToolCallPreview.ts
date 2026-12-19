import { useMemo } from 'react'

import { loggerService } from '@logger'
import { useToolResult } from '@renderer/hooks/useToolResult'
import { ipcApi } from '@renderer/ipc'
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
import {
  getToolCallOutput,
  getToolCallRawOutput,
  type ToolCallView,
  type ToolExecutionState
} from './model/toolCallView'

const logger = loggerService.withContext('ToolCallPreview')

export async function resolveToolOutputForCopy(
  view: ToolCallView,
  deferredOutput?: DeferredToolOutput
): Promise<unknown> {
  const output = getToolCallOutput(view)
  const ref = deferredOutput?.$deferredToolResult ?? (output?.storage === 'inline' ? output.fullResultRef : undefined)
  if (ref) {
    try {
      const result = await ipcApi.request('ai.tool.get_result', { ...ref, purpose: 'full' })
      if (result.status !== 'ready' || result.purpose !== 'full') throw new Error(result.status)
      return result.output
    } catch (error) {
      if (deferredOutput) throw error
      logger.warn('Full tool result unavailable, copying inline preview', error as Error)
    }
  }
  return getToolCallRawOutput(view)
}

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

/** Resolve any deferred tool output ref inside `view.execution` to an inline normalized preview. */
export function useToolCallPreview(view: ToolCallView, enabled = true) {
  const rawOutput = getToolCallRawOutput(view)
  const deferredOutput = useToolOutputReference(rawOutput, view.identity.toolCallId)
  const { output, generation } = useToolResult(enabled ? deferredOutput?.$deferredToolResult : undefined, 'preview')

  const previewView = useMemo(() => {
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
    const preview = normalizeToolOutput({ rawOutput: nextRaw }) ?? {
      storage: 'inline',
      raw: undefined,
      isError: view.execution.phase === 'error'
    }

    const nextOutput =
      preview.storage === 'inline' ? { ...preview, fullResultRef: deferredOutput.$deferredToolResult } : preview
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

  return { view: previewView, deferredOutput, generation }
}
