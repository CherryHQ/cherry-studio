import { randomUUID, createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type { ToolExecutionApi } from '@earendil-works/pi-durable'
import * as z from 'zod'

import { application } from '@application'
import type { JsonValue } from '@cherrystudio/agent-runtime'
import type { CallRef, DurableThreadHost } from '@cherrystudio/agent-runtime-pi-durable'
import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { BUILTIN_AGENT_TOOL_GUARD_RULES } from '@main/ai/agents/builtin/builtinAgentGuardRules'
import { hostedApproval } from '@main/ai/mcp/hostedMount'
import {
  type CommandCheck,
  commandContextChangedReason,
  type FileTasksCall,
  type FileTasksContext
} from '@main/ai/toolApproval/commandPolicy'
import {
  isAllowedInReadonlyEventTurn,
  READONLY_EVENT_TURN_BLOCK_REASON
} from '@main/ai/toolApproval/readonlyEventPolicy'
import type { ToolGuardInteractionState } from '@main/ai/toolApproval/toolGuards'
import { evaluateToolGuards, runsInSandbox, SANDBOX_ESCAPE_GUARD_RULE } from '@main/ai/toolApproval/toolGuards'
import { evaluateUserDataSqliteGuard, normalizePiNativePathInput } from '@main/ai/toolApproval/userDataSqliteGuard'
import { GEN_UI_SUBAGENT_DENIAL } from '@main/ai/tools/genUi'
import { t } from '@main/i18n'
import { terminalConversationId } from '@main/services/terminal/contracts'
import { projectPiCanonicalToolCall } from '@main/utils/builtinToolAdapter'
import { getAgentConfigToolKind } from '@shared/ai/agentConfigToolKind'
import { PI_BUILTIN_TOOLS } from '@shared/ai/piBuiltinTools'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'

import { PI_TRANSPORT } from '../runtime/piDurable/PiMessageMetadata'
import type { AgentRuntimeEvent } from '../runtime/types'
import type { ContentRuleCall } from './contentRule'
import { liveExternalToolAccess, sessionToolAccess, unavailableMcpTool, watchMcpRevocation } from './mcpAccess'
import { authorizeNativeTool, type NativeToolCategory, type NativeToolFacts } from './nativeDecision'
import { inspectShellCommand } from './nativeInspection'
import { isPathWithinAllowedRoots } from './pathContainment'
import { toolApprovalRegistry, type DispatchDecision } from './ToolApprovalRegistry'
import { authorizeTool, type ApprovalDecision } from './toolDecision'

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
  getInteractionState(): ToolGuardInteractionState & { readonly attachmentPaths?: readonly string[] }
  getPermissionMode(): AgentPermissionMode | undefined
  isDisabled(toolName: string): boolean
  builtinRole?: string
  /** Set when the shell tools can run the script of the `cherry-file-tasks` skill. */
  fileTasks?: FileTasksContext
  mcp?: ReadonlyMap<string, Target>
  servers?: ReadonlyMap<string, { id: string } | undefined>
  mountedServers?: ReadonlySet<string>
  /** Contained `bash` calls run in the connection's shell sandbox. */
  sandboxed?: boolean
  /** Called before a granted call runs that names the script of the `cherry-file-tasks` skill. */
  onFileTasksCall?(toolCallId: string, kind: FileTasksCall['kind']): void
  /** Called as soon as the user answered the card of a call that changes files as that script. */
  onFileTasksAnswer?(input: Input, isApproved: boolean): void
  /** What to ask, in every permission mode, before a call that may give file contents to the model. */
  findContentQuestion?(call: ContentRuleCall): Promise<string | undefined>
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
  interaction: ReturnType<PiApprovalContext['getInteractionState']>,
  planning: boolean,
  mcp: ContentRuleCall['mcp']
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
          agentDataPath: ctx.agentDataPath,
          builtinRole: ctx.builtinRole,
          fileTasks: ctx.fileTasks && { ...ctx.fileTasks, openTerminal: Boolean(terminalCommand) },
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
      allowedFiles: effectiveCategory === 'read' ? (interaction.attachmentPaths ?? []) : [],
      allowMissingTarget: mode === 'auto' || effectiveCategory === 'edit',
      allowMissingRoots: false
    }))
  const contained =
    !readonlyEventTurn && name === 'bash' && runsInSandbox({ toolName: 'Bash', input, sandboxed: ctx.sandboxed })
  const fileTasksCall = commandPolicy?.fileTasksCall
  const isFileTasksCall = fileTasksCall === 'report' || fileTasksCall === 'change'
  const contentQuestion = block
    ? undefined
    : await ctx.findContentQuestion?.({ tool: name, input, mcp, isFileTasksCall })
  const ownReason = guard?.reason ?? (globalInstall ? t('command_approval.dependency_install') : undefined)
  // Without a rule on the card, only the reason says that the command could not be checked.
  const unruledReason = commandPolicy?.evidence.rules.length === 0 ? commandPolicy.reason : undefined
  const facts: NativeToolFacts = {
    category: effectiveCategory,
    hardBlock: block,
    insideRoots: inside,
    sandboxContained: contained,
    readOnlyShell: shell?.readOnly ?? false,
    hasShellCommand: effectiveCategory !== 'shell' || Boolean(command),
    globalInstall: Boolean(globalInstall),
    explicitAsk: requiresConsent,
    alwaysAsk: contentQuestion !== undefined
  }
  return {
    block,
    facts,
    fileTasksCall,
    commandContext: commandPolicy?.context,
    details:
      contentQuestion !== undefined
        ? contentQuestionDetails(contentQuestion, commandPolicy?.evidence, ownReason ?? unruledReason)
        : commandPolicy && {
            ...commandPolicy.evidence,
            reason: ownReason ?? commandPolicy.reason ?? t('command_approval.permission_required')
          }
  } as const
}

