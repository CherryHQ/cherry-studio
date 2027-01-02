import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { setupTestDatabase, withRoot } from '@test-helpers/db'
import type { LanguageModelMiddleware } from 'ai'
import { eq, sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { assistantTable } from '@data/db/schemas/assistant'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import {
  aiUsageRecordService,
  mergeMessageRuntimeStats,
  mergeMessageUsageProjection,
  type RecordAiInvocationInput
} from '@data/services/AiUsageRecordService'
import { generateOrderKeyBetween } from '@data/services/utils/orderKey'
import { createLanguageUsageMiddleware } from '@main/ai/hooks/billingHook'
import { gatewayUsageNormalizeFeature } from '@main/ai/runtime/aiSdk/params/features/gatewayUsageNormalize'
import { createAiUsageCaptureContext, createAiUsagePricingSnapshot } from '@main/ai/utils/usageCapture'
import { DEFAULT_ASSISTANT_SETTINGS } from '@shared/data/types/assistant'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({
  notifyDataApiDataChangeMock: vi.fn()
}))

vi.mock('@data/dataApiDataChange', () => ({
  notifyDataApiDataChange: notifyDataApiDataChangeMock
}))

const messageId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function context(
  overrides: Partial<Parameters<typeof createAiUsageCaptureContext>[0]> = {}
): ReturnType<typeof createAiUsageCaptureContext> {
  return createAiUsageCaptureContext({
    providerId: 'provider-1',
    providerName: 'Provider One',
    modelId: 'model-1',
    modelName: 'Model One',
    pricingSnapshot: {
      currency: 'USD',
      inputPerMillionTokens: 1,
      outputPerMillionTokens: 2,
      capturedAt: '2026-07-28T00:00:00.000Z'
    },
    credentialReceipt: {
      attribution: 'explicit',
      id: 'key-1',
      label: 'Primary',
      masked: 'sk-****0001'
    },
    source: { type: 'assistant', id: 'assistant-1', name: 'Assistant', icon: '🍒' },
    messageRef: { kind: 'chat', id: messageId },
    ...overrides
  })
}

function invocation(overrides: Partial<RecordAiInvocationInput> = {}): RecordAiInvocationInput {
  return {
    requestId: 'request-1',
    context: context(),
    modality: 'language',
    usage: { inputTokens: 1_000_000, outputTokens: 500_000, totalTokens: 1_500_000 },
    metrics: { timeFirstTokenMs: 20, timeCompletionMs: 120, timeThinkingMs: 40 },
    completedAt: 1_000,
    ...overrides
  }
}

async function getGatewayUsageNormalizeMiddleware(): Promise<LanguageModelMiddleware> {
  const [plugin] = gatewayUsageNormalizeFeature.contributeModelAdapters!({} as never)
  if (!plugin) throw new Error('gateway usage plugin was not contributed')
  const requestContext = { middlewares: [] as LanguageModelMiddleware[] }
  await plugin.configureContext!(requestContext as never)
  const middleware = requestContext.middlewares[0]
  if (!middleware) throw new Error('gateway usage middleware was not registered')
  return middleware
}

