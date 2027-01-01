import type { TFunction } from 'i18next'

import { isToldGap } from '@renderer/components/interpretation/captionSession'
import { formatDuration } from '@renderer/components/interpretation/formatDuration'
import type { InterpretationGap } from '@shared/ai/interpretation'
import type { InterpretationMinutes } from '@shared/ai/interpretationMinutes'

const SHOWN_STRETCHES = 4

/** Like "03:10–03:42, 10:05–10:20". */
function listStretches(stretches: readonly { readonly fromMs: number; readonly toMs: number }[]): string {
  const shown = stretches.slice(0, SHOWN_STRETCHES)
  const rest = stretches.length - shown.length
  return [
    ...shown.map(({ fromMs, toMs }) => `${formatDuration(fromMs)}–${formatDuration(toMs)}`),
    ...(rest ? [`+${rest}`] : [])
  ].join(', ')
}

/** Where nothing was recorded. A sentence that was only not translated is in the minutes all the same. */
export function gapWarning(t: TFunction, gaps: readonly InterpretationGap[]): string | undefined {
  const silent = gaps.filter((gap) => isToldGap(gap) && gap.reason !== 'not-translated')
  return silent.length ? t('interpretation.minutes.gaps', { stretches: listStretches(silent) }) : undefined
}

/** What these minutes do not contain, so that nobody takes them for the whole meeting. */
export function minutesWarnings(
  t: TFunction,
  { missing }: InterpretationMinutes,
  gaps: readonly InterpretationGap[]
): string[] {
  return [
    missing.length > 0 && t('interpretation.minutes.missing', { stretches: listStretches(missing) }),
    gapWarning(t, gaps)
  ].filter((warning) => typeof warning === 'string')
}
