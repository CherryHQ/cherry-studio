import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type { CanUseTool, PermissionResult } from '@anthropic-ai/claude-agent-sdk'

import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { loggerService } from '@logger'
import { hostedApproval } from '@main/ai/mcp/hostedMount'
import { GEN_UI_SUBAGENT_DENIAL } from '@main/ai/tools/genUi'
import { t } from '@main/i18n'
import { AGENT_RUNTIME_CAPABILITIES } from '@shared/ai/agentRuntimeCapabilities'
import { claudeToolRequiresUserInteraction } from '@shared/ai/claudecode/toolRegistry'
import { isAgentMcpToolDisabled } from '@shared/ai/tools/cherryToolIdentity'
import { parseFunctionCallToolName } from '@shared/ai/tools/mcpToolName'
import type { CherryToolMeta } from '@shared/data/types/uiParts'

import type { ToolApprovalEmitterHolder } from '../runtime/claudeCode'
import type { ClaudeAgentToolPolicySnapshot as ToolPolicySnapshot } from '../tools/adapters/claudeCode/agentTools'
import { checkCommand, commandContextChangedReason, type CommandDialect } from './commandPolicy'
import { liveExternalToolAccess, sessionToolAccess, unavailableMcpTool } from './mcpAccess'
import { waitForMcpApproval } from './mcpApproval'
import {
  authorizeNativeTool,
  NATIVE_OUT_OF_TURN_BLOCK,
  type NativeToolCategory,
  type NativeToolFacts
} from './nativeDecision'
import { inspectShellCommand, type ShellInspectionResult } from './nativeInspection'
import { isAllowedInReadonlyEventTurn, READONLY_EVENT_TURN_BLOCK_REASON } from './readonlyEventPolicy'
import { toolApprovalRegistry, type DispatchDecision } from './ToolApprovalRegistry'
import { authorizeTool, toolExposure, type ApprovalDecision } from './toolDecision'
import {
  evaluateToolGuards,
  type ToolGuardContext,
  type ToolGuardRule,
  type ToolGuardInteractionState
} from './toolGuards'

const logger = loggerService.withContext('ClaudeGate')
const ASK_USER_QUESTION_TOOL_NAME = 'AskUserQuestion'
const CLAUDE_READ_TOOLS: ReadonlySet<string> = new Set(['Read', 'Glob', 'Grep', 'NotebookRead'])

function shellDialect(toolName: string): CommandDialect | undefined {
  return toolName === 'Bash' ? 'bash' : toolName === 'PowerShell' ? 'powershell' : undefined
}

export interface ClaudeNativePolicyConfig {
  readonly sessionId: string
  readonly cwd: string
  readonly agentDataPath: string
  readonly skillRoots: readonly string[]
  readonly builtinRole: string | undefined
  readonly pluginDirectories: ReadonlyMap<string, string>
  readonly sandboxed: boolean
  readonly rules: readonly ToolGuardRule[]
  readonly fileWriteTools: ReadonlySet<string>
  readonly reasons: {
    readonly fileWritePlan: string
    readonly shellPlan: string
    readonly globalInstallPlan: string
    readonly globalInstallUnattended: string
    readonly interactiveUnattended: string
  }
  readonly onBeforeCall?: (toolName: string, input: Record<string, unknown>, toolCallId: string) => void
  readonly decisionToPermissionResult: (answer: DispatchDecision, input: Record<string, unknown>) => PermissionResult
  readonly snapshot: () => ToolPolicySnapshot | undefined
  readonly interaction: () => ToolGuardInteractionState
  readonly emitter: () => ToolApprovalEmitterHolder['emit']
  readonly resolveParentToolCallId?: (agentId: string) => string | undefined
}

export function automaticMcpNames(visible: ReadonlySet<string>, disabled: readonly string[] = []) {
  return [...visible].filter((name) => {
    if (isAgentMcpToolDisabled(name, disabled)) return false
    const parts = parseFunctionCallToolName(name)
    const access = parts && sessionToolAccess(parts.serverPart, parts.toolPart)
    return access && toolExposure(access)?.needsApproval === false
  })
}

const deny = (message: string): Extract<PermissionResult, { behavior: 'deny' }> => ({ behavior: 'deny', message })
const changed = 'Tool approval context changed. Retry the call.'
const normalizeArgs = (args: unknown) => (args === undefined ? {} : args)

type Grant = {
  server: string
  tool: string
  args: unknown
  original: string
  fromApproval: boolean
  approvedMode?: ToolGuardContext['permissionMode']
  recheck: () => ApprovalDecision | undefined
}

