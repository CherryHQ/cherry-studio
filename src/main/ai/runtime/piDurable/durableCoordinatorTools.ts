import type { Context } from '@earendil-works/chord/context'
import type * as PiDurableNative from '@earendil-works/pi-durable'
import type { Cursor, HookApi, LiveState } from '@earendil-works/pi-durable'

import { application } from '@application'
import { assistantDeclarationTools, readDeclaration } from '@data/services/assistantDeclarations'
import { assistantPublicationService as publications } from '@data/services/AssistantPublicationService'
import { assistantWorkService } from '@data/services/AssistantWorkService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { loggerService } from '@logger'
import { mayRequestPlanDelivery } from '@main/ai/agents/paScheduleSettlement'
import { claimMissingResponses } from '@main/ai/agentSession/coordinatorPublication'
import { createTrustedTurn, mayDispatchScheduledWork, type TrustedTurn } from '@main/ai/agentSession/paAccess'
import {
  type CoordinatorTool,
  type createCoordinatorTools,
  DispatchInputCorrection
} from '@main/ai/mcp/servers/coordinatorTools'
import { CRON_TOOL_NAME } from '@shared/ai/builtinTools'
import { readPiTextSignaturePhase } from '@shared/ai/messagePhase'
import { CHERRY_MCP_SERVER } from '@shared/ai/tools/cherryToolIdentity'
import { normalizeCoordinatorActivityLabel } from '@shared/data/api/schemas/personalAssistant'

import {
  durableToolPolicySnapshot,
  matchesDurableRootCall,
  readDurableRootToolTurn,
  selectRootToolInput,
  type DurableToolPolicy,
  type DurableNativeRead,
  type DurableToolRoot
} from './durableRootToolAuthority'
import { buildPiMcpToolName } from './piMcpExtension'

const logger = loggerService.withContext('DurableCoordinatorTools')
const UNAVAILABLE = 'This tool requires a current Personal Assistant root turn.'
const POLICY_CHANGED = 'Tool permissions changed. Review the current permissions before retrying.'
const APPROVAL_MEMO = 'cherry.coordinator.approval-policy'
const APPROVED_WORK_MEMO = 'cherry.coordinator.approved-work'
export type CoordinatorWorkApproval = {
  name: string
  view: ReturnType<NonNullable<CoordinatorTool['describeApproval']>>
  canApprove: () => boolean
}
export const COORDINATOR_TOOLS_EXTENSION = 'cherry.coordinator-tools'
export const coordinatorToolServer = (name: string) =>
  name === CRON_TOOL_NAME ? CHERRY_MCP_SERVER.SCHEDULES : CHERRY_MCP_SERVER.WORKSPACE
export const coordinatorToolRuntimeName = (name: string) => buildPiMcpToolName(coordinatorToolServer(name), name)

const DELEGATION_ACCEPTED_GUIDANCE =
  'Work accepted and running in the background. The runtime will automatically resume you in a new turn when results arrive. Do not wait, run shell sleep, poll list_work for progress, or redo delegated work; finish independent immediate actions and end this turn.'
const DELEGATION_PARTIAL_GUIDANCE =
  'Accepted items are running in the background and will resume you automatically when finished. Handle only items with accepted: false, then end this turn without sleeping or polling.'

/** Embed turn-yield guidance inside the structured JSON receipt so wire and persisted outputs remain valid JSON. */
export function formatCoordinatorDelegationOutput(rawOutput: string, isError: boolean): string {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawOutput)
  } catch {
    return rawOutput
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return rawOutput
  if (!isError) {
    return JSON.stringify({ ...(parsed as Record<string, unknown>), guidance: DELEGATION_ACCEPTED_GUIDANCE })
  }
  if (
    'items' in parsed &&
    Array.isArray(parsed.items) &&
    parsed.items.some((item) => item && typeof item === 'object' && 'accepted' in item && item.accepted === true)
  ) {
    return JSON.stringify({ ...(parsed as Record<string, unknown>), guidance: DELEGATION_PARTIAL_GUIDANCE })
  }
  return rawOutput
}

