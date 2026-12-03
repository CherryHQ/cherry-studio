import type { LanguageModelV3 } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { parseInsufficientCreditMaxTokens } from '@shared/utils/errorCategory'

import type { RetryPolicy } from '../retryPolicy'

const { createRetryableWrap } = await import('../createRetryableWrap')

const MESSAGE =
  'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 64571.'

const okResult = {
  content: [{ type: 'text' as const, text: 'ok' }],
  finishReason: { unified: 'stop' as const, raw: 'stop' },
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
  warnings: []
}

function makeFakeModel(doGenerate: ReturnType<typeof vi.fn>): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'test',
    modelId: 'primary',
    supportedUrls: {},
    doGenerate,
    doStream: vi.fn()
  } as unknown as LanguageModelV3
}

function policy(): RetryPolicy {
  return { enabled: false, maxAttempts: 2, backoffEnabled: false, fallbackModelIds: [] }
}

describe('insufficientCreditRetry (#25536)', () => {
  it('parses the OpenRouter requested/affordable pair', () => {
    expect(parseInsufficientCreditMaxTokens(MESSAGE)).toEqual({ requested: 65536, affordable: 64571 })
    expect(parseInsufficientCreditMaxTokens('Payment Required')).toBeUndefined()
  })

  it('retries a 402 reservation failure with the affordable budget', async () => {
    const budgets: (number | undefined)[] = []
    const model = makeFakeModel(
      vi.fn(async ({ maxOutputTokens }: { maxOutputTokens?: number }) => {
        budgets.push(maxOutputTokens)
        if (maxOutputTokens !== 64571) {
          throw new APICallError({
            message: MESSAGE,
            url: 'https://openrouter.ai/api',
            requestBodyValues: { max_tokens: maxOutputTokens },
            statusCode: 402,
            responseBody: JSON.stringify({ error: { message: MESSAGE } })
          })
        }
        return okResult
      })
    )
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    await expect(wrap(model).doGenerate({ prompt: [], maxOutputTokens: 65536 })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }]
    })
    expect(budgets).toEqual([65536, 64571])
  })

  it('does not retry a bare 402 without affordable numbers', async () => {
    const failure = new APICallError({
      message: 'Payment Required',
      url: 'https://openrouter.ai/api',
      requestBodyValues: { max_tokens: 65536 },
      statusCode: 402
    })
    const generate = vi.fn().mockRejectedValue(failure)
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    await expect(wrap(makeFakeModel(generate)).doGenerate({ prompt: [], maxOutputTokens: 65536 })).rejects.toBe(failure)
    expect(generate).toHaveBeenCalledTimes(1)
  })
})
