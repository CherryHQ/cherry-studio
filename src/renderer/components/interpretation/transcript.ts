import { sortBy } from 'es-toolkit'

import type { CaptionSegment, InterpretationGap } from '@shared/ai/interpretation'
import type { InterpretationCaptionContent } from '@shared/data/preference/preferenceTypes'

import { isToldGap } from './captionSession'
import { formatDuration } from './formatDuration'

export type TranscriptEntry = { readonly key: string; readonly atMs: number } & (
  | { readonly segment: CaptionSegment }
  | { readonly gap: InterpretationGap }
)

/** What a window can say about an entry in its own language. */
export interface TranscriptNames {
  readonly speaker: (segment: CaptionSegment) => string | undefined
  readonly gap: (gap: InterpretationGap) => string
}

interface TranscriptSource {
  readonly segments: readonly CaptionSegment[]
  readonly gaps: readonly InterpretationGap[]
  /** Nothing is left to finish then, so what was cut off counts as well. */
  readonly ended: boolean
}

/** The original and the translation, or only one of them. Without the texts that are empty. */
export function chosenTexts(
  { source, translation }: CaptionSegment,
  content: InterpretationCaptionContent = 'bilingual'
): string[] {
  return [content !== 'translation' && source, content !== 'original' && translation]
    .map((text) => (text ? (text.settled + text.tentative).trim() : ''))
    .filter(Boolean)
}

/** Finished utterances and gaps worth telling, in the order of their time. */
export function transcriptEntries({ segments, gaps, ended }: TranscriptSource): TranscriptEntry[] {
  return sortBy(
    [
      ...segments
        .filter((segment) => (segment.final || ended) && chosenTexts(segment).length > 0)
        .map((segment) => ({ key: segment.id, atMs: segment.startMs, segment })),
      ...gaps.filter(isToldGap).map((gap) => ({
        key: `gap-${gap.fromMs}-${gap.reason}-${gap.missing ?? ''}`,
        atMs: gap.fromMs,
        gap
      }))
    ],
    ['atMs']
  )
}

/** Plain text for any application: a line with time and speaker, then what was said. */
export function transcriptText(
  entries: readonly TranscriptEntry[],
  names: TranscriptNames,
  content?: InterpretationCaptionContent
): string {
  return entries
    .flatMap((entry) => {
      const time = formatDuration(entry.atMs)
      if ('gap' in entry) return [`${time} ${names.gap(entry.gap)}`]
      const texts = chosenTexts(entry.segment, content)
      if (!texts.length) return []
      const speaker = names.speaker(entry.segment)
      return [[speaker ? `${time} ${speaker}` : time, ...texts].join('\n')]
    })
    .join('\n\n')
}
