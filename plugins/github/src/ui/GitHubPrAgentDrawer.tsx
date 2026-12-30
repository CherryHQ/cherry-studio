import {
  AlertCircle,
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  Download,
  ExternalLink,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  Trash2,
  X
} from 'lucide-react'
import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { AgentSessionSummary, AgentSummary, WorkspaceSummary } from '@cherrystudio/plugin-sdk/api'
import {
  Badge,
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tooltip
} from '@cherrystudio/ui'

import type { AccountPullRequestDetail } from '../server/rpcContract'
import { buildPrWorktreeBranchName } from '../worktree'
import { useGitHubClient, usePluginTranslation, useWindow } from './pageApi'

export const MATCH_WORKSPACE_BATCH_SIZE = 200

const FULL_COMMIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i

type WorkspaceMatchState = 'idle' | 'loading' | 'matched' | 'unmatched' | 'error'

export function extractHostFromPrKey(prKey: string): string | null {
  const sepIndex = prKey.indexOf('\0')
  if (sepIndex <= 0) return null
  const identity = prKey.slice(0, sepIndex)
  const hostSep = identity.indexOf('::')
  if (hostSep <= 0) return null
  const host = identity.slice(0, hostSep).trim().toLowerCase()
  return host || null
}

async function matchWorkspacesInBatches(
  matchFn: (input: {
    owner: string
    repo: string
    workspacePaths: string[]
  }) => Promise<{ matches: Array<{ path: string; remoteName: string }> }>,
  owner: string,
  repo: string,
  workspacePaths: readonly string[]
): Promise<Map<string, string>> {
  const uniquePaths = [...new Set(workspacePaths.filter(Boolean))]
  const byPath = new Map<string, string>()
  for (let i = 0; i < uniquePaths.length; i += MATCH_WORKSPACE_BATCH_SIZE) {
    const batch = uniquePaths.slice(i, i + MATCH_WORKSPACE_BATCH_SIZE)
    const res = await matchFn({ owner, repo, workspacePaths: batch })
    for (const match of res.matches) {
      if (match.path && match.remoteName && !byPath.has(match.path)) {
        byPath.set(match.path, match.remoteName)
      }
    }
  }
  return byPath
}

function mergeSessionsByStoredOrder(
  prev: readonly AgentSessionSummary[],
  incoming: readonly AgentSessionSummary[],
  storedOrder: readonly string[]
): AgentSessionSummary[] {
  const byId = new Map<string, AgentSessionSummary>()
  for (const session of prev) byId.set(session.id, session)
  for (const session of incoming) byId.set(session.id, session)
  const ordered: AgentSessionSummary[] = []
  const seen = new Set<string>()
  for (const id of storedOrder) {
    const session = byId.get(id)
    if (session && !seen.has(id)) {
      ordered.push(session)
      seen.add(id)
    }
  }
  for (const session of byId.values()) {
    if (!seen.has(session.id)) {
      ordered.push(session)
      seen.add(session.id)
    }
  }
  return ordered
}

type StatePair<T> = [T, Dispatch<SetStateAction<T>>]

