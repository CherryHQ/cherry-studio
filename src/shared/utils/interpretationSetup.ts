import type { InterpretationDirection, InterpretationEngineInfo } from '@shared/ai/interpretation'
import type { InterpretationLanguagePair } from '@shared/data/preference/preferenceTypes'
import { CHERRY_CLOUD_AUTO_MODEL_ID } from '@shared/data/presets/cherryai'
import type { Model } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'

import { isNonChatModel, isQwenMTModel } from './model'
import { isAgentOnlyProvider } from './provider'

export function directionsOf({ first, second, twoWay }: InterpretationLanguagePair): InterpretationDirection[] {
  const there = { source: first, target: second }
  return twoWay ? [there, { source: second, target: first }] : [there]
}

export function pairOf([{ source, target }, back]: readonly InterpretationDirection[]): InterpretationLanguagePair {
  return { first: source, second: target, twoWay: back !== undefined }
}

const SCRIPTED_ENGINES = new Set(['scripted-local', 'scripted-cloud', 'scripted-failure'])

export function isScriptedEngineChoice(engines: readonly InterpretationEngineInfo[], id: string): boolean {
  return SCRIPTED_ENGINES.has(id) || engines.some((engine) => engine.id === id && Boolean(engine.demo))
}

/** An explicit cloud choice is never inferred from a previous choice or a model becoming unavailable. */
export function chosenEngine(
  engines: readonly InterpretationEngineInfo[],
  engineId: string | null
): InterpretationEngineInfo | undefined {
  if (engineId !== null && !isScriptedEngineChoice(engines, engineId)) {
    return engines.find(({ id }) => id === engineId)
  }
  const local = engines.filter(({ kind, demo }) => kind === 'local' && !demo)
  return (
    local.find(({ status }) => status === 'ready') ?? local.find(({ status }) => status !== 'unsupported') ?? local[0]
  )
}

export function canTranslateInterpretation(model: Model, provider: Provider | undefined): boolean {
  return Boolean(
    provider?.isEnabled &&
    !isAgentOnlyProvider(provider) &&
    model.isEnabled &&
    !isNonChatModel(model) &&
    !isQwenMTModel(model) &&
    model.id !== CHERRY_CLOUD_AUTO_MODEL_ID
  )
}
