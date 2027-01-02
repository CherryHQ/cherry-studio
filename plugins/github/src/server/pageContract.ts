import * as z from 'zod'

import type { AgentSessionSummary, AgentSummary, WorkspaceSummary } from '@cherrystudio/plugin-sdk/api'
import { oc, rpcType, type PageCall } from '@cherrystudio/plugin-sdk/server'

import { avatarBatchSize, avatarUrlLimit } from '../pageCalls'
import { listViewSchema, type ListView } from './listView'
import type { ReviewComparison } from './reviewDraft'
import {
  AccountPullRequestDetailSchema,
  inboxDetailInput,
  githubRpcContract,
  type PrDetailSeed,
  type PrMergeMethod,
  type AccountPullRequestDetail
} from './rpcContract'

export interface ReviewModel {
  host: string
  owner: string
  repo: string
  number: number
  seed?: PrDetailSeed
  pullRequest?: AccountPullRequestDetail
  baseRefOid?: string
  headRefOid?: string
  files?: ReviewComparison['files']
  truncated?: boolean
  rowLimit?: number
  prDefaultMergeMethod?: PrMergeMethod
}

export type CreateModel = {
  host: string
  owner: string
  repo: string
  ready: boolean
  existing?: number
  branch: string | null
  targetBranch: string | null
  prDefaultDraft: boolean
}

export type GitHubModel = {
  labels: Readonly<Record<string, string>>
  prDefaultMergeMethod?: PrMergeMethod
  view?: ListView
} & (ReviewModel | CreateModel | { host: string; account: string | null })

const id = z.string().min(1)
const target = z.strictObject({ owner: id, repo: id, number: z.int().positive() })
const linked = target.extend({ id })
const subject = z.strictObject({ id })
const registered = z.object({ id })
const {
  auth,
  issues,
  pr,
  inbox: { cloneRepo: _clone, ...inbox }
} = githubRpcContract

// The WebView has no workspace RPC, raw clone, or local-path commands.
export const pageContract = {
  avatar: {
    read: oc
      .input(z.strictObject({ urls: z.array(z.string().min(1).max(avatarUrlLimit)).min(1).max(avatarBatchSize) }))
      .output(z.array(z.string().nullable()))
  },
  auth,
  issues,
  inbox: {
    ...inbox,
    detail: oc
      .input(inboxDetailInput)
      .output(AccountPullRequestDetailSchema.extend({ linkedSessionIds: z.array(id) }).nullable())
  },
  pr: {
    overview: pr.overview,
    timeline: pr.timeline,
    checks: pr.checks,
    files: pr.files,
    checkLog: pr.checkLog,
    artifacts: pr.artifacts,
    artifactCredential: pr.artifactCredential
  },
  list: {
    view: oc.input(z.strictObject({ revision: z.int().positive(), view: listViewSchema })).output(z.null()),
    prefetch: oc.input(target).output(z.null()),
    release: oc
      .input(target.extend({ part: z.enum(['detail', 'overview', 'timeline', 'checks', 'files', 'reports']) }))
      .output(z.null())
  },
  window: { openUrl: oc.input(z.strictObject({ url: z.url() })).output(z.null()) },
  agent: {
    sessions: oc.input(target).output(z.array(id)),
    list: oc.input(target).output(rpcType<readonly AgentSummary[]>()),
    workspaces: oc.input(target).output(rpcType<readonly WorkspaceSummary[]>()),
    session: oc.input(linked).output(rpcType<AgentSessionSummary | null>()),
    pick: oc.input(target).output(registered),
    clone: oc.input(target).output(registered),
    create: oc
      .input(target.extend({ agentId: id, workspaceId: id, worktree: z.boolean(), headRefOid: id.optional() }))
      .output(rpcType<AgentSessionSummary | { headMoved: true }>()),
    chat: oc.input(linked).output(z.null()),
    open: oc.input(linked).output(z.null()),
    delete: oc.input(linked).output(z.boolean()),
    autofix: oc.input(subject).output(z.void()),
    address: oc.input(subject).output(z.void())
  }
}
export type GitHubPageContract = typeof pageContract
export type GitHubCall = PageCall<GitHubPageContract>
