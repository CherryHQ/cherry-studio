import type { HostApiContract } from '@cherrystudio/plugin-sdk/api'
import { agentPluginApi } from '@main/ai/agents/agentPluginApi'
import { workspacePluginApi } from '@main/ai/agents/workspacePluginApi'

import { createHostApiIpcDispatcher, type HostApiIpcDispatcher } from './ipcTransport'
import { createHostApiRuntime, type HostDomainRouter } from './runtime'

/**
 * Single static composition root for host-owned plugin API domains.
 * Runtime and raw wire entrypoints stay module-private; callers only receive
 * bound typed transports or lifecycle-managed IPC dispatchers.
 */
const hostApiRouter: HostDomainRouter<HostApiContract> = {
  agent: agentPluginApi,
  workspace: workspacePluginApi
}

const hostApiRuntime = createHostApiRuntime<HostApiContract>(hostApiRouter)

export const createHostLocalTransport = hostApiRuntime.createLocalTransport

export function createHostApiDispatcher(): HostApiIpcDispatcher {
  return createHostApiIpcDispatcher(hostApiRuntime)
}
