import * as z from 'zod'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { modelService } from '@data/services/ModelService'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentSessionDeliveryEnvelope } from '@shared/ai/agentSessionDelivery'
import {
  type AgentSubagentDelegation,
  type LocalSubagentToolName,
  normalizeSubagentDelegation
} from '@shared/ai/agentSubagentDelegation'
import type { LocalAgentModelSelection } from '@shared/ai/localAgent'
import type { AgentSessionMessageEntity } from '@shared/data/api/schemas/agentSessionMessages'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { UniqueModelId } from '@shared/data/types/model'

export const MAX_CONSECUTIVE_DELEGATION_ROUNDS = 5

export const LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS: readonly LocalSubagentToolName[] = [
  'agent_list',
  'delegation_cancel',
  'delegation_respond_approval'
]

export const AgentDelegateToolInputSchema = z.strictObject({
  target_agent_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Enabled subagent ID from agent_list. Omit to use the configured default or sole subagent when available.'
    ),
  message: z.string().trim().min(1).describe('Self-contained task prompt to delegate to the subagent.'),
  title: z
    .string()
    .trim()
    .max(255)
    .optional()
    .describe(
      'Short purpose/role label (<= 12 Chinese chars or 2-6 words, e.g. "代码审查", "编写登录页"), not the full prompt.'
    ),
  workspace_id: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Existing user workspace ID. Omit to inherit the current project, or create a fresh managed workspace when unbound.'
    )
})

export const DelegationCancelToolInputSchema = z.strictObject({
  request_id: z.string().trim().min(1).describe('Request ID returned by agent_delegate.')
})

export const DelegationRespondApprovalToolInputSchema = z.strictObject({
  request_id: z.string().trim().min(1),
  approval_id: z.string().trim().min(1),
  decision: z.enum(['approve', 'deny', 'ask_user']),
  reason: z.string().trim().max(500).optional()
})

export function formatSubagentToolError(code: string, message: string) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: { code, message } }) }],
    isError: true
  }
}

/** Combine static Agent instructions with the subagent roster prompt only when the MCP lease is mounted. */
export function composeOptionalSystemPrompt(
  optionalSystemPrompt: string | undefined,
  optionalSubagentPrompt: string | undefined,
  hasSubagentLease: boolean
): string | undefined {
  const base = optionalSystemPrompt?.trim() || undefined
  const subagent = hasSubagentLease ? optionalSubagentPrompt?.trim() || undefined : undefined
  if (base && subagent) return `${base}\n\n${subagent}`
  return base ?? subagent
}

export interface ResolvedSubagentMember {
  id: string
  name: string
  type: string
  role?: string
  isDefault: boolean
}

export type AgentSessionDeliveryTurnKind =
  | 'forward-delegation'
  | 'delegation-reply'
  | 'delegation-approval-review'
  | 'delivery'

/** Forward delegation tasks carry `delegation: true` without reverse `inReplyTo` or `approvalReview` metadata. */
export function isForwardDelegationRequest(
  delivery?: (AgentSessionDeliveryEnvelope & { inReplyTo?: string | null }) | null,
  inReplyTo?: string | null
): boolean {
  if (!delivery?.delegation) return false
  return !(inReplyTo ?? delivery.inReplyTo) && !delivery.approvalReview
}

/** Classify a persisted cross-session delivery envelope by its runtime authorization scope. */
export function resolveAgentSessionDeliveryTurnKind(
  delivery?: (AgentSessionDeliveryEnvelope & { inReplyTo?: string | null }) | null,
  inReplyTo?: string | null
): AgentSessionDeliveryTurnKind | undefined {
  if (!delivery) return undefined
  if (!delivery.delegation) return 'delivery'
  if (delivery.approvalReview) return 'delegation-approval-review'
  if (inReplyTo ?? delivery.inReplyTo) return 'delegation-reply'
  return 'forward-delegation'
}

