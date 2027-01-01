import type {
  InterpretationDirection,
  InterpretationEngineInfo,
  InterpretationSessionState
} from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'
import type { InterpretationErrorReason } from '@shared/ipc/errors/interpretation'
import { chosenEngine, directionsOf } from '@shared/utils/interpretationSetup'

export type SetupProblem =
  | 'no_engine'
  | 'engine_not_chosen'
  | Extract<
      InterpretationErrorReason,
      | 'engine_not_found'
      | 'model_required'
      | 'model_installing'
      | 'key_required'
      | 'provider_unsupported'
      | 'translation_model_required'
      | 'unsupported'
      | 'language_unsupported'
    >

const NOT_READY = {
  'needs-download': 'model_required',
  installing: 'model_installing',
  'needs-key': 'key_required',
  'unsupported-provider': 'provider_unsupported',
  'needs-translation-model': 'translation_model_required',
  unsupported: 'unsupported'
} as const satisfies Record<Exclude<InterpretationEngineInfo['status'], 'ready'>, SetupProblem>

export function canInterpret(
  { languages }: InterpretationEngineInfo,
  directions: readonly InterpretationDirection[]
): boolean {
  return directions.every(({ source, target }) =>
    languages.some((language) => language.source === source && language.target === target)
  )
}

/** What the engine itself still needs. */
export function engineProblem({ status }: InterpretationEngineInfo): SetupProblem | undefined {
  return status === 'ready' ? undefined : NOT_READY[status]
}

type CloudEngine = Extract<InterpretationEngineInfo, { kind: 'cloud' }>

/** A demonstration in the cloud has no provider. */
const isService = (engine: InterpretationEngineInfo): engine is CloudEngine & { readonly providerId: string } =>
  engine.kind === 'cloud' && engine.providerId !== undefined

/**
 * The engines to choose from. A service that runs in two regions has engines that look alike, so each appears only
 * once it has a key. If none has one, `services` are the ones to set up, each once however many engines it has.
 */
export function engineOffer(engines: readonly InterpretationEngineInfo[], chosenId: string | undefined) {
  const lacksKey = (engine: InterpretationEngineInfo) => isService(engine) && engine.status === 'needs-key'
  const offered = engines.filter((engine) => engine.id === chosenId || !lacksKey(engine))
  const services = new Map(
    offered.some(isService) ? [] : engines.filter(isService).map(({ providerId, service }) => [providerId, service])
  )
  return { offered, services: [...services].map(([providerId, service]) => ({ providerId, service })) }
}

/** Every language it hears or translates into. */
export function engineLanguages({ languages }: InterpretationEngineInfo): string[] {
  return [...new Set(languages.flatMap(({ source, target }) => [source, target]))]
}

/** Why a session cannot start with these settings. */
export function setupProblem(
  engines: readonly InterpretationEngineInfo[],
  engineId: string | null,
  pair: InterpretationLanguagePair
): SetupProblem | undefined {
  if (!engines.length) return 'no_engine'
  const engine = chosenEngine(engines, engineId)
  if (!engine) return engineId === null ? 'engine_not_chosen' : 'engine_not_found'
  return engineProblem(engine) ?? (canInterpret(engine, directionsOf(pair)) ? undefined : 'language_unsupported')
}

export type LanguageSide = 'first' | 'second'

/** Languages to offer on one side. What the second side can be depends on the first. */
export function languageChoices(
  engine: InterpretationEngineInfo | undefined,
  pair: InterpretationLanguagePair,
  side: LanguageSide
): string[] {
  const possible = (engine?.languages ?? []).flatMap(({ source, target }) => {
    if (side === 'first') return [source]
    return source === pair.first ? [target] : []
  })
  // The other side's language stays on offer, because choosing it exchanges the two.
  return [...new Set([pair[side], ...possible, side === 'first' ? pair.second : pair.first])]
}

/** Exchanges the two when the other side's language is chosen. Falls back to one way if only that is possible. */
export function withLanguage(
  engine: InterpretationEngineInfo | undefined,
  pair: InterpretationLanguagePair,
  side: LanguageSide,
  language: string
): InterpretationLanguagePair {
  const other = side === 'first' ? 'second' : 'first'
  const next = { ...pair, [side]: language, ...(pair[other] === language && { [other]: pair[side] }) }
  return next.twoWay && engine && !canInterpret(engine, directionsOf(next)) ? { ...next, twoWay: false } : next
}

type ActiveState = Exclude<InterpretationSessionState, { phase: 'idle' | 'stopped' | 'failed' }>

export function isActive(state: InterpretationSessionState): state is ActiveState {
  return state.phase !== 'idle' && state.phase !== 'stopped' && state.phase !== 'failed'
}
