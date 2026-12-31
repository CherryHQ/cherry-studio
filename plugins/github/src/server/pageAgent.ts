import { PluginError } from '@cherrystudio/plugin-sdk'
import type { PageWindowAction, ServerPluginContext, SurfacePageAction } from '@cherrystudio/plugin-sdk/server'
import { gitReviewWorktree, gitWorktreeHeadMoved } from '@cherrystudio/plugin-vcs/contract'

import { githubEvents } from '../events'
import { buildPrWorktreeBranchName } from '../worktree'
import { buildAutofixPrompt, buildReviewAddressPrompt } from './gitActionsLogic'
import type { GitHubAdapter } from './githubAdapter'
import type { GitHubCall } from './pageContract'
import type { AccountPullRequestDetail } from './rpcContract'

type Queries = Extract<GitHubCall, { method: 'agent.sessions' | 'agent.session' | 'agent.list' | 'agent.workspaces' }>
type Commands = Exclude<Extract<GitHubCall, { method: `agent.${string}` }>, Queries>
type AgentPrTarget = { owner: string; repo: string; number: number }
export interface AgentPrContext extends AgentPrTarget {
  title?: string
  headRefName?: string
  headRefOid?: string
  reviewThreads: AccountPullRequestDetail['reviewThreads']
  checks: AccountPullRequestDetail['checks']
}
const sessionPrefix = (account: string, pr: AgentPrTarget) =>
  'pr.session.' + JSON.stringify([account, pr.owner, pr.repo, pr.number]) + '.'
const keyFor = (account: string, pr: AgentPrTarget) => account + '\0' + pr.owner + '/' + pr.repo + '#' + pr.number

