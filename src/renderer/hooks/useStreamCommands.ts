import type { ChatRequestOptions, FileUIPart } from 'ai'
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react'

import { useLatest } from '@renderer/hooks/useLatest'
import { ipcApi } from '@renderer/ipc'
import {
  getStreamBlockedMessage,
  messageProjectionService,
  streamDispatchService
} from '@renderer/services/aiTransport'
import type { ExecutionId } from '@shared/ai/executionIdentity'
import type { AiChatRequestBody, AiStreamOpenRequest } from '@shared/ai/transport'

/**
 * `cause` is the stored error part data when available, so provider status and body survive.
 * `executionId` is the failed execution's model; absent when dispatch itself fails.
 */
export type StreamErrorHandler = (error: Error, cause: unknown, executionId?: ExecutionId) => void

export function useStreamCommands(topicId: string, onError?: StreamErrorHandler) {
  const errorHandler = useLatest(onError)
  const owner = useMemo(() => ({ topicId }), [topicId])
  const currentOwner = useLatest(owner)
  const dispatch = useCallback(
    async (request: AiStreamOpenRequest) => {
      const result = await streamDispatchService.dispatch(topicId, request)
      if (currentOwner.current !== owner) return false
      if (!result.ok) {
        errorHandler.current?.(result.error, result.error)
        return false
      }
      if (result.ack.mode === 'blocked') {
        const blocked = new Error(getStreamBlockedMessage(result.ack))
        errorHandler.current?.(blocked, blocked)
        return false
      }
      return true
    },
    [owner, topicId, errorHandler, currentOwner]
  )
  const sendMessage = useCallback(
    async (message?: { text: string; files?: FileUIPart[] }, options?: ChatRequestOptions) => {
      const body = (options?.body ?? {}) as Partial<AiChatRequestBody>
      const parts = body.userMessageParts ?? [
        ...(message?.files ?? []),
        ...(message ? [{ type: 'text' as const, text: message.text }] : [])
      ]
      return dispatch({
        trigger: 'submit-message',
        topicId,
        userMessageParts: parts,
        parentAnchorId: body.parentAnchorId,
        mentionedModelIds: body.mentionedModels,
        reasoningEffort: body.reasoningEffort,
        serviceTier: body.serviceTier,
        ...(body.fastMode ? { fastMode: true } : {}),
        ...(body.followUp ? { followUp: true } : {}),
        ...(body.oneShot ? { oneShot: true } : {})
      })
    },
    [dispatch, topicId]
  )
  const regenerate = useCallback(
    async (options?: ChatRequestOptions) => {
      const body = (options?.body ?? {}) as Partial<AiChatRequestBody>
      await dispatch({
        trigger: 'regenerate-message',
        topicId,
        parentAnchorId: body.parentAnchorId ?? '',
        mentionedModelIds: body.mentionedModels,
        reasoningEffort: body.reasoningEffort,
        serviceTier: body.serviceTier,
        ...(body.fastMode ? { fastMode: true } : {})
      })
    },
    [dispatch, topicId]
  )
  const stop = useCallback(async () => {
    if (topicId) await ipcApi.request('ai.stream.abort', { topicId })
  }, [topicId])
  return useMemo(() => ({ sendMessage, regenerate, stop }), [sendMessage, regenerate, stop])
}

export function useProjectedStream(topicId: string, onError?: StreamErrorHandler) {
  const commands = useStreamCommands(topicId, onError)
  const errorHandler = useLatest(onError)
  const target = useMemo(() => ({ kind: 'topic' as const, topicId }), [topicId])
  const view = useSyncExternalStore(
    useCallback(
      (listener) => (topicId ? messageProjectionService.subscribe(target, listener) : () => {}),
      [target, topicId]
    ),
    useCallback(() => messageProjectionService.getSnapshot(target).view, [target])
  )
  const reported = useRef(new Set<number>())
  useEffect(() => {
    reported.current.clear()
  }, [topicId])

  useEffect(() => {
    if (!errorHandler.current || view?.kind !== 'topic') return
    for (const execution of view.executions) {
      if (
        (execution.status !== 'error' && execution.status !== 'unresolved') ||
        reported.current.has(execution.attemptId)
      )
        continue
      reported.current.add(execution.attemptId)
      const message = view.messages.find((item) => item.id === execution.messageId)
      const part = message?.parts.find((item) => item.type === 'data-error')
      if (part?.type !== 'data-error') continue
      const failure = new Error(part.data.message ?? 'Stream error')
      errorHandler.current?.(failure, part.data, execution.executionId)
    }
  }, [view, errorHandler])

  return { ...commands, projection: view?.kind === 'topic' ? view : null }
}
