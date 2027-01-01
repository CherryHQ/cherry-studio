import type { DiffFileHunk } from '../domain/diff'

export type {
  DiffFileChangeKind,
  DiffFileContent,
  DiffFileHunk,
  DiffFileSummary,
  DiffScopeDescriptor,
  DiffScopeGroup,
  DiffScopeKind
} from '../domain/diff'

export interface DiffFileFullContents {
  readonly oldContents: string
  readonly newContents: string
}

export type DiffReviewTarget =
  | { readonly kind: 'scope'; readonly scopeId: string; readonly filePath?: string; readonly preferSaved?: boolean }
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