describe('AiUsageRecordService', () => {
  const dbh = setupTestDatabase()

  it('replaces projection fields while preserving message-owned stats', () => {
    expect(
      mergeMessageUsageProjection(
        {
          totalTokens: 999,
          requestCount: 9,
          contextTokens: 11,
          timeCompletionMs: 750
        },
        {
          totalTokens: 12,
          requestCount: 1
        }
      )
    ).toEqual({
      totalTokens: 12,
      requestCount: 1,
      contextTokens: 11,
      timeCompletionMs: 750
    })
  })

  beforeEach(() => {
    notifyDataApiDataChangeMock.mockClear()
    dbh.db
      .insert(assistantTable)
      .values({
        id: 'assistant-1',
        name: 'Assistant',
        prompt: '',
        emoji: '🍒',
        settings: DEFAULT_ASSISTANT_SETTINGS,
        orderKey: generateOrderKeyBetween(null, null)
      })
      .run()
    dbh.db
      .insert(topicTable)
      .values({
        id: 'topic-1',
        assistantId: 'assistant-1',
        activeNodeId: null,
        orderKey: generateOrderKeyBetween(null, null)
      })
      .run()
    dbh.db
      .insert(messageTable)
      .values(
        withRoot('topic-1', [
          {
            id: messageId,
            topicId: 'topic-1',
            parentId: null,
            role: 'assistant',
            data: { parts: [] },
            status: 'success',
            stats: { timeFirstTokenMs: 300, timeCompletionMs: 900, timeThinkingMs: 200 },
            createdAt: 1_000,
            updatedAt: 1_000
          }
        ])
      )
      .run()
  })

  it('inserts one immutable invocation and materializes message usage without overwriting message timing', () => {
    aiUsageRecordService.recordInvocation(invocation())

    const row = dbh.db.select().from(aiUsageRecordTable).get()
    expect(row).toMatchObject({
      requestId: 'request-1',
      recordKind: 'invocation',
      requestCount: 1,
      messageKind: 'chat',
      messageId,
      providerId: 'provider-1',
      providerName: 'Provider One',
      modelId: 'model-1',
      modelName: 'Model One',
      apiKeyId: 'key-1',
      apiKeyAttribution: 'explicit',
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cost: 2,
      costCurrency: 'USD',
      costSource: 'computed',
      timeFirstTokenMs: 20,
      timeCompletionMs: 120,
      timeThinkingMs: 40
    })

    const message = dbh.db.select().from(messageTable).where(eq(messageTable.id, messageId)).get()
    expect(message?.stats).toEqual({
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
      outputTokenDetails: { textTokens: 500_000 },
      requestCount: 1,
      estimatedRequestCount: 0,
      unpricedRequestCount: 0,
      costs: [
        {
          currency: 'USD',
          amount: 2,
          providerReportedRequestCount: 0,
          computedRequestCount: 1
        }
      ],
      providerPerformance: {
        measuredOutputTokens: 500_000,
        generationDurationMs: 100
      },
      timeFirstTokenMs: 300,
      timeCompletionMs: 900,
      timeThinkingMs: 200
    })
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledTimes(1)
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          endpoint: '/topics/:topicId/messages',
          routeParams: { topicId: 'topic-1' },
          entityIds: [messageId]
        })
      ])
    )
  })

  it('persists flat provider tokens without the gateway normalize middleware', async () => {
    const capture = createLanguageUsageMiddleware(context())
    const flatFinish = {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        totalTokens: 1_500_000,
        cachedInputTokens: 0
      }
    } as unknown as LanguageModelV3StreamPart
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue(flatFinish)
        controller.close()
      }
    })
    const wrapped = await capture.wrapStream!({ doStream: async () => ({ stream }) } as never)

    await wrapped.stream.pipeTo(new WritableStream())

    expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
      noCacheTokens: 1_000_000,
      cacheReadTokens: 0,
      cost: 2,
      costCurrency: 'USD',
      costSource: 'computed'
    })
  })

  it('persists normalized gateway tokens and computed cost from a flat finish chunk', async () => {
    const capture = createLanguageUsageMiddleware(context())
    const gateway = await getGatewayUsageNormalizeMiddleware()
    const flatFinish = {
      type: 'finish',
      finishReason: { unified: 'stop', raw: 'stop' },
      usage: {
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        totalTokens: 1_500_000,
        cachedInputTokens: 0
      }
    } as unknown as LanguageModelV3StreamPart
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        controller.enqueue(flatFinish)
        controller.close()
      }
    })
    const wrapped = await capture.wrapStream!({
      doStream: () => gateway.wrapStream!({ doStream: async () => ({ stream }) } as never)
    } as never)

    const parts: LanguageModelV3StreamPart[] = []
    for await (const part of wrapped.stream) parts.push(part)

    expect(parts).toHaveLength(1)
    expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      totalTokens: 1_500_000,
      noCacheTokens: 1_000_000,
      cacheReadTokens: 0,
      cost: 2,
      costCurrency: 'USD',
      costSource: 'computed'
    })
  })

  it('keeps the first payload when a duplicate request id is delivered with different usage', () => {
    aiUsageRecordService.recordInvocation(invocation())
    aiUsageRecordService.recordInvocation(
      invocation({ usage: { inputTokens: 9, outputTokens: 9, totalTokens: 18 }, completedAt: 2_000 })
    )

    const rows = dbh.db.select().from(aiUsageRecordTable).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ inputTokens: 1_000_000, outputTokens: 500_000, createdAt: 1_000 })
  })

  it('preserves explicit zero cost and groups mixed currencies in a stable message projection', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'provider-zero',
        context: context({ trustProviderReportedCost: true }),
        providerCost: { amount: 0, currency: 'USD' }
      }),
      invocation({
        requestId: 'computed-cny',
        context: context({
          pricingSnapshot: {
            currency: 'CNY',
            inputPerMillionTokens: 2,
            outputPerMillionTokens: 4,
            capturedAt: '2026-07-28T00:00:00.000Z'
          }
        })
      }),
      invocation({
        requestId: 'unpriced',
        context: context({ pricingSnapshot: null }),
        usage: undefined
      })
    ])

    expect(aiUsageRecordService.getMessageUsageProjection({ kind: 'chat', id: messageId })).toMatchObject({
      requestCount: 3,
      estimatedRequestCount: 0,
      unpricedRequestCount: 1,
      costs: [
        { currency: 'CNY', amount: 4, providerReportedRequestCount: 0, computedRequestCount: 1 },
        { currency: 'USD', amount: 0, providerReportedRequestCount: 1, computedRequestCount: 0 }
      ]
    })
  })

  it('prices cache buckets from the frozen snapshot without charging cached input twice', () => {
    aiUsageRecordService.recordInvocation(
      invocation({
        requestId: 'cache-priced',
        context: context({
          pricingSnapshot: {
            currency: 'USD',
            inputPerMillionTokens: 1,
            cacheReadPerMillionTokens: 0.5,
            outputPerMillionTokens: 2,
            capturedAt: '2026-07-28T00:00:00.000Z'
          }
        }),
        usage: { inputTokens: 1_000_000, cacheReadTokens: 400_000 }
      })
    )

    expect(
      dbh.db.select().from(aiUsageRecordTable).where(eq(aiUsageRecordTable.requestId, 'cache-priced')).get()
    ).toMatchObject({
      cost: 0.8,
      costSource: 'computed',
      costBreakdown: { input: 0.6, cacheRead: 0.2 }
    })
  })

  it('selects an input-token tier below, at, and above its inclusive threshold', () => {
    const pricingSnapshot = {
      currency: 'USD' as const,
      inputPerMillionTokens: 1,
      outputPerMillionTokens: 2,
      inputTokenTiers: [
        {
          minInputTokens: 1_000,
          inputPerMillionTokens: 10,
          outputPerMillionTokens: 20
        },
        {
          minInputTokens: 2_000,
          inputPerMillionTokens: 100,
          outputPerMillionTokens: 200
        }
      ],
      capturedAt: '2026-07-28T00:00:00.000Z'
    }
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'tier-below',
        context: context({ pricingSnapshot }),
        usage: { inputTokens: 999, outputTokens: 100 }
      }),
      invocation({
        requestId: 'tier-equal',
        context: context({ pricingSnapshot }),
        usage: { inputTokens: 1_000, outputTokens: 100 }
      }),
      invocation({
        requestId: 'tier-above',
        context: context({ pricingSnapshot }),
        usage: { inputTokens: 1_001, outputTokens: 100 }
      }),
      invocation({
        requestId: 'highest-tier-equal',
        context: context({ pricingSnapshot }),
        usage: { inputTokens: 2_000, outputTokens: 100 }
      }),
      invocation({
        requestId: 'highest-tier-above',
        context: context({ pricingSnapshot }),
        usage: { inputTokens: 2_001, outputTokens: 100 }
      })
    ])

    const rows = dbh.db.select().from(aiUsageRecordTable).all()
    expect(rows.find((row) => row.requestId === 'tier-below')?.cost).toBeCloseTo(0.001199)
    expect(rows.find((row) => row.requestId === 'tier-equal')?.cost).toBeCloseTo(0.012)
    expect(rows.find((row) => row.requestId === 'tier-above')?.cost).toBeCloseTo(0.01201)
    expect(rows.find((row) => row.requestId === 'highest-tier-equal')?.cost).toBeCloseTo(0.22)
    expect(rows.find((row) => row.requestId === 'highest-tier-above')?.cost).toBeCloseTo(0.2201)
  })

  it('uses the selected tier cache rates and all-in input count without double charging', () => {
    aiUsageRecordService.recordInvocation(
      invocation({
        requestId: 'tier-cache-priced',
        context: context({
          pricingSnapshot: {
            currency: 'USD',
            inputPerMillionTokens: 1,
            outputPerMillionTokens: 2,
            inputTokenTiers: [
              {
                minInputTokens: 1_000,
                inputPerMillionTokens: 10,
                outputPerMillionTokens: 20,
                cacheReadPerMillionTokens: 4,
                cacheWritePerMillionTokens: 6
              }
            ],
            capturedAt: '2026-07-28T00:00:00.000Z'
          }
        }),
        usage: { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 100 }
      })
    )

    const row = dbh.db
      .select()
      .from(aiUsageRecordTable)
      .where(eq(aiUsageRecordTable.requestId, 'tier-cache-priced'))
      .get()
    expect(row?.cost).toBeCloseTo(0.0098)
    expect(row?.costBreakdown).toEqual({ input: 0.006, cacheRead: 0.0012, cacheWrite: 0.0006, output: 0.002 })
  })

  it('derives the tier selection input count from the complete input breakdown', () => {
    aiUsageRecordService.recordInvocation(
      invocation({
        requestId: 'tier-derived-input',
        context: context({
          pricingSnapshot: {
            currency: 'USD',
            inputPerMillionTokens: 1,
            outputPerMillionTokens: 2,
            inputTokenTiers: [
              {
                minInputTokens: 1_000,
                inputPerMillionTokens: 10,
                outputPerMillionTokens: 20,
                cacheReadPerMillionTokens: 4,
                cacheWritePerMillionTokens: 6
              }
            ],
            capturedAt: '2026-07-28T00:00:00.000Z'
          }
        }),
        usage: { outputTokens: 100, noCacheTokens: 600, cacheReadTokens: 300, cacheWriteTokens: 100 }
      })
    )

    const row = dbh.db
      .select()
      .from(aiUsageRecordTable)
      .where(eq(aiUsageRecordTable.requestId, 'tier-derived-input'))
      .get()
    expect(row).toMatchObject({ costCurrency: 'USD', costSource: 'computed' })
    expect(row?.cost).toBeCloseTo(0.0098)
    expect(row?.costBreakdown).toEqual({ input: 0.006, cacheRead: 0.0012, cacheWrite: 0.0006, output: 0.002 })
  })

  it('does not guess the base rate when tiers exist but the all-in input count is missing', () => {
    aiUsageRecordService.recordInvocation(
      invocation({
        requestId: 'tier-missing-input',
        context: context({
          pricingSnapshot: {
            currency: 'USD',
            inputPerMillionTokens: 1,
            outputPerMillionTokens: 2,
            inputTokenTiers: [
              {
                minInputTokens: 1_000,
                inputPerMillionTokens: 10,
                outputPerMillionTokens: 20
              }
            ],
            capturedAt: '2026-07-28T00:00:00.000Z'
          }
        }),
        usage: { outputTokens: 100 }
      })
    )

    expect(
      dbh.db.select().from(aiUsageRecordTable).where(eq(aiUsageRecordTable.requestId, 'tier-missing-input')).get()
    ).toMatchObject({ cost: null, costCurrency: null, costSource: null })
  })

  it('keeps incomplete token pricing, pixel pricing, and untrusted provider cost unpriced', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'missing-output-price',
        context: context({
          pricingSnapshot: {
            currency: 'USD',
            inputPerMillionTokens: 1,
            capturedAt: '2026-07-28T00:00:00.000Z'
          }
        }),
        usage: { outputTokens: 10 }
      }),
      invocation({
        requestId: 'pixel-image',
        context: context({
          pricingSnapshot: {
            currency: 'USD',
            perImage: { price: 0.000001, unit: 'pixel' },
            capturedAt: '2026-07-28T00:00:00.000Z'
          }
        }),
        modality: 'image',
        usage: undefined,
        imageCount: 2
      }),
      invocation({
        requestId: 'untrusted-provider-cost',
        context: context({ pricingSnapshot: null, trustProviderReportedCost: false }),
        usage: undefined,
        providerCost: { amount: 99, currency: 'USD' }
      })
    ])

    const rows = dbh.db.select().from(aiUsageRecordTable).all()
    for (const requestId of ['missing-output-price', 'pixel-image', 'untrusted-provider-cost']) {
      expect(rows.find((row) => row.requestId === requestId)).toMatchObject({
        cost: null,
        costCurrency: null,
        costSource: null
      })
    }
  })

  it('requires a known rate before recording zero token usage as zero cost', () => {
    for (const inputRate of [null, 0] as const) {
      const capture = context({
        pricingSnapshot: undefined,
        pricing: {
          input: { perMillionTokens: inputRate, currency: 'USD' },
          output: { perMillionTokens: null, currency: 'USD' }
        }
      })
      aiUsageRecordService.recordInvocation(
        invocation({
          requestId: `zero-usage-${inputRate}`,
          context: capture,
          usage: { inputTokens: 0, outputTokens: 0 }
        })
      )
    }

    const rows = dbh.db.select().from(aiUsageRecordTable).all()
    expect(rows.find(({ requestId }) => requestId === 'zero-usage-null')).toMatchObject({
      cost: null,
      costCurrency: null,
      costSource: null
    })
    expect(rows.find(({ requestId }) => requestId === 'zero-usage-0')).toMatchObject({
      cost: 0,
      costCurrency: 'USD',
      costSource: 'computed'
    })
  })

  it('counts logical requests separately from stored rows in stats and timeline', () => {
    aiUsageRecordService.recordLegacyAggregatesTx(dbh.db, [
      {
        requestId: `legacy:chat:${messageId}`,
        requestCount: 3,
        messageRef: { kind: 'chat', id: messageId },
        usage: { inputTokens: 10, outputTokens: 5 },
        createdAt: 2_000
      }
    ])
    aiUsageRecordService.recordInvocation(invocation())

    const stats = aiUsageRecordService.stats({
      from: 0,
      to: 10_000,
      metric: 'requests',
      groupBy: 'provider',
      limit: 10
    })
    expect(stats.totals).toMatchObject({
      recordCount: 2,
      requestCount: 4,
      estimatedRequestCount: 3,
      unpricedRequestCount: 3
    })
    expect(
      aiUsageRecordService.timeline({
        from: 0,
        to: 10_000,
        metric: 'requests',
        limit: 10
      }).buckets[0]
    ).toMatchObject({ recordCount: 2, requestCount: 4, estimatedRequestCount: 3 })
  })

  it('retains provider and model snapshots after mutable configuration would be renamed or deleted', () => {
    const pricingSnapshot = {
      currency: 'USD' as const,
      perImage: { price: 0.02, unit: 'image' as const },
      capturedAt: '2026-07-28T00:00:00.000Z'
    }
    const frozen = context({ pricingSnapshot })
    pricingSnapshot.perImage.price = 99
    aiUsageRecordService.recordInvocation(invocation({ context: frozen }))

    expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
      providerId: 'provider-1',
      providerName: 'Provider One',
      modelId: 'model-1',
      modelName: 'Model One',
      pricingSnapshot: {
        currency: 'USD',
        perImage: { price: 0.02, unit: 'image' }
      }
    })
  })

  it('captures per-image pricing currency from the frozen token tiers even when token rates are absent', () => {
    expect(
      createAiUsagePricingSnapshot(
        {
          input: { perMillionTokens: null, currency: 'CNY' },
          output: { perMillionTokens: null, currency: 'CNY' },
          perImage: { price: 0.02, unit: 'image' }
        },
        '2026-07-28T00:00:00.000Z'
      )
    ).toEqual({
      currency: 'CNY',
      perImage: { price: 0.02, unit: 'image' },
      capturedAt: '2026-07-28T00:00:00.000Z'
    })
  })

  it.each([
    { imageCount: 1, price: 0.04, multiplier: 1, amount: 0.04 },
    { imageCount: 3, price: 0.04, multiplier: 2, amount: 0.24 },
    { imageCount: 3, price: 0, multiplier: 1, amount: 0 },
    { imageCount: 0, price: 0.04, multiplier: 1, amount: 0 }
  ])(
    'prices $imageCount images at $price with multiplier $multiplier without token usage',
    ({ imageCount, price, multiplier, amount }) => {
      const pricing = {
        input: { perMillionTokens: null, currency: 'CNY' as const },
        output: { perMillionTokens: null, currency: 'CNY' as const },
        perImage: { price, unit: 'image' as const }
      }
      const captured = context({
        pricingSnapshot: undefined,
        pricing,
        billing: { defaultMultiplier: multiplier, scheduleEnabled: false, timeZone: 'UTC', periods: [] }
      })
      pricing.perImage.price = 99
      aiUsageRecordService.recordInvocation(
        invocation({ context: captured, modality: 'image', imageCount, usage: undefined })
      )
      expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
        imageCount,
        totalTokens: null,
        cost: amount,
        costCurrency: 'CNY',
        costSource: 'computed',
        costBreakdown: { image: amount }
      })
    }
  )

  it('does not invent a currency for tiered pricing without an explicit currency', () => {
    expect(
      createAiUsagePricingSnapshot(
        {
          input: { perMillionTokens: 1 },
          output: { perMillionTokens: 2 },
          inputTokenTiers: [
            {
              minInputTokens: 1_000,
              input: { perMillionTokens: 10 },
              output: { perMillionTokens: 20 }
            }
          ]
        },
        '2026-07-28T00:00:00.000Z'
      )
    ).toBeNull()
  })

  it('inherits the sole explicit currency across partial tier rates', () => {
    expect(
      createAiUsagePricingSnapshot(
        {
          input: { perMillionTokens: 1, currency: 'CNY' },
          output: { perMillionTokens: 2, currency: 'CNY' },
          inputTokenTiers: [
            {
              minInputTokens: 1_000,
              input: { perMillionTokens: 10 },
              output: { perMillionTokens: 20 }
            }
          ]
        },
        '2026-07-28T00:00:00.000Z'
      )
    ).toEqual({
      currency: 'CNY',
      inputPerMillionTokens: 1,
      outputPerMillionTokens: 2,
      inputTokenTiers: [
        {
          minInputTokens: 1_000,
          inputPerMillionTokens: 10,
          outputPerMillionTokens: 20
        }
      ],
      capturedAt: '2026-07-28T00:00:00.000Z'
    })
  })

  it('captures immutable input-token tiers and rejects mixed tier currencies', () => {
    const pricing = {
      input: { perMillionTokens: 1, currency: 'USD' as const },
      output: { perMillionTokens: 2, currency: 'USD' as const },
      inputTokenTiers: [
        {
          minInputTokens: 1_000,
          input: { perMillionTokens: 10, currency: 'USD' as const },
          output: { perMillionTokens: 20, currency: 'USD' as const },
          cacheRead: { perMillionTokens: 4, currency: 'USD' as const }
        }
      ]
    }
    const snapshot = createAiUsagePricingSnapshot(pricing, '2026-07-28T00:00:00.000Z')

    expect(snapshot).toEqual({
      currency: 'USD',
      inputPerMillionTokens: 1,
      outputPerMillionTokens: 2,
      inputTokenTiers: [
        {
          minInputTokens: 1_000,
          inputPerMillionTokens: 10,
          outputPerMillionTokens: 20,
          cacheReadPerMillionTokens: 4
        }
      ],
      capturedAt: '2026-07-28T00:00:00.000Z'
    })

    expect(
      createAiUsagePricingSnapshot(
        {
          ...pricing,
          inputTokenTiers: [
            {
              ...pricing.inputTokenTiers[0],
              output: { perMillionTokens: 20, currency: 'CNY' }
            }
          ]
        },
        '2026-07-28T00:00:00.000Z'
      )
    ).toBeNull()
  })

  it('drops invalid non-integer or non-finite record metrics without disrupting message state', () => {
    aiUsageRecordService.recordInvocation(
      invocation({
        usage: { inputTokens: 1.5, outputTokens: Number.POSITIVE_INFINITY },
        metrics: { timeCompletionMs: Number.NaN }
      })
    )

    expect(dbh.db.select().from(aiUsageRecordTable).all()).toEqual([])
    expect(dbh.db.select().from(messageTable).where(eq(messageTable.id, messageId)).get()?.stats).toEqual({
      timeFirstTokenMs: 300,
      timeCompletionMs: 900,
      timeThinkingMs: 200
    })
  })

  it('keeps provider-cost-only calls and derives per-row total tokens from partial usage', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'provider-cost-only',
        context: context({ trustProviderReportedCost: true }),
        usage: undefined,
        providerCost: { amount: 0.25, currency: 'USD' }
      }),
      invocation({
        requestId: 'partial-usage',
        context: context({ pricingSnapshot: null }),
        usage: { inputTokens: 7, outputTokens: 3 }
      })
    ])

    expect(aiUsageRecordService.getMessageUsageProjection({ kind: 'chat', id: messageId })).toMatchObject({
      inputTokens: 7,
      outputTokens: 3,
      totalTokens: 10,
      requestCount: 2,
      unpricedRequestCount: 1,
      costs: [{ currency: 'USD', amount: 0.25, providerReportedRequestCount: 1, computedRequestCount: 0 }]
    })
  })

  it('projects weighted provider performance from only measurable invocations', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'measured-step-1',
        usage: { outputTokens: 10 },
        metrics: { timeFirstTokenMs: 100, timeCompletionMs: 1_100 }
      }),
      invocation({
        requestId: 'measured-step-2',
        usage: { outputTokens: 20 },
        metrics: { timeCompletionMs: 2_000 }
      }),
      invocation({
        requestId: 'unmeasured-step',
        usage: { outputTokens: 30 },
        metrics: undefined
      })
    ])

    expect(aiUsageRecordService.getMessageUsageProjection({ kind: 'chat', id: messageId })).toMatchObject({
      outputTokens: 60,
      providerPerformance: {
        measuredOutputTokens: 30,
        generationDurationMs: 3_000
      }
    })
  })

  it('uses the same TTFT fallback expression for TPS ordering and keyset cursors', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'tps-20',
        usage: { outputTokens: 10 },
        metrics: { timeFirstTokenMs: 500, timeCompletionMs: 1_000 },
        completedAt: 1_001
      }),
      invocation({
        requestId: 'tps-30-fallback',
        usage: { outputTokens: 30 },
        metrics: { timeCompletionMs: 1_000 },
        completedAt: 1_002
      }),
      invocation({
        requestId: 'tps-100',
        usage: { outputTokens: 10 },
        metrics: { timeFirstTokenMs: 900, timeCompletionMs: 1_000 },
        completedAt: 1_003
      }),
      invocation({
        requestId: 'tps-null-output',
        usage: undefined,
        metrics: { timeCompletionMs: 1_000 },
        completedAt: 1_004
      }),
      invocation({
        requestId: 'tps-null-duration',
        usage: { outputTokens: 10 },
        metrics: undefined,
        completedAt: 1_005
      })
    ])

    const requestIds: string[] = []
    let cursor: string | undefined
    do {
      const page = aiUsageRecordService.list({
        limit: 2,
        sortBy: 'tokensPerSecond',
        sortOrder: 'desc',
        cursor
      })
      requestIds.push(...page.items.map((item) => item.requestId))
      cursor = page.nextCursor
    } while (cursor)

    expect(requestIds.slice(0, 3)).toEqual(['tps-100', 'tps-30-fallback', 'tps-20'])
    expect(requestIds).toHaveLength(5)
    expect(new Set(requestIds).size).toBe(5)
  })

  it('filters one message while preserving keyset pagination', () => {
    aiUsageRecordService.recordInvocations([
      invocation({ requestId: 'message-page-1', completedAt: 3_001 }),
      invocation({ requestId: 'message-page-2', completedAt: 3_002 }),
      invocation({
        requestId: 'different-message',
        context: context({ messageRef: { kind: 'chat', id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } }),
        completedAt: 3_003
      })
    ])

    const first = aiUsageRecordService.list({
      limit: 1,
      sortBy: 'createdAt',
      sortOrder: 'asc',
      messageKind: 'chat',
      messageId
    })
    const second = aiUsageRecordService.list({
      limit: 1,
      sortBy: 'createdAt',
      sortOrder: 'asc',
      messageKind: 'chat',
      messageId,
      cursor: first.nextCursor
    })

    expect(first.total).toBe(2)
    expect(first.items.map((item) => item.requestId)).toEqual(['message-page-1'])
    expect(second.items.map((item) => item.requestId)).toEqual(['message-page-2'])
    expect(second.nextCursor).toBeUndefined()
  })

  it('uses derived total tokens consistently for ordering and keyset cursors', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'tokens-derived-120',
        context: context({ messageRef: null, pricingSnapshot: null }),
        usage: { inputTokens: 100, outputTokens: 20 },
        completedAt: 2_001
      }),
      invocation({
        requestId: 'tokens-explicit-100',
        context: context({ messageRef: null, pricingSnapshot: null }),
        usage: { totalTokens: 100 },
        completedAt: 2_002
      }),
      invocation({
        requestId: 'tokens-unknown',
        context: context({ messageRef: null, pricingSnapshot: null }),
        usage: undefined,
        completedAt: 2_003
      })
    ])

    const requestIds: string[] = []
    let cursor: string | undefined
    do {
      const page = aiUsageRecordService.list({
        limit: 1,
        sortBy: 'totalTokens',
        sortOrder: 'desc',
        cursor
      })
      requestIds.push(...page.items.map((item) => item.requestId))
      cursor = page.nextCursor
    } while (cursor)

    expect(requestIds).toEqual(['tokens-derived-120', 'tokens-explicit-100', 'tokens-unknown'])
  })

  it('merges continuation timing without replacing record-owned performance or retaining scalar timing', () => {
    const merged = mergeMessageRuntimeStats(
      {
        outputTokens: 20,
        providerPerformance: { measuredOutputTokens: 20, generationDurationMs: 500 },
        timeFirstTokenMs: 100,
        runtimeTiming: {
          startedAt: 1_000,
          spans: [
            {
              id: 'tool:first',
              kind: 'tool-execution',
              toolCallId: 'first',
              startedAt: 1_500,
              completedAt: 2_000
            }
          ]
        }
      },
      {
        contextTokens: 321,
        runtimeTiming: {
          startedAt: 1_000,
          completedAt: 4_000,
          spans: [
            {
              id: 'tool:second',
              kind: 'tool-execution',
              toolCallId: 'second',
              startedAt: 3_000,
              completedAt: 3_500
            }
          ]
        }
      }
    )

    expect(merged).toMatchObject({
      outputTokens: 20,
      providerPerformance: { measuredOutputTokens: 20, generationDurationMs: 500 },
      contextTokens: 321,
      runtimeTiming: {
        startedAt: 1_000,
        completedAt: 4_000,
        spans: [{ id: 'tool:first' }, { id: 'tool:second' }]
      }
    })
    expect(merged).not.toHaveProperty('timeFirstTokenMs')
    expect(merged).not.toHaveProperty('timeCompletionMs')
  })

  it('keeps unpriced and other-currency records when sorting by cost across keyset pages', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'usd-low',
        context: context({ trustProviderReportedCost: true, messageRef: null }),
        providerCost: { amount: 0.1, currency: 'USD' },
        completedAt: 1_001
      }),
      invocation({
        requestId: 'usd-high',
        context: context({ trustProviderReportedCost: true, messageRef: null }),
        providerCost: { amount: 1.5, currency: 'USD' },
        completedAt: 1_002
      }),
      invocation({
        requestId: 'cny-priced',
        context: context({ trustProviderReportedCost: true, messageRef: null }),
        providerCost: { amount: 10, currency: 'CNY' },
        completedAt: 1_003
      }),
      invocation({
        requestId: 'unpriced',
        context: context({ pricingSnapshot: null, messageRef: null }),
        usage: { inputTokens: 10, outputTokens: 5 },
        completedAt: 1_004
      })
    ])

    const seen: string[] = []
    let total = 0
    let cursor: string | undefined
    do {
      const page = aiUsageRecordService.list({
        limit: 2,
        sortBy: 'cost',
        sortOrder: 'desc',
        costCurrency: 'USD',
        cursor
      })
      total = page.total
      seen.push(...page.items.map((item) => item.requestId))
      cursor = page.nextCursor
    } while (cursor)

    expect(total).toBe(4)
    expect(seen).toEqual(['usd-high', 'usd-low', 'unpriced', 'cny-priced'])
  })

  it('filters listed usage records by group identity and time range', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'openai-gpt4-day1',
        context: context({ providerId: 'openai', modelId: 'gpt-4', messageRef: null }),
        completedAt: 1_000
      }),
      invocation({
        requestId: 'openai-gpt4-day2',
        context: context({ providerId: 'openai', modelId: 'gpt-4', messageRef: null }),
        completedAt: 2_000
      }),
      invocation({
        requestId: 'openai-gpt35-day1',
        context: context({ providerId: 'openai', modelId: 'gpt-3.5', messageRef: null }),
        completedAt: 1_000
      }),
      invocation({
        requestId: 'anthropic-claude-day1',
        context: context({ providerId: 'anthropic', modelId: 'claude-3', messageRef: null }),
        completedAt: 1_000
      })
    ])

    const filtered = aiUsageRecordService.list({
      limit: 25,
      from: 500,
      to: 1_500,
      providerId: 'openai',
      modelId: 'gpt-4'
    })

    expect(filtered.total).toBe(1)
    expect(filtered.items.map((item) => item.requestId)).toEqual(['openai-gpt4-day1'])
  })

  it('falls back to null when cost_breakdown or pricing_snapshot contains malformed JSON', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'local-healthy',
        context: context({ providerId: 'local-agent:claude', modelId: 'claude-3', messageRef: null }),
        completedAt: 1_000
      }),
      invocation({
        requestId: 'local-corrupt',
        context: context({ providerId: 'local-agent:claude', modelId: 'claude-3', messageRef: null }),
        completedAt: 2_000
      })
    ])

    dbh.db.run(
      sql`UPDATE ${aiUsageRecordTable} SET cost_breakdown = '{malformed', pricing_snapshot = 'not-json' WHERE request_id = 'local-corrupt'`
    )

    const result = aiUsageRecordService.list({
      scope: 'local-agent',
      limit: 25
    })

    expect(result.total).toBe(2)
    expect(result.items.map((item) => item.requestId)).toEqual(['local-corrupt', 'local-healthy'])

    const corrupt = result.items.find((item) => item.requestId === 'local-corrupt')
    const healthy = result.items.find((item) => item.requestId === 'local-healthy')
    expect(corrupt?.costBreakdown).toBeNull()
    expect(corrupt?.pricingSnapshot).toBeNull()
    expect(healthy?.costBreakdown).not.toBeNull()
    expect(healthy?.pricingSnapshot).not.toBeNull()
  })

  it('falls back to null for provider scope when cost_breakdown or pricing_snapshot is malformed or empty', () => {
    aiUsageRecordService.recordInvocations([
      invocation({
        requestId: 'provider-healthy',
        context: context({ providerId: 'openai', modelId: 'gpt-4o', messageRef: null }),
        completedAt: 1_000
      }),
      invocation({
        requestId: 'provider-corrupt',
        context: context({ providerId: 'openai', modelId: 'gpt-4o', messageRef: null }),
        completedAt: 2_000
      }),
      invocation({
        requestId: 'provider-empty',
        context: context({ providerId: 'openai', modelId: 'gpt-4o', messageRef: null }),
        completedAt: 3_000
      })
    ])

    dbh.db.run(
      sql`UPDATE ${aiUsageRecordTable} SET cost_breakdown = '{malformed', pricing_snapshot = 'not-json' WHERE request_id = 'provider-corrupt'`
    )
    dbh.db.run(
      sql`UPDATE ${aiUsageRecordTable} SET cost_breakdown = '', pricing_snapshot = '' WHERE request_id = 'provider-empty'`
    )

    const result = aiUsageRecordService.list({
      limit: 25
    })

    expect(result.total).toBe(3)
    expect(result.items.map((item) => item.requestId)).toEqual([
      'provider-empty',
      'provider-corrupt',
      'provider-healthy'
    ])

    const corrupt = result.items.find((item) => item.requestId === 'provider-corrupt')
    const empty = result.items.find((item) => item.requestId === 'provider-empty')
    const healthy = result.items.find((item) => item.requestId === 'provider-healthy')
    expect(corrupt?.costBreakdown).toBeNull()
    expect(corrupt?.pricingSnapshot).toBeNull()
    expect(empty?.costBreakdown).toBeNull()
    expect(empty?.pricingSnapshot).toBeNull()
    expect(healthy?.costBreakdown).not.toBeNull()
    expect(healthy?.pricingSnapshot).not.toBeNull()
  })

  it('aggregates agent session cache hit rate, TPS, and TTFT across provider and non-gateway local turns', () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({
        id: 'ws-stats-1',
        type: 'user',
        name: 'Stats Workspace',
        path: '/tmp/ws-stats-1',
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-stats-1',
        type: 'pi-durable',
        name: 'Stats Agent',
        instructions: '',
        model: null,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values([
        {
          id: 'session-stats-1',
          agentId: 'agent-stats-1',
          name: 'Session 1',
          workspaceId: 'ws-stats-1',
          orderKey: 'a0'
        },
        {
          id: 'session-stats-2',
          agentId: 'agent-stats-1',
          name: 'Session 2',
          workspaceId: 'ws-stats-1',
          orderKey: 'a1'
        }
      ])
      .run()

    const root1 = '11111111-1111-4111-8111-111111111110'
    const msg1 = '11111111-1111-4111-8111-111111111111'
    const msg2 = '11111111-1111-4111-8111-111111111112'
    const msgGateway = '11111111-1111-4111-8111-111111111113'
    const root2 = '22222222-2222-4222-8222-222222222220'
    const otherMsg = '22222222-2222-4222-8222-222222222221'

    dbh.db
      .insert(agentSessionMessageTable)
      .values([
        { id: root1, sessionId: 'session-stats-1', role: 'root', parentId: null, data: {}, status: 'success' },
        { id: msg1, sessionId: 'session-stats-1', role: 'assistant', parentId: root1, data: {}, status: 'success' },
        {
          id: msg2,
          sessionId: 'session-stats-1',
          role: 'assistant',
          parentId: msg1,
          status: 'success',
          data: {
            localTurnUsage: {
              nativeSessionId: 'native-1',
              model: 'claude-sonnet',
              reportedAt: 5_000,
              correlation: 'unknown',
              usage: {
                inputTokens: 1_000,
                outputTokens: 200,
                totalTokens: 1_200,
                noCacheTokens: 100,
                cacheReadTokens: 800,
                cacheWriteTokens: 100
              }
            }
          }
        },
        {
          id: msgGateway,
          sessionId: 'session-stats-1',
          role: 'assistant',
          parentId: msg2,
          status: 'success',
          data: {
            localTurnUsage: {
              nativeSessionId: 'native-1',
              model: 'claude-sonnet',
              reportedAt: 6_000,
              correlation: 'gateway',
              usage: {
                inputTokens: 9_999,
                outputTokens: 999,
                totalTokens: 10_998,
                noCacheTokens: 9_999,
                cacheReadTokens: 0,
                cacheWriteTokens: 0
              }
            }
          }
        },
        { id: root2, sessionId: 'session-stats-2', role: 'root', parentId: null, data: {}, status: 'success' },
        { id: otherMsg, sessionId: 'session-stats-2', role: 'assistant', parentId: root2, data: {}, status: 'success' }
      ])
      .run()

    // Tool steps come from the persisted part rows the writer stores, not from the usage records, so a
    // text part has to stay out of the count.
    const insertPart = dbh.sqlite.prepare(
      `INSERT INTO agent_session_message_part (id, message_id, session_id, seq, type, payload, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '{}', 0, 0)`
    )
    insertPart.run('part-stats-tool-1', msg1, 'session-stats-1', 0, 'dynamic-tool')
    insertPart.run('part-stats-tool-2', msg1, 'session-stats-1', 1, 'tool-result')
    insertPart.run('part-stats-text-1', msg1, 'session-stats-1', 2, 'text')

    // Empty before any invocations in session-stats-2.
    expect(aiUsageRecordService.getAgentSessionStats('session-stats-2')).toMatchObject({
      invocationCount: 0,
      turnCount: 1,
      usageMessageCount: 1,
      cacheCoveredMessageCount: 0,
      cacheReadMeasurementCount: 0,
      cacheWriteMeasurementCount: 0,
      cacheCoverageComplete: false,
      cacheHitRate: null,
      tokensPerSecond: null,
      avgTimeFirstTokenMs: null,
      latestTimeFirstTokenMs: null,
      ttftInvocationCount: 0
    })

    notifyDataApiDataChangeMock.mockClear()
    aiUsageRecordService.recordInvocations([
      // Session 1, invocation 1: cacheRead=700, noCache=200, cacheWrite=100; output=100, ttft=400ms, completion=2400ms (gen=2000ms)
      invocation({
        requestId: 'sess-req-1',
        context: context({ messageRef: { kind: 'agent-session', id: msg1 } }),
        usage: {
          inputTokens: 1_000,
          outputTokens: 100,
          totalTokens: 1_100,
          noCacheTokens: 200,
          cacheReadTokens: 700,
          cacheWriteTokens: 100
        },
        metrics: { timeFirstTokenMs: 400, timeCompletionMs: 2_400 },
        completedAt: 1_000
      }),
      // Session 1, invocation 2: cacheRead=900, noCache=100, cacheWrite=0; output=200, ttft=200ms, completion=2200ms (gen=2000ms)
      invocation({
        requestId: 'sess-req-2',
        context: context({ messageRef: { kind: 'agent-session', id: msg1 } }),
        usage: {
          inputTokens: 1_000,
          outputTokens: 200,
          totalTokens: 1_200,
          noCacheTokens: 100,
          cacheReadTokens: 900,
          cacheWriteTokens: 0
        },
        metrics: { timeFirstTokenMs: 200, timeCompletionMs: 2_200 },
        completedAt: 2_000
      }),
      // Session 2, invocation: 0% cache hit rate (explicit noCacheTokens=500, cacheRead=0)
      invocation({
        requestId: 'other-sess-req',
        context: context({ messageRef: { kind: 'agent-session', id: otherMsg } }),
        usage: {
          inputTokens: 500,
          outputTokens: 50,
          totalTokens: 550,
          noCacheTokens: 500,
          cacheReadTokens: 0,
          cacheWriteTokens: 0
        },
        metrics: { timeFirstTokenMs: 1_000, timeCompletionMs: 2_000 },
        completedAt: 3_000
      })
    ])

    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        { endpoint: '/agent-sessions/:sessionId/stats', routeParams: { sessionId: 'session-stats-1' } },
        { endpoint: '/agent-sessions/:sessionId/stats', routeParams: { sessionId: 'session-stats-2' } }
      ])
    )

    // Session 1:
    // - 2 provider invocations + 1 non-gateway local turn (gateway-correlated turn excluded!) = 3
    // - cacheRead = 700 + 900 + 800 = 2400; cacheWrite = 100 + 0 + 100 = 200; noCache = 200 + 100 + 100 = 400
    // - cacheHitRate = 2400 / 3000 = 0.8
    // - TPS = (100 + 200) / ((2000 + 2000) / 1000) = 300 / 4 = 75
    // - avgTTFT = (400 + 200) / 2 = 300ms, latestTTFT = 200ms, ttftCount = 2
    // The gateway turn is a completed turn but reports no cache breakdown of its own (its usage is
    // normalized elsewhere), so the rate stays a sample for this session.
    const stats1 = aiUsageRecordService.getAgentSessionStats('session-stats-1')
    expect(stats1).toEqual({
      invocationCount: 3,
      turnCount: 3,
      toolStepCount: 2,
      totalInputTokens: 3_000,
      totalOutputTokens: 500,
      inputMeasurementCount: 3,
      outputMeasurementCount: 3,
      usageMessageCount: 3,
      cacheCoveredMessageCount: 2,
      cacheReadMeasurementCount: 3,
      cacheWriteMeasurementCount: 3,
      cacheCoverageComplete: false,
      cacheHitRate: 0.8,
      cacheReadTokens: 2_400,
      cacheWriteTokens: 200,
      noCacheTokens: 400,
      tokensPerSecond: 75,
      measuredOutputTokens: 300,
      generationDurationMs: 4_000,
      avgTimeFirstTokenMs: 300,
      latestTimeFirstTokenMs: 200,
      ttftInvocationCount: 2
    })

    // Session 2 keeps explicit 0% cache hit rate isolated from session 1, and its one completed turn
    // reported a breakdown, so its rate is complete.
    const stats2 = aiUsageRecordService.getAgentSessionStats('session-stats-2')
    expect(stats2).toEqual({
      invocationCount: 1,
      turnCount: 1,
      toolStepCount: 0,
      totalInputTokens: 500,
      totalOutputTokens: 50,
      inputMeasurementCount: 1,
      outputMeasurementCount: 1,
      usageMessageCount: 1,
      cacheCoveredMessageCount: 1,
      cacheReadMeasurementCount: 1,
      cacheWriteMeasurementCount: 1,
      cacheCoverageComplete: true,
      cacheHitRate: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      noCacheTokens: 500,
      tokensPerSecond: 50,
      measuredOutputTokens: 50,
      generationDurationMs: 1_000,
      avgTimeFirstTokenMs: 1_000,
      latestTimeFirstTokenMs: 1_000,
      ttftInvocationCount: 1
    })
  })

  it('counts recorded usage from a paused turn and an unreported cache bucket as incomplete', () => {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-stats-3', type: 'user', name: 'Paused Workspace', path: '/tmp/ws-stats-3', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'agent-stats-3',
        type: 'pi-durable',
        name: 'Paused Agent',
        instructions: '',
        model: null,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentSessionTable)
      .values({
        id: 'session-stats-3',
        agentId: 'agent-stats-3',
        name: 'Paused Session',
        workspaceId: 'ws-stats-3',
        orderKey: 'a0'
      })
      .run()

    const root = '33333333-3333-4333-8333-333333333330'
    const completed = '33333333-3333-4333-8333-333333333331'
    const paused = '33333333-3333-4333-8333-333333333332'
    const pausedLocal = '33333333-3333-4333-8333-333333333333'
    dbh.db
      .insert(agentSessionMessageTable)
      .values([
        { id: root, sessionId: 'session-stats-3', role: 'root', parentId: null, data: {}, status: 'success' },
        { id: completed, sessionId: 'session-stats-3', role: 'assistant', parentId: root, data: {}, status: 'success' },
        // A cancelled turn that still recorded its usage: it feeds the aggregates, so it has to count
        // towards coverage as well.
        {
          id: paused,
          sessionId: 'session-stats-3',
          role: 'assistant',
          parentId: completed,
          data: {},
          status: 'paused'
        },
        {
          id: pausedLocal,
          sessionId: 'session-stats-3',
          role: 'assistant',
          parentId: paused,
          status: 'paused',
          // A non-gateway local turn keeps its usage in the message, with no cache breakdown at all.
          data: {
            localTurnUsage: {
              nativeSessionId: 'native-paused',
              model: 'claude-sonnet',
              reportedAt: 3_000,
              correlation: 'unknown',
              usage: { inputTokens: 9_000, outputTokens: 10, totalTokens: 9_010 }
            }
          }
        }
      ])
      .run()

    aiUsageRecordService.recordInvocations([
      // The completed turn reports both buckets, a read-only shape like a Qwen response.
      invocation({
        requestId: 'paused-req-1',
        context: context({ messageRef: { kind: 'agent-session', id: completed } }),
        usage: {
          inputTokens: 2_200,
          outputTokens: 45,
          totalTokens: 2_245,
          noCacheTokens: 1_100,
          cacheReadTokens: 1_100
        },
        completedAt: 1_000
      }),
      // The paused turn reports input with no cache breakdown at all.
      invocation({
        requestId: 'paused-req-2',
        context: context({ messageRef: { kind: 'agent-session', id: paused } }),
        usage: { inputTokens: 9_000, outputTokens: 10, totalTokens: 9_010 },
        completedAt: 2_000
      })
    ])

    const stats = aiUsageRecordService.getAgentSessionStats('session-stats-3')
    expect(stats.turnCount).toBe(1)
    // The completed turn, the paused turn with a usage record, and the paused local turn whose usage
    // never touches ai_usage_record.
    expect(stats.usageMessageCount).toBe(3)
    expect(stats.cacheCoveredMessageCount).toBe(0)
    expect(stats.cacheReadMeasurementCount).toBe(1)
    expect(stats.cacheWriteMeasurementCount).toBe(0)
    expect(stats.cacheCoverageComplete).toBe(false)
  })

  it('scopes getAgentSessionStats queries to session indexes without scanning all agent-session usage records', () => {
    const plans: string[][] = []
    const prepare = dbh.sqlite.prepare.bind(dbh.sqlite)
    const spy = vi.spyOn(dbh.sqlite, 'prepare').mockImplementation((source: string) => {
      const statement = prepare(source)
      const get = statement.get.bind(statement)
      statement.get = (...params: unknown[]) => {
        const rows = prepare('EXPLAIN QUERY PLAN ' + source).all(...params) as Array<{ detail: string }>
        plans.push(rows.map((row) => row.detail))
        return get(...params)
      }
      return statement
    })

    try {
      aiUsageRecordService.getAgentSessionStats('session-plan-check')
    } finally {
      spy.mockRestore()
    }

    // The session projection prepares six statements: provider usage, latest TTFT, non-gateway local
    // turns, the two session-scoped counts (completed turns and their tool steps), and the per-turn
    // cache coverage probe.
    expect(plans).toHaveLength(6)
    const [providerPlan, latestTtftPlan, localPlan, turnPlan, toolStepPlan, coveragePlan] = plans

    // Both provider queries must drive from agent_session_message (session_id=?) before probing ai_usage_record.
    for (const plan of [providerPlan, latestTtftPlan]) {
      expect(plan[0]).toMatch(/^SEARCH m USING COVERING INDEX .* \(session_id=\?\)/)
      expect(plan[1]).toMatch(
        /^SEARCH r USING INDEX ai_usage_record_message_created_idx \(message_kind=\? AND message_id=\?\)/
      )
      expect(plan.some((detail) => detail.startsWith('SCAN '))).toBe(false)
    }

    // Local turn usage query must use the partial index scoped to session_id + localTurnUsage object.
    expect(localPlan[0]).toBe('SEARCH m USING INDEX agent_session_message_session_local_turn_usage_idx (session_id=?)')
    expect(
      localPlan.some((detail) =>
        detail.includes('ai_usage_record_message_created_idx (message_kind=? AND message_id=?)')
      )
    ).toBe(true)
    expect(localPlan.some((detail) => detail.startsWith('SCAN '))).toBe(false)

    // Both counts are session-scoped too: a plan that walked every session's messages or parts would
    // make the bar's cost scale with the whole database rather than with the open session.
    for (const plan of [turnPlan, toolStepPlan]) {
      expect(plan.some((detail) => detail.includes('session_id=?'))).toBe(true)
      expect(plan.some((detail) => detail.startsWith('SCAN '))).toBe(false)
    }

    // The coverage probe walks only this session's messages and reaches usage records by message.
    expect(coveragePlan.some((detail) => detail.includes('agent_session_message_session_id_uniq (session_id=?)'))).toBe(
      true
    )
    expect(coveragePlan.some((detail) => detail.startsWith('SCAN '))).toBe(false)
  })

  it('reconciles historical exclusive-input ACP localTurnUsage rows across session stats and usage queries', () => {
    const db = dbh.db
    db.insert(agentWorkspaceTable)
      .values({
        id: 'ws-agy-legacy',
        type: 'user',
        name: 'AGY Workspace',
        path: '/tmp/ws-agy-legacy',
        orderKey: 'a0'
      })
      .run()
    db.insert(agentTable)
      .values({
        id: 'agent-agy',
        name: 'Google Antigravity',
        type: 'local',
        instructions: '',
        model: null,
        orderKey: 'a0'
      })
      .run()
    db.insert(agentSessionTable)
      .values({
        id: 'session-agy-legacy',
        agentId: 'agent-agy',
        name: 'Legacy AGY',
        workspaceId: 'ws-agy-legacy',
        orderKey: 'a0'
      })
      .run()

    const root = '33333333-3333-4333-8333-333333333330'
    const msg1 = '33333333-3333-4333-8333-333333333331'
    const msg2 = '33333333-3333-4333-8333-333333333332'
    db.insert(agentSessionMessageTable)
      .values([
        { id: root, sessionId: 'session-agy-legacy', role: 'root', parentId: null, data: {}, status: 'success' },
        {
          id: msg1,
          sessionId: 'session-agy-legacy',
          role: 'assistant',
          parentId: root,
          status: 'success',
          data: {
            // Historical AGY row where inputTokens < cacheReadTokens clamped noCacheTokens to 0.
            localTurnUsage: {
              nativeSessionId: 'native-agy-1',
              model: 'gemini-4-neon',
              reportedAt: 5_000,
              correlation: 'unknown',
              usage: {
                inputTokens: 99_125,
                outputTokens: 10_441,
                totalTokens: 991_777,
                noCacheTokens: 0,
                cacheReadTokens: 882_211,
                cacheWriteTokens: 0,
                reasoningTokens: 5_426
              }
            }
          }
        },
        {
          id: msg2,
          sessionId: 'session-agy-legacy',
          role: 'assistant',
          parentId: msg1,
          status: 'success',
          data: {
            // Historical AGY row where inputTokens >= cacheReadTokens stored miscomputed noCacheTokens.
            localTurnUsage: {
              nativeSessionId: 'native-agy-1',
              model: 'gemini-4-neon',
              reportedAt: 6_000,
              correlation: 'unknown',
              usage: {
                inputTokens: 27_344,
                outputTokens: 1_045,
                totalTokens: 51_295,
                noCacheTokens: 4_438,
                cacheReadTokens: 22_906,
                cacheWriteTokens: 0,
                reasoningTokens: 783
              }
            }
          }
        }
      ])
      .run()

    const expectedNoCache = 99_125 + 27_344
    const expectedCacheRead = 882_211 + 22_906
    const expectedInput = expectedNoCache + expectedCacheRead

    const stats = aiUsageRecordService.getAgentSessionStats('session-agy-legacy')
    expect(stats.invocationCount).toBe(2)
    expect(stats.noCacheTokens).toBe(expectedNoCache)
    expect(stats.cacheReadTokens).toBe(expectedCacheRead)
    expect(stats.cacheWriteTokens).toBe(0)
    expect(stats.cacheHitRate).toBeCloseTo(expectedCacheRead / expectedInput, 10)

    const localSummary = aiUsageRecordService.localUsageSummary({ from: 0, to: 10_000 })
    expect(localSummary.totals).toMatchObject({
      inputTokens: expectedInput,
      noCacheTokens: expectedNoCache,
      cacheReadTokens: expectedCacheRead,
      outputTokens: 10_441 + 1_045,
      totalTokens: 991_777 + 51_295
    })

    const localEntries = aiUsageRecordService.listLocalUsage({
      from: 0,
      to: 10_000,
      scope: 'turn',
      limit: 10
    })
    expect(localEntries.items.map((item) => item.summary?.usage)).toEqual([
      expect.objectContaining({ inputTokens: 50_250, noCacheTokens: 27_344, cacheReadTokens: 22_906 }),
      expect.objectContaining({ inputTokens: 981_336, noCacheTokens: 99_125, cacheReadTokens: 882_211 })
    ])

    const unifiedEntries = aiUsageRecordService.list({
      scope: 'local-agent',
      from: 0,
      to: 10_000,
      limit: 10,
      sortBy: 'createdAt',
      sortOrder: 'desc'
    })
    expect(
      unifiedEntries.items.map((item) => ({
        inputTokens: item.inputTokens,
        noCacheTokens: item.noCacheTokens,
        cacheReadTokens: item.cacheReadTokens
      }))
    ).toEqual([
      { inputTokens: 50_250, noCacheTokens: 27_344, cacheReadTokens: 22_906 },
      { inputTokens: 981_336, noCacheTokens: 99_125, cacheReadTokens: 882_211 }
    ])
  })
})
