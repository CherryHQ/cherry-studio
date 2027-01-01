import { useMemo, useState } from 'react'

import { useMultiplePreferences } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type { InterpretationCaptionPreset } from '@shared/data/preference/preferenceTypes'

import { type CaptionLook, limitLook, presetLook } from './captionStyle'

const logger = loggerService.withContext('InterpretationCaption')

const LOOK_KEYS = {
  preset: 'feature.interpretation.caption.preset',
  content: 'feature.interpretation.caption.content',
  font: 'feature.interpretation.caption.font',
  translationColor: 'feature.interpretation.caption.translation_color',
  originalColor: 'feature.interpretation.caption.original_color',
  backgroundColor: 'feature.interpretation.caption.background_color',
  edge: 'feature.interpretation.caption.edge',
  size: 'feature.interpretation.caption.font_size',
  lines: 'feature.interpretation.caption.lines',
  textOpacity: 'feature.interpretation.caption.text_opacity',
  backgroundOpacity: 'feature.interpretation.caption.background_opacity'
} as const satisfies Record<keyof CaptionLook, string>

/** What a reset returns to. Colours and opacities belong to the preset. */
export function defaultLook(
  preset: InterpretationCaptionPreset = DefaultPreferences.default[LOOK_KEYS.preset]
): CaptionLook {
  const defaults = DefaultPreferences.default
  return {
    content: defaults[LOOK_KEYS.content],
    font: defaults[LOOK_KEYS.font],
    edge: defaults[LOOK_KEYS.edge],
    size: defaults[LOOK_KEYS.size],
    lines: defaults[LOOK_KEYS.lines],
    ...presetLook(preset)
  }
}

export interface CaptionLookControls {
  readonly look: CaptionLook
  /** Shows a change without storing it, while a slider moves. */
  readonly preview: (changes: Partial<CaptionLook>) => void
  readonly save: (changes: Partial<CaptionLook>) => void
}

export function useCaptionLook(): CaptionLookControls {
  const [stored, store] = useMultiplePreferences(LOOK_KEYS)
  const [draft, setDraft] = useState<Partial<CaptionLook>>({})
  const look = useMemo(() => limitLook({ ...stored, ...draft }), [stored, draft])

  return {
    look,
    preview: (changes) => setDraft((current) => ({ ...current, ...changes })),
    save: (changes) => {
      setDraft({})
      store(changes).catch((error: unknown) => logger.error('Failed to save the caption style', error as Error))
    }
  }
}
