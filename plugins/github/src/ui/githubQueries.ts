import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'

import {
  usePluginQuery,
  usePluginRpcClient,
  type PluginEventToken,
  type PluginQueryEventSubscription,
  type PluginQueryOptions,
  type PluginQueryResult
} from '@cherrystudio/plugin-sdk/ui'
import { vcsTargetBranchChangedEvent } from '@cherrystudio/plugin-vcs/contract'

import { githubEvents } from '../events'
import type {
  AccountPullRequestDetail,
  AccountPullRequestInbox,
  ExpectedGitHubRepo,
  GhAuthStatus,
  GitHubRpcContract,
  PullRequestDetail,
  WorkspaceGitHubStatus
} from '../server/rpcContract'
import { type SessionBoundPrRef, subscribeGitHubWorkspaceRefresh } from './events'
import {
  countPullRequestChecksByState,
  dedupeSessionOverviewPrEntries,
  prInboxCacheKey,
  type SessionOverviewPrEntry,
  sessionOverviewPrKey,
  subscribeGitHubCacheCleared,
  subscribeGitHubPrCacheReset
} from './githubDataCache'

export const GITHUB_AUTH_EVENTS = [githubEvents.tokens['github.auth.changed']] as const

export const GITHUB_PR_EVENTS = [
  githubEvents.tokens['github.pr.updated'],
  githubEvents.tokens['github.pr.merged'],
  githubEvents.tokens['github.auth.changed']
] as const

export const GITHUB_WORKSPACE_EVENTS = [
  githubEvents.tokens['github.pr.updated'],
  githubEvents.tokens['github.pr.merged'],
  githubEvents.tokens['github.auth.changed'],
  vcsTargetBranchChangedEvent
] as const

let prResetVersion = 0
const prResetListeners = new Set<() => void>()

function bumpPrResetVersion(): void {
  prResetVersion += 1
  for (const listener of [...prResetListeners]) listener()
}

subscribeGitHubPrCacheReset(bumpPrResetVersion)
subscribeGitHubCacheCleared(bumpPrResetVersion)

function subscribePrResetVersion(listener: () => void): () => void {
  prResetListeners.add(listener)
  return () => prResetListeners.delete(listener)
}

function useGitHubPrResetVersion(): number {
  return useSyncExternalStore(
    subscribePrResetVersion,
    () => prResetVersion,
    () => prResetVersion
  )
}

function matchesWorkspacePrEvent(
  payload: { readonly workspacePath?: string } | undefined,
  workspacePath: string | null | undefined
): boolean {
  if (!payload?.workspacePath || !workspacePath) return true
  return payload.workspacePath === workspacePath
}

function matchesRepoPrTarget(
  payload:
    | {
        readonly host?: string
        readonly workspacePath?: string
        readonly owner?: string
        readonly repo?: string
        readonly number?: number
      }
    | undefined,
  target: {
    readonly host?: string
    readonly workspacePath?: string
    readonly owner?: string
    readonly repo?: string
    readonly number?: number
  }
): boolean {
  if (!payload) return true
  const payloadHasRepo = Boolean(payload.owner && payload.repo)
  const targetHasRepo = Boolean(target.owner && target.repo)
  if (payloadHasRepo && targetHasRepo) {
    if (payload.host && target.host && payload.host.toLowerCase() !== target.host.toLowerCase()) {
      return false
    }
    if (payload.owner!.toLowerCase() !== target.owner!.toLowerCase()) {
      return false
    }
    if (payload.repo!.toLowerCase() !== target.repo!.toLowerCase()) {
      return false
    }
    if (payload.number !== undefined && target.number !== undefined && payload.number !== target.number) {
      return false
    }
    // Same remote PR matches across distinct worktrees/clones regardless of workspacePath.
    return true
  }
  if (payload.workspacePath && target.workspacePath && payload.workspacePath !== target.workspacePath) {
    return false
  }
  if (payload.owner && target.owner && payload.owner.toLowerCase() !== target.owner.toLowerCase()) {
    return false
  }
  if (payload.repo && target.repo && payload.repo.toLowerCase() !== target.repo.toLowerCase()) {
    return false
  }
  if (payload.number !== undefined && target.number !== undefined && payload.number !== target.number) {
    return false
  }
  return true
}

export function workspaceStatusQueryKey(workspacePath: string | null | undefined, sessionId?: string | null): string {
  return `workspace-status:${workspacePath ?? ''}\u0000${sessionId ?? ''}`
}

