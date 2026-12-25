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

import type { LocalAgentLeaseInput } from '../LocalAgentMcpBridgeService'
import { registerRedactionTools } from './registerRedactionTools'

export function redactionLeaseTools({ sessionId, agentId }: LocalAgentLeaseInput): ReadonlySet<string> {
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

export function createRedactionController(input: LocalAgentLeaseInput, scope: ReadonlySet<string>) {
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
      registerRedactionTools(server, async (tool, args, signal) => {
        const request = AbortSignal.any([turn.signal, signal])
        const check = () => {
          request.throwIfAborted()
          if (!runtime.getLiveAssistantMessageId(sessionId) || !redactionLeaseTools(input).has(tool))
            throw new Error('Redaction requires an active local session')
        }
        check()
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
        check()
      })
      return withComponentPreferences(server, 'app', { scope: (name) => scope.has(name) })
    },
    async dispose() {
      terminal.dispose()
      idle.dispose()
      turn.abort()
    }
  }
}
