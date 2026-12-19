import * as z from 'zod'

import { application } from '@application'
import type { WorkspaceHostContract, WorkspaceSummary } from '@cherrystudio/plugin-sdk/api'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { defineHostOperation, type HostDomainRouter } from '@main/services/plugins/host/runtime'
import {
  AGENT_WORKSPACE_TYPE,
  type AgentWorkspaceEntity,
  RegisterAgentWorkspaceSchema
} from '@shared/data/api/schemas/agentWorkspaces'

function toWorkspaceSummary({ id, name, path, icon }: AgentWorkspaceEntity): WorkspaceSummary {
  return { id, name, path, icon: icon ?? null }
}

export const workspacePluginApi: HostDomainRouter<WorkspaceHostContract> = {
  list: defineHostOperation<WorkspaceHostContract['list']>({
    input: z.void(),
    handler: () =>
      agentWorkspaceService
        .list()
        .filter((item) => item.type === AGENT_WORKSPACE_TYPE.USER)
        .map(toWorkspaceSummary)
  }),
  register: defineHostOperation<WorkspaceHostContract['register']>({
    input: RegisterAgentWorkspaceSchema,
    handler: ({ path, name, icon }) =>
      toWorkspaceSummary(application.get('AgentWorkspaceStorageService').registerWorkspace(path, { name, icon }))
  })
}
