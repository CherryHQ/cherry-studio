import { useCallback, useEffect, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { AgentSessionTransitionPreview } from '@shared/ipc/schemas/ai'

const logger = loggerService.withContext('useSessionTransitionPreview')

export interface UseSessionTransitionPreviewOptions {
  sessionId?: string
  agentId?: string | null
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
  branchHeadId,
  revisionKey,
  enabled = true
}: UseSessionTransitionPreviewOptions): UseSessionTransitionPreviewResult {
  const [snapshot, setSnapshot] = useState<{
    sessionId: string
    preview: AgentSessionTransitionPreview | null
  } | null>(null)
  const [refreshSeq, setRefreshSeq] = useState(0)
  const requestSeqRef = useRef(0)

  const refresh = useCallback(() => {
    setRefreshSeq((value) => value + 1)
  }, [])

  useEffect(() => {
    const requestSeq = ++requestSeqRef.current
    if (!enabled || !sessionId) {
      return
    }

    let cancelled = false
    void ipcApi
      .request('ai.agent.session.get_transition_preview', {
        sessionId,
        ...(branchHeadId ? { branchHeadId } : {})
      })
      .then((result) => {
        if (cancelled || requestSeqRef.current !== requestSeq) return
        setSnapshot({ sessionId, preview: result ?? null })
      })
      .catch((error) => {
        if (cancelled || requestSeqRef.current !== requestSeq) return
        logger.warn('Failed to fetch session transition preview', { sessionId, error })
        setSnapshot({ sessionId, preview: null })
      })

    return () => {
      cancelled = true
    }
  }, [agentId, branchHeadId, enabled, refreshSeq, revisionKey, sessionId])

  const preview = enabled && sessionId && snapshot?.sessionId === sessionId ? snapshot.preview : null
  return { preview, refresh }
}
