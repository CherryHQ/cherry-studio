import { t } from '@main/i18n'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { CommandApprovalDetails } from '@shared/data/types/uiParts'

import type { CommandDialect } from './commandParser'
import type { FileTasksCall, FileTasksContext } from './fileTasks'
import { commandRuleLabel, type CommandPolicyDecision, evaluateCommandPolicy } from './policyEvaluator'
import { isReadOnlyCommand } from './readOnlyCommand'

export interface CommandCheckInput {
  command: string
  dialect: CommandDialect
  /** The directory the shell starts in, shown on the approval card. */
  cwd?: string
  /** The session workspace that moves and overwrites may stay in; defaults to `cwd`. */
  workspacePath?: string
  /** The Agent's own data directory, whose files it may overwrite. */
  agentDataPath?: string
  builtinRole?: string
  /** Lets the calls of the `cherry-file-tasks` script be told apart; without it each of them asks. */
  fileTasks?: FileTasksContext
  permissionMode: AgentPermissionMode | undefined
}

export interface CommandCheck {
  /**
   * `deny` blocks in every permission mode. `ask` requires a person for this one invocation and
   * only occurs in `auto`. `allow` means the policy adds no requirement; the mode's own rules apply.
   */
  effect: 'allow' | 'ask' | 'deny'
  /** Localized policy reason, present whenever a rule matched or analysis was incomplete. */
  reason?: string
  /** Approval-card evidence; the caller adds the reason that actually caused the prompt. */
  evidence: Omit<CommandApprovalDetails, 'reason'>
  /** Equal for two checks only when policy revision, dialect, cwd, role, permission mode and summary match. */
  context: string
  /**
   * Set when the command names the script of the `cherry-file-tasks` skill. `report` and `change` are one direct call
   * of the unchanged script on the bundled Bun, whose output never holds file contents.
   */
  fileTasksCall?: FileTasksCall['kind']
}

const MAX_CACHED_DECISIONS = 128
/** These rules concern where a command reads or which script it names, so reading alone needs no approval. */
const READ_ONLY_EXEMPT_RULES = new Set(['home-path', 'file-tasks', 'file-tasks-unseen-plan'])
const decisions = new Map<string, Promise<CommandPolicyDecision>>()

/** Runtimes check one call several times (hook, permission callback, re-check after approval). */
function evaluate(input: CommandCheckInput): Promise<CommandPolicyDecision> {
  const { command, dialect, builtinRole, cwd, workspacePath, agentDataPath, fileTasks } = input
  const key = JSON.stringify([
    ...[command, dialect, builtinRole ?? null],
    ...[cwd ?? null, workspacePath ?? null, agentDataPath ?? null, fileTasks ?? null]
  ])
  const cached = decisions.get(key)
  if (cached) return cached
  const policyInput = { command, dialect, builtinRole, cwd, workspacePath, agentDataPath, fileTasks }
  const pending = evaluateCommandPolicy(policyInput).then(async (decision) => {
    // A configuration failure has no rule hit; let the next call retry loading the parser.
    // Decisions about files are checked again each time: a path may lead elsewhere, a stored plan may change.
    if (decision.dependsOnFiles || (decision.effect === 'deny' && decision.hits.length === 0)) decisions.delete(key)
    if (
      decision.effect !== 'allow' &&
      decision.hits.length > 0 &&
      decision.hits.every(({ ruleId }) => READ_ONLY_EXEMPT_RULES.has(ruleId)) &&
      (await isReadOnlyCommand(command, dialect))
    ) {
      return { effect: 'allow' as const, revision: decision.revision, hits: [] }
    }
    return decision
  })
  decisions.set(key, pending)
  if (decisions.size > MAX_CACHED_DECISIONS) decisions.delete(decisions.keys().next().value!)
  return pending
}

/** The only entry point for shell command consent: parse, match the bundled policy, apply the mode. */
export async function checkCommand(input: CommandCheckInput): Promise<CommandCheck> {
  const decision = await evaluate(input)
  return {
    effect: decision.effect === 'ask' && input.permissionMode !== 'auto' ? 'allow' : decision.effect,
    ...(decision.reason ? { reason: decision.reason } : {}),
    ...(decision.fileTasksCall ? { fileTasksCall: decision.fileTasksCall } : {}),
    evidence: {
      ...(input.cwd ? { cwd: input.cwd } : {}),
      revision: decision.revision,
      ...(decision.summary ? { summary: decision.summary } : {}),
      rules: decision.hits.map(({ ruleId, reasonCode, evidence }) => ({
        ruleId,
        reasonCode,
        evidence,
        label: commandRuleLabel(reasonCode)
      }))
    },
    context: JSON.stringify([
      decision.revision,
      input.dialect,
      input.cwd ?? null,
      input.builtinRole ?? null,
      input.permissionMode ?? null,
      decision.summary ?? null
    ])
  }
}

/** Reason for rejecting an approval whose command context changed while it was pending. */
export function commandContextChangedReason(): string {
  return t('command_approval.context_changed')
}
