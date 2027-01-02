import * as z from 'zod'

import type { BranchPage, VcsRef, VersionControlContract, VersionControlOperations } from '@cherrystudio/plugin-sdk'
import { oc, rpcType } from '@cherrystudio/plugin-sdk/server'

import { REF_LIST_LIMIT } from '../contract/refList'

export type GitRefItem = VcsRef & { upstream?: { remote: string; ref: string } }

export const VcsFileChangeKindSchema = z.enum([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'type-changed',
  'untracked'
])

export const VcsTurnSnapshotIncompleteReasonSchema = z.enum([
  'baseline-timeout',
  'baseline-skipped',
  'concurrent-overlap',
  'capture-failed'
])
export type VcsTurnSnapshotIncompleteReason = z.infer<typeof VcsTurnSnapshotIncompleteReasonSchema>

const VcsTurnSnapshotBaseSchema = z.object({
  turnNumber: z.number().int().positive(),
  assistantMessageId: z.string().min(1),
  sessionId: z.string().min(1),
  status: z.enum(['completed', 'failed', 'stopped']),
  startedAt: z.number(),
  completedAt: z.number()
})

export const VcsTurnSnapshotSchema = z.discriminatedUnion('completeness', [
  VcsTurnSnapshotBaseSchema.extend({
    completeness: z.literal('complete'),
    beforeTreeOid: z.string().min(1),
    afterTreeOid: z.string().min(1),
    fileCount: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    skippedOversizedPaths: z.array(z.string()).optional()
  }),
  VcsTurnSnapshotBaseSchema.extend({
    completeness: z.literal('incomplete'),
    incompleteReason: VcsTurnSnapshotIncompleteReasonSchema,
    skippedOversizedPaths: z.array(z.string()).optional()
  })
])
export type VcsTurnSnapshotDto = z.infer<typeof VcsTurnSnapshotSchema>

const WorkspacePathInput = z.object({ workspacePath: z.string().min(1) })
const RefLimit = z.number().int().min(1).max(REF_LIST_LIMIT)
const CachedRefsInput = z.object({ parentPath: z.string().min(1), activeRef: z.string().optional(), limit: RefLimit })
const ListRefsInput = CachedRefsInput.extend({
  query: z.string().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: RefLimit.optional()
})
export type GitBranchPage = BranchPage<GitRefItem>
export type GitBranchRow = GitBranchPage['items'][number]
export type RefListResult = Omit<GitBranchPage, 'items'> & { items: GitRefItem[] }
export type CachedRefsResult = (GitBranchPage & { shouldRevalidate?: true }) | null
const CurrentBranchInput = WorkspacePathInput.extend({
  readMode: z.enum(['prefer-cache', 'refresh']).optional(),
  preloadLimit: RefLimit.optional()
})
const InspectSwitchInput = WorkspacePathInput.extend({
  targetRef: z.string().min(1),
  targetKind: z.enum(['local', 'remote'])
})
export type InspectSwitchResult = {
  dirtyCount: number
  isCurrent: boolean
  checkedOutInWorktree: boolean
  targetBranchName: string
}
export type InspectSwitchInput = z.infer<typeof InspectSwitchInput>
export type CachedRefsInput = z.infer<typeof CachedRefsInput>
export type ListRefsInput = z.infer<typeof ListRefsInput>
export type CurrentBranchInput = z.infer<typeof CurrentBranchInput>
const OkOutput = z.object({ ok: z.literal(true) })

const BaseQuery = z.object({
  parentPath: z.string().min(1),
  workspaceId: z.string().min(1).optional(),
  intent: z.string().optional(),
  options: z.record(z.string(), z.unknown()).optional()
})
type View<
  Group extends keyof VersionControlOperations,
  Method extends keyof VersionControlOperations[Group]
> = VersionControlOperations[Group][Method] extends { output: infer O } ? O : never

