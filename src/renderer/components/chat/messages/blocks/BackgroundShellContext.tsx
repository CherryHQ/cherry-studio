import { isToolUIPart } from 'ai'
import { createContext, type ReactNode, use, useMemo } from 'react'

import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import { useProjectedToolParts } from '@renderer/hooks/agent/useAgentToolParts'
import { messagePartsAt, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { ProjectionTarget } from '@shared/ai/messageProjection'
import type { CherryMessagePart } from '@shared/data/types/message'

import { useOptionalMessageListGenerating } from '../MessageListProvider'
import { readCachedCherryCallMeta } from '../tools/model/cherryMetaCache'

export const BackgroundActivityContext = createContext(false)

const empty = new Set<string>()
export const BackgroundShellContext = createContext<ReadonlySet<string>>(empty)

function SelectedBackgroundActivity({ children }: { children: ReactNode }) {
  const generating = useOptionalMessageListGenerating()
  return <BackgroundActivityContext value={!generating}>{children}</BackgroundActivityContext>
}

export function BackgroundActivity({ toolCallId, children }: { toolCallId?: string; children: ReactNode }) {
  const first = use(BackgroundShellContext).values().next().value
  return first === toolCallId ? <SelectedBackgroundActivity>{children}</SelectedBackgroundActivity> : children
}

export function BackgroundShellProvider({
  sessionId,
  rows,
  messageIds,
  target,
  children
}: {
  sessionId: string
  rows: MessagePartRows
  messageIds: readonly string[]
  target?: ProjectionTarget
  children: ReactNode
}) {
  const tasks = useAgentSessionBackgroundTasks(sessionId)
  const candidates = useMemo(
    () => new Set(tasks.flatMap((task) => (task.type === 'local_bash' && task.toolCallId ? [task.toolCallId] : []))),
    [tasks]
  )
  const matches = useMemo(
    () => (part: CherryMessagePart) => {
      if (!isToolUIPart(part) || !candidates.has(part.toolCallId)) return false
      const canonical = readCachedCherryCallMeta(part)?.canonicalTool
      return canonical ? canonical.kind === 'shell' : part.type === 'tool-Bash'
    },
    [candidates]
  )
  const projected = useProjectedToolParts(candidates.size ? target : undefined, rows, matches)
  // Keep unmatched work in the footer until its original row has actually arrived.
  const linked = useMemo(() => {
    if (!candidates.size) return empty
    const ids = new Set<string>()
    for (const id of messageIds) {
      for (const part of messagePartsAt(projected, id) ?? []) {
        if (matches(part) && isToolUIPart(part)) ids.add(part.toolCallId)
      }
      if (ids.size === candidates.size) break
    }
    return ids
  }, [candidates, messageIds, projected, matches])
  return <BackgroundShellContext value={linked}>{children}</BackgroundShellContext>
}
