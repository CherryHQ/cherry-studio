import { useRouter } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { lazy, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import type {
  AgentClient,
  CreateAgentSessionInput,
  AgentSessionSummary,
  AgentSummary,
  WorkspaceSummary
} from '@cherrystudio/plugin-sdk/api'
import { AgentClientProvider } from '@cherrystudio/plugin-sdk/ui/agent'
import { dataApiService } from '@data/DataApiService'
import { loggerService } from '@logger'
import { permanentDeletePopup } from '@renderer/components/chat/DeleteConversationOwnerConfirmDialog'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { isSelectableAgent } from '@renderer/hooks/agent/useAgent'
import { useDeleteSessionWithOutcome } from '@renderer/hooks/agent/useSession'
import { ipcApi } from '@renderer/ipc'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { AGENTS_MAX_LIMIT } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import { agentTurns, isAgentSessionBusy } from './agentTurns'

const AgentConversation = lazy(() => import('./AgentConversation'))
const ChatSlot = lazy(() => import('./AgentChatSlot'))
const logger = loggerService.withContext('AgentClient')

function toSessionSummary(session: AgentSessionEntity): AgentSessionSummary {
  return {
    id: session.id,
    agentId: session.agentId,
    name: session.name,
    workspaceId: session.workspaceId ?? null,
    workspacePath: getSessionWorkingDirectory(session) ?? null,
    environmentId: session.environmentId ?? null,
    environmentName: session.environment?.name ?? null,
    updatedAt: session.updatedAt
  }
}

export function CherryAgentClientProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const router = useRouter({ warn: false })
  const invalidate = useInvalidateCache()
  const remove = useDeleteSessionWithOutcome(invalidate)
  const { t } = useTranslation()

  const client = useMemo<AgentClient>(
    () => ({
      turns: agentTurns,
      agents: {
        async list(): Promise<readonly AgentSummary[]> {
          const res = await dataApiService.get('/agents', { query: { limit: AGENTS_MAX_LIMIT } })
          return (res.items ?? []).filter(isSelectableAgent).map((a) => ({
            id: a.id,
            name: a.name,
            model: a.model ?? null
          }))
        }
      },
      workspaces: {
        async list(): Promise<readonly WorkspaceSummary[]> {
          const workspaces = await dataApiService.get('/agent-workspaces')
          return workspaces
            .filter((w) => w.type === AGENT_WORKSPACE_TYPE.USER)
            .map((w) => ({
              id: w.id,
              name: w.name,
              path: w.path
            }))
        },

        async register(workspacePath: string, name?: string): Promise<WorkspaceSummary> {
          const created = await ipcApi.request('ai.agent.workspace.register', {
            path: AbsoluteFilePathSchema.parse(workspacePath),
            ...(name ? { name } : {})
          })
          await invalidate('/agent-workspaces')
          return {
            id: created.id,
            name: created.name,
            path: created.path
          }
        }
      },
      sessions: {
        async get(sessionId: string): Promise<AgentSessionSummary | null> {
          try {
            const session = await dataApiService.get(`/agent-sessions/${sessionId}`)
            return toSessionSummary(session)
          } catch (err) {
            if (isDataApiNotFoundError(err)) return null
            throw err
          }
        },

        async create(input: CreateAgentSessionInput, options): Promise<AgentSessionSummary> {
          options?.signal?.throwIfAborted()
          if (input.provisioner) {
            const operationId = crypto.randomUUID()
            const off = ipcApi.on('agent.workspace.environment.progress', (event) => {
              if (event.operationId === operationId) options?.onProgress?.(event.progress)
            })
            const cancel = () => {
              void ipcApi
                .request('agent.workspace.environment.cancel', { operationId })
                .catch((error) => logger.warn('Unable to cancel workspace creation', { error }))
            }
            options?.signal?.addEventListener('abort', cancel, { once: true })
            try {
              const created = await ipcApi.request('agent.workspace.environment.create_session', {
                operationId,
                agentId: input.agentId,
                name: input.name,
                workspaceId: input.workspaceId,
                pluginId: input.provisioner.pluginId,
                provisionerId: input.provisioner.provisionerId,
                options: input.provisioner.options
              })
              await Promise.all([invalidate('/agent-sessions'), invalidate('/agent-workspaces')])
              return toSessionSummary(created)
            } finally {
              off()
              options?.signal?.removeEventListener('abort', cancel)
            }
          }

          const created = await dataApiService.post('/agent-sessions', {
            body: {
              agentId: input.agentId,
              name: input.name,
              workspace: input.workspaceId
                ? {
                    type: AGENT_WORKSPACE_TYPE.USER,
                    workspaceId: input.workspaceId
                  }
                : { type: AGENT_WORKSPACE_TYPE.SYSTEM }
            }
          })
          await invalidate('/agent-sessions')
          return toSessionSummary(created)
        }
      },
      ui: {
        async pickDirectory(): Promise<string | null> {
          return ipcApi.request('file.select_folder', {})
        },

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
      }
    }),
    [invalidate, router, remove, t]
  )

  const value = useMemo(() => ({ client, Conversation: AgentConversation, ChatSlot }), [client])
  return <AgentClientProvider value={value}>{children}</AgentClientProvider>
}
