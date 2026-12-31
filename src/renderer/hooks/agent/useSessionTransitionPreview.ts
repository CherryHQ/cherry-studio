import { useCallback, useEffect, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionTransitionPreview } from '@shared/ipc/schemas/ai'

const logger = loggerService.withContext('useSessionTransitionPreview')

export interface UseSessionTransitionPreviewOptions {
  sessionId?: string
  agentId?: string | null
  targetAgentId?: string | null
  branchHeadId?: string
  /** Opaque revision marker updated when settled messages, handoffs, or head state change. */
  revisionKey?: string
  enabled?: boolean
}

export interface UseSessionTransitionPreviewResult {
  preview: AgentSessionTransitionPreview | null
  refresh: () => void
}

export function useSessionTransitionPreview({
  sessionId,
  agentId,
  targetAgentId,
  branchHeadId,
  revisionKey,
  enabled = true
}: UseSessionTransitionPreviewOptions): UseSessionTransitionPreviewResult {
  const queryKey =
    enabled && sessionId
      ? `${sessionId}\0${agentId ?? ''}\0${targetAgentId ?? ''}\0${branchHeadId ?? ''}\0${revisionKey ?? ''}`
      : null
  const [snapshot, setSnapshot] = useState<{
    key: string
    preview: AgentSessionTransitionPreview | null
  } | null>(null)
  const [refreshSeq, setRefreshSeq] = useState(0)
  const requestSeqRef = useRef(0)

  const refresh = useCallback(() => {
    setRefreshSeq((value) => value + 1)
  }, [])

  useEffect(() => {
    const requestSeq = ++requestSeqRef.current
    if (!queryKey || !sessionId) {
      return
    }

    let cancelled = false
    void ipcApi
      .request('ai.agent.session.get_transition_preview', {
        sessionId,
        ...(branchHeadId ? { branchHeadId } : {}),
        ...(targetAgentId ? { targetAgentId } : {})
      })
      .then((result) => {
        if (cancelled || requestSeqRef.current !== requestSeq) return
        setSnapshot({ key: queryKey, preview: result ?? null })
      })
      .catch((error) => {
        if (cancelled || requestSeqRef.current !== requestSeq) return
        logger.warn('Failed to fetch session transition preview', { sessionId, error })
        setSnapshot({ key: queryKey, preview: null })
      })

    return () => {
      cancelled = true
    }
  }, [agentId, branchHeadId, enabled, queryKey, refreshSeq, revisionKey, sessionId, targetAgentId])

  const preview = queryKey && snapshot?.key === queryKey ? snapshot.preview : null
  return { preview, refresh }
}
