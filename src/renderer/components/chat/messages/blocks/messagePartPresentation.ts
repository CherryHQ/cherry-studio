import { getToolName, isToolUIPart } from 'ai'

import type { LocalAgentPlan } from '@shared/ai/localAgent'
import type { CherryMessagePart } from '@shared/data/types/message'

import { readCachedCherryCallMeta } from '../tools/model/cherryMetaCache'
import { projectToolCall } from '../tools/model/projectToolCall'

const HIDDEN_PART_TYPES = new Set([
  'step-start',
  'source-url',
  'source-document',
  'data-citation',
  'data-agent-task-event',
  'data-knowledge-scope',
  'data-clear'
])

const HIDDEN_TASK_PLAN_TOOL_NAMES = new Set(['TodoWrite', 'todo_write', 'TaskCreate', 'TaskUpdate', 'TaskList'])

function isTaskPlanToolPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part)) return false
  const canonical = readCachedCherryCallMeta(part)?.canonicalTool
  const isTaskGet = canonical
    ? canonical.kind === 'task_control' && canonical.action === 'get'
    : getToolName(part) === 'TaskGet'
  if (isTaskGet) return part.state !== 'output-available' || Boolean(part.preliminary)
  if (canonical) {
    if (canonical.kind === 'todo_write') return true
    return (
      canonical.kind === 'task_control' &&
      (canonical.action === 'create' || canonical.action === 'update' || canonical.action === 'list')
    )
  }
  return HIDDEN_TASK_PLAN_TOOL_NAMES.has(getToolName(part))
}

function isHiddenTaskPlanToolPart(part: CherryMessagePart): boolean {
  if (!isTaskPlanToolPart(part)) return false
  const phase = projectToolCall(part, 'task-plan-visibility')?.execution.phase
  return phase !== 'awaiting-approval' && phase !== 'error' && phase !== 'denied'
}

export function isVisibleAgentPlan(plan: LocalAgentPlan | undefined): boolean {
  if (!plan || plan.removed) return false
  return Boolean(plan.markdown?.content.trim())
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
  if (part.type === 'data-agent-plan') return !isVisibleAgentPlan(part.data)
  if (isHiddenTaskPlanToolPart(part)) return true
  return HIDDEN_PART_TYPES.has(part.type)
}
