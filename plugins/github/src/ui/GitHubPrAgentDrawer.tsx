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
  Trash2,
  X
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { useHostActions, usePersistCache, usePluginRpcClient, usePluginTranslation } from '@cherrystudio/plugin-sdk/ui'
import {
  type HostAgentSessionSummary,
  type HostAgentSummary,
  type HostAgentWorkspaceSummary,
  useAgentHost
} from '@cherrystudio/plugin-sdk/ui/agent'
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

import type { AccountPullRequestDetail, GitHubRpcContract } from '../server/rpcContract'

const VCS_PLUGIN_ID = 'builtin.vcs'
const WORKTREE_PROVISIONER_ID = 'worktree'

export function buildPrWorktreeBranchName(prNumber: number, headRefName: string): string {
  const slug = headRefName
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 48)
    .replace(/[.-]+$/g, '')
  return slug ? `pr/${prNumber}-${slug}` : `pr/${prNumber}`
}

export function GitHubPrAgentDrawer({
  prKey,
  owner,
  repo,
  detail,
  onClose
}: {
  readonly prKey: string
  readonly owner: string
  readonly repo: string
  readonly detail: Pick<AccountPullRequestDetail, 'number' | 'title' | 'headRefName'>
  readonly onClose: () => void
}) {
  const agentHost = useAgentHost()
  const client = usePluginRpcClient<GitHubRpcContract>()
  const host = useHostActions()
  const { t } = usePluginTranslation()

  const [sessionsByPr, setSessionsByPr] = usePersistCache<Record<string, readonly string[]>>('pr_agent_sessions', {})
  const [workspaceByRepo, setWorkspaceByRepo] = usePersistCache<Record<string, string>>('pr_repo_workspaces', {})

  const repoKey = `${owner}/${repo}`.toLowerCase()
  const storedSessionIds = useMemo(() => sessionsByPr[prKey] ?? [], [prKey, sessionsByPr])

  const [loadingInit, setLoadingInit] = useState(true)
  const [agents, setAgents] = useState<readonly HostAgentSummary[]>([])
  const [workspaces, setWorkspaces] = useState<readonly HostAgentWorkspaceSummary[]>([])
  const [remoteByWorkspaceId, setRemoteByWorkspaceId] = useState<Readonly<Record<string, string>>>({})
  const [liveSessions, setLiveSessions] = useState<readonly HostAgentSessionSummary[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<'chat' | 'setup'>('setup')

  const [selectedAgentId, setSelectedAgentId] = useState<string>('')
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>('')
  const [useWorktree, setUseWorktree] = useState(true)
  const [cloning, setCloning] = useState(false)
  const [creating, setCreating] = useState(false)
  const [cleaningUp, setCleaningUp] = useState(false)
  const [progressStageKey, setProgressStageKey] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const targetBranch = useMemo(
    () => buildPrWorktreeBranchName(detail.number, detail.headRefName),
    [detail.headRefName, detail.number]
  )

  const refreshWorkspacesAndMatches = useCallback(
    async (preferredWorkspaceId?: string) => {
      if (!agentHost) return
      const wsList = await agentHost.listWorkspaces()
      setWorkspaces(wsList)
      const matched =
        wsList.length > 0
          ? await client.inbox
              .matchLocalWorkspaces({ owner, repo, workspacePaths: wsList.map((w) => w.path) })
              .catch(() => ({ matches: [] }))
          : { matches: [] }
      const byPath = new Map(matched.matches.map((m) => [m.path, m.remoteName]))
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

      const remembered = preferredWorkspaceId ?? workspaceByRepo[repoKey]
      const validIds = new Set(wsList.map((w) => w.id))
      if (remembered && validIds.has(remembered)) {
        setSelectedWorkspaceId(remembered)
      } else if (matchedIds.length > 0) {
        setSelectedWorkspaceId(matchedIds[0])
      } else if (wsList.length > 0) {
        setSelectedWorkspaceId((cur) => (cur && validIds.has(cur) ? cur : wsList[0].id))
      } else {
        setSelectedWorkspaceId('')
      }
    },
    [agentHost, client.inbox, owner, repo, repoKey, workspaceByRepo]
  )

  const latestInitDepsRef = useRef({
    agentHost,
    refreshWorkspacesAndMatches,
    setSessionsByPr,
    storedSessionIds
  })
  latestInitDepsRef.current = {
    agentHost,
    refreshWorkspacesAndMatches,
    setSessionsByPr,
    storedSessionIds
  }

  useEffect(() => {
    const {
      agentHost: currentHost,
      refreshWorkspacesAndMatches: refreshWorkspaces,
      setSessionsByPr: persistSessionsByPr,
      storedSessionIds: initialSessionIds
    } = latestInitDepsRef.current
    if (!currentHost) {
      setLoadingInit(false)
      return
    }
    let cancelled = false
    setLoadingInit(true)
    setErrorMsg(null)

    void (async () => {
      try {
        const [agentList, sessionResults] = await Promise.all([
          currentHost.listAgents(),
          Promise.all(initialSessionIds.map((id) => currentHost.getSession(id).catch(() => null)))
        ])
        if (cancelled) return

        setAgents(agentList)
        setSelectedAgentId((cur) => (cur && agentList.some((a) => a.id === cur) ? cur : (agentList[0]?.id ?? '')))

        const resolved = sessionResults.filter((s): s is HostAgentSessionSummary => s !== null)
        setLiveSessions(resolved)
        if (resolved.length !== initialSessionIds.length) {
          const validIds = resolved.map((s) => s.id)
          persistSessionsByPr((prev) => ({ ...prev, [prKey]: validIds }))
        }

        if (resolved.length > 0) {
          setActiveSessionId((cur) => (cur && resolved.some((s) => s.id === cur) ? cur : resolved[0].id))
          setViewMode('chat')
        } else {
          setActiveSessionId(null)
          setViewMode('setup')
        }

        await refreshWorkspaces()
      } catch (err) {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : String(err))
        }
      } finally {
        if (!cancelled) setLoadingInit(false)
      }
    })()

    return () => {
      cancelled = true
    }
  }, [prKey])

  const handlePickFolder = async () => {
    if (!agentHost) return
    setErrorMsg(null)
    try {
      const picked = await agentHost.pickFolder()
      if (!picked) return
      const registered = await agentHost.registerWorkspace(picked)
      setWorkspaceByRepo((prev) => ({ ...prev, [repoKey]: registered.id }))
      await refreshWorkspacesAndMatches(registered.id)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMsg(msg)
      host.notify({ level: 'error', title: t('pr.agent.workspace_error'), description: msg })
    }
  }

  const handleCloneRepo = async () => {
    if (!agentHost) return
    setCloning(true)
    setErrorMsg(null)
    try {
      const cloned = await client.inbox.cloneRepo({ owner, repo })
      const registered = await agentHost.registerWorkspace(cloned.path, `${owner}/${repo}`)
      setWorkspaceByRepo((prev) => ({ ...prev, [repoKey]: registered.id }))
      await refreshWorkspacesAndMatches(registered.id)
      host.notify({
        level: 'success',
        title: t('pr.agent.clone_success', { repo: `${owner}/${repo}` })
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMsg(msg)
      host.notify({ level: 'error', title: t('pr.agent.clone_failed'), description: msg })
    } finally {
      setCloning(false)
    }
  }

  const handleCreateSession = async () => {
    if (!agentHost || !selectedAgentId || !selectedWorkspaceId) return
    setCreating(true)
    setErrorMsg(null)
    setProgressStageKey(useWorktree ? 'worktree.progress.fetching' : null)

    const operationId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `pr-agent-${Date.now()}-${Math.random().toString(16).slice(2)}`

    const unsubscribe = agentHost.subscribeProvisionProgress(operationId, (prog) => {
      setProgressStageKey(prog.stageKey)
    })

    try {
      const fetchRemote = remoteByWorkspaceId[selectedWorkspaceId] || 'origin'
      const created = await agentHost.createSession({
        operationId,
        agentId: selectedAgentId,
        name: `PR #${detail.number}: ${detail.title}`.slice(0, 120),
        workspaceId: selectedWorkspaceId,
        provisioner: useWorktree
          ? {
              pluginId: VCS_PLUGIN_ID,
              provisionerId: WORKTREE_PROVISIONER_ID,
              options: {
                branch: targetBranch,
                fetchRemote,
                fetchRef: `refs/pull/${detail.number}/head`,
                allowBranchFallback: true
              }
            }
          : undefined
      })

      setWorkspaceByRepo((prev) => ({ ...prev, [repoKey]: selectedWorkspaceId }))
      setLiveSessions((prev) => [created, ...prev.filter((s) => s.id !== created.id)])
      setSessionsByPr((prev) => {
        const cur = prev[prKey] ?? []
        return { ...prev, [prKey]: [created.id, ...cur.filter((id) => id !== created.id)] }
      })
      setActiveSessionId(created.id)
      setViewMode('chat')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      setErrorMsg(msg)
      host.notify({ level: 'error', title: t('pr.agent.create_failed'), description: msg })
    } finally {
      unsubscribe()
      setCreating(false)
      setProgressStageKey(null)
    }
  }

  const activeSession = liveSessions.find((s) => s.id === activeSessionId) ?? liveSessions[0] ?? null
  const matchedWorkspaces = workspaces.filter((w) => Boolean(remoteByWorkspaceId[w.id]))

  const handleCleanupActiveSession = useCallback(async () => {
    if (!agentHost?.deleteSessionWithCleanup || !activeSession || cleaningUp) return
    setCleaningUp(true)
    try {
      const deleted = await agentHost.deleteSessionWithCleanup(activeSession.id)
      if (!deleted) return
      const remaining = liveSessions.filter((s) => s.id !== activeSession.id)
      setLiveSessions(remaining)
      setSessionsByPr((prev) => {
        const cur = (prev[prKey] ?? []).filter((id) => id !== activeSession.id)
        if (cur.length === 0) {
          const next = { ...prev }
          delete next[prKey]
          return next
        }
        return { ...prev, [prKey]: cur }
      })
      if (remaining.length > 0) {
        setActiveSessionId(remaining[0].id)
      } else {
        setActiveSessionId(null)
        setViewMode('setup')
      }
      host.notify({ level: 'success', title: t('pr.agent.cleanup_success') })
    } catch (err) {
      host.notify({
        level: 'error',
        title: t('pr.agent.cleanup_failed'),
        description: err instanceof Error ? err.message : String(err)
      })
    } finally {
      setCleaningUp(false)
    }
  }, [activeSession, agentHost, cleaningUp, host, liveSessions, prKey, setSessionsByPr, t])
  const selectedWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId) ?? null
  const isSelectedMatched = Boolean(selectedWorkspace && remoteByWorkspaceId[selectedWorkspace.id])

  const progressText =
    progressStageKey === 'worktree.progress.fetching'
      ? t('pr.agent.progress_fetching')
      : progressStageKey === 'worktree.progress.creating'
        ? t('pr.agent.progress_creating')
        : progressStageKey

  if (!agentHost) {
    return (
      <div
        data-testid="github-pr-agent-drawer"
        className="flex h-full flex-col items-center justify-center p-6 text-center text-xs text-muted-foreground">
        {t('pr.agent.unavailable')}
      </div>
    )
  }

  if (viewMode === 'chat' && activeSession) {
    const EmbeddedChat = agentHost.EmbeddedChat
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
              {agentHost.deleteSessionWithCleanup && (
                <>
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
                </>
              )}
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
          {agentHost.deleteSessionWithCleanup && (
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
          )}
          <Tooltip content={t('pr.agent.open_in_host')} asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('pr.agent.open_in_host')}
              onClick={() => agentHost.openSessionInHost(activeSession.id)}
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
        <EmbeddedChat key={activeSession.id} sessionId={activeSession.id} toolbar={drawerToolbar} />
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
                {matchedWorkspaces.length === 0 && (
                  <p className="text-[11px] text-warning">
                    {t('pr.agent.no_matched_workspace', { repo: `${owner}/${repo}` })}
                  </p>
                )}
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
                onCheckedChange={(checked) => setUseWorktree(Boolean(checked))}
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

          {errorMsg && (
            <div className="flex max-h-36 items-start gap-2 overflow-y-auto rounded-lg border border-error-border bg-error-subtle p-2.5 text-[11px] text-error-subtle-foreground">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">{errorMsg}</span>
            </div>
          )}

          <Button
            type="button"
            data-testid="github-pr-agent-create"
            disabled={creating || cloning || !selectedAgentId || !selectedWorkspaceId}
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