export function workspaceStatusToOverviewEntry(
  status: WorkspaceGitHubStatus | null | undefined
): SessionOverviewPrEntry | null {
  if (!status?.isGitHubRepo || !status.ghInstalled || !status.ghAuthenticated || !status.pr) return null
  const pr = status.pr
  return {
    host: status.host,
    owner: status.owner,
    repo: status.repo,
    number: pr.number,
    title: pr.title,
    state: pr.state,
    isDraft: pr.isDraft,
    checksFailed: pr.checksFailed,
    checksPending: pr.checksPending,
    checksPassed: pr.checksPassed,
    reviewDecision: pr.reviewDecision
  }
}

export function useWorkspaceGitHubStatusQuery(
  workspacePath: string | null | undefined,
  sessionId?: string | null,
  options?: {
    readonly enabled?: boolean
    readonly staleTimeMs?: number
    readonly refreshOn?: PluginQueryOptions<WorkspaceGitHubStatus>['refreshOn']
    readonly poll?: PluginQueryOptions<WorkspaceGitHubStatus>['poll']
    readonly runFetch?: (
      run: () => Promise<WorkspaceGitHubStatus>,
      signal: AbortSignal
    ) => Promise<WorkspaceGitHubStatus>
  }
): PluginQueryResult<WorkspaceGitHubStatus> {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const resetVersion = useGitHubPrResetVersion()
  const enabled = Boolean(workspacePath) && options?.enabled !== false
  const runFetch = options?.runFetch
  const resolvedRepoRef = useRef<{
    readonly knownNonGitHub: boolean
    readonly host?: string
    readonly owner?: string
    readonly repo?: string
  } | null>(null)
  const workspaceEvents = useMemo<readonly PluginQueryEventSubscription[]>(
    () => [
      {
        token: githubEvents.tokens['github.pr.updated'],
        match: (payload) => {
          if (resolvedRepoRef.current?.knownNonGitHub && !payload?.workspacePath) return false
          return matchesRepoPrTarget(payload, {
            workspacePath: workspacePath ?? undefined,
            host: resolvedRepoRef.current?.host,
            owner: resolvedRepoRef.current?.owner,
            repo: resolvedRepoRef.current?.repo
          })
        }
      },
      {
        token: githubEvents.tokens['github.pr.merged'],
        match: (payload) => {
          if (resolvedRepoRef.current?.knownNonGitHub && !payload?.workspacePath) return false
          return matchesRepoPrTarget(payload, {
            workspacePath: workspacePath ?? undefined,
            host: resolvedRepoRef.current?.host,
            owner: resolvedRepoRef.current?.owner,
            repo: resolvedRepoRef.current?.repo
          })
        }
      },
      githubEvents.tokens['github.auth.changed'],
      {
        token: vcsTargetBranchChangedEvent as PluginEventToken<{ readonly workspacePath?: string }>,
        force: true,
        match: (payload) => matchesWorkspacePrEvent(payload, workspacePath)
      }
    ],
    [workspacePath]
  )
  const query = usePluginQuery<WorkspaceGitHubStatus>({
    key: `${workspaceStatusQueryKey(workspacePath, sessionId)}\u0000v${resetVersion}`,
    enabled,
    staleTimeMs: options?.staleTimeMs ?? 30_000,
    events: workspaceEvents,
    refreshOn: options?.refreshOn,
    poll: options?.poll,
    fetcher: ({ signal, force }) => {
      const exec = () =>
        client.workspace.status(
          {
            workspacePath: workspacePath!,
            sessionId: sessionId ?? undefined,
            force
          },
          { signal }
        )
      return runFetch ? runFetch(exec, signal) : exec()
    }
  })

  resolvedRepoRef.current =
    query.data?.owner && query.data?.repo
      ? { knownNonGitHub: false, host: query.data.host ?? undefined, owner: query.data.owner, repo: query.data.repo }
      : query.data && !query.data.isGitHubRepo
        ? { knownNonGitHub: true }
        : null

  const { refresh } = query
  useEffect(() => {
    if (!enabled || !workspacePath) return
    return subscribeGitHubWorkspaceRefresh(workspacePath, () => {
      void refresh({ force: true })
    })
  }, [enabled, refresh, workspacePath])

  return query
}

