import * as z from 'zod'

import { oc } from '@cherrystudio/plugin-sdk/server'

import { REF_LIST_LIMIT } from '../contract/refList'

export const GitRefItemSchema = z.object({
  ref: z.string(),
  name: z.string(),
  kind: z.enum(['local', 'remote']),
  isCurrent: z.boolean(),
  isDefault: z.boolean(),
  upstream: z.object({ remote: z.string(), ref: z.string() }).optional(),
  isWorktree: z.boolean()
})
export type GitRefItem = z.infer<typeof GitRefItemSchema>

export const VcsHeadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('branch'), name: z.string() }),
  z.object({ kind: z.literal('detached'), sha: z.string() })
])

export const VcsStatusSchema = z.object({
  head: VcsHeadSchema,
  upstream: z.string().nullable(),
  ahead: z.number().int(),
  behind: z.number().int(),
  dirtyCount: z.number().int(),
  stagedCount: z.number().int(),
  unstagedCount: z.number().int(),
  untrackedCount: z.number().int(),
  hasConflicts: z.boolean()
})
export type VcsStatusDto = z.infer<typeof VcsStatusSchema>

export const VcsDiffScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('working') }),
  z.object({ kind: z.literal('staged') }),
  z.object({ kind: z.literal('unstaged') }),
  z.object({ kind: z.literal('target'), targetBranch: z.string().min(1) }),
  z.object({ kind: z.literal('commit'), sha: z.string().min(1) }),
  z.object({
    kind: z.literal('turn'),
    assistantMessageId: z.string().min(1),
    beforeTreeOid: z.string().min(1),
    afterTreeOid: z.string().min(1)
  })
])
export type VcsDiffScopeDto = z.infer<typeof VcsDiffScopeSchema>

export const VcsFileChangeKindSchema = z.enum([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'type-changed',
  'untracked'
])

export const VcsChangedFileSchema = z.object({
  path: z.string(),
  previousPath: z.string().nullable(),
  kind: VcsFileChangeKindSchema,
  additions: z.number().int(),
  deletions: z.number().int(),
  binary: z.boolean(),
  contentDigest: z.string().optional()
})
export type VcsChangedFileDto = z.infer<typeof VcsChangedFileSchema>

export const VcsCommitSchema = z.object({
  sha: z.string(),
  shortSha: z.string(),
  subject: z.string(),
  author: z.string(),
  authoredAt: z.number()
})
export type VcsCommitDto = z.infer<typeof VcsCommitSchema>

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
    deletions: z.number().int().nonnegative()
  }),
  VcsTurnSnapshotBaseSchema.extend({
    completeness: z.literal('incomplete'),
    incompleteReason: VcsTurnSnapshotIncompleteReasonSchema
  })
])
export type VcsTurnSnapshotDto = z.infer<typeof VcsTurnSnapshotSchema>

export const VcsFileDiffSchema = z.object({
  path: z.string(),
  previousPath: z.string().nullable(),
  kind: VcsFileChangeKindSchema,
  binary: z.boolean(),
  patch: z.string(),
  truncated: z.boolean()
})
export type VcsFileDiffDto = z.infer<typeof VcsFileDiffSchema>

const WorkspacePathInput = z.object({ workspacePath: z.string().min(1) })
const RefLimit = z.number().int().min(1).max(REF_LIST_LIMIT)
const CachedRefsInput = z.object({ parentPath: z.string().min(1), activeRef: z.string().optional(), limit: RefLimit })
const ListRefsInput = CachedRefsInput.extend({
  query: z.string().optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: RefLimit.optional()
})
const RefListResult = z.object({
  items: z.array(GitRefItemSchema),
  totalCount: z.number().int().nonnegative(),
  currentBranch: z.string().nullable()
})
const BranchRowSchema = z.object({
  name: z.string(),
  local: GitRefItemSchema.optional(),
  remotes: z.array(GitRefItemSchema)
})
export type BranchRow = z.infer<typeof BranchRowSchema>
const BranchPage = RefListResult.extend({ items: z.array(BranchRowSchema) })
export type BranchPage = z.infer<typeof BranchPage>
const CachedRefsResult = BranchPage.extend({ shouldRevalidate: z.literal(true).optional() }).nullable()
const CurrentBranchInput = WorkspacePathInput.extend({
  readMode: z.enum(['prefer-cache', 'refresh']).optional(),
  preloadLimit: RefLimit.optional()
})
const InspectSwitchInput = WorkspacePathInput.extend({
  targetRef: z.string().min(1),
  targetKind: z.enum(['local', 'remote'])
})
const InspectSwitchResult = z.object({
  dirtyCount: z.number().int().nonnegative(),
  isCurrent: z.boolean(),
  checkedOutInWorktree: z.boolean(),
  targetBranchName: z.string()
})
export type InspectSwitchInput = z.infer<typeof InspectSwitchInput>
export type InspectSwitchResult = Readonly<z.infer<typeof InspectSwitchResult>>
export type CachedRefsInput = z.infer<typeof CachedRefsInput>
export type CachedRefsResult = z.infer<typeof CachedRefsResult>
export type ListRefsInput = z.infer<typeof ListRefsInput>
export type RefListResult = Readonly<z.infer<typeof RefListResult>>
export type CurrentBranchInput = z.infer<typeof CurrentBranchInput>
const OkOutput = z.object({ ok: z.literal(true) })

