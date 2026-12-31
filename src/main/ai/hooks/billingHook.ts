import type { LanguageModelV3StreamPart, LanguageModelV3Usage } from '@ai-sdk/provider'
import type { LanguageModelMiddleware } from 'ai'
import { isPlainObject } from 'es-toolkit'

import { type AiPlugin, definePlugin } from '@cherrystudio/model-runtime/runtime'
import {
  type AiUsageCaptureContext,
  aiUsageRecordService,
  type RecordAiInvocationInput
} from '@data/services/AiUsageRecordService'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import {
  CHERRYIN_GEMINI_MODALITY_VERSION,
  getCherryInOneHourCacheWriteMultiplier
} from '@shared/utils/providerBillingDefaults'

import { extractProviderCostWithCurrency } from '../utils/billingCost'
import { computeCherryInGeminiModalityCost } from '../utils/cherryinModalityPricing'
import { ensureNestedV3Usage, recordTotalTokens } from '../utils/usageNormalize'

export const BILLABLE_AI_OPERATIONS = ['streamText', 'generateText', 'embedMany', 'generateImage', 'rerank'] as const
export type BillableAiOperation = (typeof BILLABLE_AI_OPERATIONS)[number]

export const AI_USAGE_RECORD_OPERATION_COVERAGE = {
  streamText: { status: 'recorded', modality: 'language', capture: 'language-middleware' },
  generateText: { status: 'recorded', modality: 'language', capture: 'language-middleware' },
  embedMany: { status: 'recorded', modality: 'embedding', capture: 'ai-core-handler' },
  generateImage: { status: 'recorded', modality: 'image', capture: 'ai-core-handler' },
  rerank: { status: 'recorded', modality: 'rerank', capture: 'ai-core-handler' }
} as const

function usageToRecord(usage: LanguageModelV3Usage): NonNullable<RecordAiInvocationInput['usage']> {
  const normalized = ensureNestedV3Usage(usage)
  const inputTokens = normalized.inputTokens.total
  const outputTokens = normalized.outputTokens.total
  const totalTokens = recordTotalTokens(usage, inputTokens, outputTokens)
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(normalized.outputTokens.reasoning !== undefined ? { reasoningTokens: normalized.outputTokens.reasoning } : {}),
    ...(normalized.inputTokens.noCache !== undefined ? { noCacheTokens: normalized.inputTokens.noCache } : {}),
    ...(normalized.inputTokens.cacheRead !== undefined ? { cacheReadTokens: normalized.inputTokens.cacheRead } : {}),
    ...(normalized.inputTokens.cacheWrite !== undefined ? { cacheWriteTokens: normalized.inputTokens.cacheWrite } : {})
  }
}

function weightCacheWriteSplit(total: number, short: unknown, long: unknown, multiplier: number): number | undefined {
  const shortTokens = short === undefined ? 0 : short
  const longTokens = long === undefined ? 0 : long
  if (
    typeof shortTokens !== 'number' ||
    typeof longTokens !== 'number' ||
    !Number.isSafeInteger(shortTokens) ||
    !Number.isSafeInteger(longTokens) ||
    shortTokens < 0 ||
    longTokens < 0 ||
    shortTokens + longTokens !== total
  ) {
    return undefined
  }
  return shortTokens + longTokens * multiplier
}

function cherryInBillableCacheWriteTokens(
  raw: LanguageModelV3Usage['raw'],
  total: number,
  modelId: string
): number | undefined {
  const claudeSplit: unknown = raw?.cache_creation
  const promptDetails: unknown = raw?.prompt_tokens_details
  const chatSplit = isPlainObject(promptDetails) ? promptDetails.cache_write_tokens_details : undefined
  if (isPlainObject(claudeSplit) && !isPlainObject(chatSplit)) {
    return weightCacheWriteSplit(
      total,
      claudeSplit.ephemeral_5m_input_tokens,
      claudeSplit.ephemeral_1h_input_tokens,
      getCherryInOneHourCacheWriteMultiplier(modelId)
    )
  }
  if (isPlainObject(chatSplit) && !isPlainObject(claudeSplit)) {
    return weightCacheWriteSplit(total, chatSplit.ttl_30m_tokens, chatSplit.ttl_12h_tokens, 2)
  }
  return undefined
}

function semanticOutput(part: LanguageModelV3StreamPart): boolean {
  return (
    part.type === 'text-delta' ||
    part.type === 'reasoning-delta' ||
    part.type === 'tool-input-delta' ||
    part.type === 'tool-call' ||
    part.type === 'tool-result' ||
    part.type === 'file'
  )
}

function nonReasoningOutput(part: LanguageModelV3StreamPart): boolean {
  return semanticOutput(part) && part.type !== 'reasoning-delta'
}

