import { isToolUIPart } from 'ai'
import { createContext, type ReactNode, use, useMemo } from 'react'

import { extractSubagentAvatarIdentity } from '@renderer/components/Avatar/SubagentAvatar'
import { useProjectedToolParts } from '@renderer/hooks/agent/useAgentToolParts'
import { messagePartsAt, type MessagePartRows, PartOverrides } from '@renderer/utils/message/messagePartRows'
import type { ProjectionTarget } from '@shared/ai/messageProjection'
import type { CherryMessagePart } from '@shared/data/types/message'
import { isPlainRecord } from '@shared/utils/type'

import { readCachedCherryCallMeta } from '../tools/model/cherryMetaCache'
import type { ToolStatus } from '../tools/shared/GenericTools'
import {
  collectSubagentIdentifiersFromPart,
  isSubagentCanonicalTool,
  parseSubagentControlStateMap
} from '../tools/toolResponse'

const isTaskEvent = (part: CherryMessagePart): part is Extract<CherryMessagePart, { type: 'data-agent-task-event' }> =>
  part.type === 'data-agent-task-event'
type TaskEvent = Extract<CherryMessagePart, { type: 'data-agent-task-event' }>
type LifecycleStatus = NonNullable<TaskEvent['data']['status']>
type TaskStatusLookup = (toolCallId?: string, toolStatus?: ToolStatus) => ToolStatus | undefined
export type SubagentLinkTarget = { toolCallId: string; title?: string; agentId?: string; role?: string }
export type SubagentLinkLookup = (sessionId?: string) => SubagentLinkTarget | undefined

interface SubagentLedger {
  lookupStatus: TaskStatusLookup
  lookupLink: SubagentLinkLookup
}

function getSubagentRawToolName(part: { type: string; toolName?: unknown }): string {
  if (part.type === 'dynamic-tool') {
    return typeof part.toolName === 'string' ? part.toolName.trim() : ''
  }
  return part.type.startsWith('tool-') ? part.type.slice(5).trim() : ''
}

function isSubagentLifecyclePart(part: CherryMessagePart): boolean {
  if (typeof part !== 'object' || part === null) return false
  // Read `part.type` once: historical non-tool parts track getter reads in projection perf tests.
  const partType = part.type
  if (partType === 'data-agent-task-event') return true
  if (partType !== 'dynamic-tool' && !partType.startsWith('tool-')) return false
  const canonical = readCachedCherryCallMeta(part as { callProviderMetadata?: unknown })?.canonicalTool
  if (canonical?.kind === 'subagent_control') return true
  if (isSubagentCanonicalTool(canonical)) return true
  const rawName =
    partType === 'dynamic-tool'
      ? 'toolName' in part && typeof part.toolName === 'string'
        ? part.toolName
        : ''
      : partType.slice(5)
  const trimmedName = rawName.trim()
  return trimmedName === 'Agent' || trimmedName === 'Task'
}

function didSubagentStopTakeEffect(output: unknown): boolean {
  if (!isPlainRecord(output)) return true
  if (output.isError === true) return false
  if (output.stopped === false) return false
  if (isPlainRecord(output.details) && output.details.stopped === false) return false
  return true
}

export const SubagentStatusContext = createContext<TaskStatusLookup>(() => undefined)
export const SubagentLinkContext = createContext<SubagentLinkLookup>(() => undefined)

export function useSubagentLink(sessionId?: string): SubagentLinkTarget | undefined {
  const lookup = use(SubagentLinkContext)
  return sessionId ? lookup(sessionId) : undefined
}

