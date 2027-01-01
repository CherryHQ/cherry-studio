import * as z from 'zod'

import {
  call,
  parsePageCall,
  resolveRouterProcedure,
  type AnyRouter,
  type ServerPluginContext,
  type SurfacePageAction,
  type SurfaceReader,
  type SurfaceProvider
} from '@cherrystudio/plugin-sdk/server'

import { allowRead, allowCommand } from '../pageCalls'
import { gitHubViewerKey, repositoryName, sessionOverviewPrKey } from '../review'
import { pageAvatars } from './avatars'
import type { GitHubAdapter } from './githubAdapter'
import { inboxPageLimit, invalidate, type GitHubReader, type Resource } from './githubQueries'
import { listViewSchema } from './listView'
import { pageAgent, type AgentPrContext } from './pageAgent'
import { pageContract, type GitHubCall, type GitHubModel } from './pageContract'
import { quoteReview, reviewFiles, type ReviewComparison } from './reviewDraft'
import {
  AccountIssueDetailSchema,
  AccountIssueOverviewSchema,
  AccountPullRequestChecksSchema,
  AccountPullRequestDetailSchema,
  AccountPullRequestFilesSchema,
  AccountPullRequestOverviewSchema,
  AccountPullRequestTimelineSchema,
  GitHubItemTargetSchema,
  type AccountPullRequestDetail,
  type GitHubItemTarget
} from './rpcContract'
import { readGitHubSettings } from './settings'

type AgentCall = Extract<GitHubCall, { method: `agent.${string}` }>
function isAgentCall(call: GitHubCall): call is AgentCall {
  return call.method.startsWith('agent.')
}
type Target = { owner: string; repo: string; number: number }
interface ItemPrState extends AgentPrContext {
  host?: string
  id?: string
  baseRefOid?: string
  isCrossRepository?: boolean
  viewerLogin?: string | null
  comments: AccountPullRequestDetail['comments']
  files: AccountPullRequestDetail['files']
}
type Item = Target & { pr?: ItemPrState }

const FULL_OID_RE = /^[0-9a-f]{40}$/i

function targetKey(target: Target) {
  return sessionOverviewPrKey(target).toLowerCase()
}

function emptyPrState(target: Target, host?: string): ItemPrState {
  return {
    ...target,
    host,
    reviewThreads: [],
    comments: [],
    checks: [],
    files: []
  }
}

function matches(target: Target, input: Target) {
  return (
    repositoryName(target.owner, target.repo) === repositoryName(input.owner, input.repo) &&
    target.number === input.number
  )
}

