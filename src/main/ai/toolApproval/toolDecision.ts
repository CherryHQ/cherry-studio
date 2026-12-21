import type { JsonValue } from '@cherrystudio/agent-runtime'
import type { McpSourceToolAccess } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentPermissionMode as PermissionMode } from '@shared/data/api/schemas/agents'

import type { ToolGuardInteractionState } from './toolGuards'

type ToolCategory = 'read' | 'edit' | 'meta' | 'other'
/** C10, C11: what the host knows about one call. */
export type ApprovalHostFacts = {
  readonly category: ToolCategory
  readonly mcp?: McpSourceToolAccess
  readonly readOnly?: boolean
  readonly disabled: boolean
  readonly autoApproved: boolean
  readonly approvalRequired: boolean
  readonly nonBypassable: boolean
  readonly withinAllowedRoots: boolean
  /** Why the SQLite guard blocks this call, when it does. */
  readonly sqliteGuard?: string
  /** A summary of the global-install command the host's detector found in the call; absent when it found none. */
  readonly globalInstall?: string
  /** Direct mutation of Cherry-managed tool state; blocked in every mode. */
  readonly miseMutation?: string
  /** The mode these facts were derived under; the gate gathers them again if it changed meanwhile. */
  readonly permissionMode?: PermissionMode
  /** The call runs in an OS sandbox the host verified, so it needs no approval outside plan mode. */
  readonly sandboxed?: boolean
  /** A host block enforced before every permission-mode shortcut, such as a mandatory command denial. */
  readonly mandatoryBlock?: string
  /** The host's command-policy check for a shell call; a grant is rejected if `context` changed meanwhile. */
  readonly commandPolicy?: {
    readonly details: JsonValue
    readonly context: string
    readonly changedReason: string
  }
  /** Cross-session delegation must originate in an interactive turn, even under full access. */
  readonly delegation?: 'interactive' | 'unattended'
}

export type ApprovalDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'ask'; readonly details?: JsonValue }
  | { readonly kind: 'block'; readonly reason: string }

export const UNATTENDED =
  'This unattended turn cannot request tool approval. Use bypassPermissions or retry interactively.'
const UNATTENDED_REQUIRED = 'This tool always requires user approval and cannot run unattended. Retry interactively.'
export const PLAN_BLOCK =
  'Plan mode is read-only: this call would change something. Finish the plan, then call exit_plan_mode to ask the user to approve it.'

export const MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL =
  'This MCP tool requires manual approval in MCP settings and cannot run in an unattended turn. Turn on Auto Approve for this tool in MCP settings so unattended runs can use it when the agent permission mode allows, or retry interactively.'

export function decideMcpApproval(
  access: McpSourceToolAccess,
  mode: PermissionMode | undefined,
  interaction: ToolGuardInteractionState,
  options: { sessionAllows: boolean; planning?: boolean; readOnly?: boolean; explicitAsk?: boolean }
): ApprovalDecision {
  if (!access.enabled) return { kind: 'block', reason: 'This MCP tool is disabled or its server is unavailable.' }
  if ((mode === 'plan' || options.planning) && !options.readOnly) return { kind: 'block', reason: PLAN_BLOCK }
  if (interaction.currentTurn === 'none' && interaction.userResponse === 'unavailable')
    return { kind: 'block', reason: UNATTENDED }
  // An empty MCP ask list removes a source restriction. The session must still permit the call.
  if (!options.explicitAsk && (mode === 'bypassPermissions' || (options.sessionAllows && access.approval === 'auto')))
    return { kind: 'allow' }
  if (interaction.userResponse !== 'unavailable') return { kind: 'ask' }
  return {
    kind: 'block',
    reason: !options.explicitAsk && access.approval === 'prompt' ? MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL : UNATTENDED
  }
}

function requiresApproval(mode: PermissionMode, host: ApprovalHostFacts): boolean {
  if (host.approvalRequired) return true
  if (host.category === 'meta') return false
  if (host.category === 'read') return mode !== 'auto' && !host.withinAllowedRoots
  if (host.category === 'edit' && (mode === 'acceptEdits' || mode === 'auto')) return !host.withinAllowedRoots
  return mode !== 'auto'
}

/**
 * Disabled tools, protected SQLite and direct mise mutations are blocked in every mode.
 * Ordinary global installs require approval under the root session's mode, with Full Access
 * as the deliberate exception. Plan mode stays read-only. With no responder,
 * only an explicit host grant can lift routine approval within auto-mode limits.
 */
