import { McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'

import { application } from '@application'
import { agentSessionService } from '@data/services/AgentSessionService'
import {
  AgentDelegateToolInputSchema,
  buildSubagentRosterPrompt,
  DelegationCancelToolInputSchema,
  DelegationRespondApprovalToolInputSchema,
  dispatchSubagentDelegation,
  formatSubagentToolError,
  LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS,
  type ResolvedSubagentMember,
  resolveConfiguredSubagents,
  SubagentDelegationError
} from '@main/ai/agentSession/subagentDelegation'
import { BaseService } from '@main/core/lifecycle'
import {
  AGENT_DELEGATE_TOOL_NAME,
  DELEGATION_CANCEL_TOOL_NAME,
  DELEGATION_RESPOND_APPROVAL_TOOL_NAME
} from '@shared/ai/agentSessionDelivery'
import { LOCAL_AGENT_SUBAGENT_SERVER_NAME } from '@shared/ai/agentSubagentDelegation'

import type { LocalAgentMcpLease } from './LocalAgentMcpBridgeService'

export { LOCAL_AGENT_SUBAGENT_AUTO_APPROVED_TOOLS, LOCAL_AGENT_SUBAGENT_SERVER_NAME, resolveConfiguredSubagents }

export const AGENT_LIST_TOOL_NAME = 'agent_list'

export const LOCAL_AGENT_SUBAGENT_TOOL_NAMES = [
  AGENT_LIST_TOOL_NAME,
  AGENT_DELEGATE_TOOL_NAME,
  DELEGATION_CANCEL_TOOL_NAME,
  DELEGATION_RESPOND_APPROVAL_TOOL_NAME
] as const

function assertLiveSessionOwner(sessionId: string, agentId: string): ReturnType<typeof formatSubagentToolError> | null {
  try {
    const callerSession = agentSessionService.getById(sessionId)
    if (callerSession.agentId !== agentId) {
      return formatSubagentToolError('SENDER_FORBIDDEN', 'The active runtime no longer owns this Session')
    }
    return null
  } catch (error) {
    return formatSubagentToolError(
      'SENDER_UNAVAILABLE',
      error instanceof Error ? error.message : 'Caller session not found'
    )
  }
}

export function isLocalAgentSubagentBridgeAvailable(): boolean {
  const bridge = application.getExisting('LocalAgentMcpBridgeService')
  if (!bridge) return false
  return !(bridge instanceof BaseService) || bridge.isReady
}

export function createLocalAgentSubagentServer({
  sessionId,
  agentId,
  isReadOnly,
  initialRoster: snapshotRoster
}: {
  sessionId: string
  agentId: string
  isReadOnly?: () => boolean
  initialRoster?: readonly ResolvedSubagentMember[]
}): McpServer {
  const server = new McpServer({ name: LOCAL_AGENT_SUBAGENT_SERVER_NAME, version: '1.0.0' })
  const initialRoster = snapshotRoster ?? resolveConfiguredSubagents(sessionId, agentId)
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
      const ownerError = assertLiveSessionOwner(sessionId, agentId)
      if (ownerError) return ownerError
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
      inputSchema: AgentDelegateToolInputSchema
    },
    (args) => {
      const interaction = application.get('AgentSessionRuntimeService').getInteractionState(sessionId)
      if (interaction.currentTurn === 'headless' || interaction.userResponse === 'unavailable') {
        return formatSubagentToolError(
          'SESSION_TOOL_FORBIDDEN',
          'Subagent delegation requires an interactive user turn'
        )
      }
      if (interaction.deliveryTurnKind && interaction.deliveryTurnKind !== 'delegation-reply') {
        return formatSubagentToolError(
          'SESSION_TOOL_FORBIDDEN',
          'Subagent delegation is not permitted during this delivery turn'
        )
      }
      try {
        const created = dispatchSubagentDelegation({
          callerSessionId: sessionId,
          callerAgentId: agentId,
          targetAgentId: args.target_agent_id,
          message: args.message,
          title: args.title,
          explicitWorkspaceId: args.workspace_id,
          requireConfiguredRoster: true,
          isReadOnly: Boolean(isReadOnly?.())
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
        if (error instanceof SubagentDelegationError) {
          return formatSubagentToolError(error.code, error.message)
        }
        return formatSubagentToolError('DELEGATION_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )

  server.registerTool(
    DELEGATION_CANCEL_TOOL_NAME,
    {
      description: 'Cancel an active subagent delegation owned by this session using its requestId.',
      inputSchema: DelegationCancelToolInputSchema
    },
    async (args) => {
      const ownerError = assertLiveSessionOwner(sessionId, agentId)
      if (ownerError) return ownerError
      const interaction = application.get('AgentSessionRuntimeService').getInteractionState(sessionId)
      if (
        interaction.currentTurn === 'headless' ||
        interaction.userResponse === 'unavailable' ||
        (interaction.deliveryTurnKind &&
          interaction.deliveryTurnKind !== 'delegation-reply' &&
          interaction.deliveryTurnKind !== 'delegation-approval-review')
      ) {
        return formatSubagentToolError('SESSION_TOOL_FORBIDDEN', 'Cancellation requires an interactive user turn')
      }
      try {
        await application.get('AgentDelegationService').cancel(sessionId, args.request_id)
        return {
          content: [{ type: 'text', text: JSON.stringify({ ok: true, requestId: args.request_id }) }]
        }
      } catch (error) {
        return formatSubagentToolError('CANCEL_FAILED', error instanceof Error ? error.message : String(error))
      }
    }
  )

  server.registerTool(
    DELEGATION_RESPOND_APPROVAL_TOOL_NAME,
    {
      description:
        'Arbitrate a pending tool permission request from a delegated subagent ("approve", "deny", or "ask_user" to escalate to the user).',
      inputSchema: DelegationRespondApprovalToolInputSchema
    },
    (args) => {
      const ownerError = assertLiveSessionOwner(sessionId, agentId)
      if (ownerError) return ownerError
      const interaction = application.get('AgentSessionRuntimeService').getInteractionState(sessionId)
      if (
        interaction.currentTurn === 'headless' ||
        interaction.userResponse === 'unavailable' ||
        (interaction.deliveryTurnKind && interaction.deliveryTurnKind !== 'delegation-approval-review')
      ) {
        return formatSubagentToolError(
          'SESSION_TOOL_FORBIDDEN',
          'Subagent approval arbitration requires an interactive turn'
        )
      }
      if (isReadOnly?.()) {
        return formatSubagentToolError(
          'READ_ONLY_MODE',
          'Subagent approval arbitration is disabled while in plan/read-only mode'
        )
      }
      try {
        const result = application
          .get('AgentDelegationService')
          .arbitrate(sessionId, args.request_id, args.approval_id, args.decision, args.reason)
        return { content: [{ type: 'text', text: JSON.stringify(result) }] }
      } catch (error) {
        return formatSubagentToolError('ARBITRATION_FAILED', error instanceof Error ? error.message : String(error))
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
  isReadOnly,
  expectedRoster
}: {
  sessionId: string
  agentId: string
  headless: boolean
  signal: AbortSignal
  isReadOnly?: () => boolean
  expectedRoster?: readonly ResolvedSubagentMember[]
}): Promise<LocalAgentMcpLease | undefined> {
  if (headless || !agentId || agentSessionService.isDelegatedSubagentSession(sessionId)) return undefined
  if (!isLocalAgentSubagentBridgeAvailable()) return undefined
  const roster = expectedRoster ?? resolveConfiguredSubagents(sessionId, agentId)
  if (roster.length === 0) return undefined

  const bridge = application.get('LocalAgentMcpBridgeService')
  const lease = await bridge.issueMcpLease(() =>
    createLocalAgentSubagentServer({ sessionId, agentId, isReadOnly, initialRoster: roster })
  )
  if (signal.aborted) {
    await lease.dispose().catch(() => {})
    signal.throwIfAborted()
  }
  return lease
}