export function GitHubPrAgentDrawer({
  prKey,
  sessions,
  workspaceSelections,
  owner,
  repo,
  detail,
  refreshing = false,
  onRefreshDetail,
  onClose
}: {
  readonly prKey: string
  readonly sessions: StatePair<Record<string, readonly string[]>>
  readonly workspaceSelections: StatePair<Record<string, string>>
  readonly owner: string
  readonly repo: string
  readonly detail: Pick<AccountPullRequestDetail, 'number' | 'title' | 'headRefName'> & {
    readonly headRefOid?: string
  }
  readonly refreshing?: boolean
  readonly onRefreshDetail?: () => Promise<void> | void
  readonly onClose: () => void
}) {
  const target = useMemo(() => ({ owner, repo, number: detail.number }), [owner, repo, detail.number])
  const client = useGitHubClient()
  const api = client.agent
  const windowApi = useWindow()
  const notify = useCallback(
    (input: Parameters<NonNullable<typeof windowApi>['notify']>[0]) => {
      try {
        windowApi?.notify(input)
      } catch {
        /* ignore when deactivating */
      }
    },
    [windowApi]
  )
  const { t } = usePluginTranslation()

  const [sessionsByPr, setSessionsByPr] = sessions
  const [workspaceByRepo, setWorkspaceByRepo] = workspaceSelections

  const prHost = useMemo(() => extractHostFromPrKey(prKey), [prKey])
  const repoKey = `${prHost ? `${prHost}/` : ''}${owner}/${repo}`.toLowerCase()
  const storedSessionIds = useMemo(() => sessionsByPr[prKey] ?? [], [prKey, sessionsByPr])

  const [loadingInit, setLoadingInit] = useState(true)
  const [agents, setAgents] = useState<readonly AgentSummary[]>([])
  const [workspaces, setWorkspaces] = useState<readonly WorkspaceSummary[]>([])
  const [remoteByWorkspaceId, setRemoteByWorkspaceId] = useState<Readonly<Record<string, string>>>({})
  const [workspaceMatchState, setWorkspaceMatchState] = useState<WorkspaceMatchState>('idle')
  const [workspaceMatchError, setWorkspaceMatchError] = useState<string | null>(null)
  const [liveSessions, setLiveSessions] = useState<readonly AgentSessionSummary[]>([])
  const [failedSessionIds, setFailedSessionIds] = useState<readonly string[]>([])
  const [retryingSessions, setRetryingSessions] = useState(false)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'chat' | 'setup'>('setup')

  const [selectedAgentId, setSelectedAgentId] = useState<string>('')
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('')
  const [useWorktree, setUseWorktree] = useState(true)
  const [cloning, setCloning] = useState(false)
  const [creating, setCreating] = useState(false)
  const [cleaningUp, setCleaningUp] = useState(false)
  const [requestingRefresh, setRequestingRefresh] = useState(false)
  const [progressStageKey, setProgressStageKey] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [rejectedHead, setRejectedHead] = useState<string>()
  const headMovedError = useWorktree && !!rejectedHead
  const refreshingDetail = requestingRefresh || refreshing

  const mountedRef = useRef(true)
  const activePrKeyRef = useRef(prKey)
  activePrKeyRef.current = prKey
  const latestStoredIdsRef = useRef(storedSessionIds)
  latestStoredIdsRef.current = storedSessionIds
  const liveSessionsRef = useRef(liveSessions)
  liveSessionsRef.current = liveSessions
  const useWorktreeRef = useRef(useWorktree)
  useWorktreeRef.current = useWorktree
  const workspaceRefreshSeqRef = useRef(0)
  const inFlightSessionLoadsRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const isCurrentPr = useCallback(
    (targetPrKey: string) => mountedRef.current && activePrKeyRef.current === targetPrKey,
    []
  )

  const targetBranch = useMemo(
    () => buildPrWorktreeBranchName(detail.number, detail.headRefName),
    [detail.headRefName, detail.number]
  )

  const expectedCommitOid = useMemo(() => {
    const trimmed = detail.headRefOid?.trim() ?? ''
    return FULL_COMMIT_OID_RE.test(trimmed) ? trimmed : undefined
  }, [detail.headRefOid])

  // The refresh request only invalidates the page. The replacement head arrives through the detail subscription.
  useEffect(() => {
    if (rejectedHead && expectedCommitOid && expectedCommitOid.toLowerCase() !== rejectedHead) {
      setRejectedHead(undefined)
    }
  }, [expectedCommitOid, rejectedHead])

  const loadSessionsByIds = useCallback(
    async (
      ids: readonly string[],
      targetPrKey: string,
      opts?: { readonly switchToChatOnFound?: boolean }
    ): Promise<void> => {
      if (ids.length === 0) return
      const idsToFetch = [...new Set(ids)].filter((id) => !inFlightSessionLoadsRef.current.has(`${targetPrKey}\0${id}`))
      if (idsToFetch.length === 0) return

      for (const id of idsToFetch) inFlightSessionLoadsRef.current.add(`${targetPrKey}\0${id}`)
      try {
        const outcomes = await Promise.all(
          idsToFetch.map(async (id) => {
            try {
              const session = await api.session({ ...target, id })
              return session ? ({ status: 'found', id, session } as const) : ({ status: 'missing', id } as const)
            } catch (error) {
              return { status: 'failed', id, error } as const
            }
          })
        )

        const foundSessions: AgentSessionSummary[] = []
        const confirmedMissingIds = new Set<string>()
        const failedIds: string[] = []
        for (const outcome of outcomes) {
          if (outcome.status === 'found') foundSessions.push(outcome.session)
          else if (outcome.status === 'missing') confirmedMissingIds.add(outcome.id)
          else failedIds.push(outcome.id)
        }

        // Only prune sessions confirmed missing by main; preserve failed reads and any concurrently added IDs.
        if (confirmedMissingIds.size > 0) {
          setSessionsByPr((prev) => {
            const current = prev[targetPrKey] ?? []
            const next = current.filter((id) => !confirmedMissingIds.has(id))
            if (next.length === current.length) return prev
            if (next.length === 0) {
              const copy = { ...prev }
              delete copy[targetPrKey]
              return copy
            }
            return { ...prev, [targetPrKey]: next }
          })
        }

        if (!isCurrentPr(targetPrKey)) return

        const settledIds = new Set([...foundSessions.map((s) => s.id), ...confirmedMissingIds])
        setFailedSessionIds((prev) => {
          const remaining = prev.filter((id) => !settledIds.has(id))
          for (const id of failedIds) {
            if (!remaining.includes(id)) remaining.push(id)
          }
          return remaining
        })

        if (foundSessions.length > 0) {
          setLiveSessions((prev) => mergeSessionsByStoredOrder(prev, foundSessions, latestStoredIdsRef.current))
          setActiveSessionId((cur) => cur ?? foundSessions[0].id)
          if (opts?.switchToChatOnFound) {
            setViewMode('chat')
          }
        }
      } finally {
        for (const id of idsToFetch) inFlightSessionLoadsRef.current.delete(`${targetPrKey}\0${id}`)
      }
    },
    [target, api, isCurrentPr, setSessionsByPr]
  )

  const refreshWorkspacesAndMatches = useCallback(
    async (preferredWorkspaceId?: string) => {
      const targetPrKey = prKey
      const targetRepoKey = repoKey
      const seq = ++workspaceRefreshSeqRef.current
      if (isCurrentPr(targetPrKey)) {
        setWorkspaceMatchState('loading')
        setWorkspaceMatchError(null)
      }

      const wsList = await api.workspaces(target)
      if (!isCurrentPr(targetPrKey) || workspaceRefreshSeqRef.current !== seq) return
      setWorkspaces(wsList)

      if (wsList.length === 0) {
        setRemoteByWorkspaceId({})
        setWorkspaceMatchState('unmatched')
        setWorkspaceMatchError(null)
        setSelectedWorkspaceId('')
        return
      }

      let byPath: Map<string, string>
      try {
        byPath = await matchWorkspacesInBatches(
          (input) => client.inbox.matchLocalWorkspaces(input),
          owner,
          repo,
          wsList.map((w) => w.path)
        )
      } catch (err) {
        if (!isCurrentPr(targetPrKey) || workspaceRefreshSeqRef.current !== seq) return
        const msg = err instanceof Error ? err.message : String(err)
        setRemoteByWorkspaceId({})
        setWorkspaceMatchState('error')
        setWorkspaceMatchError(msg)
        const validIds = new Set(wsList.map((w) => w.id))
        if (preferredWorkspaceId && validIds.has(preferredWorkspaceId)) {
          setSelectedWorkspaceId(preferredWorkspaceId)
        } else if (!useWorktreeRef.current) {
          setSelectedWorkspaceId((cur) => (cur && validIds.has(cur) ? cur : wsList[0].id))
        } else {
          setSelectedWorkspaceId((cur) => (cur && validIds.has(cur) ? cur : ''))
        }
        return
      }

      if (!isCurrentPr(targetPrKey) || workspaceRefreshSeqRef.current !== seq) return

      const nextRemotes: Record<string, string> = {}
      const matchedIds: string[] = []
      for (const ws of wsList) {
        const remoteName = byPath.get(ws.path)
        if (remoteName) {
          nextRemotes[ws.id] = remoteName
          matchedIds.push(ws.id)
        }
      }
      setRemoteByWorkspaceId(nextRemotes)
      setWorkspaceMatchState(matchedIds.length > 0 ? 'matched' : 'unmatched')
      setWorkspaceMatchError(null)

      if (preferredWorkspaceId && nextRemotes[preferredWorkspaceId]) {
        setWorkspaceByRepo((prev) =>
          prev[targetRepoKey] === preferredWorkspaceId ? prev : { ...prev, [targetRepoKey]: preferredWorkspaceId }
        )
      }

      const validIds = new Set(wsList.map((w) => w.id))
      const remembered = workspaceByRepo[targetRepoKey]
      if (preferredWorkspaceId && validIds.has(preferredWorkspaceId)) {
        setSelectedWorkspaceId(preferredWorkspaceId)
      } else if (remembered && validIds.has(remembered) && Boolean(nextRemotes[remembered])) {
        setSelectedWorkspaceId(remembered)
      } else if (matchedIds.length > 0) {
        setSelectedWorkspaceId(matchedIds[0])
      } else if (!useWorktreeRef.current) {
        setSelectedWorkspaceId((cur) => (cur && validIds.has(cur) ? cur : wsList[0].id))
      } else {
        setSelectedWorkspaceId('')
      }
    },
    [target, api, client.inbox, isCurrentPr, owner, prKey, repo, repoKey, setWorkspaceByRepo, workspaceByRepo]
  )

  const latestInitDepsRef = useRef({
    api,
    loadSessionsByIds,
    refreshWorkspacesAndMatches,
    storedSessionIds
  })
  latestInitDepsRef.current = {
    api,
    loadSessionsByIds,
    refreshWorkspacesAndMatches,
    storedSessionIds
  }

  useEffect(() => {
    const {
      api: currentApi,
      loadSessionsByIds: loadSessions,
      refreshWorkspacesAndMatches: refreshWorkspaces,
      storedSessionIds: initialSessionIds
    } = latestInitDepsRef.current
    const targetPrKey = prKey
    inFlightSessionLoadsRef.current.clear()
    workspaceRefreshSeqRef.current += 1
    setLiveSessions([])
    setFailedSessionIds([])
    setActiveSessionId(null)
    setViewMode('setup')
    setCreating(false)
    setCloning(false)
    setCleaningUp(false)
    setProgressStageKey(null)
    setErrorMsg(null)
    setRejectedHead(undefined)
    setRemoteByWorkspaceId({})
    setWorkspaceMatchState('idle')
    setWorkspaceMatchError(null)

    let cancelled = false
    setLoadingInit(true)

    void (async () => {
      try {
        const [agentList] = await Promise.all([
          currentApi.list(target),
          loadSessions(initialSessionIds, targetPrKey, { switchToChatOnFound: true })
        ])
        if (cancelled || !isCurrentPr(targetPrKey)) return

        setAgents(agentList)
        setSelectedAgentId((cur) => (cur && agentList.some((a) => a.id === cur) ? cur : (agentList[0]?.id ?? '')))

        await refreshWorkspaces()
      } catch (err) {
        if (!cancelled && isCurrentPr(targetPrKey)) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (!cancelled && isCurrentPr(targetPrKey)) setLoadingInit(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [target, isCurrentPr, prKey])

  // Load any newly linked session IDs that arrive in persist cache while this PR drawer is open.
  useEffect(() => {
    if (loadingInit) return
    const liveIds = new Set(liveSessions.map((s) => s.id))
    const failedIds = new Set(failedSessionIds)
    const missingFromView = storedSessionIds.filter(
      (id) => !liveIds.has(id) && !failedIds.has(id) && !inFlightSessionLoadsRef.current.has(`${prKey}\0${id}`)
    )
    if (missingFromView.length > 0) {
      void loadSessionsByIds(missingFromView, prKey, { switchToChatOnFound: liveSessions.length === 0 })
    }
  }, [failedSessionIds, liveSessions, loadSessionsByIds, loadingInit, prKey, storedSessionIds])

  const handleRetryFailedSessions = async () => {
    if (failedSessionIds.length === 0 || retryingSessions) return
    const targetPrKey = prKey
    setRetryingSessions(true)
    try {
      await loadSessionsByIds(failedSessionIds, targetPrKey, { switchToChatOnFound: liveSessions.length === 0 })
    } finally {
      if (isCurrentPr(targetPrKey)) setRetryingSessions(false)
    }
  }

  const handleToggleWorktree = (checked: boolean) => {
    setUseWorktree(checked)
    setErrorMsg(null)
    if (!checked) {
      if (!selectedWorkspaceId && workspaces.length > 0) {
        setSelectedWorkspaceId(workspaces[0].id)
      }
    } else if (selectedWorkspaceId && !remoteByWorkspaceId[selectedWorkspaceId]) {
      const firstMatched = workspaces.find((w) => Boolean(remoteByWorkspaceId[w.id]))
      if (firstMatched) setSelectedWorkspaceId(firstMatched.id)
    }
  }

  const handlePickFolder = async () => {
    const targetPrKey = prKey
    setErrorMsg(null)
    try {
      const registered = await api.pick(target)
      if (!isCurrentPr(targetPrKey)) return
      await refreshWorkspacesAndMatches(registered.id)
    } catch (err) {
      if (!isCurrentPr(targetPrKey)) return
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMsg(msg)
      notify({ level: 'error', title: t('pr.agent.workspace_error'), description: msg })
    }
  }

  const handleCloneRepo = async () => {
    const targetPrKey = prKey
    setCloning(true)
    setErrorMsg(null)
    try {
      const registered = await api.clone(target)
      if (!isCurrentPr(targetPrKey)) return
      await refreshWorkspacesAndMatches(registered.id)
      if (!isCurrentPr(targetPrKey)) return
      notify({
        level: 'success',
        title: t('pr.agent.clone_success', { repo: `${owner}/${repo}` })
      })
    } catch (err) {
      if (!isCurrentPr(targetPrKey)) return
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMsg(msg)
      notify({ level: 'error', title: t('pr.agent.clone_failed'), description: msg })
    } finally {
      if (isCurrentPr(targetPrKey)) setCloning(false)
    }
  }

  const handleRefreshPr = async () => {
    if (!onRefreshDetail || refreshingDetail) return
    const targetPrKey = prKey
    setRequestingRefresh(true)
    try {
      await onRefreshDetail()
    } finally {
      if (isCurrentPr(targetPrKey)) setRequestingRefresh(false)
    }
  }

  const handleCreateSession = async () => {
    if (!selectedAgentId || !selectedWorkspaceId) return
    const targetPrKey = prKey
    const targetRepoKey = repoKey
    const targetWorkspaceId = selectedWorkspaceId
    const targetUseWorktree = useWorktree
    const targetWorkspace = workspaces.find((w) => w.id === targetWorkspaceId)
    if (!targetWorkspace) return

    setCreating(true)
    setErrorMsg(null)
    setProgressStageKey(targetUseWorktree ? 'worktree.progress.fetching' : null)

    try {
      let verifiedRemote: string | null = null
      if (targetUseWorktree) {
        // Re-verify host/owner/repo match at execution time; never fall back to an unverified `origin`.
        const verified = await client.inbox.matchLocalWorkspaces({
          owner,
          repo,
          workspacePaths: [targetWorkspace.path]
        })
        if (!isCurrentPr(targetPrKey)) return
        const verifiedMatch = verified.matches.find((m) => m.path === targetWorkspace.path)
        if (!verifiedMatch?.remoteName) {
          setRemoteByWorkspaceId((prev) => {
            if (!(targetWorkspaceId in prev)) return prev
            const next = { ...prev }
            delete next[targetWorkspaceId]
            return next
          })
          setWorkspaceMatchState((prev) => {
            const hasOtherMatched = Object.keys(remoteByWorkspaceId).some((id) => id !== targetWorkspaceId)
            return hasOtherMatched ? prev : 'unmatched'
          })
          const msg = t('pr.agent.worktree_remote_mismatch', { repo: `${owner}/${repo}` })
          setErrorMsg(msg)
          notify({ level: 'error', title: t('pr.agent.create_failed'), description: msg })
          return
        }
        verifiedRemote = verifiedMatch.remoteName
        setRemoteByWorkspaceId((prev) =>
          prev[targetWorkspaceId] === verifiedRemote ? prev : { ...prev, [targetWorkspaceId]: verifiedRemote! }
        )
      }

      const created = await api.create({
        ...target,
        agentId: selectedAgentId,
        workspaceId: targetWorkspaceId,
        worktree: targetUseWorktree,
        headRefOid: expectedCommitOid
      })

      if ('headMoved' in created) {
        if (isCurrentPr(targetPrKey)) setRejectedHead(expectedCommitOid?.toLowerCase())
        return
      }
      // Persist the created session under its originating PR even if the user switched PRs while awaiting.
      if (verifiedRemote) {
        setWorkspaceByRepo((prev) => ({ ...prev, [targetRepoKey]: targetWorkspaceId }))
      }
      setSessionsByPr((prev) => {
        const cur = prev[targetPrKey] ?? []
        return { ...prev, [targetPrKey]: [created.id, ...cur.filter((id) => id !== created.id)] }
      })

      if (!isCurrentPr(targetPrKey)) return

      setLiveSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)])
      setActiveSessionId(created.id)
      setViewMode('chat')
      onClose()
    } catch (err) {
      if (!isCurrentPr(targetPrKey)) return
      const displayMsg = err instanceof Error ? err.message : String(err)
      setErrorMsg(displayMsg)
      notify({ level: 'error', title: t('pr.agent.create_failed'), description: displayMsg })
    } finally {
      if (isCurrentPr(targetPrKey)) {
        setCreating(false)
        setProgressStageKey(null)
      }
    }
  }

  const activeSession = liveSessions.find((s) => s.id === activeSessionId) ?? liveSessions[0] ?? null
  const matchedWorkspaces = workspaces.filter((w) => Boolean(remoteByWorkspaceId[w.id]))

  const handleCleanupActiveSession = useCallback(async () => {
    if (!activeSession || cleaningUp) return
    const targetPrKey = prKey
    const targetSessionId = activeSession.id
    setCleaningUp(true)
    try {
      const deleted = await api.delete({ ...target, id: targetSessionId })
      if (!deleted) return
      setSessionsByPr((prev) => {
        const cur = (prev[targetPrKey] ?? []).filter((id) => id !== targetSessionId)
        if (cur.length === 0) {
          const next = { ...prev }
          delete next[targetPrKey]
          return next
        }
        return { ...prev, [targetPrKey]: cur }
      })
      if (!isCurrentPr(targetPrKey)) return
      const remaining = liveSessionsRef.current.filter((s) => s.id !== targetSessionId)
      setLiveSessions((prev) => prev.filter((s) => s.id !== targetSessionId))
      setActiveSessionId((cur) => (cur === targetSessionId ? (remaining[0]?.id ?? null) : cur))
      if (remaining.length === 0) {
        setViewMode('setup')
      }
      notify({ level: 'success', title: t('pr.agent.cleanup_success') })
    } catch (err) {
      if (!isCurrentPr(targetPrKey)) return
      notify({
        level: 'error',
        title: t('pr.agent.cleanup_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      if (isCurrentPr(targetPrKey)) setCleaningUp(false)
    }
  }, [target, activeSession, api, cleaningUp, isCurrentPr, notify, prKey, setSessionsByPr, t])

  const selectedWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId) ?? null
  const isSelectedMatched = Boolean(selectedWorkspace && remoteByWorkspaceId[selectedWorkspace.id])
  const worktreeBlocked =
    headMovedError ||
    (useWorktree && (workspaceMatchState === 'loading' || workspaceMatchState === 'error' || !isSelectedMatched))

  const progressText =
    progressStageKey === 'worktree.progress.fetching'
      ? t('pr.agent.progress_fetching')
      : progressStageKey === 'worktree.progress.creating'
        ? t('pr.agent.progress_creating')
        : progressStageKey

  const failedSessionsBanner =
    failedSessionIds.length > 0 ? (
      <div
        data-testid="github-pr-agent-sessions-error"
        className="flex items-center justify-between gap-2 rounded-lg border border-warning-border bg-warning-subtle px-2.5 py-2 text-[11px] text-warning-subtle-foreground">
        <div className="flex min-w-0 items-center gap-1.5">
          <AlertCircle className="size-3.5 shrink-0" />
          <span className="min-w-0 break-words">
            {t('pr.agent.sessions_load_failed', { count: failedSessionIds.length })}
          </span>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          data-testid="github-pr-agent-retry-sessions"
          disabled={retryingSessions}
          onClick={() => void handleRetryFailedSessions()}
          className="h-6 shrink-0 gap-1 px-2 text-[11px]">
          {retryingSessions ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
          <span>{t('pr.agent.retry')}</span>
        </Button>
      </div>
    ) : null

  if (viewMode === 'chat' && activeSession) {
    const drawerToolbar = (
      <div className="flex h-10 w-full items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle px-3">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <Bot className="size-3.5 shrink-0 text-muted-foreground" />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="h-7 max-w-[200px] justify-start gap-1 px-1.5 text-xs font-medium">
                <span className="truncate">{activeSession.name}</span>
                <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-64">
              {liveSessions.map((session) => (
                <DropdownMenuItem
                  key={session.id}
                  onSelect={() => setActiveSessionId(session.id)}
                  className="flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{session.name}</div>
                    {session.environmentName && (
                      <div className="truncate text-[10px] text-muted-foreground">{session.environmentName}</div>
                    )}
                  </div>
                  {session.id === activeSession.id && <Check className="size-3.5 shrink-0 text-muted-foreground" />}
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onSelect={() => {
                  setErrorMsg(null)
                  setViewMode('setup')
                }}
                className="gap-1.5 text-xs font-medium">
                <Plus className="size-3.5" />
                <span>{t('pr.agent.new_session')}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={cleaningUp}
                onSelect={() => void handleCleanupActiveSession()}
                className="gap-1.5 text-xs text-destructive focus:text-destructive">
                <Trash2 className="size-3.5" />
                <span>
                  {t(activeSession.environmentId ? 'pr.agent.cleanup_with_worktree' : 'pr.agent.cleanup_session')}
                </span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          {activeSession.environmentName && (
            <Tooltip content={activeSession.workspacePath ?? undefined} asChild>
              <Badge
                variant="outline"
                className="hidden h-5 max-w-[130px] shrink-0 gap-1 truncate px-1.5 text-[10px] sm:inline-flex">
                <GitBranch className="size-2.5 shrink-0" />
                <span className="truncate">{activeSession.environmentName}</span>
              </Badge>
            </Tooltip>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip
            content={t(
              activeSession.environmentId ? 'pr.agent.cleanup_with_worktree_tooltip' : 'pr.agent.cleanup_tooltip'
            )}
            asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="github-pr-agent-cleanup-btn"
              disabled={cleaningUp}
              aria-label={t(
                activeSession.environmentId ? 'pr.agent.cleanup_with_worktree_tooltip' : 'pr.agent.cleanup_tooltip'
              )}
              onClick={() => void handleCleanupActiveSession()}
              className="h-7 gap-1 px-2 text-xs text-muted-foreground hover:text-destructive">
              {cleaningUp ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
              <span className="hidden sm:inline">{t('pr.agent.cleanup')}</span>
            </Button>
          </Tooltip>
          <Tooltip content={t('pr.agent.open_in_host')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('pr.agent.open_in_host')}
              onClick={() =>
                void api
                  .open({ ...target, id: activeSession.id })
                  .catch(() => notify({ level: 'error', title: t('toast.action_failed') }))
              }
              className="text-muted-foreground">
              <ExternalLink className="size-3.5" />
            </Button>
          </Tooltip>
          <Tooltip content={t('pr.agent.close_drawer')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('pr.agent.close_drawer')}
              onClick={onClose}
              className="text-muted-foreground">
              <X className="size-3.5" />
            </Button>
          </Tooltip>
        </div>
      </div>
    )

    return (
      <div data-testid="github-pr-agent-drawer" className="flex h-full min-h-0 flex-col bg-background">
        {failedSessionsBanner && <div className="shrink-0 px-3 pt-2">{failedSessionsBanner}</div>}
        {drawerToolbar}
        <div className="flex flex-1 flex-col items-center justify-center gap-3">
          <Bot className="size-6 text-muted-foreground" />
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void api
                .chat({ ...target, id: activeSession.id })
                .then(onClose)
                .catch(() => notify({ level: 'error', title: t('toast.action_failed') }))
            }>
            {t('pr.agent.back_to_chat')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div data-testid="github-pr-agent-drawer" className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          {liveSessions.length > 0 && (
            <Tooltip content={t('pr.agent.back_to_chat')} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t('pr.agent.back_to_chat')}
                onClick={() => setViewMode('chat')}
                className="size-6 text-muted-foreground">
                <ArrowLeft className="size-3.5" />
              </Button>
            </Tooltip>
          )}
          <Bot className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="truncate text-xs font-medium text-foreground">
            {t('pr.agent.setup_title', { number: detail.number })}
          </span>
        </div>
        <Tooltip content={t('pr.agent.close_drawer')} asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('pr.agent.close_drawer')}
            onClick={onClose}
            className="text-muted-foreground">
            <X className="size-3.5" />
          </Button>
        </Tooltip>
      </div>

      {loadingInit ? (
        <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <span>{t('pr.agent.loading')}</span>
        </div>
      ) : (
        <div className="flex-1 space-y-4 overflow-y-auto p-4 text-xs">
          <p className="leading-relaxed text-muted-foreground">{t('pr.agent.setup_description')}</p>

          {failedSessionsBanner}

          {/* Local Repository / Workspace Selection */}
          <div className="space-y-2 rounded-lg border border-border bg-card p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-foreground">{t('pr.agent.workspace_label')}</span>
              {isSelectedMatched && (
                <Badge
                  variant="outline"
                  className="h-4 border-success-border bg-success-subtle px-1.5 text-[10px] text-success-subtle-foreground">
                  {t('pr.agent.workspace_matched')}
                </Badge>
              )}
            </div>

            {workspaces.length > 0 ? (
              <div className="space-y-1.5">
                {workspaceMatchState === 'error' ? (
                  <div
                    data-testid="github-pr-agent-match-error"
                    className="flex items-start justify-between gap-2 rounded-md border border-error-border bg-error-subtle p-2 text-[11px] text-error-subtle-foreground">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p>{t('pr.agent.match_failed', { repo: `${owner}/${repo}` })}</p>
                      {workspaceMatchError && <p className="break-words">{workspaceMatchError}</p>}
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid="github-pr-agent-retry-match"
                      disabled={creating || cloning}
                      onClick={() => void refreshWorkspacesAndMatches(selectedWorkspaceId || undefined)}
                      className="h-6 shrink-0 gap-1 px-2 text-[11px]">
                      <RefreshCw className="size-3" />
                      <span>{t('pr.agent.retry')}</span>
                    </Button>
                  </div>
                ) : matchedWorkspaces.length === 0 ? (
                  <p className="text-[11px] text-warning">
                    {t('pr.agent.no_matched_workspace', { repo: `${owner}/${repo}` })}
                  </p>
                ) : useWorktree && selectedWorkspace && !isSelectedMatched ? (
                  <p className="text-[11px] text-warning">
                    {t('pr.agent.workspace_unmatched_selected', { repo: `${owner}/${repo}` })}
                  </p>
                ) : null}
                <Select value={selectedWorkspaceId} onValueChange={setSelectedWorkspaceId}>
                  <SelectTrigger size="sm" aria-label={t('pr.agent.workspace_label')} className="w-full text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {workspaces.map((ws) => {
                      const remote = remoteByWorkspaceId[ws.id]
                      return (
                        <SelectItem key={ws.id} value={ws.id} className="text-xs">
                          <span className="truncate">{ws.name}</span>
                          {remote && <span className="text-muted-foreground">{remote}</span>}
                        </SelectItem>
                      )
                    })}
                  </SelectContent>
                </Select>
                {selectedWorkspace && (
                  <div className="flex items-center gap-1.5 truncate font-mono text-[11px] text-muted-foreground">
                    <FolderGit2 className="size-3 shrink-0" />
                    <span className="truncate">{selectedWorkspace.path}</span>
                  </div>
                )}
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">{t('pr.agent.no_workspaces')}</p>
            )}

            <div className="flex flex-wrap gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={cloning || creating}
                onClick={() => void handlePickFolder()}
                className="h-7 gap-1.5 text-xs">
                <FolderOpen className="size-3.5" />
                <span>{t('pr.agent.pick_folder')}</span>
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={cloning || creating}
                onClick={() => void handleCloneRepo()}
                className="h-7 gap-1.5 text-xs">
                {cloning ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}
                <span>{t('pr.agent.clone_repo', { repo: `${owner}/${repo}` })}</span>
              </Button>
            </div>
          </div>

          {/* Host Agent Selection */}
          <div className="space-y-2 rounded-lg border border-border bg-card p-3">
            <label htmlFor="github-pr-agent-select" className="block font-medium text-foreground">
              {t('pr.agent.agent_label')}
            </label>
            {agents.length > 0 ? (
              <Select value={selectedAgentId} onValueChange={setSelectedAgentId}>
                <SelectTrigger id="github-pr-agent-select" size="sm" className="w-full text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {agents.map((agent) => (
                    <SelectItem key={agent.id} value={agent.id} className="text-xs">
                      {agent.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : (
              <p className="text-[11px] text-warning">{t('pr.agent.no_agents')}</p>
            )}
          </div>

          {/* Worktree Isolation Option */}
          <div className="space-y-2 rounded-lg border border-border bg-card p-3">
            <label className="flex cursor-pointer items-start gap-2 select-none">
              <Checkbox
                checked={useWorktree}
                onCheckedChange={(checked) => handleToggleWorktree(Boolean(checked))}
                className="mt-0.5"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="font-medium text-foreground">{t('pr.agent.worktree_checkbox')}</div>
                <div className="text-[11px] text-muted-foreground">{t('pr.agent.worktree_hint')}</div>
                {useWorktree && (
                  <div className="inline-flex items-center gap-1 rounded border border-border-subtle bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                    <GitBranch className="size-3 text-info" />
                    <span>{targetBranch}</span>
                  </div>
                )}
              </div>
            </label>
          </div>

          {(errorMsg || headMovedError) && (
            <div className="flex max-h-36 items-start gap-2 overflow-y-auto rounded-lg border border-error-border bg-error-subtle p-2.5 text-[11px] text-error-subtle-foreground">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <div className="min-w-0 flex-1 space-y-1.5">
                {errorMsg && <span className="block break-words whitespace-pre-wrap">{errorMsg}</span>}
                {headMovedError && <span className="block">{t('pr.agent.head_moved')}</span>}
                {headMovedError && onRefreshDetail && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="github-pr-agent-refresh-pr"
                    disabled={refreshingDetail || creating}
                    onClick={() => void handleRefreshPr()}
                    className="h-6 gap-1 px-2 text-[11px]">
                    {refreshingDetail ? <Loader2 className="size-3 animate-spin" /> : <RefreshCw className="size-3" />}
                    <span>{t('pr.agent.refresh_pr')}</span>
                  </Button>
                )}
              </div>
            </div>
          )}

          <Button
            type="button"
            data-testid="github-pr-agent-create"
            disabled={creating || cloning || !selectedAgentId || !selectedWorkspaceId || worktreeBlocked}
            onClick={() => void handleCreateSession()}
            className="h-8 w-full gap-1.5 text-xs">
            {creating && <Loader2 className="size-3.5 animate-spin" />}
            <span>
              {creating && progressText
                ? progressText
                : useWorktree
                  ? t('pr.agent.create_worktree_session')
                  : t('pr.agent.create_session')}
            </span>
          </Button>
        </div>
      )}
    </div>
  )
}
