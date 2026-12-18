import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import { APICallError, wrapLanguageModel } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'
import { isPlainObject } from 'es-toolkit'

import { buildGenUiGuidance, GEN_UI_TOOL_NAME } from '@main/ai/tools/genUi'
import { FS_READ_TOOL_NAME } from '@shared/ai/builtinTools'
import { getSafeProviderErrorMessage, isAutoToolChoiceUnsupported } from '@shared/ai/providerError'
import { ENDPOINT_TYPE, type Model } from '@shared/data/types/model'

import { getCustomParameters } from '../../../utils/reasoning'
import { getTerminalModelError } from '../../../utils/retryError'

const AMBIENT_CHAT_BUILTIN_TOOL_NAMES = new Set([
  'automation_repl',
  'automation_repl_reset',
  FS_READ_TOOL_NAME,
  GEN_UI_TOOL_NAME
])
const INLINE_UI_GUIDANCE = buildGenUiGuidance(`\`${GEN_UI_TOOL_NAME}\``)

export function withoutInlineUi(prompt: LanguageModelV3Prompt): LanguageModelV3Prompt {
  const index = prompt.findIndex((message) => message.role === 'system')
  const system = prompt[index]
  if (system?.role !== 'system') return prompt
  const sections = system.content.split('\n\n')
  const section = sections.lastIndexOf(INLINE_UI_GUIDANCE)
  if (section < 0) return prompt
  sections.splice(section, 1)
  const content = sections.join('\n\n')
  const updated = prompt.slice()
  if (content) updated[index] = { ...system, content }
  else updated.splice(index, 1)
  return updated
}

export type CustomToolChoiceConstraint = 'required' | 'unknown-mandatory' | { name: string }

export function resolveCustomMandatoryToolChoice(
  endpointType: string | undefined,
  model: Pick<Model, 'customParameters'>
): CustomToolChoiceConstraint | undefined {
  const params = getCustomParameters(model)
  const choice = params.tool_choice
  if (choice === 'required' || choice === 'any') return 'required'
  if (isPlainObject(choice)) {
    const name = isPlainObject(choice.function) ? choice.function.name : choice.name
    return typeof name === 'string' && name ? { name } : 'unknown-mandatory'
  }
  if (choice !== undefined && choice !== 'auto' && choice !== 'none') return 'unknown-mandatory'
  if (endpointType === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT) {
    const config = params.tool_config ?? params.toolConfig
    if (isPlainObject(config)) {
      const calling = config.function_calling_config ?? config.functionCallingConfig ?? config
      if (isPlainObject(calling) && calling.mode === 'ANY') return 'required'
    }
  }
  return undefined
}

export function canRepairAutoToolChoice(
  endpointType: string | undefined,
  model: Pick<Model, 'customParameters'>
): boolean {
  // Custom body parameters are applied by fetch after the SDK captures requestBodyValues.
  // Only parameters that survive serialization can conflict with the repair, so a placeholder
  // that resolves to undefined must not keep the retry from dropping the rejected tools.
  const customParameters = getCustomParameters(model)
  return (
    endpointType === ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS &&
    customParameters.tool_choice === undefined &&
    customParameters.tools === undefined
  )
}

export function chatAutoToolChoiceRetry(
  maxRetries: number,
  {
    canRepairModel,
    hasPersistedOutputs
  }: {
    canRepairModel: (model: LanguageModel) => boolean
    hasPersistedOutputs?: () => boolean
  }
): Retryable<LanguageModel> {
  const stripped = new WeakSet<LanguageModel>()
  return ({ current }) => {
    if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
    if (stripped.has(current.model) || !canRepairModel(current.model)) return
    const error = getTerminalModelError(current.error)
    if (!APICallError.isInstance(error) || error.statusCode !== 400) return
    if (!error.url.split('?')[0].endsWith('/chat/completions')) return
    const body = error.requestBodyValues
    const { tools, toolChoice, prompt } = current.options
    if (!isPlainObject(body) || body.tool_choice !== undefined || toolChoice !== undefined) return
    if (!Array.isArray(body.tools) || !body.tools.length || !tools?.length) return
    // Compaction can leave only a user summary pointing to archived tool output.
    const isAmbient = (name: string) =>
      AMBIENT_CHAT_BUILTIN_TOOL_NAMES.has(name) && !(name === FS_READ_TOOL_NAME && hasPersistedOutputs?.())
    if (!tools.every((tool) => tool.type === 'function' && isAmbient(tool.name))) {
      return
    }
    if (!body.tools.every((tool) => tool?.type === 'function' && isAmbient(tool.function?.name))) {
      return
    }
    if (!isAutoToolChoiceUnsupported(getSafeProviderErrorMessage(error))) return
    if (
      prompt.some(
        (message) =>
          message.role === 'tool' ||
          (message.role === 'assistant' && message.content.some((part) => part.type === 'tool-call'))
      )
    ) {
      return
    }

    // ai-retry merges only selected call options, so remove tools at the model boundary.
    const removeGuidance = tools.some((tool) => tool.name === GEN_UI_TOOL_NAME)
    const model = wrapLanguageModel({
      model: current.model,
      middleware: {
        specificationVersion: 'v3',
        transformParams: async ({ params }) => ({
          ...params,
          tools: undefined,
          toolChoice: undefined,
          prompt: removeGuidance ? withoutInlineUi(params.prompt) : params.prompt
        })
      }
    })
    stripped.add(model)
    return { model, options: current.options, maxAttempts: maxRetries + 1 }
  }
}
