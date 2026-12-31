import type { TFunction } from 'i18next'

import type { CaptionSegment, CaptionSpeaker } from '@shared/ai/interpretation'

export type ListedSpeaker = CaptionSpeaker & { readonly number: number }

/** Speakers in the order they were first heard, with what is known about each by now. */
export function listSpeakers(segments: readonly CaptionSegment[]): ReadonlyMap<string, ListedSpeaker> {
  const speakers = new Map<string, ListedSpeaker>()
  for (const { speaker } of segments) {
    if (speaker) speakers.set(speaker.id, { ...speaker, number: speakers.get(speaker.id)?.number ?? speakers.size + 1 })
  }
  return speakers
}

export function speakerName(t: TFunction, { name, number, match }: ListedSpeaker): string {
  if (!name) return t('interpretation.caption.speaker', { number })
  return match === 'unsure' ? t('interpretation.caption.speaker_unsure', { name }) : name
}
