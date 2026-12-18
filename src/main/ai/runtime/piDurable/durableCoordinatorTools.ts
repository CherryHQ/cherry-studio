import type { Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import type * as PiDurableNative from '@earendil-works/pi-durable'
import type { LiveState, Storage, ToolExecutionApi } from '@earendil-works/pi-durable'

import { application } from '@application'
import { loggerService } from '@logger'
import { coordinatorInputRef, createTrustedTurn } from '@main/ai/agentSession/paAccess'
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

const logger = loggerService.withContext('DurableCoordinatorTools')
const UNAVAILABLE = 'This tool requires a current Personal Assistant root turn.'
const REQUEST_REQUIRED = 'Multiple requests are active. Supply a current request reference from the input or list_work.'
const REQUEST_UNAVAILABLE = 'That request reference is unavailable. Choose a current request reference from list_work.'
const POLICY_CHANGED = 'Tool permissions changed. Review the current permissions before retrying.'
const APPROVAL_MEMO = 'cherry.coordinator.approval-policy'
export const COORDINATOR_TOOLS_EXTENSION = 'cherry.coordinator-tools'
export const coordinatorToolRuntimeName = (name: string) => buildPiMcpToolName(CHERRY_MCP_SERVER.CHERRY_TOOLS, name)

/** The live native run supplies the exact set of placed product inputs eligible for coordinator tools. */
export function createDurableCoordinatorTools(
  native: typeof PiDurableNative,
  root: CoordinatorRoot,
  approval: PiApprovalContext,
  tools: ReturnType<typeof createCoordinatorTools>
) {
  const toolsByName = new Map(tools.map((tool) => [coordinatorToolRuntimeName(tool.name), tool]))

  async function trustedTurn<Permission extends object>(
    api: NativeRead,
    context: Context,
    belongsToRun: (live: Readonly<LiveState>) => boolean,
    permission: Permission,
    selection?: { request: unknown; required?: boolean; checkPermission?: () => boolean }
  ) {
    try {
      const nativeRoot = root.getNativeRootThreadId()
      if (!nativeRoot || String(api.conversationId) !== nativeRoot) return
      const runtime = application.getExisting('AgentSessionRuntimeService')
      const active = runtime?.inspect(root.sessionId)
      if (!runtime || active?.status !== 'active' || !active.assistantMessageId) return
      const live = await api.snapshot(native.LiveDoc, api.conversationId, context)
      const inputs = live?.run?.inputs
      if (!live || !inputs?.length || !belongsToRun(live)) return
      const submissions = await Promise.all(inputs.map((id) => root.readSubmission(id, context)))
      context.abortSignal?.throwIfAborted()
      if (root.getNativeRootThreadId() !== nativeRoot) return
      const { currentTurn } = runtime.getInteractionState(root.sessionId, root.contextId)
      if (currentTurn === 'none') return
      const identity = {
        agentId: root.agentId,
        sessionId: root.sessionId,
        contextId: root.contextId,
        nativeRoot,
        turnRef: active.assistantMessageId,
        permission,
        headless: currentTurn === 'headless'
      }
      const sourceRefs = [
        ...new Set(
          submissions.flatMap((source) =>
            source?.type === 'input' &&
            source.status === 'placed' &&
            source.conversationId === api.conversationId &&
            source.requestId
              ? [source.requestId]
              : []
          )
        )
      ].filter((sourceRef) => createTrustedTurn({ ...identity, sourceRef }) !== undefined)
      if (sourceRefs.length === 0) return
      const request = selection?.request
      if (request === undefined && selection?.required && inputs.length > 1) return REQUEST_REQUIRED
      const matched =
        request === undefined
          ? sourceRefs.slice(0, 1)
          : sourceRefs.filter((sourceRef) => coordinatorInputRef(root.sessionId, sourceRef) === request)
      if (matched.length !== 1) return REQUEST_UNAVAILABLE
      return createTrustedTurn({
        ...identity,
        sourceRef: matched[0],
        sourceRefs,
        checkPermission: selection?.checkPermission
      })
    } catch (error) {
      context.abortSignal?.throwIfAborted()
      logger.warn('Failed to verify the coordinator input', { error })
      return undefined
    }
  }

  function policySnapshot(name: string): string {
    const state = approval.getInteractionState()
    return JSON.stringify([
      approval.getPermissionMode() ?? 'default',
      approval.isDisabled(name),
      state.currentTurn,
      state.userResponse === 'unavailable',
      state.readonlyEventTurn === true,
      state.autoApproveHeadlessTools === true
    ])
  }

  function matchesCall(api: NativeRead, callId: string, name: string, status: 'pending' | 'running') {
    return (live: Readonly<LiveState>) =>
      live.tools?.some(
        (slot) => slot.taskId === api.taskId && slot.callId === callId && slot.name === name && slot.status === status
      ) === true
  }

  return native.defineExtension({
    name: COORDINATOR_TOOLS_EXTENSION,
    tools: [...toolsByName].map(([name, tool]) => {
      return native.defineTool({
        name,
        description: tool.description,
        parameters: tool.parameters,
        contextSource: { kind: 'mcp-tools', source: CHERRY_MCP_SERVER.CHERRY_TOOLS },
        callers: ['model'],
        replay: 'unsafe',
        async execute(args, api, context) {
          const approvedPolicy = await api.memo<string>(APPROVAL_MEMO, context)
          const checkPermission = () =>
            !context.abortSignal?.aborted &&
            root.getNativeRootThreadId() === String(api.conversationId) &&
            approvedPolicy === policySnapshot(name)
          if (!checkPermission()) throw new Error(POLICY_CHANGED)
          const facts = await readPiApprovalFacts(approval, name, args as Record<string, JsonValue>)
          const permission = Object.freeze({ ...facts, callId: api.callId })
          const origin = await trustedTurn(api, context, matchesCall(api, api.callId, name, 'running'), permission, {
            request: args.request,
            required: tool.requiresInputRef,
            checkPermission
          })
          if (!checkPermission()) throw new Error(POLICY_CHANGED)
          if (!origin || facts.disabled || facts.mandatoryBlock) throw new Error(UNAVAILABLE)
          if (typeof origin === 'string') throw new Error(origin)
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
              message.role === 'system' && message.toolsAdded?.some(({ name }) => toolsByName.has(name))
                ? { ...message, toolsAdded: message.toolsAdded.filter(({ name }) => !toolsByName.has(name)) }
                : message
            )
          }
        }
      }),
      native.hook(native.ToolTask, {
        async beforeTool(call, api, context) {
          const tool = toolsByName.get(call.name)
          if (!tool) return
          if (call.parent) return { block: UNAVAILABLE }
          const origin = await trustedTurn(api, context, matchesCall(api, call.id, call.name, 'pending'), approval, {
            request: call.arguments.request,
            required: tool.requiresInputRef
          })
          if (!origin) return { block: UNAVAILABLE }
          if (typeof origin === 'string') return { block: origin }
          // The memo belongs to this native tool task and Durable clears it when the task settles.
          const policy = await api.memo(APPROVAL_MEMO, policySnapshot(call.name), context)
          if (policy !== policySnapshot(call.name)) return { block: POLICY_CHANGED }
          return undefined
        }
      })
    ]
  })
}
