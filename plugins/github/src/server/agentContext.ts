import type { CallContext } from '@cherrystudio/plugin-sdk/server'
import type { AgentContextInput, AgentContextItem } from '@cherrystudio/plugin-sdk/server/agent'

import type { GitHubPluginSettings } from '../settings'
import type { GitHubAdapter } from './githubAdapter'

/** Injects active Pull Request summary (number, CI checks, unresolved threads) into Agent context. */
export function createGitHubAgentContextProvider(
  adapter: GitHubAdapter,
  opts?: { readonly getSettings?: () => Promise<GitHubPluginSettings> }
) {
  return async ({ workspacePath }: AgentContextInput, { signal }: CallContext): Promise<AgentContextItem | null> => {
    if (opts?.getSettings) {
      const settings = await opts.getSettings()
      if (!settings.agentInjectContext) return null
    }
    const status = await adapter.getWorkspaceStatus(workspacePath, signal).catch(() => null)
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
}
