import type { StopCondition, ToolSet } from 'ai'

import { noopLogger, type RuntimeLogger } from '../host'
import type { AgentLoopHooks } from '../types/aiSdk'
import type { RequestFeature } from './feature'

export interface FeatureContributions<TAdapter = unknown, THooks = AgentLoopHooks> {
  modelAdapters: TAdapter[]
  hookParts: Array<Partial<THooks>>
  stopConditions: StopCondition<ToolSet>[]
}

export function collectFromFeatures<TScope, TAdapter = unknown, THooks = AgentLoopHooks>(
  scope: TScope,
  features: readonly RequestFeature<TScope, TAdapter, THooks>[],
  logger: RuntimeLogger = noopLogger
): FeatureContributions<TAdapter, THooks> {
  const out: FeatureContributions<TAdapter, THooks> = {
    modelAdapters: [],
    hookParts: [],
    stopConditions: []
  }

  for (const feature of features) {
    if (!shouldRun(feature, scope, logger)) continue

    const modelAdapters = invokeContribution(feature, 'contributeModelAdapters', scope, logger)
    if (modelAdapters) out.modelAdapters.push(...modelAdapters)

    const hooks = invokeContribution(feature, 'contributeHooks', scope, logger)
    if (hooks) out.hookParts.push(hooks)

    const stopConditions = invokeContribution(feature, 'contributeStopConditions', scope, logger)
    if (stopConditions) out.stopConditions.push(...stopConditions)
  }

  return out
}

function shouldRun<TScope, TAdapter, THooks>(
  feature: RequestFeature<TScope, TAdapter, THooks>,
  scope: TScope,
  logger: RuntimeLogger
): boolean {
  if (!feature.applies) return true
  try {
    return feature.applies(scope)
  } catch (error) {
    logger.warn(`feature ${feature.name}.applies threw; treating as not applicable`, { error })
    return false
  }
}

type ContributionMethod = 'contributeModelAdapters' | 'contributeHooks' | 'contributeStopConditions'

function invokeContribution<TScope, TAdapter, THooks, M extends ContributionMethod>(
  feature: RequestFeature<TScope, TAdapter, THooks>,
  method: M,
  scope: TScope,
  logger: RuntimeLogger
): ReturnType<NonNullable<RequestFeature<TScope, TAdapter, THooks>[M]>> | undefined {
  const fn = feature[method] as
    | ((scope: TScope) => ReturnType<NonNullable<RequestFeature<TScope, TAdapter, THooks>[M]>>)
    | undefined
  if (!fn) return undefined
  try {
    return fn.call(feature, scope)
  } catch (error) {
    logger.warn(`feature ${feature.name}.${method} threw; skipping contribution`, { error })
    return undefined
  }
}
