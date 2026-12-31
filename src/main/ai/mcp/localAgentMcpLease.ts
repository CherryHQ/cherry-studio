import { application } from '@application'
import { BaseService } from '@main/core/lifecycle'

import type { LocalAgentLeaseInput, LocalAgentMcpBridgeService, LocalAgentMcpLease } from './LocalAgentMcpBridgeService'

export type LocalAgentLeaseOptions = LocalAgentLeaseInput & { headless: boolean }

export function getLocalAgentMcpBridge(agentId: string, headless: boolean) {
  if (headless || !agentId) return undefined
  const bridge = application.getExisting('LocalAgentMcpBridgeService')
  if (!bridge || (bridge instanceof BaseService && !bridge.isReady)) return undefined
  return bridge
}

export async function acquireLocalAgentMcpLease(
  { headless, ...input }: LocalAgentLeaseOptions,
  issue: (bridge: LocalAgentMcpBridgeService, input: LocalAgentLeaseInput) => Promise<LocalAgentMcpLease | undefined>
) {
  const bridge = getLocalAgentMcpBridge(input.agentId, headless)
  if (!bridge) return undefined
  const { signal } = input
  signal.throwIfAborted()
  const lease = await issue(bridge, input)
  if (signal.aborted) {
    await lease?.dispose().catch(() => {})
    signal.throwIfAborted()
  }
  return lease
}