/** The live native run supplies the exact set of placed product inputs eligible for coordinator tools. */
export function createDurableCoordinatorTools(
  native: typeof PiDurableNative,
  root: DurableToolRoot,
  approval: DurableToolPolicy,
  tools: ReturnType<typeof createCoordinatorTools>,
  workApprovals: Map<string, CoordinatorWorkApproval> = new Map()
) {
  const toolsByName = new Map(tools.map((tool) => [coordinatorToolRuntimeName(tool.name), tool]))

  async function answeredSources(
    api: HookApi,
    context: Context,
    { first, runId, sourceRefs }: NonNullable<Awaited<ReturnType<typeof readDurableRootToolTurn>>>
  ) {
    const answered = new Set<string>()
    if (first === undefined || runId === undefined) return answered
    const calls = new Map<string, string>()
    let cursor: Cursor | undefined
    do {
      const page = await api.entries({ minEntryId: first, order: 'ascending' }, 128, cursor, context)
      for (const entry of page.items) {
        if (entry.conversationId !== api.conversationId) continue
        if (native.AssistantEntry.is(entry)) {
          calls.clear()
          if (entry.data?.runId !== runId) continue
          for (const message of entry.model ?? []) {
            if (message.role !== 'assistant') continue
            for (const part of message.content) {
              if (part.type === 'toolCall' && assistantDeclarationTools.includes(part.name))
                calls.set(part.id, part.name)
            }
          }
        }
        // Committed ToolResultEntry records exclude live previews and nested tool progress.
        if (!native.ToolResultEntry.is(entry)) continue
        for (const message of entry.model ?? []) {
          if (message.role !== 'toolResult' || calls.get(message.toolCallId) !== message.toolName) continue
          calls.delete(message.toolCallId)
          if (message.isError !== false) continue
          const pa = readDeclaration(message)
          if (pa && pa.kind !== 'progress' && sourceRefs.has(pa.sourceId)) answered.add(pa.sourceId)
        }
      }
      cursor = page.next
    } while (cursor && answered.size < sourceRefs.size)
    return answered
  }

  function mayUseTool(origin: TrustedTurn, { name }: CoordinatorTool, action: unknown) {
    const binding = personalAssistantService.getCoordinatorBinding(origin.sessionId)
    if (name === CRON_TOOL_NAME) {
      if (!binding || origin.scheduledRun) return false
      if (binding.workspaceId !== undefined) return action === 'runs'
      return approval.getInteractionState().currentTurn === 'interactive'
    }
    if (name === 'project') {
      if (!binding || origin.scheduledRun) return false
      if (action === 'list') return true
      return !binding.workspaceId && approval.getInteractionState().currentTurn === 'interactive'
    }
    if (name === 'session_search' || name === 'session_read' || name === 'cancel_work')
      return (
        !!binding &&
        !origin.scheduledRun &&
        approval.getInteractionState().currentTurn === 'interactive' &&
        personalAssistantService.isCoordinatorUserInput(origin.sessionId, origin.sourceRef)
      )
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

  function canEndTurn(origin: TrustedTurn, headless: boolean, name: string, args: Record<string, unknown>) {
    if (!headless) return name === 'send_to_user'
    if (origin.scheduledRun) return false
    const { sessionId, sourceRef, turnRef } = origin
    if (name === 'reply' && args.final === true && args.outcome === 'success') {
      const tx = application.get('DbService').getDb()
      const assignment = personalAssistantService.projectTurnTx(tx, sessionId, sourceRef, turnRef)
      // A scheduled assignment runs on the project root without the original schedule turn.
      return (
        !!assignment &&
        (args.assignment_id === undefined || args.assignment_id === assignment.parent.deliveryId) &&
        assistantWorkService.isPublicTx(tx, assignment.parent)
      )
    }
    if (name !== 'send_to_user') return false
    const receipt = personalAssistantService.readCoordinatorReceipt(sessionId, sourceRef)
    return (
      receipt?.status === 'delivering' &&
      receipt.turnRef === turnRef &&
      !!receipt.workRef &&
      receipt.outcome === 'success'
    )
  }

  async function trustedTurn<Permission extends object>(
    api: DurableNativeRead,
    context: Context,
    belongsToRun: (live: Readonly<LiveState>) => boolean,
    permission: Permission,
    selection: { inputId: unknown; required?: boolean; checkPermission?: () => boolean }
  ) {
    try {
      const turn = await readDurableRootToolTurn(native, root, api, context, belongsToRun)
      if (!turn) return
      const identity = { ...turn.identity, permission }
      const sourceRefs = [...turn.sourceRefs].filter(
        (sourceRef) => createTrustedTurn({ ...identity, sourceRef }) !== undefined
      )
      if (sourceRefs.length === 0) return
      const selected = selectRootToolInput(sourceRefs, selection.inputId, !!selection.required)
      if ('error' in selected) return selected.error
      const origin = createTrustedTurn({
        ...identity,
        sourceRef: selected.sourceRef,
        sourceRefs,
        checkPermission: selection.checkPermission
      })
      if (!origin) return
      // Count the native inputs before filtering for tool eligibility. Other placed inputs still need their turn.
      const singleCall = turn.inputCount === 1 && turn.toolCount === 1
      return { origin, singleCall, headless: turn.identity.headless }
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
        contextSource: { kind: 'mcp-tools', source: coordinatorToolServer(tool.name) },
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
          const permission = Object.freeze({ callId: api.callId })
          const trusted = await trustedTurn(
            api,
            context,
            matchesDurableRootCall(api, api.callId, name, 'running'),
            permission,
            {
              inputId: args.input_id,
              required: tool.requiresInputRef,
              checkPermission
            }
          )
          if (!checkPermission()) throw new Error(POLICY_CHANGED)
          if (!trusted || approval.isDisabled(name)) throw new Error(UNAVAILABLE)
          if (typeof trusted === 'string') throw new Error(trusted)
          const { origin, singleCall, headless } = trusted
          if (
            approval.getInteractionState().readonlyEventTurn &&
            !(origin.isEventWake && (tool.name === 'send_to_user' || tool.name === 'list_work'))
          )
            throw new Error(UNAVAILABLE)
          if (!mayUseTool(origin, tool, args.action)) throw new Error(UNAVAILABLE)
          const approvedWork = await api.memo<string>(APPROVED_WORK_MEMO, context)
          if (approvedWork && tool.describeApproval?.(origin, args).identity !== approvedWork)
            throw new Error(POLICY_CHANGED)
          const signal = context.abortSignal ?? new AbortController().signal
          const requestedEnd = singleCall && args.end_turn === true && canEndTurn(origin, headless, tool.name, args)
          const result = approvedWork
            ? await tool.execute(origin, args, signal, approvedWork)
            : await tool.execute(origin, args, signal)
          const declaration =
            requestedEnd && !result.isError && tool.name === 'send_to_user' ? readDeclaration(result.output) : undefined
          const terminate =
            requestedEnd &&
            !result.isError &&
            (tool.name === 'reply' || (declaration?.kind === 'answer' && declaration.sourceId === origin.sourceRef))
          const text = tool.delegation
            ? formatCoordinatorDelegationOutput(result.output, result.isError === true)
            : result.output
          return {
            output: [{ type: 'text', text }],
            isError: result.isError === true,
            ...(terminate && { control: { terminate: true } })
          }
        }
      })
    }),
    hooks: [
      native.hook(native.GenerationTask, {
        async afterResponse(message, api, context) {
          try {
            const turn = await readDurableRootToolTurn(
              native,
              root,
              api,
              context,
              (live) => live.run?.taskId === api.taskId
            )
            if (!turn || turn.identity.headless || turn.inputCount !== 1 || turn.sourceRefs.size !== 1) return
            const [sourceRef] = turn.sourceRefs
            const origin = createTrustedTurn({
              ...turn.identity,
              sourceRef,
              permission: { generationTaskId: api.taskId }
            })
            if (!origin || origin.scheduledRun) return
            const source = personalAssistantService.getPiTurnSource(origin)
            if (source?.data.paInput?.id !== sourceRef || source.data.paCorrected) return
            const runtime = application.getExisting('AgentSessionRuntimeService')
            const first = api.taskId === turn.runId
            const calls = message.content.filter((part) => part.type === 'toolCall')
            // A final answer is private, as is every later generation after a public delivery attempt.
            if (
              message.stopReason !== 'toolUse' ||
              !calls.length ||
              calls.some(({ name }) => assistantDeclarationTools.includes(name))
            ) {
              runtime?.updateAssistantActivity(origin, first, message.stopReason === 'error' ? '' : null)
              return
            }
            const text = message.content
              .slice(0, message.content.indexOf(calls[0]))
              .findLast((part) => part.type === 'text')
            const phase = readPiTextSignaturePhase(text)
            const canLabel = phase === undefined || phase === 'commentary'
            const label = text && (canLabel ? normalizeCoordinatorActivityLabel(text.text) : '')
            runtime?.updateAssistantActivity(origin, first, label)
          } catch (error) {
            context.abortSignal?.throwIfAborted()
            logger.warn('Could not verify the coordinator activity', { error })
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
            if (!origins.length) return
            const answered = await answeredSources(api, context, turn)
            const references = claimMissingResponses(origins.filter((origin) => !answered.has(origin.sourceRef)))
            if (!references.length) return

            return {
              kind: 'continue',
              continue: [
                'The application found requests that still need a public response.',
                'Call send_to_user for each input below, passing its input_id.',
                'Use the verified facts and any existing results. Report the current status if the result is unavailable.',
                'Do not dispatch, repeat, or revise work in this correction.',
                `Input IDs: ${references.join(', ')}`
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
          const trusted = await trustedTurn(
            api,
            context,
            matchesDurableRootCall(api, call.id, call.name, 'pending'),
            approval,
            {
              inputId: call.arguments.input_id,
              required: tool.requiresInputRef
            }
          )
          if (!trusted) return { block: UNAVAILABLE }
          if (typeof trusted === 'string') return { block: trusted }
          const { origin } = trusted
          if (!mayUseTool(origin, tool, call.arguments.action)) return { block: UNAVAILABLE }
          // The memo belongs to this native tool task and Durable clears it when the task settles.
          const policy = await api.memo(APPROVAL_MEMO, durableToolPolicySnapshot(approval, call.name), context)
          if (policy !== durableToolPolicySnapshot(approval, call.name)) return { block: POLICY_CHANGED }
          const permission = approval.getPermissionMode() ?? 'default'
          const describe = tool.describeApproval
          if (
            describe &&
            (permission === 'default' ||
              permission === 'acceptEdits' ||
              (permission === 'auto' && tool.name === 'dispatch_work' && call.arguments.new_worktree === true))
          ) {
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
              return {
                block: 'The dispatch could not be verified. Check current targets with list_work before retrying.'
              }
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
