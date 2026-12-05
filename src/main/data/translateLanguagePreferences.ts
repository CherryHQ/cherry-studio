import { DefaultPreferences } from '@shared/data/preference/preferenceSchemas'
import type { PreferenceDefaultScopeType, TranslateBidirectionalPair } from '@shared/data/preference/preferenceTypes'

/** Preserve configured languages and replace only references missing from the language catalog. */
export function getTranslateLanguagePreferenceRepairs(
  values: PreferenceDefaultScopeType,
  available: ReadonlySet<string>
) {
  const defaults = DefaultPreferences.default
  const updates: Partial<PreferenceDefaultScopeType> = {}
  const missing = (code: string) => code !== 'auto' && code !== 'unknown' && !available.has(code)
  for (const key of [
    'chat.input.translate.target_language',
    'feature.translate.page.target_language',
    'feature.translate.mini_window.target_lang'
  ] as const) {
    if (missing(values[key]) && values[key] !== defaults[key]) updates[key] = defaults[key]
  }

  const source = 'feature.translate.page.source_language'
  if (missing(values[source])) updates[source] = defaults[source]

  function repairPair(
    [first, second]: TranslateBidirectionalPair,
    [primary, alternate]: TranslateBidirectionalPair
  ): TranslateBidirectionalPair {
    const left = missing(first) ? (second === primary ? alternate : primary) : first
    const right = missing(second) ? (left === alternate ? primary : alternate) : second
    return [left, right]
  }

  const pair = 'feature.translate.page.bidirectional_pair'
  const [first, second] = repairPair(values[pair], defaults[pair])
  if (first !== values[pair][0] || second !== values[pair][1]) updates[pair] = [first, second]

  const preferred = 'feature.translate.action.preferred_lang'
  const alternate = 'feature.translate.action.alter_lang'
  const actionPair = repairPair([values[preferred], values[alternate]], [defaults[preferred], defaults[alternate]])
  if (actionPair[0] !== values[preferred]) updates[preferred] = actionPair[0]
  if (actionPair[1] !== values[alternate]) updates[alternate] = actionPair[1]
  return updates
}
