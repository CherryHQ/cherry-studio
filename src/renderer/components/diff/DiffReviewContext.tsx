import { createContext, type ReactNode, use } from 'react'

import type { DiffFileContent, DiffFileFullContents, DiffFileSummary } from '@cherrystudio/plugin-sdk/ui/agent'

import type { DiffLineComment } from './StyledDiffView'

export interface DiffReviewState {
  panelActive: boolean
  supportsFullContents: boolean
  diffStyle: 'unified' | 'split'
  overflow: 'scroll' | 'wrap'
  autoCollapseReviewed: boolean
  refreshSeq: number
  /** Incremented when layout changes invalidate cached offscreen placeholder heights. */
  layoutVersion: number
}

export interface DiffReviewActions {
  peekDiff: (
    file: DiffFileSummary,
    contextVersion: object | undefined,
    fullDiff: boolean
  ) => DiffFileContent | undefined
  loadDiff: (
    file: DiffFileSummary,
    contextVersion: object | undefined,
    options: { full: boolean; signal: AbortSignal }
  ) => Promise<DiffFileContent>
  loadFullContents: (
    file: DiffFileSummary,
    contextVersion: object | undefined,
    signal: AbortSignal
  ) => Promise<DiffFileFullContents | null>
  readFullContents: (file: DiffFileSummary) => Promise<DiffFileFullContents | null>
  toggleReviewed: (file: DiffFileSummary, reviewed: boolean) => void
  refresh: () => void
  comment?: (filePath: string, comment: DiffLineComment) => void
  openFileInEditor?: (filePath: string) => void
}

export interface DiffReviewMeta {
  registerSection: (path: string, element: HTMLDivElement | null) => void
  renderFileActions?: (file: DiffFileSummary) => ReactNode
}

export interface DiffReviewContextValue {
  state: DiffReviewState
  actions: DiffReviewActions
  meta: DiffReviewMeta
}

const DiffReviewContext = createContext<DiffReviewContextValue | null>(null)

export function DiffReviewProvider({ value, children }: { value: DiffReviewContextValue; children: ReactNode }) {
  return <DiffReviewContext value={value}>{children}</DiffReviewContext>
}

export function useDiffReview(): DiffReviewContextValue {
  const value = use(DiffReviewContext)
  if (!value) throw new Error('useDiffReview must be used within DiffReviewProvider')
  return value
}
