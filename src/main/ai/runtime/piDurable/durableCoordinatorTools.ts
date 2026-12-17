import type { Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import type * as PiDurableNative from '@earendil-works/pi-durable'
import type { LiveState, Storage, ToolExecutionApi } from '@earendil-works/pi-durable'

import { application } from '@application'
import { createTrustedTurn } from '@main/ai/agentSession/paAccess'
import type { createCoordinatorTools } from '@main/ai/mcp/servers/coordinatorTools'
import { CHERRY_MCP_SERVER } from '@main/ai/toolApproval/builtinToolPolicy'

import { readPiApprovalFacts, type PiApprovalContext } from './piApprovalFacts'
import { buildPiMcpToolName } from './piMcpExtension'

type CoordinatorRoot = {
  agentId: string
  sessionId: string
  contextId: string
  getNativeRootThreadId(): string | undefined
  readSubmission: Storage['submission']
}

type NativeRead = Pick<ToolExecutionApi, 'conversationId' | 'snapshot' | 'taskId'>

const UNAVAILABLE = 'This tool requires a current Personal Assistant root turn.'
export const COORDINATOR_TOOLS_EXTENSION = 'cherry.coordinator-tools'
export const coordinatorToolRuntimeName = (name: string) => buildPiMcpToolName(CHERRY_MCP_SERVER.CHERRY_TOOLS, name)

/** The product input key comes from the first placed native submission, before steers can join its run. */
export function createDurableCoordinatorTools(
  native: typeof PiDurableNative,
  root: CoordinatorRoot,
  approval: PiApprovalContext,
  tools: ReturnType<typeof createCoordinatorTools>
) {
  const names = new Set(tools.map(({ name }) => coordinatorToolRuntimeName(name)))

  async function trustedTurn<Permission extends object>(
    api: NativeRead,
    context: Context,
    belongsToRun: (live: Readonly<LiveState>) => boolean,
    permission: Permission
  ) {
    const nativeRoot = root.getNativeRootThreadId()
    if (!nativeRoot || String(api.conversationId) !== nativeRoot) return
    const runtime = application.getExisting('AgentSessionRuntimeService')
    const active = runtime?.inspect(root.sessionId)
    if (!runtime || active?.status !== 'active' || !active.assistantMessageId) return
    const live = await api.snapshot(native.LiveDoc, api.conversationId, context)
    const original = live?.run?.inputs[0]
    if (!live || original === undefined || !belongsToRun(live)) return
    const source = await root.readSubmission(original, context)
    if (
      source?.type !== 'input' ||
      source.status !== 'placed' ||
      source.conversationId !== api.conversationId ||
      !source.requestId
    )
      return
    context.abortSignal?.throwIfAborted()
    if (root.getNativeRootThreadId() !== nativeRoot) return
    const { currentTurn } = runtime.getInteractionState(root.sessionId, root.contextId)
    if (currentTurn === 'none') return
    return createTrustedTurn({
      agentId: root.agentId,
      sessionId: root.sessionId,
      contextId: root.contextId,
      nativeRoot,
      turnRef: active.assistantMessageId,
      sourceRef: source.requestId,
      permission,
      headless: currentTurn === 'headless'
    })
  }

  function matchesCall(api: NativeRead, callId: string, name: string, status: 'pending' | 'running') {
    return (live: Readonly<LiveState>) =>
      live.tools?.some(
        (slot) => slot.taskId === api.taskId && slot.callId === callId && slot.name === name && slot.status === status
      ) === true
  }

  return native.defineExtension({
    name: COORDINATOR_TOOLS_EXTENSION,
    tools: tools.map((tool) => {
      const name = coordinatorToolRuntimeName(tool.name)
      return native.defineTool({
        name,
        description: tool.description,
        parameters: tool.parameters,
        contextSource: { kind: 'mcp-tools', source: CHERRY_MCP_SERVER.CHERRY_TOOLS },
        callers: ['model'],
        replay: 'unsafe',
        async execute(args, api, context) {
          const facts = await readPiApprovalFacts(approval, name, args as Record<string, JsonValue>)
          const permission = Object.freeze({ ...facts, callId: api.callId })
          const origin = await trustedTurn(api, context, matchesCall(api, api.callId, name, 'running'), permission)
          if (
            !origin ||
            facts.disabled ||
            facts.mandatoryBlock ||
            facts.permissionMode !== (approval.getPermissionMode() ?? 'default')
          )
            throw new Error(UNAVAILABLE)
          const result = await tool.execute(origin, args, context.abortSignal ?? new AbortController().signal)
          return { output: [{ type: 'text', text: result.output }], isError: result.isError === true }
        }
      })
    }),
    hooks: [
      native.hook(native.GenerationTask, {
        async beforeRequest({ messages }, api, context) {
          if (await trustedTurn(api, context, (live) => live.run?.taskId === api.taskId, approval)) return
          // Only amend this request. Durable keeps the same ordered declarations on the root transcript.
          return {
            messages: messages.map((message) =>
              message.role === 'system' && message.toolsAdded?.some(({ name }) => names.has(name))
                ? { ...message, toolsAdded: message.toolsAdded.filter(({ name }) => !names.has(name)) }
                : message
            )
          }
        }
      }),
      native.hook(native.ToolTask, {
        async beforeTool(call, api, context) {
          if (!names.has(call.name)) return
          if (
            call.parent ||
            !(await trustedTurn(api, context, matchesCall(api, call.id, call.name, 'pending'), approval))
          )
            return { block: UNAVAILABLE }
          return undefined
        }
      })
    ]
  })
}
