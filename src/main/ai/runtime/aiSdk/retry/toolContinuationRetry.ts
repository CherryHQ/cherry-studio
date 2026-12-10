import type { LanguageModelV3Prompt, SharedV3ProviderOptions } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { isErrorAttempt, type LanguageModel, type Retryable } from 'ai-retry'

import { hasGeminiSignature, omitGeminiSignature } from '@main/ai/messages/geminiTextSignature'

import { getTerminalModelError } from '../../../utils/retryError'

const TOOL_CONTINUATION_MISMATCH = /tool continuation mismatch or expired/i

/** Whether the provider rejected the tool continuation as mismatched or expired (#26937). */
export function isToolContinuationMismatch(error: unknown): boolean {
  const terminal = getTerminalModelError(error)
  if (!APICallError.isInstance(terminal)) return false
  if (TOOL_CONTINUATION_MISMATCH.test(terminal.message)) return true
  return typeof terminal.responseBody === 'string' && TOOL_CONTINUATION_MISMATCH.test(terminal.responseBody)
}

/** Drop the Gemini `continuationToken` from every namespace; the recovery must not reference the expired one. */
function withoutContinuationToken(options: SharedV3ProviderOptions | undefined): SharedV3ProviderOptions {
  return Object.fromEntries(
    Object.entries(options ?? {}).map(([namespace, value]) => {
      const retained = { ...value }
      delete retained.continuationToken
      return [namespace, retained]
    })
  )
}

/** Remove the Gemini thought signatures from every assistant part, or `undefined` when none is present. */
function omitThoughtSignatures(prompt: LanguageModelV3Prompt): LanguageModelV3Prompt | undefined {
  let changed = false
  const stripped = prompt.map((message) => {
    if (message.role !== 'assistant') return message
    let signed = false
    const content = message.content.map((part) => {
      if (part.type === 'reasoning' || !hasGeminiSignature(part.providerOptions)) return part
      const omitted = omitGeminiSignature(part)
      // provider-executed calls keep their signature; an identical part is not a repair.
      if (omitted === part) return part
      signed = true
      return omitted
    })
    if (!signed) return message
    changed = true
    return { ...message, content }
  })
  return changed ? stripped : undefined
}

/**
 * "Tool continuation mismatch or expired": the opaque state bound to the tool
 * call no longer validates, so the full history is resent once with the Gemini
 * thought signatures removed. Tool calls and tool results are kept verbatim;
 * `omitReplayOpaqueState` lets the replay middleware strip remaining provider
 * state. A history without any signature has nothing to repair and surfaces as-is.
 */
export const toolContinuationRetry: Retryable<LanguageModel> = ({ current }) => {
  if (!isErrorAttempt(current) || current.options.abortSignal?.aborted) return
  const { providerOptions } = current.options
  if (providerOptions?.cherry?.omitReplayOpaqueState === true) return

  const error = getTerminalModelError(current.error)
  if (!APICallError.isInstance(error) || !isToolContinuationMismatch(error)) return

  const prompt = omitThoughtSignatures(current.options.prompt)
  if (!prompt) return

  const retained = withoutContinuationToken(providerOptions)
  return {
    model: current.model,
    options: {
      ...current.options,
      prompt,
      providerOptions: { ...retained, cherry: { ...retained.cherry, omitReplayOpaqueState: true } }
    },
    maxAttempts: 2
  }
}