function recordLanguageInvocation(
  context: AiUsageCaptureContext,
  requestId: string,
  usage: LanguageModelV3Usage,
  metrics: RecordAiInvocationInput['metrics'],
  completedAt: number,
  record: (input: RecordAiInvocationInput) => void
): void {
  const providerCost = extractProviderCostWithCurrency(usage.raw, context.reportedCostCurrency)
  const recordedUsage = usageToRecord(usage)
  const billing = context.pricingSnapshot?.billing
  const modalityPricing = billing?.ruleVersion === CHERRYIN_GEMINI_MODALITY_VERSION
  const localEstimate =
    modalityPricing && !recordedUsage.cacheWriteTokens
      ? computeCherryInGeminiModalityCost(
          context.modelId,
          usage.raw,
          billing.multiplier ?? 1,
          recordedUsage.cacheReadTokens
        )
      : undefined
  if (billing?.source === 'cherryin' && recordedUsage.cacheWriteTokens) {
    const billableTokens = cherryInBillableCacheWriteTokens(usage.raw, recordedUsage.cacheWriteTokens, context.modelId)
    if (billableTokens !== undefined) recordedUsage.cacheWriteBillableTokens = billableTokens
  }
  record({
    requestId,
    context,
    modality: 'language',
    usage: recordedUsage,
    ...(modalityPricing ? { localEstimate: localEstimate ?? null } : {}),
    ...(providerCost ? { providerCost } : {}),
    metrics,
    completedAt
  })
}

export type AiUsageCaptureSource = AiUsageCaptureContext | (() => AiUsageCaptureContext)

export function createLanguageUsageMiddleware(
  source: AiUsageCaptureSource,
  record: (input: RecordAiInvocationInput) => void = (input) => aiUsageRecordService.recordInvocation(input)
): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    wrapGenerate: async ({ doGenerate }) => {
      const context = typeof source === 'function' ? source() : source
      const requestId = `ai-sdk:${context.providerId}:${crypto.randomUUID()}`
      const startedAt = performance.now()
      const result = await doGenerate()
      recordLanguageInvocation(
        context,
        requestId,
        result.usage,
        { timeCompletionMs: Math.max(0, Math.round(performance.now() - startedAt)) },
        Date.now(),
        record
      )
      return result
    },
    wrapStream: async ({ doStream }) => {
      const context = typeof source === 'function' ? source() : source
      const requestId = `ai-sdk:${context.providerId}:${crypto.randomUUID()}`
      const startedAt = performance.now()
      const result = await doStream()
      let firstTokenAt: number | undefined
      let thinkingStartedAt: number | undefined
      let thinkingDurationMs: number | undefined
      let finished = false

      const stream = result.stream.pipeThrough(
        new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            const now = performance.now()
            // Local engines emit buffered tool calls at finish. Without a streamed delta, use the full invocation duration.
            const bufferedToolCall = context.providerId === LOCAL_LLM_PROVIDER_ID && part.type === 'tool-call'
            if (firstTokenAt === undefined && !bufferedToolCall && semanticOutput(part)) firstTokenAt = now
            if (
              (part.type === 'reasoning-start' || part.type === 'reasoning-delta') &&
              thinkingStartedAt === undefined
            ) {
              thinkingStartedAt = now
            }
            if (
              thinkingStartedAt !== undefined &&
              thinkingDurationMs === undefined &&
              (nonReasoningOutput(part) || part.type === 'finish')
            ) {
              thinkingDurationMs = Math.max(0, Math.round(now - thinkingStartedAt))
            }

            // Each provider call emits one V3 `finish` with usage; tool loops are separate calls.
            if (part.type === 'finish' && !finished) {
              finished = true
              recordLanguageInvocation(
                context,
                requestId,
                part.usage,
                {
                  ...(firstTokenAt !== undefined
                    ? { timeFirstTokenMs: Math.max(0, Math.round(firstTokenAt - startedAt)) }
                    : {}),
                  timeCompletionMs: Math.max(0, Math.round(now - startedAt)),
                  ...(thinkingDurationMs !== undefined ? { timeThinkingMs: thinkingDurationMs } : {})
                },
                Date.now(),
                record
              )
            }

            controller.enqueue(part)
          }
        })
      )

      return { ...result, stream }
    }
  }
}

export function createAiUsagePlugin(
  context: AiUsageCaptureSource,
  record?: (input: RecordAiInvocationInput) => void
): AiPlugin {
  const middleware = createLanguageUsageMiddleware(context, record)
  return definePlugin({
    name: 'ai-usage-capture',
    configureContext(requestContext) {
      requestContext.middlewares = [...(requestContext.middlewares ?? []), middleware]
    }
  })
}
