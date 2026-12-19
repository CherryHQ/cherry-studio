import type { Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import type * as PiDurableNative from '@earendil-works/pi-durable'
import type { LiveState } from '@earendil-works/pi-durable'

import { application } from '@application'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { loggerService } from '@logger'
import { mayRequestPlanDelivery } from '@main/ai/agents/paScheduleSettlement'
import { claimMissingResponses } from '@main/ai/agentSession/coordinatorPublication'
import {
  coordinatorInputRef,
  createTrustedTurn,
  mayDispatchScheduledWork,
  type TrustedTurn
} from '@main/ai/agentSession/paAccess'
import {
  type CoordinatorTool,
  type createCoordinatorTools,
  DispatchInputCorrection
} from '@main/ai/mcp/servers/coordinatorTools'
import { CHERRY_MCP_SERVER } from '@main/ai/toolApproval/builtinToolPolicy'

import {
  durableToolPolicySnapshot,
  matchesDurableRootCall,
  readDurableRootToolTurn,
  type DurableNativeRead,
  type DurableToolRoot
} from './durableRootToolAuthority'
import { readPiApprovalFacts, type PiApprovalContext } from './piApprovalFacts'
import { buildPiMcpToolName } from './piMcpExtension'

const logger = loggerService.withContext('DurableCoordinatorTools')
const UNAVAILABLE = 'This tool requires a current Personal Assistant root turn.'
const REQUEST_REQUIRED = 'Multiple requests are active. Supply a current request reference from the input or list_work.'
const REQUEST_UNAVAILABLE = 'That request reference is unavailable. Choose a current request reference from list_work.'
const POLICY_CHANGED = 'Tool permissions changed. Review the current permissions before retrying.'
const APPROVAL_MEMO = 'cherry.coordinator.approval-policy'
const APPROVED_WORK_MEMO = 'cherry.coordinator.approved-work'
export type CoordinatorWorkApproval = {
  name: string
  view: ReturnType<NonNullable<CoordinatorTool['describeApproval']>>
  canApprove: () => boolean
}
export const COORDINATOR_TOOLS_EXTENSION = 'cherry.coordinator-tools'
export const coordinatorToolRuntimeName = (name: string) => buildPiMcpToolName(CHERRY_MCP_SERVER.CHERRY_TOOLS, name)

/** The live native run supplies the exact set of placed product inputs eligible for coordinator tools. */
export function createDurableCoordinatorTools(
  native: typeof PiDurableNative,
  root: DurableToolRoot,
  approval: PiApprovalContext,
  tools: ReturnType<typeof createCoordinatorTools>,
  workApprovals: Map<string, CoordinatorWorkApproval> = new Map()
) {
  const toolsByName = new Map(tools.map((tool) => [coordinatorToolRuntimeName(tool.name), tool]))

  function mayUseTool(origin: TrustedTurn, { name, interactiveOnly }: CoordinatorTool) {
    const binding = personalAssistantService.getCoordinatorBinding(origin.sessionId)
    if (
      interactiveOnly &&
      (!binding || binding.workspaceId !== undefined || approval.getInteractionState().currentTurn !== 'interactive')
    )
      return false
    if (!origin.scheduledRun) {
      if (binding?.workspaceId && (name === 'reply' || name === 'send_to_user')) {
        const isPublic = publications.canPublishProjectInput(binding, origin.sourceRef)
        return name === 'send_to_user' ? isPublic : !isPublic
      }
      return true
    }
    if (origin.scheduledRun.execution !== 'coordinate' || origin.scheduledRun.operationKind === 'initialize')
      return false
    if (name === 'list_work') return true
    if (name === 'send_to_user') return !binding?.workspaceId && mayRequestPlanDelivery(origin)
    const tx = application.get('DbService').getDb()
    return mayDispatchScheduledWork(tx, origin, name)
  }

  async function trustedTurn<Permission extends object>(
    api: DurableNativeRead,
    context: Context,
    belongsToRun: (live: Readonly<LiveState>) => boolean,
    permission: Permission,
    selection?: { request: unknown; required?: boolean; checkPermission?: () => boolean }
  ) {
    try {
      const turn = await readDurableRootToolTurn(native, root, api, context, belongsToRun)
      if (!turn) return
      const identity = { ...turn.identity, permission }
      const sourceRefs = [...turn.sourceRefs].filter(
        (sourceRef) => createTrustedTurn({ ...identity, sourceRef }) !== undefined
      )
      if (sourceRefs.length === 0) return
      const request = selection?.request
      if (request === undefined && selection?.required && turn.inputCount > 1) return REQUEST_REQUIRED
      const matched =
        request === undefined
          ? sourceRefs.slice(0, 1)
          : sourceRefs.filter((sourceRef) => coordinatorInputRef(root.sessionId, sourceRef) === request)
      if (matched.length !== 1) return REQUEST_UNAVAILABLE
      const origin = createTrustedTurn({
        ...identity,
        sourceRef: matched[0],
        sourceRefs,
        checkPermission: selection?.checkPermission
      })
      return origin && { origin, inputCount: turn.inputCount, lastToolCallId: turn.lastToolCallId }
    } catch (error) {
      context.abortSignal?.throwIfAborted()
      logger.warn('Failed to verify the coordinator input', { error })
      return undefined
    }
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
        // Receipts for one request commit in call order. Each admitted worker still runs independently.
        ...(tool.delegation && { executionMode: 'sequential' as const }),
        async execute(args, api, context) {
          const approvedPolicy = await api.memo<string>(APPROVAL_MEMO, context)
          const checkPermission = () =>
            !context.abortSignal?.aborted &&
            root.getNativeRootThreadId() === String(api.conversationId) &&
            approvedPolicy === durableToolPolicySnapshot(approval, name)
          if (!checkPermission()) throw new Error(POLICY_CHANGED)
          const facts = await readPiApprovalFacts(approval, name, args as Record<string, JsonValue>)
          const permission = Object.freeze({ ...facts, callId: api.callId })
          const turn = await trustedTurn(
            api,
            context,
            matchesDurableRootCall(api, api.callId, name, 'running'),
            permission,
            {
              request: args.request,
              required: tool.requiresInputRef,
              checkPermission
            }
          )
          if (!checkPermission()) throw new Error(POLICY_CHANGED)
          if (!turn || facts.disabled || facts.mandatoryBlock) throw new Error(UNAVAILABLE)
          if (typeof turn === 'string') throw new Error(turn)
          const { origin, inputCount } = turn
          if (!mayUseTool(origin, tool)) throw new Error(UNAVAILABLE)
          const approvedWork = await api.memo<string>(APPROVED_WORK_MEMO, context)
          if (approvedWork && tool.describeApproval?.(origin, args).identity !== approvedWork)
            throw new Error(POLICY_CHANGED)
          const signal = context.abortSignal ?? new AbortController().signal
          const result = approvedWork
            ? await tool.execute(origin, args, signal, approvedWork)
            : await tool.execute(origin, args, signal)
          // Pi requires every call to agree. Only the last admission sees the complete group.
          const last = turn.lastToolCallId === api.callId
          const release =
            tool.delegation &&
            !result.isError &&
            inputCount === 1 &&
            !origin.scheduledRun &&
            (last ? result.endTurn : turn.lastToolCallId !== undefined)
          return {
            output: [{ type: 'text', text: result.output }],
            isError: result.isError === true,
            ...(release && { control: { terminate: true } })
          }
        }
      })
    }),
    hooks: [
      native.hook(native.GenerationTask, {
        async beforeRequest({ messages }, api, context) {
          const turn = await trustedTurn(api, context, (live) => live.run?.taskId === api.taskId, approval)
          const scopedTools =
            turn && typeof turn !== 'string'
              ? new Set([...toolsByName].filter(([, tool]) => !mayUseTool(turn.origin, tool)).map(([name]) => name))
              : toolsByName
          if (scopedTools.size === 0) return
          // Apply this request's permissions without rewriting the native tool declarations.
          return {
            messages: messages.map((message) =>
              message.role === 'system' && message.toolsAdded?.some(({ name }) => scopedTools.has(name))
                ? { ...message, toolsAdded: message.toolsAdded.filter(({ name }) => !scopedTools.has(name)) }
                : message
            )
          }
        },
        async onYield(_answer, api, context) {
          try {
            const turn = await readDurableRootToolTurn(
              native,
              root,
              api,
              context,
              (live) => live.run?.taskId === api.taskId
            )
            if (!turn) return
            const permission = Object.freeze({ generationTaskId: api.taskId })
            const origins = [...turn.sourceRefs].flatMap((sourceRef) => {
              const origin = createTrustedTurn({ ...turn.identity, sourceRef, permission })
              return origin && !origin.scheduledRun ? [origin] : []
            })
            const references = claimMissingResponses(origins)
            if (!references.length) return

            return {
              kind: 'continue',
              continue: [
                'The application found requests that still need a public response.',
                'Call send_to_user for each reference below, passing it in the request argument.',
                'Use the verified facts and any existing results. Report the current status if the result is unavailable.',
                'Do not dispatch, repeat, or revise work in this correction.',
                `Request references: ${references.join(', ')}`
              ].join('\n')
            }
          } catch (error) {
            context.abortSignal?.throwIfAborted()
            logger.warn('Failed to check the coordinator responses before yielding', { error })
            return undefined
          }
        }
      }),
      native.hook(native.ToolTask, {
        async beforeTool(call, api, context) {
          const tool = toolsByName.get(call.name)
          if (!tool) return
          if (call.parent) return { block: UNAVAILABLE }
          const turn = await trustedTurn(
            api,
            context,
            matchesDurableRootCall(api, call.id, call.name, 'pending'),
            approval,
            {
              request: call.arguments.request,
              required: tool.requiresInputRef
            }
          )
          if (!turn) return { block: UNAVAILABLE }
          if (typeof turn === 'string') return { block: turn }
          const { origin } = turn
          if (!mayUseTool(origin, tool)) return { block: UNAVAILABLE }
          // The memo belongs to this native tool task and Durable clears it when the task settles.
          const policy = await api.memo(APPROVAL_MEMO, durableToolPolicySnapshot(approval, call.name), context)
          if (policy !== durableToolPolicySnapshot(approval, call.name)) return { block: POLICY_CHANGED }
          const permission = approval.getPermissionMode() ?? 'default'
          const describe = tool.describeApproval
          if (describe && (permission === 'default' || permission === 'acceptEdits')) {
            const read = () => describe(origin, call.arguments)
            try {
              const view = read()
              if (view.identity !== undefined) {
                const reserved = await api.memo(APPROVED_WORK_MEMO, view.identity, context)
                if (reserved !== view.identity) return { block: POLICY_CHANGED }
              }
              workApprovals.set(String(api.taskId), {
                name: call.name,
                view,
                canApprove: () => {
                  try {
                    return (
                      policy === durableToolPolicySnapshot(approval, call.name) && read().identity === view.identity
                    )
                  } catch {
                    return false
                  }
                }
              })
            } catch (error) {
              if (error instanceof DispatchInputCorrection) return { block: error.message }
              return { block: 'The dispatch could not be verified. Refresh references with list_work before retrying.' }
            }
          }
          return undefined
        },
        afterTool(_call, _result, api) {
          workApprovals.delete(String(api.taskId))
          return undefined
        }
      })
    ]
  })
}
