import { application } from '@application'
import { browserToolFromRuntimeName } from '@main/ai/mcp/browserTools'

export function resolveBrowserToolPermission(runtimeName: string) {
  const toolName = browserToolFromRuntimeName(runtimeName)
  if (!toolName) return undefined
  const preferences = application.get('PreferenceService')
  return preferences.get('app.browser.agent_control.enabled') ? 'allow' : 'deny'
}
