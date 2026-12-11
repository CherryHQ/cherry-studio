import { createContext, type ReactNode, use, useMemo } from 'react'

import { useProjectedToolParts } from '@renderer/hooks/agent/useAgentToolParts'
import { messagePartsAt, type MessagePartRows, PartOverrides } from '@renderer/utils/message/messagePartRows'
import type { ProjectionTarget } from '@shared/ai/messageProjection'
import type { CherryMessagePart } from '@shared/data/types/message'

import type { ToolStatus } from '../tools/shared/GenericTools'

const isTaskEvent = (part: CherryMessagePart) => part.type === 'data-agent-task-event'
type TaskEvent = Extract<CherryMessagePart, { type: 'data-agent-task-event' }>
type TaskStatusLookup = (toolCallId?: string, toolStatus?: ToolStatus) => ToolStatus | undefined

export type SubagentLinkTarget = { toolCallId: string; title?: string }
export type SubagentLinkLookup = (sessionId?: string) => SubagentLinkTarget | undefined

interface SubagentLedger {
  lookupStatus: TaskStatusLookup
  lookupLink: SubagentLinkLookup
}

export const SubagentStatusContext = createContext<TaskStatusLookup>(() => undefined)
export const SubagentLinkContext = createContext<SubagentLinkLookup>(() => undefined)

export function useSubagentLink(sessionId?: string): SubagentLinkTarget | undefined {
  const lookup = use(SubagentLinkContext)
  return sessionId ? lookup(sessionId) : undefined
}

function buildSubagentLedger(
  rows: readonly (string | TaskEvent[])[],
  live?: ReadonlyMap<string, CherryMessagePart[]>
): SubagentLedger {
  const taskIds = new Map<string, string>()
  const statuses = new Map<string, NonNullable<TaskEvent['data']['status']>>()
  const linksBySessionId = new Map<string, SubagentLinkTarget>()

  for (const row of rows) {
    const parts = typeof row === 'string' ? live?.get(row) : row
    if (!parts) continue
    for (const part of parts) {
      if (!isTaskEvent(part)) continue
      const { toolUseId, taskId, status, title, description } = part.data
      if (toolUseId && !taskIds.has(toolUseId)) taskIds.set(toolUseId, taskId)
      if (toolUseId && taskId && !linksBySessionId.has(taskId)) {
        linksBySessionId.set(taskId, {
          toolCallId: toolUseId,
          title: title?.trim() || description?.trim() || undefined
        })
      }
      if (status) statuses.set(taskId, status)
    }
  }

  const lookupStatus: TaskStatusLookup = (toolCallId, toolStatus) => {
    const taskId = toolCallId && taskIds.get(toolCallId)
    if (!taskId) return undefined
    switch (statuses.get(taskId)) {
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
  const selected = useProjectedToolParts(target, rows, isTaskEvent)
  // Preserve row order across steer. A live row can gain its first event after this baseline.
  const eventRows = useMemo(() => {
    let ordered: (string | TaskEvent[])[] | undefined
    return () => {
      if (ordered) return ordered
      ordered = []
      for (const id of messageIds) {
        if (rows instanceof PartOverrides && rows.replacements.has(id)) ordered.push(id)
        else {
          const events = messagePartsAt(rows, id)?.filter(isTaskEvent)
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