export function useSessionBoundPrDetailsQuery(
  boundPrRefs: readonly SessionBoundPrRef[],
  options?: {
    readonly enabled?: boolean
    readonly staleTimeMs?: number
    readonly runFetch?: (
      run: () => Promise<readonly SessionOverviewPrEntry[]>,
      signal: AbortSignal
    ) => Promise<readonly SessionOverviewPrEntry[]>
  }
): PluginQueryResult<readonly SessionOverviewPrEntry[]> {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const resetVersion = useGitHubPrResetVersion()
  const runFetch = options?.runFetch
  const sortedKey = useMemo(() => {
    if (boundPrRefs.length === 0) return `bound-prs:empty\u0000v${resetVersion}`
    return `bound-prs:${boundPrRefs
      .map((ref) => sessionOverviewPrKey(ref))
      .sort()
      .join('\u0001')}\u0000v${resetVersion}`
  }, [boundPrRefs, resetVersion])

  const boundPrEvents = useMemo<readonly PluginQueryEventSubscription[]>(
    () => [
      {
        token: githubEvents.tokens['github.pr.updated'],
        match: (payload) => boundPrRefs.some((ref) => matchesRepoPrTarget(payload, ref))
      },
      {
        token: githubEvents.tokens['github.pr.merged'],
        match: (payload) => boundPrRefs.some((ref) => matchesRepoPrTarget(payload, ref))
      },
      githubEvents.tokens['github.auth.changed']
    ],
    [boundPrRefs]
  )

  return usePluginQuery<readonly SessionOverviewPrEntry[]>({
    key: sortedKey,
    enabled: boundPrRefs.length > 0 && options?.enabled !== false,
    staleTimeMs: options?.staleTimeMs ?? 30_000,
    events: boundPrEvents,
    fetcher: ({ signal, force }) => {
      const exec = async () => {
        const details = await Promise.all(
          boundPrRefs.map(async (ref) => {
            const detail = await client.inbox
              .detail(
                {
                  ...(ref.host ? { host: ref.host } : {}),
                  owner: ref.owner,
                  repo: ref.repo,
                  number: ref.number,
                  force
                },
                { signal }
              )
              .catch(() => null)
            return detail ? { detail, boundHost: ref.host } : null
          })
        )
        const entries: SessionOverviewPrEntry[] = []
        for (const resolved of details) {
          if (!resolved) continue
          const { detail, boundHost } = resolved
          entries.push({
            host: detail.host ?? boundHost,
            owner: detail.owner,
            repo: detail.repo,
            number: detail.number,
            title: detail.title,
            state: detail.state,
            isDraft: detail.isDraft,
            ...countPullRequestChecksByState(detail.checks),
            reviewDecision: detail.reviewDecision
          })
        }
        return dedupeSessionOverviewPrEntries(entries)
      }
      return runFetch ? runFetch(exec, signal) : exec()
    }
  })
}

export type PullRequestDetailQueryTarget =
  | {
      readonly mode: 'repo'
      readonly host?: string
      readonly owner: string
      readonly repo: string
      readonly number: number
    }
  | {
      readonly mode: 'workspace'
      readonly workspacePath: string
      readonly sessionId?: string
      readonly number: number
      readonly expectedRepo?: ExpectedGitHubRepo
    }

export function pullRequestDetailQueryKey(target: PullRequestDetailQueryTarget | null): string {
  if (!target) return 'pr-detail:none'
  if (target.mode === 'repo') {
    return `pr-detail:repo:${(target.host ?? '').toLowerCase()}\u0000${target.owner.toLowerCase()}/${target.repo.toLowerCase()}#${target.number}`
  }
  const repoScope = target.expectedRepo
    ? `${(target.expectedRepo.host ?? '').toLowerCase()}\u0000${target.expectedRepo.owner.toLowerCase()}/${target.expectedRepo.repo.toLowerCase()}`
    : ''
  return `pr-detail:ws:${target.workspacePath}\u0000${target.sessionId ?? ''}\u0000${repoScope}\u0000${target.number}`
}

