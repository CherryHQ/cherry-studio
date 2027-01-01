import type { CaptionSegment } from '@shared/ai/interpretation'
import type { MinutesSource, MinutesText, MinutesTranscript } from '@shared/ai/interpretationMinutes'

import { canReadValues } from './spokenValues'

/** One sentence under the number by which the model names it. */
export interface Sentence {
  /** From 1, in the order of time. */
  readonly number: number
  readonly startMs: number
  readonly endMs: number
  readonly source: MinutesSource
  /** What the model reads. */
  readonly text: string
  /** Original and translation, where they exist. */
  readonly said: readonly string[]
  /** Those of `said` whose words for numbers, days and people are known here. */
  readonly understood: readonly string[]
  readonly speaker?: MeetingSpeaker
}

export interface MeetingSpeaker {
  readonly id: string
  /** `@S1` and so on, the only name that the model uses. */
  readonly label: string
  /** Only if it is certain. */
  readonly name?: string
}

/** A finished transcript, prepared for the model and for the checks. */
export interface Meeting {
  readonly sentences: readonly Sentence[]
  readonly speakers: readonly MeetingSpeaker[]
  /** Stretches without an original. */
  readonly gaps: readonly { readonly fromMs: number; readonly toMs: number }[]
  /** BCP 47 tag. Absent if nothing was said. */
  readonly mainLanguage?: string
}

/** As the model writes it. */
export const withLabels = (text: MinutesText, { speakers }: Meeting) =>
  text
    .map((part) => (typeof part === 'string' ? part : speakers.find(({ id }) => id === part.speakerId)?.label))
    .join('')

const fullText = ({ settled, tentative }: CaptionSegment['source']) => (settled + tentative).replace(/\s+/g, ' ').trim()

export function prepareMeeting({ segments, gaps }: MinutesTranscript): Meeting {
  const spoken = segments
    .map((segment) => ({ segment, original: fullText(segment.source), translation: fullText(segment.translation) }))
    .filter(({ original, translation }) => original || translation)
    .sort((a, b) => a.segment.startMs - b.segment.startMs)

  const speakers = new Map<string, MeetingSpeaker>()
  const time = new Map<string, number>()
  for (const { segment } of spoken) {
    const { speaker, source, startMs, endMs = startMs } = segment
    time.set(source.lang, (time.get(source.lang) ?? 0) + endMs - startMs)
    if (!speaker) continue
    const certain = speaker.match === 'matched' || speaker.match === 'manual'
    const known = speakers.get(speaker.id) ?? { id: speaker.id, label: `@S${speakers.size + 1}` }
    speakers.set(speaker.id, certain && speaker.name?.trim() ? { ...known, name: speaker.name.trim() } : known)
  }

  return {
    sentences: spoken.map(({ segment, original, translation }, index) => ({
      number: index + 1,
      startMs: segment.startMs,
      endMs: segment.endMs ?? segment.startMs,
      source: { segmentId: segment.id, revision: segment.revision },
      text: original || translation,
      said: [original, translation].filter(Boolean),
      understood: [
        ...(original && canReadValues(segment.source.lang) ? [original] : []),
        ...(translation && canReadValues(segment.translation.lang) ? [translation] : [])
      ],
      speaker: segment.speaker && speakers.get(segment.speaker.id)
    })),
    speakers: [...speakers.values()],
    gaps: gaps.filter(({ reason }) => reason !== 'not-translated'),
    mainLanguage: [...time].sort(([, a], [, b]) => b - a)[0]?.[0]
  }
}
