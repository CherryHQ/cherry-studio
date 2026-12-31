import { useCallback, useMemo } from 'react'

import { useSharedCacheSelector } from '@renderer/data/hooks/useCache'
import { useAgentSessionPendingApprovalStatuses } from '@renderer/hooks/agent/useAgentSessionReadiness'
import {
  AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY,
  getAgentBackgroundActivity,
  type AgentBackgroundActivity
} from '@shared/ai/agentSessionBackgroundTasks'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { classifyTurn, type TopicStatusSnapshotEntry } from '@shared/ai/transport'

export type AgentSessionStreamState = {
  isPending: boolean
  isStreaming: boolean
  isAwaitingApproval: boolean
  status: TopicStatusSnapshotEntry['status'] | undefined
  background?: AgentBackgroundActivity
}

const SESSION_ID_SEPARATOR = '\u0000'
const EMPTY_AGENT_SESSION_STREAM_STATUSES = new Map<string, AgentSessionStreamState>()

function toAgentSessionStreamState(
  entry: TopicStatusSnapshotEntry | null | undefined,
  background?: AgentBackgroundActivity,
  pendingApproval = false
): AgentSessionStreamState | undefined {
  if (!entry && !background && !pendingApproval) return undefined

  const flags = classifyTurn(entry?.status)
  return {
    isPending: flags.isTurnActive,
    isStreaming: flags.isStreamLive,
    isAwaitingApproval:
      pendingApproval || (entry?.awaitingApprovalAnchors?.length ?? 0) > 0 || flags.isAwaitingApproval,
    status: entry?.status,
    background
  }
}

/**
 * Selection comparator: the Map and its entry objects are rebuilt on every
 * selector run, so identity comparison never holds — compare by the fields
 * consumers derive from the stream and its background activity.
 */
function areAgentSessionStreamStatusesEqual(
  a: ReadonlyMap<string, AgentSessionStreamState>,
  b: ReadonlyMap<string, AgentSessionStreamState>
): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [sessionId, state] of a) {
    const other = b.get(sessionId)
    if (
      !other ||
      other.status !== state.status ||
      other.background !== state.background ||
      other.isPending !== state.isPending ||
      other.isStreaming !== state.isStreaming ||
      other.isAwaitingApproval !== state.isAwaitingApproval
    )
      return false
  }
  return true
}

export function useAgentSessionStreamStatuses(
  sessionIds: readonly string[]
): ReadonlyMap<string, AgentSessionStreamState> {
  const sessionIdsKey = useMemo(() => Array.from(new Set(sessionIds)).sort().join(SESSION_ID_SEPARATOR), [sessionIds])
  const uniqueSessionIds = useMemo(
    () => (sessionIdsKey ? sessionIdsKey.split(SESSION_ID_SEPARATOR) : []),
    [sessionIdsKey]
  )
  const background = useSharedCacheSelector(uniqueSessionIds.map(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY), (values) =>
    values.map(getAgentBackgroundActivity)
  )
  const pendingApproval = useAgentSessionPendingApprovalStatuses(uniqueSessionIds)
  const selector = useCallback(
    (values: readonly (TopicStatusSnapshotEntry | null | undefined)[]) => {
      const entries: Array<[string, AgentSessionStreamState]> = []
      uniqueSessionIds.forEach((sessionId, index) => {
        const state = toAgentSessionStreamState(values[index], background[index], pendingApproval[index])
        if (state) entries.push([sessionId, state])
      })

      if (entries.length === 0) return EMPTY_AGENT_SESSION_STREAM_STATUSES
      return new Map(entries)
    },
    [uniqueSessionIds, background, pendingApproval]
  )

  const topics = useSharedCacheSelector(uniqueSessionIds.map(AGENT_SESSION_STREAM_TOPIC_CACHE_KEY), (values) => values)
  return useSharedCacheSelector(
    uniqueSessionIds.map(
      (id, index) => `topic.stream.statuses.${topics[index] ?? buildAgentSessionTopicId(id)}` as const
    ),
    selector,
    areAgentSessionStreamStatusesEqual
  )
}
