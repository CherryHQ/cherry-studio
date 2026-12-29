import { defineExtension, hook, ToolTask } from '@earendil-works/pi-durable'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { createPiInteractionPorts, type PiApprovalContext } from '@main/ai/toolApproval/piToolGate'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'

import { callKeyOf } from './piTestSupport'

export function fixtureGate(approval: PiApprovalContext, thread = runtimeId<'thread'>('root'), approved = true) {
  return createPiInteractionPorts({
    approval,
    root: () => thread,
    toolCallIdentity: async (call) => ({ toolCallId: call.key }),
    emit(event) {
      if (event.type === 'tool-approval-request') toolApprovalRegistry.dispatch(event.request.approvalId, { approved })
    }
  }).approvals
}

// Transport fixtures install only the SDK hook, without the conversation, prompt and model behavior.
export function piMcpApproval(approval: PiApprovalContext) {
  return defineExtension({
    name: 'fixture.approval',
    hooks: [
      hook(ToolTask, {
        async beforeTool(call, api, context) {
          if (!approval.mcp?.has(call.name)) return
          const thread = runtimeId<'thread'>(String(api.conversationId))
          const gate = fixtureGate(approval, thread)
          const answer = await gate.authorize(
            {
              thread,
              key: callKeyOf(String(api.taskId)),
              tool: call.name,
              args: call.arguments,
              nested: !!call.parent,
              signal: context.abortSignal!
            },
            async () => false,
            (ask) => ask()
          )
          return answer.kind === 'granted' ? undefined : { block: answer.kind }
        }
      })
    ]
  })
}
