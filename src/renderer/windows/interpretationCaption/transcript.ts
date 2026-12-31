import { sortBy } from 'es-toolkit'

import type { CaptionSegment, InterpretationGap, InterpretationSnapshot } from '@shared/ai/interpretation'

import { isToldGap } from './captionSession'
import { formatDuration } from './formatDuration'

export type TranscriptEntry = { readonly key: string; readonly atMs: number } & (
  | { readonly segment: CaptionSegment }
  | { readonly gap: InterpretationGap }
)

const textOf = ({ source, translation }: CaptionSegment) =>
  [source, translation].map(({ settled, tentative }) => settled + tentative)

/** Finished utterances and gaps worth telling, in the order of their time. After the end, nothing is left to finish. */
export function transcriptEntries({
  segments,
  gaps,
  state
}: Pick<InterpretationSnapshot, 'segments' | 'gaps' | 'state'>): TranscriptEntry[] {
  const ended = state.phase === 'stopped' || state.phase === 'failed'
  return sortBy(
    [
      ...segments
        .filter((segment) => (segment.final || ended) && textOf(segment).some(Boolean))
        .map((segment) => ({ key: segment.id, atMs: segment.startMs, segment })),
      ...gaps.filter(isToldGap).map((gap) => ({ key: `gap-${gap.fromMs}-${gap.reason}`, atMs: gap.fromMs, gap }))
    ],
    ['atMs']
  )
}

/** Plain text for any application: a line with time and speaker, then the original and the translation. */
export function transcriptText(
  entries: readonly TranscriptEntry[],
  describe: {
    readonly speaker: (segment: CaptionSegment) => string | undefined
    readonly gap: (gap: InterpretationGap) => string
  }
): string {
  return entries
    .map((entry) => {
      const time = formatDuration(entry.atMs)
      if ('gap' in entry) return `${time} ${describe.gap(entry.gap)}`
      const speaker = describe.speaker(entry.segment)
      return [speaker ? `${time} ${speaker}` : time, ...textOf(entry.segment).filter(Boolean)].join('\n')
    })
    .join('\n\n')
}
