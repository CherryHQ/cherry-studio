import type { AgentType } from '@shared/data/api/schemas/agents'

import type { CompactionSummaryCapability } from './compaction'

export const BUILTIN_AGENT_COMPACTION_SUMMARIES = {
  'claude-code': 'available',
  pi: 'available',
  'pi-durable': 'available'
} satisfies Record<Exclude<AgentType, 'local'>, CompactionSummaryCapability>

export type AgentSessionRuntimeControls = {
  generation: string
  compact: boolean
  compactWithInstructions?: true
  compactionSummary: CompactionSummaryCapability
  durableFollowUp: boolean
  pendingSteerIds?: readonly string[]
  delivery?: { inputId: string; status: 'accepted' | 'queued' | 'unknown' }
}

export const AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY = (sessionId: string) =>
  `agent.session.runtime_controls.${sessionId}` as const
