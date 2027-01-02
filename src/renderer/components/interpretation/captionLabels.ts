import type { TFunction } from 'i18next'

import type { InterpretationGap, InterpretationSoundSource } from '@shared/ai/interpretation'
import type { InterpretationCaptionContent, InterpretationCaptionPreset } from '@shared/data/preference/preferenceTypes'

/** In the order in which people choose from them. */
export const PRESET_LABELS = {
  dark: 'interpretation.caption.style.preset_dark',
  clear: 'interpretation.caption.style.preset_clear',
  light: 'interpretation.caption.style.preset_light'
} as const satisfies Record<InterpretationCaptionPreset, string>

export const CONTENT_LABELS = {
  bilingual: 'interpretation.caption.content.bilingual',
  translation: 'interpretation.caption.content.translation',
  original: 'interpretation.caption.content.original'
} as const satisfies Record<InterpretationCaptionContent, string>

const GAP_LABELS = {
  'connection-lost': 'interpretation.caption.notice.gap_connection_lost',
  'direction-change': 'interpretation.caption.notice.gap_direction_change',
  'audio-lost': 'interpretation.caption.notice.gap_audio_lost',
  'not-recognized': 'interpretation.caption.notice.gap_not_recognized',
  'not-translated': 'interpretation.caption.notice.gap_not_translated'
} as const satisfies Record<InterpretationGap['reason'], string>

/** Which of two sources was missing matters more than why. The other may have been missing as well. */
const MISSING_LABELS = {
  microphone: 'interpretation.caption.notice.gap_microphone_missing',
  system: 'interpretation.caption.notice.gap_system_sound_missing'
} as const satisfies Record<InterpretationSoundSource, string>

export function gapText(t: TFunction, { fromMs, toMs, reason, missing }: InterpretationGap): string {
  // A kept transcript can have a source or a reason that only later versions know.
  const labels: Readonly<Record<string, string>> = missing ? MISSING_LABELS : GAP_LABELS
  const key = missing ?? reason
  const label = Object.hasOwn(labels, key) ? labels[key] : undefined
  return t(label ?? 'interpretation.caption.notice.gap_other', { seconds: Math.round((toMs - fromMs) / 1000) })
}
