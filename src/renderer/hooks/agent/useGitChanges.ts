import { useCallback, useEffect, useRef, useState } from 'react'

import { ipcApi, useIpcOn } from '@renderer/ipc'
import { formatErrorMessage } from '@renderer/utils/error'
import type { GitChangesStatus, GitFileDiff, GitPathSelection } from '@shared/ipc/schemas/gitChanges'

const TREE_MUTATION_DEBOUNCE_MS = 500

export interface UseGitChangesStatusOptions {
  workspaceId?: string | null
  /** Switching sessions in the same workspace must still refresh. */
  sessionId?: string | null
  enabled: boolean
  panelActive: boolean
  isStreaming: boolean
}

export interface UseGitChangesStatusResult {
  status: GitChangesStatus | null
  loading: boolean
  error: string | null
  revision: number
  refresh: () => Promise<GitChangesStatus | null>
}

/**
 * Tracks repository Git status and branches with event-driven refreshes
 * (workspace switch, window focus, Agent turn completion, and 500 ms
 * debounced `file.tree.mutation` events while the Git panel is active).
 */
export function useGitChangesStatus({
  workspaceId,
  sessionId,
  enabled,
  panelActive,
  isStreaming
}: UseGitChangesStatusOptions): UseGitChangesStatusResult {
  const [status, setStatus] = useState<GitChangesStatus | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const requestSeqRef = useRef(0)
  const wasStreamingRef = useRef(isStreaming)

  const refresh = useCallback(async (): Promise<GitChangesStatus | null> => {
    const seq = ++requestSeqRef.current
    if (!enabled || !workspaceId) {
      setStatus(null)
      setError(null)
      setLoading(false)
      return null
    }
    setLoading(true)
    try {
      const next = await ipcApi.request('git.changes.status', { workspaceId })
      if (seq !== requestSeqRef.current) return null
      setStatus(next ?? null)
      setError(null)
      setRevision((prev) => prev + 1)
      return next ?? null
    } catch (err) {
      if (seq === requestSeqRef.current) {
        setError(formatErrorMessage(err))
      }
      return null
    } finally {
      if (seq === requestSeqRef.current) {
        setLoading(false)
      }
    }
  }, [enabled, workspaceId])

  useEffect(() => {
    void refresh()
    return () => {
      requestSeqRef.current += 1
    }
  }, [refresh, sessionId])

  useEffect(() => {
    if (!enabled || !workspaceId) return
    const handleFocus = () => {
      void refresh()
    }
    window.addEventListener('focus', handleFocus)
    return () => {
      window.removeEventListener('focus', handleFocus)
    }
  }, [enabled, refresh, workspaceId])

  useEffect(() => {
    const wasStreaming = wasStreamingRef.current
    wasStreamingRef.current = isStreaming
    if (wasStreaming && !isStreaming && enabled && workspaceId) {
      void refresh()
    }
  }, [enabled, isStreaming, refresh, workspaceId])

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    if (!panelActive || !enabled || !workspaceId) {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
    }
    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current)
        debounceTimerRef.current = null
      }
    }
  }, [enabled, panelActive, workspaceId])

  useIpcOn('file.tree.mutation', () => {
    if (!panelActive || !enabled || !workspaceId) return
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current)
    }
    debounceTimerRef.current = setTimeout(() => {
      debounceTimerRef.current = null
      void refresh()
    }, TREE_MUTATION_DEBOUNCE_MS)
  })

  return { status, loading, error, revision, refresh }
}

export interface UseGitFileDiffOptions {
  workspaceId?: string | null
  selection: GitPathSelection | null
  revision: number
  enabled: boolean
}

export interface UseGitFileDiffResult {
  diff: GitFileDiff | null
  loading: boolean
  error: string | null
}

export function useGitFileDiff({
  workspaceId,
  selection,
  revision,
  enabled
}: UseGitFileDiffOptions): UseGitFileDiffResult {
  const [diff, setDiff] = useState<GitFileDiff | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestSeqRef = useRef(0)

  const filePath = selection?.path
  const oldPath = selection?.oldPath

  useEffect(() => {
    const seq = ++requestSeqRef.current
    if (!enabled || !workspaceId || !filePath) {
      setDiff(null)
      setError(null)
      setLoading(false)
      return
    }
    setLoading(true)
    void ipcApi
      .request('git.changes.diff', {
        workspaceId,
        path: filePath,
        ...(oldPath ? { oldPath } : {})
      })
      .then((res) => {
        if (seq !== requestSeqRef.current) return
        setDiff(res)
        setError(null)
      })
      .catch((err) => {
        if (seq === requestSeqRef.current) {
          setError(formatErrorMessage(err))
        }
      })
      .finally(() => {
        if (seq === requestSeqRef.current) {
          setLoading(false)
        }
      })

    return () => {
      requestSeqRef.current += 1
    }
  }, [enabled, filePath, oldPath, revision, workspaceId])

  return { diff, loading, error }
}