const contract = {
  env: {
    status: oc.input(z.object({})).output(rpcType<View<'env', 'status'>>())
  },
  repo: {
    preview: oc
      .input(z.object({ url: z.string(), branch: z.string().optional() }))
      .output(rpcType<View<'repo', 'preview'>>()),
    preflightClone: oc
      .input(z.object({ url: z.string().min(1), branch: z.string().optional() }))
      .output(rpcType<View<'repo', 'preflightClone'>>()),
    clone: oc
      .input(
        z.object({
          url: z.string().min(1),
          branch: z.string().optional(),
          operationId: z.string().min(1).optional()
        })
      )
      .output(z.object({ path: z.string(), reused: z.boolean(), defaultName: z.string() }))
  },
  refs: {
    getCachedRefs: oc.input(CachedRefsInput).output(rpcType<View<'refs', 'getCachedRefs'>>()),
    listRefs: oc.input(ListRefsInput).output(rpcType<View<'refs', 'listRefs'>>()),
    getCurrentBranch: oc
      .input(CurrentBranchInput)
      .output(z.object({ branch: z.string().nullable(), shouldRevalidate: z.literal(true).optional() })),

    getBaseDefaults: oc.input(BaseQuery).output(rpcType<View<'refs', 'getBaseDefaults'>>()),
    setBaseDefault: oc
      .input(
        z.object({
          workspaceId: z.string().min(1),
          options: z.object({
            baseRef: z.string().trim().max(1024).optional(),
            fetchRemote: z.string().trim().max(100).optional(),
            fetchRef: z.string().trim().max(200).optional(),
            preferRemote: z.boolean().optional()
          })
        })
      )
      .output(OkOutput)
  },
  project: {
    getDefaultMode: oc
      .input(z.object({ workspaceId: z.string().min(1) }))
      .output(rpcType<View<'project', 'getDefaultMode'>>()),
    setDefaultMode: oc
      .input(z.object({ workspaceId: z.string().min(1), mode: z.string() }))
      .output(z.object({ mode: z.string() }))
  },
  branch: {
    inspectSwitch: oc.input(InspectSwitchInput).output(rpcType<View<'branch', 'inspectSwitch'>>()),
    switch: oc.input(InspectSwitchInput.extend({ strategy: z.enum(['normal', 'stash']) })).output(
      z.object({
        branch: z.string().nullable(),
        labelKey: z.string()
      })
    )
  },
  changes: {
    turns: oc
      .input(
        WorkspacePathInput.extend({
          sessionId: z.string().optional(),
          limit: z.number().int().min(1).max(200).optional()
        })
      )
      .output(z.array(VcsTurnSnapshotSchema)),
    scopes: oc
      .input(WorkspacePathInput.extend({ sessionId: z.string().optional(), history: z.boolean() }))
      .output(rpcType<View<'changes', 'scopes'>>()),
    setTargetBranch: oc
      .input(WorkspacePathInput.extend({ sessionId: z.string().min(1), targetBranch: z.string().min(1) }))
      .output(z.object({ branch: z.string(), label: z.string() })),
    suggest: oc.input(WorkspacePathInput.extend({ revision: z.string().length(64) }).strict()).output(z.string()),
    summary: oc
      .input(WorkspacePathInput.extend({ scopeId: z.string().min(1) }))
      .output(rpcType<View<'changes', 'summary'>>()),
    fileDiff: oc
      .input(
        WorkspacePathInput.extend({
          scopeId: z.string().min(1),
          filePath: z.string().min(1),
          full: z.boolean().optional(),
          kind: VcsFileChangeKindSchema,
          previousPath: z.string().nullable().optional()
        })
      )
      .output(rpcType<View<'changes', 'fileDiff'>>()),
    checkIgnored: oc
      .input(WorkspacePathInput.extend({ paths: z.array(z.string().min(1)).max(2000) }))
      .output(z.array(z.string())),
    stage: oc.input(WorkspacePathInput.extend({ paths: z.array(z.string()) })).output(OkOutput),
    unstage: oc.input(WorkspacePathInput.extend({ paths: z.array(z.string()) })).output(OkOutput),
    discard: oc.input(WorkspacePathInput.extend({ paths: z.array(z.string()) })).output(OkOutput),
    execute: oc
      .input(
        WorkspacePathInput.extend({
          actionId: z.string().min(1),
          target: z.string().min(1).nullable(),
          message: z.string().max(16384),
          revision: z.string().length(64)
        }).strict()
      )
      .output(rpcType<View<'changes', 'execute'>>())
  }
}

export const vcsRpcContract = contract satisfies VersionControlContract
