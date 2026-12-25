/**
 * Tool-call conduct rules owned by Cherry's built-in Agents (Assistant / Support).
 *
 * These are the built-in Agents' own safeguards, not the runtime's cross-cutting policy, so they
 * live with the Agents that declare them: a new built-in Agent adds a row here and the runtime
 * needs no edit.
 *
 */

import { loggerService } from '@logger'
import {
  type GuardHit,
  runsInSandbox,
  type ToolGuardContext,
  type ToolGuardRule
} from '@main/ai/toolApproval/toolGuards'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'

import { isFeedbackSubmissionCommand, isPermanentDeletionToolName } from './assistantCommandSafety'

const logger = loggerService.withContext('BuiltinAgentGuardRules')

/** Every built-in role is protected — see `isProtectedBuiltinAgentRole`. */
const PROTECTED_BUILTIN_ROLES: readonly string[] = Object.values(BUILTIN_AGENT_ROLE)

const SUPPORT_HEADLESS_SHELL_DENIAL =
  'Headless channel or scheduled turns cannot run shell commands for Cherry Support. Keep only a sanitized local draft using the structured file tools.'

const destructiveBuiltinOperation = (ctx: ToolGuardContext): GuardHit | null => {
  return isPermanentDeletionToolName(ctx.toolName) ? { evidence: 'permanent deletion tool' } : null
}

const supportShellNeedsApproval = (ctx: ToolGuardContext): boolean => {
  if (ctx.toolName !== 'Bash' && ctx.toolName !== 'PowerShell') return false
  // Sandboxed writes still reach the workspace, so plan mode keeps asking for every shell call.
  return !runsInSandbox(ctx) || ctx.permissionMode === 'plan'
}

const feedbackSubmissionCommand = async (ctx: ToolGuardContext): Promise<GuardHit | null> => {
  const command = ctx.input?.command
  const dialect = ctx.toolName === 'Bash' ? 'bash' : ctx.toolName === 'PowerShell' ? 'powershell' : undefined
  if (typeof command !== 'string' || !dialect) return null
  try {
    return (await isFeedbackSubmissionCommand(command, dialect)) ? {} : null
  } catch (error) {
    logger.error('Feedback submission check failed; requiring approval', error as Error)
    return {}
  }
}

export const BUILTIN_AGENT_TOOL_GUARD_RULES: readonly ToolGuardRule[] = [
  {
    // Protected built-in Agents may edit automatically, but must never turn that convenience into
    // irreversible deletion; confirmed workspace deletion goes through the move-to-trash tool.
    id: 'builtin-destructive',
    bypassBehavior: 'enforce',
    appliesTo: { roles: PROTECTED_BUILTIN_ROLES },
    match: { when: destructiveBuiltinOperation },
    effect: 'deny',
    reason: (hit) =>
      `This built-in Tool Guard blocked ${hit.evidence}. It is enforced by Cherry Studio itself; there is no hook in your settings to inspect or edit. ` +
      'It must never permanently delete data or bypass this safeguard. For a confirmed file or directory inside the session workspace, ' +
      'use mcp__files__move_to_trash, which moves it to the operating-system trash; protected paths cannot be deleted.'
  },
  {
    // Feedback skills submit through Bash under the user's identity (Lark form / GitHub issue).
    id: 'assistant-feedback',
    bypassBehavior: 'skipInteractiveEffect',
    appliesTo: { roles: [BUILTIN_AGENT_ROLE.ASSISTANT, BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT] },
    match: { when: feedbackSubmissionCommand },
    effect: 'ask',
    reason: 'Submitting Cherry Studio feedback externally requires live per-call user approval.',
    headless: {
      predicate: 'either',
      reason:
        'Headless channel or scheduled turns cannot submit Cherry Studio feedback. Keep only a sanitized local feedback draft for an interactive user to review and submit.'
    }
  },
  {
    // Support shell commands can hide external submissions behind arbitrary wrappers, so every
    // shell call the sandbox does not cover asks. The JSON command policy enforces destructive-command denials.
    id: 'support-bash',
    bypassBehavior: 'skipInteractiveEffect',
    appliesTo: { roles: [BUILTIN_AGENT_ROLE.SUPPORT] },
    match: { when: (ctx) => (supportShellNeedsApproval(ctx) ? {} : null) },
    effect: 'ask',
    reason: 'Cherry Support shell commands require live per-call user approval.',
    headless: { predicate: 'either', reason: SUPPORT_HEADLESS_SHELL_DENIAL }
  },
  {
    id: 'support-sandboxed-bash-headless',
    appliesTo: { roles: [BUILTIN_AGENT_ROLE.SUPPORT] },
    match: { when: (ctx) => (runsInSandbox(ctx) ? {} : null) },
    headless: { predicate: 'either', reason: SUPPORT_HEADLESS_SHELL_DENIAL }
  },
  {
    // The result is useful only when AgentChat can present its user-owned review dialog.
    id: 'support-diagnostic-draft',
    appliesTo: {
      roles: [BUILTIN_AGENT_ROLE.SUPPORT, BUILTIN_AGENT_ROLE.ASSISTANT, BUILTIN_AGENT_ROLE.PERSONAL_ASSISTANT]
    },
    match: {
      when: (ctx) =>
        ctx.toolName === 'mcp__app__prepare_diagnostic_report' ||
        ctx.toolName === 'mcp__assistant__prepare_diagnostic_report'
          ? {}
          : null
    },
    headless: {
      predicate: 'either',
      reason:
        'Headless channel or scheduled turns cannot present a diagnostic report for user review. Ask the user to open the feedback entry in Cherry Studio instead.'
    }
  }
]
