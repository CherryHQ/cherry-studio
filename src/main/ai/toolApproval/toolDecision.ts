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
  /** Rewritten tool arguments supplied by the host, when it rewrote them. */
  readonly rewrittenArgs?: JsonValue
  /** A summary of the global-install command the host's detector found in the call; absent when it found none. */
  readonly globalInstall?: string
  /** Direct mutation of Cherry-managed tool state; blocked in every mode. */
  readonly miseMutation?: string
  /** The root session's effective permission mode also governs child installation decisions. */
  readonly globalInstallPermissionMode?: PermissionMode
  /** The mode these facts were derived under; the gate gathers them again if it changed meanwhile. */
  readonly permissionMode?: PermissionMode
  /** The host's destructive-command detector flagged the call. */
  readonly destructive: boolean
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

/** What the gate does with one call (D34): run it (perhaps with rewritten arguments), ask a person, or block it. */
export type ApprovalDecision =
  | { readonly kind: 'allow'; readonly args?: JsonValue }
  | {
      readonly kind: 'ask'
      readonly presentation: 'stream' | 'message'
      readonly args?: JsonValue
      readonly details?: JsonValue
    }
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
  options: { planning?: boolean; readOnly?: boolean; explicitAsk?: boolean } = {}
): ApprovalDecision {
  if (!access.enabled) return { kind: 'block', reason: 'This MCP tool is disabled or its server is unavailable.' }
  if ((mode === 'plan' || options.planning) && !options.readOnly) return { kind: 'block', reason: PLAN_BLOCK }
  if (interaction.currentTurn === 'none') return { kind: 'block', reason: UNATTENDED }
  if (!options.explicitAsk && mode === 'bypassPermissions') return { kind: 'allow' }
  if (!options.explicitAsk && access.approval === 'auto') {
    if (
      interaction.currentTurn === 'headless' &&
      interaction.userResponse === 'unavailable' &&
      mode !== 'auto' &&
      !interaction.autoApproveHeadlessTools
    )
      return { kind: 'block', reason: UNATTENDED }
    return { kind: 'allow' }
  }
  return interaction.userResponse === 'unavailable'
    ? { kind: 'block', reason: options.explicitAsk ? UNATTENDED : MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL }
    : { kind: 'ask', presentation: interaction.userResponse }
}

/** P7: whether `mode` asks a person for this call; `auto` stops only outside the allowed roots and for destructive shell. */
function requiresApproval(mode: PermissionMode, tool: string, host: ApprovalHostFacts): boolean {
  if (host.approvalRequired) return true
  if (host.category === 'meta') return false
  if (mode === 'auto') {
    if (tool === 'bash' || tool === 'powershell') return host.destructive
    if (host.category === 'read' || host.category === 'edit') return !host.withinAllowedRoots
    return false
  }
  if (host.category === 'read') return !host.withinAllowedRoots
  if (mode === 'acceptEdits' && host.category === 'edit') return !host.withinAllowedRoots
  // `default` and `plan` gate everything else (P13).
  return true
}

/**
 * Disabled tools, protected SQLite and direct mise mutations are blocked in every mode.
 * Ordinary global installs require approval under the root session's mode, with Full Access
 * as the deliberate exception. Plan mode stays read-only. With no responder,
 * only an explicit host grant can lift routine approval within auto-mode limits. Host rewrites apply in every mode.
 */
export function decideApproval(
  call: { readonly tool: string },
  host: ApprovalHostFacts,
  permissionMode: PermissionMode,
  interaction: ToolGuardInteractionState,
  planning = false
): ApprovalDecision {
  const attendance = interaction.userResponse
  let mode = permissionMode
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
  if (host.globalInstall) {
    host = { ...host, approvalRequired: true }
    mode = host.globalInstallPermissionMode ?? mode
  }
  if (host.mcp)
    return decideMcpApproval(host.mcp, mode, interaction, {
      planning,
      readOnly: host.readOnly,
      explicitAsk: host.approvalRequired
    })
  const rewritten = host.rewrittenArgs === undefined ? {} : { args: host.rewrittenArgs }
  const autoAllowed = host.autoApproved && !host.approvalRequired
  // Plan mode is read-only whatever the permission mode: what would ask in `default` is blocked too.
  if (
    (mode === 'plan' || planning) &&
    (host.category === 'edit' || (!autoAllowed && requiresApproval('default', call.tool, host)))
  )
    return { kind: 'block', reason: PLAN_BLOCK }
  if (mode === 'bypassPermissions' && !host.nonBypassable) return { kind: 'allow', ...rewritten }
  if (autoAllowed || (host.sandboxed && !host.approvalRequired) || !requiresApproval(mode, call.tool, host))
    return { kind: 'allow', ...rewritten }
  if (attendance === 'unavailable') {
    if (
      interaction.currentTurn === 'headless' &&
      interaction.autoApproveHeadlessTools &&
      (host.category === 'read' || host.category === 'edit') &&
      !host.nonBypassable &&
      !requiresApproval('auto', call.tool, host)
    )
      return { kind: 'allow', ...rewritten }
    return {
      kind: 'block',
      reason: host.approvalRequired && (!host.globalInstall || host.nonBypassable) ? UNATTENDED_REQUIRED : UNATTENDED
    }
  }
  return {
    kind: 'ask',
    presentation: attendance,
    ...rewritten,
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
  if (decision.kind === 'allow') return { kind: 'granted', args: decision.args }
  let blocked: Extract<ApprovalDecision, { kind: 'block' }> | undefined
  const reevaluate = async () => {
    const next = (await evaluate(call.args))?.decision ?? changed()
    if (next.kind === 'block') blocked = next
    return next
  }
  const answer = await context.ask(decision, mode, reevaluate)
  if (answer.kind === 'denied' || answer.kind === 'unavailable') return answer
  const args = answer.kind === 'granted' ? (answer.args ?? decision.args ?? call.args) : call.args
  if (blocked) return blocked
  if (facts.mcp && JSON.stringify(args) !== original) return changed()
  const current = await evaluate(args)
  if (!current) return changed()
  if (current.decision.kind === 'block') return current.decision
  if (answer.kind === 'recheck') {
    return current.decision.kind === 'allow'
      ? { kind: 'granted', args: current.decision.args }
      : changed(facts.commandPolicy?.changedReason)
  }
  if (
    current.mode !== mode ||
    current.facts.commandPolicy?.context !== facts.commandPolicy?.context ||
    (current.decision.args !== undefined && JSON.stringify(current.decision.args) !== JSON.stringify(args))
  )
    return changed(facts.commandPolicy?.changedReason)
  return { kind: 'granted', args: answer.args ?? decision.args }
}
