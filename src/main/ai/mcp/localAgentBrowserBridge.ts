import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { type LocalAgentConfiguration, resolveLocalAgentBrowserControl } from '@shared/ai/localAgent'

import { acquireLocalAgentMcpLease, type LocalAgentLeaseOptions } from './localAgentMcpLease'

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
  config,
  ...options
}: LocalAgentLeaseOptions & {
  config: Pick<LocalAgentConfiguration, 'presetId' | 'browserControl'>
}) {
  if (resolveLocalAgentBrowserControl(config) === 'disabled' || isBrowserToolDisabledForAgent(options.agentId))
    return undefined
  return acquireLocalAgentMcpLease(options, (bridge, input) =>
    bridge.issueBrowserLease({
      ...input,
      isBrowserAllowed: () =>
        resolveLocalAgentBrowserControl(config) !== 'disabled' && !isBrowserToolDisabledForAgent(input.agentId),
      isReadOnly: () => resolveLocalAgentBrowserControl(config) === 'readonly' || input.permissionMode() === 'plan'
    })
  )
}
