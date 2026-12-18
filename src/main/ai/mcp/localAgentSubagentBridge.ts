import { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { BaseService } from '@main/core/lifecycle'
import {
  AGENT_DELEGATE_TOOL_NAME,
  DELEGATION_CANCEL_TOOL_NAME,
  DELEGATION_RESPOND_APPROVAL_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import {
  buildSubagentRosterPrompt,
  LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS,
  LOCAL_AGENT_SUBAGENT_SERVER_NAME,
  MAX_CONSECUTIVE_DELEGATION_ROUNDS,
  normalizeSubagentDelegation,
  type ResolvedSubagentMember
} from '@shared/ai/agentSubagentDelegation'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'

import type { LocalAgentMcpLease } from './LocalAgentMcpBridgeService'

export { LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS, LOCAL_AGENT_SUBAGENT_SERVER_NAME }

export const AGENT_LIST_TOOL_NAME = 'agent_list'

export const LOCAL_AGENT_SUBAGENT_TOOL_NAMES = [
  AGENT_LIST_TOOL_NAME,
  AGENT_DELEGATE_TOOL_NAME,
  DELEGATION_CANCEL_TOOL_NAME,
  DELEGATION_RESPOND_APPROVAL_TOOL_NAME
] as const

const DelegateInputSchema = z.strictObject({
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
    .describe('Existing user workspace ID. Omit to use the current session workspace.')
})

const CancelInputSchema = z.strictObject({
  request_id: z.string().trim().min(1).describe('Request ID returned by agent_delegate.')
})

const RespondApprovalInputSchema = z.strictObject({
  request_id: z.string().trim().min(1),
  approval_id: z.string().trim().min(1),
  decision: z.enum(['approve', 'deny', 'ask_user']),
  reason: z.string().trim().max(500).optional()
})

function errorResult(code: string, message: string) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, error: { code, message } }) }],
    isError: true
  }
}

