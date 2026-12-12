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

import { open, stat } from 'node:fs/promises'
import path from 'node:path'

import { isGenUiToolName } from '@cherrystudio/gen-ui-protocol'
import { BUILTIN_AGENT_TOOL_GUARD_RULES } from '@main/ai/agents/builtin/builtinAgentGuardRules'
import { resolveBrowserToolPermission } from '@main/ai/toolApproval/browserToolPolicy'
import {
  findBuiltinToolPolicy,
  listBuiltinToolPolicies,
  resolveDelegationApproval,
  resolveMcpSkillToolAccess,
  toMcpRuntimeName
} from '@main/ai/toolApproval/builtinToolPolicy'
import {
  type CommandCheck,
  checkCommand,
  type CommandDialect,
  isReadOnlyCommand
} from '@main/ai/toolApproval/commandPolicy'
import { detectGlobalInstall, detectMiseMutation } from '@main/ai/toolApproval/dependencyGuard'
import {
  type GuardHit,
  SANDBOX_ESCAPE_GUARD_RULE,
  type ToolGuardContext,
  type ToolGuardRule
} from '@main/ai/toolApproval/toolGuards'
import { evaluateUserDataSqliteGuard, USER_DATA_SQLITE_GUARD_REASON } from '@main/ai/toolApproval/userDataSqliteGuard'
import { GEN_UI_SUBAGENT_DENIAL } from '@main/ai/tools/genUi'
import { t } from '@main/i18n'
import { isDecodableImage } from '@main/utils/image'
import { claudeToolRequiresUserInteraction } from '@shared/ai/claudecode/toolRegistry'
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

// The CLI's own Read image set; when its resize fails it embeds the raw bytes, which then replay every turn.
const CLAUDE_READ_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])

/** Same magic bytes the CLI sniffs to treat an extensionless file as an image. */
function hasClaudeReadImageSignature(b: Uint8Array): boolean {
  if (b.length < 4) return false
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true
  const ascii = Buffer.from(b).toString('latin1')
  return /^GIF8[79]a/.test(ascii) || (ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP')
}

const MAX_CLAUDE_READ_IMAGE_BYTES = 128 * 1024 * 1024

async function resolveClaudeReadFile(file: string): Promise<string> {
  try {
    await stat(file)
    return file
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    const alternate = file.replace(/([ \u202f])(?=(?:AM|PM)\.[^.]+$)/g, (space) => (space === ' ' ? '\u202f' : ' '))
    if (alternate === file) throw error
    await stat(alternate)
    return alternate
  }
}

const undecodableImageRead = async (ctx: ToolGuardContext): Promise<GuardHit | null> => {
  if (ctx.supportsImages === false || ctx.signal?.aborted) return null
  const requestedPath = ctx.input?.file_path
  if (typeof requestedPath !== 'string') return null
  const ext = path.extname(requestedPath).toLowerCase()
  if (ext !== '' && !CLAUDE_READ_IMAGE_EXTS.has(ext)) return null
  try {
    const file = await resolveClaudeReadFile(path.resolve(ctx.cwd, requestedPath))
    // Probe before opening so a FIFO cannot occupy a shared libuv worker.
    if (!(await stat(file)).isFile()) return null
    ctx.signal?.throwIfAborted()
    const handle = await open(file, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile()) return null
      if (info.size > MAX_CLAUDE_READ_IMAGE_BYTES) return { evidence: requestedPath }
      const chunks: Buffer[] = []
      let size = 0
      while (size <= MAX_CLAUDE_READ_IMAGE_BYTES) {
        ctx.signal?.throwIfAborted()
        const chunk = Buffer.alloc(Math.min(64 * 1024, MAX_CLAUDE_READ_IMAGE_BYTES + 1 - size))
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
        ctx.signal?.throwIfAborted()
        if (bytesRead === 0) break
        size += bytesRead
        if (size > MAX_CLAUDE_READ_IMAGE_BYTES) return { evidence: requestedPath }
        chunks.push(chunk.subarray(0, bytesRead))
        if (ext === '' && size >= 16 && !hasClaudeReadImageSignature(chunks[0])) return null
      }
      const bytes = Buffer.concat(chunks, size)
      if (ext === '' && !hasClaudeReadImageSignature(bytes)) return null
      ctx.signal?.throwIfAborted()
      if (await isDecodableImage(bytes)) return null
      ctx.signal?.throwIfAborted()
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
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
    match: {
      when: (ctx) =>
        ctx.isDisabled(ctx.toolName) || resolveMcpSkillToolAccess(ctx.toolName, ctx.input ?? {})?.enabled === false
          ? {}
          : null
    },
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
    id: 'undecodable-image-read',
    bypassBehavior: 'enforce',
    match: { tool: 'Read', when: undecodableImageRead },
    effect: 'deny',
    reason: (hit) =>
      `Read cannot open ${hit.evidence}: the file is not a decodable image within the 128 MiB limit (it may be oversized, truncated or corrupt). Regenerate it or inspect it without loading it as an image.`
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
    headless: { predicate: 'either', reason: HEADLESS_INTERACTIVE_TOOL_DENIAL }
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
