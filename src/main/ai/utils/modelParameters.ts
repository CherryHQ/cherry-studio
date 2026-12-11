import {
  adjustMaxOutputTokensForReasoning,
  filterStandardParams as filterPortableStandardParams,
  type GatedSampling,
  getTemperature as getPortableTemperature,
  getTopP as getPortableTopP,
  type ResolvedReasoningInvocation,
  stripUnsupportedModelParams
} from '@cherrystudio/model-runtime/runtime'
import { loggerService } from '@logger'
import type { Model } from '@shared/data/types/model'
import type { AiSdkParam } from '@shared/types/aiSdk'

const logger = loggerService.withContext('modelParameters')

export { adjustMaxOutputTokensForReasoning, type GatedSampling, stripUnsupportedModelParams }

export function getTemperature(
  settings: GatedSampling,
  model: Model,
  reasoning: Pick<ResolvedReasoningInvocation, 'kind'>
): number | undefined {
  return getPortableTemperature(settings, model, reasoning, logger)
}

export function getTopP(
  settings: GatedSampling,
  model: Model,
  reasoning: Pick<ResolvedReasoningInvocation, 'kind'>
): number | undefined {
  return getPortableTopP(settings, model, reasoning, logger)
}

export function filterStandardParams(
  standardParams: Partial<Record<AiSdkParam, any>>,
  model: Model
): Partial<Record<AiSdkParam, any>> {
  return filterPortableStandardParams(standardParams, model, logger)
}
