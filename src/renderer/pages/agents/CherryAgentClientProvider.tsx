import { useRouter } from '@tanstack/react-router'
import { lazy, type ReactNode, useLayoutEffect } from 'react'
import { useTranslation } from 'react-i18next'

import { asAgentClient } from '@cherrystudio/plugin-sdk/api'
import { AgentClientProvider } from '@cherrystudio/plugin-sdk/ui/agent'
import { dataApiService } from '@data/DataApiService'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { useDeleteSessionWithOutcome } from '@renderer/hooks/agent/useSession'
import { isAgentSessionBusy } from '@renderer/services/agentTurns'
import { pluginApiService } from '@renderer/services/plugins/PluginApiService'

const AgentConversation = lazy(() => import('./AgentConversation'))
const ChatSlot = lazy(() => import('./AgentChatSlot'))
const surface = {
  client: asAgentClient(pluginApiService.host()),
  Conversation: AgentConversation,
  ChatSlot
}

export function CherryAgentClientProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const router = useRouter({ warn: false })
  const invalidate = useInvalidateCache()
  const remove = useDeleteSessionWithOutcome(invalidate)
  const { t } = useTranslation()

  useLayoutEffect(
    () =>
      pluginApiService.attach({
        invalidate,
        async confirmSessionDeletion(sessionId) {
          const session = await dataApiService.get(`/agent-sessions/${sessionId}`)
          return permanentDeletePopup.show({
            kind: 'conversation',
            target: 'session',
            sessionId,
            name: session.name,
            workspace: session.workspace,
            environment: session.environment ?? undefined,
            action: async () => {
              if (isAgentSessionBusy(sessionId)) throw new Error(t('recycle_bin.delete.busy'))
              const result = await remove(sessionId, { permanent: true, showFeedback: false })
              if (result.status === 'failed') throw new Error(result.error || t('agent.session.delete.error.failed'))
              if (result.status !== 'succeeded') throw new Error(t('recycle_bin.delete.stale'))
            }
          })
        },
        openSession(sessionId: string) {
          void router?.navigate({ to: '/app/agents', search: { sessionId } })
        }
      }),
    [invalidate, router, remove, t]
  )

  return <AgentClientProvider value={surface}>{children}</AgentClientProvider>
}
