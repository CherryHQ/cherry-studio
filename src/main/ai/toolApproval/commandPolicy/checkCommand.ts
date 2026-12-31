import { t } from '@main/i18n'
import type { AgentPermissionMode } from '@shared/data/api/schemas/agents'
import type { CommandApprovalDetails } from '@shared/data/types/uiParts'

import type { CommandDialect } from './commandParser'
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
  /** Equal for two checks only when policy revision, dialect, cwd, role and permission mode match. */
  context: string
}

const MAX_CACHED_DECISIONS = 128
const decisions = new Map<string, Promise<CommandPolicyDecision>>()

/** Runtimes check one call several times (hook, permission callback, re-check after approval). */
function evaluate(input: CommandCheckInput): Promise<CommandPolicyDecision> {
  const { command, dialect, builtinRole, cwd, workspacePath, agentDataPath } = input
  const key = JSON.stringify([
    ...[command, dialect, builtinRole ?? null],
    ...[cwd ?? null, workspacePath ?? null, agentDataPath ?? null]
  ])
  const cached = decisions.get(key)
  if (cached) return cached
  const pending = evaluateCommandPolicy({ command, dialect, builtinRole, cwd, workspacePath, agentDataPath }).then(
    async (decision) => {
      // A configuration failure has no rule hit; let the next call retry loading the parser.
      // A move or overwrite is checked again each time, because a path may since lead elsewhere.
      if (decision.dependsOnFiles || (decision.effect === 'deny' && decision.hits.length === 0)) decisions.delete(key)
      if (
        decision.effect === 'ask' &&
        decision.hits.length === 1 &&
        decision.hits[0].ruleId === 'home-path' &&
        (await isReadOnlyCommand(command, dialect))
      ) {
        return { effect: 'allow' as const, revision: decision.revision, hits: [] }
      }
      return decision
    }
  )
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
    evidence: {
      ...(input.cwd ? { cwd: input.cwd } : {}),
      revision: decision.revision,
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
      input.permissionMode ?? null
    ])
  }
}

/** Reason for rejecting an approval whose command context changed while it was pending. */
export function commandContextChangedReason(): string {
  return t('command_approval.context_changed')
}
