import { McpServer } from '@modelcontextprotocol/server'

import { application } from '@application'
import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { resolveAgentMcpToolExposure } from '@main/ai/agents/builtin/builtinAgentCapabilities'
import { REDACTION_TOOL_NAMES } from '@main/ai/toolApproval/assistantToolNames'
import { approveLocalRedaction } from '@main/ai/toolApproval/mcpApproval'
import { withComponentPreferences } from '@main/services/plugins/builtin/mcpPreferences'
import { buildRawMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import { registerRedactionTools } from './registerRedactionTools'

export interface RedactionControllerInput {
  sessionId: string
  agentId: string
  permissionMode: () => AgentPermissionMode | undefined
  signal: AbortSignal
  turnSignal?: () => AbortSignal
  skipApproval?: boolean
}

export function redactionLeaseTools({
  sessionId,
  agentId
}: Pick<RedactionControllerInput, 'sessionId' | 'agentId'>): ReadonlySet<string> {
  const agent = agentService.getAgent(agentId)
  if (
    agent?.type !== 'local' ||
    agentSessionService.getById(sessionId).agentId !== agentId ||
    agentChannelService.findBySessionId(sessionId)
  )
    return new Set()
  const exposure = resolveAgentMcpToolExposure(agent, { channelLinked: false })
  return new Set(
    REDACTION_TOOL_NAMES.filter(
      (name) =>
        exposure.allowsTool('app', name) &&
        !isAgentMcpToolDisabled(buildRawMcpToolName('app', name), agent.disabledTools ?? [])
    )
  )
}

export function createRedactionController(input: RedactionControllerInput) {
  const { agentId, sessionId, permissionMode } = input
  const runtime = application.get('AgentSessionRuntimeService')
  let turn = new AbortController()
  const finish = () => {
    turn.abort()
    turn = new AbortController()
  }
  const terminal = runtime.onTurnTerminal((event) => {
    if (event.sessionId === sessionId && event.boundary !== 'row-roll') finish()
  })
  const idle = runtime.onRuntimeIdle((event) => {
    if (event.sessionId === sessionId && !runtime.getLiveAssistantMessageId(sessionId)) finish()
  })
  return {
    createServer() {
      const server = new McpServer({ name: 'cherry_redaction', version: '1.0.0' })
      // Evaluate live scope per check so long-lived gateway leases reflect tool enable/disable toggles.
      const allowed = (name: string) =>
        !input.signal.aborted && !turn.signal.aborted && redactionLeaseTools(input).has(name)
      registerRedactionTools(server, async (tool, args, signal) => {
        const signals = [input.signal, turn.signal, signal]
        if (input.turnSignal) signals.push(input.turnSignal())
        const request = AbortSignal.any(signals)
        const check = () => {
          request.throwIfAborted()
          if (!runtime.getLiveAssistantMessageId(sessionId) || !allowed(tool))
            throw new Error('Redaction requires an active local session')
        }
        check()
        if (!input.skipApproval) {
          await approveLocalRedaction(
            sessionId,
            tool,
            args,
            request,
            permissionMode,
            () => runtime.getInteractionState(sessionId),
            () => agentService.getAgent(agentId)?.disabledTools,
            (approval) => runtime.presentLocalToolApproval(sessionId, approval)
          )
        }
        return () => {
          check()
        }
      })
      return withComponentPreferences(server, 'app', { allowed })
    },
    async dispose() {
      terminal.dispose()
      idle.dispose()
      turn.abort()
    }
  }
}
