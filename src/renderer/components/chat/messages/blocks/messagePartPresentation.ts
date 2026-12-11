import type { LocalAgentPlan } from '@shared/ai/localAgent'
import type { CherryMessagePart } from '@shared/data/types/message'

const HIDDEN_PART_TYPES = new Set([
  'step-start',
  'source-url',
  'source-document',
  'data-citation',
  'data-agent-task-event',
  'data-knowledge-scope',
  'data-clear'
])

export function isVisibleAgentPlan(plan: LocalAgentPlan | undefined): boolean {
  if (!plan || plan.removed) return false
  return Boolean(plan.entries?.length || plan.markdown?.content.trim())
}

export function isTimelineMarkerPart(part: CherryMessagePart): boolean {
  return part.type === 'data-compaction-anchor' && part.data.phase !== 'in-loop'
}

export function isHiddenPart(part: CherryMessagePart): boolean {
  const meta = 'providerMetadata' in part ? part.providerMetadata : undefined
  const cherry =
    meta && typeof meta === 'object' && 'cherry' in meta
      ? (meta as { cherry?: { hidden?: boolean } }).cherry
      : undefined
  if (cherry?.hidden === true) return true
  if (part.type === 'file' && !part.url) return true
  if (part.type === 'data-agent-plan') return !isVisibleAgentPlan(part.data)
  return HIDDEN_PART_TYPES.has(part.type)
}
