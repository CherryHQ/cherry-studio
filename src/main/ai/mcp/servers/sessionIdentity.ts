import type { CallToolResult } from '@modelcontextprotocol/server'

import { application } from '@application'
import { AgentSessionDeliveryRoutingError } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { READONLY_EVENT_TURN_BLOCK_REASON } from '@main/ai/toolApproval/readonlyEventPolicy'

import type { AutonomyToolsContext } from './cherryAutonomyTools'

export function assertCurrentSessionIdentity(ctx: AutonomyToolsContext): void {
  const session = agentSessionService.getById(ctx.sessionId)
  if (session.agentId !== ctx.agentId) {
    throw new AgentSessionDeliveryRoutingError('SENDER_FORBIDDEN', 'The active runtime no longer owns this Session')
  }
}

export function readonlyEventTurnError(ctx: AutonomyToolsContext, toolName: string): CallToolResult | null {
  const interaction = application.get('AgentSessionRuntimeService').getInteractionState(ctx.sessionId, ctx.contextId)
  if (interaction.readonlyEventTurn !== true) return null
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({ ok: false, error: `${READONLY_EVENT_TURN_BLOCK_REASON} (${toolName})` })
      }
    ]
  }
}
