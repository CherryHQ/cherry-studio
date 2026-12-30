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
  const agent = {
    freshMs: opts?.freshTtlMs ?? DEFAULT_FRESH_TTL_MS,
    staleMs: opts?.staleTtlMs ?? DEFAULT_STALE_TTL_MS
  }
  return async ({ workspacePath }: AgentContextInput, ctx: CallContext): Promise<AgentContextItem | null> => {
    if (ctx.signal.aborted || (opts?.getSettings && !(await opts.getSettings()).agentInjectContext)) return null
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(REFRESH_TIMEOUT_MS)])
    const read = adapter.getWorkspaceStatus(workspacePath, { signal, agent }).catch(() => null)
    const status = await waitForAtMost(read, opts?.initialWaitMs ?? DEFAULT_INITIAL_WAIT_MS)
    return signal.aborted ? null : buildContextItem(status ?? null)
  }
}
