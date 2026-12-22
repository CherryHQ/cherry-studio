import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV3 } from '@ai-sdk/provider'
import { APICallError } from 'ai'
import { describe, expect, it, vi } from 'vitest'

import { parseInsufficientCreditMaxTokens } from '@shared/utils/errorCategory'

import { getTerminalModelError } from '../../../../utils/retryError'
import { createCustomParamsFetch } from '../../params/customParamsFetch'
import type { RetryPolicy } from '../retryPolicy'

const { createRetryableWrap } = await import('../createRetryableWrap')

const MESSAGE =
  'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 64571.'

const CAPPED_MESSAGE =
  'This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 45000.'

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

  it.each([32000, 4000, 3000])(
    'respects the thinking budget when a clipped request can afford %i',
    async (affordable) => {
      const failure = new APICallError({
        message: `You requested up to 64000 tokens, but can only afford ${affordable}.`,
        url: 'https://provider.test/v1/messages',
        requestBodyValues: {
          model: 'claude-sonnet-4-5',
          max_tokens: 64000,
          thinking: { type: 'enabled', budget_tokens: 4000 }
        },
        statusCode: 402
      })
      const generate = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(okResult)
      const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
      const result = wrap(makeFakeModel(generate)).doGenerate({ prompt: [], maxOutputTokens: 64000 })
      if (affordable <= 4000) {
        await expect(result).rejects.toBe(failure)
        expect(generate).toHaveBeenCalledTimes(1)
      } else {
        await expect(result).resolves.toMatchObject({ content: okResult.content })
        expect(generate).toHaveBeenNthCalledWith(2, expect.objectContaining({ maxOutputTokens: 28000 }))
      }
    }
  )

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

  it('pins the affordable budget when the first request omitted the cap', async () => {
    const budgets: (number | undefined)[] = []
    const model = makeFakeModel(
      vi.fn(async ({ maxOutputTokens }: { maxOutputTokens?: number }) => {
        budgets.push(maxOutputTokens)
        if (maxOutputTokens === undefined) {
          throw new APICallError({
            message: MESSAGE,
            url: 'https://openrouter.ai/api',
            requestBodyValues: {},
            statusCode: 402,
            responseBody: JSON.stringify({ error: { message: MESSAGE } })
          })
        }
        return okResult
      })
    )
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    await expect(wrap(model).doGenerate({ prompt: [] })).resolves.toMatchObject({
      content: [{ type: 'text', text: 'ok' }]
    })
    expect(budgets).toEqual([undefined, 64571])
  })

  it('sends the affordable cap on the retried wire request', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      if (requests.length === 1) return Response.json({ error: { message: MESSAGE } }, { status: 402 })
      return Response.json({
        id: 'answer',
        created: 0,
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }]
      })
    }
    const model = createOpenAI({ apiKey: 'fixture', fetch: providerFetch }).chat('gpt-4o')
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    const result = await wrap(model).doGenerate({ prompt: [] })
    expect(result.content).toMatchObject([{ type: 'text', text: 'ok' }])
    expect(requests).toHaveLength(2)
    expect(requests[0]).not.toHaveProperty('max_tokens')
    expect(requests[1]).toMatchObject({ max_tokens: 64571 })
  })

  it('does not retry when a custom completion cap owns the wire budget', async () => {
    const failure = new APICallError({
      message: CAPPED_MESSAGE,
      url: 'https://openrouter.ai/api',
      requestBodyValues: { max_tokens: 65536 },
      statusCode: 402,
      responseBody: JSON.stringify({ error: { message: CAPPED_MESSAGE } })
    })
    const generate = vi.fn().mockRejectedValue(failure)
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    await expect(
      wrap(makeFakeModel(generate)).doGenerate({
        prompt: [],
        maxOutputTokens: 65536,
        providerOptions: { openrouter: { max_completion_tokens: 60000 } }
      })
    ).rejects.toBe(failure)
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('leaves a custom-capped wire request untouched on a numbered 402', async () => {
    const requests: Record<string, unknown>[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return Response.json({ error: { message: CAPPED_MESSAGE } }, { status: 402 })
    }
    const model = createOpenAI({
      apiKey: 'fixture',
      fetch: createCustomParamsFetch(providerFetch, { max_completion_tokens: 60000 }, true)
    }).chat('gpt-4o')
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    await expect(
      wrap(model).doGenerate({
        prompt: [],
        maxOutputTokens: 65536,
        providerOptions: { openai: { max_completion_tokens: 60000 } }
      })
    ).rejects.toMatchObject({ statusCode: 402 })
    expect(requests).toHaveLength(1)
  })

  it('surfaces a second decreasing quote immediately instead of replaying again', async () => {
    const seen: (number | undefined)[] = []
    const model = makeFakeModel(
      vi.fn(async ({ maxOutputTokens }: { maxOutputTokens?: number }) => {
        seen.push(maxOutputTokens)
        const affordable = maxOutputTokens === 65536 ? 64571 : 64000
        throw new APICallError({
          message: `This request requires more credits, or fewer max_tokens. You requested up to ${maxOutputTokens} tokens, but can only afford ${affordable}.`,
          url: 'https://openrouter.ai/api',
          requestBodyValues: { max_tokens: maxOutputTokens },
          statusCode: 402
        })
      })
    )
    const wrap = createRetryableWrap({ fallbacks: [], retryPolicy: policy(), requestRepairRetries: 3 })!
    const failure = await wrap(model)
      .doGenerate({ prompt: [], maxOutputTokens: 65536 })
      .then(
        () => {
          throw new Error('expected the second numbered 402 to surface')
        },
        (error: unknown) => error
      )
    expect(getTerminalModelError(failure)).toMatchObject({ statusCode: 402 })
    expect(seen).toEqual([65536, 64571])
  })
})