/** Shows the question alone when it is the only thing to say, and next to the command when a rule warns about it too. */
function contentQuestionDetails(
  question: string,
  evidence: CommandCheck['evidence'] = { revision: 'file-contents', rules: [] },
  ownReason?: string
) {
  if (ownReason === undefined && !evidence.rules.length)
    return { ...evidence, reason: question, summary: { text: question } }
  return { ...evidence, reason: ownReason === undefined ? question : `${question} ${ownReason}` }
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

const answerSchema = z.object({
  answers: z.record(z.string(), z.string()),
  annotations: z.record(z.string(), z.object({ notes: z.string().optional() })).optional()
})
export interface PiInteractionOptions {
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
    args: Record<string, JsonValue>,
    signal: AbortSignal,
    details?: JsonValue,
    modeReevaluation?: {
      modeAtAsk: ReturnType<PiApprovalContext['getPermissionMode']>
      reevaluate: () => Promise<DispatchDecision | undefined>
    }
  ) {
    signal.throwIfAborted()
    const { toolCallId, parentToolCallId: origin } = await options.toolCallIdentity(call)
    const parentToolCallId = call.parentToolCallId ?? origin
    signal.throwIfAborted()
    if (modeReevaluation && (ctx.getPermissionMode() ?? 'default') !== modeReevaluation.modeAtAsk) {
      const immediate = await modeReevaluation.reevaluate()
      if (immediate) return immediate
    }
    const presentation = ctx.getInteractionState().userResponse
    if (presentation === 'unavailable') return undefined
    // Durable stores can reuse thread and task numbers, even after an edit in the same session.
    const id = `behavior:${randomUUID()}`
    const providerMetadata = {
      cherry: {
        transport: PI_TRANSPORT,
        toolName: name,
        canonicalTool: z.json().parse(projectPiCanonicalToolCall(name, args)),
        ...(parentToolCallId ? { parentToolCallId } : {}),
        ...(details === undefined ? {} : { commandPolicy: z.json().parse(details) })
      }
    }
    const decision = await new Promise<DispatchDecision>((resolve) => {
      const pending = toolApprovalRegistry.register({
        approvalId: id,
        sessionId: ctx.sessionId,
        contextId: options.contextId,
        toolCallId,
        toolName: name,
        originalInput: args,
        presentation,
        providerMetadata,
        ...(modeReevaluation ? { reevaluate: modeReevaluation.reevaluate } : {}),
        signal,
        resolve
      })
      if (pending)
        options.emit({
          type: 'tool-approval-request',
          request: {
            approvalId: id,
            toolCallId,
            toolName: name,
            input: args,
            presentation,
            providerMetadata
          }
        })
    })
    signal.throwIfAborted()
    return decision
  }

  const authorize: Approvals['authorize'] = async (call, readPlan, remember) => {
    const input = recordSchema.parse(call.args)
    const target = ctx.mcp?.get(call.tool)
    const external = target && ctx.servers?.get(target.serverName)?.id === target.serverId
    const mcpCall = target && { name: target.name, ...(external ? {} : { cherryServer: target.serverId }) }
    const fromSubagent = call.thread !== root()
    const mount = hostedApproval(external ? target : undefined, ctx.sessionId, call.tool, input)
    const modeNow = () => ctx.getPermissionMode() ?? 'default'
    function access(mode: AgentPermissionMode, interaction: ToolGuardInteractionState) {
      if (!target) return undefined
      if (mount && !mount.valid()) return unavailableMcpTool
      if (external)
        return liveExternalToolAccess(
          target.serverId,
          { name: target.name },
          interaction.currentTurn === 'headless'
            ? { mode, autoApproveHeadlessTools: interaction.autoApproveHeadlessTools }
            : undefined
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
        const guard = await inspectCall(ctx, call.tool, args, fromSubagent, mode, interaction, active, mcpCall)
        call.signal.throwIfAborted()
        if (mode !== modeNow() || !isDeepStrictEqual(interaction, ctx.getInteractionState())) continue
        if (!isDeepStrictEqual(call.args, input) || ctx.mcp?.get(call.tool) !== target)
          revoked = changed(guard.commandContext && commandContextChangedReason())
        const mcp = access(mode, interaction)
        const signature = JSON.stringify([mode, interaction, active, guard, mcp])
        if (revoked) return { decision: revoked, mode, signature }
        if (previous?.signature !== signature) {
          const decision = guard.block
            ? changed(guard.block)
            : mcp
              ? authorizeTool(mcp, mode, interaction, {
                  planning: active,
                  explicitAsk: guard.facts.explicitAsk || guard.facts.alwaysAsk,
                  details: guard.details
                })
              : authorizeNativeTool(guard.facts, mode, interaction, { planning: active, details: guard.details })
          previous = { signature, decision }
          if (decision.kind === 'block') revoked = decision
        }
        const { commandContext: command, fileTasksCall } = guard
        return { decision: previous.decision, mode, command, fileTasksCall, signature }
      }
      revoked = changed()
      return undefined
    }
    const initial = await evaluate(input)
    if (!initial) return changed()
    const { decision, mode } = initial
    if (decision.kind === 'block') return decision
    let approved = initial
    let updated: Input | undefined
    if (decision.kind === 'ask') {
      let pendingMode = mode
      const reevaluate = async (): Promise<DispatchDecision | undefined> => {
        const review = await evaluate(input)
        if (review?.decision.kind === 'ask') {
          pendingMode = review.mode
          return undefined
        }
        return review?.decision.kind === 'allow'
          ? { approved: true, reevaluated: true }
          : { approved: false, reevaluated: true, reason: review?.decision.reason ?? changed().reason }
      }
      const stop =
        target &&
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
              ...(mount ? [mount.key] : []),
              mode,
              initial.command,
              input
            ])
          )
          .digest('hex')
        const answer = await remember(async () => {
          const response = await ask(call, call.tool, recordSchema.parse(input), call.signal, decision.details, {
            modeAtAsk: mode,
            reevaluate
          })
          if (!response) return { kind: 'unavailable' }
          if (response.reevaluated) return { kind: 'recheck' }
          // A card that was closed because the run stopped is refused too, but not by the user.
          if (initial.fileTasksCall === 'change' && (response.approved || response.reasonSource === 'user'))
            ctx.onFileTasksAnswer?.(input, response.approved)
          return response.approved
            ? {
                kind: 'granted',
                binding,
                ...(response.updatedInput && { args: recordSchema.parse(response.updatedInput) })
              }
            : { kind: 'denied', feedback: response.reasonSource === 'user' ? response.reason : undefined }
        })
        if (answer.kind === 'denied' || answer.kind === 'unavailable') return answer
        if (answer.kind === 'granted' && answer.binding !== binding) return changed()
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
        return expected
      })
    }
    if (approved.fileTasksCall)
      ctx.onFileTasksCall?.((await options.toolCallIdentity(call)).toolCallId, approved.fileTasksCall)
    return updated ? { kind: 'granted', args: updated } : { kind: 'granted' }
  }
  return {
    approvals: { authorize },
    questions: {
      async ask({ call, questions }, signal) {
        const decision = await ask(call, 'AskUserQuestion', recordSchema.parse({ questions }), signal)
        if (!decision) return { status: 'unavailable' }
        if (!decision.approved)
          return { status: 'declined', feedback: decision.reasonSource === 'user' ? decision.reason : undefined }
        return { status: 'answered', ...answerSchema.parse(decision.updatedInput) }
      }
    }
  }
}
