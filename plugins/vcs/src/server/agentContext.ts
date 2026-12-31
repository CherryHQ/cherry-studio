import path from 'node:path'

import type { CallContext } from '@cherrystudio/plugin-sdk/server'
import type { AgentContextInput, AgentContextItem } from '@cherrystudio/plugin-sdk/server/agent'

import { type Git, GitUnavailableError } from './git'
import { readHeadFast, resolveRepoFast } from './repo'
import type { RepoEngineRegistry } from './repoEngine'
import type { VcsPluginSettings } from './settings'

/** Tells the Agent which branch it works on and, inside a linked worktree, to leave the main checkout alone. */
export function createGitContextProvider(
  git: Git,
  opts?: { readonly getSettings?: () => Promise<VcsPluginSettings>; readonly engines?: RepoEngineRegistry }
) {
  return async ({ workspacePath }: AgentContextInput, { signal }: CallContext): Promise<AgentContextItem | null> => {
    if (opts?.getSettings) {
      const settings = await opts.getSettings()
      if (!settings.gitInjectAgentContext) return null
    }
    let repo
    try {
      repo = opts?.engines
        ? await opts.engines.resolveRepo(workspacePath, signal)
        : await resolveRepoFast(git, workspacePath, signal)
    } catch (error) {
      if (error instanceof GitUnavailableError) return null
      throw error
    }
    if (!repo) return null

    const headInfo = await readHeadFast(git, repo, signal)
    let head: string
    if (headInfo?.kind === 'branch') {
      head = `Current Git branch: \`${headInfo.name}\`.`
    } else if (headInfo?.kind === 'detached') {
      head = `Detached HEAD at \`${headInfo.sha.slice(0, 7)}\`.`
    } else {
      head = `Detached HEAD at \`${(await git.run(['rev-parse', '--short', 'HEAD'], { cwd: repo.root, signal })).trim()}\`.`
    }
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
