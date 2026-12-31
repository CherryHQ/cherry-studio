import type { InterpretationDirection, InterpretationEngineInfo } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'

export function directionsOf({ first, second, twoWay }: InterpretationLanguagePair): InterpretationDirection[] {
  const there = { source: first, target: second }
  return twoWay ? [there, { source: second, target: first }] : [there]
}

export function pairOf([{ source, target }, back]: readonly InterpretationDirection[]): InterpretationLanguagePair {
  return { first: source, second: target, twoWay: back !== undefined }
}

/**
 * Without a choice only an engine on this computer is taken, so that no sound leaves it unasked. One that still
 * lacks its models comes before a demonstration, because installing them is the next step.
 */
export function chosenEngine(
  engines: readonly InterpretationEngineInfo[],
  engineId: string | null
): InterpretationEngineInfo | undefined {
  if (engineId !== null) return engines.find(({ id }) => id === engineId)
  const local = engines.filter(({ kind }) => kind === 'local')
  const usable = local.filter(({ demo, status }) => !demo && status !== 'unsupported')
  const isReady = ({ status }: InterpretationEngineInfo) => status === 'ready'
  return usable.find(isReady) ?? usable[0] ?? local.find(isReady) ?? local[0]
}
