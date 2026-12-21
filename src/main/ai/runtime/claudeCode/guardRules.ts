/**
 * The Claude Code guard table — every cross-cutting conduct rule the runtime enforces on the
 * PreToolUse plane, in one place. Adding cross-cutting policy means adding a row here; fixed
 * per-tool approval belongs to the structured builtin-tool policy registry, and a rule that only
 * one Agent needs belongs to that Agent (see `builtinAgentGuardRules`).
 *
 * Severity-sorted: deny rules precede ask rules so the fold in `evaluateToolGuards` surfaces the
 * same reason deterministically that the SDK's parallel severity fold produced by race before.
 * `bypassBehavior` is the single authority on what bypassPermissions lifts: it skips the
 * interactive effect of 'skipInteractiveEffect' rules and nothing else — headless denials hold in
 * every mode except approval-required and global-install, whose `skipHeadlessDenyInBypass`
 * opt-outs allow unattended Full Access. A rule whose only decision is a headless
 * denial declares no `bypassBehavior`; there is no effect for bypass to skip.
 */

import path from 'node:path'

import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { BUILTIN_AGENT_TOOL_GUARD_RULES } from '@main/ai/agents/builtin/builtinAgentGuardRules'
import { resolveBrowserToolPermission } from '@main/ai/toolApproval/browserToolPolicy'
import {
  findBuiltinToolPolicy,
  listBuiltinToolPolicies,
  resolveDelegationApproval,
  toMcpRuntimeName
} from '@main/ai/toolApproval/builtinToolPolicy'
import {
  type CommandCheck,
  checkCommand,
  type CommandDialect,
  isReadOnlyCommand
} from '@main/ai/toolApproval/commandPolicy'
import { detectGlobalInstall, detectMiseMutation } from '@main/ai/toolApproval/dependencyGuard'
import { decideCatalogTool } from '@main/ai/toolApproval/mcpAccess'
import {
  isAllowedInReadonlyEventTurn,
  READONLY_EVENT_TURN_BLOCK_REASON
} from '@main/ai/toolApproval/readonlyEventPolicy'
import {
  evaluateToolGuards,
  type GuardHit,
  SANDBOX_ESCAPE_GUARD_RULE,
  type ToolGuardContext,
  type ToolGuardRule
} from '@main/ai/toolApproval/toolGuards'
import { evaluateUserDataSqliteGuard, USER_DATA_SQLITE_GUARD_REASON } from '@main/ai/toolApproval/userDataSqliteGuard'
import { GEN_UI_SUBAGENT_DENIAL } from '@main/ai/tools/genUi'
import { t } from '@main/i18n'
import { claudeToolRequiresUserInteraction } from '@shared/ai/claudecode/toolRegistry'
import type { Tool } from '@shared/ai/tool'
import { imageExts } from '@shared/utils/file'

import { BASH_NO_PROGRESS_HARD_THRESHOLD } from './bashNoProgress'
import { isPathWithinAllowedRoots } from './pathContainment'
import { checkSkillRuntimeDependencies, SKILL_TOOL_NAME } from './skillDependencies'

export const ASK_USER_QUESTION_TOOL_NAME = 'AskUserQuestion'
export const HEADLESS_INTERACTIVE_TOOL_DENIAL =
  'This channel or scheduled turn has no interactive responder, so proceed without asking the user and state your assumptions instead.'
export const GLOBAL_INSTALL_PLAN_DENIAL =
  'Plan mode is read-only: global package installation is not allowed. Exit plan mode before retrying.'
export const FILE_WRITE_PLAN_DENIAL = 'Plan mode is read-only. Exit plan mode before editing files.'
export const SHELL_PLAN_DENIAL =
  'Plan mode is read-only: non-read-only shell commands are not allowed. Finish your plan and call ExitPlanMode before modifying files or state.'
export const CLAUDE_FILE_WRITE_TOOLS: ReadonlySet<string> = new Set(['Edit', 'MultiEdit', 'NotebookEdit', 'Write'])
export const GLOBAL_INSTALL_UNATTENDED_DENIAL =
  'Global package installation requires approval and cannot run without a responder. Retry interactively or use Full Access.'
