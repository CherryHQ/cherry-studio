import type { AgentType } from '@shared/data/api/schemas/agents'
import { getLocalAgentPreset } from '@shared/data/presets/localAgents'

import type { CompactionSummaryCapability } from './compaction'
import type { PromptSuggestionCapability } from './promptSuggestion'

export const BUILTIN_AGENT_COMPACTION_SUMMARIES = {
  'claude-code': 'available',
  'pi-durable': 'available'
} satisfies Record<Exclude<AgentType, 'local'>, CompactionSummaryCapability>

export const BUILTIN_AGENT_PROMPT_SUGGESTIONS = {
  'claude-code': { source: 'sdk' },
  'pi-durable': { source: 'sdk' }
} satisfies Record<Exclude<AgentType, 'local'>, PromptSuggestionCapability>

export const CUSTOM_ACP_PROMPT_SUGGESTION: PromptSuggestionCapability = {
  source: 'unavailable',
  reason: 'Custom ACP executables do not declare a native prompt suggestion method'
}

export function resolveAgentPromptSuggestionCapability(
  agentType: AgentType | undefined,
  presetId?: string
): PromptSuggestionCapability {
  if (agentType === 'local') {
    return getLocalAgentPreset(presetId)?.promptSuggestion ?? CUSTOM_ACP_PROMPT_SUGGESTION
  }
  if (agentType) return BUILTIN_AGENT_PROMPT_SUGGESTIONS[agentType]
  return { source: 'unavailable', reason: 'Unknown agent runtime' }
}

export type AgentSessionRuntimeControls = {
  generation: string
  rewindFiles?: true
  compact: boolean
  compactWithInstructions?: true
  compactionSummary: CompactionSummaryCapability
  promptSuggestion: PromptSuggestionCapability
  durableFollowUp: boolean
  pendingSteerIds?: readonly string[]
  delivery?: { inputId: string; status: 'accepted' | 'queued' | 'unknown' }
}

export const AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY = (sessionId: string) =>
  `agent.session.runtime_controls.${sessionId}` as const