export function pageAgent(ctx: ServerPluginContext, adapter: GitHubAdapter) {
  async function readSession(key: string, id: string) {
    const session = await ctx.api.agent.sessions.get(id)
    if (session !== null) return session
    // Archived sessions are also hidden. Only permanent deletion purges the review stored with the session.
    if (!(await ctx.storage.entity.get('session', id, 'review', 'last'))) {
      await ctx.storage.kv.delete(key).catch(() => ctx.logger.warn('Failed to remove a deleted PR session link'))
    }
    return null
  }
  async function sessions(account: string, pr: AgentPrTarget) {
    const prefix = sessionPrefix(account, pr)
    const links = await ctx.storage.kv.list(prefix)
    const ids = [...links]
      .sort((a, b) => b.record.updatedAt - a.record.updatedAt)
      .flatMap(({ key, record: { value } }) => (typeof value === 'string' && key === prefix + value ? [value] : []))
    // The host confirms deletion after the plugin command returns. Keep failed reads for the drawer to retry.
    const checks = await Promise.allSettled(ids.map((id) => readSession(prefix + id, id)))
    return ids.filter((_, index) => {
      const check = checks[index]
      return check.status === 'rejected' || check.value !== null
    })
  }
  async function linked(account: string, pr: AgentPrTarget, id: string) {
    const key = sessionPrefix(account, pr) + id
    if ((await ctx.storage.kv.get(key))?.value !== id) throw new Error('Unlinked session')
    return readSession(key, id)
  }
  async function query(account: string, pr: AgentPrTarget, { method, input }: Queries) {
    if (method === 'agent.sessions') return sessions(account, pr)
    if (method === 'agent.list') return ctx.api.agent.list()
    if (method === 'agent.workspaces') return ctx.api.workspace.list()
    if (method === 'agent.session') return linked(account, pr, input.id)
    throw new Error('Unknown Agent query')
  }
  async function prepare(
    account: string,
    host: string,
    pr: AgentPrContext,
    { method, input }: Commands,
    labels: Record<string, string>,
    sessionId: string | undefined,
    signal: AbortSignal
  ): Promise<SurfacePageAction> {
    const { owner, repo, number, headRefOid } = pr
    const title = pr.title ?? '#' + number
    const headRefName = pr.headRefName ?? ''
    const issue = host + '/' + owner + '/' + repo + '#' + number
    const key = keyFor(account, pr)
    const conversation = (id: string): PageWindowAction => ({
      kind: 'conversation',
      sessionId: id,
      title: ('#' + number + ' ' + title).slice(0, 180),
      context: { id: key, content: JSON.stringify({ host, owner, repo, number, title, head: headRefName }) }
    })
    if (sessionId) {
      const task = { prNumber: number, prTitle: title }
      let prompt: string
      if (method === 'agent.address') {
        const thread = pr.reviewThreads.find((thread) => thread.id === input.id)
        if (!thread) throw new Error('Unknown review thread')
        prompt = buildReviewAddressPrompt({ ...task, thread })
      } else if (method === 'agent.autofix') {
        const check = pr.checks.find((check) => check.id === input.id)
        if (!check) throw new Error('Unknown check')
        const log = check.runId
          ? await adapter
              .getCheckLog(
                undefined,
                check.runId,
                { host, owner, repo, jobId: check.jobId, jobName: check.name },
                signal
              )
              .catch(() => undefined)
          : undefined
        signal.throwIfAborted()
        prompt = buildAutofixPrompt({ ...task, check, logExcerpt: log?.log, logScope: log?.scope })
      } else throw new Error('Unknown Agent operation')
      const label = labels[method === 'agent.autofix' ? 'pr.checks.autofix' : 'pr.reviews.address_with_agent']
      return {
        kind: 'command',
        preview: [label, issue, prompt].join('\n'),
        async run() {
          if (!(await ctx.api.agent.turns.submit(sessionId, prompt))) throw new Error('Agent declined the prompt')
        }
      }
    }
    if (method === 'agent.pick')
      return {
        kind: 'command',
        preview: labels['pr.agent.pick_folder'] + '\n' + issue,
        async run() {
          return { data: null, window: { kind: 'workspace' } }
        }
      }
    if (method === 'agent.clone')
      return {
        kind: 'command',
        preview: labels['pr.agent.clone_repo'].replace('{{repo}}', host + '/' + owner + '/' + repo),
        async run(signal) {
          const { path } = await adapter.cloneRepo(owner, repo, signal, { host })
          signal.throwIfAborted()
          const { id } = await ctx.api.workspace.register(path, owner + '/' + repo)
          return { data: { id } }
        }
      }
    if (method === 'agent.create') {
      const { agentId, workspaceId, worktree, headRefOid: expected } = input
      const [agents, workspaces] = await Promise.all([ctx.api.agent.list(), ctx.api.workspace.list()])
      const agent = agents.find((agent) => agent.id === agentId)
      const workspace = workspaces.find((workspace) => workspace.id === workspaceId)
      if (!workspace || !agent || (worktree && (!headRefName || !expected || expected !== headRefOid)))
        throw new Error('Wrong Agent target')
      const branch = buildPrWorktreeBranchName(number, headRefName)
      const preview = [
        labels[worktree ? 'pr.agent.create_worktree_session' : 'pr.agent.create_session'],
        issue,
        agent.name,
        workspace.path,
        ...(worktree ? [branch, expected] : [])
      ].join('\n')
      return {
        kind: 'command',
        preview,
        async run(signal) {
          let provisioner
          if (worktree) {
            const matches = await adapter.matchLocalWorkspaces(owner, repo, [workspace.path], signal, host)
            const match = matches.find((m) => m.path === workspace.path)
            if (!match?.remoteName) throw new Error('Repository no longer matched')
            provisioner = gitReviewWorktree({
              branch,
              remote: match.remoteName,
              ref: 'refs/pull/' + number + '/head',
              expectedCommitOid: expected
            })
          }
          signal.throwIfAborted()
          let created
          try {
            created = await ctx.api.agent.sessions.create(
              { agentId, name: ('PR #' + number + ': ' + title).slice(0, 120), workspaceId, provisioner },
              { signal }
            )
          } catch (error) {
            if (worktree && error instanceof PluginError && error.code === gitWorktreeHeadMoved)
              return { data: { headMoved: true } }
            throw error
          }
          const target = { host, owner, repo, number }
          await ctx.storage.batch([
            { op: 'setKv', key: sessionPrefix(account, pr) + created.id, value: created.id },
            {
              op: 'setEntity',
              entityType: 'session',
              entityId: created.id,
              namespace: 'review',
              key: 'last',
              value: { account, target }
            }
          ])
          githubEvents.emit(ctx.events, 'github.pr.sessions.changed', target)
          return { data: created, window: conversation(created.id) }
        }
      }
    }
    if (method === 'agent.address' || method === 'agent.autofix') throw new Error('Missing Agent session')
    const { id } = input
    const session = await linked(account, pr, id)
    if (!session) throw new Error('Unknown session')
    const preview = (label: string) => [labels[label], issue, session.name].join('\n')
    if (method === 'agent.chat')
      return {
        kind: 'command',
        preview: preview('pr.agent.back_to_chat'),
        async run() {
          return { data: null, window: conversation(id) }
        }
      }
    if (method === 'agent.open')
      return {
        kind: 'command',
        preview: preview('pr.agent.open_in_host'),
        async run() {
          return { data: null, window: { kind: 'open-session', sessionId: id } }
        }
      }
    if (method === 'agent.delete')
      return {
        kind: 'command',
        preview: preview('pr.agent.cleanup_session'),
        async run() {
          return { data: true, window: { kind: 'delete-session', sessionId: id } }
        }
      }
    throw new Error('Unknown Agent operation')
  }
  return { sessions, query, prepare }
}
