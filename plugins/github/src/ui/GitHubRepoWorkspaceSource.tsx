import {
  Archive,
  Check,
  FolderGit2,
  GitBranch,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Terminal,
  TriangleAlert
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { usePluginRpcClient, usePluginTranslation, useWorkspace } from '@cherrystudio/plugin-sdk/ui'
import type { AgentWorkspaceSourceProps } from '@cherrystudio/plugin-sdk/ui/agent'
import { Badge, Button, Input, ScrollArea } from '@cherrystudio/ui'

import type { AccountRepoItem, GhAuthStatus, GitHubRpcContract } from '../server/rpcContract'

function normalizeLocalPathForMatch(targetPath: string): string {
  return targetPath.replace(/[\\/]+$/, '').toLowerCase()
}

function RepoOwnerAvatar({
  avatarUrl,
  isPrivate
}: {
  readonly avatarUrl?: string | null
  readonly isPrivate: boolean
}) {
  const [failed, setFailed] = useState(false)
  if (avatarUrl && !failed) {
    return (
      <img
        src={avatarUrl}
        alt=""
        aria-hidden="true"
        referrerPolicy="no-referrer"
        width={14}
        height={14}
        onError={() => setFailed(true)}
        className="size-3.5 shrink-0 rounded-[3px] object-cover"
      />
    )
  }
  return isPrivate ? <Lock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /> : null
}

export function GitHubRepoWorkspaceSource({ disabled, onDraftChange }: AgentWorkspaceSourceProps) {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const workspaceApi = useWorkspace()
  const workspaceApiRef = useRef(workspaceApi)
  workspaceApiRef.current = workspaceApi
  const { t } = usePluginTranslation()
  const tRef = useRef(t)
  tRef.current = t

  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [auth, setAuth] = useState<GhAuthStatus | null>(null)
  const [items, setItems] = useState<readonly AccountRepoItem[]>([])
  const [reposRoot, setReposRoot] = useState<string>('~/.cherrystudio/repos')
  const [existingWorkspacePaths, setExistingWorkspacePaths] = useState<ReadonlySet<string>>(() => new Set())
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedNameWithOwner, setSelectedNameWithOwner] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const requestSeqRef = useRef(0)
  const activeAbortRef = useRef<AbortController | null>(null)

  const loadRepos = useCallback(
    async (force = false) => {
      activeAbortRef.current?.abort()
      const controller = new AbortController()
      activeAbortRef.current = controller
      const seq = ++requestSeqRef.current

      if (force) {
        setRefreshing(true)
      } else {
        setLoading(true)
        setErrorMessage(null)
      }

      try {
        const authStatus = await client.auth.status({ force }, { signal: controller.signal })
        if (controller.signal.aborted || seq !== requestSeqRef.current) return
        setAuth(authStatus)

        if (!authStatus.installed || !authStatus.authenticated) {
          setErrorMessage(null)
          setItems([])
          return
        }

        const [repoResult, registeredWorkspaces] = await Promise.all([
          client.repos.list({ limit: 100, force }, { signal: controller.signal }),
          workspaceApiRef.current?.list().catch(() => []) ?? Promise.resolve([])
        ])
        if (controller.signal.aborted || seq !== requestSeqRef.current) return

        setErrorMessage(null)
        setItems(repoResult.items)
        setReposRoot(repoResult.reposRoot)
        setExistingWorkspacePaths(new Set(registeredWorkspaces.map((ws) => normalizeLocalPathForMatch(ws.path))))
        setSelectedNameWithOwner((prev) =>
          prev && repoResult.items.some((item) => item.nameWithOwner === prev) ? prev : null
        )
      } catch (err) {
        if (controller.signal.aborted || seq !== requestSeqRef.current) return
        setErrorMessage(err instanceof Error ? err.message : String(err))
      } finally {
        if (!controller.signal.aborted && seq === requestSeqRef.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [client]
  )

  useEffect(() => {
    void loadRepos(false)
    return () => {
      activeAbortRef.current?.abort()
    }
  }, [loadRepos])

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return items
    return items.filter(
      (item) => item.nameWithOwner.toLowerCase().includes(q) || (item.description?.toLowerCase().includes(q) ?? false)
    )
  }, [items, searchQuery])

  const selectedItem = useMemo(
    () => items.find((item) => item.nameWithOwner === selectedNameWithOwner) ?? null,
    [items, selectedNameWithOwner]
  )

  useEffect(() => {
    if (!selectedItem) {
      onDraftChange({
        canSubmit: false,
        prepare: async () => {
          throw new Error(tRef.current('workspace.source.github_repo.select_required'))
        }
      })
      return
    }

    const { owner, repo, localPath, ownerAvatarUrl } = selectedItem
    const suggestedIcon = ownerAvatarUrl?.trim() ? `url:${ownerAvatarUrl.trim()}` : undefined
    onDraftChange({
      canSubmit: true,
      suggestedName: repo,
      ...(suggestedIcon ? { suggestedIcon } : {}),
      targetPathPreview: localPath,
      prepare: async (signal) => {
        const cloned = await client.repos.clone({ owner, repo }, { signal })
        return {
          path: cloned.path,
          suggestedName: repo,
          ...(suggestedIcon ? { suggestedIcon } : {})
        }
      }
    })
  }, [client, onDraftChange, selectedItem])

  if (errorMessage) {
    return (
      <div className="flex min-h-60 flex-col">
        <div className="flex flex-1 items-center justify-between gap-3 rounded-lg border border-error-border bg-error-subtle px-3.5 py-3 text-error-subtle-foreground text-xs">
          <div className="flex min-w-0 items-start gap-2">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span className="min-w-0 break-words">{errorMessage}</span>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={refreshing}
            disabled={disabled || refreshing}
            onClick={() => void loadRepos(true)}
            className="shrink-0">
            {t('common.retry')}
          </Button>
        </div>
      </div>
    )
  }

  if (loading || !auth) {
    return (
      <div className="flex min-h-60 items-center justify-center gap-2 rounded-lg border border-border-subtle bg-background-subtle px-4 py-6 text-muted-foreground text-xs">
        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        <span>{t('common.loading')}</span>
      </div>
    )
  }

  if (!auth.installed || !auth.authenticated) {
    return (
      <div className="flex min-h-60 flex-col justify-between gap-3 rounded-lg border border-border-subtle bg-background-subtle p-3.5 text-xs">
        <div className="flex items-start gap-2.5">
          <Terminal className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
          <div className="min-w-0 space-y-1.5">
            <p className="font-medium text-foreground">
              {auth.installed ? t('setup.login_title') : t('setup.install_title')}
            </p>
            <p className="text-muted-foreground">{auth.installed ? t('setup.login_hint') : t('setup.install_hint')}</p>
            <pre className="overflow-x-auto rounded-md bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground">
              {auth.installed ? 'gh auth login' : 'brew install gh\ngh auth login'}
            </pre>
          </div>
        </div>
        <div className="flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            loading={refreshing}
            disabled={disabled || refreshing}
            onClick={() => void loadRepos(true)}>
            {t('common.recheck')}
          </Button>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-60 flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <div className="relative flex-1">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
            aria-hidden="true"
          />
          <Input
            value={searchQuery}
            disabled={disabled}
            placeholder={t('workspace.source.github_repo.search_placeholder')}
            onChange={(event) => setSearchQuery(event.target.value)}
            className="pl-8 text-xs"
          />
        </div>
        <Button
          type="button"
          variant="outline"
          size="icon-sm"
          disabled={disabled || refreshing}
          aria-label={t('common.refresh')}
          onClick={() => void loadRepos(true)}
          className="size-9 shrink-0">
          <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} aria-hidden="true" />
        </Button>
      </div>

      <ScrollArea className="h-52 rounded-lg border border-border-subtle bg-background-subtle">
        {filteredItems.length === 0 ? (
          <div className="flex h-48 items-center justify-center px-4 text-center text-muted-foreground text-xs">
            {searchQuery.trim()
              ? t('workspace.source.github_repo.empty_search')
              : t('workspace.source.github_repo.empty')}
          </div>
        ) : (
          <div
            role="listbox"
            aria-label={t('workspace.source.github_repo.label')}
            className="flex flex-col gap-1 p-1.5">
            {filteredItems.map((item) => {
              const selected = item.nameWithOwner === selectedNameWithOwner
              const alreadyAdded = existingWorkspacePaths.has(normalizeLocalPathForMatch(item.localPath))
              return (
                <button
                  key={item.nameWithOwner}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  disabled={disabled}
                  onClick={() => setSelectedNameWithOwner(item.nameWithOwner)}
                  className={`flex w-full cursor-pointer flex-col gap-1 rounded-md border px-2.5 py-2 text-left transition-colors ${
                    selected
                      ? 'border-border-selected bg-accent text-foreground'
                      : 'border-transparent bg-transparent hover:bg-muted/60'
                  }`}>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {selected ? (
                        <Check className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                      ) : (
                        <RepoOwnerAvatar avatarUrl={item.ownerAvatarUrl} isPrivate={item.isPrivate} />
                      )}
                      <span className="truncate font-medium text-foreground text-xs">{item.nameWithOwner}</span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {item.isPrivate ? (
                        <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
                          {t('workspace.source.github_repo.private')}
                        </Badge>
                      ) : null}
                      {item.isArchived ? (
                        <Badge variant="outline" className="h-4 gap-0.5 px-1.5 text-[10px]">
                          <Archive className="size-2.5" aria-hidden="true" />
                          {t('workspace.source.github_repo.archived')}
                        </Badge>
                      ) : null}
                      {alreadyAdded ? (
                        <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                          {t('workspace.source.github_repo.added')}
                        </Badge>
                      ) : item.isCloned ? (
                        <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">
                          {t('workspace.source.github_repo.cloned')}
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  {item.description || item.defaultBranch ? (
                    <div className="flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
                      <span className="min-w-0 truncate">{item.description ?? ''}</span>
                      {item.defaultBranch ? (
                        <span className="flex shrink-0 items-center gap-1 font-mono">
                          <GitBranch className="size-3" aria-hidden="true" />
                          {item.defaultBranch}
                        </span>
                      ) : null}
                    </div>
                  ) : null}
                </button>
              )
            })}
          </div>
        )}
      </ScrollArea>

      <div className="flex items-center gap-1.5 px-0.5 text-muted-foreground text-xs">
        <FolderGit2 className="size-3.5 shrink-0" aria-hidden="true" />
        <span
          title={selectedItem ? selectedItem.localPath : reposRoot}
          className={selectedItem ? 'min-w-0 truncate font-mono text-foreground' : 'min-w-0 truncate font-mono'}>
          {selectedItem ? selectedItem.localPath : reposRoot}
        </span>
      </div>
    </div>
  )
}