/**
 * Session-delegation twin of {@link HEADLESS_INTERACTIVE_TOOL_DENIAL}: tells delivered Agents the
 * call did not run under the one-hop interactive-turn ceiling and points completion replies at
 * normal assistant output.
 */
export const CROSS_SESSION_DELEGATION_HEADLESS_DENIAL =
  'Cross-Session delegation (session_send, session_create, agent_delegate) requires an interactive user turn and is denied in delivery-, channel-, or scheduled-triggered turns. The tool call did not run; do not retry it in this turn. If this turn was started by a delivery with reply policy "completion", your final assistant output is returned to the sender automatically — write your answer as normal output instead.'
export const WORKSPACE_PATH_FIELDS = {
  Edit: 'file_path',
  Glob: 'path',
  Grep: 'path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
  Read: 'file_path',
  Write: 'file_path'
} as const

/**
 * Runtime boundary format for the snapshot's auto-allow exceptions. The maintained source is the
 * structured policy registry; an entry counts only while its MCP server is mounted.
 */
export function approvalRequiredRuntimeNames(mountedServers: ReadonlySet<string>): readonly string[] {
  return listBuiltinToolPolicies({ mountedServers })
    .filter(({ approval }) => approval !== 'auto')
    .map(toMcpRuntimeName)
}

function shellCommand(ctx: ToolGuardContext): string | undefined {
  if (!shellToolDialect(ctx.toolName)) return undefined
  const command = ctx.input?.command
  return typeof command === 'string' && command.trim() ? command : undefined
}

const globalInstallCommand = async (ctx: ToolGuardContext): Promise<GuardHit | null> => {
  const command = shellCommand(ctx)
  const dialect = shellToolDialect(ctx.toolName)
  if (!command || !dialect) return null
  const reason = await detectGlobalInstall(command, dialect)
  return reason ? { evidence: reason } : null
}

const miseMutationCommand = async (ctx: ToolGuardContext): Promise<GuardHit | null> => {
  const command = shellCommand(ctx)
  const dialect = shellToolDialect(ctx.toolName)
  if (!command || !dialect) return null
  const reason = await detectMiseMutation(command, dialect)
  return reason ? { evidence: reason } : null
}

const userDataSqliteWrite = async (ctx: ToolGuardContext): Promise<GuardHit | null> => {
  const decision = await evaluateUserDataSqliteGuard({
    runtime: 'claude-code',
    toolName: ctx.toolName,
    args: ctx.input,
    cwd: ctx.cwd,
    workspacePath: ctx.cwd,
    signal: ctx.signal
  })
  return decision ? {} : null
}

const unsupportedImageRead = (ctx: ToolGuardContext): GuardHit | null => {
  if (ctx.supportsImages !== false) return null
  const requestedPath = ctx.input?.file_path
  if (typeof requestedPath !== 'string' || !imageExts.includes(path.extname(requestedPath).toLowerCase())) return null
  return { evidence: requestedPath }
}

const pathOutsideAllowedRoots = async (ctx: ToolGuardContext): Promise<GuardHit | null> => {
  const pathField = WORKSPACE_PATH_FIELDS[ctx.toolName as keyof typeof WORKSPACE_PATH_FIELDS]
  if (!pathField) return null
  const requestedPath = ctx.input?.[pathField]
  // Glob/Grep intentionally omit `path` to search from cwd. Let the SDK validate missing or
  // malformed required fields for the other tools rather than duplicating their schemas here.
  if (typeof requestedPath !== 'string' || !requestedPath.trim()) return null
  if (await isPathWithinAllowedRoots(ctx.cwd, ctx.agentDataPath, requestedPath, ctx.skillRoots)) return null
  return { evidence: requestedPath }
}

const skillWithAbsentDependency = async (ctx: ToolGuardContext): Promise<GuardHit | null> => {
  const skillName = ctx.input?.skill
  if (typeof skillName !== 'string' || !skillName) return null
  const { deny } = await checkSkillRuntimeDependencies(skillName, ctx.cwd, ctx.pluginDirectories)
  return deny ? { evidence: deny } : null
}