export function createClaudeGate(mounted: ReadonlySet<string>, session?: string) {
  // A hook may run without a callback. Keep only the last evaluation, live requests and unconsumed grants.
  let last: { key: string; decision: ApprovalDecision; server?: string; tool?: string } | undefined
  let liveSnapshot: (() => ToolPolicySnapshot | undefined) | undefined
  let liveInteraction: (() => ToolGuardInteractionState) | undefined
  const pending = new Map<string, { binding: string; result: Promise<PermissionResult> }>()
  const grants = new Map<string, Grant>()
  // The permission callback gets no directory, so it reuses the one its hook reported.
  const shellCwds = new Map<string, string>()
  const setBounded = <T>(entries: Map<string, T>, id: string, value: T) => {
    if (entries.size >= 256 && !entries.has(id)) {
      const oldest = entries.keys().next().value
      if (oldest !== undefined) entries.delete(oldest)
    }
    entries.set(id, value)
  }
  const issueGrant = (id: string, grant: Grant) => setBounded(grants, id, grant)
  function review(
    name: string,
    input: ToolGuardContext['input'],
    mode: ToolGuardContext['permissionMode'],
    interaction: ToolGuardInteractionState,
    identity?: ToolPolicySnapshot['mcpIdentity'],
    id?: string,
    explicitAsk = false
  ) {
    const parts = parseFunctionCallToolName(name)
    if (!parts) return
    const local = mounted.has(parts.serverPart) ? sessionToolAccess(parts.serverPart, parts.toolPart, input) : undefined
    const bound = local ? undefined : identity?.(name)
    const access =
      local ??
      (bound ? liveExternalToolAccess(bound.serverId, { name: bound.name }) : identity ? unavailableMcpTool : undefined)
    if (!access) return
    const server = local ? parts.serverPart : bound?.serverId
    const tool = local ? parts.toolPart : bound?.name
    const key = JSON.stringify([id, name, bound, access, mode, interaction, explicitAsk])
    if (id && last?.key === key) return { decision: last.decision, server: last.server, tool: last.tool }
    const decision = authorizeTool(access, mode, interaction, { explicitAsk })
    last = { key, decision, server, tool }
    return { decision, server, tool }
  }

  function wrap(
    native: CanUseTool,
    decisionToPermissionResult: (answer: DispatchDecision, input: Record<string, unknown>) => PermissionResult,
    sessionId: string,
    snapshot: () => ToolPolicySnapshot | undefined,
    interaction: () => ToolGuardInteractionState,
    emitter: () => ToolApprovalEmitterHolder['emit'],
    resolveParentToolCallId?: (agentId: string) => string | undefined
  ): CanUseTool {
    liveSnapshot = snapshot
    liveInteraction = interaction
    return async (name, input, opts) => {
      if (!name.startsWith('mcp__')) return native(name, input, opts)
      const { signal, toolUseID: id } = opts
      if (!id) return deny(changed)
      const args = normalizeArgs(input)
      const original = JSON.stringify(args)
      const agentId = typeof opts.agentID === 'string' && opts.agentID.length > 0 ? opts.agentID : undefined
      const mount = hostedApproval(snapshot()?.mcpIdentity?.(name), sessionId, name, input)
      const binding = JSON.stringify([name, original, opts.agentID, opts.matchedAskRule, mount?.key])
      const readReviewed = (
        checkSignal: boolean
      ): { decision: ApprovalDecision; server?: string; tool?: string } | undefined => {
        const current = snapshot()
        if (!current || current.permissionModePending)
          return { decision: { kind: 'block', reason: 'Tool policy not ready' } }
        if (
          (checkSignal && signal.aborted) ||
          (mount && !mount.valid()) ||
          JSON.stringify(normalizeArgs(input)) !== original
        )
          return { decision: { kind: 'block', reason: changed } }
        if (current.isDisabled(name))
          return { decision: { kind: 'block', reason: `The ${name} tool is disabled for this agent.` } }
        const state = interaction()
        if (state.readonlyEventTurn && !isAllowedInReadonlyEventTurn(name))
          return { decision: { kind: 'block', reason: READONLY_EVENT_TURN_BLOCK_REASON } }
        if (agentId && isGenUiToolName(name)) return { decision: { kind: 'block', reason: GEN_UI_SUBAGENT_DENIAL } }
        return review(
          name,
          input,
          current.getPermissionMode(),
          state,
          current.mcpIdentity,
          checkSignal ? id : undefined,
          opts.matchedAskRule !== undefined
        )
      }
      const read = (): ApprovalDecision | undefined => readReviewed(true)?.decision
      const initialReviewed = readReviewed(true)
      if (!initialReviewed) return native(name, input, opts)
      const prior = pending.get(id)
      if (!prior) grants.delete(id)
      if (initialReviewed.decision.kind === 'block') return deny(initialReviewed.decision.reason)
      if (prior) {
        if (prior.binding !== binding) return deny(changed)
        const answer = await prior.result
        return signal.aborted || JSON.stringify(normalizeArgs(input)) !== original ? deny(changed) : answer
      }
      const grantFrom = (reviewed: { server?: string; tool?: string }, fromApproval: boolean) => {
        if (!reviewed.server || !reviewed.tool) return
        const approvedMode = snapshot()?.getPermissionMode()
        issueGrant(id, {
          server: reviewed.server,
          tool: reviewed.tool,
          args,
          original,
          fromApproval,
          approvedMode,
          recheck: () => readReviewed(false)?.decision
        })
      }
      if (initialReviewed.decision.kind === 'allow') {
        grantFrom(initialReviewed, false)
        return { behavior: 'allow', updatedInput: input }
      }
      const emit = emitter()
      if (!emit) return deny('Approval emitter not ready')
      const interactionState = interaction()
      const presentation =
        agentId || interactionState.currentTurn === 'headless' || interactionState.userResponse !== 'stream'
          ? 'message'
          : 'stream'
      const parentToolCallId = agentId ? resolveParentToolCallId?.(agentId) : undefined
      const result = waitForMcpApproval(
        sessionId,
        {
          toolCallId: id,
          toolName: name,
          input,
          presentation,
          providerMetadata: {
            cherry: {
              transport: AGENT_RUNTIME_CAPABILITIES['claude-code'].transport,
              toolName: name,
              ...(parentToolCallId ? { parentToolCallId } : {})
            }
          }
        },
        signal,
        () => snapshot()?.getPermissionMode(),
        read,
        emit,
        snapshot()?.mcpIdentity?.(name)?.serverId
      ).then((answer) => {
        const permission = decisionToPermissionResult(answer, input)
        if (permission.behavior !== 'allow') return permission
        const finalReviewed = readReviewed(true)
        if (!finalReviewed?.server || !finalReviewed.tool || finalReviewed.decision.kind === 'block') {
          return deny(finalReviewed?.decision.kind === 'block' ? finalReviewed.decision.reason : changed)
        }
        grantFrom(finalReviewed, !answer.reevaluated)
        return permission
      })
      pending.set(id, { binding, result })
      try {
        return await result
      } finally {
        pending.delete(id)
      }
    }
  }

  function createCanUseTool(config: ClaudeNativePolicyConfig): CanUseTool {
    const native: CanUseTool = async (toolName, input, opts) => {
      if (opts.signal.aborted) {
        return deny('Tool request was cancelled')
      }
      const agentId = typeof opts.agentID === 'string' && opts.agentID.length > 0 ? opts.agentID : undefined
      const subagent = agentId !== undefined
      const shellCwd = shellCwds.get(opts.toolUseID) ?? config.cwd
      config.onBeforeCall?.(toolName, input, opts.toolUseID)

      // acceptEdits edits inside SDK working directories never hit this callback; arriving here means escalation.
      const escalatedFromAcceptEdits =
        config.fileWriteTools.has(toolName) && config.snapshot()?.getPermissionMode() === 'acceptEdits'

      const finalizeEvaluation = (
        snapshot: ToolPolicySnapshot,
        permissionMode: ReturnType<ToolPolicySnapshot['getPermissionMode']>,
        checkShell: (command: string, mode: typeof permissionMode) => ReturnType<typeof checkCommand>,
        shell: ShellInspectionResult | undefined,
        interactionState: ToolGuardInteractionState,
        guard: Awaited<ReturnType<typeof evaluateToolGuards>> | undefined
      ) => {
        if (snapshot.permissionModePending || snapshot.getPermissionMode() !== permissionMode) {
          return { kind: 'deny' as const, result: deny(commandContextChangedReason()) }
        }
        const dialect = shellDialect(toolName)
        const category: NativeToolCategory = dialect
          ? 'shell'
          : config.fileWriteTools.has(toolName)
            ? 'edit'
            : CLAUDE_READ_TOOLS.has(toolName)
              ? 'read'
              : 'other'
        const hardBlock =
          guard?.effect === 'deny' ? guard.reason : shell?.miseMutation ? `Blocked: ${shell.miseMutation}.` : undefined
        const facts: NativeToolFacts = {
          category,
          hardBlock,
          insideRoots: category === 'read' ? guard?.ruleId !== 'workspace-escape' : undefined,
          readOnlyShell: shell?.readOnly ?? false,
          hasShellCommand: !dialect || typeof input.command === 'string',
          globalInstall: Boolean(shell?.globalInstall),
          explicitAsk: guard?.effect === 'ask' || Boolean(opts.matchedAskRule),
          interactiveOnly: claudeToolRequiresUserInteraction(toolName),
          alwaysAsk: toolName === ASK_USER_QUESTION_TOOL_NAME,
          escalatedFromAcceptEdits,
          baselineAuto: snapshot.resolve(toolName)?.approval === 'auto'
        }
        const headlessTurn = interactionState.currentTurn === 'headless'
        const decision = authorizeNativeTool(facts, permissionMode, interactionState, {
          runtimeClassifiesAuto: true,
          headlessTurn,
          subagent,
          requireStreamForOrdinaryAsk: true,
          reasons: {
            plan: config.reasons.fileWritePlan,
            shellPlan: config.reasons.shellPlan,
            globalInstallPlan: config.reasons.globalInstallPlan,
            globalInstallUnattended: config.reasons.globalInstallUnattended,
            interactiveUnattended: config.reasons.interactiveUnattended,
            explicitAskUnattended: config.reasons.interactiveUnattended,
            outOfTurn: NATIVE_OUT_OF_TURN_BLOCK
          }
        })
        if (decision.kind === 'block') {
          if (decision.reason === NATIVE_OUT_OF_TURN_BLOCK) {
            logger.warn('Approval requested outside a live interactive turn — denying', {
              toolName,
              subagent,
              headlessTurn
            })
          }
          return { kind: 'deny' as const, result: deny(decision.reason) }
        }
        if (decision.kind === 'allow') {
          return {
            kind: 'allow' as const,
            result: { behavior: 'allow', updatedInput: input } satisfies PermissionResult
          }
        }
        return {
          kind: 'ask' as const,
          snapshot,
          permissionMode,
          commandPolicy: shell?.commandPolicy,
          guard,
          checkShell,
          presentation:
            interactionState.userResponse !== 'stream' || subagent || headlessTurn
              ? ('message' as const)
              : ('stream' as const)
        }
      }

      const evaluate = () => {
        // Resolve the snapshot by id at fire-time so warm-pooled queries observe live updates.
        const snapshot = config.snapshot()
        if (!snapshot || snapshot.permissionModePending) {
          logger.warn('Tool policy is not ready', { toolName })
          return { kind: 'deny' as const, result: deny('Tool policy not ready') }
        }
        if (snapshot.isDisabled(toolName)) {
          return { kind: 'deny' as const, result: deny(`The ${toolName} tool is disabled for this agent.`) }
        }
        const permissionMode = snapshot.getPermissionMode()
        if (permissionMode === 'plan' && config.fileWriteTools.has(toolName)) {
          return { kind: 'deny' as const, result: deny(config.reasons.fileWritePlan) }
        }
        const dialect = shellDialect(toolName)
        const checkShell = (command: string, mode: typeof permissionMode) =>
          checkCommand({
            command,
            dialect: dialect ?? 'bash',
            cwd: shellCwd,
            workspacePath: config.cwd,
            agentDataPath: config.agentDataPath,
            builtinRole: config.builtinRole,
            permissionMode: mode
          })
        const interactionState = config.interaction()
        const evaluateGuards = () =>
          evaluateToolGuards(config.rules, {
            toolName,
            input,
            permissionMode,
            builtinRole: config.builtinRole,
            pluginDirectories: config.pluginDirectories,
            cwd: config.cwd,
            shellCwd,
            agentDataPath: config.agentDataPath,
            skillRoots: config.skillRoots,
            interaction: interactionState,
            sandboxed: config.sandboxed,
            isDisabled: (name) => snapshot.isDisabled(name)
          })

        if (dialect && typeof input.command === 'string') {
          return Promise.all([
            inspectShellCommand({
              command: input.command,
              dialect,
              runtime: 'claude-code',
              toolName,
              args: input,
              cwd: shellCwd,
              workspacePath: config.cwd,
              agentDataPath: config.agentDataPath,
              builtinRole: config.builtinRole,
              permissionMode,
              checkReadOnly: permissionMode === 'plan',
              skipSqlite: true,
              signal: opts.signal
            }),
            evaluateGuards()
          ]).then(([shell, guard]) =>
            finalizeEvaluation(snapshot, permissionMode, checkShell, shell, interactionState, guard)
          )
        }
        if (config.fileWriteTools.has(toolName)) {
          return evaluateGuards().then((guard) =>
            finalizeEvaluation(snapshot, permissionMode, checkShell, undefined, interactionState, guard)
          )
        }
        // Keep ordinary tools synchronous so approval registration fires before the caller awaits.
        return finalizeEvaluation(snapshot, permissionMode, checkShell, undefined, interactionState, undefined)
      }

      const initial = evaluate()
      const evaluated = initial instanceof Promise ? await initial : initial
      if (evaluated.kind !== 'ask') return evaluated.result

      let { snapshot, permissionMode, commandPolicy, checkShell } = evaluated
      const { guard, presentation } = evaluated
      const originalInput = JSON.stringify(input)
      const approvalId = randomUUID()
      const emit = config.emitter()
      if (!emit) {
        logger.warn('Approval requested but no emitter bound — denying', { approvalId, toolName })
        return deny('Approval emitter not ready')
      }
      const parentToolCallId = agentId ? config.resolveParentToolCallId?.(agentId) : undefined
      const providerMetadata = {
        cherry: {
          transport: AGENT_RUNTIME_CAPABILITIES['claude-code'].transport,
          toolName,
          ...(parentToolCallId ? { parentToolCallId } : {}),
          ...(commandPolicy
            ? {
                commandPolicy: {
                  ...commandPolicy.evidence,
                  reason:
                    guard?.reason ??
                    commandPolicy.reason ??
                    opts.decisionReason ??
                    t('command_approval.permission_required')
                }
              }
            : {})
        } satisfies CherryToolMeta
      }
      return new Promise<PermissionResult>((resolve) => {
        const pending = toolApprovalRegistry.register({
          approvalId,
          sessionId: config.sessionId,
          toolCallId: opts.toolUseID,
          toolName,
          originalInput: input,
          presentation,
          providerMetadata,
          signal: opts.signal,
          ...(claudeToolRequiresUserInteraction(toolName)
            ? {}
            : {
                reevaluate: async () => {
                  const next = await evaluate()
                  if (next.kind === 'allow') {
                    return { approved: true, reevaluated: true, updatedInput: next.result.updatedInput }
                  }
                  if (next.kind === 'deny') {
                    return { approved: false, reevaluated: true, reason: next.result.message }
                  }
                  snapshot = next.snapshot
                  permissionMode = next.permissionMode
                  commandPolicy = next.commandPolicy
                  checkShell = next.checkShell
                  return undefined
                }
              }),
          resolve: (decision) => {
            const liveSnapshot = config.snapshot() ?? snapshot
            const currentMode = liveSnapshot.getPermissionMode()
            if (
              decision.approved &&
              (liveSnapshot.permissionModePending || (!decision.reevaluated && currentMode !== permissionMode))
            ) {
              resolve(deny(commandContextChangedReason()))
              return
            }
            if (decision.approved && liveSnapshot.isDisabled(toolName)) {
              resolve(deny(`The ${toolName} tool is disabled for this agent.`))
              return
            }
            if (!decision.approved || !commandPolicy) {
              resolve(config.decisionToPermissionResult(decision, input))
              return
            }
            const updated = decision.updatedInput ?? input
            const expectedCommandContext = commandPolicy.context
            void checkShell(typeof updated.command === 'string' ? updated.command : '', currentMode)
              .then((checked) => {
                const afterCheckSnapshot = config.snapshot() ?? liveSnapshot
                if (checked.effect === 'deny')
                  resolve(deny(checked.reason ?? t('command_approval.configuration_error')))
                else if (
                  opts.signal.aborted ||
                  afterCheckSnapshot.permissionModePending ||
                  afterCheckSnapshot.getPermissionMode() !== currentMode ||
                  (!decision.reevaluated && checked.context !== expectedCommandContext) ||
                  JSON.stringify(input) !== originalInput
                )
                  resolve(deny(commandContextChangedReason()))
                else if (afterCheckSnapshot.isDisabled(toolName))
                  resolve(deny(`The ${toolName} tool is disabled for this agent.`))
                else resolve(config.decisionToPermissionResult(decision, input))
              })
              .catch(() => resolve(deny(t('command_approval.configuration_error'))))
          }
        })
        if (!pending) return
        emit({
          approvalId,
          toolCallId: opts.toolUseID,
          toolName,
          input,
          presentation,
          providerMetadata
        })
      })
    }
    return wrap(
      native,
      config.decisionToPermissionResult,
      config.sessionId,
      config.snapshot,
      config.interaction,
      config.emitter,
      config.resolveParentToolCallId
    )
  }

  return {
    revoke(id?: string) {
      if (id) grants.delete(id)
    },
    consume(
      server: string,
      tool: string,
      args: unknown,
      meta?: Readonly<Record<string, unknown>>,
      signal?: AbortSignal
    ) {
      signal?.throwIfAborted()
      const id = meta?.['claudecode/toolUseId']
      if (typeof id !== 'string' || !id)
        throw new Error('No matching approval for this MCP invocation. Retry the call.')
      const grant = grants.get(id)
      if (!grant) throw new Error('No matching approval for this MCP invocation. Retry the call.')
      grants.delete(id)
      const actual = normalizeArgs(args)
      if (
        grant.server !== server ||
        grant.tool !== tool ||
        JSON.stringify(grant.args) !== grant.original ||
        !isDeepStrictEqual(grant.args, actual)
      )
        throw new Error(changed)
      const decision = grant.recheck()
      if (!decision || decision.kind === 'block') throw new Error(decision?.reason ?? changed)
      if (grant.fromApproval) {
        const currentMode = liveSnapshot?.()?.getPermissionMode()
        if (decision.kind !== 'allow' && liveSnapshot && currentMode !== grant.approvedMode) throw new Error(changed)
      } else if (decision.kind !== 'allow') {
        throw new Error(changed)
      }
    },
    async guard(
      rules: readonly ToolGuardRule[],
      ctx: ToolGuardContext,
      identity?: ToolPolicySnapshot['mcpIdentity'],
      id?: string
    ) {
      if (id) grants.delete(id)
      if (id && ctx.shellCwd) setBounded(shellCwds, id, ctx.shellCwd)
      const target = identity?.(ctx.toolName)
      const mount = hostedApproval(target, session, ctx.toolName, ctx.input)
      const native = await evaluateToolGuards(rules, ctx)
      // Discovery can finish while guards wait. A newly bound name has not passed the caller's mount check.
      if (!isDeepStrictEqual(target, identity?.(ctx.toolName)) || (mount && !mount.valid()))
        return { effect: 'deny' as const, reason: changed, ruleId: 'mcp' }
      if (native?.effect === 'deny') return native
      const reviewed = review(ctx.toolName, ctx.input, ctx.permissionMode, ctx.interaction, identity, id)
      if (reviewed?.decision.kind === 'block')
        return { effect: 'deny' as const, reason: reviewed.decision.reason, ruleId: 'mcp' }
      if (reviewed?.decision.kind === 'ask')
        return {
          effect: 'ask' as const,
          reason: `The ${ctx.toolName} tool requires per-call user approval.`,
          ruleId: 'mcp'
        }
      if (!native && reviewed?.decision.kind === 'allow' && id && reviewed.server && reviewed.tool) {
        const args = normalizeArgs(ctx.input)
        const original = JSON.stringify(args)
        issueGrant(id, {
          server: reviewed.server,
          tool: reviewed.tool,
          args,
          original,
          fromApproval: false,
          recheck: () => {
            if (mount && !mount.valid()) return { kind: 'block', reason: changed }
            const current = liveSnapshot?.()
            if (liveSnapshot && (!current || current.permissionModePending))
              return { kind: 'block', reason: 'Tool policy not ready' }
            if (current?.isDisabled(ctx.toolName) || ctx.isDisabled(ctx.toolName))
              return { kind: 'block', reason: `The ${ctx.toolName} tool is disabled for this agent.` }
            const state = liveInteraction?.() ?? ctx.interaction
            if (state.readonlyEventTurn && !isAllowedInReadonlyEventTurn(ctx.toolName))
              return { kind: 'block', reason: READONLY_EVENT_TURN_BLOCK_REASON }
            if (ctx.fromSubagent && isGenUiToolName(ctx.toolName))
              return { kind: 'block', reason: GEN_UI_SUBAGENT_DENIAL }
            return review(
              ctx.toolName,
              ctx.input,
              current ? current.getPermissionMode() : ctx.permissionMode,
              state,
              current?.mcpIdentity ?? identity
            )?.decision
          }
        })
      }
      return native
    },
    wrap,
    createCanUseTool
  }
}
