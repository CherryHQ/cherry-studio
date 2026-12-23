/**
 * Usage tracking for compaction (compression) model calls.
 *
 * A summarize call is a billed model invocation, but it is issued from
 * inside `prepareStep` / turn-start preparation — outside the AI SDK tool
 * loop — so its tokens never appear in the loop's `steps`. Without this
 * wrapper they are invisible to both the per-task token budget and the
 * per-call usage breakdown. Wrapping the compression model with the same
 * language-usage middleware the chat pipeline uses records each summarize
 * call as a message-attributed usage row, and reports its total to the
 * per-request auxiliary counter so the in-loop budget stop charges it
 * before the next step is billed.
 *
 * Descriptors without a `usageContext` (unit-test fakes) pass through
 * unwrapped — preserving their exact model identity — unless a
 * `onBeforeGenerate` guard is supplied, which still wraps so the guard
 * runs before any billed call.
 */
import type { LanguageModelV3 } from '@ai-sdk/provider'
import { wrapLanguageModel } from 'ai'

import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import type { Assistant } from '@shared/data/types/assistant'

import { createLanguageUsageMiddleware } from '../hooks/billingHook'
import { assistantSourceSnapshot } from '../utils/usageCapture'
import type { CompressionModelDescriptor } from './resolveCompressionModel'

export function wrapCompressionModelForUsageTracking(args: {
  descriptor: CompressionModelDescriptor
  /** Chat message the summarize call belongs to (the turn being prepared / run). */
  messageId?: string
  assistant?: Assistant
  /** Assistant attribution when only its id is known (name/icon unknown). */
  sourceAssistantId?: string
  /** Receives each summarize call's total tokens for the in-loop budget counter. */
  onTotalTokens?: (totalTokens: number) => void
  /**
   * Runs before EVERY billed summarize call (each chunk of a multi-chunk
   * fold included). Throwing refuses that call before the provider is
   * contacted — a fold that bills several chunks must stop between chunks
   * once the task budget is exhausted, not after the last one.
   */
  onBeforeGenerate?: () => void
}): LanguageModelV3 {
  const { descriptor } = args
  const tracked = descriptor.usageContext
    ? (() => {
        const source = args.assistant
          ? assistantSourceSnapshot(args.assistant)
          : args.sourceAssistantId
            ? { type: 'assistant' as const, id: args.sourceAssistantId, name: null, icon: null }
            : descriptor.usageContext.source
        const context = {
          ...descriptor.usageContext,
          messageRef: args.messageId ? ({ kind: 'chat', id: args.messageId } as const) : null,
          source: source ?? null
        }
        const middleware = createLanguageUsageMiddleware(context, (input) => {
          const usage = input.usage
          const total =
            usage?.totalTokens ??
            (usage?.inputTokens !== undefined || usage?.outputTokens !== undefined
              ? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
              : undefined)
          if (total !== undefined && Number.isFinite(total) && total > 0) {
            args.onTotalTokens?.(Math.floor(total))
          }
          aiUsageRecordService.recordInvocation(input)
        })
        return wrapLanguageModel({ model: descriptor.languageModel, middleware })
      })()
    : descriptor.languageModel
  if (!args.onBeforeGenerate) return tracked
  const { onBeforeGenerate } = args
  return wrapLanguageModel({
    model: tracked,
    middleware: {
      specificationVersion: 'v3',
      wrapGenerate: async ({ doGenerate }) => {
        onBeforeGenerate()
        return doGenerate()
      },
      wrapStream: async ({ doStream }) => {
        onBeforeGenerate()
        return doStream()
      }
    }
  })
}
