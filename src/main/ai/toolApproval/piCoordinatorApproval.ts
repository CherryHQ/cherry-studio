import * as z from 'zod'

import { application } from '@application'
import type { JsonValue } from '@cherrystudio/agent-runtime'
import type { CallRef } from '@cherrystudio/agent-runtime-pi-durable'
import { assistantPublicationService } from '@data/services/AssistantPublicationService'
import { personalAssistantService } from '@data/services/PersonalAssistantService'
import { resolveWorkerApprovalRoute } from '@main/ai/agentSession/paAccess'
import { isRegisteredUserWorkspacePath, resolveSafeProjectDirectoryPath } from '@main/ai/agentSession/projectPathGuard'
import { Emitter } from '@main/core/lifecycle'
import { WindowType } from '@main/core/window/types'
import { projectPiCanonicalToolCall } from '@main/utils/builtinToolAdapter'
import { getAgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { PersonalAssistantQuestionPreviewSchema } from '@shared/ai/nativeInteraction'
import { getPermissionRiskEffects } from '@shared/ai/permissionRisk'
import { isKnownCherryMcpServer } from '@shared/ai/tools/cherryToolIdentity'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import type { PersonalAssistantApprovalPreview } from '@shared/ipc/schemas/ai'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import type { CoordinatorWorkApproval } from '../runtime/piDurable/durableCoordinatorTools'
import { durableToolPolicySnapshot } from '../runtime/piDurable/durableRootToolAuthority'
import { PI_SHELL_TIMEOUT_SECONDS } from '../runtime/piDurable/piShellTimeout'
import { unavailableMcpTool } from './mcpAccess'
import type { PiApprovalContext, PiInteractionOptions } from './piToolGate'
import { PA_OBSERVATION_READ_TOOL } from './readonlyEventPolicy'
import { toolApprovalRegistry } from './ToolApprovalRegistry'
import type { McpAccess } from './toolDecision'
import type { ToolGuardInteractionState } from './toolGuards'

export const MAX_WORKER_TURN_APPROVAL_FAILURES = 3
export const WORKER_APPROVAL_STORM_BLOCK_REASON =
  'Too many tool approvals were denied or unavailable in this worker turn. Stop retrying approval-gated actions and report what needs user authorization.'

const MAX_TRACKED_WORKER_TURNS = 256
const workerApprovalFailures = new Map<string, { sessionId: string; turnRef: string; count: number }>()
const subscribedRuntimes = new WeakSet<object>()

function workerTurnFailureKey(sessionId: string, turnRef: string): string {
  return JSON.stringify([sessionId, turnRef])
}

function ensureWorkerTurnCleanup(): void {
  const runtime = application.getExisting('AgentSessionRuntimeService')
  if (!runtime || subscribedRuntimes.has(runtime) || typeof runtime.onTurnTerminal !== 'function') return
  subscribedRuntimes.add(runtime)
  runtime.onTurnTerminal((event) => {
    clearWorkerApprovalFailures(event.sessionId, event.assistantMessageId)
  })
}

export function isWorkerApprovalStormTripped(turn: { sessionId: string; turnRef: string }): boolean {
  const entry = workerApprovalFailures.get(workerTurnFailureKey(turn.sessionId, turn.turnRef))
  return (entry?.count ?? 0) >= MAX_WORKER_TURN_APPROVAL_FAILURES
}

export function recordWorkerApprovalFailure(turn: { sessionId: string; turnRef: string }): number {
  ensureWorkerTurnCleanup()
  const key = workerTurnFailureKey(turn.sessionId, turn.turnRef)
  const count = (workerApprovalFailures.get(key)?.count ?? 0) + 1
  workerApprovalFailures.delete(key)
  workerApprovalFailures.set(key, { sessionId: turn.sessionId, turnRef: turn.turnRef, count })
  while (workerApprovalFailures.size > MAX_TRACKED_WORKER_TURNS) {
    const oldest = workerApprovalFailures.keys().next().value
    if (oldest === undefined) break
    workerApprovalFailures.delete(oldest)
  }
  return count
}

export function clearWorkerApprovalFailures(sessionId: string, turnRef?: string): void {
  if (turnRef !== undefined) {
    workerApprovalFailures.delete(workerTurnFailureKey(sessionId, turnRef))
    return
  }
  for (const [key, entry] of workerApprovalFailures) {
    if (entry.sessionId === sessionId) workerApprovalFailures.delete(key)
  }
}

/** A worker can route tool approvals and root questions to its PA while staying headless. */
export function workerApprovalTurn(options: PiInteractionOptions) {
  const { input, contextId, coordinatorRoot, approval } = options
  if (!input || input.sessionId !== approval.sessionId || !contextId || coordinatorRoot || input.managedSchedule) return
  const interaction = approval.getInteractionState()
  if (interaction.currentTurn !== 'headless' || interaction.readonlyEventTurn || interaction.autoApproveHeadlessTools)
    return
  const turnRef = application.getExisting('AgentSessionRuntimeService')?.getLiveAssistantMessageId?.(input.sessionId)
  if (!turnRef) return
  return {
    agentId: input.agentId,
    sessionId: input.sessionId,
    contextId,
    nativeRoot: String(options.root()),
    turnRef
  }
}

function workerApprovalRoute(options: PiInteractionOptions) {
  const turn = workerApprovalTurn(options)
  const route = turn && resolveWorkerApprovalRoute(turn)
  return route && { ...route, turnRef: turn.turnRef, contextId: turn.contextId }
}

/** Bind before native identity lookup. Both the lookup and a policy recheck can outlive the delivery. */
export function bindWorkerApproval(options: PiInteractionOptions, signal: AbortSignal) {
  const route = workerApprovalRoute(options)
  if (!route) return
  const root = options.root()
  const isCurrent = () => {
    if (signal.aborted || root !== options.root()) return false
    const current = workerApprovalRoute(options)
    return (
      current?.deliveryId === route.deliveryId &&
      current.turnRef === route.turnRef &&
      current.ownerSessionId === route.ownerSessionId
    )
  }
  return { ...route, isCurrent }
}

const shellApprovalInput = z.strictObject({
  command: z
    .string()
    .refine((command) => !!command.trim() && /^[^\p{Cc}\p{Cf}]*$/u.test(command.replace(/[\n\t]/g, ''))),
  timeout: z.number().positive().optional(),
  dangerouslyDisableSandbox: z.boolean().optional(),
  run_in_background: z.literal(false).optional()
})

const unreviewableCall = {
  kind: 'unavailable',
  reason:
    'This action cannot be reviewed here and did not run. For an upload use read_file with its handle. Otherwise report the blocked action and request a separately reviewed step.'
} as const

function personalAssistantToolPreview(
  name: string,
  args: Record<string, z.core.util.JSONType>,
  approval: PiApprovalContext,
  source: 'worker' | 'coordinator' | 'external-mcp'
): PersonalAssistantApprovalPreview | undefined {
  const mcp = parseFunctionCallToolName(name)
  // A third-party call must not be rendered as a Cherry operation.
  if (source === 'external-mcp' && (!mcp || isKnownCherryMcpServer(mcp.serverPart))) return
  if (name === 'bash' || name === 'powershell') {
    const shell = shellApprovalInput.safeParse(args).data
    const cwd = AbsoluteFilePathSchema.safeParse(approval.workspacePath).data
    if (shell && cwd) {
      return {
        kind: 'shell',
        shell: name,
        command: shell.command,
        cwd,
        scope: name === 'bash' && approval.sandboxed && !shell.dangerouslyDisableSandbox ? 'sandbox' : 'host',
        timeoutSeconds:
          shell.timeout ?? (name === 'bash' && approval.canManageShell?.() ? undefined : PI_SHELL_TIMEOUT_SECONDS),
        risks: getPermissionRiskEffects('Bash', { command: shell.command })
      }
    }
    return
  }
  const canonicalTool = projectPiCanonicalToolCall(name, args)
  // Resolve built-ins from the mounted server, not a third party's advertised tool name.
  if (
    source === 'coordinator' &&
    (approval.isBuiltinMcpTool?.(name) ||
      coordinatorBuiltin(approval, name) ||
      (name === 'mcp__workspace__project' && approval.coordinatorTools?.has(name)))
  ) {
    return { kind: 'tool', toolName: name, input: args, canonicalTool }
  }
  if (mcp && getAgentConfigToolKind(mcp.serverPart, mcp.toolPart)) return
  if (source === 'coordinator') {
    if (name !== 'read' && name !== 'write' && name !== 'edit') return
    if (typeof args.path !== 'string' || !args.path.trim() || /[\p{Cc}\p{Cf}]/u.test(args.path)) return
    if (canonicalTool.kind === 'write' && canonicalTool.content === undefined) return
    if (
      canonicalTool.kind === 'edit' &&
      (canonicalTool.oldString === undefined || canonicalTool.newString === undefined)
    )
      return
    if (
      canonicalTool.kind === 'multi_edit' &&
      (!canonicalTool.edits.length || !Array.isArray(args.edits) || canonicalTool.edits.length !== args.edits.length)
    )
      return
  }
  return { kind: 'tool', toolName: name, input: args, canonicalTool }
}

const coordinatorApprovalsChanged = new Emitter<void>()
export const onCoordinatorApprovalsChanged = coordinatorApprovalsChanged.event

export function invalidateCoordinatorApprovals(): void {
  assistantPublicationService.notify()
  coordinatorApprovalsChanged.fire()
  const ipc = application.getExisting('IpcApiService')
  ipc?.broadcastToType(WindowType.Main, 'ai.personal_assistant.approvals.changed', undefined)
  ipc?.broadcastToType(WindowType.SubWindow, 'ai.personal_assistant.approvals.changed', undefined)
}

export function preparePaApproval(
  options: PiInteractionOptions,
  route: ReturnType<typeof bindWorkerApproval>,
  call: CallRef,
  name: string,
  args: Record<string, z.core.util.JSONType>,
  signal: AbortSignal,
  source: 'question' | 'tool' | 'external-mcp'
) {
  const { approval } = options
  const presentation = approval.getInteractionState().userResponse
  let coordinator: Parameters<typeof toolApprovalRegistry.register>[0]['coordinator']
  if (route && source === 'question') {
    const preview = PersonalAssistantQuestionPreviewSchema.safeParse({
      kind: 'question',
      questions: args.questions
    }).data
    if (!preview) return undefined
    coordinator = {
      contextId: route.contextId,
      turnRef: route.turnRef,
      preview,
      worker: route,
      canApprove: () => false
    }
  } else if (route) {
    const preview = personalAssistantToolPreview(name, args, approval, 'worker')
    if (!preview) return unreviewableCall
    const policy = durableToolPolicySnapshot(approval, name)
    coordinator = {
      contextId: route.contextId,
      turnRef: route.turnRef,
      preview,
      worker: route,
      canApprove: () => route.isCurrent() && durableToolPolicySnapshot(approval, name) === policy
    }
  } else if (options.coordinatorRoot) {
    const runtime = application.get('AgentSessionRuntimeService')
    const turnRef = runtime.getLiveAssistantMessageId(approval.sessionId)
    const contextId = options.contextId
    if (
      !turnRef ||
      !contextId ||
      presentation !== 'stream' ||
      approval.getInteractionState().currentTurn !== 'interactive'
    )
      return undefined
    const root = options.root()
    const work = options.workApprovals?.get(call.key)
    let preview: PersonalAssistantApprovalPreview
    if (name === 'mcp__workspace__dispatch_work' || name === 'mcp__workspace__coordinate_project') {
      if (call.thread !== root || work?.name !== name || !work.canApprove()) return undefined
      // Creating a checkout changes the filesystem and still needs its own decision.
      const view = work.view.preview
      if (view.kind === 'internal-batch' || view.kind === 'work-receipt' || view.effect !== 'new-worktree')
        return unreviewableCall
      preview = view
    } else {
      const tool =
        call.thread === root &&
        personalAssistantToolPreview(name, args, approval, source === 'external-mcp' ? source : 'coordinator')
      if (!tool) return unreviewableCall
      preview = tool
    }
    const policy = durableToolPolicySnapshot(approval, name)
    coordinator = {
      contextId,
      turnRef,
      preview,
      canApprove: () =>
        !signal.aborted &&
        runtime.getLiveAssistantMessageId(approval.sessionId) === turnRef &&
        root === options.root() &&
        (!work || work.canApprove()) &&
        durableToolPolicySnapshot(approval, name) === policy
    }
  }

  return coordinator
}

export function watchWorkerApproval(
  id: string,
  sessionId: string,
  route: NonNullable<ReturnType<typeof bindWorkerApproval>>
) {
  const access = personalAssistantService.onWorkAccessChanged(() => {
    if (!route.isCurrent()) toolApprovalRegistry.withdraw(id, 'Worker access changed')
  })
  const terminal = application.get('AgentSessionRuntimeService').onTurnTerminal((event) => {
    if (event.sessionId === sessionId && event.assistantMessageId === route.turnRef)
      toolApprovalRegistry.withdraw(id, 'Worker turn ended')
  })

  return () => {
    terminal.dispose()
    access.dispose()
  }
}

function disabledProjectTarget(input: Record<string, JsonValue>) {
  return [
    'agent',
    'agent_id',
    'session',
    'session_id',
    'environment',
    'environment_id',
    'new_worktree',
    'transfer'
  ].some((key) => input[key] !== undefined)
}

// The PA implementation replaces these handlers but still uses the corresponding Extensions settings.
export function coordinatorBuiltin(ctx: PiApprovalContext, name: string) {
  if (!ctx.coordinatorTools?.has(name)) return
  switch (name) {
    case 'mcp__workspace__session_read':
    case 'mcp__workspace__session_search':
    case 'mcp__schedules__cron':
      return parseFunctionCallToolName(name)
    default:
      return undefined
  }
}

// Only native PA extensions reach here. The Main gate still applies plan mode, tool guards and approval policy.
export function coordinatorAccess(
  ctx: PiApprovalContext,
  call: { tool: string; nested: boolean },
  input: Record<string, JsonValue>,
  interaction: ToolGuardInteractionState,
  child: boolean,
  work?: CoordinatorWorkApproval
): McpAccess | undefined {
  const name = call.tool
  const root = !child && !call.nested
  if (name === PA_OBSERVATION_READ_TOOL) {
    const enabled =
      root &&
      !ctx.managedScheduleWake &&
      (ctx.managedScheduleInitialization === true ||
        (!interaction.readonlyEventTurn &&
          interaction.currentTurn === 'headless' &&
          ctx.canUseScheduleObservation?.() === true))
    return { enabled, approval: 'auto', readOnly: true }
  }
  if (name === 'schedule_request_delivery') {
    const enabled =
      root &&
      !interaction.readonlyEventTurn &&
      interaction.currentTurn === 'headless' &&
      ctx.canStageScheduleNotice?.(name) === true
    return { enabled, approval: 'auto' }
  }
  if (!ctx.coordinatorTools?.has(name)) return
  if (!root) return unavailableMcpTool
  if (interaction.readonlyEventTurn) {
    if (name === 'mcp__workspace__send_to_user') return { enabled: true, approval: 'auto' }
    if (name === 'mcp__workspace__list_work') return { enabled: true, approval: 'auto', readOnly: true }
    return unavailableMcpTool
  }
  const dispatch = name === 'mcp__workspace__dispatch_work' || name === 'mcp__workspace__coordinate_project'
  if (!dispatch) {
    if (name === 'mcp__workspace__project') {
      if (
        input.action === 'enable' &&
        input.workspace_id === undefined &&
        typeof input.path === 'string' &&
        input.path.trim().length > 0
      ) {
        try {
          const canonicalPath = resolveSafeProjectDirectoryPath(input.path)
          if (!isRegisteredUserWorkspacePath(canonicalPath)) {
            return { enabled: true, approval: 'prompt', interactiveOnly: true }
          }
        } catch {
          // Let the tool handler return DispatchInputCorrection for invalid or protected paths without popping an approval card.
        }
        return { enabled: true, approval: 'auto', interactiveOnly: true }
      }
      return { enabled: true, approval: 'auto' }
    }
    const internal = [
      'mcp__workspace__list_work',
      'mcp__workspace__reply',
      'mcp__workspace__send_to_user',
      'mcp__workspace__cancel_work',
      'mcp__workspace__steer_work',
      'mcp__workspace__mcp_events'
    ]
    return internal.includes(name) ? { enabled: true, approval: 'auto' } : unavailableMcpTool
  }
  const targets = [input]
  if (Array.isArray(input.items)) {
    for (const item of input.items) if (item && typeof item === 'object' && !Array.isArray(item)) targets.push(item)
  }
  const authorizedHandoff =
    interaction.currentTurn === 'headless' &&
    interaction.userResponse === 'unavailable' &&
    !targets.some(disabledProjectTarget) &&
    (ctx.canDispatchProjectWork?.(name) ||
      (targets.every(
        (item) =>
          item.work === undefined &&
          item.work_id === undefined &&
          item.expected_revision === undefined &&
          item.delivery_id === undefined
      ) &&
        ctx.canDispatchScheduledWork?.(name)))
  const receipt = work?.name === name && work.view.preview.kind === 'work-receipt' && work.canApprove()
  return {
    enabled: true,
    approval: !receipt && targets.some((item) => item.new_worktree === true) ? 'prompt' : 'auto',
    interactiveOnly: !authorizedHandoff
  }
}