function buildSubagentLedger(
  rows: readonly (string | CherryMessagePart[])[],
  live?: ReadonlyMap<string, CherryMessagePart[]>
): SubagentLedger {
  const candidateIdsByCallId = new Map<string, Set<string>>()
  const statuses = new Map<string, { status: LifecycleStatus; seq: number }>()
  const spawnTargetByCallId = new Map<string, SubagentLinkTarget>()
  const linksBySessionId = new Map<string, SubagentLinkTarget>()
  const taskEvents: TaskEvent[] = []
  let seq = 0

  const addCandidateId = (toolCallId: string | undefined, id: string | undefined) => {
    if (!toolCallId || !id) return
    let set = candidateIdsByCallId.get(toolCallId)
    if (!set) {
      set = new Set<string>()
      candidateIdsByCallId.set(toolCallId, set)
    }
    set.add(id)
  }

  const recordStatus = (id: string | undefined, status: LifecycleStatus) => {
    if (!id) return
    seq += 1
    statuses.set(id, { status, seq })
  }

  for (const row of rows) {
    const parts = typeof row === 'string' ? live?.get(row) : row
    if (!parts) continue
    for (const part of parts) {
      if (isTaskEvent(part)) {
        taskEvents.push(part)
        const { toolUseId, taskId, status } = part.data
        addCandidateId(toolUseId, taskId)
        if (status) recordStatus(taskId, status)
        continue
      }
      if (!isToolUIPart(part)) continue
      const toolCallId = typeof part.toolCallId === 'string' ? part.toolCallId : undefined
      const canonical = readCachedCherryCallMeta(part)?.canonicalTool
      const identifiers = collectSubagentIdentifiersFromPart(part)

      for (const id of identifiers) {
        addCandidateId(toolCallId, id)
      }

      if (canonical?.kind !== 'subagent_control') {
        const rawName = getSubagentRawToolName(part)
        if (isSubagentCanonicalTool(canonical) || rawName === 'Agent' || rawName === 'Task') {
          const isResumeCall =
            'input' in part &&
            isPlainRecord(part.input) &&
            typeof part.input.resume === 'string' &&
            part.input.resume.trim().length > 0
          const title =
            canonical?.kind === 'subagent'
              ? canonical.title?.trim() || canonical.description?.trim() || undefined
              : undefined
          const { agentId, role } = extractSubagentAvatarIdentity('input' in part ? part.input : undefined, canonical)
          const target = toolCallId
            ? { toolCallId, title, ...(agentId ? { agentId } : {}), ...(role ? { role } : {}) }
            : undefined
          if (!isResumeCall && toolCallId && target) spawnTargetByCallId.set(toolCallId, target)
          if (!isResumeCall) {
            for (const id of identifiers) {
              if (target && !linksBySessionId.has(id)) linksBySessionId.set(id, target)
            }
          }
        }
        continue
      }
      if (part.state === 'output-error' || canonical.status === 'failed') continue

      const isTerminal = part.state === 'output-available' || part.state === 'output-denied'
      const targetIds = (canonical.targetIds ?? []).filter((id) => id.trim())

      switch (canonical.action) {
        case 'wait': {
          if (!isTerminal) {
            for (const targetId of targetIds) recordStatus(targetId, 'in_progress')
          }
          const stateMap = parseSubagentControlStateMap(
            ('output' in part ? part.output : undefined) ?? canonical.output
          )
          for (const [agentId, entry] of stateMap) {
            recordStatus(agentId, entry.status)
          }
          break
        }
        case 'stop':
        case 'interrupt': {
          const isPreliminary = 'preliminary' in part && part.preliminary === true
          if (part.state === 'output-available' && !isPreliminary) {
            const output = ('output' in part ? part.output : undefined) ?? canonical.output
            if (didSubagentStopTakeEffect(output)) {
              for (const targetId of targetIds) recordStatus(targetId, 'stopped')
            }
          }
          break
        }
        case 'resume':
        case 'message': {
          if (!isTerminal) {
            for (const targetId of targetIds) recordStatus(targetId, 'in_progress')
          }
          break
        }
      }
    }
  }

  for (const event of taskEvents) {
    const { toolUseId, taskId } = event.data
    if (!toolUseId || !taskId) continue
    const spawnTarget = spawnTargetByCallId.get(toolUseId)
    if (!spawnTarget) continue
    const title = spawnTarget.title || event.data.title?.trim() || event.data.description?.trim() || undefined
    const existing = linksBySessionId.get(taskId)
    if (existing?.toolCallId === spawnTarget.toolCallId && existing.title === title) continue
    linksBySessionId.set(taskId, {
      ...(existing?.toolCallId === spawnTarget.toolCallId ? existing : {}),
      ...spawnTarget,
      ...(title && { title })
    })
  }

  const lookupStatus: TaskStatusLookup = (toolCallId, toolStatus) => {
    if (!toolCallId) return undefined
    const candidates = new Set<string>(candidateIdsByCallId.get(toolCallId))
    candidates.add(toolCallId)

    let latest: { status: LifecycleStatus; seq: number } | undefined
    for (const candidate of candidates) {
      const entry = statuses.get(candidate)
      if (entry && (!latest || entry.seq > latest.seq)) latest = entry
    }
    if (!latest) return undefined

    switch (latest.status) {
      case 'pending':
      case 'in_progress':
        return toolStatus === 'cancelled' ? 'cancelled' : 'invoking'
      case 'completed':
        return 'done'
      case 'stopped':
        return 'cancelled'
      case 'error':
        return 'error'
      default:
        return undefined
    }
  }

  const lookupLink: SubagentLinkLookup = (sessionId) => (sessionId ? linksBySessionId.get(sessionId) : undefined)

  return { lookupStatus, lookupLink }
}

function useSubagentLedger(
  messageIds: readonly string[],
  rows: MessagePartRows,
  target?: ProjectionTarget
): SubagentLedger {
  const selected = useProjectedToolParts(target, rows, isSubagentLifecyclePart)
  // Preserve row order across steer. A live row can gain its first event after this baseline.
  const eventRows = useMemo(() => {
    let ordered: (string | CherryMessagePart[])[] | undefined
    return () => {
      if (ordered) return ordered
      ordered = []
      for (const id of messageIds) {
        if (rows instanceof PartOverrides && rows.replacements.has(id)) ordered.push(id)
        else {
          const events = messagePartsAt(rows, id)?.filter(isSubagentLifecyclePart)
          if (events?.length) ordered.push(events)
        }
      }
      return ordered
    }
  }, [messageIds, rows])
  return useMemo(() => {
    let ledger: SubagentLedger | undefined
    const getLedger = () => {
      if (!ledger) {
        const live = selected instanceof PartOverrides ? selected.replacements : undefined
        ledger = buildSubagentLedger(eventRows(), live)
      }
      return ledger
    }
    return {
      lookupStatus: (id, status) => getLedger().lookupStatus(id, status),
      lookupLink: (sessionId) => getLedger().lookupLink(sessionId)
    }
  }, [eventRows, selected])
}

export function SubagentStatusProvider({
  messageIds,
  rows,
  target,
  children
}: {
  messageIds: readonly string[]
  rows: MessagePartRows
  target?: ProjectionTarget
  children: ReactNode
}) {
  const { lookupStatus, lookupLink } = useSubagentLedger(messageIds, rows, target)
  return (
    <SubagentStatusContext value={lookupStatus}>
      <SubagentLinkContext value={lookupLink}>{children}</SubagentLinkContext>
    </SubagentStatusContext>
  )
}
