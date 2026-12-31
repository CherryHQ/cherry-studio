import type { JsonValue } from '@cherrystudio/agent-runtime'
import type { McpSourceToolAccess } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentPermissionMode as PermissionMode } from '@shared/data/api/schemas/agents'

import type { ToolGuardInteractionState } from './toolGuards'

export type McpAccess = McpSourceToolAccess & {
  readonly readOnly?: boolean
  readonly interactiveOnly?: boolean
  readonly alwaysAsk?: boolean
}

export type ApprovalDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'ask'; readonly details?: JsonValue }
  | { readonly kind: 'block'; readonly reason: string }

export const UNATTENDED =
  'This unattended turn cannot request tool approval. Use bypassPermissions or retry interactively.'
export const PLAN_BLOCK =
  'Plan mode is read-only: this call would change something. Finish the plan, then call exit_plan_mode to ask the user to approve it.'

export const MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL =
  'This MCP tool requires manual approval in MCP settings and cannot run in an unattended turn. Turn on Auto Approve for this tool in MCP settings so unattended runs can use it when the agent permission mode allows, or retry interactively.'

export function authorizeTool(
  access: McpAccess,
  mode: PermissionMode | undefined,
  interaction: ToolGuardInteractionState,
  options: { planning?: boolean; explicitAsk?: boolean; details?: JsonValue } = {}
): ApprovalDecision {
  if (!access.enabled) return { kind: 'block', reason: 'This MCP tool is disabled or its server is unavailable.' }
  if ((mode === 'plan' || options.planning) && !access.readOnly) return { kind: 'block', reason: PLAN_BLOCK }
  if (interaction.currentTurn === 'none' && interaction.userResponse === 'unavailable')
    return { kind: 'block', reason: 'This MCP call has no active turn.' }
  if (access.interactiveOnly && (interaction.currentTurn === 'headless' || interaction.userResponse === 'unavailable'))
    return {
      kind: 'block',
      reason: 'This tool requires an interactive user turn. Do not retry in this turn.'
    }
  if (!access.alwaysAsk && !options.explicitAsk && (mode === 'bypassPermissions' || access.approval === 'auto'))
    return { kind: 'allow' }
  if (interaction.userResponse !== 'unavailable')
    return options.details === undefined ? { kind: 'ask' } : { kind: 'ask', details: options.details }
  return {
    kind: 'block',
    reason: !options.explicitAsk && access.approval === 'prompt' ? MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL : UNATTENDED
  }
}

// SDK discovery has no turn or grant. Project only what the default interactive call would require.
export function toolExposure(access: McpAccess) {
  if (!access.enabled) return undefined
  const decision = authorizeTool(access, 'default', { currentTurn: 'interactive', userResponse: 'stream' })
  return { needsApproval: decision.kind !== 'allow' }
}
