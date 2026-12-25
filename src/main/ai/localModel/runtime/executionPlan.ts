import type { LocalChatSettings } from '@shared/data/presets/localLlm'

import type { LlmGenerationRequest } from '../capabilities/llm/protocol'
import { engineDefinitions } from '../engines/registry'
import type { EngineContext, LocalCallOptions } from '../engines/types'
import { type ChatBundle, describeChatBundle } from '../installation/modelBundles'

type PlanInput = Omit<EngineContext, 'request' | 'target'> & {
  stream?: boolean
  modelPath: string
  settings: LocalChatSettings
  input: LocalCallOptions
}

export function resolveChatPlan(bundle: ChatBundle, settings: LocalChatSettings, profile: string | null) {
  const { idleUnloadMinutes, contextSize, maxInputTokens, maxOutputTokens, memoryMode, ...sampling } = settings
  const runtime = bundle.runtime.config
  const target = engineDefinitions[bundle.runtime.engine].target(bundle.release, profile)
  if (
    memoryMode === 'cpu' &&
    (bundle.runtime.engine === 'llama-server' || bundle.runtime.engine === 'node-llama-cpp')
  ) {
    target.backend = 'cpu'
  }
  return {
    target,
    idleUnloadMinutes,
    maxInputTokens,
    maxOutputTokens,
    runtime: { ...runtime, maxContextSize: contextSize, sampling: { ...runtime.sampling, ...sampling } }
  }
}

// Resolve against the committed release inside the inference queue, never a refreshed catalog candidate.
export function resolveExecutionPlan({
  input,
  settings,
  modelPath,
  stream = false,
  ...context
}: PlanInput): LlmGenerationRequest {
  const { bundle } = context
  const { llmModel } = describeChatBundle(bundle)
  for (const message of input.prompt) {
    if (message.role !== 'user') continue
    for (const part of message.content) {
      if (
        part.type === 'file' &&
        !llmModel.inputModalities.some((kind) => kind !== 'text' && part.mediaType.startsWith(kind + '/'))
      ) {
        throw new Error(`${bundle.id} does not support ${part.mediaType} input`)
      }
    }
  }
  if ((input.toolChoice?.type === 'tool' || input.toolChoice?.type === 'required') && !llmModel.functionCall)
    throw new Error(`${bundle.id} does not support required tools`)
  const { target, runtime, maxInputTokens, maxOutputTokens } = resolveChatPlan(bundle, settings, context.profile)
  const request = {
    ...input,
    stream,
    releaseId: bundle.releaseId,
    modelPath,
    maxInputTokens: maxInputTokens || undefined,
    maxOutputTokens:
      maxOutputTokens > 0 ? Math.min(input.maxOutputTokens ?? maxOutputTokens, maxOutputTokens) : input.maxOutputTokens,
    runtime
  }
  return engineDefinitions[bundle.runtime.engine].prepare({ ...context, target, request })
}
