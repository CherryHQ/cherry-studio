import { randomUUID, createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type { ToolExecutionApi } from '@earendil-works/pi-durable'
import * as z from 'zod'

import { application } from '@application'
import type { JsonValue } from '@cherrystudio/agent-runtime'
import type { CallRef, DurableThreadHost } from '@cherrystudio/agent-runtime-pi-durable'
import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { BUILTIN_AGENT_TOOL_GUARD_RULES } from '@main/ai/agents/builtin/builtinAgentGuardRules'
import { recordUnavailableWorkerApproval } from '@main/ai/agentSession/paAccess'
import { getMcpServerKey } from '@main/ai/mcp/mcpServerKey'
import { commandContextChangedReason } from '@main/ai/toolApproval/commandPolicy'
import {
  isAllowedInReadonlyEventTurn,
  isAllowedInPaObservation,
  PA_OBSERVATION_BLOCK_REASON,
  READONLY_EVENT_TURN_BLOCK_REASON
} from '@main/ai/toolApproval/readonlyEventPolicy'
import type { ToolGuardInteractionState } from '@main/ai/toolApproval/toolGuards'
import { evaluateToolGuards, runsInSandbox, SANDBOX_ESCAPE_GUARD_RULE } from '@main/ai/toolApproval/toolGuards'
import { evaluateUserDataSqliteGuard } from '@main/ai/toolApproval/userDataSqliteGuard'
import { GEN_UI_SUBAGENT_DENIAL } from '@main/ai/tools/genUi'
import { normalizePiNativePathInput } from '@main/ai/utils/piNativePath'
import { t } from '@main/i18n'
import { terminalConversationId } from '@main/services/terminal/contracts'
import { projectPiCanonicalToolCall } from '@main/utils/builtinToolAdapter'
import { getAgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { AskUserQuestionResponseSchema } from '@shared/ai/nativeInteraction'
import { PI_BUILTIN_TOOLS } from '@shared/ai/piBuiltinTools'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import type { McpServerSnapshotMap } from '../runtime/agentMcpServers'
import type { CoordinatorWorkApproval } from '../runtime/piDurable/durableCoordinatorTools'
import { PI_TRANSPORT } from '../runtime/piDurable/PiMessageMetadata'
import type { AgentRuntimeEvent, AgentRuntimeConnectInput } from '../runtime/types'
import { liveExternalToolAccess, sessionToolAccess, unavailableMcpTool, watchMcpRevocation } from './mcpAccess'
import {
  authorizeNativeTool,
  NATIVE_UNATTENDED_BLOCK,
  NATIVE_EXPLICIT_ASK_UNATTENDED_BLOCK,
  type NativeToolCategory,
  type NativeToolFacts
} from './nativeDecision'
import { inspectShellCommand } from './nativeInspection'
import { isPathWithinAllowedRoots } from './pathContainment'
import {
  bindWorkerApproval,
  workerApprovalTurn,
  preparePaApproval,
  watchWorkerApproval,
  invalidateCoordinatorApprovals,
  coordinatorBuiltin,
  coordinatorAccess,
  isWorkerApprovalStormTripped,
  recordWorkerApprovalFailure,
  WORKER_APPROVAL_STORM_BLOCK_REASON
} from './piCoordinatorApproval'
import { toolApprovalRegistry, type DispatchDecision } from './ToolApprovalRegistry'
import { authorizeTool, MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL, type ApprovalDecision } from './toolDecision'

type Target = { readonly name: string; readonly serverId: string; readonly serverName: string }
type Approvals = DurableThreadHost['approvals']
type Call = Parameters<Approvals['authorize']>[0]
type Input = Record<string, JsonValue>
const recordSchema = z.record(z.string(), z.json())

export interface PiApprovalContext {
  sessionId: string
  workspacePath: string
  agentDataPath: string
  additionalReadOnlyRoots: readonly string[]
  getInteractionState(): ToolGuardInteractionState
  getPermissionMode(): AgentPermissionMode | undefined
  isDisabled(toolName: string): boolean
  builtinRole?: string
  mcp?: ReadonlyMap<string, Target>
  servers?: McpServerSnapshotMap
  mountedServers?: ReadonlySet<string>
  /** Contained `bash` calls run in the connection's shell sandbox. */
  sandboxed?: boolean
  canManageShell?(): boolean
  coordinatorTools?: ReadonlySet<string>
  isBuiltinMcpTool?(name: string): boolean
  managedScheduleInitialization?: boolean
  managedScheduleWake?: boolean
  canDispatchProjectWork?(name: string): boolean
  canDispatchScheduledWork?(name: string): boolean
  canStageScheduleNotice?(name: string): boolean
  canUseScheduleObservation?(): boolean
}

const BEHAVIOR_META_TOOLS = new Set([
  'AskUserQuestion',
  'todo_write',
  'get_goal',
  'create_goal',
  'update_goal',
  'subagent',
  'message_subagent',
  'stop_subagent'
])

async function inspectCall(
  ctx: PiApprovalContext,
  name: string,
  input: Input,
  fromSubagent: boolean,
  mode: AgentPermissionMode,
  interaction: ToolGuardInteractionState,
  planning: boolean
) {
  const permissionClass = PI_BUILTIN_TOOLS.find((tool) => tool.name === name)?.permissionClass
  const category: NativeToolCategory = BEHAVIOR_META_TOOLS.has(name)
    ? 'meta'
    : name === 'bash' || name === 'powershell'
      ? 'shell'
      : permissionClass === 'read' || permissionClass === 'edit' || permissionClass === 'meta'
        ? permissionClass
        : 'other'
  const terminal =
    name === 'terminal_send' && typeof input.terminal_id === 'string'
      ? application
          .get('TerminalService')
          .list(terminalConversationId.parse(ctx.sessionId))
          .find((item) => item.id === input.terminal_id && item.kind === 'pty')
      : undefined
  const terminalCommand =
    name === 'terminal_send' && input.kind === 'command' && typeof input.data === 'string' ? input.data : ''
  const effectiveCategory: NativeToolCategory = terminalCommand ? 'shell' : category
  const blockInput =
    input.kind === 'input' &&
    terminal?.shellFacts?.kind === 'program' &&
    terminal.shellFacts.commandId === input.command_id &&
    terminal.shellFacts.programRevision === input.program_revision
  const disabled =
    ctx.isDisabled(name) ||
    (name === 'terminal_send' &&
      ((!terminalCommand && !blockInput) ||
        !terminal ||
        terminal.control.kind === 'user' ||
        terminal.controlRevision !== input.control_revision))
  const cwd = terminal?.shellFacts?.kind === 'prompt' ? terminal.shellFacts.cwd : ctx.workspacePath
  const shellTool = terminalCommand ? (terminal?.shell === 'powershell' ? 'powershell' : 'bash') : name
  const shellInput = terminalCommand ? { ...input, command: terminalCommand } : input
  const command =
    terminalCommand ||
    ((name === 'bash' || name === 'powershell') && typeof input.command === 'string' ? input.command : '')
  const dialect = shellTool === 'powershell' ? 'powershell' : 'bash'
  const shell =
    command && !disabled
      ? await inspectShellCommand({
          command,
          dialect,
          runtime: 'pi-durable',
          toolName: shellTool,
          args: shellInput,
          cwd,
          workspacePath: ctx.workspacePath,
          builtinRole: ctx.builtinRole,
          permissionMode: mode,
          checkReadOnly: planning || mode === 'plan'
        })
      : undefined
  const sqlite = shell
    ? shell.sqlite
    : disabled
      ? undefined
      : await evaluateUserDataSqliteGuard({
          runtime: 'pi-durable',
          toolName: shellTool,
          args: shellInput,
          cwd,
          workspacePath: ctx.workspacePath
        })
  const globalInstall = shell?.globalInstall
  const miseMutation = shell?.miseMutation
  const commandPolicy = shell?.commandPolicy
  const guard =
    ctx.builtinRole || ctx.sandboxed
      ? await evaluateToolGuards([SANDBOX_ESCAPE_GUARD_RULE, ...BUILTIN_AGENT_TOOL_GUARD_RULES], {
          toolName: shellTool === 'bash' ? 'Bash' : shellTool === 'powershell' ? 'PowerShell' : name,
          input: shellInput,
          permissionMode: mode,
          builtinRole: ctx.builtinRole,
          pluginDirectories: new Map(),
          cwd,
          agentDataPath: ctx.agentDataPath,
          interaction,
          isDisabled: ctx.isDisabled,
          sandboxed: ctx.sandboxed
        })
      : undefined
  const readonlyEventTurn = interaction.readonlyEventTurn === true
  const readonlyEventBlock =
    readonlyEventTurn &&
    !(ctx.managedScheduleInitialization && isAllowedInPaObservation(name)) &&
    !isAllowedInReadonlyEventTurn(name, effectiveCategory === 'shell' ? 'other' : effectiveCategory)
      ? READONLY_EVENT_TURN_BLOCK_REASON
      : undefined
  const mandatoryBlock =
    readonlyEventBlock ??
    (fromSubagent && isGenUiToolName(name)
      ? GEN_UI_SUBAGENT_DENIAL
      : commandPolicy?.effect === 'deny'
        ? commandPolicy.reason
        : guard?.effect === 'deny'
          ? guard.reason
          : undefined)
  const requiresConsent = commandPolicy?.effect === 'ask' || guard?.effect === 'ask'
  const block =
    mandatoryBlock ??
    (disabled
      ? `Tool "${name}" is disabled for this agent.`
      : (sqlite?.reason ?? (miseMutation ? `Blocked: ${miseMutation}.` : undefined)))
  const rawPath = input.path
  // read defaults a missing/empty path to "." → the workspace root, which is inside.
  const inside =
    !block &&
    (effectiveCategory === 'read' || effectiveCategory === 'edit') &&
    (rawPath === undefined || rawPath === null || typeof rawPath === 'string') &&
    (await isPathWithinAllowedRoots({
      targetPath: rawPath ? normalizePiNativePathInput(rawPath) : '.',
      basePath: ctx.workspacePath,
      requiredRoots: [ctx.workspacePath, ctx.agentDataPath],
      optionalRoots: effectiveCategory === 'read' ? ctx.additionalReadOnlyRoots : [],
      allowMissingTarget: mode === 'auto' || effectiveCategory === 'edit',
      allowMissingRoots: false
    }))
  const contained =
    !readonlyEventTurn && name === 'bash' && runsInSandbox({ toolName: 'Bash', input, sandboxed: ctx.sandboxed })
  const facts: NativeToolFacts = {
    category: effectiveCategory,
    hardBlock: block,
    insideRoots: inside,
    sandboxContained: contained,
    readOnlyShell: shell?.readOnly ?? false,
    hasShellCommand: effectiveCategory !== 'shell' || Boolean(command),
    globalInstall: Boolean(globalInstall),
    explicitAsk: requiresConsent
  }
  return {
    block,
    facts,
    command: commandPolicy && {
      context: commandPolicy.context,
      details: {
        ...commandPolicy.evidence,
        reason:
          guard?.reason ??
          commandPolicy.reason ??
          (globalInstall ? t('command_approval.dependency_install') : t('command_approval.permission_required'))
      }
    }
  } as const
}

const changed = (reason = 'The tool approval context changed. Retry the call.') => ({ kind: 'block' as const, reason })

// Agent configuration approvals bind the previewed plan by injecting an internal execution token through updatedInput.
function isAgentConfigExecutionUpdate(tool: string, input: Input, updated: Input) {
  const name = parseFunctionCallToolName(tool)
  if (!name || !getAgentConfigToolKind(name.serverPart, name.toolPart)) return false
  if (typeof updated.cherryApprovalExecution !== 'string' || !updated.cherryApprovalExecution) return false
  const rest = { ...updated }
  delete rest.cherryApprovalExecution
  return isDeepStrictEqual(rest, input)
}

// Durable commits intent between beforeTool and execute. The SDK verdict alone cannot authorize a transport call.
type DispatchCheck = (target: Target, args: unknown) => Promise<Input>
const pending = new WeakMap<AbortSignal, Map<string, DispatchCheck>>()
function callKey(thread: string, key: string) {
  return JSON.stringify([thread, key])
}

export async function consumePiDispatch(
  target: Target,
  api: Pick<ToolExecutionApi, 'conversationId' | 'taskId'>,
  args: unknown,
  signal?: AbortSignal
) {
  const key = callKey(String(api.conversationId), String(api.taskId))
  const calls = signal && pending.get(signal)
  const check = calls?.get(key)
  if (!check) throw new Error('No matching approval for this MCP invocation. Retry the call.')
  calls?.delete(key)
  return check(target, args)
}

export interface PiInteractionOptions {
  input?: AgentRuntimeConnectInput
  coordinatorRoot?: boolean
  workApprovals?: ReadonlyMap<string, CoordinatorWorkApproval>
  contextId?: string
  root(): Call['thread']
  approval: PiApprovalContext
  emit(event: AgentRuntimeEvent): void
  toolCallIdentity(call: CallRef): Promise<{ toolCallId: string; parentToolCallId?: string }>
}

export function createPiInteractionPorts(
  options: PiInteractionOptions
): Pick<DurableThreadHost, 'approvals' | 'questions'> {
  const { approval: ctx, root, contextId } = options
  async function ask(
    call: CallRef & { readonly parentToolCallId?: string },
    name: string,
    args: z.output<typeof recordSchema>,
    signal: AbortSignal,
    details?: JsonValue,
    toolRequest?: {
      worker: ReturnType<typeof bindWorkerApproval>
      source: 'tool' | 'external-mcp'
      modeAtAsk: ReturnType<PiApprovalContext['getPermissionMode']>
      reevaluate: () => Promise<DispatchDecision | undefined>
    }
  ) {
    signal.throwIfAborted()
    const route = toolRequest ? toolRequest.worker : bindWorkerApproval(options, signal)
    if (route && !route.isCurrent()) return undefined
    const { toolCallId, parentToolCallId: origin } = await options.toolCallIdentity(call)
    const parentToolCallId = call.parentToolCallId ?? origin
    signal.throwIfAborted()
    if (toolRequest && (ctx.getPermissionMode() ?? 'default') !== toolRequest.modeAtAsk) {
      const immediate = await toolRequest.reevaluate()
      if (route && !route.isCurrent()) return undefined
      if (immediate) return immediate
    }
    if (route && !route.isCurrent()) return undefined
    const presentation = route ? 'stream' : ctx.getInteractionState().userResponse
    if (presentation === 'unavailable') return undefined
    const coordinator = preparePaApproval(options, route, call, name, args, signal, toolRequest?.source ?? 'question')
    if (!coordinator && (route || options.coordinatorRoot)) return undefined
    if (coordinator && 'kind' in coordinator) return coordinator
    // Durable stores can reuse thread and task numbers, even after an edit in the same session.
    const id = `behavior:${randomUUID()}`
    const cleanup = route && watchWorkerApproval(id, ctx.sessionId, route)
    const decision = await new Promise<DispatchDecision>((resolve) => {
      const pending = toolApprovalRegistry.register({
        approvalId: id,
        sessionId: ctx.sessionId,
        contextId: options.contextId,
        toolCallId,
        toolName: name,
        originalInput: args,
        coordinator,
        presentation,
        ...(toolRequest ? { reevaluate: toolRequest.reevaluate } : {}),
        signal,
        resolve
      })
      if (pending && coordinator) invalidateCoordinatorApprovals()
      if (pending && !route)
        options.emit({
          type: 'tool-approval-request',
          request: {
            approvalId: id,
            toolCallId,
            toolName: name,
            input: args,
            presentation,
            providerMetadata: {
              cherry: {
                transport: PI_TRANSPORT,
                toolName: name,
                canonicalTool: z.json().parse(projectPiCanonicalToolCall(name, args)),
                ...(parentToolCallId ? { parentToolCallId } : {}),
                ...(details === undefined ? {} : { commandPolicy: z.json().parse(details) })
              }
            }
          }
        })
    }).finally(() => {
      cleanup?.()
      if (coordinator) invalidateCoordinatorApprovals()
    })
    signal.throwIfAborted()
    if (route && !route.isCurrent()) return undefined
    return decision
  }

  const authorize: Approvals['authorize'] = async (call, readPlan, remember) => {
    const turn = workerApprovalTurn(options)
    const worker = turn && bindWorkerApproval(options, call.signal)
    const unavailable = () => {
      if (!turn || call.signal.aborted) return
      if (recordUnavailableWorkerApproval(turn)) {
        recordWorkerApprovalFailure(turn)
      }
    }
    const input = recordSchema.parse(call.args)
    const target = ctx.mcp?.get(call.tool)
    const builtin = target ? undefined : coordinatorBuiltin(ctx, call.tool)
    const server = target && ctx.servers?.get(target.serverName)
    const external = target && server?.id === target.serverId
    const serverKey = external ? getMcpServerKey(server) : undefined
    const fromSubagent = call.thread !== root()
    const modeNow = () => ctx.getPermissionMode() ?? 'default'
    function access(mode: AgentPermissionMode, interaction: ToolGuardInteractionState) {
      if (builtin) {
        if (
          fromSubagent ||
          call.nested ||
          interaction.readonlyEventTurn ||
          !ctx.mountedServers?.has(builtin.serverPart)
        )
          return unavailableMcpTool
        return sessionToolAccess(builtin.serverPart, builtin.toolPart, input) ?? unavailableMcpTool
      }
      if (!target)
        return coordinatorAccess(ctx, call, input, interaction, fromSubagent, options.workApprovals?.get(call.key))
      if (external)
        return liveExternalToolAccess(
          target.serverId,
          { name: target.name },
          interaction.currentTurn === 'headless'
            ? { mode, autoApproveHeadlessTools: interaction.autoApproveHeadlessTools }
            : undefined,
          serverKey
        )
      return ctx.mountedServers?.has(target.serverId)
        ? (sessionToolAccess(target.serverId, target.name, input) ?? unavailableMcpTool)
        : unavailableMcpTool
    }
    let revoked: ReturnType<typeof changed> | undefined
    let previous: { signature: string; decision: ApprovalDecision } | undefined
    async function evaluate(args: Input) {
      for (let retry = 0; retry < 3; retry++) {
        call.signal.throwIfAborted()
        const mode = modeNow()
        const interaction = { ...ctx.getInteractionState() }
        if (interaction.localToolRefusal) {
          revoked = changed('The user declined a tool call. Respond in text and wait for the next user message.')
          return { decision: revoked, mode, signature: 'declined' }
        }
        const active = await readPlan()
        const guard = await inspectCall(ctx, call.tool, args, fromSubagent, mode, interaction, active)
        call.signal.throwIfAborted()
        if (mode !== modeNow() || !isDeepStrictEqual(interaction, ctx.getInteractionState())) continue
        if (ctx.managedScheduleWake) revoked = changed('Scheduled status turns do not run tools.')
        if (ctx.managedScheduleInitialization && (target || !isAllowedInPaObservation(call.tool)))
          revoked = changed(PA_OBSERVATION_BLOCK_REASON)
        if (!isDeepStrictEqual(call.args, input) || ctx.mcp?.get(call.tool) !== target)
          revoked = changed(guard.command && commandContextChangedReason())
        if (worker && !worker.isCurrent()) revoked = changed()
        const mcp = access(mode, interaction)
        const attendance = worker ? { ...interaction, userResponse: 'stream' as const } : interaction
        const signature = JSON.stringify([mode, interaction, active, guard, mcp])
        if (revoked) return { decision: revoked, mode, signature }
        if (previous?.signature !== signature) {
          const decision = guard.block
            ? changed(guard.block)
            : mcp
              ? authorizeTool(mcp, mode, attendance, { planning: active, explicitAsk: guard.facts.explicitAsk })
              : authorizeNativeTool(guard.facts, mode, attendance, {
                  planning: active,
                  details: guard.command?.details
                })
          previous = { signature, decision }
          if (decision.kind === 'block') revoked = decision
        }
        return { decision: previous.decision, mode, command: guard.command?.context, signature }
      }
      revoked = changed()
      return undefined
    }
    const initial = await evaluate(input)
    if (!initial) return changed()
    const { decision, mode } = initial
    if (decision.kind === 'block') {
      if (
        turn &&
        !worker &&
        [NATIVE_UNATTENDED_BLOCK, NATIVE_EXPLICIT_ASK_UNATTENDED_BLOCK, MCP_MANUAL_APPROVAL_UNATTENDED_DENIAL].includes(
          decision.reason
        )
      ) {
        if (isWorkerApprovalStormTripped(turn)) return { kind: 'block', reason: WORKER_APPROVAL_STORM_BLOCK_REASON }
        unavailable()
      }
      return decision
    }
    let approved = initial
    let updated: Input | undefined
    let executionInput: Input | undefined
    const reviewedConfig =
      options.coordinatorRoot &&
      target &&
      !external &&
      ctx.isBuiltinMcpTool?.(call.tool) &&
      getAgentConfigToolKind(target.serverId, target.name)
    if (reviewedConfig && Object.hasOwn(input, 'cherryApprovalExecution')) return changed()
    if (decision.kind === 'ask') {
      if (turn && isWorkerApprovalStormTripped(turn))
        return { kind: 'block', reason: WORKER_APPROVAL_STORM_BLOCK_REASON }
      let pendingMode = mode
      const reevaluate = async (): Promise<DispatchDecision | undefined> => {
        const review = await evaluate(input)
        if (review?.decision.kind === 'ask') {
          if (worker && review.mode !== pendingMode) return { approved: false, reevaluated: true }
          pendingMode = review.mode
          return undefined
        }
        return review?.decision.kind === 'allow'
          ? { approved: true, reevaluated: true }
          : { approved: false, reevaluated: true, reason: review?.decision.reason ?? changed().reason }
      }
      const stop =
        (target || builtin) &&
        watchMcpRevocation(
          external ? target.serverId : undefined,
          input.server_id,
          () => !!access(modeNow(), ctx.getInteractionState())?.enabled,
          () => {
            revoked = changed()
          }
        )
      try {
        // The task memo survives a restart. Never apply its answer to a rebound tool, command or URI.
        const binding = createHash('sha256')
          .update(
            JSON.stringify([
              ctx.sessionId,
              contextId,
              call.thread,
              call.key,
              call.nested,
              call.parentToolCallId,
              call.tool,
              target?.serverId,
              target?.name,
              ...(serverKey ? [serverKey] : []),
              mode,
              initial.command,
              ...(worker ? [worker.deliveryId, worker.turnRef, worker.ownerSessionId] : []),
              input
            ])
          )
          .digest('hex')
        const answer = await remember(async () => {
          const response = await ask(call, call.tool, recordSchema.parse(input), call.signal, decision.details, {
            worker,
            source: external && !call.nested ? 'external-mcp' : 'tool',
            modeAtAsk: mode,
            reevaluate
          })
          if (!response) return { kind: 'unavailable' }
          if ('kind' in response) return response
          if (response.reevaluated) return { kind: 'recheck' }
          if (reviewedConfig && response.approved) {
            // Main binds the reviewed plan to one dispatch. Never store its token in Durable or model-visible args.
            const token = response.updatedInput?.cherryApprovalExecution
            if (
              typeof token !== 'string' ||
              !isDeepStrictEqual(response.updatedInput, { ...input, cherryApprovalExecution: token })
            )
              return { kind: 'unavailable' }
            executionInput = { ...input, cherryApprovalExecution: token }
            return { kind: 'granted', binding }
          }
          return response.approved
            ? {
                kind: 'granted',
                binding,
                ...(response.updatedInput && { args: recordSchema.parse(response.updatedInput) })
              }
            : { kind: 'denied', feedback: response.reasonSource === 'user' ? response.reason : undefined }
        })
        if (answer.kind === 'unavailable') unavailable()
        else if (answer.kind === 'denied' && turn && !call.signal.aborted) recordWorkerApprovalFailure(turn)
        if (answer.kind === 'denied' || answer.kind === 'unavailable') return answer
        if (answer.kind === 'granted' && (answer.binding !== binding || (reviewedConfig && !executionInput)))
          return changed()
        if (answer.kind === 'granted' && answer.args !== undefined) updated = recordSchema.parse(answer.args)
        if (
          target &&
          updated &&
          !isDeepStrictEqual(updated, input) &&
          !isAgentConfigExecutionUpdate(call.tool, input, updated)
        )
          return changed()
        const current = await evaluate(updated ?? input)
        if (!current) return changed()
        if (current.decision.kind === 'block') return current.decision
        if (
          answer.kind === 'recheck'
            ? current.decision.kind !== 'allow'
            : current.mode !== pendingMode || current.command !== initial.command
        )
          return changed(initial.command && commandContextChangedReason())
        approved = current
      } finally {
        stop?.()
      }
    }
    if (target) {
      const calls = pending.get(call.signal) ?? new Map<string, DispatchCheck>()
      pending.set(call.signal, calls)
      const expected = updated ?? input
      calls.set(callKey(call.thread, call.key), async (actual: Target, args: unknown) => {
        if (target !== actual) throw new Error(changed().reason)
        const current = await evaluate(expected)
        if (
          !current ||
          current.decision.kind === 'block' ||
          current.signature !== approved.signature ||
          !isDeepStrictEqual(expected, args)
        )
          throw new Error(changed().reason)
        return executionInput ?? expected
      })
    }
    return updated ? { kind: 'granted', args: updated } : { kind: 'granted' }
  }
  return {
    approvals: { authorize },
    questions: {
      async ask({ call, questions }, signal) {
        if (options.coordinatorRoot || call.thread !== root()) return { status: 'unavailable' }
        const decision = await ask(call, 'AskUserQuestion', recordSchema.parse({ questions }), signal)
        if (!decision || 'kind' in decision) return { status: 'unavailable' }
        if (!decision.approved)
          return { status: 'declined', feedback: decision.reasonSource === 'user' ? decision.reason : undefined }
        return { status: 'answered', ...AskUserQuestionResponseSchema.parse(decision.updatedInput) }
      }
    }
  }
}
