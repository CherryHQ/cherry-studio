import { agentChannelService } from '@data/services/AgentChannelService'
import { agentService } from '@data/services/AgentService'
import type { AgentConfiguration } from '@shared/data/types/agent'

/**
 * Revalidate a recorded deferred-inheritance source (#25615) against current
 * database state before desktop bootstrap presents its profile or names it
 * as a write-back target: the source was eligible at creation, but it may
 * since have been trashed/deleted (`getAgent` excludes trashed Agents),
 * gained a built-in role, or become channel-linked — in which case its
 * `USER.md` may have been written from external participants' answers and
 * must no longer be trusted. Fail closed on any lookup error.
 */
export function isSharedUserProfileSourceEligible(sourceAgentId: string): boolean {
  try {
    const source = agentService.getAgent(sourceAgentId)
    if (!source || source.configuration?.builtin_role) return false
    return !agentChannelService.listChannelLinkedAgentIds().includes(sourceAgentId)
  } catch {
    return false
  }
}

export interface SharedUserProfilePolicyFact {
  sourceAgentId: string
  sourceEligible: boolean
  recipientChannelBound: boolean
}

/**
 * The inherited-profile policy a recipient Agent's prompt depends on, as a
 * connection-rebuild fact (#25615): prompt construction reads the recorded
 * source's eligibility and the recipient's channel binding, so both must be
 * part of the Claude/Pi rebuild signatures — otherwise a warm connection
 * keeps presenting (or naming) a source that was trashed or channel-linked
 * after the connection was built. Returns `null` when no recorded source is
 * awaiting confirmation, so Agents without one never pay for the check.
 */
export function sharedUserProfilePolicyFact(
  config: AgentConfiguration | undefined,
  recipientChannelBound: boolean
): SharedUserProfilePolicyFact | null {
  const sourceAgentId = config?.shared_user_profile_source_agent_id
  if (!sourceAgentId || config?.bootstrap_completed === true || config?.bootstrap_disabled === true) return null
  return {
    sourceAgentId,
    sourceEligible: isSharedUserProfileSourceEligible(sourceAgentId),
    recipientChannelBound
  }
}

/**
 * Whether the config carries an unconfirmed recorded inheritance source. An
 * explicit bootstrap opt-out (`bootstrap_disabled`) settles onboarding like
 * completion for this purpose: no confirmation block runs, so there is no
 * unconfirmed inherited profile to present, withhold, or rebuild for.
 */
export function hasUnconfirmedSharedUserProfileSource(config: AgentConfiguration | undefined): boolean {
  return (
    Boolean(config?.shared_user_profile_source_agent_id) &&
    config?.bootstrap_completed !== true &&
    config?.bootstrap_disabled !== true
  )
}
