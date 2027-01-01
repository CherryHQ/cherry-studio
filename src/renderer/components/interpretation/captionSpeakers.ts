import type { TFunction } from 'i18next'

import type { CaptionSegment, CaptionSpeaker } from '@shared/ai/interpretation'

/** What is known about each speaker by now. An engine may find out who it is in the middle of a session. */
export function listSpeakers(segments: readonly CaptionSegment[]): ReadonlyMap<string, CaptionSpeaker> {
  return new Map(segments.flatMap(({ speaker }) => (speaker ? [[speaker.id, speaker]] : [])))
}

export function speakerName(t: TFunction, { name, number, match }: CaptionSpeaker): string {
  if (!name) return t('interpretation.caption.speaker', { number })
  return match === 'unsure' ? t('interpretation.caption.speaker_unsure', { name }) : name
}