const bashRepeatWithoutProgress = (ctx: ToolGuardContext): GuardHit | null => {
  const command = shellCommand(ctx)
  if (!command) return null
  const run = ctx.bashNoProgressRun?.(command)
  // Hard tier only: the soft tier (a one-shot warning at BASH_NO_PROGRESS_THRESHOLD) lives in the
  // hook plane, the same split as skill-dependency's deny/advisory halves.
  return run !== undefined && run >= BASH_NO_PROGRESS_HARD_THRESHOLD ? { evidence: String(run) } : null
}

const matchesRequiredApproval = (ctx: ToolGuardContext, bypassApproval: 'lift' | 'enforce'): GuardHit | null => {
  const policy = findBuiltinToolPolicy(ctx.toolName, ctx.mountedServers, ctx.input)
  return policy?.approval === 'required' && policy.bypassApproval === bypassApproval ? {} : null
}

/** Claude Code's shell tools; on Windows it may run PowerShell instead of Git Bash. */
export function shellToolDialect(toolName: string): CommandDialect | undefined {
  return toolName === 'Bash' ? 'bash' : toolName === 'PowerShell' ? 'powershell' : undefined
}

function commandDecision(ctx: ToolGuardContext): Promise<CommandCheck> | undefined {
  const command = shellCommand(ctx)
  const dialect = shellToolDialect(ctx.toolName)
  if (!dialect || !command) return undefined
  return checkCommand({
    command,
    dialect,
    cwd: ctx.cwd,
    builtinRole: ctx.builtinRole,
    permissionMode: ctx.permissionMode
  })
}