/** Resolve enabled, driver-backed subagents from a session delegation config (excluding `excludeAgentId`). */
export function resolveConfiguredSubagentsFromConfig(
  rawDelegation: AgentSubagentDelegation | null | undefined,
  excludeAgentId?: string
): ResolvedSubagentMember[] {
  const delegation = normalizeSubagentDelegation(rawDelegation ?? undefined, excludeAgentId)
  if (!delegation) return []

  const resolved: ResolvedSubagentMember[] = []
  for (const member of delegation.members) {
    const target = agentService.getAgent(member.agentId)
    if (!target || (excludeAgentId && target.id === excludeAgentId)) continue
    if (target.type === 'local' && !target.localRuntime?.enabled) continue
    if (!runtimeDriverRegistry.getAgentSessionDriver(target.type)) continue
    resolved.push({
      id: target.id,
      name: target.name,
      type: target.type,
      ...(member.role ? { role: member.role } : {}),
      isDefault: delegation.defaultAgentId === target.id
    })
  }
  return resolved
}

/** Resolve enabled, available subagents configured for the given session (excluding the owning agent). */
export function resolveConfiguredSubagents(sessionId: string, agentId: string): ResolvedSubagentMember[] {
  try {
    return resolveConfiguredSubagentsFromConfig(agentSessionService.getSubagentDelegation(sessionId), agentId)
  } catch {
    return []
  }
}

/** Build a concise, runtime-agnostic prompt block describing configured subagents. */
export function buildSubagentRosterPrompt(resolvedMembers: readonly ResolvedSubagentMember[]): string {
  if (resolvedMembers.length === 0) return ''
  const lines = resolvedMembers.map((member) => {
    const tags = [member.type, member.isDefault ? 'default' : undefined].filter(Boolean).join(', ')
    const rolePart = member.role ? ` — ${member.role}` : ''
    return `- ${member.name} (target_agent_id: "${member.id}", ${tags})${rolePart}`
  })
  return [
    '## Delegated Subagents',
    'The user has explicitly configured the following external Cherry subagent(s) for this session.',
    'Whenever the user asks to use/launch a subagent or delegate a subtask (including follow-ups such as "再来一次" / "do it again"), ALWAYS prefer calling `agent_delegate` (and cancel with `delegation_cancel`) over your own built-in subagent/task tool (such as `invoke_subagent`, `Agent`, `task`, or `spawn_agent`), unless the user explicitly asks to use your built-in subagent.',
    'Each subagent runs in its own isolated session with its own configured model, credentials, and quota, and delivers its final result back to you asynchronously when finished.',
    'Available subagents:',
    ...lines,
    'When delegating, pass `target_agent_id` (or omit it when a default subagent is marked above or only one subagent is listed), a concise `title` summarizing the subagent role or task purpose (<= 12 Chinese chars or 2-6 words), and a clear self-contained task `message`.',
    'If a subagent result fails your acceptance criteria, you may reject it concisely, explain what needs fixing, and delegate a focused revision round rather than accepting incomplete work.',
    'When a subagent pauses for tool permission review, call `delegation_respond_approval` with `decision`: `"approve"` when safe and within your plan, `"deny"` when unsafe or out of scope, or `"ask_user"` only for high-risk actions genuinely needing human confirmation.',
    'After dispatching, keep your interim reply to at most one short, natural sentence (e.g. "已交给 <子代理名> 处理，稍等结果。" / "Handed this off to <name>.") and wait for the completion reply instead of polling.',
    "Never expose internal plumbing to the user: do NOT mention tool or server names (`cherry-subagents`, `agent_delegate`), raw IDs (`target_agent_id`, `sessionId`, `requestId`, `deliveryId`), or protocol status strings (`accepted`, `outcome: success`). The user only sees a compact clickable subagent status chip in the main chat (not the subagent's full reply text), so when the subagent completes, always include the subagent's key output/answer directly in your final response."
  ].join('\n')
}

export class SubagentDelegationError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'SubagentDelegationError'
  }
}

