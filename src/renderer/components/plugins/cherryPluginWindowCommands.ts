import i18n from 'i18next'
import { createElement, useEffect, useLayoutEffect, useState } from 'react'

import { getPluginI18nNamespace } from '@cherrystudio/plugin-sdk/ui'
import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import { invalidateDataApiCache } from '@renderer/data/hooks/useDataApi'
import { requestCloseConversationTabs } from '@renderer/hooks/tab'
import { findAgentSessionTurnTarget, type SessionTurnMeta } from '@renderer/services/agentSessionTurnGate'
import { isAgentSessionBusy } from '@renderer/services/agentTurns'
import { agentWorkspaceProvisioningService } from '@renderer/services/AgentWorkspaceProvisioningService'
import { deleteAgentSessionAndRefresh } from '@renderer/services/deleteAgentSession'
import type { RendererWindowCommandOverrides } from '@renderer/services/plugins/rendererPluginApi'
import { type UiPluginRegistry, uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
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

const logger = loggerService.withContext('cherryPluginWindowCommands')

function resolvePluginDisplayName(pluginId: string, registry: UiPluginRegistry): string {
  const titleKey = registry.getSettingsPage(pluginId)?.contribution.titleKey
  if (titleKey) {
    const ns = [getPluginI18nNamespace(pluginId), 'translation']
    if (i18n.exists(titleKey, { ns })) {
      const title = i18n.t(titleKey, { ns }).trim()
      if (title) return title
    }
  }
  return pluginId
}

function formatSessionLabel(name: string | null | undefined): string {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  return trimmed || i18n.t('common.unnamed')
}

function formatWorkspaceTarget(session: SessionTurnMeta | undefined) {
  if (!session?.workspace) return
  const { workspace, environment } = session
  if (workspace.type === 'system') {
    return { label: i18n.t('agent.session.workspace_selector.no_project') }
  }

  const name = workspace.name.trim()
  const path = (environment && !environment.releasedAt ? environment.path.trim() : '') || workspace.path.trim()
  const label = name || path
  if (!label) return
  return { label, path: path && path !== label ? path : undefined }
}

async function readSessionTurnMeta(sessionId: string): Promise<SessionTurnMeta | undefined> {
  try {
    return await dataApiService.get(`/agent-sessions/${sessionId}`)
  } catch (error) {
    logger.warn('Failed to read session destination for plugin turn confirmation', error as Error, { sessionId })
    return undefined
  }
}

function PluginTurnConfirmationContent({
  pluginDisplayName,
  sessionId,
  initialSession,
  text,
  displayed
}: {
  pluginDisplayName: string
  sessionId: string
  initialSession: SessionTurnMeta | undefined
  text: string
  displayed: { current: SessionTurnMeta | undefined }
}) {
  const [session, setSession] = useState(initialSession)
  useLayoutEffect(() => {
    displayed.current = session
  }, [displayed, session])
  useEffect(() => {
    let revision = 0
    const refresh = async () => {
      const current = ++revision
      const updated = await readSessionTurnMeta(sessionId)
      if (current === revision) setSession(updated)
    }
    const unsubscribe = dataApiService.onDataChanged(
      ['/agent-sessions/:sessionId', '/agent-workspaces'],
      () => void refresh()
    )
    void refresh()
    return () => {
      revision++
      unsubscribe()
    }
  }, [sessionId])
  const workspace = formatWorkspaceTarget(session)
  return createElement(
    'div',
    { className: 'space-y-2' },
    createElement('div', null, `${i18n.t('settings.plugins.title')} · ${pluginDisplayName}`),
    createElement('div', null, formatSessionLabel(session?.name)),
    workspace &&
      createElement(
        'div',
        { className: 'break-all' },
        `${i18n.t('agent.session.display.workdir')} · ${workspace.label}`,
        workspace.path && createElement('div', { className: 'text-xs text-muted-foreground' }, workspace.path)
      ),
    createElement('pre', { className: 'max-h-60 overflow-auto whitespace-pre-wrap' }, text)
  )
}

function sessionDestination(session: SessionTurnMeta | undefined): string {
  return JSON.stringify([session?.workspace?.id, session?.environment?.id, formatWorkspaceTarget(session)])
}

async function confirmPluginTurnSubmission(
  pluginDisplayName: string,
  sessionId: string,
  session: SessionTurnMeta | undefined,
  text: string
): Promise<boolean> {
  const displayed = { current: session }
  const confirmed = await popup.confirm({
    title: i18n.t('chat.input.send'),
    content: createElement(PluginTurnConfirmationContent, {
      pluginDisplayName,
      sessionId,
      initialSession: session,
      text,
      displayed
    }),
    okText: i18n.t('chat.input.send'),
    cancelText: i18n.t('common.cancel')
  })
  if (!confirmed) return false
  const approved = sessionDestination(displayed.current)
  const latest = await readSessionTurnMeta(sessionId)
  return !!latest && approved === sessionDestination(latest)
}

/**
 * Window interaction overrides injected by Cherry Studio's root plugin host provider
 * so session deletion dialogs and interactive turn gates stay outside `services/plugins/`.
 */
export function createCherryPluginWindowCommands(
  registry: UiPluginRegistry = uiPluginRegistry
): RendererWindowCommandOverrides {
  return {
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
          let lookup = findAgentSessionTurnTarget(sessionId)
          let session: SessionTurnMeta | undefined
          if (lookup.state === 'none') {
            if (agentWorkspaceProvisioningService.getSnapshot(sessionId).pendingProvision !== null) return false
            session = await readSessionTurnMeta(sessionId)
            if (signal?.aborted) return false
            lookup = findAgentSessionTurnTarget(sessionId)
          }
          if (lookup.state === 'inactive') return false

          const pluginDisplayName = resolvePluginDisplayName(pluginId, registry)
          if (lookup.state === 'active') {
            if (!lookup.target.isEligible()) return false
            const confirmed = await confirmPluginTurnSubmission(
              pluginDisplayName,
              sessionId,
              lookup.target.getSessionMeta(),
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
          const confirmed = await confirmPluginTurnSubmission(pluginDisplayName, sessionId, session, text)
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
}

export const cherryPluginWindowCommands = createCherryPluginWindowCommands()