export function decideApproval(
  call: { readonly tool: string },
  host: ApprovalHostFacts,
  mode: PermissionMode,
  interaction: ToolGuardInteractionState,
  planning = false
): ApprovalDecision {
  const attendance = interaction.userResponse
  if (host.mandatoryBlock) return { kind: 'block', reason: host.mandatoryBlock }
  if (host.disabled) return { kind: 'block', reason: `Tool "${call.tool}" is disabled for this agent.` }
  if (host.sqliteGuard) return { kind: 'block', reason: host.sqliteGuard }
  if (host.delegation === 'unattended')
    return {
      kind: 'block',
      reason:
        'Cross-Session delegation requires an interactive user turn and is denied in delivery-, channel-, or scheduled-triggered turns. The call did not run; do not retry it in this turn. If this turn was started by a delivery with reply policy "completion", your final assistant output is returned to the sender automatically — write your answer as normal output instead.'
    }
  if (host.delegation === 'interactive' && mode !== 'auto' && mode !== 'bypassPermissions')
    host = { ...host, approvalRequired: true }
  if (host.miseMutation) return { kind: 'block', reason: `Blocked: ${host.miseMutation}.` }
  if (host.globalInstall) host = { ...host, approvalRequired: true }
  if (host.mcp)
    return decideMcpApproval(host.mcp, mode, interaction, {
      planning,
      sessionAllows:
        host.autoApproved ||
        mode === 'auto' ||
        (interaction.currentTurn === 'headless' && interaction.autoApproveHeadlessTools === true),
      readOnly: host.readOnly,
      explicitAsk: host.approvalRequired
    })
  const autoAllowed = host.autoApproved && !host.approvalRequired
  // Plan mode is read-only whatever the permission mode: what would ask in `default` is blocked too.
  if (
    (mode === 'plan' || planning) &&
    (host.category === 'edit' || (!autoAllowed && requiresApproval('default', host)))
  )
    return { kind: 'block', reason: PLAN_BLOCK }
  if (mode === 'bypassPermissions' && !host.nonBypassable) return { kind: 'allow' }
  if (autoAllowed || (host.sandboxed && !host.approvalRequired) || !requiresApproval(mode, host))
    return { kind: 'allow' }
  if (attendance === 'unavailable') {
    if (
      interaction.currentTurn === 'headless' &&
      interaction.autoApproveHeadlessTools &&
      // Only edits need this fallback. A headless grant must not expand read access in other modes.
      host.category === 'edit' &&
      !host.nonBypassable &&
      !requiresApproval('auto', host)
    )
      return { kind: 'allow' }
    return {
      kind: 'block',
      reason: host.approvalRequired && (!host.globalInstall || host.nonBypassable) ? UNATTENDED_REQUIRED : UNATTENDED
    }
  }
  return {
    kind: 'ask',
    ...(host.commandPolicy === undefined ? {} : { details: host.commandPolicy.details })
  }
}

type Answer =
  | { kind: 'granted'; args?: JsonValue }
  | { kind: 'denied'; feedback?: string }
  | { kind: 'unavailable' }
  | { kind: 'recheck' }

type ApprovalContext = {
  getPermissionMode(): PermissionMode | undefined
  getInteractionState(): ToolGuardInteractionState
  readPlan(): Promise<boolean>
  readFacts(args: JsonValue): Promise<ApprovalHostFacts>
  ask(
    request: Extract<ApprovalDecision, { kind: 'ask' }>,
    mode: PermissionMode,
    reevaluate: () => Promise<ApprovalDecision>
  ): Promise<Answer>
}

/** One invocation owns the initial decision, pending-card re-evaluation and final grant check. */
export async function authorizeTool(
  call: { readonly tool: string; readonly args: JsonValue; readonly signal: AbortSignal },
  context: ApprovalContext
): Promise<Exclude<Answer, { kind: 'recheck' }> | Extract<ApprovalDecision, { kind: 'block' }>> {
  const original = JSON.stringify(call.args)
  const changed = (reason = 'The tool approval context changed. Retry the call.') => ({
    kind: 'block' as const,
    reason
  })
  async function evaluate(args: JsonValue) {
    for (let attempt = 0; attempt < 3; attempt++) {
      call.signal.throwIfAborted()
      const active = await context.readPlan()
      const facts = await context.readFacts(args)
      call.signal.throwIfAborted()
      const mode = context.getPermissionMode() ?? 'default'
      if (facts.permissionMode !== undefined && facts.permissionMode !== mode) continue
      if (JSON.stringify(call.args) !== original)
        return { decision: changed(facts.commandPolicy?.changedReason), mode, facts }
      const interaction = context.getInteractionState()
      const decision = decideApproval(call, facts, mode, interaction, active)
      return { decision, mode, facts }
    }
    return undefined
  }

  const initial = await evaluate(call.args)
  if (!initial) return changed()
  const { decision, facts, mode } = initial
  if (decision.kind === 'block') return decision
  if (decision.kind === 'allow') return { kind: 'granted' }
  let pendingMode = mode
  let blocked: Extract<ApprovalDecision, { kind: 'block' }> | undefined
  const reevaluate = async () => {
    const review = await evaluate(call.args)
    if (review?.decision.kind === 'ask') pendingMode = review.mode
    const next = review?.decision ?? changed()
    if (next.kind === 'block') blocked = next
    return next
  }
  const answer = await context.ask(decision, mode, reevaluate)
  if (answer.kind === 'denied' || answer.kind === 'unavailable') return answer
  const args = answer.kind === 'granted' ? (answer.args ?? call.args) : call.args
  if (blocked) return blocked
  if (facts.mcp && JSON.stringify(args) !== original) return changed()
  const current = await evaluate(args)
  if (!current) return changed()
  if (current.decision.kind === 'block') return current.decision
  if (answer.kind === 'recheck') {
    return current.decision.kind === 'allow' ? { kind: 'granted' } : changed(facts.commandPolicy?.changedReason)
  }
  if (current.mode !== pendingMode || current.facts.commandPolicy?.context !== facts.commandPolicy?.context)
    return changed(facts.commandPolicy?.changedReason)
  return answer
}
