import i18n from 'i18next'

import { dataApiService } from '@data/DataApiService'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import { invalidateDataApiCache } from '@renderer/data/hooks/useDataApi'
import { requestCloseConversationTabs } from '@renderer/hooks/tab'
import { isAgentSessionBusy } from '@renderer/services/agentTurns'
import { deleteAgentSessionAndRefresh } from '@renderer/services/deleteAgentSession'
import type { RendererWindowCommandOverrides } from '@renderer/services/plugins/rendererPluginApi'

async function deleteAgentSessionPermanently(sessionId: string): Promise<void> {
  if (isAgentSessionBusy(sessionId)) {
    throw new Error(i18n.t('recycle_bin.delete.busy'))
  }
  const result = await deleteAgentSessionAndRefresh(sessionId, {
    permanent: true,
    closeConversationTabs: requestCloseConversationTabs,
    invalidate: invalidateDataApiCache
  })
  if (result.status === 'succeeded') return
  if (result.status === 'stale') {
    throw new Error(i18n.t('recycle_bin.delete.stale'))
  }
  throw new Error(
    result.pinned ? i18n.t('recycle_bin.delete.pinned') : result.message || i18n.t('agent.session.delete.error.failed')
  )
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
