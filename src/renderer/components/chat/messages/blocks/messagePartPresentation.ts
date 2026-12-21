import { getToolName, isToolUIPart } from 'ai'

import { isValidVoiceTranscript } from '@renderer/components/voice/VoiceTranscriptCard'
import type { LocalAgentPlan } from '@shared/ai/localAgent'
import type { CherryMessagePart } from '@shared/data/types/message'
import {
  isStaticHiddenPart,
  isTimelineMarkerPart as isSharedTimelineMarkerPart,
  readCherryMeta
} from '@shared/data/types/uiParts'

import { readCachedCherryCallMeta } from '../tools/model/cherryMetaCache'
import { projectToolCall } from '../tools/model/projectToolCall'

const HIDDEN_TASK_PLAN_TOOL_NAMES = new Set([
  'TodoWrite',
  'todo_write',
  'TaskCreate',
  'TaskUpdate',
  'TaskList',
  'TaskGet'
])

function isTaskPlanToolPart(part: CherryMessagePart): boolean {
  if (!isToolUIPart(part)) return false
  const canonical = readCachedCherryCallMeta(part)?.canonicalTool
  if (canonical) {
    if (canonical.kind === 'todo_write') return true
    if (canonical.kind === 'task_control') {
      return (
        canonical.action === 'create' ||
        canonical.action === 'update' ||
        canonical.action === 'list' ||
        canonical.action === 'get'
      )
    }
    return false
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

export function isVoiceTranscriptTextPart(part: CherryMessagePart): boolean {
  if (part.type !== 'text') return false
  const transcript = readCherryMeta(part)?.voiceTranscript
  return Boolean(transcript && isValidVoiceTranscript(part.text, transcript))
}

export function isTimelineMarkerPart(part: CherryMessagePart): boolean {
  return isSharedTimelineMarkerPart(part) || isVoiceTranscriptTextPart(part)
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
  return isStaticHiddenPart(part)
}
