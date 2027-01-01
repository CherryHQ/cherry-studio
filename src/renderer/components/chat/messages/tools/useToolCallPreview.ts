import { useMemo } from 'react'

import { useToolResult } from '@renderer/hooks/useToolResult'
import { normalizeToolOutputResponse } from '@renderer/utils/message/toolOutput'
import {
  type DeferredToolOutput,
  type DeferredToolResultRef,
  envelopeDisplayExcerpt,
  isDeferredToolOutput,
  isPersistedToolOutput
} from '@shared/ai/transport'
import { isPlainRecord } from '@shared/utils/type'

import { useMessagePartsScopeId } from '../blocks/MessagePartsContext'
import { useOptionalMessageListTopicId } from '../MessageListProvider'
import { normalizeToolOutput } from './model/normalizeToolOutput'
import { getToolCallRawOutput, type ToolCallView, type ToolExecutionState } from './model/toolCallView'

const TOOL_RESULT_MEDIA_PREFIX = 'cherry-media://tool-result/'
const NON_NEGATIVE_INT_RE = /^(0|[1-9]\d*)$/

function parseProjectedToolMediaUrl(uri: string): DeferredToolResultRef | undefined {
  if (!uri.startsWith(TOOL_RESULT_MEDIA_PREFIX)) return undefined
  try {
    const url = new URL(uri)
    if (url.protocol !== 'cherry-media:' || url.hostname !== 'tool-result') return undefined
    const segments = url.pathname.slice(1).split('/')
    const isImage = segments.length === 4 && NON_NEGATIVE_INT_RE.test(segments[3])
    const isBlob = segments.length === 5 && segments[3] === 'blob' && NON_NEGATIVE_INT_RE.test(segments[4])
    if (!isImage && !isBlob) return undefined
    const topicId = decodeURIComponent(segments[0])
    const messageId = decodeURIComponent(segments[1])
    const toolCallId = decodeURIComponent(segments[2])
    if (!topicId || !messageId || !toolCallId) return undefined
    const partId = url.searchParams.get('part') || undefined
    return { topicId, messageId, toolCallId, ...(partId ? { partId } : {}) }
  } catch {
    return undefined
  }
}

/**
 * Recover the owning `DeferredToolResultRef` from an inline MCP output whose binary media
 * was projected into `cherry-media://tool-result/...` links, so Copy can request `purpose: 'full'`.
 */
export function extractProjectedToolMediaRef(response: unknown): DeferredToolResultRef | undefined {
  if (!response || typeof response !== 'object') return undefined
  const items = Array.isArray(response)
    ? response
    : isPlainRecord(response) && Array.isArray(response.content)
      ? response.content
      : [response]
  for (const raw of items) {
    const item = isPlainRecord(raw) && raw.type === 'content' && isPlainRecord(raw.content) ? raw.content : raw
    if (!isPlainRecord(item) || item.type !== 'resource_link' || typeof item.uri !== 'string') continue
    const ref = parseProjectedToolMediaUrl(item.uri)
    if (ref) return ref
  }
  return undefined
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
  const { output, state, generation } = useToolResult(
    enabled ? deferredOutput?.$deferredToolResult : undefined,
    'preview'
  )
  const previewTruncated = state.status === 'ready' && state.purpose === 'preview' && state.truncated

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

  return { view: previewView, deferredOutput, previewTruncated, generation }
}
