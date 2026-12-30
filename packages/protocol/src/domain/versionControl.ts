import type { DiffFileContent, DiffFileSummary, DiffScopeDescriptor } from './diff'

type Operation<Input, Output> = { input: Input; output: Output }
type Workspace = { workspacePath: string }
type Session = Workspace & { sessionId?: string }
type Project = { workspaceId: string }
type Ok = { ok: true }
type ReferenceQuery = { parentPath: string; activeRef?: string; limit: number }
type ReferenceTarget = Workspace & { targetRef: string; targetKind: 'local' | 'remote' }
type CloneInput = { url: string; branch?: string }

export type VcsRef = {
  ref: string
  name: string
  kind: 'local' | 'remote'
  isCurrent: boolean
  isDefault: boolean
  isWorktree: boolean
}

export type VcsRefItem = VcsRef & {
  remoteName?: string
  remote?: { name: string; hint: string }
  base: VcsBaseSelection
  preferredBase: VcsBaseSelection
}

export type BranchRow<TRef extends VcsRef = VcsRefItem> = { name: string; local?: TRef; remotes: TRef[] }
export type BranchPage<TRef extends VcsRef = VcsRefItem> = {
  items: BranchRow<TRef>[]
  totalCount: number
  currentBranch: string | null
}
export type VcsBranchQuery = Workspace & { readMode?: 'prefer-cache' | 'refresh'; preloadLimit?: number }

export type VcsSwitchPlan = { targetBranchName: string } & (
  | { action: 'current' }
  | { action: 'blocked'; reasonKey: string }
  | { action: 'switch'; strategy: string }
  | { action: 'confirm'; dirtyCount: number; choices: { value: string; labelKey: string }[] }
)

export type VcsAction = {
  id: string
  labelKey: string
  disabled?: boolean
} & (
  | { kind: 'message'; titleKey: string; primary?: boolean }
  | { kind: 'sync'; direction: 'up' | 'down'; count: number }
)

export type VcsActionStatus = {
  label: string
  target: string | null
  dirtyCount: number
  summary?: string
  actions: VcsAction[]
}

export type VcsActionResult =
  | { kind: 'success'; labelKey: string; values?: Record<string, string>; revision?: string }
  | { kind: 'partial'; revision: string; labelKey?: string; message: string }

export type VcsEnvironment = {
  tone: 'success' | 'warning' | 'error'
  labelKey: string
  helpUrl?: string
  hintKey?: string
  copyText?: string
  fields: { labelKey: string; value: string; wide?: boolean }[]
}

export type VcsClonePreview = {
  urlInvalid: boolean
  branchInvalid: boolean
  root: string
  repository?: { key: string; url: string; name: string; path: string; avatarUrl?: string }
}

export type VcsCloneProgress = {
  operationId: string
  statusLine?: string
  percent?: number
  logLines?: readonly string[]
}

export type VcsProjectChoice = {
  mode: string
  labelKey: string
  descriptionKey: string
  options: { value: string; labelKey: string }[]
}

export type VcsBaseSelection = {
  ref?: string
  label?: string
  preferRemote: boolean
  usingRemote: boolean
  options?: Record<string, unknown>
}

export type VcsScope = Pick<DiffScopeDescriptor, 'id' | 'kind' | 'group' | 'badge' | 'comparisonRef'> & {
  labelKey: string
  emptyKey: string
  triggerKey?: string
  values?: Record<string, string | number>
}

/** Native controls submit user intent. Providers choose labels, targets and opaque diff identifiers. */
export type VersionControlOperations = {
  env: {
    status: Operation<Record<string, never>, VcsEnvironment>
  }
  repo: {
    preview: Operation<CloneInput, VcsClonePreview>
    preflightClone: Operation<
      CloneInput,
      | { status: 'ready'; path: string; defaultName: string }
      | { status: 'clone'; targetPath: string; defaultName: string }
      | { status: 'rejected'; labelKey: string; branch: string }
    >
    clone: Operation<CloneInput & { operationId?: string }, { path: string; reused: boolean; defaultName: string }>
  }
  project: {
    getDefaultMode: Operation<Project, VcsProjectChoice>
    setDefaultMode: Operation<Project & { mode: string }, { mode: string }>
  }
  refs: {
    getCachedRefs: Operation<ReferenceQuery, (BranchPage & { shouldRevalidate?: true }) | null>
    listRefs: Operation<Omit<ReferenceQuery, 'limit'> & { query?: string; offset?: number; limit?: number }, BranchPage>
    getCurrentBranch: Operation<VcsBranchQuery, { branch: string | null; shouldRevalidate?: true }>
    getBaseDefaults: Operation<
      { parentPath: string; workspaceId?: string; options?: Record<string, unknown>; intent?: string },
      VcsBaseSelection & { defaulted?: boolean; persist: boolean; retained: Record<string, unknown> }
    >
    setBaseDefault: Operation<Project & { options: Record<string, unknown> }, Ok>
  }
  branch: {
    inspectSwitch: Operation<ReferenceTarget, VcsSwitchPlan>
    switch: Operation<ReferenceTarget & { strategy: string }, { branch: string | null; labelKey: string }>
  }
  changes: {
    status: Operation<Workspace, VcsActionStatus>
    scopes: Operation<Session & { history: boolean }, VcsScope[]>
    setTargetBranch: Operation<
      Workspace & { sessionId: string; targetBranch: string },
      { branch: string; label: string }
    >
    working: Operation<Workspace, { scopeId: string; files: DiffFileSummary[] }>
    summary: Operation<Workspace & { scopeId: string }, DiffFileSummary[]>
    fileDiff: Operation<
      Workspace & {
        scopeId: string
        filePath: string
        full?: boolean
        kind: DiffFileSummary['kind']
        previousPath?: string | null
      },
      DiffFileContent
    >
    checkIgnored: Operation<Workspace & { paths: string[] }, string[]>
    execute: Operation<
      Workspace & { actionId: string; target: string | null; message?: string; paths?: string[] },
      VcsActionResult
    >
  }
}
