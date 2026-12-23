import { isToolUIPart } from 'ai'
import { createContext, type ReactNode, use, useCallback, useMemo, useState } from 'react'

import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import { useProjectedToolParts } from '@renderer/hooks/agent/useAgentToolParts'
import { messagePartsAt, type MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { ProjectionTarget } from '@shared/ai/messageProjection'
import type { CherryMessagePart } from '@shared/data/types/message'

import { useOptionalMessageListGenerating } from '../MessageListProvider'
import { readCachedCherryCallMeta } from '../tools/model/cherryMetaCache'
import { PlaceholderShimmerText } from './PlaceholderShimmerText'

const empty = new Set<string>()
export const BackgroundShellContext = createContext<ReadonlySet<string>>(empty)
const VisibleShellContext = createContext<string | undefined>(undefined)
const TrackShellContext = createContext<(id: string, visible: boolean) => void>(() => {})

export function BackgroundActivityProvider({ children }: { children: ReactNode }) {
  const linked = use(BackgroundShellContext)
  const [visible, setVisible] = useState(empty)
  const track = useCallback((id: string, shown: boolean) => {
    setVisible((current) => {
      if (current.has(id) === shown) return current
      const next = new Set(current)
      if (shown) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])
  const owner = Array.from(linked).find((id) => visible.has(id))
  return (
    <TrackShellContext value={track}>
      <VisibleShellContext value={owner}>{children}</VisibleShellContext>
    </TrackShellContext>
  )
}

function ActiveLabel({ children }: { children: ReactNode }) {
  return useOptionalMessageListGenerating() ? children : <PlaceholderShimmerText>{children}</PlaceholderShimmerText>
}

export function BackgroundLabel({ id, children }: { id: string; children: ReactNode }) {
  const track = use(TrackShellContext)
  const active = use(VisibleShellContext) === id
  const observe = useCallback(
    (node: HTMLSpanElement | null) => {
      if (!node) return
      const observer =
        typeof IntersectionObserver === 'undefined'
          ? null
          : new IntersectionObserver((entries) => {
              const latest = entries.at(-1)
              if (latest && node.isConnected) track(id, latest.isIntersecting)
            })
      if (observer) observer.observe(node)
      else track(id, true)
      return () => {
        observer?.disconnect()
        track(id, false)
      }
    },
    [id, track]
  )
  return (
    <span ref={observe} className="shrink-0 text-xs">
      {active ? <ActiveLabel>{children}</ActiveLabel> : children}
    </span>
  )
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
  return (
    <BackgroundShellContext value={linked}>
      <BackgroundActivityProvider>{children}</BackgroundActivityProvider>
    </BackgroundShellContext>
  )
}