const CROSS_CUTTING_TOOL_GUARD_RULES: readonly ToolGuardRule[] = [
  {
    id: 'readonly-event-turn',
    bypassBehavior: 'enforce',
    match: {
      when: (ctx) =>
        ctx.interaction.readonlyEventTurn === true && !isAllowedInReadonlyEventTurn(ctx.toolName) ? {} : null
    },
    effect: 'deny',
    reason: READONLY_EVENT_TURN_BLOCK_REASON
  },
  // First so its reason wins ties with other asks: the card must say the command leaves the sandbox.
  SANDBOX_ESCAPE_GUARD_RULE,
  {
    id: 'command-policy-deny',
    bypassBehavior: 'enforce',
    match: {
      when: async (ctx) => {
        const decision = await commandDecision(ctx)
        return decision?.effect === 'deny' ? { evidence: decision.reason } : null
      }
    },
    effect: 'deny',
    reason: (hit) => hit.evidence ?? t('command_approval.configuration_error')
  },
  {
    id: 'command-policy-ask',
    bypassBehavior: 'skipInteractiveEffect',
    match: {
      when: async (ctx) => {
        const decision = await commandDecision(ctx)
        return decision?.effect === 'ask' ? { evidence: decision.reason } : null
      }
    },
    effect: 'ask',
    reason: (hit) => hit.evidence ?? t('command_approval.incomplete'),
    headless: { predicate: 'responder-unavailable', reason: HEADLESS_INTERACTIVE_TOOL_DENIAL }
  },
  {
    id: 'browser-tool-disabled',
    bypassBehavior: 'enforce',
    match: {
      when: (ctx) =>
        ctx.mountedServers.has('browser') && resolveBrowserToolPermission(ctx.toolName) === 'deny' ? {} : null
    },
    effect: 'deny',
    reason: 'Agent browser control is disabled in Browser settings.'
  },
  {
    id: 'gen-ui-subagent',
    bypassBehavior: 'enforce',
    match: { when: (ctx) => (ctx.fromSubagent && isGenUiToolName(ctx.toolName) ? {} : null) },
    effect: 'deny',
    reason: GEN_UI_SUBAGENT_DENIAL
  },
  {
    id: 'disabled-tool',
    bypassBehavior: 'enforce',
    match: { when: (ctx) => (ctx.isDisabled(ctx.toolName) ? {} : null) },
    effect: 'deny',
    reason: (_hit, ctx) => `The ${ctx.toolName} tool is disabled for this agent.`
  },
  {
    id: 'user-data-sqlite-write',
    bypassBehavior: 'enforce',
    match: { when: userDataSqliteWrite },
    effect: 'deny',
    reason: USER_DATA_SQLITE_GUARD_REASON
  },
  {
    id: 'unsupported-image-read',
    bypassBehavior: 'enforce',
    match: { tool: 'Read', when: unsupportedImageRead },
    effect: 'deny',
    reason: (hit) =>
      `The selected model does not support image input, so Read cannot open ${hit.evidence}. Use a vision-capable model or inspect the file through a text-only alternative.`
  },
  {
    // Global installs are default-blocking via approval; Full Access opts out;
    // direct mise mutations remain blocked in every mode.
    id: 'mise-mutation',
    bypassBehavior: 'enforce',
    match: { when: miseMutationCommand },
    effect: 'deny',
    reason: 'Blocked: direct mise mutation (use cli_search / cli_install).'
  },
  {
    id: 'file-write-plan',
    bypassBehavior: 'enforce',
    match: { when: (ctx) => (ctx.permissionMode === 'plan' && CLAUDE_FILE_WRITE_TOOLS.has(ctx.toolName) ? {} : null) },
    effect: 'deny',
    reason: FILE_WRITE_PLAN_DENIAL
  },
  {
    id: 'global-install-plan',
    bypassBehavior: 'enforce',
    match: { when: (ctx) => (ctx.permissionMode === 'plan' ? globalInstallCommand(ctx) : null) },
    effect: 'deny',
    reason: GLOBAL_INSTALL_PLAN_DENIAL
  },
  {
    id: 'shell-plan',
    bypassBehavior: 'enforce',
    match: {
      when: async (ctx) => {
        if (ctx.permissionMode !== 'plan') return null
        const dialect = shellToolDialect(ctx.toolName)
        if (!dialect) return null
        const command = shellCommand(ctx)
        if (!command) return {}
        return (await isReadOnlyCommand(command, dialect)) ? null : {}
      }
    },
    effect: 'deny',
    reason: SHELL_PLAN_DENIAL
  },
  {
    id: 'global-install',
    bypassBehavior: 'skipInteractiveEffect',
    match: { when: globalInstallCommand },
    effect: 'ask',
    reason: (hit) => `Global package installation requires user approval: ${hit.evidence}.`,
    headless: {
      predicate: 'responder-unavailable',
      reason: GLOBAL_INSTALL_UNATTENDED_DENIAL,
      skipHeadlessDenyInBypass: true
    }
  },
  {
    // The SDK forks a skill whether or not its declared subagent exists, degrading into unrelated
    // output instead of an error. Only a provably absent dependency blocks; everything else is
    // advisory context (see skillDependencies). Not an approval — bypassPermissions does not lift it.
    id: 'skill-absent-dependency',
    bypassBehavior: 'enforce',
    match: { tool: SKILL_TOOL_NAME, when: skillWithAbsentDependency },
    effect: 'deny',
    reason: (hit) => hit.evidence ?? 'The skill declares a runtime dependency that is not installed.'
  },
  {
    // A stuck loop burns tokens fastest on unattended bypass runs, so this is a conduct rule, not
    // an approval — bypassPermissions does not lift it.
    id: 'bash-repeat-no-progress',
    bypassBehavior: 'enforce',
    match: { when: bashRepeatWithoutProgress },
    effect: 'deny',
    reason: (hit, ctx) =>
      `This exact ${ctx.toolName} command already ran ${hit.evidence} times in a row with byte-identical output — repeating it yields no new information. Diagnose why the output is not changing, vary the command, or report the blocker instead of retrying.`
  },
  {
    id: 'interactive-headless',
    match: { when: (ctx) => (claudeToolRequiresUserInteraction(ctx.toolName) ? {} : null) },
    headless: { predicate: 'responder-unavailable', reason: HEADLESS_INTERACTIVE_TOOL_DENIAL }
  },
  {
    // Not an approval: the tool's entire function is a user-authored answer, so bypassPermissions
    // must not execute it silently. canUseTool separately exempts the name from its auto-allow
    // shortcut, so no mode pierces the prompt.
    id: 'ask-user-question',
    bypassBehavior: 'enforce',
    match: { tool: ASK_USER_QUESTION_TOOL_NAME },
    effect: 'ask',
    reason: 'AskUserQuestion requires a live user response.'
  },
  {
    id: 'delegation-approval',
    bypassBehavior: 'enforce',
    match: {
      when: (ctx) =>
        findBuiltinToolPolicy(ctx.toolName, ctx.mountedServers)?.approval === 'delegation' &&
        resolveDelegationApproval(ctx.permissionMode, ctx.interaction) !== 'allow'
          ? {}
          : null
    },
    effect: 'ask',
    reason: (_hit, ctx) => `The ${ctx.toolName} tool requires approval in this permission mode.`,
    // Delegation cannot be answered by "proceed without asking the user".
    headless: { predicate: 'either', reason: CROSS_SESSION_DELEGATION_HEADLESS_DENIAL }
  },
  {
    id: 'non-bypassable-approval',
    bypassBehavior: 'enforce',
    match: { when: (ctx) => matchesRequiredApproval(ctx, 'enforce') },
    effect: 'ask',
    reason: (_hit, ctx) => `The ${ctx.toolName} tool requires live per-call user approval.`,
    headless: { predicate: 'responder-unavailable', reason: HEADLESS_INTERACTIVE_TOOL_DENIAL }
  },
  {
    // The explicit per-call approval list (kb_manage / generate_image / cli_install + mounted
    // assistant tools). The snapshot's auto-allow exceptions come from the same registry entries, so
    // acceptEdits / default safe-tools never auto-pierce it; bypassPermissions is the one opt-out.
    id: 'approval-required',
    bypassBehavior: 'skipInteractiveEffect',
    match: { when: (ctx) => matchesRequiredApproval(ctx, 'lift') },
    effect: 'ask',
    reason: (_hit, ctx) => `The ${ctx.toolName} tool requires per-call user approval.`,
    headless: {
      predicate: 'responder-unavailable',
      reason: HEADLESS_INTERACTIVE_TOOL_DENIAL,
      skipHeadlessDenyInBypass: true
    }
  },
  {
    // `cwd` establishes the default SDK working directory but does not itself prevent an absolute
    // path from reaching a built-in file tool. Ask, not deny: forces the call through the permission
    // pipeline (defeating settings-file allow rules) while the mode's own auto-approval semantics
    // still apply — out-of-workspace reads stay silent in default mode by decision.
    id: 'workspace-escape',
    bypassBehavior: 'skipInteractiveEffect',
    match: { when: pathOutsideAllowedRoots },
    effect: 'ask',
    reason: (hit, ctx) =>
      `${ctx.toolName} requested a path outside the session workspace (${ctx.cwd}) and agent data directory (${ctx.agentDataPath}): ${hit.evidence}`
  }
]

/**
 * Cross-cutting rules first, then whatever the built-in Agents declare. Order only breaks ties
 * between rules of the same severity, so appending never weakens a decision.
 */
export const CLAUDE_TOOL_GUARD_RULES: readonly ToolGuardRule[] = [
  ...CROSS_CUTTING_TOOL_GUARD_RULES,
  ...BUILTIN_AGENT_TOOL_GUARD_RULES
]

/** Claude can skip canUseTool. Apply the same live MCP decision at the hook boundary. */
export async function evaluateClaudeToolGuards(ctx: ToolGuardContext, resolve: (toolName: string) => Tool | undefined) {
  const guard = await evaluateToolGuards(CLAUDE_TOOL_GUARD_RULES, ctx)
  if (guard?.effect === 'deny') return guard
  const source = decideCatalogTool(
    resolve(ctx.toolName),
    ctx.toolName,
    ctx.input ?? {},
    ctx.permissionMode,
    ctx.interaction
  )
  if (source?.kind === 'block') return { effect: 'deny' as const, ruleId: 'mcp-access', reason: source.reason }
  if (source?.kind === 'ask')
    return { effect: 'ask' as const, ruleId: 'mcp-access', reason: 'This MCP tool requires approval.' }
  return guard
}
