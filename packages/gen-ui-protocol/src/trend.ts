import type { GenUiProps } from './catalog'

export type GenUiMetricTone = NonNullable<GenUiProps<'Metric'>['tone']>

/**
 * The tone that colors a Metric's change, the same in every interface language. Its own `tone` wins;
 * otherwise a rise is success, a fall is error, and no change is neutral.
 */
export function genUiMetricTone({ trend, tone }: Pick<GenUiProps<'Metric'>, 'trend' | 'tone'>): GenUiMetricTone {
  if (tone) return tone
  if (trend === 'up') return 'success'
  if (trend === 'down') return 'error'
  return 'neutral'
}
