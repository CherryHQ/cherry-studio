import type { HostApiContract } from '@cherrystudio/plugin-sdk/api'
import { agentPluginApi } from '@main/ai/agents/agentPluginApi'
import { workspacePluginApi } from '@main/ai/agents/workspacePluginApi'

import { createHostApiIpcDispatcher } from './ipcTransport'
import { createHostApiRuntime, type HostDomainRouter } from './runtime'

/**
 * Single static composition root for host-owned plugin API domains.
 * Runtime and transports stay domain-agnostic; new host domains register here.
 */
export const hostApiRouter: HostDomainRouter<HostApiContract> = {
  agent: agentPluginApi,
  workspace: workspacePluginApi
}

export const hostApiRuntime = createHostApiRuntime<HostApiContract>(hostApiRouter)
export const hostApiIpcDispatcher = createHostApiIpcDispatcher(hostApiRuntime)
