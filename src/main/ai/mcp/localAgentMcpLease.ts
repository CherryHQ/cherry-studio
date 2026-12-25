import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'

import type { LocalAgentLeaseInput, LocalAgentMcpBridgeService, LocalAgentMcpLease } from './LocalAgentMcpBridgeService'

export type LocalAgentLeaseOptions = LocalAgentLeaseInput & { headless: boolean; signal: AbortSignal }

export async function acquireLocalAgentMcpLease(
  { headless, agentId, sessionId, permissionMode, signal }: LocalAgentLeaseOptions,
  issue: (bridge: LocalAgentMcpBridgeService, input: LocalAgentLeaseInput) => Promise<LocalAgentMcpLease | undefined>
) {
  if (headless || !agentId) return undefined
  const bridge = application.getExisting('LocalAgentMcpBridgeService')
  if (!bridge || (bridge instanceof BaseService && !bridge.isReady)) return undefined
  signal.throwIfAborted()
  const lease = await issue(bridge, { sessionId, agentId, permissionMode })
  if (signal.aborted) {
    await lease?.dispose().catch(() => {})
    signal.throwIfAborted()
  }
  return lease
}
