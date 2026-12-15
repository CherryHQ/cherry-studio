import type { LanguageModelV3StreamPart } from '@ai-sdk/provider'
import { seedSessionRoot, setupTestDatabase, withRoot } from '@test-helpers/db'
import type { LanguageModelMiddleware } from 'ai'
import { eq } from 'drizzle-orm'
import { omit } from 'es-toolkit'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { aiUsageRecordHandlers } from '@data/api/handlers/aiUsageRecords'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { assistantTable } from '@data/db/schemas/assistant'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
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
import { ENDPOINT_TYPE, type EndpointType, type RuntimeModelPricing } from '@shared/data/types/model'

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

  describe('historical cost recalculation', () => {
    const api = aiUsageRecordHandlers['/ai-usage-records/cost-recalculation']
    const rows = () => dbh.db.select().from(aiUsageRecordTable).orderBy(aiUsageRecordTable.requestId).all()
    const rate = (perMillionTokens: number | null) => ({ perMillionTokens, currency: 'USD' as const })
    const prices = { input: rate(10), output: rate(20) }
    const usage = { inputTokens: 120, outputTokens: 40, totalTokens: 160 }
    const base = {
      requestId: 'original',
      recordKind: 'invocation',
      requestCount: 1,
      providerId: 'provider-1',
      modelId: 'model-1',
      modality: 'language',
      apiKeyAttribution: 'unknown',
      ...usage,
      createdAt: 1000
    } as const

    function provider(providerId = 'provider-1') {
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId,
          name: providerId,
          orderKey: providerId,
          isEnabled: false,
          apiKeys: [{ id: 'key-1', key: 'fixture-key', isEnabled: true }],
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: {
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://billing.test/v1' },
            [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT]: { baseUrl: 'https://billing.test/google' }
          }
        })
        .run()
    }

    function model(
      modelId = 'model-1',
      pricing: RuntimeModelPricing | null = prices,
      providerId = 'provider-1',
      endpoint: EndpointType = ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    ) {
      dbh.db
        .insert(userModelTable)
        .values({
          id: `${providerId}::${modelId}`,
          modelId,
          providerId,
          name: modelId,
          orderKey: modelId,
          isEnabled: false,
          capabilities: [],
          supportsStreaming: true,
          pricing,
          endpointTypes: [endpoint]
        })
        .run()
    }

    beforeEach(() => provider())

    it('previews without writing and updates old costs, totals and timeline only after confirmation', async () => {
      aiUsageRecordService.recordInvocation(invocation({ context: context({ pricingSnapshot: null }), usage }))
      model()
      const before = rows()
      expect(before[0].cost).toBeNull()
      notifyDataApiDataChangeMock.mockClear()
      const query = { from: 1, to: 2000, metric: 'cost', currency: 'USD', groupBy: 'model', limit: 10 } as const
      expect(aiUsageRecordService.stats(query).totals.unpricedRequestCount).toBe(1)
      for (const [factor, amount] of [
        [1, 0.002],
        [2, 0.004],
        [0, 0]
      ] as const) {
        dbh.db
          .update(userModelTable)
          .set({ pricing: { input: rate(10 * factor), output: rate(20 * factor) } })
          .run()
        const original = rows()
        await expect(api.GET({})).resolves.toEqual({ affectedCount: 1 })
        expect(rows()).toEqual(original)
        expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
        await expect(api.POST({})).resolves.toEqual({ status: 200, data: { affectedCount: 1 } })
        expect(rows()[0]).toMatchObject({
          cost: expect.closeTo(amount, 12),
          costCurrency: 'USD',
          costSource: 'computed',
          pricingSnapshot: { capturedAt: '1970-01-01T00:00:01.000Z', inputPerMillionTokens: 10 * factor }
        })
        expect(aiUsageRecordService.stats(query).totals).toMatchObject({
          totalCost: expect.closeTo(amount, 12),
          unpricedRequestCount: 0
        })
        expect(aiUsageRecordService.timeline(query).buckets[0].totalCost).toBeCloseTo(amount, 12)
        expect(notifyDataApiDataChangeMock).toHaveBeenCalledExactlyOnceWith([
          { endpoint: '/ai-usage-records', kind: 'membership' },
          { endpoint: '/ai-usage-records/stats' },
          { endpoint: '/ai-usage-records/timeline' }
        ])
        notifyDataApiDataChangeMock.mockClear()
        const changes = dbh.sqlite.prepare('select total_changes()').pluck()
        const committed = changes.get()
        await expect(api.GET({})).resolves.toEqual({ affectedCount: 0 })
        await expect(api.POST({})).resolves.toEqual({ status: 200, data: { affectedCount: 0 } })
        expect(changes.get()).toBe(committed)
        expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
      }
    })

    it('uses capture time when billing is added later and rechecks rates after preview', async () => {
      model()
      const capturedAt = '2025-01-02T01:00:00.000Z'
      dbh.db
        .insert(aiUsageRecordTable)
        .values({
          ...base,
          createdAt: Date.parse('2025-01-02T12:00:00Z'),
          pricingSnapshot: { currency: 'USD', capturedAt }
        })
        .run()
      await expect(api.GET({})).resolves.toEqual({ affectedCount: 1 })
      dbh.db
        .update(userProviderTable)
        .set({
          providerSettings: {
            billing: {
              scheduleEnabled: true,
              defaultMultiplier: 1,
              timeZone: 'UTC',
              periods: [
                { id: 'night', name: 'Night', start: '00:00', end: '06:00', mode: 'multiplier', multiplier: 0.5 }
              ]
            }
          }
        })
        .run()
      await expect(api.POST({})).resolves.toMatchObject({ data: { affectedCount: 1 } })
      expect(rows()[0]).toMatchObject({
        cost: 0.001,
        pricingSnapshot: { capturedAt, billing: { pricedAt: capturedAt, periodId: 'night' } }
      })
      await expect(api.GET({})).resolves.toEqual({ affectedCount: 0 })
    })

    it('counts currency and breakdown changes but ignores snapshot metadata alone', async () => {
      model()
      const priced = {
        ...base,
        cost: 0.002,
        costSource: 'computed',
        costCurrency: 'USD',
        costBreakdown: { input: 0.0012, output: 0.0008 }
      } as const
      dbh.db
        .insert(aiUsageRecordTable)
        .values([
          { ...priced, requestId: 'currency', costCurrency: 'CNY' },
          { ...priced, requestId: 'breakdown', costBreakdown: { input: 0.002 } },
          { ...priced, requestId: 'unchanged' }
        ])
        .run()
      const unchanged = rows()[2]
      await expect(api.GET({})).resolves.toEqual({ affectedCount: 2 })
      await expect(api.POST({})).resolves.toMatchObject({ data: { affectedCount: 2 } })
      expect(rows()[2]).toEqual(unchanged)
      expect(rows().map((row) => row.costCurrency)).toEqual(['USD', 'USD', 'USD'])
      expect(rows().map((row) => row.costBreakdown)).toEqual(Array(3).fill(priced.costBreakdown))
    })

    it('preserves message projections, ownership, credentials, quantities and historical quota without budget events', async () => {
      model()
      dbh.db
        .insert(agentTable)
        .values({ id: 'agent', type: 'claude-code', name: 'Agent', instructions: 'test', orderKey: 'a0' })
        .run()
      dbh.db
        .insert(agentWorkspaceTable)
        .values({ id: 'workspace', name: 'Workspace', path: '/tmp/workspace', type: 'user', orderKey: 'a0' })
        .run()
      dbh.db
        .insert(agentSessionTable)
        .values({ id: 'session', name: 'Session', workspaceId: 'workspace', orderKey: 'a0' })
        .run()
      dbh.db
        .insert(agentSessionMessageTable)
        .values({
          id: 'reply',
          sessionId: 'session',
          parentId: seedSessionRoot(dbh.db, 'session'),
          role: 'assistant',
          data: {},
          status: 'success',
          stats: { totalTokens: 160 }
        })
        .run()
      aiUsageRecordService.recordInvocation(invocation({ usage }))
      dbh.db
        .insert(aiUsageRecordTable)
        .values({
          ...base,
          messageKind: 'agent-session',
          messageId: 'reply',
          pricingSnapshot: { currency: 'USD', capturedAt: '2025-01-01T00:00:00.000Z', isFreeQuota: true }
        })
        .run()
      const unrelated = () =>
        [
          messageTable,
          agentSessionMessageTable,
          agentSessionTable,
          agentTable,
          assistantTable,
          topicTable,
          userProviderTable,
          userModelTable
        ].map((table) => dbh.db.select().from(table).all())
      const before = unrelated()
      const facts = () =>
        rows().map((row) => omit(row, ['cost', 'costCurrency', 'costSource', 'costBreakdown', 'pricingSnapshot']))
      const original = facts()
      const recorded = vi.fn()
      const subscription = aiUsageRecordService.onInvocationsRecorded(recorded)
      try {
        await expect(api.POST({})).resolves.toMatchObject({ data: { affectedCount: 2 } })
        expect(recorded).not.toHaveBeenCalled()
        expect(facts()).toEqual(original)
        expect(unrelated()).toEqual(before)
        expect(rows()[0].pricingSnapshot?.isFreeQuota).toBe(true)
      } finally {
        subscription.dispose()
      }
    })

    it('preserves ambiguous aggregate IDs and requires the effective Google endpoint for fallback', async () => {
      provider('other')
      model()
      model('model-1', { input: rate(20), output: rate(40) }, 'other')
      model('raw::model-1', { input: rate(30), output: rate(60) })
      model('models/foo')
      model('models/gemini-2.5-pro', prices, 'provider-1', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
      const legacy = { ...base, recordKind: 'legacy-aggregate', messageKind: 'chat', messageId } as const
      const ids = ['model-1', 'raw::model-1', 'foo', 'gemini-2.5-pro']
      dbh.db
        .insert(aiUsageRecordTable)
        .values([
          { ...legacy, modelId: 'provider-1::model-1', requestId: 'provider-1::model-1' },
          { ...legacy, modelId: 'other::model-1', requestId: 'other::model-1' },
          { ...base, modelId: 'provider-1::model-1', requestId: 'literal' },
          ...ids.map((modelId) => ({ ...base, modelId, requestId: modelId })),
          { ...base, providerId: 'other', requestId: 'other' }
        ])
        .run()
      await expect(api.POST({})).resolves.toMatchObject({ data: { affectedCount: 4 } })
      expect(Object.fromEntries(rows().map((row) => [row.requestId, row.cost]))).toEqual({
        'model-1': 0.002,
        'provider-1::model-1': null,
        'raw::model-1': 0.006,
        'other::model-1': null,
        literal: null,
        foo: null,
        'gemini-2.5-pro': 0.002,
        other: 0.004
      })
    })

    it('keeps the original cost after deleting a literal provider-prefixed model', async () => {
      provider('p')
      model('p::foo', { input: rate(30), output: rate(60) }, 'p')
      model('foo', prices, 'p')
      dbh.db
        .insert(aiUsageRecordTable)
        .values({ ...base, providerId: 'p', modelId: 'p::foo' })
        .run()
      await api.POST({})
      const before = rows()
      expect(before[0].cost).toBe(0.006)
      dbh.db.delete(userModelTable).where(eq(userModelTable.id, 'p::p::foo')).run()
      notifyDataApiDataChangeMock.mockClear()

      const preview = await api.GET({})
      const result = await api.POST({})
      expect({ preview, result, cost: rows()[0].cost }).toMatchObject({
        preview: { affectedCount: 0 },
        result: { data: { affectedCount: 0 } },
        cost: 0.006
      })
      expect(rows()).toEqual(before)
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    })

    it('preserves a migrated aggregate after deleting its literal provider-prefixed model', async () => {
      provider('p')
      model('p::foo', { input: rate(30), output: rate(60) }, 'p')
      model('foo', prices, 'p')
      const messageSnapshot = {
        id: 'assistant-1',
        name: 'Assistant',
        emoji: '🍒',
        model: { id: 'p::foo', name: 'p::foo', provider: 'p' }
      }
      dbh.db
        .update(messageTable)
        .set({ modelId: messageSnapshot.model.id, messageSnapshot })
        .where(eq(messageTable.id, messageId))
        .run()
      aiUsageRecordService.recordLegacyAggregatesTx(dbh.db, [
        {
          requestId: `legacy:chat:${messageId}`,
          requestCount: 1,
          messageRef: { kind: 'chat', id: messageId },
          providerId: messageSnapshot.model.provider,
          modelId: messageSnapshot.model.id,
          modelName: messageSnapshot.model.name,
          usage,
          createdAt: 1000
        }
      ])
      await api.POST({})
      const before = rows()
      expect(before[0].cost).toBe(0.006)
      dbh.db.delete(userModelTable).where(eq(userModelTable.id, 'p::p::foo')).run()
      notifyDataApiDataChangeMock.mockClear()

      const preview = await api.GET({})
      const result = await api.POST({})
      expect({ preview, result, cost: rows()[0].cost }).toMatchObject({
        preview: { affectedCount: 0 },
        result: { data: { affectedCount: 0 } },
        cost: 0.006
      })
      expect(rows()).toEqual(before)
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    })

    it('respects embedding endpoint priority only for Google fallback', async () => {
      model('models/foo')
      dbh.db
        .update(userModelTable)
        .set({
          endpointTypes: [ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT, ENDPOINT_TYPE.OPENAI_EMBEDDINGS]
        })
        .where(eq(userModelTable.id, 'provider-1::models/foo'))
        .run()
      model('models/bar', prices, 'provider-1', ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT)
      const embedding = { ...base, modality: 'embedding', outputTokens: null, totalTokens: 120 } as const
      dbh.db
        .insert(aiUsageRecordTable)
        .values([
          { ...embedding, modelId: 'foo', requestId: 'mixed' },
          { ...base, modelId: 'foo', requestId: 'language' },
          { ...embedding, modelId: 'models/foo', requestId: 'exact' },
          { ...embedding, modelId: 'bar', requestId: 'google' }
        ])
        .run()
      const before = rows()
      const preview = await api.GET({})
      expect(rows()).toEqual(before)
      const result = await api.POST({})
      const after = rows()
      expect
        .soft({ preview, result })
        .toMatchObject({ preview: { affectedCount: 3 }, result: { data: { affectedCount: 3 } } })
      expect
        .soft(after.find((row) => row.requestId === 'mixed'))
        .toEqual(before.find((row) => row.requestId === 'mixed'))
      expect(Object.fromEntries(after.map((row) => [row.requestId, row.cost]))).toEqual({
        mixed: null,
        language: 0.002,
        exact: 0.0012,
        google: 0.0012
      })
    })

    it('prices cache buckets, tier boundaries, embeddings, images and flat aggregates once per physical record', async () => {
      model()
      model('cache', { ...prices, cacheRead: rate(2), cacheWrite: rate(4) })
      model('tier', { ...prices, inputTokenTiers: [{ minInputTokens: 120, input: rate(20), output: rate(40) }] })
      model('embedding', { input: rate(10), output: rate(null) })
      model('image', { ...prices, perImage: { price: 0.04, unit: 'image' } })
      dbh.db
        .insert(aiUsageRecordTable)
        .values([
          {
            ...base,
            requestId: 'cache',
            modelId: 'cache',
            inputTokens: 100,
            outputTokens: 5,
            totalTokens: 105,
            cacheReadTokens: 20,
            cacheWriteTokens: 10
          },
          { ...base, requestId: 'tier', modelId: 'tier' },
          {
            ...base,
            requestId: 'embedding',
            modelId: 'embedding',
            modality: 'embedding',
            outputTokens: null,
            totalTokens: 120
          },
          { ...base, requestId: 'image', modelId: 'image', modality: 'image', imageCount: 3 },
          {
            ...base,
            requestId: 'legacy',
            recordKind: 'legacy-aggregate',
            messageKind: 'chat',
            messageId,
            requestCount: 3
          }
        ])
        .run()
      await expect(api.GET({})).resolves.toEqual({ affectedCount: 5 })
      await api.POST({})
      expect(rows().map((row) => row.cost)).toEqual([expect.closeTo(0.00088, 12), 0.0012, 0.12, 0.002, 0.004])
    })

    it('leaves provider charges, unresolved pricing, incomplete tiers and unsupported usage intact', async () => {
      model()
      provider('local-agent:test')
      model('model-1', prices, 'local-agent:test')
      model('missing', null)
      model('currency', { input: { perMillionTokens: 10 }, output: { perMillionTokens: 20 } })
      model('mixed', { ...prices, output: { ...rate(20), currency: 'CNY' } })
      model('partial', { ...prices, output: rate(null) })
      model('pixel', { ...prices, perImage: { price: 1, unit: 'pixel' } })
      model('tier', { ...prices, inputTokenTiers: [{ minInputTokens: 120, ...prices }] })
      const old = {
        ...base,
        cost: 1,
        costCurrency: 'USD',
        costSource: 'computed',
        costBreakdown: { input: 1 }
      } as const
      const legacy = {
        ...old,
        recordKind: 'legacy-aggregate',
        messageKind: 'chat',
        messageId,
        requestCount: 3
      } as const
      dbh.db
        .insert(aiUsageRecordTable)
        .values([
          ...['deleted', 'missing', 'currency', 'mixed', 'partial'].map((modelId) => ({
            ...old,
            modelId,
            requestId: modelId
          })),
          { ...old, requestId: 'paid', costSource: 'provider' },
          { ...old, requestId: 'free', costSource: 'provider', cost: 0, costBreakdown: null },
          { ...old, requestId: 'provider', providerId: 'gone' },
          { ...old, requestId: 'local', providerId: 'local-agent:test' },
          { ...old, requestId: 'pixel', modelId: 'pixel', modality: 'image', imageCount: 3 },
          { ...old, requestId: 'rerank', modality: 'rerank' },
          { ...old, requestId: 'input', modelId: 'tier', inputTokens: null },
          { ...legacy, requestId: 'aggregate', modelId: 'tier' },
          { ...legacy, requestId: 'unknown', modelId: null, providerId: null }
        ])
        .run()
      const before = rows()
      await expect(api.GET({})).resolves.toEqual({ affectedCount: 0 })
      await expect(api.POST({})).resolves.toMatchObject({ data: { affectedCount: 0 } })
      expect(rows()).toEqual(before)
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    })

    it('rolls back the first cost when a later update fails and publishes nothing', async () => {
      model()
      dbh.db
        .insert(aiUsageRecordTable)
        .values([base, { ...base, requestId: 'second' }])
        .run()
      dbh.sqlite.exec(`CREATE TEMP TRIGGER reject_second BEFORE UPDATE OF cost ON ai_usage_record
        WHEN EXISTS (SELECT 1 FROM ai_usage_record WHERE cost IS NOT NULL)
        BEGIN SELECT RAISE(ABORT, 'second update failed'); END`)
      try {
        await expect(api.POST({})).rejects.toThrow('second update failed')
        expect(rows().map((row) => row.cost)).toEqual([null, null])
        expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
      } finally {
        dbh.sqlite.exec('DROP TRIGGER reject_second')
      }
    })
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
})
