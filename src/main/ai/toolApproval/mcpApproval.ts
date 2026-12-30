import { randomUUID } from 'node:crypto'

import { buildRawMcpToolName, isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { resolveMcpSourceSkillAccess } from '@shared/ai/tools/mcpSourcePolicy'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { McpServer } from '@shared/data/types/mcpServer'

import type { AgentRuntimeToolApprovalRequest } from '../runtime/types'
import type { RedactionToolName } from './assistantToolNames'
import { sessionToolAccess, unavailableMcpTool, watchMcpRevocation } from './mcpAccess'
import { toolApprovalRegistry, type DispatchDecision } from './ToolApprovalRegistry'
import { authorizeTool, type ApprovalDecision } from './toolDecision'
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
