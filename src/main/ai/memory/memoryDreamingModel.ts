import { application } from '@application'
import { fitDreamingInputs as fitMemoryInputs } from '@cherrystudio/memory'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { resolveModelTokenDialect } from '@main/ai/tokens/dialect'
import { getTextTokenizer } from '@main/ai/tokens/profiles'
import { parseUniqueModelId, type UniqueModelId } from '@shared/data/types/model'

import { DREAMING_INSTRUCTIONS } from './memoryDreamingPlan'
import type { DreamingState } from './memoryDreamingState'
import type { MemoryRead } from './MemoryStore'

export class DreamingError extends Error {
  constructor(
    readonly reason: NonNullable<DreamingState['reason']>,
    readonly unfit: readonly MemoryRead[] = []
  ) {
    super(`Memory organization requires attention: ${reason}`)
  }
}

export async function resolveDreamingModel() {
  try {
    const id = application.get('PreferenceService').get('chat.default_model_id') as UniqueModelId | null
    if (!id) throw new DreamingError('model')
    const { providerId, modelId } = parseUniqueModelId(id)
    const provider = providerService.getByProviderId(providerId)
    const model = modelService.getByKey(providerId, modelId)
    if (!provider.isEnabled || !model.isEnabled) throw new DreamingError('model')
    if (!model.contextWindow || model.contextWindow < 4096) throw new DreamingError('budget')
    const tokenizer = await getTextTokenizer(resolveModelTokenDialect(provider, model))
    return { id, provider, model, tokenizer }
  } catch (error) {
    throw error instanceof DreamingError ? error : new DreamingError('model')
  }
}

export function fitDreamingInputs(
  candidates: readonly MemoryRead[],
  resolved: Awaited<ReturnType<typeof resolveDreamingModel>>
) {
  try {
    return fitMemoryInputs(candidates, {
      contextWindow: resolved.model.contextWindow!,
      maxInputTokens: resolved.model.maxInputTokens ?? undefined,
      maxOutputTokens: resolved.model.maxOutputTokens ?? undefined,
      countTokens: (text) => resolved.tokenizer.count(text)
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'Memory entry exceeds model budget')
      throw new DreamingError('budget', candidates.slice(0, 1))
    throw error
  }
}

export async function generateDreamingPlan(
  jobId: string,
  resolved: Awaited<ReturnType<typeof resolveDreamingModel>>,
  batch: ReturnType<typeof fitDreamingInputs>,
  signal: AbortSignal
): Promise<string> {
  const result = await application.get('AiService').generateText({
    uniqueModelId: resolved.id,
    resolvedModel: { provider: resolved.provider, model: resolved.model },
    conversation: { id: `memory-dreaming:${jobId}` },
    system: DREAMING_INSTRUCTIONS,
    prompt: batch.prompt,
    callOverrides: { maxOutputTokens: batch.outputTokens },
    disableTools: true,
    contextOwner: 'caller',
    requestOptions: { signal, maxRetries: 0 }
  })
  if (result.finishReason !== 'stop' || Buffer.byteLength(result.text, 'utf8') > 550_000)
    throw new DreamingError('output')
  return result.text
}
