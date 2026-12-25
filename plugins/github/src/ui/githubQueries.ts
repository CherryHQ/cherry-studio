import { useMemo } from 'react'

import { usePersistCache, usePluginQuery, usePluginRpcClient } from '@cherrystudio/plugin-sdk/ui'
import type { AgentSessionScope } from '@cherrystudio/plugin-sdk/ui/agent'

import { githubEvents } from '../events'
import type {
  AccountPullRequestDetail,
  GitHubRpcContract,
  PullRequestDetail,
  WorkspaceGitHubStatus
} from '../server/rpcContract'
import { getSessionBoundPrs, type SessionBoundPrRef } from './events'
import {
  countPullRequestChecksByState,
  dedupeSessionOverviewPrEntries,
  type SessionOverviewPrEntry,
  sessionOverviewPrKey
} from './githubDataCache'

const EMPTY_SESSIONS_BY_PR: Readonly<Record<string, readonly string[]>> = {}
const EMPTY_BOUND_PR_REFS: readonly SessionBoundPrRef[] = []
const SESSION_PR_STALE_MS = 30_000
const WORKSPACE_STATUS_STALE_MS = 30_000
const PR_DETAIL_STALE_MS = 30_000

const prEvents = [
  githubEvents.tokens['pr.updated'],
  githubEvents.tokens['pr.merged'],
  githubEvents.tokens['auth.changed']
] as const

export interface PullRequestDetailTarget {
  readonly mode: 'repo' | 'workspace'
  readonly host?: string
  readonly owner?: string
  readonly repo?: string
  readonly number: number
  readonly workspacePath?: string
  readonly sessionId?: string
  readonly expectedRepo?: { readonly host: string; readonly owner: string; readonly repo: string }
}

export function pullRequestDetailQueryKey(target: PullRequestDetailTarget | null): string {
  if (!target) return 'pr-detail:none'
  if (target.mode === 'repo') {
    return `pr-detail:repo:${target.host ?? ''}:${target.owner ?? ''}/${target.repo ?? ''}#${target.number}`
  }
  return `pr-detail:workspace:${target.workspacePath ?? ''}:${target.sessionId ?? ''}:${target.number}`
}

export function useWorkspaceGitHubStatus(scope: AgentSessionScope) {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const workspacePath = scope.workspacePath
  const key = `workspace-status:${scope.sessionId}:${workspacePath ?? ''}`
  return usePluginQuery<WorkspaceGitHubStatus | null>({
    key,
    events: prEvents,
    staleTimeMs: WORKSPACE_STATUS_STALE_MS,
    refreshOn: ['focus', 'visible'],
    poll: ({ data }) => (data?.isGitHubRepo && data.ghInstalled && data.ghAuthenticated ? 60_000 : false),
    fetcher: ({ signal, force }) => {
      if (!workspacePath) return Promise.resolve(null)
      return client.workspace.status({ workspacePath, sessionId: scope.sessionId, force }, { signal })
    }
  })
}

export function useSessionPullRequests(scope: AgentSessionScope) {
  const client = usePluginRpcClient<GitHubRpcContract>()
  const [sessionsByPr] = usePersistCache<Readonly<Record<string, readonly string[]>>>(
    'pr_agent_sessions',
    EMPTY_SESSIONS_BY_PR
  )
  const workspacePath = scope.workspacePath
  const boundPrRefs = useMemo(() => {
    const refs = getSessionBoundPrs(sessionsByPr, scope.sessionId)
    return refs.length === 0 ? EMPTY_BOUND_PR_REFS : refs
  }, [scope.sessionId, sessionsByPr])
  const boundKey = boundPrRefs.map((ref) => `${ref.host ?? ''}:${ref.owner}/${ref.repo}#${ref.number}`).join('|')
  const key = `session-prs:${scope.sessionId}:${workspacePath ?? ''}:${boundKey}`

  return usePluginQuery<readonly SessionOverviewPrEntry[]>({
    key,
    events: prEvents,
    staleTimeMs: SESSION_PR_STALE_MS,
    refreshOn: ['focus', 'visible'],
    poll: ({ data }) => (data?.some((entry) => entry.state === 'OPEN') ? 60_000 : false),
    fetcher: async ({ signal, force }) => {
      if (!workspacePath && boundPrRefs.length === 0) return []
      const merged: SessionOverviewPrEntry[] = []
      const seen = new Set<string>()

      if (workspacePath) {
        const status = await client.workspace.status({ workspacePath, sessionId: scope.sessionId, force }, { signal })
        if (status.isGitHubRepo && status.ghInstalled && status.ghAuthenticated && status.pr) {
          const entry: SessionOverviewPrEntry = {
            host: status.host,
            owner: status.owner,
            repo: status.repo,
            number: status.pr.number,
            title: status.pr.title,
            state: status.pr.state,
            isDraft: status.pr.isDraft,
            checksFailed: status.pr.checksFailed,
            checksPending: status.pr.checksPending,
            checksPassed: status.pr.checksPassed,
            reviewDecision: status.pr.reviewDecision
          }
          seen.add(sessionOverviewPrKey(entry))
          merged.push(entry)
        }
      }

      if (boundPrRefs.length > 0) {
        const details = await Promise.all(
          boundPrRefs
            .filter((ref) => !seen.has(sessionOverviewPrKey(ref)))
            .map(async (ref) => {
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
        for (const resolved of details) {
          if (!resolved) continue
          const { detail, boundHost } = resolved
          const entryHost = detail.host ?? boundHost
          const entryKey = sessionOverviewPrKey({
            host: entryHost,
            owner: detail.owner,
            repo: detail.repo,
            number: detail.number
          })
          if (seen.has(entryKey)) continue
          seen.add(entryKey)
          merged.push({
            host: entryHost,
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
      }

      return dedupeSessionOverviewPrEntries(merged)
    }
  })
}

export function usePullRequestDetail(target: PullRequestDetailTarget | null) {
  const client = usePluginRpcClient<GitHubRpcContract>()
  return usePluginQuery<PullRequestDetail | AccountPullRequestDetail | null>({
    key: pullRequestDetailQueryKey(target),
    events: prEvents,
    staleTimeMs: PR_DETAIL_STALE_MS,
    refreshOn: ['focus', 'visible'],
    poll: ({ data }) => (data && data.state === 'OPEN' ? 30_000 : false),
    fetcher: ({ signal, force }) => {
      if (!target) return Promise.resolve(null)
      if (target.mode === 'repo') {
        return client.inbox.detail(
          {
            ...(target.host ? { host: target.host } : {}),
            owner: target.owner!,
            repo: target.repo!,
            number: target.number,
            force
          },
          { signal }
        )
      }
      return client.pr.detail({
        workspacePath: target.workspacePath!,
        number: target.number,
        sessionId: target.sessionId,
        expectedRepo: target.expectedRepo
      })
    }
  })
}
