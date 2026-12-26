import type { TFunction } from 'i18next'
import { Split } from 'lucide-react'
import { useMemo } from 'react'

import { dataApiService } from '@data/DataApiService'
import type { MenuCommandBinding } from '@renderer/components/chat/actions/bindMenu'
import { workspaceEnvironmentCatalogService as catalog } from '@renderer/services/agents'
import type { MenuEntry } from '@renderer/services/command'
import { toast } from '@renderer/services/toast'
import { formatErrorMessage } from '@renderer/utils/error'
import { agentSessionForkFailureReason } from '@shared/ipc/errors/ai'

import { agentSessionForkReasonLabel } from '../messages/agentSessionFork'
import { type ForkSource, forkChoices, runFork } from './forkSession'

async function readForkTip(sessionId: string, t: TFunction) {
  const page = await dataApiService.get(
    `/agent-sessions/${sessionId}/messages` as '/agent-sessions/:sessionId/messages',
    {
      query: { limit: 1, deferToolOutputs: true }
    }
  )
  const tip = page.items[0]
  // Never silently discard the last turn by falling back to an older checkpoint.
  if (!tip || tip.role !== 'assistant' || tip.status !== 'success' || tip.historyActions?.fork !== null) {
    throw new Error(agentSessionForkReasonLabel(t, tip?.historyActions?.fork ?? 'not_turn_boundary'))
  }
  return tip.id
}

export function useForkTargets(t: TFunction, source?: ForkSource, onForkFailed?: () => void) {
  const workspaceId = source?.workspace?.type === 'user' ? source.workspaceId : null
  const observe = useMemo(
    () => ({
      subscribeContributions: (listener: () => void) => catalog.subscribe(workspaceId, listener),
      getContributionsSnapshot: () => catalog.getSnapshot(workspaceId)
    }),
    [workspaceId]
  )
  return useMemo(
    () =>
      (messageId?: string, enabled = true, disabledReason?: string) => {
        if (!source) return
        return { ...forkTargets(t, source, messageId, enabled, disabledReason, onForkFailed), ...observe }
      },
    [t, source, observe, onForkFailed]
  )
}

export function forkTargets(
  t: TFunction,
  source: ForkSource,
  messageId?: string,
  enabled = true,
  disabledReason?: string,
  onForkFailed?: () => void
): MenuCommandBinding {
  const workspaceId = source.workspace?.type === 'user' ? source.workspaceId : null
  const target = {
    sessionId: source.id,
    agentId: source.agentId ?? undefined,
    workspaceId: source.workspaceId,
    environmentId: source.environmentId ?? null,
    messageId
  }
  const label = t('agent_session_fork.label')
  const command = 'agent.session.fork'
  return {
    target,
    contributions: [
      {
        type: 'dynamic',
        resolve: (): MenuEntry[] => {
          const data = catalog.getSnapshot(workspaceId)
          const state = {
            label,
            enabled,
            disabledReason,
            iconKey: command,
            order: messageId ? 22 : 25,
            group: messageId ? 'write' : undefined
          }
          if (!enabled || data.loading) return [{ ...state, type: 'command', command, args: 'choose' }]
          return [
            {
              ...state,
              type: 'submenu',
              submenu: 'agent.session.forkTargets',
              collapseSingle: true,
              children: forkChoices(t, source, data).map((choice) => ({
                type: 'command',
                command,
                label: choice.label,
                args: choice.id
              }))
            }
          ]
        }
      }
    ],
    renderIcon: (key) => (key === command ? <Split size={15} /> : null),
    command,
    run: async (origin, args) => {
      if (
        !enabled ||
        origin.sessionId !== target.sessionId ||
        origin.messageId !== target.messageId ||
        typeof args !== 'string'
      )
        return
      try {
        const selectedMessage = messageId ?? (await readForkTip(source.id, t))
        const data = catalog.getSnapshot(workspaceId)
        const choice = forkChoices(t, source, data).find((item) => item.id === args)
        if (args === 'choose' || data.loading || choice?.provisioner) {
          const { ForkSessionDialog, optionsFor } = await import('../components/ForkSessionDialog')
          if (choice?.provisioner && !data.loading && !optionsFor(choice.provisioner)) {
            await runFork({ sourceSessionId: source.id, messageId: selectedMessage, targetEnvironment: choice.target })
            return
          }
          await ForkSessionDialog.show({
            source,
            messageId: selectedMessage,
            onForkFailed,
            initialChoice: args === 'choose' ? 'inherit' : args
          })
          return
        }
        if (!choice) throw new Error(t('agent_session_fork.workspace_changed'))
        await runFork({ sourceSessionId: source.id, messageId: selectedMessage, targetEnvironment: choice.target })
      } catch (error) {
        const reason = agentSessionForkFailureReason(error)
        if (reason === 'cancelled') return
        onForkFailed?.()
        toast.error({
          title: label,
          description: reason ? agentSessionForkReasonLabel(t, reason) : formatErrorMessage(error)
        })
      }
    }
  }
}
