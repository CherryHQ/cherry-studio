import '@data/services/ProviderRegistryService'
import { resolve } from 'node:path'

import { setupTestDatabase, withRoot } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { tool, type UIMessageChunk } from 'ai'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as z from 'zod'

import { application } from '@application'
import { aiUsageRecordHandlers } from '@data/api/handlers/aiUsageRecords'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { messageTable } from '@data/db/schemas/message'
import { topicTable } from '@data/db/schemas/topic'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { ENDPOINT_TYPE, type EndpointType, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { ProviderBilling } from '@shared/data/types/providerBilling'

import { AiService } from '../AiService'
import type * as CustomFetchModule from '../utils/customFetch'

const { transport } = vi.hoisted(() => ({ transport: vi.fn<typeof fetch>() }))
vi.mock('../utils/customFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof CustomFetchModule>()),
  customFetch: transport
}))

const billing: ProviderBilling = {
  defaultMultiplier: 2,
  scheduleEnabled: true,
  timeZone: '+08:00',
  periods: [{ id: 'night', name: '22:00–06:00', start: '22:00', end: '06:00', mode: 'multiplier', multiplier: 0.5 }]
}
const pricing = {
  input: { perMillionTokens: 2, currency: 'USD' as const },
  output: { perMillionTokens: 6, currency: 'USD' as const }
}
const request = {
  uniqueModelId: 'billing-group::model' as const,
  conversation: { id: 'billing-test' },
  contextOwner: 'caller' as const,
  apiKeyOverride: 'test-only-key',
  prompt: 'Return ok',
  requestOptions: { maxRetries: 0 }
}

function completion(
  usage: Record<string, unknown> = { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 }
) {
  return Response.json({
    id: 'billing-completion',
    object: 'chat.completion',
    created: 1,
    model: 'model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage
  })
}

function cacheCompletion(usage: Record<string, unknown>, mode: 'generate' | 'stream') {
  if (mode === 'generate') return completion(usage)
  const chunks = [
    { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage }
  ]
  return new Response(
    chunks
      .map(
        (chunk) =>
          `data: ${JSON.stringify({ id: 'cache-test', object: 'chat.completion.chunk', created: 1, model: 'model', ...chunk })}\n\n`
      )
      .join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } }
  )
}

function anthropicCompletion(model: string, usage: Record<string, unknown>, mode: 'generate' | 'stream') {
  const message = {
    id: 'msg_fixture',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage
  }
  if (mode === 'generate') return Response.json(message)
  const events = [
    {
      type: 'message_start',
      message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 0 } }
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: usage.output_tokens } },
    { type: 'message_stop' }
  ]
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' }
  })
}

