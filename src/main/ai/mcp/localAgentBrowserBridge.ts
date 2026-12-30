import { application } from '@application'
import { type LocalAgentConfiguration, resolveLocalAgentBrowserControl } from '@shared/ai/localAgent'

import { acquireLocalAgentMcpLease, type LocalAgentLeaseOptions } from './localAgentMcpLease'

export const LOCAL_AGENT_AUTOMATION_SERVER_NAME = 'automation'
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
  if (resolveLocalAgentBrowserControl(config) === 'disabled') return undefined
  return acquireLocalAgentMcpLease(options, (bridge, input) =>
    bridge.issueBrowserLease({
      ...input,
      isBrowserAllowed: () => resolveLocalAgentBrowserControl(config) !== 'disabled',
      isReadOnly: () => resolveLocalAgentBrowserControl(config) === 'readonly' || input.permissionMode() === 'plan'
    })
  )
}
