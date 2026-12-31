import { useCallback } from 'react'

import { useMutation, useWriteCache } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'

const logger = loggerService.withContext('useConversationRestore')

// An inactive detail query cannot revalidate its archived NOT_FOUND when Undo refreshes the list.
export function useRestoreTopic() {
  const writeCache = useWriteCache()
  const { trigger } = useMutation('POST', '/topics/:id/restore', {
    refresh: ({ args }) => ['/topics', `/topics/${args!.params.id}`]
  })

  return useCallback(
    async (topicId: string) => {
      const topic = await trigger({ params: { id: topicId } })
      try {
        await writeCache(`/topics/${topicId}`, topic)
      } catch (error) {
        logger.warn('Failed to refresh restored topic', error as Error, { topicId })
      }
      return topic
    },
    [trigger, writeCache]
  )
}

// Group undo refreshes the affected lists once, after all sessions have been restored.
export function useRestoreSessionForUndo() {
  const writeCache = useWriteCache()
  return useCallback(
    async (sessionId: string) => {
      const session = await ipcApi.request('ai.agent.session.restore', { sessionId })
      try {
        await writeCache(`/agent-sessions/${sessionId}`, session)
      } catch (error) {
        logger.warn('Failed to refresh restored session', error as Error, { sessionId })
      }
      return session
    },
    [writeCache]
  )
}
