import type { LocalChatSettings } from '@shared/data/presets/localLlm'

import type { LlmGenerateInput, LlmGenerationRequest } from '../capabilities/llm/protocol'
import { engineDefinitions } from '../engines/registry'
import type { EngineContext } from '../engines/types'
import { describeChatBundle } from '../installation/modelBundles'

type PlanInput = Omit<EngineContext, 'request'> & {
  modelPath: string
  settings: LocalChatSettings
  input: LlmGenerateInput
}

// Resolve against the committed release inside the inference queue, never a refreshed catalog candidate.
export function resolveExecutionPlan({ input, settings, modelPath, ...context }: PlanInput): LlmGenerationRequest {
  const { bundle } = context
  const { llmModel } = describeChatBundle(bundle)
  for (const message of input.messages) {
    if (message.role !== 'user') continue
    for (const part of message.parts ?? []) {
      if (
        part.type === 'file' &&
        !llmModel.inputModalities.some((kind) => kind !== 'text' && part.mediaType.startsWith(kind + '/'))
      ) {
        throw new Error(`${bundle.id} does not support ${part.mediaType} input`)
      }
    }
  }
  if (input.requireTool && !llmModel.functionCall) throw new Error(`${bundle.id} does not support required tools`)
  const { idleUnloadMinutes: _idle, contextSize, maxInputTokens, maxOutputTokens, ...sampling } = settings
  const runtime = bundle.runtime.config
  const request = {
    ...input,
    releaseId: bundle.releaseId,
    modelPath,
    maxInputTokens: maxInputTokens || undefined,
    maxOutputTokens:
      maxOutputTokens > 0 ? Math.min(input.maxOutputTokens ?? maxOutputTokens, maxOutputTokens) : input.maxOutputTokens,
    runtime: { ...runtime, maxContextSize: contextSize, sampling: { ...runtime.sampling, ...sampling } }
  }
  return engineDefinitions[bundle.runtime.engine].prepare({ ...context, request })
}