function resolveInheritedDelegationWorkspace(
  callerSession: AgentSessionEntity,
  callerWorkspaceSource: AgentSessionWorkspaceSource | undefined,
  explicitWorkspaceId?: string
): { workspace: AgentSessionWorkspaceSource; environmentId?: string } {
  if (explicitWorkspaceId) {
    return { workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: explicitWorkspaceId } }
  }
  const baseSource: AgentSessionWorkspaceSource =
    callerWorkspaceSource ??
    (callerSession.workspace.type === AGENT_WORKSPACE_TYPE.USER
      ? { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: callerSession.workspaceId }
      : { type: AGENT_WORKSPACE_TYPE.SYSTEM })
  if (baseSource.type !== AGENT_WORKSPACE_TYPE.USER) {
    return { workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM } }
  }
  const environmentId =
    callerSession.environmentId &&
    callerSession.workspaceId === baseSource.workspaceId &&
    (!callerSession.environment || callerSession.environment.releasedAt === null)
      ? callerSession.environmentId
      : undefined
  return {
    workspace: baseSource,
    ...(environmentId ? { environmentId } : {})
  }
}

function resolveServableUniqueModel(modelId: UniqueModelId | undefined): UniqueModelId | undefined {
  if (!modelId) return undefined
  try {
    const db = application.get('DbService').getDb()
    return modelService.existsByIdTx(db, modelId) ? modelId : undefined
  } catch {
    return undefined
  }
}

function resolveServableLocalModel(
  selection: LocalAgentModelSelection | undefined
): LocalAgentModelSelection | undefined {
  if (!selection || selection.kind === 'native-default') return undefined
  if (selection.kind === 'cherry') {
    return resolveServableUniqueModel(selection.modelId) ? selection : undefined
  }
  return selection
}

export interface DispatchSubagentDelegationInput {
  callerSessionId: string
  callerAgentId: string
  callerWorkspaceSource?: AgentSessionWorkspaceSource
  targetAgentId?: string
  message: string
  title?: string
  explicitWorkspaceId?: string
  requireConfiguredRoster: boolean
  isReadOnly?: boolean
}

