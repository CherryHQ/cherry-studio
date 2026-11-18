import { useMemo } from 'react'

import { useToolResult } from '@renderer/hooks/useToolResult'
import { extractOutputMetadata } from '@renderer/utils/message/toolOutput'
import {
  type DeferredToolOutput,
  envelopeDisplayExcerpt,
  isDeferredToolOutput,
  isPersistedToolOutput
} from '@shared/ai/transport'

import { useMessagePartsScopeId } from '../blocks/MessagePartsContext'
import { useOptionalMessageListTopicId } from '../MessageListProvider'
import type { ToolResponseLike } from './toolResponse'

export function useToolOutputReference(response: unknown, toolCallId?: string): DeferredToolOutput | undefined {
  const scopeMessageId = useMessagePartsScopeId()
  const topicId = useOptionalMessageListTopicId()
  return useMemo(() => {
    if (isDeferredToolOutput(response)) return response
    if (isPersistedToolOutput(response) && topicId && scopeMessageId && toolCallId) {
      const ref = response.$persistedToolOutput
      const deferred: DeferredToolOutput = {
        $deferredToolResult: { topicId, messageId: scopeMessageId, toolCallId },
        excerpt: envelopeDisplayExcerpt(ref)
      }
      if (ref.shape === 'entities') {
        deferred.skeleton = ref.skeleton
      }
      return deferred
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
    if (preview !== undefined) return { ...toolResponse, response: extractOutputMetadata(preview).response }
    const excerpt = deferredOutput.excerpt
    return {
      ...toolResponse,
      response: excerpt
        ? extractOutputMetadata([excerpt.head, '…', excerpt.tail].filter(Boolean).join('\n')).response
        : undefined
    }
  }, [deferredOutput, enabled, output, toolResponse])
  return { toolResponse: preview, deferredOutput, generation }
}
