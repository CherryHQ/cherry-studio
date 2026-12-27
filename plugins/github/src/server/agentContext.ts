import type { CallContext } from '@cherrystudio/plugin-sdk/server'
import type { AgentContextInput, AgentContextItem } from '@cherrystudio/plugin-sdk/server/agent'

import type { GitHubAdapter } from './githubAdapter'
import type { WorkspaceGitHubStatus } from './rpcContract'
import type { GitHubPluginSettings } from './settings'

export interface GitHubAgentContextProviderOptions {
  readonly getSettings?: () => Promise<GitHubPluginSettings>
  /** How long a fetched PR summary is considered fresh. Default 60s. */
  readonly freshTtlMs?: number
  /** How long a stale summary may still be returned while refreshing. Default 10 minutes. */
  readonly staleTtlMs?: number
  /** Best-effort wait for the first uncached lookup so fast local repositories still inject context. Default 400ms. */
  readonly initialWaitMs?: number
  readonly now?: () => number
}

/**
 * @quirk github-cli-agent-context-swr: Agent context uses cache-first SWR with a 400ms cold wait instead of blocking on gh
 * @why Sequential gh auth status and gh pr view (~2.6s) exceed collectAgentPluginContext's 1500ms timeout budget
 * @revisit GitHub workspace status runs via a persistent client consistently under the prompt hook budget
 */
const DEFAULT_FRESH_TTL_MS = 60_000
const DEFAULT_STALE_TTL_MS = 10 * 60_000
const DEFAULT_INITIAL_WAIT_MS = 400
const REFRESH_TIMEOUT_MS = 30_000

interface CachedContext {
  readonly item: AgentContextItem | null
  readonly fetchedAt: number
}

function buildContextItem(status: WorkspaceGitHubStatus | null): AgentContextItem | null {
  if (!status?.isGitHubRepo || status.pr?.state !== 'OPEN') return null

  const pr = status.pr
  const parts = [
    `Active GitHub Pull Request: #${pr.number} "${pr.title}" (${pr.headRefName} -> ${pr.baseRefName}, state: ${pr.isDraft ? 'DRAFT' : pr.state})`
  ]
  if (pr.checksFailed > 0 || pr.checksPending > 0) {
    parts.push(
      `CI checks: ${pr.checksPassed}/${pr.checksTotal} passed, ${pr.checksFailed} failed, ${pr.checksPending} pending.`
    )
  }
  if (pr.reviewDecision) {
    parts.push(`Review decision: ${pr.reviewDecision}.`)
  }
  return {
    id: 'github.pr',
    content: parts.join('\n')
  }
}

function waitForAtMost<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  if (ms <= 0) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms)
    void promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      () => {
        clearTimeout(timer)
        resolve(undefined)
      }
    )
  })
}

/** Injects active Pull Request summary (number, CI checks, unresolved threads) into Agent context. */
export function createGitHubAgentContextProvider(adapter: GitHubAdapter, opts?: GitHubAgentContextProviderOptions) {
  const freshTtlMs = opts?.freshTtlMs ?? DEFAULT_FRESH_TTL_MS
  const staleTtlMs = opts?.staleTtlMs ?? DEFAULT_STALE_TTL_MS
  const initialWaitMs = opts?.initialWaitMs ?? DEFAULT_INITIAL_WAIT_MS
  const now = opts?.now ?? Date.now
  const cache = new Map<string, CachedContext>()
  const inFlight = new Set<string>()
  let cacheScope: string | undefined

  const syncCacheScope = (settingsKey: string): string => {
    const nextScope = `${settingsKey}\0${adapter.getCacheIdentity()}`
    if (cacheScope !== undefined && cacheScope !== nextScope) {
      cache.clear()
      inFlight.clear()
    }
    cacheScope = nextScope
    return nextScope
  }

  const refresh = (
    workspacePath: string,
    cacheKey: string,
    scope: string,
    signal: AbortSignal
  ): Promise<AgentContextItem | null> => {
    const refreshSignal = AbortSignal.any([signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)])
    const pending = adapter
      .getWorkspaceStatus(workspacePath, { signal: refreshSignal })
      .then((status) => {
        if (cacheScope !== scope) return null
        const previous = cache.get(cacheKey)
        // Preserve a usable stale summary when the PR lookup fails transiently.
        if (status.prError && previous?.item) return previous.item
        const item = buildContextItem(status)
        cache.set(cacheKey, { item, fetchedAt: now() })
        return item
      })
      .catch(() => null)
      .finally(() => {
        inFlight.delete(cacheKey)
      })
    inFlight.add(cacheKey)
    return pending
  }

  return async ({ workspacePath }: AgentContextInput, ctx: CallContext): Promise<AgentContextItem | null> => {
    let settings: GitHubPluginSettings | undefined
    if (opts?.getSettings) {
      settings = await opts.getSettings()
      if (!settings.agentInjectContext) return null
    }
    const settingsKey = settings ? `${settings.githubHost}\0${settings.ghExecutablePath.trim()}` : ''
    const scope = syncCacheScope(settingsKey)
    const cacheKey = `${workspacePath}\0${scope}`
    const cached = cache.get(cacheKey)
    const age = cached ? now() - cached.fetchedAt : Number.POSITIVE_INFINITY

    if (cached && age <= freshTtlMs) return cached.item
    if (ctx.signal.aborted) return null

    // Refresh in the background and return any still-useful stale item immediately.
    const pending = !inFlight.has(cacheKey) ? refresh(workspacePath, cacheKey, scope, ctx.signal) : undefined
    if (cached && age <= staleTtlMs) return cached.item

    // First lookup: give fast local repositories a short budget, then let the refresh finish asynchronously.
    if (pending) return (await waitForAtMost(pending, initialWaitMs)) ?? null
    return null
  }
}
