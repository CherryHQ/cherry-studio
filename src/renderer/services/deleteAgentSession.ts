import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import { getErrorMessage } from '@renderer/utils/error'
import { isAgentSessionPinnedError } from '@shared/ipc/errors/ai'

const logger = loggerService.withContext('deleteAgentSession')

export const AGENT_SESSION_DELETE_INVALIDATE_PATHS = [
  '/agent-sessions',
  '/agent-workspaces',
  '/pins',
  '/agent-channels'
]

export type DeleteAgentSessionResult =
  | { readonly status: 'succeeded' }
  | { readonly status: 'stale' }
  | { readonly status: 'failed'; readonly pinned: boolean; readonly error: unknown; readonly message: string }

export interface DeleteAgentSessionOptions {
  readonly permanent?: boolean
  readonly closeConversationTabs: (appId: 'agents', keys: readonly string[]) => void
  readonly invalidate: (paths: string[]) => Promise<unknown>
}

async function refreshAfterSessionDelete(
  sessionId: string,
  phase: 'after' | 'failed',
  invalidate: (paths: string[]) => Promise<unknown>
): Promise<void> {
  try {
    await invalidate(AGENT_SESSION_DELETE_INVALIDATE_PATHS)
  } catch (error) {
    logger.warn(`Failed to refresh after Agent Session deletion ${phase}`, error as Error, { sessionId })
  }
}

/**
 * Delete (soft or permanently) an Agent Session, close matching open tabs on
 * confirmed deletion, and perform best-effort cache invalidation.
 */
export async function deleteAgentSessionAndRefresh(
  sessionId: string,
  { permanent = false, closeConversationTabs, invalidate }: DeleteAgentSessionOptions
): Promise<DeleteAgentSessionResult> {
  try {
    const result = await ipcApi.request(permanent ? 'ai.agent.session.delete_permanently' : 'ai.agent.session.delete', {
      sessionIds: [sessionId]
    })
    const deleted = result.deletedIds.includes(sessionId)
    if (deleted) closeConversationTabs('agents', result.deletedIds)
    await refreshAfterSessionDelete(sessionId, 'after', invalidate)
    return deleted ? { status: 'succeeded' } : { status: 'stale' }
  } catch (error) {
    await refreshAfterSessionDelete(sessionId, 'failed', invalidate)
    return {
      status: 'failed',
      pinned: isAgentSessionPinnedError(error),
      error,
      message: getErrorMessage(error)
    }
  }
}
