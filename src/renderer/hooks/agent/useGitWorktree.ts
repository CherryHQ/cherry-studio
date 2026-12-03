import { useCallback, useEffect, useRef, useState } from 'react'

import { dataApiService } from '@renderer/data/DataApiService'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import type { GitWorktreeCreateProgressEvent, GitWorktreeWorkspaceInfo } from '@shared/ipc/schemas/gitWorktree'

export interface UseGitWorktreeWorkspaceInfoResult {
  info: GitWorktreeWorkspaceInfo | null
  loading: boolean
  refresh: () => Promise<GitWorktreeWorkspaceInfo | null>
}

/**
 * Inspect whether an active workspace is eligible for isolated Git worktrees.
 * Skips IPC completely when disabled or missing a workspace id.
 */
export function useGitWorktreeWorkspaceInfo(
  workspaceId: string | null | undefined,
  enabled: boolean
): UseGitWorktreeWorkspaceInfoResult {
  const [info, setInfo] = useState<GitWorktreeWorkspaceInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const requestSeqRef = useRef(0)

  const refresh = useCallback(async (): Promise<GitWorktreeWorkspaceInfo | null> => {
    const seq = ++requestSeqRef.current
    if (!enabled || !workspaceId) {
      setInfo(null)
      setLoading(false)
      return null
    }
    setLoading(true)
    try {
      const next = await ipcApi.request('git.worktree.inspect_workspace', { workspaceId })
      if (seq !== requestSeqRef.current) return null
      setInfo(next)
      return next
    } catch {
      if (seq === requestSeqRef.current) setInfo(null)
      return null
    } finally {
      if (seq === requestSeqRef.current) setLoading(false)
    }
  }, [enabled, workspaceId])

  useEffect(() => {
    void refresh()
    return () => {
      requestSeqRef.current += 1
    }
  }, [refresh])

  return { info, loading, refresh }
}

export interface CreateWorktreeSessionInput {
  agentId: string
  name?: string
  parentWorkspaceId: string
  branch?: string
  baseRef?: string
}

export interface UseCreateWorktreeSessionResult {
  creating: boolean
  progress: GitWorktreeCreateProgressEvent | null
  createSession: (input: CreateWorktreeSessionInput) => Promise<AgentSessionEntity>
  cancelCreate: () => Promise<boolean>
}

export function useCreateWorktreeSession(): UseCreateWorktreeSessionResult {
  const invalidate = useInvalidateCache()
  const [creating, setCreating] = useState(false)
  const [progress, setProgress] = useState<GitWorktreeCreateProgressEvent | null>(null)
  const activeOperationIdRef = useRef<string | null>(null)

  useIpcOn('git.worktree.create_progress', (event) => {
    if (activeOperationIdRef.current && event.operationId === activeOperationIdRef.current) {
      setProgress(event)
    }
  })

  const createSession = useCallback(
    async (input: CreateWorktreeSessionInput): Promise<AgentSessionEntity> => {
      const operationId = crypto.randomUUID()
      activeOperationIdRef.current = operationId
      setCreating(true)
      setProgress({ operationId, stage: 'probing' })
      try {
        const session = await dataApiService.post('/agent-sessions', {
          body: {
            agentId: input.agentId,
            name: input.name ?? '',
            workspace: {
              type: AGENT_WORKSPACE_TYPE.WORKTREE,
              parentWorkspaceId: input.parentWorkspaceId,
              ...(input.branch?.trim() ? { branch: input.branch.trim() } : {}),
              ...(input.baseRef?.trim() ? { baseRef: input.baseRef.trim() } : {}),
              operationId
            }
          }
        })
        await invalidate(['/agent-sessions', '/agent-workspaces', `/agent-sessions/${session.id}`])
        return session
      } finally {
        if (activeOperationIdRef.current === operationId) {
          activeOperationIdRef.current = null
        }
        setCreating(false)
      }
    },
    [invalidate]
  )

  const cancelCreate = useCallback(async (): Promise<boolean> => {
    const operationId = activeOperationIdRef.current
    if (!operationId) return false
    const res = await ipcApi.request('git.worktree.cancel_create', { operationId })
    return res.cancelled
  }, [])

  return { creating, progress, createSession, cancelCreate }
}
