import type { LanguageModelV3, LanguageModelV3CallOptions } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { MAX_OUTPUT_TOKENS_WIRE_VALUE } from '@shared/utils/outputBudget'

const { createRetryableWrap } = await import('../createRetryableWrap')

const okResult = {
  content: [{ type: 'text' as const, text: 'ok' }],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  warnings: []
}

function makeFakeLanguageModel(
  modelId: string,
  doGenerate: ReturnType<typeof vi.fn>,
  doStream = vi.fn()
): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'test',
    modelId,
    supportedUrls: {},
    doGenerate,
    doStream
  } as unknown as LanguageModelV3
}

function budgetError(message: string, body: unknown, statusCode = 422, responseBody?: string) {
  return new APICallError({ message, url: 'https://api.test/v1', requestBodyValues: body, statusCode, responseBody })
}

import type { RetryPolicy } from '../retryPolicy'

function policy(): RetryPolicy {
  return { enabled: false, maxAttempts: 2, backoffEnabled: false, fallbackModelIds: [] }
}

describe('outputTokenRetry u32 deserialization (#26372)', () => {
  it('repairs a max_tokens u32 rejection down to the wire maximum', async () => {
    const budgets: (number | undefined)[] = []
    const model = makeFakeLanguageModel(
      'primary',
      vi.fn(async ({ maxOutputTokens }: LanguageModelV3CallOptions) => {
        budgets.push(maxOutputTokens)
        if (maxOutputTokens !== MAX_OUTPUT_TOKENS_WIRE_VALUE) {
          throw budgetError(
            'Failed to deserialize the JSON body into the target type: max_tokens: invalid value: integer `9999998385071`, expected u32',
            { max_tokens: maxOutputTokens }
          )
        }
        return okResult
      })
    )
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    await expect(wrap(model).doGenerate({ prompt: [], maxOutputTokens: 9999998385071 })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }]
    })
    expect(budgets).toEqual([9999998385071, MAX_OUTPUT_TOKENS_WIRE_VALUE])
  })

  it('repairs a max_output_tokens u32 rejection by halving when already under the wire maximum', async () => {
    const budgets: (number | undefined)[] = []
    const model = makeFakeLanguageModel(
      'primary',
      vi.fn(async ({ maxOutputTokens }: LanguageModelV3CallOptions) => {
        budgets.push(maxOutputTokens)
        if (maxOutputTokens !== 2048) {
          throw budgetError(
            'Failed to deserialize the JSON body into the target type: max_output_tokens: invalid value: integer `4096`, expected u32',
            { max_output_tokens: maxOutputTokens },
            422,
            JSON.stringify({ error: { message: 'max_output_tokens: invalid value: integer `4096`, expected u32' } })
          )
        }
        return okResult
      })
    )
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    // 4096 is under u32 max, so the repair halves rather than jumping to the wire max.
    await expect(wrap(model).doGenerate({ prompt: [], maxOutputTokens: 4096 })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }]
    })
    expect(budgets).toEqual([4096, 2048])
  })
})