function requestedItem(items: Item[], { method, input }: Exclude<GitHubCall, { method: 'auth.status' }>) {
  const item = items.find(({ owner, repo, number, pr }) => {
    switch (method) {
      case 'inbox.deleteBranch':
        return (
          repositoryName(owner, repo) === repositoryName(input.owner, input.repo) &&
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
          input.owner &&
          input.repo &&
          repositoryName(owner, repo) === repositoryName(input.owner, input.repo) &&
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

type Part = 'model' | 'detail' | 'overview' | 'timeline' | 'checks' | 'files' | 'reports' | 'list' | `cursor:${string}`
type Reading = { controller: AbortController; resource?: Resource; target?: Target }

const normalizeReadingTarget = (target: Target): Target => ({
  owner: target.owner,
  repo: target.repo,
  number: target.number
})

const normalizeFocusKey = (focus?: string) => {
  if (!focus) return undefined
  const sep = focus.indexOf('::')
  return (sep >= 0 ? focus.slice(sep + 2) : focus).toLowerCase()
}

/** A guest can refresh only projections read by its current model. Hover reads never bind. */
function pageReadings() {
  const active = new Map<Part, Reading>()
  const delivered = new WeakSet<Resource>()
  function release(part: Part, target?: Target) {
    const reading = active.get(part)
    if (!reading || (target && (!reading.target || !matches(reading.target, target)))) return
    reading.controller.abort()
    active.delete(part)
  }
  function observe(reader: SurfaceReader | undefined, part: Part, target?: Target) {
    if (!reader) return
    if (part === 'list' || part.startsWith('cursor:')) {
      const cursors = [...active.keys()].filter((name) => name.startsWith('cursor:'))
      if (part === 'list') cursors.forEach((name) => release(name))
      else if (!active.has(part) && cursors.length >= inboxPageLimit - 1) release(cursors[0])
    }
    let previous = active.get(part)
    function retire() {
      previous?.controller.abort()
      previous = undefined
    }
    if (!previous?.resource) retire()
    const reading: Reading = {
      controller: new AbortController(),
      target: target ? normalizeReadingTarget(target) : undefined
    }
    active.set(part, reading)
    return {
      signal: AbortSignal.any([reader.signal, reading.controller.signal]),
      retire,
      changed() {
        if (active.get(part) !== reading) return
        if (reading.resource) delivered.add(reading.resource)
        reader.changed()
      },
      bind(resource: Resource) {
        // The new observer must be attached before we release the last subscriber to an in-flight read.
        retire()
        reading.resource = resource
        return delivered.delete(resource)
      }
    }
  }
  function refresh(ctx: ServerPluginContext, focus?: string) {
    const resources = new Set<Resource>()
    const normalizedFocus = normalizeFocusKey(focus)
    for (const { resource, target } of active.values()) {
      if (!resource || (target && sessionOverviewPrKey(target).toLowerCase() !== normalizedFocus)) continue
      resources.add(resource)
    }
    return invalidate(ctx.query, (key) => resources.has(key))
  }
  return { observe, release, refresh }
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
  const views = () => ctx.cache.namespace<z.infer<typeof listViewSchema>>('view', { persist: true })
  const viewKey = (route: string, account: string) => route + '.' + account
  function bind(
    route: string,
    host: string,
    account: string | null,
    labels: Record<string, string>,
    readings: ReturnType<typeof pageReadings>,
    selected?: AccountPullRequestDetail,
    detailTarget?: Target,
    seed?: unknown
  ) {
    let revision = 0
    const avatars = pageAvatars(ctx.query, host)
    avatars.remember(selected)
    avatars.remember(seed)
    const items: Item[] = selected
      ? [{ owner: selected.owner, repo: selected.repo, number: selected.number, pr: selected }]
      : detailTarget
        ? [{ ...detailTarget, pr: emptyPrState(detailTarget, host) }]
        : []
    const comparisons = new Map<string, ReviewComparison>()
    function upsertItem(target: Target, patch?: Partial<ItemPrState>) {
      const index = items.findIndex((known) => matches(known, target))
      const existing = index >= 0 ? items.splice(index, 1)[0] : undefined
      const nextPr = patch
        ? {
            ...(existing?.pr ?? emptyPrState(target, host)),
            ...patch,
            owner: target.owner,
            repo: target.repo,
            number: target.number
          }
        : existing?.pr
      if (existing) {
        // Preserve item identity across compatible slice updates while keeping LRU ordering.
        existing.pr = nextPr
        items.unshift(existing)
        return existing
      }
      const next: Item = { owner: target.owner, repo: target.repo, number: target.number, pr: nextPr }
      items.unshift(next)
      if (items.length > 100) items.pop()
      return next
    }
    async function parse(request: unknown) {
      const rpc = await parsePageCall(pageContract, request)
      const { input } = rpc
      if (('host' in input && input.host !== undefined && input.host !== host) || 'workspacePath' in input)
        throw new Error('Invalid GitHub location')
      return rpc
    }
    async function invoke(
      { method, input }: GitHubCall,
      signal: AbortSignal,
      review?: GitHubItemTarget,
      reader?: GitHubReader
    ) {
      const procedure = resolveRouterProcedure(router, method.split('.'))
      if (!procedure) throw new Error('No such GitHub procedure')
      return call(procedure, input, { context: { signal, review, reader }, signal })
    }
    async function query(request: unknown, signal: AbortSignal, reader?: SurfaceReader) {
      const store = views()
      const rpc = await parse(request)
      allowRead(route, rpc)
      const { method, input } = rpc
      if (method === 'auth.status') {
        const status = await adapter.getAuthStatus(signal, true, host)
        return { ...status, binaryPath: null, error: undefined }
      }
      if (!account) throw new Error('Sign in to GitHub')
      if (method === 'avatar.read') return avatars.read(input.urls, signal)
      if (method === 'list.prefetch') {
        const { owner, repo, number } = input
        if (route === 'issues') {
          if (adapter.getRepoIssueOverview) await adapter.getRepoIssueOverview(owner, repo, number, signal)
          else await adapter.getRepoIssueDetail(owner, repo, number, signal)
        } else if (adapter.getRepoPullRequestOverview) {
          await adapter.getRepoPullRequestOverview(owner, repo, number, signal, false, host)
        } else {
          await adapter.getRepoPullRequestDetail(owner, repo, number, signal, false, host)
        }
        return null
      }
      if (method === 'list.release') {
        readings.release(input.part, input)
        return null
      }
      if (method === 'list.view') {
        if (input.view.route !== route) throw new Error('Wrong GitHub list')
        if (input.revision > revision) {
          store.set(viewKey(route, account), input.view)
          revision = input.revision
        }
        return null
      }
      if (detailTarget && 'owner' in input && 'repo' in input && 'number' in input && !matches(detailTarget, input)) {
        throw new Error('Unknown or stale GitHub target')
      }
      if (isAgentCall(rpc)) {
        if (rpc.method === 'agent.sessions') {
          const target = route === 'inbox' ? rpc.input : requestedItem(items, rpc)
          return agent.query(account, target, rpc)
        }
        const { pr } = requestedItem(items, rpc)
        if (!pr) throw new Error('Unknown pull request')
        return agent.query(account, pr, rpc)
      }
      if (
        method === 'pr.checkLog' ||
        method === 'pr.artifacts' ||
        method === 'inbox.diff' ||
        method === 'issues.comments'
      )
        requestedItem(items, rpc)
      if (method === 'inbox.matchLocalWorkspaces') {
        if (!items.some((item) => repositoryName(item.owner, item.repo) === repositoryName(input.owner, input.repo)))
          throw new Error('Unknown repository')
        const registered = new Set((await ctx.api.workspace.list()).map((w) => w.path))
        if (!input.workspacePaths.every((path) => registered.has(path))) throw new Error('Unknown workspace')
        return {
          matches: await adapter.matchLocalWorkspaces(input.owner, input.repo, input.workspacePaths, signal, host)
        }
      }
      let visible: ReturnType<typeof readings.observe>
      if (method === 'inbox.list' || method === 'issues.list')
        visible = readings.observe(reader, method === 'inbox.list' && input.cursor ? `cursor:${input.cursor}` : 'list')
      if (method === 'inbox.detail' || method === 'issues.detail') visible = readings.observe(reader, 'detail', input)
      if (method === 'pr.overview' || method === 'issues.overview')
        visible = readings.observe(reader, 'overview', input)
      if (method === 'pr.timeline') visible = readings.observe(reader, 'timeline', input)
      if (method === 'pr.checks') visible = readings.observe(reader, 'checks', input)
      if (method === 'pr.files') visible = readings.observe(reader, 'files', input)
      if (method === 'pr.artifacts')
        visible = readings.observe(reader, 'reports', { owner: input.owner, repo: input.repo, number: input.number })
      const result: unknown = await invoke(rpc, signal, undefined, visible).finally(visible?.retire)
      visible?.signal.throwIfAborted()
      if (
        method === 'inbox.list' ||
        method === 'issues.list' ||
        method === 'inbox.reviewerCandidates' ||
        method === 'issues.comments'
      )
        avatars.remember(result)
      if (result && (method === 'inbox.detail' || method === 'issues.detail')) {
        const pr = method === 'inbox.detail' ? AccountPullRequestDetailSchema.parse(result) : undefined
        const item = pr ?? AccountIssueDetailSchema.parse(result)
        if (
          !matches(item, input) ||
          (pr?.host && pr.host !== host) ||
          (pr?.viewerLogin && gitHubViewerKey(host, pr.viewerLogin) !== account)
        )
          throw new Error('GitHub detail changed')
        avatars.remember(item)
        upsertItem({ owner: item.owner, repo: item.repo, number: item.number }, pr)
        if (pr) return { ...pr, linkedSessionIds: await agent.sessions(account, pr) }
      }
      if (result && method === 'pr.overview') {
        const overview = AccountPullRequestOverviewSchema.parse(result)
        if (
          !matches(overview, input) ||
          (overview.host && overview.host !== host) ||
          (overview.viewerLogin && gitHubViewerKey(host, overview.viewerLogin) !== account)
        )
          throw new Error('GitHub detail changed')
        avatars.remember(overview)
        const previous = items.find((item) => matches(item, overview))
        const revisionChanged = Boolean(
          previous?.pr &&
          ((previous.pr.baseRefOid && overview.baseRefOid && previous.pr.baseRefOid !== overview.baseRefOid) ||
            (previous.pr.headRefOid && overview.headRefOid && previous.pr.headRefOid !== overview.headRefOid))
        )
        if (revisionChanged) comparisons.delete(targetKey(overview))
        upsertItem(overview, {
          host: overview.host ?? host,
          id: overview.id,
          title: overview.title,
          headRefName: overview.headRefName,
          baseRefOid: overview.baseRefOid,
          headRefOid: overview.headRefOid,
          isCrossRepository: overview.isCrossRepository,
          viewerLogin: overview.viewerLogin,
          ...(revisionChanged ? { files: [] } : {})
        })
      }
      if (result && method === 'pr.timeline') {
        const timeline = AccountPullRequestTimelineSchema.parse(result)
        if (
          !matches(timeline, input) ||
          (timeline.host && timeline.host !== host) ||
          (timeline.viewerLogin && gitHubViewerKey(host, timeline.viewerLogin) !== account)
        )
          throw new Error('GitHub detail changed')
        avatars.remember(timeline)
        upsertItem(timeline, {
          host: timeline.host ?? host,
          comments: timeline.comments,
          reviewThreads: timeline.reviewThreads
        })
      }
      if (result && method === 'pr.checks') {
        const checks = AccountPullRequestChecksSchema.parse(result)
        if (!matches(checks, input) || (checks.host && checks.host !== host)) throw new Error('GitHub detail changed')
        upsertItem(checks, {
          host: checks.host ?? host,
          checks: checks.checks
        })
      }
      if (result && method === 'pr.files') {
        const files = AccountPullRequestFilesSchema.parse(result)
        if (!matches(files, input) || (files.host && files.host !== host)) throw new Error('GitHub detail changed')
        const known = items.find((item) => matches(item, files))
        const revisionMismatch = Boolean(
          known?.pr &&
          ((known.pr.baseRefOid && files.baseRefOid && known.pr.baseRefOid !== files.baseRefOid) ||
            (known.pr.headRefOid && files.headRefOid && known.pr.headRefOid !== files.headRefOid))
        )
        if (revisionMismatch) {
          // Reject stale or newer file revisions without advancing stored headRefOid ahead of overview/diff.
          comparisons.delete(targetKey(files))
        } else {
          upsertItem(files, {
            host: files.host ?? host,
            baseRefOid: known?.pr?.baseRefOid || files.baseRefOid,
            headRefOid: known?.pr?.headRefOid || files.headRefOid,
            files: files.files
          })
        }
      }
      if (result && method === 'issues.overview') {
        const issue = AccountIssueOverviewSchema.parse(result)
        if (!matches(issue, input)) throw new Error('GitHub detail changed')
        avatars.remember(issue)
        upsertItem(issue)
      }
      if (route === 'detail' && result && method === 'inbox.diff' && !input.commitOid) {
        const diffRes = result as { diff: string; truncated: boolean; commitOid?: string }
        const known = items.find((item) => matches(item, input))
        const baseRefOid = input.baseRefOid ?? known?.pr?.baseRefOid
        const headRefOid = input.headRefOid ?? known?.pr?.headRefOid
        const key = targetKey(input)
        if (
          baseRefOid &&
          headRefOid &&
          FULL_OID_RE.test(baseRefOid) &&
          FULL_OID_RE.test(headRefOid) &&
          (!known?.pr?.baseRefOid || known.pr.baseRefOid === baseRefOid) &&
          (!known?.pr?.headRefOid || known.pr.headRefOid === headRefOid) &&
          (!diffRes.commitOid || diffRes.commitOid === headRefOid)
        ) {
          const { files } = reviewFiles(diffRes.diff, diffRes.truncated)
          comparisons.set(key, { baseRefOid, headRefOid, files })
        } else {
          comparisons.delete(key)
        }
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
        const pr =
          route === 'detail' ? (selected ?? items[0]?.pr) : route === 'inbox' ? requestedItem(items, rpc).pr : undefined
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
          let currentItem: Item
          try {
            currentItem = requestedItem(items, rpc)
          } catch {
            throw new Error('Stale GitHub action')
          }
          if (!items.includes(item) || currentItem !== item) throw new Error('Stale GitHub action')
          return { data: await invoke(rpc, operation, item.pr ? { host, owner, repo, number } : undefined) }
        }
      }
    }
    return {
      query,
      prepare,
      readings,
      comparison(target: Target) {
        return comparisons.get(targetKey(target))
      }
    }
  }
  function current(model: unknown) {
    const page = model && typeof model === 'object' ? pages.get(model) : undefined
    if (!page) throw new Error('Unknown GitHub page')
    return page
  }
  return {
    async readPage(request, signal, reader?: SurfaceReader) {
      const readings = pageReadings()
      const data = await surfaces.readPage!(request, signal, readings.observe(reader, 'model'))
      if ('ready' in data) {
        pages.set(data, bind(request.route, data.host, null, data.labels, readings))
        return data
      }
      const { host, labels } = data
      const login = 'account' in data ? data.account : z.object({ account: z.string() }).parse(request.target).account
      const pullRequest = 'pullRequest' in data ? data.pullRequest : undefined
      const detailTarget =
        request.route === 'detail' && 'number' in data
          ? { owner: data.owner, repo: data.repo, number: data.number }
          : undefined
      const seed = 'seed' in data ? data.seed : undefined
      const { prDefaultMergeMethod } = await readGitHubSettings(ctx.storage)
      const view =
        login && (request.route === 'inbox' || request.route === 'issues')
          ? listViewSchema.safeParse(views().get(viewKey(request.route, login))).data
          : undefined
      const model = {
        ...data,
        view: view?.route === request.route ? view : undefined,
        prDefaultMergeMethod
      }
      pages.set(model, bind(request.route, host, login, labels, readings, pullRequest, detailTarget, seed))
      return model
    },
    async refreshPage({ route, target }, model, focus) {
      if (model) {
        await current(model).readings.refresh(
          ctx,
          focus ??
            ('number' in model
              ? sessionOverviewPrKey({ owner: model.owner, repo: model.repo, number: model.number })
              : undefined)
        )
      } else if (route === 'detail') {
        adapter.invalidatePullRequest(GitHubItemTargetSchema.parse(target))
      } else if (route === 'inbox' || route === 'issues') {
        adapter.invalidateList(route === 'issues' ? 'issue' : 'pr', (await readGitHubSettings(ctx.storage)).githubHost)
      }
    },
    async queryPage(_request, model, input, signal, reader?: SurfaceReader) {
      return current(model).query(input, signal, reader)
    },
    async preparePageAction(request, model, intent, signal) {
      if (intent && typeof intent === 'object' && 'method' in intent)
        return current(model).prepare(intent, request.scope?.sessionId, signal)
      if (request.route === 'detail' && request.scope) {
        const target = GitHubItemTargetSchema.parse(request.target)
        const comparison = current(model).comparison(target)
        return quoteReview(target, comparison ?? model, intent)
      }
      return surfaces.preparePageAction!(request, model, intent, signal)
    }
  } satisfies Partial<SurfaceProvider<GitHubModel>>
}