export function dispatchSubagentDelegation(input: DispatchSubagentDelegationInput): {
  session: AgentSessionEntity
  message: AgentSessionMessageEntity
} {
  let callerSession: AgentSessionEntity
  try {
    callerSession = agentSessionService.getById(input.callerSessionId)
  } catch (error) {
    throw new SubagentDelegationError(
      'SENDER_UNAVAILABLE',
      error instanceof Error ? error.message : 'Caller session not found'
    )
  }
  if (callerSession.agentId !== input.callerAgentId) {
    throw new SubagentDelegationError('SENDER_FORBIDDEN', 'The active runtime no longer owns this Session')
  }
  if (agentSessionService.isDelegatedSubagentSession(input.callerSessionId)) {
    throw new SubagentDelegationError(
      'RECURSIVE_DELEGATION_FORBIDDEN',
      'Subagent sessions cannot delegate to other subagents'
    )
  }
  if (input.isReadOnly) {
    throw new SubagentDelegationError('READ_ONLY_MODE', 'Subagent delegation is disabled while in plan/read-only mode')
  }
  const executionHead = application.getExisting('AgentSessionRuntimeService')?.getExecutionHead?.(input.callerSessionId)
  if (
    agentSessionMessageService.countConsecutiveDelegationReplies(input.callerSessionId, executionHead) >=
    MAX_CONSECUTIVE_DELEGATION_ROUNDS
  ) {
    throw new SubagentDelegationError(
      'DELEGATION_ROUND_LIMIT',
      `Reached the maximum of ${MAX_CONSECUTIVE_DELEGATION_ROUNDS} consecutive subagent rounds for this user turn; summarize current progress and ask the user how to proceed.`
    )
  }

  const delegation = normalizeSubagentDelegation(callerSession.subagentDelegation ?? undefined, input.callerAgentId)
  const configured = resolveConfiguredSubagentsFromConfig(delegation, input.callerAgentId)
  const requestedId = input.targetAgentId?.trim() || undefined
  if (requestedId === input.callerAgentId) {
    throw new SubagentDelegationError('SELF_DELEGATION_FORBIDDEN', 'An Agent cannot delegate to itself')
  }

  let targetId: string | undefined
  if (input.requireConfiguredRoster || delegation) {
    if (configured.length === 0) {
      throw new SubagentDelegationError('NO_SUBAGENTS', 'No enabled subagents are configured for this Agent')
    }
    targetId =
      requestedId ||
      configured.find((member) => member.isDefault)?.id ||
      (configured.length === 1 ? configured[0].id : undefined)
    if (!targetId) {
      throw new SubagentDelegationError(
        'TARGET_REQUIRED',
        'target_agent_id is required when no default subagent is configured; call agent_list to choose one'
      )
    }
    if (targetId === input.callerAgentId) {
      throw new SubagentDelegationError('SELF_DELEGATION_FORBIDDEN', 'An Agent cannot delegate to itself')
    }
    const memberEntry = delegation?.members.find((member) => member.agentId === targetId)
    if (!memberEntry) {
      throw new SubagentDelegationError(
        'TARGET_NOT_ALLOWED',
        `Agent "${targetId}" is not in this Agent's enabled subagent roster`
      )
    }
    if (!configured.some((member) => member.id === targetId)) {
      throw new SubagentDelegationError('TARGET_UNAVAILABLE', 'The target subagent is unavailable or disabled')
    }
  } else {
    if (!requestedId) {
      throw new SubagentDelegationError('TARGET_REQUIRED', 'target_agent_id is required')
    }
    targetId = requestedId
    const target = agentService.getAgent(targetId)
    if (!target || target.type !== 'local' || !target.localRuntime?.enabled) {
      throw new SubagentDelegationError(
        'TARGET_UNAVAILABLE',
        'Delegation requires an enabled local Agent from Agent Services'
      )
    }
    if (!runtimeDriverRegistry.getAgentSessionDriver(target.type)) {
      throw new SubagentDelegationError('TARGET_UNAVAILABLE', 'The target Agent runtime is unavailable')
    }
  }

  const target = agentService.getAgent(targetId)
  if (
    !target ||
    (target.type === 'local' && !target.localRuntime?.enabled) ||
    !runtimeDriverRegistry.getAgentSessionDriver(target.type)
  ) {
    throw new SubagentDelegationError('TARGET_UNAVAILABLE', 'The target subagent is unavailable or disabled')
  }

  const memberConfig = delegation?.members.find((member) => member.agentId === target.id)
  const { workspace, environmentId } = resolveInheritedDelegationWorkspace(
    callerSession,
    input.callerWorkspaceSource,
    input.explicitWorkspaceId
  )
  const validatedModel = target.type !== 'local' ? resolveServableUniqueModel(memberConfig?.model) : undefined
  const validatedLocalModel = target.type === 'local' ? resolveServableLocalModel(memberConfig?.localModel) : undefined

  try {
    return application.get('AgentSessionDeliveryService').acceptWithNewSession({
      delegation: true,
      senderAgentId: input.callerAgentId,
      senderSessionId: input.callerSessionId,
      targetAgentId: target.id,
      sessionName: input.title?.trim() || memberConfig?.role?.trim() || '',
      workspace,
      ...(environmentId ? { environmentId } : {}),
      ...(validatedLocalModel ? { localModel: validatedLocalModel } : {}),
      ...(validatedModel ? { model: validatedModel } : {}),
      ...(memberConfig?.reasoningEffort ? { reasoningEffort: memberConfig.reasoningEffort } : {}),
      content: input.message.trim()
    })
  } catch (error) {
    throw new SubagentDelegationError('DELEGATION_FAILED', error instanceof Error ? error.message : String(error))
  }
}
