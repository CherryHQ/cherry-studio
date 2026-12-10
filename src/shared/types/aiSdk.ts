import {
  isAiSdkParam,
  ReasoningEffortOptionSchema,
  type AiSdkParam,
  type ReasoningEffortOption
} from '@cherrystudio/model-runtime/types'
import type OpenAI from '@cherrystudio/openai'

type NotUndefined<T> = Exclude<T, undefined>

export type OpenAIVerbosity = OpenAI.Responses.ResponseTextConfig['verbosity']
export type ValidOpenAIVerbosity = NotUndefined<OpenAIVerbosity>

export { isAiSdkParam, ReasoningEffortOptionSchema, type AiSdkParam, type ReasoningEffortOption }

export type OpenAIReasoningSummary = OpenAI.Reasoning['summary']

export type OpenAICompletionsStreamOptions = OpenAI.ChatCompletionStreamOptions
