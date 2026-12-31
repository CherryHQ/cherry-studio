export type DiffFileChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type-changed' | 'untracked'

export type DiffScopeKind = 'turn' | 'tool-call' | 'workspace' | 'comparison' | 'snapshot' | 'external'

export type DiffScopeGroup = 'session' | 'workspace' | 'history' | 'external'

export interface DiffScopeDescriptor {
  readonly id: string
  readonly kind: DiffScopeKind
  readonly label: string
  /** Optional concise mode label rendered inside the scope picker trigger. */
  readonly triggerLabel?: string
  readonly comparisonRef?: { readonly value: string; readonly label: string }
  readonly description?: string
  readonly group?: DiffScopeGroup
  readonly badge?: string
  readonly emptyMessage?: string
}

export interface DiffFileSummary {
  readonly path: string
  readonly previousPath: string | null
  readonly kind: DiffFileChangeKind
  /** Counts exclude edits without an observed before/after pair. */
  readonly partial?: boolean
  readonly additions: number
  readonly deletions: number
  readonly binary: boolean
  readonly fingerprint?: string
  /** Content-sensitive revision token that changes whenever the file diff content changes. */
  readonly contentDigest?: string
}

export interface DiffFileHunk {
  readonly oldString?: string
  readonly newString?: string
  readonly oldStartLine?: number
  readonly newStartLine?: number
}

export type DiffFileContent =
  | {
      readonly format: 'patch'
      readonly path: string
      readonly previousPath: string | null
      readonly kind: DiffFileChangeKind
      readonly binary: boolean
      readonly patch: string
      readonly truncated: boolean
    }
  | {
      readonly format: 'hunks'
      readonly path: string
      readonly previousPath: string | null
      readonly kind: DiffFileChangeKind
      readonly binary: false
      readonly hunks: readonly DiffFileHunk[]
      readonly truncated: boolean
    }
