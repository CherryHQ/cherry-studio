import type { HookCallback, HookEvent, HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk'

import { PromptBuilder } from '@main/ai/agents/prompt/promptContext'

/**
 * Per-connection identity delivery; SessionStart also runs after native context compaction.
 *
 * `includeUserProfile: false` withholds the `USER.md` snapshot section for
 * channel-linked sessions whose inherited profile is not yet confirmed on
 * desktop (#25615) — see `shouldSuppressInheritedUserProfile`.
 */
export function createClaudeCodeIdentityHooks(
  agentDataPath: string,
  options: { includeUserProfile?: boolean } = {}
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  const builder = new PromptBuilder()
  let delivered: string | undefined
  const refresh: HookCallback = async (input, _toolUseId, { signal }) => {
    if (input.hook_event_name !== 'SessionStart' && input.hook_event_name !== 'UserPromptSubmit') return {}
    if (input.agent_id || signal.aborted) return {}
    const snapshot = await builder.buildMemoriesSection(agentDataPath, {
      includeUserProfile: options.includeUserProfile
    })
    if (signal.aborted) return {}
    if (input.hook_event_name === 'UserPromptSubmit' && snapshot === delivered) return {}
    delivered = snapshot
    return { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: snapshot } }
  }
  return {
    SessionStart: [{ hooks: [refresh] }],
    UserPromptSubmit: [{ hooks: [refresh] }]
  }
}
