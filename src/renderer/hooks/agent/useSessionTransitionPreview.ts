import { useCallback, useEffect, useRef, useState } from 'react'

import { loggerService } from '@logger'
import { ipcApi } from '@renderer/ipc'
import type { MessageStatus } from '@shared/data/types/message'
import type { AgentSessionTransitionPreview } from '@shared/ipc/schemas/ai'

const logger = loggerService.withContext('useSessionTransitionPreview')

export interface UseSessionTransitionPreviewOptions {
  sessionId?: string
  agentId?: string | null
  branchHeadId?: string
  settledMessageCount?: number
  handoffPartCount?: number
  lastMessageId?: string
  lastMessageStatus?: MessageStatus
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
  settledMessageCount,
  handoffPartCount,
  lastMessageId,
  lastMessageStatus,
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
  }, [
    agentId,
    branchHeadId,
    enabled,
    handoffPartCount,
    lastMessageId,
    lastMessageStatus,
    refreshSeq,
    sessionId,
    settledMessageCount
  ])

  const preview = enabled && sessionId && snapshot?.sessionId === sessionId ? snapshot.preview : null
  return { preview, refresh }
}
