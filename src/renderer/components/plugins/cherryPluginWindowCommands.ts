import i18n from 'i18next'

import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import { invalidateDataApiCache } from '@renderer/data/hooks/useDataApi'
import { requestCloseConversationTabs } from '@renderer/hooks/tab'
import { ipcApi } from '@renderer/ipc'
import { isAgentSessionBusy } from '@renderer/services/agentTurns'
import type { RendererWindowCommandOverrides } from '@renderer/services/plugins/rendererPluginApi'
import { getErrorMessage } from '@renderer/utils/error'
import { isAgentSessionPinnedError } from '@shared/ipc/errors/ai'

const logger = loggerService.withContext('cherryPluginWindowCommands')
const SESSION_INVALIDATE_PATHS = ['/agent-sessions', '/agent-workspaces', '/pins', '/agent-channels']

async function refreshAgentSessionCaches(sessionId: string, phase: 'after' | 'failed'): Promise<void> {
  try {
    await invalidateDataApiCache(SESSION_INVALIDATE_PATHS)
  } catch (error) {
    logger.warn(`Failed to refresh after Agent Session deletion ${phase}`, error as Error, { sessionId })
  }
}

async function deleteAgentSessionPermanently(sessionId: string): Promise<void> {
  if (isAgentSessionBusy(sessionId)) {
    throw new Error(i18n.t('recycle_bin.delete.busy'))
  }
  let deleted = false
  try {
    const result = await ipcApi.request('ai.agent.session.delete_permanently', { sessionIds: [sessionId] })
    deleted = result.deletedIds.includes(sessionId)
    if (deleted) requestCloseConversationTabs('agents', result.deletedIds)
  } catch (error) {
    await refreshAgentSessionCaches(sessionId, 'failed')
    throw new Error(
      isAgentSessionPinnedError(error)
        ? i18n.t('recycle_bin.delete.pinned')
        : getErrorMessage(error) || i18n.t('agent.session.delete.error.failed')
    )
  }
  await refreshAgentSessionCaches(sessionId, 'after')
  if (!deleted) {
    throw new Error(i18n.t('recycle_bin.delete.stale'))
  }
}

/**
 * Window interaction overrides injected by Cherry Studio's root plugin host provider
 * so session deletion dialogs stay outside domain-agnostic `services/plugins/`.
 */
export const cherryPluginWindowCommands: RendererWindowCommandOverrides = {
  agent: {
    sessions: {
      async requestDeletion(sessionId) {
        const session = await dataApiService.get(`/agent-sessions/${sessionId}`)
        return permanentDeletePopup.show({
          kind: 'conversation',
          target: 'session',
          sessionId,
          name: session.name,
          workspace: session.workspace,
          environment: session.environment ?? undefined,
          action: () => deleteAgentSessionPermanently(sessionId)
        })
      }
    }
  }
}
