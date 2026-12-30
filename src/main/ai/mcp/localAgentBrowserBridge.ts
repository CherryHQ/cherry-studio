import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { BaseService } from '@main/core/lifecycle'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { type LocalAgentConfiguration, resolveLocalAgentBrowserControl } from '@shared/ai/localAgent'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import type { LocalAgentBrowserLease } from './LocalAgentMcpBridgeService'

export const LOCAL_AGENT_AUTOMATION_SERVER_NAME = 'automation'

function isBrowserToolDisabledForAgent(agentId: string): boolean {
  if (!agentId || !application.getExisting('DbService')) return false
  try {
    return Boolean(agentService.getAgent(agentId)?.disabledTools?.includes(BROWSER_TOOL_GROUP))
  } catch {
    return false
  }
}

export function isHostBrowserControlAllowed(
  config: Pick<LocalAgentConfiguration, 'presetId' | 'browserControl'>
): boolean {
  if (resolveLocalAgentBrowserControl(config) === 'disabled') return false
  return Boolean(application.getExisting('PreferenceService')?.get('app.browser.agent_control.enabled'))
}

export async function acquireLocalAgentBrowserLease({
  sessionId,
  agentId,
  config,
  headless,
  signal,
  permissionMode
}: {
  sessionId: string
  agentId: string
  config: Pick<LocalAgentConfiguration, 'presetId' | 'browserControl'>
  headless: boolean
  signal: AbortSignal
  permissionMode: () => AgentPermissionMode | undefined
}): Promise<LocalAgentBrowserLease | undefined> {
  if (headless || !agentId) return undefined
  const mode = resolveLocalAgentBrowserControl(config)
  if (mode === 'disabled' || isBrowserToolDisabledForAgent(agentId)) return undefined

  const bridge = application.getExisting('LocalAgentMcpBridgeService')
  if (!bridge) return undefined
  if (bridge instanceof BaseService && !bridge.isReady) return undefined

  const lease = await bridge.issueBrowserLease({
    sessionId,
    agentId,
    isBrowserAllowed: () =>
      resolveLocalAgentBrowserControl(config) !== 'disabled' && !isBrowserToolDisabledForAgent(agentId),
    permissionMode,
    isReadOnly: () => resolveLocalAgentBrowserControl(config) === 'readonly' || permissionMode() === 'plan'
  })
  if (signal.aborted) {
    await lease.dispose().catch(() => {})
    signal.throwIfAborted()
  }
  return lease
}
