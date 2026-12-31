import type { InterpretationDirection } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'

export function directionsOf({ first, second, twoWay }: InterpretationLanguagePair): InterpretationDirection[] {
  const there = { source: first, target: second }
  return twoWay ? [there, { source: second, target: first }] : [there]
}

export function pairOf([{ source, target }, back]: readonly InterpretationDirection[]): InterpretationLanguagePair {
  return { first: source, second: target, twoWay: back !== undefined }
}
