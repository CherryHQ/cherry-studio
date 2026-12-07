import type { LocalAcpSessionMessage, LocalAgentPlan } from '@shared/ai/localAgent'
import type { CherryMessagePart } from '@shared/data/types/message'

const HIDDEN_PART_TYPES = new Set([
  'step-start',
  'source-url',
  'source-document',
  'data-citation',
  'data-agent-task-event',
  'data-knowledge-scope',
  'data-handoff',
  'data-clear'
])

export function isVisibleAgentPlan(plan: LocalAgentPlan | undefined): boolean {
  if (!plan || plan.removed) return false
  return Boolean(plan.entries?.length || plan.markdown?.content.trim())
}

export function isVisibleSessionMessage(message: LocalAcpSessionMessage | undefined): boolean {
  return Boolean(message?.content?.length)
}

export function isTimelineMarkerPart(part: CherryMessagePart): boolean {
  return part.type === 'data-compaction-anchor' && part.data.phase !== 'in-loop'
}

export function isHiddenPart(part: CherryMessagePart): boolean {
  if (part.type === 'data-agent-plan') return !isVisibleAgentPlan(part.data)
  if (part.type === 'data-acp-session-message') return !isVisibleSessionMessage(part.data)
  return HIDDEN_PART_TYPES.has(part.type)
}
