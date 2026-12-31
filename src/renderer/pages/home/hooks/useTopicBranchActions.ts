import { useCallback } from 'react'

import { useMutation } from '@data/hooks/useDataApi'
import { useTopicStreamStatus } from '@renderer/hooks/useTopicStreamStatus'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { messageEditingSessionService } from '@renderer/services/MessageEditingSessionService'

import { getTopicBranchCachePaths } from './useTopicMessagesCache'

export function useTopicBranchActions(topicId: string) {
  const { isPending, status } = useTopicStreamStatus(topicId)
  const branchCachePaths = getTopicBranchCachePaths(topicId)
  const { trigger: reserveBranchTrigger } = useMutation('POST', '/messages/:id/branches', {
    refresh: branchCachePaths
  })
  const { trigger: deleteBranchTrigger } = useMutation('DELETE', '/messages/:id/branch', {
    refresh: branchCachePaths
  })
  const { trigger: deleteReservedBranchTrigger } = useMutation('DELETE', '/messages/:id', {
    refresh: branchCachePaths
  })

  const reserveBranch = useCallback(
    async (anchorMessageId: string) => {
      const activate = !isPending && status !== 'awaiting-approval'
      await reserveBranchTrigger({
        params: { id: anchorMessageId },
        body: { activate }
      })

      if (activate) {
        void EventEmitter.emit(EVENT_NAMES.FOCUS_CHAT_COMPOSER, { topicId })
      }
    },
    [isPending, reserveBranchTrigger, status, topicId]
  )

  const deleteBranch = useCallback(
    async (messageId: string, awaitingInputOnly: boolean) => {
      const result = await (awaitingInputOnly
        ? deleteReservedBranchTrigger({ params: { id: messageId }, query: { awaitingInputOnly: true } })
        : deleteBranchTrigger({ params: { id: messageId }, query: { topicId } }))
      const deletedIds = result?.deletedIds ?? [messageId]
      messageEditingSessionService.invalidateMessages(deletedIds, topicId)
      return result
    },
    [deleteBranchTrigger, deleteReservedBranchTrigger, topicId]
  )

  return { reserveBranch, deleteBranch }
}
