import * as z from 'zod'

import {
  call,
  parsePageCall,
  resolveRouterProcedure,
  type AnyRouter,
  type ServerPluginContext,
  type SurfacePageAction,
  type SurfaceProvider
} from '@cherrystudio/plugin-sdk/server'

import { githubEvents } from '../events'
import { allowRead, allowCommand } from '../pageCalls'
import { gitHubViewerKey, sessionOverviewPrKey } from '../review'
import type { GitHubAdapter } from './githubAdapter'
import { listViewSchema } from './listView'
import { pageAgent } from './pageAgent'
import { pageContract, type GitHubCall, type GitHubModel } from './pageContract'
import {
  AccountIssueDetailSchema,
  AccountPullRequestDetailSchema,
  GitHubItemTargetSchema,
  type AccountPullRequestDetail,
  type GitHubItemTarget,
  type PrArtifactsInput
} from './rpcContract'
import { readGitHubSettings } from './settings'

type AgentCall = Extract<GitHubCall, { method: `agent.${string}` }>
function isAgentCall(call: GitHubCall): call is AgentCall {
  return call.method.startsWith('agent.')
}
type Target = { owner: string; repo: string; number: number }
type Item = Target & { pr?: AccountPullRequestDetail }

function matches(target: Target, input: Target) {
  return target.owner === input.owner && target.repo === input.repo && target.number === input.number
}

function requestedItem(items: Item[], { method, input }: Exclude<GitHubCall, { method: 'auth.status' }>) {
  const item = items.find(({ owner, repo, number, pr }) => {
    switch (method) {
      case 'inbox.deleteBranch':
        return (
          owner === input.owner &&
          repo === input.repo &&
          pr?.headRefName === input.headRefName &&
          !pr?.isCrossRepository
        )
      case 'inbox.resolveThread':
        return pr?.reviewThreads.some((t) => t.id === input.threadId)
      case 'inbox.editComment':
        return input.kind === 'issue'
          ? pr?.comments.some((c) => c.id === input.commentId)
          : pr?.reviewThreads.some((t) => t.comments.some((c) => c.id === input.commentId))
      case 'inbox.react':
        return (
          pr &&
          (pr.id === input.subjectId ||
            pr.comments.some((c) => c.id === input.subjectId) ||
            pr.reviewThreads.some((t) => t.comments.some((c) => c.id === input.subjectId)))
        )
      case 'pr.checkLog':
        return (
          owner === input.owner &&
          repo === input.repo &&
          pr?.checks.some((c) => c.runId && c.runId === input.runId && (!input.jobId || c.jobId === input.jobId))
        )
      default:
        return 'owner' in input && 'repo' in input && 'number' in input && matches({ owner, repo, number }, input)
    }
  })
  const pr = item?.pr
  if (
    !item ||
    (method === 'inbox.replyThread' && !pr?.reviewThreads.some((t) => t.id === input.threadId)) ||
    (method === 'inbox.setFileViewed' && !pr?.files.some((f) => f.path === input.path)) ||
    (method === 'inbox.merge' &&
      (!pr?.headRefOid ||
        input.headRefOid !== pr.headRefOid ||
        input.headRefName !== pr.headRefName ||
        (pr.isCrossRepository && input.deleteBranch))) ||
    (method === 'inbox.review' && input.commitId !== undefined && input.commitId !== pr?.headRefOid)
  )
    throw new Error('Unknown or stale GitHub target')
  return item
}

function actionLabel({ method, input }: GitHubCall) {
  switch (method) {
    case 'inbox.review':
      return input.event === 'APPROVE'
        ? 'pr.review.approve'
        : input.event === 'REQUEST_CHANGES'
          ? 'pr.review.request_changes'
          : 'pr.review.comment'
    case 'inbox.comment':
    case 'issues.comment':
      return 'pr.review.comment'
    case 'inbox.replyThread':
      return 'pr.reviews.reply'
    case 'inbox.resolveThread':
      return input.resolved ? 'pr.reviews.resolve' : 'pr.reviews.unresolve'
    case 'inbox.update':
      return input.title ? 'pr.edit.title' : 'pr.edit.description'
    case 'inbox.setReviewer':
      return 'inbox.reviewers'
    case 'inbox.setLabel':
    case 'issues.toggleLabel':
      return 'inbox.labels'
    case 'inbox.updateBranch':
      return 'pr.primary.update_branch'
    case 'inbox.setAutoMerge':
      return input.enabled ? 'pr.primary.enable_auto_merge' : 'pr.actions.disable_auto_merge'
    case 'inbox.revert':
      return 'pr.actions.revert'
    case 'inbox.deleteBranch':
      return 'pr.actions.delete_branch'
    case 'inbox.editComment':
      return 'pr.edit.comment'
    case 'inbox.react':
      return 'pr.reactions.add'
    case 'inbox.setFileViewed':
      return 'inbox.code.viewed'
    case 'inbox.merge':
      return input.bypassBranchProtection ? 'pr.merge.force_button' : 'pr.merge.button'
    case 'inbox.setDraft':
      return input.draft ? 'pr.actions.convert_to_draft' : 'pr.actions.mark_ready'
    case 'inbox.setState':
      return input.state === 'OPEN' ? 'pr.actions.reopen' : 'pr.actions.close'
    case 'issues.setState':
      return input.state === 'OPEN'
        ? 'issues.action.reopen'
        : input.reason === 'not_planned'
          ? 'issues.action.close_not_planned'
          : 'issues.action.close_completed'
    case 'issues.toggleAssignee':
      return input.assigned ? 'issues.assign_me' : 'issues.unassign_me'
    default:
      throw new Error('Unknown GitHub action')
  }
}