const WorktreeProjectModeSchema = z.enum(['current', 'worktree'])
export const WorktreeStartDefaultsSchema = z.object({
  startFromRemote: z.boolean(),
  preferRemote: z.boolean().optional(),
  baseRef: z.string().optional(),
  remote: z.object({ remote: z.string(), ref: z.string() }).nullable()
})
export type WorktreeStartDefaults = z.infer<typeof WorktreeStartDefaultsSchema>

export const VcsEnvStatusSchema = z.object({
  installed: z.boolean(),
  reason: z.enum(['not_found', 'macos_clt_missing']).optional(),
  binaryPath: z.string().nullable(),
  version: z.string().nullable(),
  worktreesRoot: z.string()
})
export type VcsEnvStatus = z.infer<typeof VcsEnvStatusSchema>

export const vcsRpcContract = {
  env: {
    status: oc.input(z.object({})).output(VcsEnvStatusSchema)
  },
  repo: {
    getReposRoot: oc.input(z.void()).output(z.object({ reposRoot: z.string() })),
    preflightClone: oc
      .input(z.object({ url: z.string().min(1), branch: z.string().optional() }))
      .output(
        z.discriminatedUnion('status', [
          z.object({ status: z.literal('ready'), path: z.string(), defaultName: z.string() }),
          z.object({ status: z.literal('clone'), targetPath: z.string(), defaultName: z.string() })
        ])
      ),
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
  worktree: {
    getCachedRefs: oc.input(CachedRefsInput).output(CachedRefsResult),
    listRefs: oc.input(ListRefsInput).output(BranchPage),
    getCurrentBranch: oc
      .input(CurrentBranchInput)
      .output(z.object({ branch: z.string().nullable(), shouldRevalidate: z.literal(true).optional() })),
    getBaseDefaults: oc
      .input(z.object({ parentPath: z.string().min(1), workspaceId: z.string().min(1).optional() }))
      .output(WorktreeStartDefaultsSchema),
    setBaseDefault: oc
      .input(
        z.object({
          workspaceId: z.string().min(1),
          baseRef: z.string().trim().max(1024).optional(),
          fetchRemote: z.string().trim().max(100).optional(),
          fetchRef: z.string().trim().max(200).optional(),
          preferRemote: z.boolean().optional()
        })
      )
      .output(OkOutput)
  },
  project: {
    getDefaultMode: oc
      .input(z.object({ workspaceId: z.string().min(1) }))
      .output(z.object({ mode: WorktreeProjectModeSchema })),
    setDefaultMode: oc
      .input(z.object({ workspaceId: z.string().min(1), mode: WorktreeProjectModeSchema }))
      .output(z.object({ mode: WorktreeProjectModeSchema }))
  },
  branch: {
    inspectSwitch: oc.input(InspectSwitchInput).output(InspectSwitchResult),
    switch: oc.input(InspectSwitchInput.extend({ strategy: z.enum(['normal', 'stash']) })).output(
      z.object({
        branch: z.string().nullable(),
        stashed: z.boolean()
      })
    )
  },
  changes: {
    status: oc.input(WorkspacePathInput).output(VcsStatusSchema),
    resolveTargetBranch: oc
      .input(WorkspacePathInput.extend({ sessionId: z.string().optional() }))
      .output(z.object({ branch: z.string().nullable() })),
    setTargetBranch: oc
      .input(WorkspacePathInput.extend({ sessionId: z.string().min(1), targetBranch: z.string().min(1) }))
      .output(z.object({ branch: z.string() })),
    commits: oc
      .input(
        WorkspacePathInput.extend({
          baseRef: z.string().optional(),
          limit: z.number().int().min(1).max(200).optional()
        })
      )
      .output(z.array(VcsCommitSchema)),
    turns: oc
      .input(
        WorkspacePathInput.extend({
          sessionId: z.string().optional(),
          limit: z.number().int().min(1).max(200).optional()
        })
      )
      .output(z.array(VcsTurnSnapshotSchema)),
    summary: oc.input(WorkspacePathInput.extend({ scope: VcsDiffScopeSchema })).output(z.array(VcsChangedFileSchema)),
    fileDiff: oc
      .input(
        WorkspacePathInput.extend({
          scope: VcsDiffScopeSchema,
          filePath: z.string().min(1),
          full: z.boolean().optional(),
          kind: VcsFileChangeKindSchema.optional(),
          previousPath: z.string().nullable().optional()
        })
      )
      .output(VcsFileDiffSchema),
    checkIgnored: oc
      .input(WorkspacePathInput.extend({ paths: z.array(z.string().min(1)).max(2000) }))
      .output(z.array(z.string())),
    stage: oc.input(WorkspacePathInput.extend({ paths: z.array(z.string()) })).output(OkOutput),
    unstage: oc.input(WorkspacePathInput.extend({ paths: z.array(z.string()) })).output(OkOutput),
    discard: oc.input(WorkspacePathInput.extend({ paths: z.array(z.string()) })).output(OkOutput),
    commit: oc
      .input(
        WorkspacePathInput.extend({
          message: z.string(),
          amend: z.boolean().optional(),
          paths: z.array(z.string().min(1)).optional()
        })
      )
      .output(z.object({ sha: z.string() })),
    push: oc
      .input(
        WorkspacePathInput.extend({
          remote: z.string().optional(),
          branch: z.string().optional(),
          setUpstream: z.boolean().optional()
        })
      )
      .output(OkOutput),
    pull: oc.input(WorkspacePathInput).output(OkOutput)
  }
}

export type VcsRpcContract = typeof vcsRpcContract