/** Resolve enabled, available subagents configured for the given session (excluding the owning agent). */
export function resolveConfiguredSubagents(sessionId: string, agentId: string): ResolvedSubagentMember[] {
  const delegation = normalizeSubagentDelegation(agentSessionService.getSubagentDelegation(sessionId), agentId)
  if (!delegation) return []

  const resolved: ResolvedSubagentMember[] = []
  for (const member of delegation.members) {
    const target = agentService.getAgent(member.agentId)
    if (!target || target.id === agentId) continue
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

function resolveDelegationWorkspace(
  sessionId: string,
  explicitWorkspaceId?: string
): { workspace: AgentSessionWorkspaceSource; environmentId?: string } {
  if (explicitWorkspaceId) {
    return { workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: explicitWorkspaceId } }
  }
  const caller = agentSessionService.getById(sessionId)
  if (caller.workspace.type !== AGENT_WORKSPACE_TYPE.USER) {
    return { workspace: { type: AGENT_WORKSPACE_TYPE.SYSTEM } }
  }
  const environmentId =
    caller.environmentId && (!caller.environment || caller.environment.releasedAt === null)
      ? caller.environmentId
      : undefined
  return {
    workspace: { type: AGENT_WORKSPACE_TYPE.USER, workspaceId: caller.workspaceId },
    ...(environmentId ? { environmentId } : {})
  }
}

export function createLocalAgentSubagentServer({
  sessionId,
  agentId,
  isReadOnly
}: {
  sessionId: string
  agentId: string
  isReadOnly?: () => boolean
}): McpServer {
  const server = new McpServer({ name: LOCAL_AGENT_SUBAGENT_SERVER_NAME, version: '1.0.0' })
  const initialRoster = resolveConfiguredSubagents(sessionId, agentId)
  const rosterPrompt = buildSubagentRosterPrompt(initialRoster)
  const delegateDescription = [
    'Delegate a subtask asynchronously to a configured Cherry subagent in its own isolated session (with its own model, credentials, and quota). Returns immediately while the subagent runs in the background; its reply appears inline in this conversation when finished.',
    rosterPrompt
  ]
    .filter(Boolean)
    .join('\n\n')

  server.registerTool(
    AGENT_LIST_TOOL_NAME,
    {
      description: 'List configured Cherry subagents available for delegation from this session.',
      inputSchema: z.object({})
    },
    () => {
      const agents = resolveConfiguredSubagents(sessionId, agentId)
      return {
        content: [{ type: 'text', text: JSON.stringify({ agents }) }]
      }
    }
  )

  server.registerTool(
    AGENT_DELEGATE_TOOL_NAME,
    {
      description: delegateDescription,
      inputSchema: DelegateInputSchema
    },
    (args) => {
      let callerSession
      try {
        callerSession = agentSessionService.getById(sessionId)
      } catch (error) {
        return errorResult('SENDER_UNAVAILABLE', error instanceof Error ? error.message : 'Caller session not found')
      }
      if (callerSession.agentId !== agentId) {
        return errorResult('SENDER_FORBIDDEN', 'The active runtime no longer owns this Session')
      }
      if (agentSessionService.isDelegatedSubagentSession(sessionId)) {
        return errorResult('RECURSIVE_DELEGATION_FORBIDDEN', 'Subagent sessions cannot delegate to other subagents')
      }

      const interaction = application.get('AgentSessionRuntimeService').getInteractionState(sessionId)
      if (interaction.currentTurn === 'headless' || interaction.userResponse === 'unavailable') {
        return errorResult('SESSION_TOOL_FORBIDDEN', 'Subagent delegation requires an interactive user turn')
      }
      if (interaction.deliveryTurnKind && interaction.deliveryTurnKind !== 'delegation-reply') {
        return errorResult('SESSION_TOOL_FORBIDDEN', 'Subagent delegation is not permitted during this delivery turn')
      }
      if (isReadOnly?.()) {
        return errorResult('READ_ONLY_MODE', 'Subagent delegation is disabled while in plan/read-only mode')
      }
      if (
        agentSessionMessageService.countConsecutiveDelegationReplies(sessionId) >= MAX_CONSECUTIVE_DELEGATION_ROUNDS
      ) {
        return errorResult(
          'DELEGATION_ROUND_LIMIT',
          `Reached the maximum of ${MAX_CONSECUTIVE_DELEGATION_ROUNDS} consecutive subagent rounds for this user turn; summarize current progress and ask the user how to proceed.`
        )
      }

      const configured = resolveConfiguredSubagents(sessionId, agentId)
      if (configured.length === 0) {
        return errorResult('NO_SUBAGENTS', 'No enabled subagents are configured for this Agent')
      }

      const requestedId = args.target_agent_id?.trim()
      const targetId =
        requestedId ||
        configured.find((member) => member.isDefault)?.id ||
        (configured.length === 1 ? configured[0].id : undefined)
      if (!targetId) {
        return errorResult(
          'TARGET_REQUIRED',
          'target_agent_id is required when no default subagent is configured; call agent_list to choose one'
        )
      }
      if (targetId === agentId) {
        return errorResult('SELF_DELEGATION_FORBIDDEN', 'An Agent cannot delegate to itself')
      }
      const allowed = configured.find((member) => member.id === targetId)
      if (!allowed) {
        return errorResult('TARGET_NOT_ALLOWED', `Agent "${targetId}" is not in this Agent's enabled subagent roster`)
      }

      const target = agentService.getAgent(targetId)
      if (
        !target ||
        (target.type === 'local' && !target.localRuntime?.enabled) ||
        !runtimeDriverRegistry.getAgentSessionDriver(target.type)
      ) {
        return errorResult('TARGET_UNAVAILABLE', 'The target subagent is unavailable or disabled')
      }

      try {
        const configuredDelegation = normalizeSubagentDelegation(
          agentSessionService.getSubagentDelegation(sessionId),
          agentId
        )
        const memberConfig = configuredDelegation?.members.find((member) => member.agentId === target.id)
        const { workspace, environmentId } = resolveDelegationWorkspace(sessionId, args.workspace_id)
        const created = application.get('AgentSessionDeliveryService').acceptWithNewSession({
          delegation: true,
          senderAgentId: agentId,
          senderSessionId: sessionId,
          targetAgentId: target.id,
          sessionName: args.title?.trim() || memberConfig?.role?.trim() || '',
          workspace,
          ...(environmentId ? { environmentId } : {}),
          ...(target.type === 'local' && memberConfig?.localModel ? { localModel: memberConfig.localModel } : {}),
          ...(target.type !== 'local' && memberConfig?.model ? { model: memberConfig.model } : {}),
          ...(memberConfig?.reasoningEffort ? { reasoningEffort: memberConfig.reasoningEffort } : {}),
          content: args.message.trim()
        })
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                ok: true,
                agentId: created.session.agentId,
                sessionId: created.session.id,
                requestId: created.message.id,
                originSessionId: sessionId,
                workspace: created.session.workspace,
                delivery: created.message.delivery
              })
            }
          ]
        }
      } catch (error) {
        return errorResult('DELEGATION_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )

  server.registerTool(
    DELEGATION_CANCEL_TOOL_NAME,
    {
      description: 'Cancel an active subagent delegation owned by this session using its requestId.',
      inputSchema: CancelInputSchema
    },
    async (args) => {
      const interaction = application.get('AgentSessionRuntimeService').getInteractionState(sessionId)
      if (
        interaction.currentTurn === 'headless' ||
        interaction.userResponse === 'unavailable' ||
        (interaction.deliveryTurnKind &&
          interaction.deliveryTurnKind !== 'delegation-reply' &&
          interaction.deliveryTurnKind !== 'delegation-approval-review')
      ) {
        return errorResult('SESSION_TOOL_FORBIDDEN', 'Cancellation requires an interactive user turn')
      }
      try {
        await application.get('AgentDelegationService').cancel(sessionId, args.request_id)
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, requestId: args.request_id }) }]
        }
      } catch (error) {
        return errorResult('CANCEL_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )

  server.registerTool(
    DELEGATION_RESPOND_APPROVAL_TOOL_NAME,
    {
      description:
        'Arbitrate a pending tool permission request from a delegated subagent ("approve", "deny", or "ask_user" to escalate to the user).',
      inputSchema: RespondApprovalInputSchema
    },
    (args) => {
      const interaction = application.get('AgentSessionRuntimeService').getInteractionState(sessionId)
      if (
        interaction.currentTurn === 'headless' ||
        interaction.userResponse === 'unavailable' ||
        (interaction.deliveryTurnKind && interaction.deliveryTurnKind !== 'delegation-approval-review')
      ) {
        return errorResult('SESSION_TOOL_FORBIDDEN', 'Subagent approval arbitration requires an interactive turn')
      }
      if (isReadOnly?.()) {
        return errorResult('READ_ONLY_MODE', 'Subagent approval arbitration is disabled while in plan/read-only mode')
      }
      try {
        const result = application
          .get('AgentDelegationService')
          .arbitrate(sessionId, args.request_id, args.approval_id, args.decision, args.reason)
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (error) {
        return errorResult('ARBITRATION_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )

  return server
}

/**
 * Issue a session-scoped loopback MCP lease exposing configured subagents to a
 * local agent runtime. Strictly returns `undefined` for headless or owned child
 * sessions so delegated subagents can never recurse.
 */
export async function acquireLocalAgentSubagentLease({
  sessionId,
  agentId,
  headless,
  signal,
  isReadOnly
}: {
  sessionId: string
  agentId: string
  headless: boolean
  signal: AbortSignal
  isReadOnly?: () => boolean
}): Promise<LocalAgentMcpLease | undefined> {
  if (headless || !agentId || agentSessionService.isDelegatedSubagentSession(sessionId)) return undefined

  const bridge = application.getExisting('LocalAgentMcpBridgeService')
  if (!bridge) return undefined
  if (bridge instanceof BaseService && !bridge.isReady) return undefined
  if (resolveConfiguredSubagents(sessionId, agentId).length === 0) return undefined

  const lease = await bridge.issueMcpLease(() => createLocalAgentSubagentServer({ sessionId, agentId, isReadOnly }))
  if (signal.aborted) {
    await lease.dispose().catch(() => {})
    signal.throwIfAborted()
  }
  return lease
}