describe('provider billing through AiService and the real SDK', () => {
  const dbh = setupTestDatabase()
  beforeEach(() => {
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, filename) =>
      key === 'feature.provider_registry.data'
        ? resolve('packages/provider-registry/data', filename ?? '')
        : key === 'app.root'
          ? resolve(filename ?? '')
          : getPath(key, filename)
    )
    transport.mockReset()
    MockMainPreferenceServiceUtils.resetMocks()
    BaseService.resetInstances()
    vi.useFakeTimers({ toFake: ['Date'] })
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'billing-group',
        name: 'Billing group',
        orderKey: 'a0',
        isEnabled: true,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://billing.test/v1' } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerSettings: { billing }
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'billing-group::model',
        providerId: 'billing-group',
        modelId: 'model',
        name: 'Model',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
        supportsStreaming: true,
        isEnabled: true,
        pricing,
        orderKey: 'a0'
      })
      .run()
  })
  afterEach(() => {
    MockApplicationUtils.resetServices()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each(['generate', 'stream'] as const)(
    'retains nested cache accounting through %s, journal analytics and projections',
    async (mode) => {
      vi.setSystemTime(new Date('2026-11-16T12:00:00Z'))
      providerService.update('billing-group', {
        providerSettings: { billing: { defaultMultiplier: 1, scheduleEnabled: false, timeZone: 'UTC', periods: [] } }
      })
      dbh.db
        .update(userModelTable)
        .set({
          pricing: {
            ...pricing,
            cacheRead: { perMillionTokens: 0.2, currency: 'USD' },
            cacheWrite: { perMillionTokens: 2.5, currency: 'USD' }
          }
        })
        .where(eq(userModelTable.id, request.uniqueModelId))
        .run()
      const messageId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      const messageTiming = { timeFirstTokenMs: 300, timeCompletionMs: 900, timeThinkingMs: 200 }
      dbh.db.insert(topicTable).values({ id: 'cache-topic', orderKey: 'a0' }).run()
      dbh.db
        .insert(messageTable)
        .values(
          withRoot('cache-topic', [
            {
              id: messageId,
              topicId: 'cache-topic',
              parentId: null,
              role: 'assistant',
              data: { parts: [] },
              status: 'success',
              stats: messageTiming,
              createdAt: Date.now(),
              updatedAt: Date.now()
            }
          ])
        )
        .run()
      const service = new (AiService as unknown as new () => AiService)()
      const writeDetails = mode === 'stream' ? { cache_write_tokens: 155712 } : { cache_creation_input_tokens: 155712 }
      for (const details of [writeDetails, { cache_read_tokens: 155712 }]) {
        transport.mockImplementationOnce(async () =>
          cacheCompletion(
            {
              prompt_tokens: 155720,
              completion_tokens: 20,
              total_tokens: 155740,
              prompt_tokens_details: details
            },
            mode
          )
        )
        if (mode === 'generate') {
          expect((await service.generateText(request)).text).toBe('ok')
        } else {
          const result = await service.streamText({
            ...request,
            messageId,
            trigger: 'submit-message',
            conversation: { id: 'cache-topic', topicId: 'cache-topic' },
            messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: 'Return ok' }] }],
            requestOptions: { maxRetries: 0, signal: new AbortController().signal }
          })
          if (result.kind !== 'chunks') throw new Error('Expected provider chunks')
          const chunks: UIMessageChunk[] = []
          for await (const chunk of result.stream) chunks.push(chunk)
          expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'ok' }))
        }
      }

      const rows = dbh.db.select().from(aiUsageRecordTable).all()
      expect(rows).toHaveLength(2)
      expect(rows[0]).toMatchObject({
        noCacheTokens: 8,
        cacheReadTokens: null,
        cacheWriteTokens: 155712,
        cost: expect.closeTo(0.389416, 12),
        costCurrency: 'USD',
        costSource: 'computed',
        costBreakdown: { input: 0.000016, cacheWrite: 0.38928, output: 0.00012 },
        pricingSnapshot: {
          inputPerMillionTokens: 2,
          cacheReadPerMillionTokens: 0.2,
          cacheWritePerMillionTokens: 2.5,
          outputPerMillionTokens: 6,
          billing: { multiplier: 1 }
        }
      })
      expect(rows[1]).toMatchObject({
        noCacheTokens: 8,
        cacheReadTokens: 155712,
        cacheWriteTokens: null,
        cost: expect.closeTo(0.0312784, 12),
        costCurrency: 'USD',
        costSource: 'computed',
        costBreakdown: { input: 0.000016, cacheRead: expect.closeTo(0.0311424, 12), output: 0.00012 }
      })
      const query = {
        from: Date.now() - 1000,
        to: Date.now() + 1000,
        metric: 'cost',
        currency: 'USD',
        groupBy: 'provider',
        limit: 10
      } as const
      const statsResult = await aiUsageRecordHandlers['/ai-usage-records/stats'].GET({ query })
      const stats = 'data' in statsResult ? statsResult.data : statsResult
      expect(stats.totals).toMatchObject({
        requestCount: 2,
        totalNoCacheTokens: 16,
        totalCacheReadTokens: 155712,
        totalCacheWriteTokens: 155712,
        totalCost: expect.closeTo(0.4206944, 12)
      })
      const timelineResult = await aiUsageRecordHandlers['/ai-usage-records/timeline'].GET({ query })
      const timeline = 'data' in timelineResult ? timelineResult.data : timelineResult
      expect(timeline.buckets).toHaveLength(1)
      expect(timeline.buckets[0]).toMatchObject({
        totalCost: expect.closeTo(0.4206944, 12),
        totalCacheReadTokens: 155712,
        totalCacheWriteTokens: 155712
      })
      if (mode === 'stream') {
        expect(rows.map((row) => [row.messageKind, row.messageId])).toEqual([
          ['chat', messageId],
          ['chat', messageId]
        ])
        const message = dbh.db.select().from(messageTable).where(eq(messageTable.id, messageId)).get()
        expect(message?.stats).toMatchObject({
          ...messageTiming,
          inputTokens: 311440,
          outputTokens: 40,
          totalTokens: 311480,
          requestCount: 2,
          inputTokenDetails: { noCacheTokens: 16, cacheReadTokens: 155712, cacheWriteTokens: 155712 },
          costs: [
            {
              currency: 'USD',
              amount: expect.closeTo(0.4206944, 12),
              computedRequestCount: 2,
              providerReportedRequestCount: 0
            }
          ]
        })
      }

      aiUsageRecordService.recordInvocation({
        requestId: rows[0].requestId,
        context: createAiUsageCaptureContext({
          providerId: 'billing-group',
          modelId: 'model',
          pricingSnapshot: rows[0].pricingSnapshot
        }),
        modality: 'language',
        usage: { inputTokens: 155720, noCacheTokens: 155720, cacheWriteTokens: 0, outputTokens: 20 },
        completedAt: Date.now()
      })
      expect(dbh.db.select().from(aiUsageRecordTable).all()).toEqual(rows)
    }
  )

  it.each(['generate', 'stream'] as const)(
    'distinguishes omitted cache details from explicit zero cached_tokens through %s',
    async (mode) => {
      vi.setSystemTime(new Date('2026-11-16T12:00:00Z'))
      providerService.update('billing-group', {
        providerSettings: { billing: { defaultMultiplier: 1, scheduleEnabled: false, timeZone: 'UTC', periods: [] } }
      })
      const service = new (AiService as unknown as new () => AiService)()
      const runCall = async (usage: Record<string, unknown>) => {
        transport.mockImplementationOnce(async () => cacheCompletion(usage, mode))
        if (mode === 'generate') {
          expect((await service.generateText(request)).text).toBe('ok')
          return
        }
        const result = await service.streamText({
          ...request,
          trigger: 'submit-message',
          conversation: { id: 'missing-cache-topic', topicId: 'missing-cache-topic' },
          messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: 'Return ok' }] }],
          requestOptions: { maxRetries: 0, signal: new AbortController().signal }
        })
        if (result.kind !== 'chunks') throw new Error('Expected provider chunks')
        const chunks: UIMessageChunk[] = []
        for await (const chunk of result.stream) chunks.push(chunk)
        expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'ok' }))
      }

      await runCall({ prompt_tokens: 100, completion_tokens: 10 })
      const afterMissing = dbh.db.select().from(aiUsageRecordTable).all()
      expect(afterMissing).toHaveLength(1)
      expect(afterMissing[0]).toMatchObject({
        inputTokens: 100,
        noCacheTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        cost: expect.closeTo(0.00026, 12),
        costCurrency: 'USD',
        costSource: 'computed'
      })
      const missingRates = aiUsageRecordService.cacheRates({ groupLimit: 8, limitPerGroup: 10 })
      expect(missingRates.groups).toHaveLength(1)
      expect(missingRates.groups[0]).toMatchObject({
        requestCount: 1,
        availableRequestCount: 0,
        zeroHitRequestCount: 0,
        averageHitRate: null,
        averageHitRateExcludingZeroHit: null,
        requests: [
          expect.objectContaining({ inputTokens: 100, noCacheTokens: null, cacheReadTokens: null, hitRate: null })
        ]
      })

      vi.setSystemTime(new Date('2026-11-16T12:00:01Z'))
      await runCall({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } })
      const afterZero = dbh.db.select().from(aiUsageRecordTable).all()
      expect(afterZero).toHaveLength(2)
      expect(afterZero[1]).toMatchObject({
        inputTokens: 100,
        noCacheTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: null
      })
      const combinedRates = aiUsageRecordService.cacheRates({ groupLimit: 8, limitPerGroup: 10 })
      expect(combinedRates.groups).toHaveLength(1)
      expect(combinedRates.groups[0]).toMatchObject({
        requestCount: 2,
        availableRequestCount: 1,
        zeroHitRequestCount: 1,
        averageHitRate: 0,
        averageHitRateExcludingZeroHit: null,
        requests: [
          expect.objectContaining({ inputTokens: 100, noCacheTokens: 100, cacheReadTokens: 0, hitRate: 0 }),
          expect.objectContaining({ inputTokens: 100, noCacheTokens: null, cacheReadTokens: null, hitRate: null })
        ]
      })
    }
  )

  it.each(['generate', 'stream'] as const)(
    'drops contradictory compatible cached_tokens > prompt_tokens without corrupting billing or analytics (%s)',
    async (mode) => {
      vi.setSystemTime(new Date('2026-11-16T12:00:00Z'))
      providerService.update('billing-group', {
        providerSettings: { billing: { defaultMultiplier: 1, scheduleEnabled: false, timeZone: 'UTC', periods: [] } }
      })
      const service = new (AiService as unknown as new () => AiService)()
      transport.mockImplementationOnce(async () =>
        cacheCompletion(
          { prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 120 } },
          mode
        )
      )
      if (mode === 'generate') {
        expect((await service.generateText(request)).text).toBe('ok')
      } else {
        const result = await service.streamText({
          ...request,
          trigger: 'submit-message',
          conversation: { id: 'contradictory-cache-topic', topicId: 'contradictory-cache-topic' },
          messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: 'Return ok' }] }],
          requestOptions: { maxRetries: 0, signal: new AbortController().signal }
        })
        if (result.kind !== 'chunks') throw new Error('Expected provider chunks')
        const chunks: UIMessageChunk[] = []
        for await (const chunk of result.stream) chunks.push(chunk)
        expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'ok' }))
      }

      const rows = dbh.db.select().from(aiUsageRecordTable).all()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        inputTokens: 100,
        noCacheTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        cost: expect.closeTo(0.00026, 12),
        costCurrency: 'USD',
        costSource: 'computed'
      })
      const rates = aiUsageRecordService.cacheRates({ groupLimit: 8, limitPerGroup: 10 })
      expect(rates.groups[0]).toMatchObject({
        requestCount: 1,
        availableRequestCount: 0,
        zeroHitRequestCount: 0,
        averageHitRate: null,
        requests: [
          expect.objectContaining({ inputTokens: 100, noCacheTokens: null, cacheReadTokens: null, hitRate: null })
        ]
      })
      const statsResult = await aiUsageRecordHandlers['/ai-usage-records/stats'].GET({
        query: {
          from: Date.now() - 1000,
          to: Date.now() + 1000,
          metric: 'cost',
          currency: 'USD',
          groupBy: 'provider',
          limit: 10
        }
      })
      const stats = 'data' in statsResult ? statsResult.data : statsResult
      expect(stats.totals.totalCacheReadTokens).toBe(0)
    }
  )

  it.each(['generate', 'stream'] as const)(
    'normalizes DMXAPI gpt-4o omitted cache details while preserving explicit zero (%s)',
    async (mode) => {
      vi.setSystemTime(new Date('2026-11-16T12:00:00Z'))
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'dmxapi-cache',
          presetProviderId: 'dmxapi',
          name: 'DMXAPI Cache',
          orderKey: 'a2',
          isEnabled: true,
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://www.dmxapi.cn/v1' } },
          providerSettings: { billing: { defaultMultiplier: 1, scheduleEnabled: false, timeZone: 'UTC', periods: [] } }
        })
        .run()
      const uniqueModelId = 'dmxapi-cache::gpt-4o' as const
      dbh.db
        .insert(userModelTable)
        .values({
          id: uniqueModelId,
          providerId: 'dmxapi-cache',
          modelId: 'gpt-4o',
          name: 'GPT-4o',
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
          supportsStreaming: true,
          isEnabled: true,
          pricing,
          orderKey: 'a2'
        })
        .run()

      const service = new (AiService as unknown as new () => AiService)()
      const runCall = async (usage: Record<string, unknown>) => {
        transport.mockImplementationOnce(async () => cacheCompletion(usage, mode))
        if (mode === 'generate') {
          expect((await service.generateText({ ...request, uniqueModelId })).text).toBe('ok')
          return
        }
        const result = await service.streamText({
          ...request,
          uniqueModelId,
          trigger: 'submit-message',
          conversation: { id: 'dmxapi-cache-topic', topicId: 'dmxapi-cache-topic' },
          messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: 'Return ok' }] }],
          requestOptions: { maxRetries: 0, signal: new AbortController().signal }
        })
        if (result.kind !== 'chunks') throw new Error('Expected provider chunks')
        const chunks: UIMessageChunk[] = []
        for await (const chunk of result.stream) chunks.push(chunk)
        expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'ok' }))
      }

      await runCall({ prompt_tokens: 100, completion_tokens: 10 })
      const missingRow = dbh.db.select().from(aiUsageRecordTable).get()
      expect(missingRow).toMatchObject({
        inputTokens: 100,
        noCacheTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null
      })
      const missingRates = aiUsageRecordService.cacheRates({ groupLimit: 8, limitPerGroup: 10 })
      expect(missingRates.groups[0]).toMatchObject({
        requestCount: 1,
        availableRequestCount: 0,
        zeroHitRequestCount: 0,
        averageHitRate: null,
        averageHitRateExcludingZeroHit: null
      })

      vi.setSystemTime(new Date('2026-11-16T12:00:01Z'))
      await runCall({ prompt_tokens: 100, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0 } })
      const combinedRates = aiUsageRecordService.cacheRates({ groupLimit: 8, limitPerGroup: 10 })
      expect(combinedRates.groups[0]).toMatchObject({
        requestCount: 2,
        availableRequestCount: 1,
        zeroHitRequestCount: 1,
        averageHitRate: 0,
        averageHitRateExcludingZeroHit: null
      })
    }
  )

  it.each(['generate', 'stream'] as const)(
    'drops contradictory DMXAPI gpt-4o cache_write_tokens > prompt_tokens without overcharging (%s)',
    async (mode) => {
      vi.setSystemTime(new Date('2026-11-16T12:00:00Z'))
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'dmxapi-cache',
          presetProviderId: 'dmxapi',
          name: 'DMXAPI Cache',
          orderKey: 'a2',
          isEnabled: true,
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://www.dmxapi.cn/v1' } },
          providerSettings: { billing: { defaultMultiplier: 1, scheduleEnabled: false, timeZone: 'UTC', periods: [] } }
        })
        .run()
      const uniqueModelId = 'dmxapi-cache::gpt-4o' as const
      dbh.db
        .insert(userModelTable)
        .values({
          id: uniqueModelId,
          providerId: 'dmxapi-cache',
          modelId: 'gpt-4o',
          name: 'GPT-4o',
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
          supportsStreaming: true,
          isEnabled: true,
          pricing: {
            input: { perMillionTokens: 10, currency: 'USD' },
            output: { perMillionTokens: 20, currency: 'USD' },
            cacheWrite: { perMillionTokens: 12.5, currency: 'USD' }
          },
          orderKey: 'a2'
        })
        .run()

      const service = new (AiService as unknown as new () => AiService)()
      transport.mockImplementationOnce(async () =>
        cacheCompletion(
          {
            prompt_tokens: 100,
            completion_tokens: 10,
            prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 120 }
          },
          mode
        )
      )
      if (mode === 'generate') {
        expect((await service.generateText({ ...request, uniqueModelId })).text).toBe('ok')
      } else {
        const result = await service.streamText({
          ...request,
          uniqueModelId,
          trigger: 'submit-message',
          conversation: { id: 'dmxapi-excess-write-topic', topicId: 'dmxapi-excess-write-topic' },
          messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: 'Return ok' }] }],
          requestOptions: { maxRetries: 0, signal: new AbortController().signal }
        })
        if (result.kind !== 'chunks') throw new Error('Expected provider chunks')
        const chunks: UIMessageChunk[] = []
        for await (const chunk of result.stream) chunks.push(chunk)
        expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'ok' }))
      }

      const row = dbh.db.select().from(aiUsageRecordTable).get()
      expect(row).toMatchObject({
        inputTokens: 100,
        noCacheTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        cost: expect.closeTo(0.0012, 12),
        costCurrency: 'USD',
        costSource: 'computed',
        costBreakdown: { input: expect.closeTo(0.001, 12), output: expect.closeTo(0.0002, 12) }
      })
      const rates = aiUsageRecordService.cacheRates({ groupLimit: 8, limitPerGroup: 10 })
      expect(rates.groups[0]).toMatchObject({
        requestCount: 1,
        availableRequestCount: 0,
        zeroHitRequestCount: 0,
        averageHitRate: null,
        averageHitRateExcludingZeroHit: null,
        requests: [
          expect.objectContaining({ inputTokens: 100, noCacheTokens: null, cacheReadTokens: null, hitRate: null })
        ]
      })
    }
  )

  it.each(['generate', 'stream'] as const)(
    'normalizes native OpenRouter omitted prompt_tokens_details without dragging averageHitRate down (%s)',
    async (mode) => {
      vi.setSystemTime(new Date('2026-11-16T12:00:00Z'))
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'openrouter-cache',
          presetProviderId: 'openrouter',
          name: 'OpenRouter Cache',
          orderKey: 'a3',
          isEnabled: true,
          defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
          endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openrouter.ai/api/v1' } },
          providerSettings: { billing: { defaultMultiplier: 1, scheduleEnabled: false, timeZone: 'UTC', periods: [] } }
        })
        .run()
      const uniqueModelId = 'openrouter-cache::openai/gpt-4o' as const
      dbh.db
        .insert(userModelTable)
        .values({
          id: uniqueModelId,
          providerId: 'openrouter-cache',
          modelId: 'openai/gpt-4o',
          name: 'GPT-4o',
          capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
          supportsStreaming: true,
          isEnabled: true,
          pricing,
          orderKey: 'a3'
        })
        .run()

      const service = new (AiService as unknown as new () => AiService)()
      const runCall = async (usage: Record<string, unknown>) => {
        transport.mockImplementationOnce(async () => cacheCompletion(usage, mode))
        if (mode === 'generate') {
          expect((await service.generateText({ ...request, uniqueModelId })).text).toBe('ok')
          return
        }
        const result = await service.streamText({
          ...request,
          uniqueModelId,
          trigger: 'submit-message',
          conversation: { id: 'openrouter-cache-topic', topicId: 'openrouter-cache-topic' },
          messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: 'Return ok' }] }],
          requestOptions: { maxRetries: 0, signal: new AbortController().signal }
        })
        if (result.kind !== 'chunks') throw new Error('Expected provider chunks')
        const chunks: UIMessageChunk[] = []
        for await (const chunk of result.stream) chunks.push(chunk)
        expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'ok' }))
      }

      await runCall({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 })
      vi.setSystemTime(new Date('2026-11-16T12:00:01Z'))
      await runCall({
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_tokens_details: { cached_tokens: 50 }
      })

      const twoRows = dbh.db.select().from(aiUsageRecordTable).all()
      expect(twoRows).toHaveLength(2)
      expect(twoRows[0]).toMatchObject({ inputTokens: 100, noCacheTokens: null, cacheReadTokens: null })
      expect(twoRows[1]).toMatchObject({ inputTokens: 100, noCacheTokens: 50, cacheReadTokens: 50 })

      const mixedRates = aiUsageRecordService.cacheRates({ groupLimit: 8, limitPerGroup: 10 })
      expect(mixedRates.groups[0]).toMatchObject({
        requestCount: 2,
        availableRequestCount: 1,
        zeroHitRequestCount: 0,
        averageHitRate: 0.5,
        averageHitRateExcludingZeroHit: 0.5,
        requests: [
          expect.objectContaining({ inputTokens: 100, noCacheTokens: 50, cacheReadTokens: 50, hitRate: 0.5 }),
          expect.objectContaining({ inputTokens: 100, noCacheTokens: null, cacheReadTokens: null, hitRate: null })
        ]
      })

      vi.setSystemTime(new Date('2026-11-16T12:00:02Z'))
      await runCall({
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_tokens_details: { cached_tokens: 0 }
      })
      const withExplicitZero = aiUsageRecordService.cacheRates({ groupLimit: 8, limitPerGroup: 10 })
      expect(withExplicitZero.groups[0]).toMatchObject({
        requestCount: 3,
        availableRequestCount: 2,
        zeroHitRequestCount: 1,
        averageHitRate: 0.25,
        averageHitRateExcludingZeroHit: 0.5,
        requests: [
          expect.objectContaining({ inputTokens: 100, noCacheTokens: 100, cacheReadTokens: 0, hitRate: 0 }),
          expect.objectContaining({ inputTokens: 100, noCacheTokens: 50, cacheReadTokens: 50, hitRate: 0.5 }),
          expect.objectContaining({ inputTokens: 100, noCacheTokens: null, cacheReadTokens: null, hitRate: null })
        ]
      })
    }
  )

  it.each([0, 0.42])('keeps trusted provider cost %s ahead of computed cache pricing', async (cost) => {
    dbh.db
      .update(userProviderTable)
      .set({
        presetProviderId: 'openrouter'
      })
      .where(eq(userProviderTable.providerId, 'billing-group'))
      .run()
    expect(providerService.getByProviderId('billing-group').reportsActualCost).toBe(true)
    transport.mockImplementationOnce(async () =>
      completion({
        prompt_tokens: 155720,
        completion_tokens: 20,
        total_tokens: 155740,
        prompt_tokens_details: { cached_tokens: 0, cache_creation_tokens: 155712 },
        cost,
        currency: 'USD'
      })
    )
    const service = new (AiService as unknown as new () => AiService)()
    await service.generateText(request)

    expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
      noCacheTokens: 8,
      cacheWriteTokens: 155712,
      cost,
      costCurrency: 'USD',
      costSource: 'provider',
      costBreakdown: null
    })
  })

  it('leaves the whole cost tuple null when a nonzero write has no effective rate', async () => {
    dbh.db
      .update(userModelTable)
      .set({ pricing: { input: { perMillionTokens: null, currency: 'USD' }, output: pricing.output } })
      .where(eq(userModelTable.id, request.uniqueModelId))
      .run()
    transport.mockImplementationOnce(async () =>
      completion({
        prompt_tokens: 155712,
        completion_tokens: 20,
        prompt_tokens_details: { cache_creation_tokens: 155712 }
      })
    )
    const service = new (AiService as unknown as new () => AiService)()
    await service.generateText(request)

    expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
      noCacheTokens: 0,
      cacheWriteTokens: 155712,
      cost: null,
      costCurrency: null,
      costSource: null,
      costBreakdown: null
    })
  })

  it('automatically prices official requests, freezes the boundary, and preserves user overrides', async () => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'deepseek',
        presetProviderId: 'deepseek',
        name: 'DeepSeek',
        orderKey: 'a1',
        isEnabled: true,
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://api.deepseek.com' } }
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'deepseek::deepseek-flash',
        providerId: 'deepseek',
        modelId: 'deepseek-flash',
        presetModelId: 'deepseek-flash',
        orderKey: 'a1',
        isEnabled: true,
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      })
      .run()
    const service = new (AiService as unknown as new () => AiService)()
    const officialRequest = { ...request, uniqueModelId: 'deepseek::deepseek-flash' as const }
    vi.setSystemTime(new Date('2026-11-16T11:59:59+08:00'))
    transport
      .mockImplementationOnce(async () => {
        vi.setSystemTime(new Date('2026-11-16T12:00:01+08:00'))
        return completion()
      })
      .mockImplementation(async () => completion())
    await service.generateText(officialRequest)
    await service.generateText(officialRequest)
    let rows = dbh.db.select().from(aiUsageRecordTable).all()
    expect(rows.map((row) => row.cost).sort()).toEqual([expect.closeTo(0.00075, 12), expect.closeTo(0.0015, 12)])
    expect(rows.map((row) => row.pricingSnapshot?.billing?.multiplier).sort()).toEqual([0.5, 1])
    expect(providerService.getByProviderId('deepseek').settings.billing).toBeUndefined()

    providerService.update('deepseek', {
      providerSettings: { billing: { defaultMultiplier: 2, scheduleEnabled: false, timeZone: '+08:00', periods: [] } }
    })
    await service.generateText(officialRequest)
    expect(
      dbh.db
        .select()
        .from(aiUsageRecordTable)
        .all()
        .map((row) => row.cost)
    ).toEqual(expect.arrayContaining([expect.closeTo(0.003, 12)]))
    providerService.update('deepseek', { providerSettings: { billing: null } })
    dbh.db.update(userModelTable).set({ pricing }).where(eq(userModelTable.id, 'deepseek::deepseek-flash')).run()
    expect(modelService.getByKey('deepseek', 'deepseek-flash').hasCustomPricing).toBe(true)
    await service.generateText(officialRequest)
    rows = dbh.db.select().from(aiUsageRecordTable).all()
    expect(rows.map((row) => row.cost)).toContain(0.008)
    expect(rows.filter((row) => row.pricingSnapshot?.billing?.source === 'deepseek')).toHaveLength(2)
  })

  it.each([ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES])(
    'settles CherryIN %s usage and cache lifetimes at the completion rate',
    async (endpoint) => {
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'cherryin',
          presetProviderId: 'cherryin',
          name: 'CherryIN',
          orderKey: 'a1',
          isEnabled: true,
          defaultChatEndpoint: endpoint,
          endpointConfigs: { [endpoint]: { baseUrl: 'https://open.cherryin.net' } }
        })
        .run()
      const uniqueModelId = 'cherryin::deepseek/deepseek-v4-pro' as const
      dbh.db
        .insert(userModelTable)
        .values({
          id: uniqueModelId,
          providerId: 'cherryin',
          modelId: 'deepseek/deepseek-v4-pro',
          presetModelId: 'deepseek-v4-pro',
          orderKey: 'a1',
          endpointTypes: [endpoint]
        })
        .run()
      const anthropic = endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      const reply = (
        cacheRead: number,
        cacheWrite = 0,
        split?: { short: number; long?: number },
        mode: 'generate' | 'stream' = 'generate'
      ) =>
        anthropic
          ? anthropicCompletion(
              'deepseek/deepseek-v4-pro',
              {
                input_tokens: 2000 - cacheRead - cacheWrite,
                output_tokens: 1000,
                cache_read_input_tokens: cacheRead,
                cache_creation_input_tokens: cacheWrite,
                ...(split
                  ? {
                      cache_creation: { ephemeral_5m_input_tokens: split.short, ephemeral_1h_input_tokens: split.long }
                    }
                  : {})
              },
              mode
            )
          : cacheCompletion(
              {
                prompt_tokens: 2000,
                completion_tokens: 1000,
                prompt_tokens_details: {
                  cached_tokens: cacheRead,
                  cache_write_tokens: cacheWrite,
                  ...(split
                    ? { cache_write_tokens_details: { ttl_30m_tokens: split.short, ttl_12h_tokens: split.long } }
                    : {})
                }
              },
              mode
            )
      const service = new (AiService as unknown as new () => AiService)()
      vi.setSystemTime(new Date('2026-11-16T11:59:59+08:00'))
      transport.mockImplementationOnce(async () => {
        vi.setSystemTime(new Date('2026-11-16T12:00:01+08:00'))
        return reply(1000)
      })
      await service.generateText({ ...request, uniqueModelId })

      expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
        cost: expect.closeTo(0.0027225, 12),
        costSource: 'computed',
        pricingSnapshot: {
          billing: { multiplier: 0.5, pricedAt: '2026-11-16T04:00:01.000Z' },
          inputPerMillionTokens: 0.675,
          outputPerMillionTokens: 2.025,
          cacheReadPerMillionTokens: 0.0225
        }
      })

      for (const [mode, split, expectedCost, expectedCacheWriteCost] of [
        ['generate', { short: 1000 }, 0.00304875, 0.000675],
        ['stream', { short: 600, long: 400 }, anthropic ? 0.00321075 : 0.00331875, anthropic ? 0.000837 : 0.000945],
        ['generate', { short: 600, long: 200 }, null, null],
        ['generate', undefined, null, null]
      ] as const) {
        const completedAt = Date.now() + 1000
        vi.setSystemTime(completedAt)
        transport.mockImplementationOnce(async () => reply(500, 1000, split, mode))
        if (mode === 'stream') {
          const result = await service.runTextStreamRequest('cache-lifetime', { ...request, uniqueModelId }, () => {})
          expect(result.text).toBe('ok')
        } else {
          await service.generateText({ ...request, uniqueModelId })
        }
        const row = dbh.db.select().from(aiUsageRecordTable).where(eq(aiUsageRecordTable.createdAt, completedAt)).get()
        expect(row).toMatchObject({
          inputTokens: 2000,
          noCacheTokens: 500,
          cacheReadTokens: 500,
          cacheWriteTokens: 1000,
          cost: expectedCost === null ? null : expect.closeTo(expectedCost, 12),
          costBreakdown:
            expectedCacheWriteCost === null ? null : { cacheWrite: expect.closeTo(expectedCacheWriteCost, 12) }
        })
      }
    }
  )

  it.each([
    ['anthropic/claude-haiku-5.5', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 100_000, 0.01051, 0.000155, 'claude-haiku-5-5'],
    ['anthropic/claude-haiku-5.5', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 100_001, 0.0525505, 0.000775, 'claude-haiku-5-5'],
    ['moonshotai/kimi-k3.1-pro', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, 2000, 0.0139, 0.0028, 'kimi-k3-1-pro'],
    [
      'moonshotai/kimi-k3.1-pro-highspeed',
      ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      2000,
      0.0277,
      0.0056,
      'kimi-k3-1-pro-highspeed'
    ],
    [
      'anthropic/claude-haiku-5.5',
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      100_001,
      0.0526505,
      0.000875,
      'claude-haiku-5-5'
    ]
  ] as const)(
    'prices %s on %s at %s total input tokens with a complete write split',
    async (apiModelId, endpoint, input, cost, writeCost, presetModelId) => {
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'cherryin',
          presetProviderId: 'cherryin',
          name: 'CherryIN',
          orderKey: 'a1',
          isEnabled: true,
          defaultChatEndpoint: endpoint
        })
        .run()
      const uniqueModelId = `cherryin::${apiModelId}` as const
      dbh.db
        .insert(userModelTable)
        .values({
          id: uniqueModelId,
          providerId: 'cherryin',
          modelId: apiModelId,
          presetModelId,
          orderKey: 'a1',
          endpointTypes: [endpoint]
        })
        .run()
      vi.setSystemTime(new Date('2026-11-16T12:01:00+08:00'))
      transport.mockImplementationOnce(async () =>
        endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
          ? anthropicCompletion(
              apiModelId,
              {
                input_tokens: input - 1500,
                output_tokens: 1000,
                cache_read_input_tokens: 500,
                cache_creation_input_tokens: 1000,
                cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 400 }
              },
              'generate'
            )
          : completion({
              prompt_tokens: input,
              completion_tokens: 1000,
              prompt_tokens_details: {
                cached_tokens: 500,
                cache_write_tokens: 1000,
                cache_write_tokens_details: { ttl_30m_tokens: 600, ttl_12h_tokens: 400 }
              }
            })
      )
      const service = new (AiService as unknown as new () => AiService)()
      expect(
        (await service.generateText({ ...request, uniqueModelId, callOverrides: { maxOutputTokens: 4096 } })).text
      ).toBe('ok')

      expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
        inputTokens: input,
        cacheWriteTokens: 1000,
        cost: expect.closeTo(cost, 12),
        costSource: 'computed',
        costBreakdown: { cacheWrite: expect.closeTo(writeCost, 12) }
      })
    }
  )

  function addCherryInModel(
    apiModelId: string,
    presetModelId: string,
    endpoint: EndpointType = ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
  ) {
    const uniqueModelId = `cherryin::${apiModelId}` as const
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'cherryin',
        presetProviderId: 'cherryin',
        name: 'CherryIN',
        orderKey: 'a1',
        isEnabled: true,
        defaultChatEndpoint:
          endpoint === ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT ? endpoint : ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: uniqueModelId,
        providerId: 'cherryin',
        modelId: apiModelId,
        presetModelId,
        orderKey: 'a1',
        endpointTypes: [endpoint]
      })
      .run()
    return uniqueModelId
  }

  it('uses the published CherryIN token rates with a saved provider multiplier', async () => {
    const uniqueModelId = addCherryInModel(
      'deepseek/deepseek-v4-pro',
      'deepseek-v4-pro',
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    )
    providerService.update('cherryin', {
      providerSettings: { billing: { defaultMultiplier: 2, scheduleEnabled: false, timeZone: '+08:00', periods: [] } }
    })
    transport.mockResolvedValueOnce(completion({ prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }))
    const service = new (AiService as unknown as new () => AiService)()
    expect((await service.generateText({ ...request, uniqueModelId })).text).toBe('ok')
    expect(dbh.db.select().from(aiUsageRecordTable).get()?.cost).toBeCloseTo(0.000351, 12)
  })

  it('applies a scheduled multiplier to the published CherryIN cache-duration rates', async () => {
    const apiModelId = 'moonshotai/kimi-k3.1-pro'
    const uniqueModelId = addCherryInModel(apiModelId, 'kimi-k3-1-pro', ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
    providerService.update('cherryin', {
      defaultChatEndpoint: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      providerSettings: {
        billing: {
          defaultMultiplier: 3,
          scheduleEnabled: true,
          timeZone: '+08:00',
          periods: [{ id: 'morning', name: 'Morning', start: '09:00', end: '12:00', mode: 'multiplier', multiplier: 2 }]
        }
      }
    })
    vi.setSystemTime(new Date('2026-12-12T10:00:00+08:00'))
    transport.mockResolvedValueOnce(
      anthropicCompletion(
        apiModelId,
        {
          input_tokens: 500,
          output_tokens: 1000,
          cache_read_input_tokens: 500,
          cache_creation_input_tokens: 1000,
          cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 400 }
        },
        'generate'
      )
    )
    const service = new (AiService as unknown as new () => AiService)()
    expect((await service.generateText({ ...request, uniqueModelId })).text).toBe('ok')
    expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
      cacheWriteTokens: 1000,
      cost: expect.closeTo(0.0278, 12),
      costBreakdown: { cacheWrite: expect.closeTo(0.0056, 12) }
    })
  })

  it('includes Gemini tool prompt tokens in the recorded CherryIN cost', async () => {
    const uniqueModelId = addCherryInModel('google/gemini-2.5-flash', 'gemini-2-5-flash')
    transport.mockResolvedValueOnce(
      Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 30,
          toolUsePromptTokenCount: 12,
          cachedContentTokenCount: 8,
          candidatesTokenCount: 7,
          thoughtsTokenCount: 3,
          totalTokenCount: 52
        }
      })
    )
    const service = new (AiService as unknown as new () => AiService)()
    expect((await service.generateText({ ...request, uniqueModelId })).text).toBe('ok')

    expect(new URL(String(transport.mock.calls[0][0])).pathname).toBe(
      '/v1beta/models/google/gemini-2.5-flash:generateContent'
    )
    expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
      inputTokens: 42,
      noCacheTokens: 34,
      cacheReadTokens: 8,
      outputTokens: 10,
      totalTokens: 52,
      cost: expect.closeTo(0.00003544, 12),
      costSource: 'computed'
    })
  })

  it.each(['native', 'chat', 'missing audio details', 'cached audio'] as const)(
    'prices the CherryIN Gemini audio split for %s',
    async (mode) => {
      const uniqueModelId = addCherryInModel(
        'google/gemini-3.1-flash-lite',
        'gemini-3-1-flash-lite',
        mode === 'chat' ? ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS : ENDPOINT_TYPE.GOOGLE_GENERATE_CONTENT
      )
      transport.mockResolvedValueOnce(
        mode === 'chat'
          ? completion({
              prompt_tokens: 24,
              completion_tokens: 1,
              total_tokens: 25,
              prompt_tokens_details: { audio_tokens: 13 }
            })
          : Response.json({
              candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
              usageMetadata: {
                promptTokenCount: 24,
                ...(mode === 'cached audio' ? { cachedContentTokenCount: 20 } : {}),
                candidatesTokenCount: 1,
                totalTokenCount: 25,
                ...(mode === 'native' || mode === 'cached audio'
                  ? {
                      promptTokensDetails: [
                        { modality: 'AUDIO', tokenCount: 13 },
                        { modality: 'TEXT', tokenCount: 11 }
                      ]
                    }
                  : {})
              }
            })
      )
      const service = new (AiService as unknown as new () => AiService)()
      expect((await service.generateText({ ...request, uniqueModelId })).text).toBe('ok')

      expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
        inputTokens: 24,
        outputTokens: 1,
        totalTokens: 25,
        cost:
          mode === 'missing audio details' ? null : expect.closeTo(mode === 'cached audio' ? 0.0000085 : 0.00001075, 12)
      })
    }
  )

  it('uses the normalized cache-read count for CherryIN Gemini chat pricing', async () => {
    const uniqueModelId = addCherryInModel(
      'google/gemini-3.1-flash-lite',
      'gemini-3-1-flash-lite',
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
    )
    transport.mockResolvedValueOnce(
      completion({
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_tokens_details: { audio_tokens: 0, cache_read_tokens: 80 }
      })
    )
    const service = new (AiService as unknown as new () => AiService)()
    await service.generateText({ ...request, uniqueModelId })
    expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
      cacheReadTokens: 80,
      noCacheTokens: 20,
      cost: expect.closeTo(0.000022, 12)
    })
  })

  it.each([
    ['google/gemini-2.5-flash-image', 'gemini-2-5-flash-image', 1, 1290, 0.0387024],
    ['google/gemini-2.5-flash-image', 'gemini-2-5-flash-image', 2, 1290, 0.0774048],
    ['google/gemini-2.5-flash-image', 'gemini-2-5-flash-image', 1, undefined, null],
    ['google/gemini-nano-banana-3', 'gemini-nano-banana-3', 1, 1290, 0.038712]
  ] as const)(
    'prices %s (%s) with a %s multiplier and %s reported image tokens',
    async (apiModelId, presetId, multiplier, imageTokens, cost) => {
      const uniqueModelId = addCherryInModel(apiModelId, presetId)
      if (multiplier !== 1) {
        providerService.update('cherryin', {
          providerSettings: {
            billing: { defaultMultiplier: multiplier, scheduleEnabled: false, timeZone: '+08:00', periods: [] }
          }
        })
      }
      const file = { id: 'generated-image', origin: 'internal', ext: 'png', name: 'img', size: 3, createdAt: 0 }
      MockApplicationUtils.setService('FileManager', { createInternalEntry: vi.fn().mockResolvedValue(file) })
      transport.mockResolvedValueOnce(
        Response.json({
          candidates: [
            {
              content: { role: 'model', parts: [{ inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } }] },
              finishReason: 'STOP'
            }
          ],
          usageMetadata: {
            promptTokenCount: 8,
            candidatesTokenCount: imageTokens,
            totalTokenCount: imageTokens === undefined ? undefined : 8 + imageTokens,
            candidatesTokensDetails:
              imageTokens === undefined ? undefined : [{ modality: 'IMAGE', tokenCount: imageTokens }]
          }
        })
      )

      const service = new (AiService as unknown as new () => AiService)()
      const result = await service.generateImage({
        ...request,
        uniqueModelId,
        paramValues: {},
        cleanupPolicy: 'manual'
      })
      expect(result.files).toEqual([file])
      expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
        modality: 'image',
        imageCount: 1,
        inputTokens: 8,
        outputTokens: imageTokens ?? null,
        cost: cost === null ? null : expect.closeTo(cost, 12),
        costBreakdown: cost === null ? null : { image: expect.closeTo(0.0387 * multiplier, 12) }
      })
    }
  )

  it.each([
    [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, 'openai/gpt-image-1', 'gpt-image-1', 0, 120, 0.00356, 2],
    [ENDPOINT_TYPE.OPENAI_IMAGE_GENERATION, 'openai/gpt-image-2', 'gpt-image-2', 0, 0, 0.0019, 1],
    [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT, 'openai/gpt-image-2.5-flare', 'gpt-image-2-5-flare', 100, 120, 0.001705, 1],
    [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT, 'openai/gpt-image-2.5-flare', 'gpt-image-2-5-flare', 100, 120, 0.00341, 2],
    [ENDPOINT_TYPE.OPENAI_IMAGE_EDIT, 'openai/gpt-image-2.5-flare', 'gpt-image-2-5-flare', null, 0, null, 1]
  ] as const)(
    'records CherryIN image token settlement through %s for %s',
    async (endpoint, apiId, presetId, images, cached, cost, multiplier) => {
      const uniqueModelId = addCherryInModel(apiId, presetId, endpoint)
      if (multiplier !== 1) {
        providerService.update('cherryin', {
          providerSettings: {
            billing: { defaultMultiplier: multiplier, scheduleEnabled: false, timeZone: '+08:00', periods: [] }
          }
        })
      }
      const file = { id: 'generated-image', origin: 'internal', ext: 'png', name: 'img', size: 3, createdAt: 0 }
      MockApplicationUtils.setService('FileManager', { createInternalEntry: vi.fn().mockResolvedValue(file) })
      transport.mockResolvedValueOnce(
        Response.json({
          data: [{ b64_json: 'aW1hZ2U=' }],
          usage: {
            input_tokens: 200,
            output_tokens: 30,
            total_tokens: 230,
            ...(images === null
              ? {}
              : { input_tokens_details: { text_tokens: 200 - images, image_tokens: images, cached_tokens: cached } })
          }
        })
      )
      const edits = endpoint === ENDPOINT_TYPE.OPENAI_IMAGE_EDIT
      const service = new (AiService as unknown as new () => AiService)()
      const result = await service.generateImage({
        ...request,
        uniqueModelId,
        paramValues: {},
        cleanupPolicy: 'manual',
        ...(edits ? { inputImages: ['data:image/png;base64,aW1hZ2U='] } : {})
      })

      expect(result.files).toEqual([file])
      expect(new URL(String(transport.mock.calls[0][0])).pathname).toBe(
        edits ? '/v1/images/edits' : '/v1/images/generations'
      )
      expect(dbh.db.select().from(aiUsageRecordTable).get()).toMatchObject({
        modality: 'image',
        imageCount: 1,
        inputTokens: 200,
        outputTokens: 30,
        cacheReadTokens: cached,
        cost: cost === null ? null : expect.closeTo(cost, 12),
        costBreakdown: cost === null ? null : { image: expect.closeTo(0.0009 * multiplier, 12) }
      })
    }
  )

  it.each([
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, '/v1/chat/completions', 'generate'],
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, '/v1/messages', 'generate'],
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, '/v1/chat/completions', 'chat stream'],
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, '/v1/messages', 'chat stream'],
    [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, '/v1/chat/completions', 'text stream'],
    [ENDPOINT_TYPE.ANTHROPIC_MESSAGES, '/v1/messages', 'text stream']
  ] as const)('preserves Qwen4 Max reasoning on %s (%s, %s)', async (endpoint, path, mode) => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'cherryin',
        presetProviderId: 'cherryin',
        name: 'CherryIN',
        orderKey: 'a1',
        isEnabled: true
      })
      .run()
    const uniqueModelId = 'cherryin::qwen/qwen4-max' as const
    dbh.db
      .insert(userModelTable)
      .values({
        id: uniqueModelId,
        providerId: 'cherryin',
        modelId: 'qwen/qwen4-max',
        presetModelId: 'qwen4-max',
        orderKey: 'a1',
        endpointTypes: [endpoint]
      })
      .run()

    const anthropic = endpoint === ENDPOINT_TYPE.ANTHROPIC_MESSAGES
    const responseMode = mode === 'generate' ? 'generate' : 'stream'
    transport.mockImplementation(async () =>
      anthropic
        ? anthropicCompletion('qwen/qwen4-max', { input_tokens: 10, output_tokens: 2 }, responseMode)
        : cacheCompletion({ prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }, responseMode)
    )
    const service = new (AiService as unknown as new () => AiService)()

    for (const selection of ['none', 'low', 'high', 'xhigh', 'auto', 'default'] as const) {
      const reasoningRequest = {
        ...request,
        uniqueModelId,
        reasoningEffort: selection,
        ...(selection === 'none' && anthropic
          ? {}
          : { callOverrides: { maxOutputTokens: selection === 'none' || selection === 'xhigh' ? 262_144 : 4096 } })
      }
      if (mode === 'generate') {
        expect(await service.generateText(reasoningRequest)).toMatchObject({ text: 'ok', finishReason: 'stop' })
      } else if (mode === 'text stream') {
        const deltas: string[] = []
        const result = await service.runTextStreamRequest(`qwen4-${selection}`, reasoningRequest, (delta) => {
          deltas.push(delta)
        })
        expect(result).toMatchObject({ text: 'ok', finishReason: 'stop' })
        expect(deltas.join('')).toBe('ok')
      } else {
        const result = await service.streamText({
          ...reasoningRequest,
          trigger: 'submit-message',
          conversation: { id: 'qwen4-chat', topicId: 'qwen4-chat' },
          messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: request.prompt }] }],
          requestOptions: { ...request.requestOptions, signal: new AbortController().signal }
        })
        if (result.kind !== 'chunks') throw new Error('Expected provider chunks')
        const chunks: UIMessageChunk[] = []
        for await (const chunk of result.stream) chunks.push(chunk)
        expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'ok' }))
        expect(chunks).toContainEqual(expect.objectContaining({ type: 'finish', finishReason: 'stop' }))
      }
      const [url, init] = transport.mock.lastCall!
      const body = JSON.parse(String(init?.body))
      expect(new URL(String(url)).pathname).toBe(path)
      expect(body.model).toBe('qwen/qwen4-max')
      expect(Boolean(body.stream)).toBe(mode !== 'generate')
      const expectedMaxTokens =
        selection === 'none' && !anthropic ? 131_072 : selection === 'none' || selection === 'xhigh' ? 262_144 : 4096
      expect(body.max_tokens).toBe(expectedMaxTokens)
      const useProviderDefault = selection === 'auto' || selection === 'default'
      if (anthropic) {
        if (selection === 'none') {
          expect(body.thinking).toEqual({ type: 'disabled' })
          expect(body).not.toHaveProperty('output_config')
        } else {
          expect(body.output_config?.effort, selection).toBe(useProviderDefault ? undefined : selection)
          expect(body).not.toHaveProperty('thinking')
        }
      } else {
        expect(body.enable_thinking, selection).toBe(useProviderDefault ? undefined : selection !== 'none')
        expect(body.reasoning_effort, selection).toBe(
          useProviderDefault || selection === 'none' ? undefined : selection
        )
        expect(body).not.toHaveProperty('thinking_budget')
      }
    }
  })

  it('uses frozen peak pricing when invocation time is unknown while preserving trusted reported costs', () => {
    vi.setSystemTime(new Date('2026-10-11T23:00:00+08:00'))
    const provider = providerService.getByProviderId('billing-group')
    const model = modelService.getByKey('billing-group', 'model')
    const context = createAiUsageCaptureContext({
      providerId: provider.id,
      modelId: model.id,
      pricing: model.pricing,
      billing: provider.settings?.billing,
      invocationStartedAt: null,
      trustProviderReportedCost: true,
      reportedCostCurrency: 'USD'
    })
    providerService.update('billing-group', { providerSettings: { billing: { defaultMultiplier: 100 } } })
    for (const providerCost of [undefined, { amount: 0.7, currency: 'USD' as const }]) {
      aiUsageRecordService.recordInvocation({
        requestId: providerCost ? 'unknown-time:reported' : 'unknown-time:computed',
        context,
        modality: 'language',
        usage: { inputTokens: 1000, outputTokens: 1000 },
        providerCost,
        completedAt: Date.now()
      })
    }
    expect(dbh.db.select().from(aiUsageRecordTable).all()).toMatchObject([
      { cost: 0.016, costSource: 'computed', pricingSnapshot: { billing: { reason: 'peak_fallback', multiplier: 2 } } },
      { cost: 0.7, costSource: 'provider', costCurrency: 'USD' }
    ])
    expect(context.pricingSnapshot?.billing?.pricedAt).toBeUndefined()
  })

  it('keeps request-start prices across midnight and configuration changes', async () => {
    const service = new (AiService as unknown as new () => AiService)()
    vi.setSystemTime(new Date('2026-10-11T21:59:59.999+08:00'))
    transport.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date('2026-10-12T00:00:01+08:00'))
      providerService.update('billing-group', { providerSettings: { billing: { defaultMultiplier: 10 } } })
      return completion()
    })
    expect((await service.generateText(request)).text).toBe('ok')
    expect(dbh.db.select().from(aiUsageRecordTable).all()).toMatchObject([
      {
        cost: 0.016,
        costSource: 'computed',
        pricingSnapshot: { billing: { multiplier: 2, pricedAt: '2026-10-11T13:59:59.999Z' } }
      }
    ])
  })

  it('keeps streaming costs frozen until the finish event after midnight', async () => {
    const service = new (AiService as unknown as new () => AiService)()
    vi.setSystemTime(new Date('2026-10-11T23:59:59.999+08:00'))
    transport.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date('2026-10-12T06:00:01+08:00'))
      const chunks = [
        { choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: null }] },
        {
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 1000, total_tokens: 2000 }
        }
      ]
      return new Response(
        chunks
          .map(
            (chunk) =>
              `data: ${JSON.stringify({ id: 'stream-test', object: 'chat.completion.chunk', created: 1, model: 'model', ...chunk })}\n\n`
          )
          .join('') + 'data: [DONE]\n\n',
        {
          headers: { 'content-type': 'text/event-stream' }
        }
      )
    })
    const stream = await service.streamText({
      ...request,
      trigger: 'submit-message',
      conversation: { id: 'stream-test', topicId: 'stream-test' },
      messages: [{ id: 'user', role: 'user', parts: [{ type: 'text', text: 'Return ok' }] }],
      requestOptions: { maxRetries: 0, signal: new AbortController().signal }
    })
    const chunks: UIMessageChunk[] = []
    if (stream.kind !== 'chunks') throw new Error('Expected provider chunks')
    for await (const chunk of stream.stream) chunks.push(chunk)
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'text-delta', delta: 'ok' }))
    const rows = dbh.db.select().from(aiUsageRecordTable).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      cost: 0.004,
      costSource: 'computed',
      pricingSnapshot: { billing: { multiplier: 0.5 } }
    })
  })

  it('reprices the next tool-loop invocation at the hour boundary', async () => {
    const service = new (AiService as unknown as new () => AiService)()
    vi.setSystemTime(new Date('2026-10-11T21:59:59.999+08:00'))
    transport
      .mockImplementationOnce(async () => {
        const body = await completion().json()
        return Response.json({
          ...body,
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'call-next', type: 'function', function: { name: 'next', arguments: '{}' } }]
              }
            }
          ]
        })
      })
      .mockImplementationOnce(async (_url, init) => {
        expect(JSON.parse(String(init?.body)).messages).toContainEqual(
          expect.objectContaining({ role: 'tool', content: 'Continue' })
        )
        return completion()
      })
    const result = await service.generateText({
      ...request,
      contextOwner: 'cherry',
      callOverrides: {
        tools: {
          next: tool({
            inputSchema: z.object({}),
            execute: async () => {
              vi.setSystemTime(new Date('2026-10-11T22:00:00+08:00'))
              return 'Continue'
            }
          })
        }
      }
    })
    expect(result.text).toBe('ok')
    expect(
      dbh.db
        .select()
        .from(aiUsageRecordTable)
        .all()
        .map((row) => row.cost)
    ).toEqual([0.016, 0.004])
  })

  it('uses the fallback provider multiplier after a failed primary call without duplicate records', async () => {
    const service = new (AiService as unknown as new () => AiService)()
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'fallback-group',
        name: 'Fallback',
        orderKey: 'a1',
        isEnabled: true,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://fallback.test/v1' } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        providerSettings: { billing: { ...billing, scheduleEnabled: false, defaultMultiplier: 3 } }
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'fallback-group::fallback',
        providerId: 'fallback-group',
        modelId: 'fallback',
        name: 'Fallback',
        capabilities: [],
        supportsStreaming: true,
        isEnabled: true,
        pricing,
        orderKey: 'a0'
      })
      .run()
    MockMainPreferenceServiceUtils.setMultiplePreferenceValues({
      'chat.retry.enabled': true,
      'chat.retry.max_attempts': 1,
      'chat.retry.fallback_model_ids': ['fallback-group::fallback']
    })
    vi.setSystemTime(new Date('2026-10-11T21:59:59.999+08:00'))
    transport
      .mockImplementationOnce(async () => {
        vi.setSystemTime(new Date('2026-10-11T22:00:00+08:00'))
        return Response.json(
          { error: { message: 'Primary unavailable', type: 'invalid_request_error' } },
          { status: 400 }
        )
      })
      .mockImplementationOnce(async (url) => {
        expect(String(url)).toContain('fallback.test')
        return completion()
      })
    expect((await service.generateText({ ...request, contextOwner: 'cherry', requestOptions: {} })).text).toBe('ok')
    const rows = dbh.db.select().from(aiUsageRecordTable).all()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      providerId: 'fallback-group',
      modelId: 'fallback',
      cost: 0.024,
      pricingSnapshot: { billing: { multiplier: 3 } }
    })
  })
})
