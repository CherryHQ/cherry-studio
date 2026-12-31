import { useCallback } from 'react'

import { useWriteCache } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'

const logger = loggerService.withContext('useConversationRestore')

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