export function usePullRequestDetailQuery(
  target: PullRequestDetailQueryTarget | null,
  options?: {
    readonly enabled?: boolean
    readonly staleTimeMs?: number
    readonly refreshOn?: PluginQueryOptions<PullRequestDetail | AccountPullRequestDetail | null>['refreshOn']
    readonly poll?: PluginQueryOptions<PullRequestDetail | AccountPullRequestDetail | null>['poll']
  }
): PluginQueryResult<PullRequestDetail | AccountPullRequestDetail | null> {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const resetVersion = useGitHubPrResetVersion()
  const enabled = Boolean(target) && options?.enabled !== false
  const detailEvents = useMemo<readonly PluginQueryEventSubscription[]>(() => {
    const matchTarget = (payload: {
      readonly host?: string
      readonly workspacePath?: string
      readonly owner?: string
      readonly repo?: string
      readonly number?: number
    }) => {
      if (!target) return false
      if (target.mode === 'repo') {
        return matchesRepoPrTarget(payload, {
          host: target.host,
          owner: target.owner,
          repo: target.repo,
          number: target.number
        })
      }
      return matchesRepoPrTarget(payload, {
        host: target.expectedRepo?.host,
        workspacePath: target.workspacePath,
        owner: target.expectedRepo?.owner,
        repo: target.expectedRepo?.repo,
        number: target.number
      })
    }
    return [
      { token: githubEvents.tokens['github.pr.updated'], match: matchTarget },
      { token: githubEvents.tokens['github.pr.merged'], match: matchTarget },
      githubEvents.tokens['github.auth.changed']
    ]
  }, [target])
  return usePluginQuery<PullRequestDetail | AccountPullRequestDetail | null>({
    key: `${pullRequestDetailQueryKey(target)}\u0000v${resetVersion}`,
    enabled,
    staleTimeMs: options?.staleTimeMs ?? 30_000,
    events: detailEvents,
    refreshOn: options?.refreshOn,
    poll: options?.poll,
    fetcher: ({ signal, force }) => {
      if (!target) return Promise.resolve(null)
      if (target.mode === 'repo') {
        return client.inbox.detail(
          {
            ...(target.host ? { host: target.host } : {}),
            owner: target.owner,
            repo: target.repo,
            number: target.number,
            force
          },
          { signal }
        )
      }
      return client.pr.detail(
        {
          workspacePath: target.workspacePath,
          number: target.number,
          sessionId: target.sessionId,
          expectedRepo: target.expectedRepo,
          force
        },
        { signal }
      )
    }
  })
}

export function useGitHubAuthStatusQuery(options?: {
  readonly enabled?: boolean
  readonly staleTimeMs?: number
}): PluginQueryResult<GhAuthStatus> {
  const client = usePluginRpcClient<GitHubRpcContract>()
  return usePluginQuery<GhAuthStatus>({
    key: 'auth-status',
    enabled: options?.enabled !== false,
    staleTimeMs: options?.staleTimeMs ?? 60_000,
    events: GITHUB_AUTH_EVENTS,
    fetcher: ({ signal, force }) => client.auth.status({ force }, { signal })
  })
}

export interface AccountPrInboxQueryParams {
  readonly identityKey: string
  readonly query: string
  readonly filter: 'all' | 'authored' | 'review_requested' | 'assigned' | 'mentioned'
  readonly state: 'OPEN' | 'MERGED' | 'CLOSED' | 'ALL'
  readonly sort: 'updated' | 'created' | 'comments'
  readonly repo?: string
  readonly author?: string
  readonly labels?: readonly string[]
  readonly draft?: 'all' | 'only' | 'hide'
  readonly review?: 'all' | 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NONE'
  readonly checks?: 'all' | 'SUCCESS' | 'FAILURE' | 'PENDING'
  readonly limit: number
}

export function useAccountPrInboxQuery(
  params: AccountPrInboxQueryParams | null,
  options?: {
    readonly enabled?: boolean
    readonly staleTimeMs?: number
    readonly refreshOn?: PluginQueryOptions<AccountPullRequestInbox>['refreshOn']
  }
): PluginQueryResult<AccountPullRequestInbox> {
  const client = usePluginRpcClient<GitHubRpcContract>()
  return usePluginQuery<AccountPullRequestInbox>({
    key: params ? `pr-inbox:${prInboxCacheKey(params)}` : 'pr-inbox:none',
    enabled: Boolean(params) && options?.enabled !== false,
    staleTimeMs: options?.staleTimeMs ?? 60_000,
    events: GITHUB_PR_EVENTS,
    refreshOn: options?.refreshOn,
    fetcher: ({ signal, force }) =>
      client.inbox.list(
        {
          query: params!.query || undefined,
          filter: params!.filter,
          state: params!.state,
          sort: params!.sort,
          repo: params!.repo,
          author: params!.author,
          labels: params!.labels && params!.labels.length > 0 ? [...params!.labels] : undefined,
          draft: params!.draft,
          review: params!.review,
          checks: params!.checks,
          limit: params!.limit,
          force
        },
        { signal }
      )
  })
}
