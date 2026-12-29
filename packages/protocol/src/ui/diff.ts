export type DiffFileChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type-changed' | 'untracked'

export type DiffScopeKind = 'turn' | 'tool-call' | 'workspace' | 'comparison' | 'snapshot' | 'external'

export type DiffScopeGroup = 'session' | 'workspace' | 'history' | 'external'

export interface DiffScopeDescriptor {
  readonly id: string
  readonly kind: DiffScopeKind
  readonly label: string
  /** Optional concise mode label rendered inside the scope picker trigger. */
  readonly triggerLabel?: string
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

export interface DiffFileFullContents {
  readonly oldContents: string
  readonly newContents: string
}

export type DiffReviewTarget =
  | { readonly kind: 'scope'; readonly scopeId: string; readonly filePath?: string }
  | { readonly kind: 'turn'; readonly turnId: string; readonly filePath?: string }
  | { readonly kind: 'tool-call'; readonly toolCallId: string; readonly filePath?: string }

export type DiffAnnotationSide = 'additions' | 'deletions'

export interface DiffLineRange {
  readonly start: number
  readonly side?: DiffAnnotationSide
  readonly end: number
  readonly endSide?: DiffAnnotationSide
}

export interface DiffLineAnnotation<TMetadata = unknown> {
  readonly side: DiffAnnotationSide
  readonly lineNumber: number
  readonly metadata: TMetadata
}

export type DiffViewSource =
  | {
      readonly kind: 'patch'
      readonly filePath: string
      readonly previousPath?: string | null
      readonly patch: string
    }
  | {
      readonly kind: 'hunks'
      readonly filePath: string
      readonly previousPath?: string | null
      readonly hunks: readonly DiffFileHunk[]
    }
  | {
      readonly kind: 'contents'
      readonly filePath: string
      readonly previousPath?: string | null
      readonly oldContents: string
      readonly newContents: string
    }
