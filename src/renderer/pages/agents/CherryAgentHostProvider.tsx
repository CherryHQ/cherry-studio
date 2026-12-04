import { useRouter } from '@tanstack/react-router'
import type { ReactNode } from 'react'
import { useMemo } from 'react'

import {
  type AgentHostCapabilities,
  AgentHostProvider,
  type CreateEmbeddedAgentSessionInput,
  type EmbeddedAgentChatProps,
  type HostAgentSessionSummary,
  type HostAgentSummary,
  type HostAgentWorkspaceSummary
} from '@cherrystudio/plugin-sdk/ui/agent'
import { dataApiService } from '@data/DataApiService'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { useSession } from '@renderer/hooks/agent/useSession'
import { ipcApi } from '@renderer/ipc'
import { cn } from '@renderer/utils/style'
import { LOCAL_AGENT_PRESETS } from '@shared/ai/localAgent'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { AGENTS_MAX_LIMIT } from '@shared/data/api/schemas/agents'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import AgentChat from './AgentChat'
import { useAgentConversationBootstrap } from './useAgentConversationBootstrap'

function toSessionSummary(session: AgentSessionEntity): HostAgentSessionSummary {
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

export function EmbeddedAgentChat({ sessionId, toolbar, className }: EmbeddedAgentChatProps): ReactNode {
  const { session, isLoading: sessionLoading } = useSession(sessionId)
  const conversationBootstrap = useAgentConversationBootstrap({
    session: session ?? null,
    sessionLoading,
    sessionSource: session ? 'query' : 'none'
  })

  return (
    <div className={cn('flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background', className)}>
      {toolbar && <div className="shrink-0">{toolbar}</div>}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <AgentChat
          conversationBootstrap={conversationBootstrap}
          showResourceListControls={false}
          paneOpen={false}
          sessionPaneOpen={false}
          hideRightPane
        />
      </div>
    </div>
  )
}

export function CherryAgentHostProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const router = useRouter({ warn: false })
  const invalidate = useInvalidateCache()

  const capabilities = useMemo<AgentHostCapabilities>(
    () => ({
      async listAgents(): Promise<readonly HostAgentSummary[]> {
        const res = await dataApiService.get('/agents', { query: { limit: AGENTS_MAX_LIMIT } })
        return (res.items ?? [])
          .filter((a) => {
            if (a.type !== 'local') return true
            const runtime = a.localRuntime
            return (
              Boolean(runtime?.enabled) &&
              (!runtime?.presetId || LOCAL_AGENT_PRESETS.some((preset) => preset.id === runtime.presetId))
            )
          })
          .map((a) => ({
            id: a.id,
            name: a.name,
            model: a.model ?? null
          }))
      },

      async listWorkspaces(): Promise<readonly HostAgentWorkspaceSummary[]> {
        const workspaces = await dataApiService.get('/agent-workspaces')
        return workspaces
          .filter((w) => w.type === AGENT_WORKSPACE_TYPE.USER)
          .map((w) => ({
            id: w.id,
            name: w.name,
            path: w.path
          }))
      },

      async pickFolder(): Promise<string | null> {
        return ipcApi.request('file.select_folder', {})
      },

      async registerWorkspace(workspacePath: string, name?: string): Promise<HostAgentWorkspaceSummary> {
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
      },

      async getSession(sessionId: string): Promise<HostAgentSessionSummary | null> {
        try {
          const session = await dataApiService.get(`/agent-sessions/${sessionId}`)
          return toSessionSummary(session)
        } catch (err) {
          if (isDataApiNotFoundError(err)) return null
          throw err
        }
      },

      async createSession(input: CreateEmbeddedAgentSessionInput): Promise<HostAgentSessionSummary> {
        if (input.provisioner) {
          const created = await ipcApi.request('agent.workspace.environment.create_session', {
            operationId: input.operationId,
            agentId: input.agentId,
            name: input.name,
            workspaceId: input.workspaceId,
            pluginId: input.provisioner.pluginId,
            provisionerId: input.provisioner.provisionerId,
            options: input.provisioner.options as never
          })
          await Promise.all([invalidate('/agent-sessions'), invalidate('/agent-workspaces')])
          return toSessionSummary(created)
        }

        const created = await dataApiService.post('/agent-sessions', {
          body: {
            agentId: input.agentId,
            name: input.name,
            workspace: {
              type: AGENT_WORKSPACE_TYPE.USER,
              workspaceId: input.workspaceId
            }
          }
        })
        await invalidate('/agent-sessions')
        return toSessionSummary(created)
      },

      subscribeProvisionProgress(operationId, listener) {
        return ipcApi.on('agent.workspace.environment.progress', (event) => {
          if (event.operationId === operationId) {
            listener(event.progress)
          }
        })
      },

      openSessionInHost(sessionId: string) {
        void router?.navigate({ to: '/app/agents', search: { sessionId } })
      },

      EmbeddedChat: EmbeddedAgentChat
    }),
    [invalidate, router]
  )

  return <AgentHostProvider capabilities={capabilities}>{children}</AgentHostProvider>
}
