import { useCallback, useEffect, useMemo, useState } from 'react'

import { ipcApi, useIpcOn } from '@renderer/ipc'
import type {
  MultiModelForkBranchState,
  MultiModelForkRunEvent,
  MultiModelForkRunSnapshot
} from '@shared/ai/multiModelFork'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { ServiceTierSelection, UniqueModelId } from '@shared/data/types/model'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

export interface StartAgentSessionMultiForkInput {
  anchorMessageId?: string | null
  models: UniqueModelId[]
  userParts: CherryMessagePart[]
  maxConcurrency?: number
  reasoningEffort?: ReasoningEffortOption
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
}

interface UseAgentSessionMultiForkRunsOptions {
  enabled?: boolean
}

function upsertRunAtFront(
  runs: readonly MultiModelForkRunSnapshot[],
  snapshot: MultiModelForkRunSnapshot
): MultiModelForkRunSnapshot[] {
  return [snapshot, ...runs.filter((run) => run.runId !== snapshot.runId)]
}

function replaceRun(
  runs: readonly MultiModelForkRunSnapshot[],
  snapshot: MultiModelForkRunSnapshot
): MultiModelForkRunSnapshot[] {
  let replaced = false
  const next = runs.map((run) => {
    if (run.runId !== snapshot.runId) return run
    replaced = true
    return snapshot
  })
  return replaced ? next : [snapshot, ...runs]
}

function mapRunBranch(
  runs: readonly MultiModelForkRunSnapshot[],
  runId: string,
  index: number,
  updater: (branch: MultiModelForkBranchState) => MultiModelForkBranchState
): MultiModelForkRunSnapshot[] {
  let changed = false
  const next = runs.map((run) => {
    if (run.runId !== runId) return run
    let branchChanged = false
    const branches = run.branches.map((branch) => {
      if (branch.index !== index) return branch
      branchChanged = true
      return updater(branch)
    })
    if (!branchChanged) return run
    changed = true
    return { ...run, branches }
  })
  return changed ? next : (runs as MultiModelForkRunSnapshot[])
}

function applyRunEvent(
  runs: readonly MultiModelForkRunSnapshot[],
  event: MultiModelForkRunEvent,
  sessionId: string
): MultiModelForkRunSnapshot[] {
  switch (event.type) {
    case 'run-started':
      return event.snapshot.sourceSessionId === sessionId ? upsertRunAtFront(runs, event.snapshot) : [...runs]
    case 'branch-forked':
      return mapRunBranch(runs, event.runId, event.index, (branch) => ({
        ...branch,
        sessionId: event.sessionId,
        status: branch.status === 'queued' ? 'forking' : branch.status
      }))
    case 'branch-started':
      return mapRunBranch(runs, event.runId, event.index, (branch) => ({
        ...branch,
        status: 'running',
        sessionId: event.sessionId
      }))
    case 'branch-chunk': {
      const delta =
        event.chunk.type === 'text-delta' && 'delta' in event.chunk && typeof event.chunk.delta === 'string'
          ? event.chunk.delta
          : null
      if (delta === null) {
        return runs as MultiModelForkRunSnapshot[]
      }
      return mapRunBranch(runs, event.runId, event.index, (branch) => ({
        ...branch,
        replyText: `${branch.replyText ?? ''}${delta}`
      }))
    }
    case 'branch-settled':
      return mapRunBranch(runs, event.runId, event.index, (branch) => ({
        ...branch,
        status: event.status,
        sessionId: event.sessionId ?? branch.sessionId,
        replyText: event.replyText ?? branch.replyText,
        error: event.error
      }))
    case 'run-completed':
      return event.snapshot.sourceSessionId === sessionId ? replaceRun(runs, event.snapshot) : [...runs]
  }
}

/**
 * Tracks active and recent multi-model fork comparison runs for an agent session.
 * Hydrates existing snapshots on mount/session change and streams live branch updates via IPC.
 */
export function useAgentSessionMultiForkRuns(sessionId: string, options: UseAgentSessionMultiForkRunsOptions = {}) {
  const enabled = options.enabled ?? true
  const [runsBySession, setRunsBySession] = useState<Record<string, readonly MultiModelForkRunSnapshot[]>>({})
  const [dismissedBySession, setDismissedBySession] = useState<Record<string, readonly string[]>>({})

  useEffect(() => {
    if (!enabled || !sessionId) return

    let cancelled = false
    void ipcApi
      .request('ai.agent.session.multi_fork.list', { sourceSessionId: sessionId })
      .then((result) => {
        if (cancelled || !Array.isArray(result)) return
        setRunsBySession((previous) => ({
          ...previous,
          [sessionId]: result.filter((run) => run.sourceSessionId === sessionId)
        }))
      })
      .catch(() => undefined)

    return () => {
      cancelled = true
    }
  }, [enabled, sessionId])

  useIpcOn('ai.agent.session.multi_fork.event', (event) => {
    if (!enabled || !sessionId) return
    setRunsBySession((previous) => {
      const current = previous[sessionId] ?? []
      const next = applyRunEvent(current, event, sessionId)
      if (next === current) return previous
      return { ...previous, [sessionId]: next }
    })
  })

  const startRun = useCallback(
    async (input: StartAgentSessionMultiForkInput): Promise<MultiModelForkRunSnapshot> => {
      const snapshot = await ipcApi.request('ai.agent.session.multi_fork.start', {
        sourceSessionId: sessionId,
        ...input
      })
      setRunsBySession((previous) => ({
        ...previous,
        [sessionId]: upsertRunAtFront(previous[sessionId] ?? [], snapshot)
      }))
      return snapshot
    },
    [sessionId]
  )

  const cancelBranch = useCallback(async (runId: string, index: number): Promise<boolean> => {
    return ipcApi.request('ai.agent.session.multi_fork.cancel_branch', {
      runId,
      target: { index }
    })
  }, [])

  const cancelRun = useCallback(async (runId: string): Promise<boolean> => {
    return ipcApi.request('ai.agent.session.multi_fork.cancel', { runId })
  }, [])

  const dismissRun = useCallback(
    (runId: string) => {
      if (!sessionId) return
      setDismissedBySession((previous) => {
        const current = previous[sessionId] ?? []
        if (current.includes(runId)) return previous
        return { ...previous, [sessionId]: [...current, runId] }
      })
    },
    [sessionId]
  )

  const runs = useMemo(() => {
    if (!enabled || !sessionId) return []
    const sessionRuns = runsBySession[sessionId] ?? []
    const dismissed = new Set(dismissedBySession[sessionId] ?? [])
    return sessionRuns.filter((run) => run.sourceSessionId === sessionId && !dismissed.has(run.runId))
  }, [dismissedBySession, enabled, runsBySession, sessionId])

  return {
    runs,
    startRun,
    cancelBranch,
    cancelRun,
    dismissRun
  }
}
