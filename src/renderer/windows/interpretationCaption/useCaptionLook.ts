import { useMemo, useState } from 'react'

import { useMultiplePreferences } from '@data/hooks/usePreference'
import { loggerService } from '@logger'

import { type CaptionLook, limitLook } from './captionStyle'

const logger = loggerService.withContext('InterpretationCaption')

const LOOK_KEYS = {
  preset: 'feature.interpretation.caption.preset',
  content: 'feature.interpretation.caption.content',
  size: 'feature.interpretation.caption.font_size',
  lines: 'feature.interpretation.caption.lines',
  textOpacity: 'feature.interpretation.caption.text_opacity',
  backgroundOpacity: 'feature.interpretation.caption.background_opacity'
} as const satisfies Record<keyof CaptionLook, string>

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
