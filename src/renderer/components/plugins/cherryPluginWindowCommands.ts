import i18n from 'i18next'
import { createElement } from 'react'

import { dataApiService } from '@data/DataApiService'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import { invalidateDataApiCache } from '@renderer/data/hooks/useDataApi'
import { requestCloseConversationTabs } from '@renderer/hooks/tab'
import { findAgentSessionTurnTarget } from '@renderer/services/agentSessionTurnGate'
import { isAgentSessionBusy } from '@renderer/services/agentTurns'
import { agentWorkspaceProvisioningService } from '@renderer/services/AgentWorkspaceProvisioningService'
import { deleteAgentSessionAndRefresh } from '@renderer/services/deleteAgentSession'
import type { RendererWindowCommandOverrides } from '@renderer/services/plugins/rendererPluginApi'
import { popup } from '@renderer/services/popup'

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

function confirmPluginTurnSubmission(pluginId: string, sessionLabel: string, text: string): Promise<boolean> {
  return popup.confirm({
    title: i18n.t('chat.input.send'),
    content: createElement(
      'div',
      { className: 'space-y-2' },
      createElement('div', null, `${i18n.t('settings.plugins.title')} · ${pluginId}`),
      createElement('div', null, sessionLabel),
      createElement('pre', { className: 'max-h-60 overflow-auto whitespace-pre-wrap' }, text)
    ),
    okText: i18n.t('chat.input.send'),
    cancelText: i18n.t('common.cancel')
  })
}

/**
 * Window interaction overrides injected by Cherry Studio's root plugin host provider
 * so session deletion dialogs and interactive turn gates stay outside `services/plugins/`.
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
    },
    turns: {
      async submit({ pluginId, sessionId, text, signal, dispatch }) {
        if (signal?.aborted) return false
        const lookup = findAgentSessionTurnTarget(sessionId)
        if (lookup.state === 'inactive') return false

        if (lookup.state === 'active') {
          if (!lookup.target.isEligible()) return false
          const confirmed = await confirmPluginTurnSubmission(
            pluginId,
            `${lookup.target.getSessionName()} (${sessionId})`,
            text
          )
          if (!confirmed || signal?.aborted) return false
          const recheck = findAgentSessionTurnTarget(sessionId)
          if (recheck.state !== 'active' || recheck.target !== lookup.target || !recheck.target.isEligible()) {
            return false
          }
          return recheck.target.runWithProvision(dispatch)
        }

        if (agentWorkspaceProvisioningService.getSnapshot(sessionId).pendingProvision !== null) {
          return false
        }
        const confirmed = await confirmPluginTurnSubmission(pluginId, sessionId, text)
        if (!confirmed || signal?.aborted) return false
        const recheck = findAgentSessionTurnTarget(sessionId)
        if (recheck.state === 'inactive') return false
        if (recheck.state === 'active') {
          if (!recheck.target.isEligible()) return false
          return recheck.target.runWithProvision(dispatch)
        }
        if (agentWorkspaceProvisioningService.getSnapshot(sessionId).pendingProvision !== null) {
          return false
        }
        return dispatch()
      }
    }
  }
}
