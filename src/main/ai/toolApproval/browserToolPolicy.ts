import { application } from '@application'
import { BROWSER_TOOL_NAMES, browserToolFromRuntimeName } from '@main/ai/mcp/browserTools'
import { buildRawMcpToolName, CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'

import type { BuiltinToolPolicyEntry } from './builtinToolPolicyRegistry'

const MANDATORY_APPROVAL_BROWSER_TOOLS = new Set<string>(['fill_credential'])

export function resolveBrowserToolPermission(runtimeName: string) {
  const toolName = browserToolFromRuntimeName(runtimeName)
  if (!toolName) return undefined
  const preferences = application.get('PreferenceService')
  if (!preferences.get('app.browser.agent_control.enabled')) return 'deny'
  return MANDATORY_APPROVAL_BROWSER_TOOLS.has(toolName) ? 'ask' : 'allow'
}

export function listBrowserToolPolicies(): BuiltinToolPolicyEntry[] {
  return BROWSER_TOOL_NAMES.map((name) => {
    const mandatory = MANDATORY_APPROVAL_BROWSER_TOOLS.has(name)
    return {
      serverName: CHERRY_MCP_SERVER.BROWSER,
      toolName: name,
      approval:
        !mandatory && resolveBrowserToolPermission(buildRawMcpToolName(CHERRY_MCP_SERVER.BROWSER, name)) === 'allow'
          ? 'auto'
          : 'required',
      bypassApproval: mandatory ? 'enforce' : 'lift'
    }
  })
}