// The current page holds only items issued to this guest. Node IDs alone have no repository or host.
export function githubPages(
  surfaces: SurfaceProvider<GitHubModel>,
  router: AnyRouter,
  adapter: GitHubAdapter,
  ctx: ServerPluginContext
) {
  const pages = new WeakMap<object, ReturnType<typeof bind>>()
  const agent = pageAgent(ctx, adapter)
  const viewKey = (route: string, account: string) => 'view.' + route + '.' + account
  function bind(
    route: string,
    host: string,
    account: string | null,
    labels: Record<string, string>,
    selected?: AccountPullRequestDetail
  ) {
    let revision = 0
    let artifacts: PrArtifactsInput | undefined
    const items: Item[] = selected ? [{ ...selected, pr: selected }] : []
    async function parse(request: unknown) {
      const rpc = await parsePageCall(pageContract, request)
      const { input } = rpc
      if (('host' in input && input.host !== undefined && input.host !== host) || 'workspacePath' in input)
        throw new Error('Invalid GitHub location')
      return rpc
    }
    async function invoke({ method, input }: GitHubCall, signal: AbortSignal, review?: GitHubItemTarget) {
      const procedure = resolveRouterProcedure(router, method.split('.'))
      if (!procedure) throw new Error('No such GitHub procedure')
      return call(procedure, input, { context: { signal, review }, signal })
    }
    async function query(request: unknown, signal: AbortSignal) {
      const rpc = await parse(request)
      allowRead(route, rpc)
      const { method, input } = rpc
      if (method === 'auth.status') {
        const status = await adapter.getAuthStatus(signal, true, host)
        return { ...status, binaryPath: null, error: undefined }
      }
      if (!account) throw new Error('Sign in to GitHub')
      if (method === 'list.view') {
        if (input.view.route !== route) throw new Error('Wrong GitHub list')
        if (input.revision > revision) {
          ctx.persistCache.set(viewKey(route, account), input.view)
          revision = input.revision
        }
        return null
      }
      if (isAgentCall(rpc)) {
        const { pr } = requestedItem(items, rpc)
        if (!pr) throw new Error('Unknown pull request')
        return agent.query(account, pr, rpc)
      }
      if (method === 'pr.checkLog' || method === 'pr.artifacts' || method === 'inbox.diff') requestedItem(items, rpc)
      if (method === 'inbox.matchLocalWorkspaces') {
        if (!items.some((item) => item.owner === input.owner && item.repo === input.repo))
          throw new Error('Unknown repository')
        const registered = new Set((await ctx.api.workspace.list()).map((w) => w.path))
        if (!input.workspacePaths.every((path) => registered.has(path))) throw new Error('Unknown workspace')
        return {
          matches: await adapter.matchLocalWorkspaces(input.owner, input.repo, input.workspacePaths, signal, host)
        }
      }
      const result: unknown = await invoke(rpc, signal)
      if (method === 'pr.artifacts') artifacts = input
      if (result && (method === 'inbox.detail' || method === 'issues.detail')) {
        const pr = method === 'inbox.detail' ? AccountPullRequestDetailSchema.parse(result) : undefined
        const item = pr ?? AccountIssueDetailSchema.parse(result)
        if (
          !matches(item, input) ||
          (pr?.host && pr.host !== host) ||
          (pr?.viewerLogin && gitHubViewerKey(host, pr.viewerLogin) !== account)
        )
          throw new Error('GitHub detail changed')
        const index = items.findIndex((known) => matches(known, input))
        if (index >= 0) items.splice(index, 1)
        items.unshift({ owner: item.owner, repo: item.repo, number: item.number, pr })
        if (items.length > 100) items.pop()
        if (pr) return { ...pr, linkedSessionIds: await agent.sessions(account, pr) }
      }
      return result
    }
    async function prepare(
      request: unknown,
      sessionId: string | undefined,
      signal: AbortSignal
    ): Promise<SurfacePageAction> {
      const rpc = await parse(request)
      allowCommand(route, rpc)
      const { method, input } = rpc
      if (method === 'window.openUrl') {
        if (!account && input.url !== 'https://cli.github.com/') throw new Error('Invalid GitHub account')
        const url = new URL(input.url)
        if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid link')
        return {
          kind: 'command',
          preview: url.href,
          async run() {
            return { data: null, window: { kind: 'link', url: url.href } }
          }
        }
      }
      if (!account) throw new Error('Invalid GitHub account')
      if (isAgentCall(rpc)) {
        const pr = route === 'detail' ? selected : route === 'inbox' ? requestedItem(items, rpc).pr : undefined
        if (!pr) throw new Error('Unknown pull request')
        return agent.prepare(account, host, pr, rpc, labels, sessionId, signal)
      }
      const item = requestedItem(items, rpc)
      const { owner, repo, number } = item
      const fields = Object.entries(input).filter(([key]) => !['host', 'owner', 'repo', 'number'].includes(key))
      const preview = [
        labels[actionLabel(rpc)] ?? method,
        host + '/' + owner + '/' + repo + '#' + number,
        ...fields.map(([key, value]) => key + ' · ' + (typeof value === 'string' ? value : JSON.stringify(value)))
      ].join('\n')
      return {
        kind: 'command',
        preview,
        async run(operation) {
          if (!items.includes(item)) throw new Error('Stale GitHub action')
          return { data: await invoke(rpc, operation, item.pr ? { host, owner, repo, number } : undefined) }
        }
      }
    }
    function refresh(focus?: string) {
      // Hover can prefetch other tabs. Resolve only the visible item against this model's prior responses.
      const item = selected ?? items.find((entry) => sessionOverviewPrKey(entry) === focus)
      if (!item) {
        adapter.invalidateList(route === 'issues' ? 'issue' : 'pr')
        return
      }
      const { owner, repo, number } = item
      const target = { host, owner, repo, number }
      if (route === 'issues') {
        adapter.invalidateIssue(target)
        githubEvents.emit(ctx.events, 'github.issue.updated', target, { source: 'manual' })
      } else {
        adapter.invalidatePullRequest(target)
        if (artifacts && matches(artifacts, target)) adapter.invalidateArtifacts(artifacts)
        githubEvents.emit(ctx.events, 'github.pr.updated', target, { source: 'manual' })
      }
    }
    return { query, prepare, refresh }
  }
  function current(model: unknown) {
    const page = model && typeof model === 'object' ? pages.get(model) : undefined
    if (!page) throw new Error('Unknown GitHub page')
    return page
  }
  return {
    async readPage(request, signal) {
      const data = await surfaces.readPage!(request, signal)
      if ('ready' in data) return data
      const { host, labels } = data
      const login = 'account' in data ? data.account : z.object({ account: z.string() }).parse(request.target).account
      const pullRequest = 'pullRequest' in data ? data.pullRequest : undefined
      const { prDefaultMergeMethod } = await readGitHubSettings(ctx.storage)
      const view =
        login && (request.route === 'inbox' || request.route === 'issues')
          ? listViewSchema.safeParse(ctx.persistCache.get(viewKey(request.route, login))).data
          : undefined
      const model = {
        ...data,
        view,
        prDefaultMergeMethod
      }
      pages.set(model, bind(request.route, host, login, labels, pullRequest))
      return model
    },
    refreshPage({ route, target }, model, focus) {
      if (model) {
        if (!('ready' in model)) current(model).refresh(focus)
      } else if (route === 'detail') {
        adapter.invalidatePullRequest(GitHubItemTargetSchema.parse(target))
      } else if (route === 'inbox' || route === 'issues') {
        adapter.invalidateList(route === 'issues' ? 'issue' : 'pr')
      }
    },
    async queryPage(_request, model, input, signal) {
      return current(model).query(input, signal)
    },
    async preparePageAction(request, model, intent, signal) {
      if (intent && typeof intent === 'object' && 'method' in intent)
        return current(model).prepare(intent, request.scope?.sessionId, signal)
      return surfaces.preparePageAction!(request, model, intent, signal)
    }
  } satisfies Partial<SurfaceProvider<GitHubModel>>
}
