import path from 'node:path'

import type { CallContext } from '@cherrystudio/plugin-sdk/server'
import type { AgentContextInput, AgentContextItem } from '@cherrystudio/plugin-sdk/server/agent'

import type { VcsPluginSettings } from '../settings'
import { type Git, GitUnavailableError } from './git'
import { currentBranch, readRepo } from './repo'

/** Tells the Agent which branch it works on and, inside a linked worktree, to leave the main checkout alone. */
export function createGitContextProvider(git: Git, opts?: { readonly getSettings?: () => Promise<VcsPluginSettings> }) {
  return async ({ workspacePath }: AgentContextInput, { signal }: CallContext): Promise<AgentContextItem | null> => {
    if (opts?.getSettings) {
      const settings = await opts.getSettings()
      if (!settings.gitInjectAgentContext) return null
    }
    let repo
    try {
      repo = await readRepo(git, workspacePath, signal)
    } catch (error) {
      if (error instanceof GitUnavailableError) return null
      throw error
    }
    if (!repo) return null

    const branch = await currentBranch(git, repo.root, signal)
    const head = branch
      ? `Current Git branch: \`${branch}\`.`
      : `Detached HEAD at \`${(await git.run(['rev-parse', '--short', 'HEAD'], { cwd: repo.root, signal })).trim()}\`.`
    const lines = [head]
    if (repo.isLinkedWorktree) {
      const mainCheckout = path.basename(repo.commonDir) === '.git' ? path.dirname(repo.commonDir) : repo.commonDir
      lines.push(
        `This directory is an isolated Git worktree of \`${mainCheckout}\`. Commit your work on this branch here and do not edit files or run destructive Git commands in the main checkout.`,
        'Untracked files such as `node_modules` or build output are not shared with the main checkout; install or build here when needed.'
      )
    }
    return { id: 'vcs.git', content: lines.join('\n') }
  }
}
