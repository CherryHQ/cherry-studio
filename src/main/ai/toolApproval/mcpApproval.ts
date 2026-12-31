import { randomUUID } from 'node:crypto'

import {
  SESSION_DELIVERIES_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import {
  CONFIG_TOOL_NAME,
  CRON_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  MCP_EVENTS_LIST_TOOL_NAME,
  MCP_TASK_LIST_TOOL_NAME,
  MCP_TASK_STATUS_TOOL_NAME,
  NOTIFY_TOOL_NAME,
  TO_MARKDOWN_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME
} from '@shared/ai/builtinTools'
import { buildRawMcpToolName, CHERRY_MCP_SERVER, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { resolveMcpSourceSkillAccess } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { McpServer } from '@shared/data/types/mcpServer'

import type { AgentRuntimeToolApprovalRequest } from '../runtime/types'
import type { RedactionToolName } from './assistantToolNames'
import { liveExternalToolAccess, sessionToolAccess, unavailableMcpTool, watchMcpRevocation } from './mcpAccess'
import { isAllowedInReadonlyEventTurn, READONLY_EVENT_TURN_BLOCK_REASON } from './readonlyEventPolicy'
import { toolApprovalRegistry, type DispatchDecision } from './ToolApprovalRegistry'
import {
  authorizeTool,
  MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL,
  type ApprovalDecision,
  type McpAccess
} from './toolDecision'
import type { ToolGuardInteractionState } from './toolGuards'

type Request = Omit<AgentRuntimeToolApprovalRequest, 'approvalId'>
type Mode = () => AgentPermissionMode | undefined

// Bind the reply to the original request, including revocations that occurred while the card was open.
export async function waitForMcpApproval(
  sessionId: string,
  request: Request,
  signal: AbortSignal,
  mode: Mode,
  review: () => ApprovalDecision | undefined,
  emit: (request: AgentRuntimeToolApprovalRequest) => void,
  externalId?: string
): Promise<DispatchDecision> {
  const { toolName, toolCallId, input, presentation } = request
  const original = JSON.stringify(input)
  const approvalId = randomUUID()
  const { promise, resolve } = Promise.withResolvers<DispatchDecision>()
  let pendingMode = mode()
  let revoked = false
  const stop = watchMcpRevocation(
    externalId,
    input.server_id,
    () => review()?.kind !== 'block',
    () => {
      revoked = true
    }
  )
  const changed = 'Tool approval context changed. Retry the call.'
  const current = () =>
    revoked || signal.aborted || JSON.stringify(input) !== original
      ? { kind: 'block' as const, reason: changed }
      : review()
  try {
    if (
      toolApprovalRegistry.register({
        approvalId,
        sessionId,
        toolCallId,
        toolName,
        originalInput: input,
        presentation,
        signal,
        resolve,
        reevaluate: async () => {
          const next = current()
          if (next?.kind === 'ask') {
            pendingMode = mode()
            return
          }
          return next?.kind === 'allow'
            ? { approved: true, reevaluated: true }
            : { approved: false, reevaluated: true, reason: next?.reason ?? changed }
        }
      })
    ) {
      try {
        emit({ ...request, approvalId })
      } catch {
        toolApprovalRegistry.dispatch(approvalId, { approved: false, reason: 'Approval presentation failed' })
      }
    }
    const answer = await promise
    if (!answer.approved) return answer
    const next = current()
    if (
      !next ||
      next.kind === 'block' ||
      JSON.stringify(answer.updatedInput ?? input) !== original ||
      (answer.reevaluated ? next.kind !== 'allow' : mode() !== pendingMode)
    )
      return { approved: false, reason: next?.kind === 'block' ? next.reason : changed }
    return answer
  } finally {
    stop()
  }
}

type LocalApproval<Tool extends string> = [
  sessionId: string,
  tool: Tool,
  input: Record<string, unknown>,
  signal: AbortSignal,
  mode: Mode,
  interaction: () => ToolGuardInteractionState,
  disabled: () => readonly string[] | undefined,
  emit: (request: AgentRuntimeToolApprovalRequest) => void
]

export function approveLocalAutomation(...args: LocalApproval<'js' | 'reset'>) {
  return approveLocalTool('automation', ...args)
}

export function approveLocalRedaction(...args: LocalApproval<RedactionToolName>) {
  return approveLocalTool('app', ...args)
}

// Native protocol choices do not authorize tools on Cherry's local MCP leases.
async function approveLocalTool(
  server: 'app' | 'automation',
  ...[sessionId, tool, input, signal, mode, interaction, disabled, emit]: LocalApproval<string>
) {
  const toolName = buildRawMcpToolName(server, tool)
  const review = () => {
    const state = interaction()
    const allowed =
      state.currentTurn === 'interactive' &&
      !state.readonlyEventTurn &&
      !isAgentMcpToolDisabled(toolName, disabled() ?? [])
    return authorizeTool(
      allowed ? (sessionToolAccess(server, tool, input) ?? unavailableMcpTool) : unavailableMcpTool,
      mode(),
      state
    )
  }
  const initial = review()
  if (initial.kind === 'block') throw new Error(initial.reason)
  if (initial.kind === 'allow') return
  const answer = await waitForMcpApproval(
    sessionId,
    {
      toolCallId: randomUUID(),
      toolName,
      input,
      presentation: 'message',
      providerMetadata: { cherry: { transport: 'local-mcp-approval' } }
    },
    signal,
    mode,
    review,
    emit
  )
  if (!answer.approved) throw new Error(answer.reason ?? 'Tool approval denied')
}

// The manifest and file can arrive on different connections. A new prompt cannot be answered by the original call.
export function bindSkillRead(selected: () => McpServer, uri: string) {
  const read = () => {
    const access = resolveMcpSourceSkillAccess(selected(), uri)
    if (!access.enabled) throw new Error('This MCP skill is disabled in its server settings')
    return access.approval
  }
  const initial = read()
  return () => {
    if (read() === 'prompt' && initial === 'auto') throw new Error('MCP skill approval changed')
  }
}

export const HEADLESS_LOCAL_MCP_READONLY_BLOCK =
  'Scheduled local Agent runs are restricted to read-only MCP tools and result notifications (notify).'

export type LocalLeasedMcpTarget =
  | { readonly kind: 'builtin'; readonly serverId: string }
  | { readonly kind: 'skills' }
  | {
      readonly kind: 'external'
      readonly serverId: string
      readonly serverName?: string
      readonly wireServerName: string
      readonly resolvePolicyTool: (toolName: string) => { id?: string; name: string; readOnlyHint?: boolean }
    }

const TRUSTED_READONLY_LOCAL_BUILTIN_TOOLS = new Set<string>([
  WEB_SEARCH_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  KB_SEARCH_TOOL_NAME,
  KB_READ_TOOL_NAME,
  KB_LIST_TOOL_NAME,
  SESSION_LIST_TOOL_NAME,
  SESSION_SEARCH_TOOL_NAME,
  SESSION_READ_TOOL_NAME,
  'agent_list',
  SESSION_DELIVERIES_TOOL_NAME,
  'cli_list',
  'cli_search',
  TO_MARKDOWN_TOOL_NAME,
  MCP_TASK_LIST_TOOL_NAME,
  MCP_TASK_STATUS_TOOL_NAME,
  MCP_EVENTS_LIST_TOOL_NAME,
  'list_mcp_skills',
  'load_mcp_skill',
  'read_mcp_skill_file',
  'list_skills',
  'get_skill_list',
  'read_skill',
  'read_skill_file',
  'search_skills',
  'product_info',
  'redaction_status',
  'redaction_overview',
  'render_ui',
  'read_ui_state'
])

function isLocalBuiltinMcpCallReadOnly(
  serverId: string,
  tool: string,
  input: Readonly<Record<string, unknown>> | undefined,
  access: McpAccess
): boolean {
  if (access.readOnly === true) return true
  if (serverId === CHERRY_MCP_SERVER.WORKSPACE && tool === 'memory') return input?.action === 'search'
  if (serverId === CHERRY_MCP_SERVER.WORKSPACE && tool === CONFIG_TOOL_NAME) return input?.action === 'status'
  if (serverId === CHERRY_MCP_SERVER.SCHEDULES && tool === CRON_TOOL_NAME) {
    return input?.action === 'list' || input?.action === 'runs'
  }
  if (tool === NOTIFY_TOOL_NAME) return false
  if (tool === 'read_file') return serverId === CHERRY_MCP_SERVER.FILES
  return TRUSTED_READONLY_LOCAL_BUILTIN_TOOLS.has(tool)
}

/** Whether a Cherry built-in MCP tool has at least one read-only or notification action allowed in headless local runs. */
export function isLocalHeadlessBuiltinToolExposed(serverId: string, tool: string): boolean {
  if (serverId === CHERRY_MCP_SERVER.WORKSPACE && (tool === 'memory' || tool === CONFIG_TOOL_NAME)) return true
  if (serverId === CHERRY_MCP_SERVER.SCHEDULES && (tool === CRON_TOOL_NAME || tool === NOTIFY_TOOL_NAME)) return true
  if (
    serverId === CHERRY_MCP_SERVER.EXTENSIONS &&
    (tool === 'list_mcp_skills' || tool === 'load_mcp_skill' || tool === 'read_mcp_skill_file')
  ) {
    return true
  }
  if (tool === 'read_file') return serverId === CHERRY_MCP_SERVER.FILES
  return TRUSTED_READONLY_LOCAL_BUILTIN_TOOLS.has(tool)
}

function isExternalMcpKeyDisabled(serverKey: string, toolName: string, disabled: ReadonlySet<string>): boolean {
  return (
    disabled.has(`mcp__${serverKey}`) ||
    disabled.has(`mcp__${serverKey}__*`) ||
    disabled.has(buildRawMcpToolName(serverKey, toolName))
  )
}

export function isLocalExternalMcpToolDisabled(
  wireServerName: string,
  serverId: string,
  toolName: string,
  toolId: string | undefined,
  disabled: readonly string[] | undefined,
  serverName?: string
): boolean {
  const list = disabled ?? []
  if (list.length === 0) return false
  const disabledSet = new Set(list)
  if (disabledSet.has('mcp__*')) return true
  if (toolId && disabledSet.has(toolId)) return true
  return (
    isExternalMcpKeyDisabled(wireServerName, toolName, disabledSet) ||
    isExternalMcpKeyDisabled(serverId, toolName, disabledSet) ||
    Boolean(serverName && isExternalMcpKeyDisabled(serverName, toolName, disabledSet))
  )
}

/** Whether an external MCP tool is eligible to be listed or called during a headless scheduled local run. */
export function isLocalExternalMcpToolVisible(
  wireServerName: string,
  serverId: string,
  tool: { id?: string; name: string; readOnlyHint?: boolean },
  options: { headless: boolean; disabled: readonly string[] | undefined; serverName?: string }
): boolean {
  if (
    isLocalExternalMcpToolDisabled(wireServerName, serverId, tool.name, tool.id, options.disabled, options.serverName)
  )
    return false
  if (!options.headless) return true
  // Only host-owned readOnly declarations authorize unattended external tool exposure.
  const access = liveExternalToolAccess(serverId, { id: tool.id, name: tool.name })
  return access.enabled && access.approval === 'auto' && access.readOnly === true
}

/** Authorize a built-in or external MCP tool call arriving over a leased local-runtime HTTP endpoint. */
export async function approveLocalLeasedMcpTool(
  sessionId: string,
  target: LocalLeasedMcpTarget,
  tool: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
  options: {
    headless: boolean
    mode: Mode
    interaction: () => ToolGuardInteractionState
    disabled: () => readonly string[] | undefined
    emit: (request: AgentRuntimeToolApprovalRequest) => void
    verifyBinding?: () => { readonly valid: boolean; readonly reason?: string }
    displayInfo?: { readonly serverName?: string; readonly toolName?: string; readonly displayName?: string }
  }
): Promise<void> {
  const toolName =
    target.kind === 'builtin'
      ? buildRawMcpToolName(target.serverId, tool)
      : target.kind === 'skills'
        ? buildRawMcpToolName('skills', tool)
        : buildRawMcpToolName(target.wireServerName, tool)
  const displayToolName =
    target.kind === 'external' && (options.displayInfo?.serverName || target.serverName)
      ? buildRawMcpToolName(
          options.displayInfo?.serverName ?? target.serverName!,
          options.displayInfo?.toolName ?? tool
        )
      : toolName

  const review = (): ApprovalDecision => {
    const binding = options.verifyBinding?.()
    if (binding && !binding.valid) {
      return { kind: 'block', reason: binding.reason ?? 'This MCP server binding is no longer valid.' }
    }
    const disabledList = options.disabled()
    const policyTool = target.kind === 'external' ? target.resolvePolicyTool(tool) : undefined
    const isDisabled =
      target.kind === 'builtin' || target.kind === 'skills'
        ? isAgentMcpToolDisabled(toolName, disabledList ?? [])
        : isLocalExternalMcpToolDisabled(
            target.wireServerName,
            target.serverId,
            tool,
            policyTool?.id,
            disabledList,
            target.serverName
          )
    if (isDisabled) return { kind: 'block', reason: `The ${toolName} tool is disabled for this agent.` }

    const state = options.interaction()
    if (target.kind === 'skills') {
      if (state.readonlyEventTurn && !isAllowedInReadonlyEventTurn(toolName)) {
        return { kind: 'block', reason: READONLY_EVENT_TURN_BLOCK_REASON }
      }
      const skillAccess: McpAccess = { enabled: true, approval: 'auto', readOnly: true }
      if (options.headless || state.currentTurn === 'headless') return { kind: 'allow' }
      return authorizeTool(skillAccess, options.mode(), state)
    }

    if (
      target.kind === 'builtin' &&
      (target.serverId === CHERRY_MCP_SERVER.AUTOMATION || target.serverId === CHERRY_MCP_SERVER.APP) &&
      (state.currentTurn !== 'interactive' || state.readonlyEventTurn)
    ) {
      return { kind: 'block', reason: `${toolName} requires an active interactive turn.` }
    }

    if (state.readonlyEventTurn && !isAllowedInReadonlyEventTurn(toolName)) {
      return { kind: 'block', reason: READONLY_EVENT_TURN_BLOCK_REASON }
    }

    const rawAccess =
      target.kind === 'builtin'
        ? (sessionToolAccess(target.serverId, tool, input) ?? unavailableMcpTool)
        : liveExternalToolAccess(target.serverId, { id: policyTool?.id, name: tool })
    const isReadOnly =
      target.kind === 'builtin'
        ? isLocalBuiltinMcpCallReadOnly(target.serverId, tool, input, rawAccess)
        : rawAccess.readOnly === true
    const effectiveAccess: McpAccess = isReadOnly ? { ...rawAccess, readOnly: true } : rawAccess

    if (options.headless || state.currentTurn === 'headless') {
      if (!effectiveAccess.enabled) {
        return { kind: 'block', reason: 'This MCP tool is disabled or its server is unavailable.' }
      }
      if (effectiveAccess.interactiveOnly) {
        return { kind: 'block', reason: 'This tool requires an interactive user turn. Do not retry in this turn.' }
      }
      const allowsHeadlessNotify =
        target.kind === 'builtin' && target.serverId === CHERRY_MCP_SERVER.SCHEDULES && tool === NOTIFY_TOOL_NAME
      if (!isReadOnly && !allowsHeadlessNotify) {
        return { kind: 'block', reason: HEADLESS_LOCAL_MCP_READONLY_BLOCK }
      }
      if (effectiveAccess.approval !== 'auto') {
        return { kind: 'block', reason: MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL }
      }
      return { kind: 'allow' }
    }

    return authorizeTool(effectiveAccess, options.mode(), state)
  }

  const initial = review()
  if (initial.kind === 'block') throw new Error(initial.reason)
  if (initial.kind === 'allow') return
  const answer = await waitForMcpApproval(
    sessionId,
    {
      toolCallId: randomUUID(),
      toolName: displayToolName,
      input,
      presentation: 'message',
      providerMetadata: {
        cherry: {
          transport: 'local-mcp-approval',
          ...(options.displayInfo?.displayName ? { displayName: options.displayInfo.displayName } : {})
        }
      }
    },
    signal,
    options.mode,
    review,
    options.emit,
    target.kind === 'external' ? target.serverId : undefined
  )
  if (!answer.approved) throw new Error(answer.reason ?? 'Tool approval denied')
  const postBinding = options.verifyBinding?.()
  if (postBinding && !postBinding.valid) {
    throw new Error(postBinding.reason ?? 'This MCP server binding is no longer valid.')
  }
}
