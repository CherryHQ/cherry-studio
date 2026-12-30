import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  insertAgentSessionMessages,
  linkSessionMessageChain,
  setupTestDatabase,
  seedSessionRoot
} from '@test-helpers/db'
import { and, eq, ne } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import {
  agentSessionMessagePartTable,
  agentSessionMessageTable,
  agentSessionToolOutputTable
} from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { aiUsageRecordTable } from '@data/db/schemas/aiUsageRecord'
import { appStateTable } from '@data/db/schemas/appState'
import { fileEntryTable } from '@data/db/schemas/file'
import { agentSessionMessageFileRefTable } from '@data/db/schemas/fileRelations'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionForkService } from '@data/services/AgentSessionForkService'
import { sessionMessageOrdering } from '@data/services/agentSessionMessageOrder'
import type { AgentSessionDeliveryRoutingError } from '@data/services/AgentSessionMessageService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { replaceAgentSessionMessagePartsTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import {
  getImportedHistoryState,
  queueImportedHistoryTx,
  setImportedMetadataTx,
  setMessageProvenanceTx
} from '@data/services/importedSessionHistory'
import { AgentSessionForkOperations } from '@main/ai/agentSession/fork/AgentSessionForkOperations'
import { findPersistedToolOutput } from '@main/ai/messages/persistedToolOutput'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { ClaudeForkCheckpointSchema } from '@main/ai/runtime/claudeCode/forkCheckpoint'
import { AgentSessionForkError, type RuntimeForkInput } from '@main/ai/runtime/fork/checkpoint'
import { allocateDurableBackendTx } from '@main/ai/runtime/piDurable/durableContext'
import { DurableForkCheckpointSchema } from '@main/ai/runtime/piDurable/forkCheckpoint'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
import { DEFER_TOOL_OUTPUT_BYTES } from '@main/utils/messageOutputProjection'
import { asMessagePartId, MessagePartBody, newMessagePartId } from '@main/utils/MessagePartBody'
import type { LocalAgentTurnUsage } from '@shared/ai/localAgentUsage'
import { isDeferredToolOutput } from '@shared/ai/transport'
import {
  AiUsageRecordStatsQuerySchema,
  AiUsageRecordTimelineQuerySchema
} from '@shared/data/api/schemas/aiUsageRecords'
import type { CherryMessagePart } from '@shared/data/types/message'

const { notifyDataApiDataChangeMock } = vi.hoisted(() => ({
  notifyDataApiDataChangeMock: vi.fn()
}))

vi.mock('@data/dataApiDataChange', () => ({
  notifyDataApiDataChange: notifyDataApiDataChangeMock
}))

const SESSION_ID = 'session-1'
const USER_MESSAGE_ID = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d001'
const ASSISTANT_MESSAGE_ID = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d002'
const FILE_ENTRY_ID = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d003'
type AgentSessionInsert = typeof agentSessionTable.$inferInsert

describe('AgentSessionMessageService', () => {
  const dbh = setupTestDatabase()

  function commitData(
    input: Omit<Parameters<typeof agentSessionForkService.commitTx>[1], 'contexts'> & {
      contexts?: Parameters<typeof agentSessionForkService.commitTx>[1]['contexts']
    }
  ): void {
    application.get('DbService').withWriteTx((tx) => agentSessionForkService.commitTx(tx, { contexts: [], ...input }))
  }

  async function seedSession(values: Omit<AgentSessionInsert, 'workspaceId'> & { workspaceId?: string }) {
    const workspaceId = values.workspaceId ?? `workspace-${values.id}`
    await dbh.db.insert(agentWorkspaceTable).values({
      id: workspaceId,
      name: workspaceId,
      path: `/tmp/${workspaceId}`,
      type: 'user',
      orderKey: `workspace-${values.orderKey}`
    })
    await dbh.db
      .insert(agentSessionTable)
      .values({ createdAt: 0, lastActivityAt: 0, updatedAt: 0, ...values, workspaceId })
  }

  async function seedSessions(rows: Array<Omit<AgentSessionInsert, 'workspaceId'> & { workspaceId?: string }>) {
    for (const row of rows) {
      await seedSession(row)
    }
  }

  async function seedAgent(id: string, name: string, deletedAt?: number) {
    await dbh.db.insert(agentTable).values({
      id,
      type: 'claude-code',
      name,
      instructions: 'test',
      orderKey: id,
      deletedAt
    })
  }

  beforeEach(async () => {
    notifyDataApiDataChangeMock.mockClear()
    await seedSession({ id: SESSION_ID, name: 'Session', orderKey: 'a0' })
  })

  it('keeps consecutive native resets on the active branch without a user message', () => {
    const messages = agentSessionMessageService
    const initial = messages.captureHead(SESSION_ID)
    const first = messages.persistContextBoundary(SESSION_ID, initial, (tx, anchor) =>
      prepareClaudeBranch(SESSION_ID, '/test/context', 'first-native', anchor, false, tx)
    )
    const second = messages.persistContextBoundary(SESSION_ID, first.anchor, (tx, anchor) =>
      prepareClaudeBranch(SESSION_ID, '/test/context', 'second-native', anchor, false, tx)
    )
    expect(second.anchor).not.toBe(first.anchor)
    expect(messages.captureHead(SESSION_ID)).toBe(second.anchor)
    expect(prepareClaudeBranch(SESSION_ID, '/test/context', undefined, undefined, true)).toMatchObject({
      status: 'active',
      nativeThreadId: 'second-native'
    })
    expect(messages.getSessionMessage(SESSION_ID, second.anchor)).toMatchObject({
      role: 'system',
      data: { parts: [{ type: 'data-clear', data: {} }] }
    })
  })

  afterEach(() => {
    runtimeDriverRegistry.clearForTest()
    vi.restoreAllMocks()
  })

  it('invalidates local usage and cumulative cost after deleting their carrier message', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', data: { parts: [] } },
      localSessionCost: { nativeSessionId: 'native', reportedAt: 1, cost: { currency: 'USD', amount: 0.2 } }
    })
    notifyDataApiDataChangeMock.mockClear()
    agentSessionMessageService.deleteSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
    expect(agentSessionMessageService.getSessionCost(SESSION_ID)).toBeNull()
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ endpoint: '/ai-usage-records/local', kind: 'membership' }),
        expect.objectContaining({ endpoint: '/agent-sessions/:sessionId/cost', routeParams: { sessionId: SESSION_ID } })
      ])
    )
  })

  it('stores the latest cumulative native-session snapshot without changing message content, activity or invocation costs', async () => {
    expect(agentSessionMessageService.getSessionCost(SESSION_ID)).toBeNull()
    agentSessionMessageService.saveSessionCost(SESSION_ID, {
      nativeSessionId: 'native',
      reportedAt: 1,
      cost: { amount: 1, currency: 'EUR' }
    })
    expect(agentSessionMessageService.hasSessionMessages(SESSION_ID)).toBe(false)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'Hello' }] }
      }
    })
    const before = agentSessionMessageService.getSessionMessage(SESSION_ID, USER_MESSAGE_ID)
    const activity = agentSessionService.getById(SESSION_ID).lastActivityAt
    for (const amount of [1, 1, 0.5, 0]) {
      const snapshot = { nativeSessionId: 'native', reportedAt: Date.now(), cost: { amount, currency: 'EUR' } }
      agentSessionMessageService.saveSessionCost(SESSION_ID, snapshot)
      expect(agentSessionMessageService.getSessionCost(SESSION_ID)).toEqual(snapshot)
    }
    const after = agentSessionMessageService.getSessionMessage(SESSION_ID, USER_MESSAGE_ID)
    expect(after.data.parts).toEqual(before.data.parts)
    expect(after.stats).toEqual(before.stats)
    expect(agentSessionService.getById(SESSION_ID).lastActivityAt).toBe(activity)
    expect(dbh.db.select().from(aiUsageRecordTable).all()).toEqual([])
    await seedSession({ id: 'other', name: 'Other', orderKey: 'a1' })
    expect(agentSessionMessageService.getSessionCost('other')).toBeNull()
  })

  it('protects Main-authored cost snapshots on message writes and isolates forked sessions', async () => {
    const snapshot = { nativeSessionId: 'native', reportedAt: 10, cost: { amount: 0.12, currency: 'USD' } }
    const forged = { ...snapshot, cost: { amount: 999, currency: 'USD' } }
    const message = {
      id: ASSISTANT_MESSAGE_ID,
      role: 'assistant' as const,
      data: { parts: [], localSessionCost: forged }
    }
    agentSessionMessageService.saveMessage({ sessionId: SESSION_ID, message })
    expect(agentSessionMessageService.getSessionCost(SESSION_ID)).toBeNull()
    agentSessionMessageService.saveSessionCost(SESSION_ID, snapshot)
    agentSessionMessageService.updateSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID, {
      data: { parts: [{ type: 'text', text: 'Edited' }], localSessionCost: forged }
    })
    expect(agentSessionMessageService.getSessionCost(SESSION_ID)).toEqual(snapshot)
    agentSessionMessageService.saveMessage({ sessionId: SESSION_ID, message })
    expect(agentSessionMessageService.getSessionCost(SESSION_ID)).toEqual(snapshot)
    const reset = { nativeSessionId: 'new-native', reportedAt: 11, cost: null }
    agentSessionMessageService.saveSessionCost(SESSION_ID, reset)
    expect(agentSessionMessageService.getSessionCost(SESSION_ID)).toEqual(reset)
    await seedSession({ id: 'fork', name: 'Fork', orderKey: 'a1' })
    const source = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, ASSISTANT_MESSAGE_ID))
      .get()!
    application
      .get('DbService')
      .withWriteTx((tx) =>
        agentSessionMessageService.insertForkMessagesTx(tx, 'fork', [
          { ...source, data: { ...source.data, parts: [] }, id: USER_MESSAGE_ID }
        ])
      )
    expect(agentSessionMessageService.getSessionCost('fork')).toBeNull()
    expect(agentSessionMessageService.getSessionCost(SESSION_ID)).toEqual(reset)
  })

  it('keeps native turn summaries separate from provider calls and legacy aggregates, without rewriting history', async () => {
    const summary: LocalAgentTurnUsage = {
      nativeSessionId: 'native',
      model: 'native-model',
      reportedAt: 100,
      correlation: 'gateway',
      usage: { inputTokens: 700, outputTokens: 300, totalTokens: 1000 }
    }
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      localTurnUsage: summary,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        data: { parts: [] },
        messageSnapshot: { id: 'local', name: 'Local' }
      }
    })
    for (let n = 0; n < 4; n++) {
      aiUsageRecordService.recordInvocation({
        requestId: `native-request-${n}`,
        context: createAiUsageCaptureContext({
          providerId: n === 3 ? 'local-agent:old' : 'provider',
          providerName: 'Provider',
          modelId: 'api-model',
          modelName: 'API model',
          credentialReceipt: { attribution: 'auth', method: 'external-cli' },
          source: { type: 'agent', id: 'local', name: 'Local', icon: null },
          messageRef: { kind: 'agent-session', id: ASSISTANT_MESSAGE_ID }
        }),
        modality: 'language',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        completedAt: 100
      })
    }
    const before = dbh.db.select().from(aiUsageRecordTable).all()
    const stats = aiUsageRecordService.stats(
      AiUsageRecordStatsQuerySchema.parse({ from: 90, to: 110, groupBy: 'model', metric: 'tokens', currency: 'USD' })
    )
    expect(stats.totals).toMatchObject({ requestCount: 3, totalTokens: 45 })
    expect(aiUsageRecordService.list({ limit: 100 }).items).toHaveLength(3)
    const query = { from: 90, to: 110, scope: 'turn' as const, limit: 1 }
    const first = aiUsageRecordService.listLocalUsage(query)
    const second = aiUsageRecordService.listLocalUsage({ ...query, cursor: first.nextCursor })
    expect(first.nextCursor).toBeDefined()
    expect(second.nextCursor).toBeUndefined()
    const items = [...first.items, ...second.items]
    expect(items.find((row) => row.scope === 'turn')).toMatchObject({ summary, agentName: 'Local' })
    expect(items.find((row) => row.scope === 'legacy-turn')).toMatchObject({ legacyTokens: 15, summary: null })
    expect(aiUsageRecordService.listLocalUsage({ ...query, from: 101 })).toEqual({ items: [], nextCursor: undefined })
    expect(dbh.db.select().from(aiUsageRecordTable).all()).toEqual(before)
    agentSessionMessageService.updateSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID, {
      data: { parts: [], localTurnUsage: { ...summary, usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } } }
    })
    expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.localTurnUsage).toEqual(
      summary
    )
    await seedSession({ id: 'native-fork', name: 'Fork', orderKey: 'a1' })
    const source = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, ASSISTANT_MESSAGE_ID))
      .get()!
    application
      .get('DbService')
      .withWriteTx((tx) =>
        agentSessionMessageService.insertForkMessagesTx(tx, 'native-fork', [
          { ...source, data: { ...source.data, parts: [] }, id: FILE_ENTRY_ID }
        ])
      )
    expect(
      agentSessionMessageService.getSessionMessage('native-fork', FILE_ENTRY_ID).data.localTurnUsage
    ).toBeUndefined()
  })

  it('includes non-gateway local agent turns in unified stats, timeline, and list without double-counting gateway turns', async () => {
    const localAgentId = 'local-claude-agent'
    await dbh.db.insert(agentTable).values({
      id: localAgentId,
      type: 'agent',
      name: 'Claude Reviewer',
      instructions: '',
      orderKey: 'a0'
    })
    agentProviderService.setBindingTx(dbh.db, localAgentId, { enabled: true, presetId: 'claude' })
    const localSessionId = 'local-claude-session'
    await seedSession({ id: localSessionId, agentId: localAgentId, name: 'Local Review', orderKey: 'a2' })

    const baseTs = Date.UTC(2026, 5, 10, 12, 0, 0)
    // Regular provider call (100 tokens, $0.01, cacheRead=20, noCache=60)
    aiUsageRecordService.recordInvocation({
      requestId: 'provider-req-1',
      context: createAiUsageCaptureContext({
        providerId: 'openai',
        providerName: 'OpenAI',
        modelId: 'openai::gpt-4o',
        modelName: 'GPT-4o',
        credentialReceipt: { attribution: 'unknown' },
        source: { type: 'assistant', id: 'assistant-1', name: 'Helper', icon: null },
        messageRef: null
      }),
      modality: 'language',
      usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100, noCacheTokens: 60, cacheReadTokens: 20 },
      localEstimate: { amount: 0.01, breakdown: { input: 0.005, output: 0.005 } },
      completedAt: baseTs
    })
    // Legacy local-agent row in ai_usage_record (200 tokens)
    aiUsageRecordService.recordInvocation({
      requestId: 'legacy-local-req-1',
      context: createAiUsageCaptureContext({
        providerId: 'local-agent:codex',
        providerName: 'Codex',
        modelId: 'gpt-5-codex',
        modelName: 'gpt-5-codex',
        credentialReceipt: { attribution: 'auth', method: 'external-cli' },
        source: { type: 'agent', id: 'codex-agent', name: 'Codex Agent', icon: null },
        messageRef: null
      }),
      modality: 'language',
      usage: { inputTokens: 150, outputTokens: 50, totalTokens: 200 },
      completedAt: baseTs + 1_000
    })
    // Non-gateway native local agent turn (400 tokens, cacheRead=150, cacheWrite=50, noCache=100)
    agentSessionMessageService.saveMessage({
      sessionId: localSessionId,
      localTurnUsage: {
        nativeSessionId: 'claude-native-1',
        model: 'claude-sonnet-4-5',
        reportedAt: baseTs + 2_000,
        correlation: 'unknown',
        usage: {
          inputTokens: 300,
          outputTokens: 100,
          totalTokens: 400,
          noCacheTokens: 100,
          cacheReadTokens: 150,
          cacheWriteTokens: 50
        }
      },
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        data: { parts: [] },
        messageSnapshot: { id: localAgentId, name: 'Claude Reviewer', emoji: '🤖' }
      }
    })
    // Gateway-correlated native turn (999 tokens) — must NOT be double-counted in all/local-agent
    agentSessionMessageService.saveMessage({
      sessionId: localSessionId,
      localTurnUsage: {
        nativeSessionId: 'claude-native-1',
        model: 'claude-sonnet-4-5',
        reportedAt: baseTs + 3_000,
        correlation: 'gateway',
        usage: { inputTokens: 700, outputTokens: 299, totalTokens: 999 }
      },
      message: {
        id: FILE_ENTRY_ID,
        role: 'assistant',
        data: { parts: [] },
        messageSnapshot: { id: localAgentId, name: 'Claude Reviewer', emoji: '🤖' }
      }
    })

    const range = { from: baseTs - 1_000, to: baseTs + 10_000, currency: 'USD' as const, metric: 'tokens' as const }

    // Default / provider scope keeps only regular provider calls
    const providerStats = aiUsageRecordService.stats(
      AiUsageRecordStatsQuerySchema.parse({ ...range, groupBy: 'provider' })
    )
    expect(providerStats.totals).toMatchObject({ requestCount: 1, totalTokens: 100, totalCacheReadTokens: 20 })

    // Local-agent scope counts non-gateway native turn + legacy local-agent row, excluding gateway-correlated turn
    const localStats = aiUsageRecordService.stats(
      AiUsageRecordStatsQuerySchema.parse({ ...range, scope: 'local-agent', groupBy: 'provider' })
    )
    expect(localStats.totals).toMatchObject({
      requestCount: 0,
      turnCount: 2,
      totalTokens: 600,
      totalNoCacheTokens: 100,
      totalCacheReadTokens: 150,
      totalCacheWriteTokens: 50
    })
    expect(localStats.buckets).toEqual([
      expect.objectContaining({
        groupBy: 'provider',
        providerId: 'local-agent:claude',
        providerName: 'Claude Code',
        totalTokens: 400
      }),
      expect.objectContaining({
        groupBy: 'provider',
        providerId: 'local-agent:codex',
        providerName: 'Codex',
        totalTokens: 200
      })
    ])

    // Source grouping attributes native turns to the local agent
    const localSourceStats = aiUsageRecordService.stats(
      AiUsageRecordStatsQuerySchema.parse({ ...range, scope: 'local-agent', groupBy: 'source' })
    )
    expect(localSourceStats.buckets).toContainEqual(
      expect.objectContaining({
        groupBy: 'source',
        sourceType: 'agent',
        sourceId: localAgentId,
        sourceName: 'Claude Reviewer',
        totalTokens: 400
      })
    )

    // Provider scope stays isolated from native turns
    const providerModelStats = aiUsageRecordService.stats(
      AiUsageRecordStatsQuerySchema.parse({ ...range, scope: 'provider', groupBy: 'model' })
    )
    expect(providerModelStats.totals).toMatchObject({
      requestCount: 1,
      turnCount: 0,
      totalTokens: 100
    })
    expect(providerModelStats.buckets.map((bucket) => (bucket.groupBy === 'model' ? bucket.modelId : null))).toEqual([
      'openai::gpt-4o'
    ])

    // Local-agent scope includes only non-gateway native turns (never the 999-token gateway turn)
    expect(localStats.totals).toMatchObject({
      requestCount: 0,
      turnCount: 2,
      totalTokens: 600
    })

    // Local-agent timeline stays disjoint from provider scope
    const localTimeline = aiUsageRecordService.timeline(
      AiUsageRecordTimelineQuerySchema.parse({ ...range, scope: 'local-agent', groupBy: 'provider' })
    )
    expect(localTimeline.buckets).toHaveLength(2)
    expect(localTimeline.buckets.reduce((sum, b) => sum + b.totalTokens, 0)).toBe(600)

    // Unified list supports sorting & keyset pagination
    const page1 = aiUsageRecordService.list({
      scope: 'local-agent',
      from: range.from,
      to: range.to,
      sortBy: 'totalTokens',
      sortOrder: 'desc',
      limit: 1
    })
    expect(page1.total).toBe(2)
    expect(page1.items).toHaveLength(1)
    expect(page1.items[0]).toMatchObject({
      recordKind: 'local-turn',
      requestCount: 0,
      providerId: 'local-agent:claude',
      providerName: 'Claude Code',
      modelId: 'claude-sonnet-4-5',
      totalTokens: 400
    })
    expect(page1.nextCursor).toBeDefined()
    const page2 = aiUsageRecordService.list({
      scope: 'local-agent',
      from: range.from,
      to: range.to,
      sortBy: 'totalTokens',
      sortOrder: 'desc',
      limit: 1,
      cursor: page1.nextCursor
    })
    expect(page2.items).toHaveLength(1)
    expect(page2.items[0]).toMatchObject({ providerId: 'local-agent:codex', totalTokens: 200 })
    expect(page2.nextCursor).toBeUndefined()

    // Local usage summary aggregates per-agent totals, models, cache tokens, and native vs gateway turn counts
    const summary = aiUsageRecordService.localUsageSummary({ from: range.from, to: range.to })
    expect(summary.totals).toMatchObject({
      agentCount: 2,
      turnCount: 3,
      totalTokens: 1599,
      noCacheTokens: 100,
      cacheReadTokens: 150,
      cacheWriteTokens: 50
    })
    expect(summary.agents[0]).toMatchObject({
      agentName: 'Claude Reviewer',
      presetId: 'claude',
      turnCount: 2,
      nativeTurnCount: 1,
      gatewayTurnCount: 1,
      totalTokens: 1399,
      models: [{ model: 'claude-sonnet-4-5', turnCount: 2, totalTokens: 1399 }]
    })
    expect(summary.agents[1]).toMatchObject({
      agentName: 'Codex Agent',
      presetId: 'codex',
      turnCount: 1,
      totalTokens: 200
    })
    // Filtering listLocalUsage by stable agentKey isolates that agent's turns
    const filteredLocal = aiUsageRecordService.listLocalUsage({
      from: range.from,
      to: range.to,
      scope: 'turn',
      agentKey: `agent:${localAgentId}`,
      limit: 10
    })
    expect(filteredLocal.items).toHaveLength(2)
    expect(filteredLocal.items.every((item) => item.agentName === 'Claude Reviewer')).toBe(true)
  })

  it('excludes historical unknown turns backed by provider invocations and groups summaries by stable agent id', async () => {
    const reviewerOneId = 'reviewer-agent-1'
    const reviewerTwoId = 'reviewer-agent-2'
    await dbh.db.insert(agentTable).values([
      { id: reviewerOneId, type: 'agent', name: 'Reviewer', instructions: '', orderKey: 'a0' },
      { id: reviewerTwoId, type: 'agent', name: 'Reviewer', instructions: '', orderKey: 'a1' }
    ])
    const sessionOneId = 'reviewer-session-1'
    const sessionTwoId = 'reviewer-session-2'
    await seedSession({ id: sessionOneId, agentId: reviewerOneId, name: 'Review One', orderKey: 'a2' })
    await seedSession({ id: sessionTwoId, agentId: reviewerTwoId, name: 'Review Two', orderKey: 'a3' })

    const baseTs = Date.UTC(2026, 6, 1, 12, 0, 0)
    // Historical turn marked 'unknown' that actually has a linked gateway provider invocation
    const gatewayMsgId = '019606a0-0000-7000-8000-000000000101'
    agentSessionMessageService.saveMessage({
      sessionId: sessionOneId,
      localTurnUsage: {
        nativeSessionId: 'native-rev-1',
        model: 'gpt-5-codex',
        reportedAt: baseTs,
        correlation: 'unknown',
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 }
      },
      message: {
        id: gatewayMsgId,
        role: 'assistant',
        data: { parts: [] },
        messageSnapshot: { id: reviewerOneId, name: 'Old Reviewer Name' }
      }
    })
    aiUsageRecordService.recordInvocation({
      requestId: 'gateway-backed-req',
      context: createAiUsageCaptureContext({
        providerId: 'openai',
        providerName: 'OpenAI',
        modelId: 'openai::gpt-5-codex',
        modelName: 'gpt-5-codex',
        credentialReceipt: { attribution: 'unknown' },
        source: { type: 'agent', id: reviewerOneId, name: 'Reviewer', icon: null },
        messageRef: { kind: 'agent-session', id: gatewayMsgId }
      }),
      modality: 'language',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      completedAt: baseTs
    })
    // Pure native turn for the second agent sharing the same display name "Reviewer"
    agentSessionMessageService.saveMessage({
      sessionId: sessionTwoId,
      localTurnUsage: {
        nativeSessionId: 'native-rev-2',
        model: 'claude-sonnet-4-5',
        reportedAt: baseTs + 1_000,
        correlation: 'unknown',
        usage: { inputTokens: 200, outputTokens: 100, totalTokens: 300 }
      },
      message: {
        id: '019606a0-0000-7000-8000-000000000102',
        role: 'assistant',
        data: { parts: [] }
      }
    })

    const range = { from: baseTs - 1_000, to: baseTs + 10_000, currency: 'USD' as const, metric: 'tokens' as const }
    const providerStats = aiUsageRecordService.stats(
      AiUsageRecordStatsQuerySchema.parse({ ...range, scope: 'provider', groupBy: 'provider' })
    )
    expect(providerStats.totals).toMatchObject({ requestCount: 1, turnCount: 0, totalTokens: 150 })
    const localStats = aiUsageRecordService.stats(
      AiUsageRecordStatsQuerySchema.parse({ ...range, scope: 'local-agent', groupBy: 'provider' })
    )
    // Only the 300-token non-gateway turn is counted in local-agent scope
    expect(localStats.totals).toMatchObject({ requestCount: 0, turnCount: 1, totalTokens: 300 })

    const summary = aiUsageRecordService.localUsageSummary({ from: range.from, to: range.to })
    expect(summary.agents).toHaveLength(2)
    const firstCard = summary.agents.find((agent) => agent.agentKey === `agent:${reviewerOneId}`)
    const secondCard = summary.agents.find((agent) => agent.agentKey === `agent:${reviewerTwoId}`)
    expect(firstCard).toMatchObject({
      agentName: 'Reviewer',
      turnCount: 1,
      gatewayTurnCount: 1,
      nativeTurnCount: 0
    })
    expect(secondCard).toMatchObject({
      agentName: 'Reviewer',
      turnCount: 1,
      gatewayTurnCount: 0,
      nativeTurnCount: 1
    })

    // Details list agrees with summary's gateway attribution for message-linked historical turns
    const drawerOne = aiUsageRecordService.listLocalUsage({
      from: range.from,
      to: range.to,
      scope: 'turn',
      agentKey: `agent:${reviewerOneId}`,
      limit: 10
    })
    expect(drawerOne.items).toHaveLength(1)
    expect(drawerOne.items[0]?.summary?.correlation).toBe('gateway')

    const drawerTwo = aiUsageRecordService.listLocalUsage({
      from: range.from,
      to: range.to,
      scope: 'turn',
      agentKey: `agent:${reviewerTwoId}`,
      limit: 10
    })
    expect(drawerTwo.items).toHaveLength(1)
    expect(drawerTwo.items[0]?.id).toBe('019606a0-0000-7000-8000-000000000102')
    expect(drawerTwo.items[0]?.agentName).toBe('Reviewer')
  })

  it('keeps historical turns and session costs attributed to the immutable snapshot agent after session reassignment', async () => {
    const agentAId = 'snapshot-agent-a'
    const agentBId = 'snapshot-agent-b'
    await dbh.db.insert(agentTable).values([
      { id: agentAId, type: 'agent', name: 'Agent A', instructions: '', orderKey: 'a0' },
      { id: agentBId, type: 'agent', name: 'Agent B', instructions: '', orderKey: 'a1' }
    ])
    const sharedSessionId = 'reassigned-session-1'
    await seedSession({ id: sharedSessionId, agentId: agentAId, name: 'Shared Session', orderKey: 'a2' })

    const ts = Date.UTC(2026, 6, 2, 12, 0, 0)
    agentSessionMessageService.saveMessage({
      sessionId: sharedSessionId,
      localTurnUsage: {
        nativeSessionId: 'native-reassigned-1',
        model: 'claude-sonnet-4-5',
        reportedAt: ts,
        correlation: 'unknown',
        usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 }
      },
      localSessionCost: {
        nativeSessionId: 'native-reassigned-1',
        reportedAt: ts,
        cost: { amount: 1.5, currency: 'USD' }
      },
      message: {
        id: '019606a0-0000-7000-8000-000000000201',
        role: 'assistant',
        data: { parts: [] },
        messageSnapshot: { id: agentAId, name: 'Agent A' }
      }
    })

    // Simulate reassigning the session to Agent B and deleting Agent A.
    await dbh.db.update(agentSessionTable).set({ agentId: agentBId }).where(eq(agentSessionTable.id, sharedSessionId))
    await dbh.db.delete(agentTable).where(eq(agentTable.id, agentAId))

    const range = { from: ts - 1_000, to: ts + 10_000 }
    const summary = aiUsageRecordService.localUsageSummary(range)
    expect(summary.agents).toHaveLength(1)
    expect(summary.agents[0]).toMatchObject({
      agentKey: `agent:${agentAId}`,
      agentName: 'Agent A',
      turnCount: 1,
      totalTokens: 200,
      sessionCosts: [{ currency: 'USD', amount: 1.5, sessionCount: 1 }]
    })

    const drawerA = aiUsageRecordService.listLocalUsage({
      ...range,
      scope: 'turn',
      agentKey: `agent:${agentAId}`,
      limit: 10
    })
    expect(drawerA.items).toHaveLength(1)
    expect(drawerA.items[0]?.agentName).toBe('Agent A')

    const localSourceStats = aiUsageRecordService.stats(
      AiUsageRecordStatsQuerySchema.parse({
        ...range,
        scope: 'local-agent',
        groupBy: 'source',
        currency: 'USD',
        metric: 'tokens'
      })
    )
    expect(localSourceStats.buckets).toEqual([
      expect.objectContaining({
        groupBy: 'source',
        sourceType: 'agent',
        sourceId: agentAId,
        sourceName: 'Agent A',
        totalTokens: 200
      })
    ])
  })

  it('reads the latest native cumulative cost as a snapshot, retaining zero, unknown and currency changes', () => {
    for (const [id, reportedAt, cost] of [
      [ASSISTANT_MESSAGE_ID, 100, { amount: 4, currency: 'EUR' }],
      [FILE_ENTRY_ID, 101, { amount: 0, currency: 'JPY' }]
    ] as const) {
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        localSessionCost: { nativeSessionId: 'native', reportedAt, cost },
        message: { id, role: 'assistant', data: { parts: [] } }
      })
    }
    const query = { from: 90, to: 110, scope: 'session-cost' as const, limit: 25 }
    expect(aiUsageRecordService.listLocalUsage(query).items.map((item) => item.cost)).toEqual([
      { amount: 0, currency: 'JPY' }
    ])
    agentSessionMessageService.saveSessionCost(SESSION_ID, { nativeSessionId: 'native', reportedAt: 102, cost: null })
    expect(aiUsageRecordService.listLocalUsage(query).items.map((item) => item.cost)).toEqual([null])
    expect(dbh.db.select().from(aiUsageRecordTable).all()).toEqual([])
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: {
          parts: [],
          localTurnUsage: {
            nativeSessionId: 'forged',
            model: null,
            reportedAt: 100,
            correlation: 'unknown',
            usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }
          }
        }
      }
    })
    expect(
      agentSessionMessageService.getSessionMessage(SESSION_ID, USER_MESSAGE_ID).data.localTurnUsage
    ).toBeUndefined()
  })

  it.each([
    ['turn', 'agent_session_message_local_turn_usage_idx'],
    ['session-cost', 'agent_session_message_local_session_cost_idx']
  ] as const)('reads %s local usage through its date index instead of scanning every message', (scope, index) => {
    const plan: string[] = []
    const prepare = dbh.sqlite.prepare.bind(dbh.sqlite)
    const spy = vi.spyOn(dbh.sqlite, 'prepare').mockImplementation((source: string) => {
      const statement = prepare(source)
      if (!source.includes('WITH native AS')) return statement
      const all = statement.all.bind(statement)
      statement.all = (...params: unknown[]) => {
        const rows = prepare('EXPLAIN QUERY PLAN ' + source).all(...params) as Array<{ detail: string }>
        plan.push(...rows.map((row) => row.detail))
        return all(...params)
      }
      return statement
    })

    try {
      aiUsageRecordService.listLocalUsage({ from: 0, to: 100, scope, limit: 25 })
    } finally {
      spy.mockRestore()
    }

    expect(plan.some((detail) => detail.startsWith(`SEARCH m USING INDEX ${index} `))).toBe(true)
    expect(plan).not.toContain('SCAN m')
  })

  it('pins a snapshot avatar across message updates and releases it when the file is deleted', () => {
    dbh.db
      .insert(fileEntryTable)
      .values({
        id: FILE_ENTRY_ID,
        name: 'avatar',
        ext: 'webp',
        size: 3,
        origin: 'internal',
        cleanupPolicy: 'delete_when_unreferenced',
        createdAt: 1
      })
      .run()
    const message = {
      id: ASSISTANT_MESSAGE_ID,
      role: 'assistant' as const,
      status: 'success' as const,
      data: { parts: [] },
      messageSnapshot: {
        id: 'agent',
        name: 'Agent',
        emoji: '🤖',
        avatarFileId: FILE_ENTRY_ID,
        model: { id: 'm', name: 'M', provider: 'p' }
      }
    }
    agentSessionMessageService.saveMessage({ sessionId: SESSION_ID, message })
    agentSessionMessageService.saveMessage({ sessionId: SESSION_ID, message })
    expect(
      dbh.db
        .select()
        .from(agentSessionMessageFileRefTable)
        .where(eq(agentSessionMessageFileRefTable.sourceId, ASSISTANT_MESSAGE_ID))
        .all()
    ).toEqual([expect.objectContaining({ fileEntryId: FILE_ENTRY_ID, role: 'author_avatar' })])
    dbh.db.delete(fileEntryTable).where(eq(fileEntryTable.id, FILE_ENTRY_ID)).run()
    expect(
      dbh.db
        .select()
        .from(agentSessionMessageFileRefTable)
        .where(eq(agentSessionMessageFileRefTable.sourceId, ASSISTANT_MESSAGE_ID))
        .all()
    ).toEqual([])
  })

  it('presents imported Codex context as system history without rewriting stored messages', () => {
    const data = {
      parts: [{ type: 'text' as const, text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>Notes</INSTRUCTIONS>' }]
    }
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: USER_MESSAGE_ID, role: 'user', data, status: 'success' }
    })
    expect(agentSessionMessageService.getSessionMessage(SESSION_ID, USER_MESSAGE_ID).role).toBe('user')
    application
      .get('DbService')
      .withWriteTx((tx) =>
        setMessageProvenanceTx(tx, SESSION_ID, USER_MESSAGE_ID, { source: 'codex', sourceOrder: 1, isSetup: true })
      )
    const presented = agentSessionMessageService.getSessionMessage(SESSION_ID, USER_MESSAGE_ID)
    expect(presented.role).toBe('system')
    expect(presented.data.parts?.[0]).toEqual({
      type: 'text',
      text: expect.stringContaining('[Historical project instructions]')
    })
    const stored = dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, USER_MESSAGE_ID))
      .get()
    expect(stored?.role).toBe('user')
    expect(
      dbh.db
        .select({ part: agentSessionMessagePartTable.payload })
        .from(agentSessionMessagePartTable)
        .where(eq(agentSessionMessagePartTable.messageId, USER_MESSAGE_ID))
        .all()
        .map((row) => row.part)
    ).toEqual(data.parts)
  })

  it('settles a tool approval in the stored body without dropping message metadata', () => {
    const localSessionCost = { nativeSessionId: 'native', reportedAt: 1, cost: { currency: 'USD', amount: 0.2 } }
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      localSessionCost,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            { type: 'text', text: 'Running a command' },
            {
              type: 'dynamic-tool',
              toolName: 'bash',
              toolCallId: 'call-approval',
              state: 'approval-requested',
              input: { command: 'ls' },
              approval: { id: 'approval-1' }
            }
          ]
        }
      }
    })

    expect(
      agentSessionMessageService.applyToolApprovalDecision(
        SESSION_ID,
        ASSISTANT_MESSAGE_ID,
        {
          approvalId: 'approval-1',
          approved: true
        },
        'live'
      )
    ).toBe(true)

    const parts = agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts
    expect(parts?.[0]).toEqual({ type: 'text', text: 'Running a command' })
    expect(parts?.[1]).toMatchObject({ toolCallId: 'call-approval', state: 'approval-responded' })
    const [stored] = dbh.db
      .select({ data: agentSessionMessageTable.data })
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, ASSISTANT_MESSAGE_ID))
      .all()
    expect(stored.data).toEqual({ localSessionCost })
  })

  describe('completed part saves', () => {
    const [first, tool, tail] = [
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d101',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d102',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d103'
    ]
    const toolPart = {
      type: 'dynamic-tool' as const,
      toolName: 'bash',
      toolCallId: 'call-1',
      state: 'output-available' as const,
      input: {},
      output: 'x'.repeat(DEFER_TOOL_OUTPUT_BYTES + 1)
    }
    const partRows = () =>
      dbh.db
        .select({
          id: agentSessionMessagePartTable.id,
          seq: agentSessionMessagePartTable.seq,
          updatedAt: agentSessionMessagePartTable.updatedAt
        })
        .from(agentSessionMessagePartTable)
        .where(eq(agentSessionMessagePartTable.messageId, ASSISTANT_MESSAGE_ID))
        .orderBy(agentSessionMessagePartTable.seq)
        .all()
    const searchableText = () =>
      dbh.db
        .select({ text: agentSessionMessageTable.searchableText })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, ASSISTANT_MESSAGE_ID))
        .get()?.text
    const pendingReply = () =>
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'pending', data: { parts: [] } }
      })

    it('archives oversized success metadata without changing the value returned by copy or full detail', () => {
      pendingReply()
      const output = { value: '结果' }
      const resultProviderMetadata = { native: { result: 'x'.repeat(65_536) } }
      const success = {
        type: 'dynamic-tool' as const,
        state: 'output-available' as const,
        input: {},
        toolName: 'run',
        toolCallId: 'call-1',
        output,
        resultProviderMetadata
      }
      agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        order: [tool],
        parts: new Map([[tool, success]]),
        positions: new Map([[tool, 1]])
      })
      const stored = dbh.db
        .select({ payload: agentSessionMessagePartTable.payload })
        .from(agentSessionMessagePartTable)
        .where(eq(agentSessionMessagePartTable.id, tool))
        .get()!.payload
      expect(Buffer.byteLength(JSON.stringify(stored))).toBeLessThan(DEFER_TOOL_OUTPUT_BYTES)
      expect(stored).toMatchObject({ output: { $deferredToolResult: { toolCallId: 'call-1' } } })
      expect(agentSessionMessageService.getSessionToolOutput(SESSION_ID, ASSISTANT_MESSAGE_ID, 'call-1', tool)).toEqual(
        { found: true, output }
      )
      expect(
        agentSessionMessageService.getSessionToolOutputRange(SESSION_ID, ASSISTANT_MESSAGE_ID, 'call-1', 0, tool)
      ).toEqual({
        bytes: Buffer.from(JSON.stringify(output)),
        hasMore: false
      })
      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts).toEqual([
        success
      ])
    })

    it('keeps a failed tool result and its native detail readable under the archived part ID', () => {
      pendingReply()
      const errorText = '错'.repeat(22_000)
      const metadata = { pi: { result: { content: [{ type: 'text', text: errorText }] } } }
      const failure = {
        type: 'dynamic-tool' as const,
        toolName: 'bash',
        toolCallId: 'call-1',
        state: 'output-error' as const,
        input: {},
        errorText,
        resultProviderMetadata: metadata
      }
      agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        order: [tool],
        parts: new Map([[tool, failure]]),
        positions: new Map([[tool, 1]])
      })
      const row = dbh.db
        .select({ payload: agentSessionMessagePartTable.payload })
        .from(agentSessionMessagePartTable)
        .where(eq(agentSessionMessagePartTable.id, tool))
        .get()!
      expect(Buffer.byteLength(JSON.stringify(row.payload))).toBeLessThan(DEFER_TOOL_OUTPUT_BYTES)
      expect(row.payload).toMatchObject({ state: 'output-error' })
      expect(agentSessionMessageService.resolveToolResultMessageId(SESSION_ID, tool, 'call-1')).toBe(
        ASSISTANT_MESSAGE_ID
      )
      expect(agentSessionMessageService.getSessionToolOutput(SESSION_ID, ASSISTANT_MESSAGE_ID, 'call-1')).toMatchObject(
        {
          found: true,
          output: { content: [{ text: errorText }], resultProviderMetadata: metadata }
        }
      )
      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts).toEqual([
        failure
      ])
    })

    it('saves a part at its original position after a later steer commits', () => {
      pendingReply()
      const steer = agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { role: 'user', data: { parts: [{ type: 'text', text: 'Steer' }] } }
      })
      dbh.db.update(agentSessionMessageTable).set({ pos: 11 }).where(eq(agentSessionMessageTable.id, steer.id)).run()
      dbh.db.update(agentSessionTable).set({ lastPos: 11 }).where(eq(agentSessionTable.id, SESSION_ID)).run()

      const timeline = () =>
        dbh.sqlite
          .prepare(
            `SELECT id, pos FROM agent_session_message WHERE session_id = ? AND pos IS NOT NULL
             UNION ALL SELECT id, pos FROM agent_session_message_part WHERE session_id = ? AND pos IS NOT NULL
             ORDER BY pos`
          )
          .all(SESSION_ID, SESSION_ID)

      const order = [first, tool]
      agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        order,
        parts: new Map([[tool, toolPart]]),
        positions: new Map([[tool, 12]])
      })
      expect(timeline()).toEqual([
        { id: steer.id, pos: 11 },
        { id: tool, pos: 12 }
      ])
      expect(partRows().map(({ id }) => id)).toEqual([tool])

      const answer = { type: 'text' as const, text: 'First body' }
      agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        order,
        parts: new Map([[first, answer]]),
        positions: new Map([[first, 10]])
      })
      const expected = [
        { id: first, pos: 10 },
        { id: steer.id, pos: 11 },
        { id: tool, pos: 12 }
      ]
      expect(timeline()).toEqual(expected)
      expect(dbh.db.select({ pos: agentSessionTable.lastPos }).from(agentSessionTable).get()?.pos).toBe(12)

      const corrected = { ...answer, text: 'Corrected body' }
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        partIds: order,
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [corrected, toolPart] }
        }
      })
      expect(timeline()).toEqual(expected)
      expect(agentSessionMessageService.getStoredMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID)).toMatchObject([
        { partId: first, pos: 10, payload: corrected },
        { partId: tool, pos: 12, payload: { output: { $deferredToolResult: { partId: tool, toolCallId: 'call-1' } } } }
      ])
      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts).toEqual([
        corrected,
        toolPart
      ])
    })

    it('cannot write a completed part under another Run', () => {
      pendingReply()
      const answer = { type: 'text' as const, text: 'Original answer' }
      agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        order: [first],
        parts: new Map([[first, answer]])
      })
      const another = agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      expect(() =>
        agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, another.id, {
          order: [first],
          parts: new Map([[first, { type: 'text', text: 'wrong owner' }]])
        })
      ).toThrow('different message')
      expect(agentSessionMessageService.getStoredMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID)).toEqual([
        { partId: first, payload: answer }
      ])
      expect(agentSessionMessageService.getStoredMessageParts(SESSION_ID, another.id)).toEqual([])
    })

    it('writes each completed part alone and settles the reply without rewriting them', () => {
      pendingReply()
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
      const order = [first, tool, tail]
      expect(
        agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
          order,
          parts: new Map([[first, { type: 'text', text: 'first needle' }]])
        })
      ).toBe(true)
      now.mockReturnValue(2_000)
      agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        order,
        parts: new Map([[tool, toolPart]])
      })

      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)).toMatchObject({
        status: 'pending',
        data: { parts: [{ type: 'text', text: 'first needle' }, toolPart] }
      })
      expect(partRows()).toEqual([
        { id: first, seq: 0, updatedAt: 1_000 },
        { id: tool, seq: 1, updatedAt: 2_000 }
      ])
      expect(searchableText()).toBe('first needle')
      expect(
        dbh.db
          .select()
          .from(agentSessionToolOutputTable)
          .where(eq(agentSessionToolOutputTable.toolCallId, 'call-1'))
          .all()
      ).toHaveLength(1)

      now.mockReturnValue(3_000)
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        partIds: order,
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'first needle' }, toolPart, { type: 'text', text: 'tail' }] }
        }
      })
      expect(partRows()).toEqual([
        { id: first, seq: 0, updatedAt: 1_000 },
        { id: tool, seq: 1, updatedAt: 2_000 },
        { id: tail, seq: 2, updatedAt: 3_000 }
      ])
      expect(searchableText()).toBe('first needle\ntail')
    })

    it.each(['removed', 'inline'] as const)(
      'cleans a %s output while retaining other completed tool outputs',
      (mode) => {
        pendingReply()
        const retained = { ...toolPart, toolCallId: 'retained-call' }
        agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
          order: [first, tool, tail],
          parts: new Map([
            [first, toolPart],
            [tool, retained]
          ])
        })
        const before = dbh.db
          .select()
          .from(agentSessionToolOutputTable)
          .where(eq(agentSessionToolOutputTable.toolCallId, 'retained-call'))
          .get()
        const replacement =
          mode === 'removed'
            ? { type: 'text' as const, text: 'replacement answer' }
            : { ...toolPart, output: 'small replacement' }
        const replacementId = mode === 'removed' ? tail : first
        agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
          order: [tool, replacementId],
          parts: new Map([[replacementId, replacement]])
        })
        expect(dbh.db.select().from(agentSessionToolOutputTable).all()).toEqual([before])
        expect(agentSessionMessageService.getSessionToolOutput(SESSION_ID, ASSISTANT_MESSAGE_ID, 'call-1')).toEqual(
          mode === 'removed' ? { found: false } : { found: true, output: 'small replacement' }
        )
        expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts).toEqual([
          retained,
          replacement
        ])
        agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          partIds: [tool, replacementId],
          message: {
            id: ASSISTANT_MESSAGE_ID,
            role: 'assistant',
            status: 'success',
            data: { parts: [retained, replacement] }
          }
        })
        expect(dbh.db.select().from(agentSessionToolOutputTable).all()).toHaveLength(1)
      }
    )

    it('moves saved parts to a new order without colliding positions', () => {
      pendingReply()
      const parts = new Map([
        [first, { type: 'text' as const, text: 'one' }],
        [tail, { type: 'text' as const, text: 'two' }]
      ])
      agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        order: [first, tail],
        parts
      })
      agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        order: [tool, tail, first],
        parts: new Map()
      })

      expect(partRows().map((row) => row.id)).toEqual([tail, first])
      expect(searchableText()).toBe('two\none')
    })

    it('refuses part saves after the reply settles or is deleted', () => {
      pendingReply()
      const late = { order: [first], parts: new Map([[first, { type: 'text' as const, text: 'late' }]]) }
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'paused', data: { parts: [] } }
      })
      expect(agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, late)).toBe(false)
      agentSessionMessageService.deleteSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
      expect(agentSessionMessageService.saveCompletedMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, late)).toBe(false)
      expect(partRows()).toEqual([])
    })
  })

  it('reports message existence per session', async () => {
    await seedSession({ id: 'session-2', name: 'Other', orderKey: 'a1' })
    expect(agentSessionMessageService.hasSessionMessages(SESSION_ID)).toBe(false)

    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: USER_MESSAGE_ID, role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'hi' }] } }
    })

    expect(agentSessionMessageService.hasSessionMessages(SESSION_ID)).toBe(true)
    expect(agentSessionMessageService.hasSessionMessages(SESSION_ID, USER_MESSAGE_ID)).toBe(false)
    expect(agentSessionMessageService.hasSessionMessages('session-2')).toBe(false)
  })

  it('keeps WorkBuddy causal order across pages, anchors, forks and native continuation', async () => {
    const base = Date.UTC(2026, 0, 1)
    const ids = ['wb-user', 'wb-call', 'wb-result', 'wb-answer']
    const times = [base, base + 200, base + 9, base + 300]
    const importedContext = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId: SESSION_ID,
      runtimeKind: 'claude-code',
      nativeThreadId: 'imported-token',
      status: 'active'
    })
    const nativeContext = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId: SESSION_ID,
      runtimeKind: 'claude-code',
      nativeThreadId: 'native-token',
      status: 'active'
    })
    application.get('DbService').withWriteTx((tx) => {
      agentSessionMessageService.importMessagesTx(
        tx,
        SESSION_ID,
        ids.map((id, sourceOrder) => ({
          id,
          role: sourceOrder === 0 ? 'user' : 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: id }] },
          createdAt: times[sourceOrder],
          updatedAt: times[sourceOrder],
          contextId: importedContext.id,
          provenance: { source: 'workbuddy', sourceOrder }
        }))
      )
    })
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      nativeContextId: nativeContext.id,
      nativeThreadId: 'native-token',
      message: { id: USER_MESSAGE_ID, role: 'user', data: { parts: [{ type: 'text', text: 'continue' }] } }
    })
    const read: string[] = []
    let cursor: string | undefined
    do {
      const page = agentSessionMessageService.listSessionMessages(SESSION_ID, { limit: 2, cursor })
      read.push(...page.items.map((row) => row.id))
      cursor = page.nextCursor
    } while (cursor)
    expect(read.reverse()).toEqual([...ids, USER_MESSAGE_ID])
    expect(
      agentSessionMessageService
        .listSessionMessages(SESSION_ID, { messageId: 'wb-result', limit: 2 })
        .items.map((row) => row.id)
    ).toEqual(['wb-result', 'wb-call'])
    expect(agentSessionMessageService.getLastRuntimeResumeToken(SESSION_ID)).toBe('native-token')
    const prefix = agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, 'wb-result')!
    expect(prefix.map((row) => row.id)).toEqual(ids.slice(0, 3))
    expect(prefix.map((row) => row.createdAt)).toEqual(times.slice(0, 3))
    await seedSession({ id: 'wb-copy', name: 'Copy', orderKey: 'wb-copy' })
    application.get('DbService').withWriteTx((tx) =>
      agentSessionMessageService.insertForkMessagesTx(
        tx,
        'wb-copy',
        prefix.map((row) => ({ ...row, id: row.id + '-copy', partIds: row.partIds?.map((id) => id + '-copy') }))
      )
    )
    expect(
      agentSessionMessageService.listSessionMessages('wb-copy').items.map((row) => row.provenance?.sourceOrder)
    ).toEqual([2, 1, 0])

    const prepare = vi.spyOn(dbh.sqlite, 'prepare')
    agentSessionMessageService.listSessionMessages(SESSION_ID, { limit: 1 })
    const smallPageQueries = prepare.mock.calls.length
    prepare.mockClear()
    agentSessionMessageService.listSessionMessages(SESSION_ID, { limit: 4 })
    expect(prepare.mock.calls.length).toBe(smallPageQueries)
    prepare.mockRestore()
    const query = dbh.db
      .select({ id: agentSessionMessageTable.id })
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.sessionId, SESSION_ID))
      .orderBy(...sessionMessageOrdering(dbh.db, SESSION_ID).orderBy)
      .limit(2)
      .toSQL()
    const plan = dbh.sqlite.prepare('EXPLAIN QUERY PLAN ' + query.sql).all(...query.params)
    expect(JSON.stringify(plan)).toContain('SEARCH app_state USING INDEX sqlite_autoindex_app_state_1 (key=?)')

    expect(
      agentSessionMessageService.replaceMessageParts(SESSION_ID, 'wb-call', [{ type: 'text', text: 'Edited' }])
        .provenance
    ).toEqual({ source: 'workbuddy', sourceOrder: 1 })
    agentSessionMessageService.deleteSessionMessage(SESSION_ID, 'wb-result')
    expect(
      dbh.db
        .select()
        .from(appStateTable)
        .where(eq(appStateTable.key, 'conversation-import:message:' + SESSION_ID + ':wb-result'))
        .get()
    ).toBeUndefined()
    const edit = agentSessionMessageService.readEditSnapshotTx(dbh.db, SESSION_ID, 'wb-user')
    application
      .get('DbService')
      .withWriteTx((tx) => agentSessionMessageService.replaceEditBranchTx(tx, SESSION_ID, edit.plan))
    expect(agentSessionMessageService.listSessionMessages(SESSION_ID).items).toEqual([])
    expect(
      dbh.db
        .select()
        .from(appStateTable)
        .all()
        .map((row) => row.key)
        .sort()
    ).toEqual(
      ids
        .slice(0, 3)
        .map((id) => 'conversation-import:message:wb-copy:' + id + '-copy')
        .sort()
    )
  })

  describe('history task plans', () => {
    const createTask = (subject: string): CherryMessagePart => ({
      type: 'dynamic-tool',
      toolCallId: 'create',
      toolName: 'TaskCreate',
      state: 'output-available',
      input: { subject },
      output: { task: { id: '24' } }
    })
    const completeTask: CherryMessagePart = {
      type: 'dynamic-tool',
      toolCallId: 'complete',
      toolName: 'TaskUpdate',
      state: 'output-available',
      input: { taskId: '24', status: 'completed' },
      output: { success: true }
    }
    const taskPlan = (content: string, status: 'pending' | 'completed'): CherryMessagePart => ({
      type: 'data-agent-plan',
      id: 'task-plan',
      data: { entries: [{ id: '24', content, status }] }
    })

    function assistant(id: string, createdAt: number, ...parts: CherryMessagePart[]) {
      return {
        id,
        role: 'assistant' as const,
        status: 'success' as const,
        data: { parts },
        createdAt,
        updatedAt: createdAt
      }
    }

    it.each(['Verify plan title order', '20261216'])('keeps "%s" despite inverted timestamps (#27831)', (subject) => {
      application.get('DbService').withWriteTx((tx) => {
        agentSessionMessageService.importMessagesTx(tx, SESSION_ID, [
          {
            id: 'claude-user',
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'Verify the plan' }] },
            createdAt: 50,
            updatedAt: 50,
            provenance: { source: 'claude-code', sourceOrder: 0 }
          },
          {
            ...assistant('claude-z-create', 200, createTask(subject)),
            provenance: { source: 'claude-code', sourceOrder: 1 }
          },
          {
            ...assistant('claude-a-complete', 100, completeTask),
            provenance: { source: 'claude-code', sourceOrder: 2 }
          }
        ])
      })

      const deferred = agentSessionMessageService.listSessionMessages(SESSION_ID, { deferToolOutputs: true })
      for (const { items } of [deferred, agentSessionMessageService.listSessionMessages(SESSION_ID)]) {
        expect(items.map((row) => row.id)).toEqual(['claude-a-complete', 'claude-z-create', 'claude-user'])
        expect(items[1].data.parts?.at(-1)).toEqual(taskPlan(subject, 'pending'))
        expect(items[0].data.parts?.at(-1)).toEqual(taskPlan(subject, 'completed'))
      }
      expect(deferred.items[0].partIds?.at(-1)).toBe('task-plan:claude-a-complete')
      expect(deferred.items[0].partPositions?.at(-1)).toBeNull()

      const single = agentSessionMessageService.getSessionMessage(SESSION_ID, 'claude-a-complete')
      expect(single?.data.parts?.filter((part) => part.type === 'data-agent-plan')).toEqual([])
      const deferredSingle = agentSessionMessageService.getSessionMessage(SESSION_ID, 'claude-a-complete', {
        deferToolOutputs: true
      })
      expect(deferredSingle?.data.parts?.at(-1)).toEqual(taskPlan('24', 'completed'))
    })

    it.each(['Verify the plan', '20261216', '24'])('keeps "%s" after a backdated description update', (subject) => {
      const update: CherryMessagePart = {
        type: 'dynamic-tool',
        toolCallId: 'progress',
        toolName: 'TaskUpdate',
        state: 'output-available',
        input: { taskId: '24', description: 'Check both history readers', status: 'in_progress' },
        output: { success: true }
      }
      const messages = [
        assistant('create', 200, createTask(subject)),
        assistant('progress', 100, update),
        assistant('complete', 300, completeTask)
      ]
      application.get('DbService').withWriteTx((tx) => {
        agentSessionMessageService.importMessagesTx(
          tx,
          SESSION_ID,
          messages.map((message, sourceOrder) => ({ ...message, provenance: { source: 'claude-code', sourceOrder } }))
        )
      })

      for (const deferToolOutputs of [false, true]) {
        const { items } = agentSessionMessageService.listSessionMessages(SESSION_ID, { deferToolOutputs })
        const completion = items.find((item) => item.id === 'complete')
        expect(completion?.data.parts?.at(-1)).toMatchObject({
          type: 'data-agent-plan',
          data: {
            entries: [{ id: '24', content: subject, activeForm: 'Check both history readers', status: 'completed' }]
          }
        })
      }
    })

    it('replays an imported creation before a native completion with an earlier timestamp', () => {
      application.get('DbService').withWriteTx((tx) => {
        agentSessionMessageService.importMessagesTx(tx, SESSION_ID, [
          {
            ...assistant('imported-create', 200, createTask('Imported task')),
            provenance: { source: 'claude-code', sourceOrder: 0 }
          }
        ])
      })
      insertAgentSessionMessages(dbh.db, { sessionId: SESSION_ID, ...assistant('native-update', 100, completeTask) })
      linkSessionMessageChain(dbh.db, SESSION_ID, ['imported-create', 'native-update'])

      const { items } = agentSessionMessageService.listSessionMessages(SESSION_ID, { deferToolOutputs: true })
      expect(items.map((row) => row.id)).toEqual(['native-update', 'imported-create'])
      expect(items[0].data.parts?.at(-1)).toEqual(taskPlan('Imported task', 'completed'))
    })

    it('uses ID order for native timestamp ties and carries task titles forward without duplicating persisted plans', () => {
      const todoPlan: CherryMessagePart = {
        type: 'data-agent-plan',
        id: 'task-plan',
        data: { entries: [{ id: 'todo:0:Settled todo', content: 'Settled todo', status: 'completed' }] }
      }
      const rows = [
        assistant('native-1-create', 100, createTask('Native task'), taskPlan('Native task', 'pending')),
        assistant('native-2-update', 100, completeTask),
        assistant(
          'native-3-todo',
          200,
          {
            type: 'dynamic-tool',
            toolCallId: 'todo',
            toolName: 'TodoWrite',
            state: 'output-available',
            input: { todos: [{ content: 'Settled todo', status: 'completed' }] },
            output: { success: true }
          },
          todoPlan
        )
      ]
      insertAgentSessionMessages(
        dbh.db,
        rows.map((row) => ({ ...row, sessionId: SESSION_ID }))
      )
      linkSessionMessageChain(
        dbh.db,
        SESSION_ID,
        rows.map((row) => row.id)
      )

      const { items } = agentSessionMessageService.listSessionMessages(SESSION_ID, { deferToolOutputs: true })
      expect(items.map((row) => row.id)).toEqual(['native-3-todo', 'native-2-update', 'native-1-create'])
      expect(items[2].data.parts?.filter((part) => part.type === 'data-agent-plan')).toEqual([
        taskPlan('Native task', 'pending')
      ])
      expect(items[1].data.parts?.at(-1)).toEqual(taskPlan('Native task', 'completed'))
      expect(items[0].data.parts?.filter((part) => part.type === 'data-agent-plan')).toEqual([todoPlan])
    })
  })

  it('refreshes imported history count once after deleting an edit tail', () => {
    application.get('DbService').withWriteTx((tx) => {
      setImportedMetadataTx(tx, SESSION_ID, { source: 'claude-code', originalSessionId: 'tail-source' })
      agentSessionMessageService.importMessagesTx(
        tx,
        SESSION_ID,
        Array.from({ length: 32 }, (_, index) => ({
          id: 'tail-' + index,
          role: index === 0 || index === 8 ? 'user' : 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text' as const, text: 'History ' + index }] },
          createdAt: index,
          updatedAt: index,
          provenance: { source: 'claude-code' as const, sourceOrder: index }
        }))
      )
      queueImportedHistoryTx(tx, SESSION_ID, 'af21c360-e55a-4ad7-bfb1-31d676a946ec', 32)
    })
    const snapshot = agentSessionMessageService.readEditSnapshotTx(dbh.db, SESSION_ID, 'tail-8')
    const prepare = vi.spyOn(dbh.sqlite, 'prepare')
    application
      .get('DbService')
      .withWriteTx((tx) => agentSessionMessageService.replaceEditBranchTx(tx, SESSION_ID, snapshot.plan))
    const countQueries = prepare.mock.calls.filter(([query]) =>
      /select count\(\*\).*agent_session_message/i.test(query)
    )
    expect(countQueries).toHaveLength(1)
    prepare.mockRestore()
    expect(
      agentSessionMessageService
        .listSessionMessages(SESSION_ID)
        .items.map((row) => row.id)
        .reverse()
    ).toEqual(Array.from({ length: 8 }, (_, index) => 'tail-' + index))
    expect(getImportedHistoryState(dbh.db, SESSION_ID)?.messageCount).toBe(8)
    expect(dbh.db.select().from(appStateTable).all()).toHaveLength(9)
  })

  it.each(['insert', 'update'])('saves the answer without a missing context or its checkpoint on %s', (operation) => {
    const message = {
      id: ASSISTANT_MESSAGE_ID,
      role: 'assistant' as const,
      data: { parts: [{ type: 'text' as const, text: 'Answer' }] }
    }
    if (operation === 'update') {
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { ...message, status: 'pending', data: {} }
      })
    }
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message,
      contextId: 'missing-context',
      runtimeAnchor: { checkpoint: { runtime: 'pi', runtimeSessionId: 'native', leafId: 'answer' } }
    })
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, message.id)).get()
    ).toMatchObject({ contextId: null, status: 'success' })
    expect(agentSessionMessageService.getSessionMessage(SESSION_ID, message.id).data.parts).toEqual(message.data.parts)
    expect(agentSessionContextService.readCheckpointTx(dbh.db, 'missing-context', message.id)).toBeUndefined()
  })

  it('does not attach an answer to another session’s context', async () => {
    await seedSession({ id: 'other', name: 'Other', orderKey: 'a1' })
    const context = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId: 'other',
      runtimeKind: 'claude-code',
      nativeThreadId: 'other-thread',
      status: 'active'
    })
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      nativeContextId: context.id,
      message: { role: 'assistant', data: {} }
    })
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, saved.id)).get()?.contextId
    ).toBeNull()
  })

  it('identifies a missing parent in an existing session', () => {
    expect(() =>
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        parentId: USER_MESSAGE_ID,
        message: { role: 'assistant', data: {} }
      })
    ).toThrow(
      expect.objectContaining({
        code: 'NOT_FOUND',
        detailI18nValues: { resource: 'Message parent', id: USER_MESSAGE_ID, sessionId: SESSION_ID }
      })
    )
  })

  it('clears a missing model on insert while SQLite still rejects a dangling model', () => {
    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { role: 'assistant', data: {}, modelId: 'missing::model' }
    })
    expect(saved.modelId).toBeNull()
    expect(() =>
      dbh.db
        .update(agentSessionMessageTable)
        .set({ modelId: 'missing::model' })
        .where(eq(agentSessionMessageTable.id, saved.id))
        .run()
    ).toThrow(/FOREIGN KEY constraint failed/)
  })

  it.each([undefined, ASSISTANT_MESSAGE_ID])('identifies a missing session before resolving parent %s', (parentId) => {
    const sessionId = 'missing-session'
    expect(() =>
      agentSessionMessageService.saveMessage({
        sessionId,
        parentId,
        message: { role: 'assistant', data: {} }
      })
    ).toThrow(
      expect.objectContaining({
        code: 'NOT_FOUND',
        i18nKey: 'turn.persist_failed',
        detailI18nKey: 'turn.persist_missing_reference',
        detailI18nValues: { resource: 'Session', id: sessionId, sessionId }
      })
    )
  })

  describe('native fork persistence', () => {
    it('adds a late Run checkpoint without replacing parts and ignores duplicate or non-success checkpoints', () => {
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: 'native',
        status: 'active'
      })
      const anchor = { checkpoint: { runtime: 'pi', runtimeSessionId: 'native', leafId: 'answer' } }
      for (const status of ['success', 'pending', 'paused', 'error'] as const) {
        const run = agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          contextId: context.id,
          message: { role: 'assistant', status, data: { parts: [{ type: 'text', text: 'Saved answer' }] } }
        })
        const before = dbh.db
          .select()
          .from(agentSessionMessagePartTable)
          .where(eq(agentSessionMessagePartTable.messageId, run.id))
          .all()
        notifyDataApiDataChangeMock.mockClear()
        agentSessionMessageService.saveRunCheckpoint(SESSION_ID, run.id, anchor)
        const row = dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, run.id)).get()!
        expect(row.data).not.toHaveProperty('runtimeAnchor')
        if (status === 'success') {
          expect(agentSessionContextService.readCheckpointTx(dbh.db, context.id, run.id)).toEqual(anchor)
          expect(notifyDataApiDataChangeMock.mock.calls.flat(2)).toContainEqual(
            expect.objectContaining({ entityIds: [run.id] })
          )
          notifyDataApiDataChangeMock.mockClear()
          agentSessionMessageService.saveRunCheckpoint(SESSION_ID, run.id, anchor)
        } else expect(agentSessionContextService.readCheckpointTx(dbh.db, context.id, run.id)).toBeUndefined()
        expect(notifyDataApiDataChangeMock.mock.calls).toEqual([])
        expect(
          dbh.db
            .select()
            .from(agentSessionMessagePartTable)
            .where(eq(agentSessionMessagePartTable.messageId, run.id))
            .all()
        ).toEqual(before)
      }
    })

    it.each(['cherry-claw', 'claude-code', 'pi-durable'])(
      'matches a Claude checkpoint against the effective runtime of a stored %s agent',
      async (storedType) => {
        await seedAgent('fork-agent', 'Fork Agent')
        dbh.db.update(agentTable).set({ type: storedType }).where(eq(agentTable.id, 'fork-agent')).run()
        await seedSession({ id: 'fork-source', agentId: 'fork-agent', name: 'Source', orderKey: 'fork-order' })
        const directory = await mkdtemp(path.join(tmpdir(), 'agent-fork-runtime-'))
        const getPath = vi
          .spyOn(application, 'getPath')
          .mockImplementation((_key, filename) => (filename ? path.join(directory, filename) : directory))
        const checkpoint = {
          runtime: 'claude-code' as const,
          runtimeSessionId: 'native-parent',
          messageUuid: ASSISTANT_MESSAGE_ID,
          configDir: directory
        }
        const fork = vi.fn(async (input: RuntimeForkInput) => ({
          resumeToken: 'native-child',
          checkpoints: input.checkpoints.map((value) => ({ ...value, runtimeSessionId: 'native-child' })),
          publish: []
        }))
        const connect = vi.fn()
        for (const type of ['claude-code', 'pi-durable']) {
          runtimeDriverRegistry.register({
            type,
            validateSession: vi.fn(),
            connect,
            fork,
            isForkCheckpoint: (value) =>
              (type === 'pi-durable' ? DurableForkCheckpointSchema : ClaudeForkCheckpointSchema).safeParse(value)
                .success
          })
        }
        try {
          const sourceContextId =
            storedType === 'pi-durable'
              ? agentSessionContextService.reserveBranchTx(dbh.db, {
                  sessionId: 'fork-source',
                  runtimeKind: 'pi-durable',
                  durableStoreId: allocateDurableBackendTx(dbh.db).id,
                  nativeThreadId: 'native-parent',
                  status: 'active'
                }).id
              : prepareClaudeBranch('fork-source', directory, 'native-parent', undefined, false, dbh.db).id
          agentSessionMessageService.saveMessage({
            sessionId: 'fork-source',
            contextId: sourceContextId,
            runtimeAnchor: { checkpoint },
            message: {
              id: ASSISTANT_MESSAGE_ID,
              role: 'assistant',
              status: 'success',
              data: { parts: [{ type: 'text', text: 'answer' }] }
            }
          })
          const operations = new AgentSessionForkOperations()
          if (storedType === 'claude-code') {
            // A missing native transcript falls back to rebuilding the child from product history.
            fork.mockRejectedValueOnce(new AgentSessionForkError('history_missing'))
            const rebuiltId = await operations.fork('fork-source', ASSISTANT_MESSAGE_ID)
            expect(agentSessionMessageService.getLastRuntimeResumeToken(rebuiltId)).toBeNull()
            expect(agentSessionMessageService.listSessionMessages(rebuiltId).items[0].id).not.toBe(ASSISTANT_MESSAGE_ID)
            expect(fork).toHaveBeenCalledTimes(1)
          }
          const operation = operations.fork('fork-source', ASSISTANT_MESSAGE_ID)
          if (storedType === 'pi-durable') {
            const rebuiltId = await operation
            expect(fork).not.toHaveBeenCalled()
            expect(agentSessionMessageService.getLastRuntimeResumeToken(rebuiltId)).toBeNull()
            const rebuilt = agentSessionMessageService.listSessionMessages(rebuiltId).items[0]
            expect(rebuilt.data.parts?.map((part) => part.type)).toEqual(['text', 'data-agent-session-fork'])
          } else {
            const childId = await operation
            expect(agentSessionService.getById(childId)).toMatchObject({
              agentId: 'fork-agent',
              workspaceId: 'workspace-fork-source',
              name: storedType === 'claude-code' ? 'Source (2)' : 'Source (1)'
            })
            const child = agentSessionMessageService.listSessionMessages(childId).items[0]
            expect(child.id).not.toBe(ASSISTANT_MESSAGE_ID)
            expect(agentSessionMessageService.getLastRuntimeResumeToken(childId)).toBe('native-child')

            expect(agentSessionMessageService.readForkPrefixTx(dbh.db, childId, child.id)![0].forkAnchor).toMatchObject(
              { checkpoint: { ...checkpoint, runtimeSessionId: 'native-child' } }
            )
          }
          expect(connect).not.toHaveBeenCalled()
          expect(agentSessionMessageService.getLastRuntimeResumeToken('fork-source')).toBe('native-parent')
          expect(dbh.db.select().from(agentTable).where(eq(agentTable.id, 'fork-agent')).get()?.type).toBe(storedType)
        } finally {
          getPath.mockRestore()
          runtimeDriverRegistry.clearForTest()
          await rm(directory, { recursive: true, force: true })
        }
      }
    )

    it('excludes later queued inputs beyond a queued native cutoff and reconnects the copied prefix', async () => {
      const save = (role: 'user' | 'assistant', text: string) =>
        agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          message: { role, status: 'success', data: { parts: [{ type: 'text', text }] } }
        })
      const a = save('user', 'A')
      const b = save('user', 'B')
      const c = save('user', 'C')
      const first = save('assistant', 'A answer')
      const selected = save('assistant', 'B answer')
      const later = save('assistant', 'C answer')
      for (const [index, input] of [a, b, c].entries()) {
        agentSessionMessageService.linkReply(SESSION_ID, [input.id], [first, selected, later][index].id)
        dbh.db
          .update(agentSessionMessageTable)
          .set({ pos: index + 1 })
          .where(eq(agentSessionMessageTable.id, input.id))
          .run()
      }
      const prefix = agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, selected.id)!
      expect(prefix.map((row) => row.id)).toEqual([a.id, first.id, b.id, selected.id])
      await seedSession({ id: 'queued-fork-child', name: 'Child', orderKey: 'a1' })
      const copied = prefix.map((row) => ({
        ...row,
        id: `copied-${row.id}`,
        partIds: row.partIds?.map((id) => `copied-${id}`),
        replyId: row.replyId ? `copied-${row.replyId}` : null
      }))
      agentSessionMessageService.insertForkMessagesTx(dbh.db, 'queued-fork-child', copied)
      const restored = agentSessionMessageService.readForkPrefixTx(
        dbh.db,
        'queued-fork-child',
        `copied-${selected.id}`
      )!
      expect(restored.map((row) => row.data.parts?.[0])).toEqual(
        ['A', 'A answer', 'B', 'B answer'].map((text) => ({ type: 'text', text }))
      )
      expect(restored.at(-1)?.parentId).toBe(`copied-${b.id}`)
    })

    it('forks a whole Run with its steered inputs and preserves display positions under new IDs', async () => {
      await seedAgent('steered-fork-agent', 'Steered fork')
      dbh.db
        .update(agentSessionTable)
        .set({ agentId: 'steered-fork-agent' })
        .where(eq(agentSessionTable.id, SESSION_ID))
        .run()
      const directory = await mkdtemp(path.join(tmpdir(), 'steered-run-fork-'))
      const getPath = vi
        .spyOn(application, 'getPath')
        .mockImplementation((_key, filename) => (filename ? path.join(directory, filename) : directory))
      const checkpoint = {
        runtime: 'claude-code' as const,
        runtimeSessionId: 'native-parent',
        messageUuid: ASSISTANT_MESSAGE_ID,
        configDir: directory
      }
      runtimeDriverRegistry.register({
        type: 'claude-code',
        validateSession() {},
        async connect() {
          throw new Error('Fork must not dispatch a new Run')
        },
        isForkCheckpoint: (value) => ClaudeForkCheckpointSchema.safeParse(value).success,
        async fork(input) {
          return {
            resumeToken: 'native-child',
            checkpoints: input.checkpoints.map((value) => ({ ...value, runtimeSessionId: 'native-child' })),
            publish: []
          }
        }
      })
      try {
        const sourceContextId = prepareClaudeBranch(SESSION_ID, directory, 'native-parent').id
        agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          contextId: sourceContextId,
          message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Prompt' }] } }
        })
        const run = agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          contextId: sourceContextId,
          runtimeAnchor: { checkpoint },
          partIds: ['run-before', 'run-after'],
          positions: new Map([
            ['run-before', 2],
            ['run-after', 6]
          ]),
          message: {
            role: 'assistant',
            status: 'success',
            data: {
              parts: [
                { type: 'text', text: 'Before steer' },
                { type: 'text', text: 'After steer' }
              ]
            }
          }
        })
        const steer = agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Steered input' }] } }
        })
        agentSessionMessageService.linkReply(SESSION_ID, [steer.id], run.id)
        dbh.db.update(agentSessionMessageTable).set({ pos: 5 }).where(eq(agentSessionMessageTable.id, steer.id)).run()
        agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          message: {
            role: 'user',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'Queued outside cutoff' }] }
          }
        })
        prepareClaudeBranch(SESSION_ID, directory, 'native-parent', run.id)
        const child = await new AgentSessionForkOperations().fork(SESSION_ID, run.id)
        const rows = agentSessionMessageService
          .listSessionMessages(child, { deferToolOutputs: true })
          .items.toReversed()
        expect(rows.map((row) => row.role)).toEqual(['user', 'assistant', 'user'])
        expect(rows[2]).toMatchObject({
          pos: 5,
          replyId: rows[1].id,
          data: { parts: [{ type: 'text', text: 'Steered input' }] }
        })
        expect(rows[1].id).not.toBe(run.id)
        expect(rows[1].partPositions).toEqual([2, 6, 7])
        expect(rows[1].partIds).toHaveLength(3)
        expect(rows[1].partIds).not.toContain('run-before')
        expect(rows[1].data.parts?.at(-1)).toMatchObject({
          type: 'data-agent-session-fork',
          data: { sourceSessionId: SESSION_ID }
        })
        expect(agentSessionMessageService.lastTimelinePosition(child)).toBe(7)
      } finally {
        getPath.mockRestore()
        runtimeDriverRegistry.clearForTest()
        await rm(directory, { recursive: true, force: true })
      }
    })

    it.each(['edit', 'delete'])('preserves earlier checkpoints at the same timestamp on %s', (operation) => {
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: 'native',
        status: 'active'
      })
      const rows = [
        { id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d009', createdAt: 999 },
        { id: USER_MESSAGE_ID, createdAt: 1000 },
        { id: ASSISTANT_MESSAGE_ID, createdAt: 1000 },
        { id: FILE_ENTRY_ID, createdAt: 1000 },
        { id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d000', createdAt: 1001 }
      ]
      for (const row of rows) {
        agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          contextId: context.id,
          runtimeAnchor: {
            checkpoint: { runtime: 'pi', runtimeSessionId: 'native', leafId: row.id }
          },
          message: {
            id: row.id,
            role: 'assistant',
            status: 'success',
            data: { parts: [{ type: 'text', text: row.id }] }
          }
        })
        dbh.db
          .update(agentSessionMessageTable)
          .set({ createdAt: row.createdAt })
          .where(eq(agentSessionMessageTable.id, row.id))
          .run()
      }
      expect(
        agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, ASSISTANT_MESSAGE_ID)!.map((row) => row.id)
      ).toEqual(rows.slice(0, 3).map((row) => row.id))
      notifyDataApiDataChangeMock.mockClear()
      notifyDataApiDataChangeMock.mockImplementationOnce(() => {
        expect(dbh.sqlite.inTransaction).toBe(false)
        expect(
          agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, FILE_ENTRY_ID)!.at(-1)!.forkAnchor
        ).toBeUndefined()
      })
      if (operation === 'edit') {
        agentSessionMessageService.updateSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID, {
          data: { parts: [{ type: 'text', text: 'edited' }] }
        })
      } else {
        agentSessionMessageService.deleteSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
      }
      expect(notifyDataApiDataChangeMock.mock.calls).toEqual([
        [
          [
            {
              endpoint: '/agent-sessions/:sessionId/messages',
              kind: operation === 'edit' ? 'projection' : 'membership',
              routeParams: { sessionId: SESSION_ID }
            }
          ]
        ]
      ])
      for (const row of rows.slice(0, 2)) {
        expect(
          agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, row.id)!.at(-1)!.forkAnchor
        ).toBeDefined()
      }
      for (const row of rows.slice(operation === 'edit' ? 2 : 3)) {
        expect(
          agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, row.id)!.at(-1)!.forkAnchor
        ).toBeUndefined()
      }
      if (operation === 'delete')
        expect(() => agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)).toThrow()
    })

    it.each([
      { runtime: 'pi', runtimeSessionId: 'native-pi', leafId: 'leaf' },
      {
        runtime: 'claude-code',
        runtimeSessionId: 'native-claude',
        messageUuid: ASSISTANT_MESSAGE_ID,
        configDir: '/config'
      },
      { runtime: 'dsh', runtimeSessionId: 'native-dsh', boundary: 7 }
    ] as const)('keeps $runtime native identifiers out of public messages', (checkpoint) => {
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: checkpoint.runtimeSessionId,
        status: 'active'
      })
      const saved = agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        contextId: context.id,
        runtimeAnchor: { checkpoint, excludedMessageIds: [USER_MESSAGE_ID] },
        message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'success', data: { parts: [] } }
      })

      expect(saved).not.toHaveProperty('runtimeAnchor')
      expect(JSON.stringify(saved)).not.toContain(checkpoint.runtimeSessionId)
      const metadata = agentSessionMessageService.listLiveCreatedInRangeMetadataPage({
        fromMs: 0,
        toMs: Number.MAX_SAFE_INTEGER,
        limit: 10
      }).items[0]
      const entity = agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
      expect(metadata.entityJsonBytes).toBe(Buffer.byteLength(JSON.stringify(entity), 'utf8'))
      expect(metadata).not.toHaveProperty('runtimeAnchor')
    })

    it.each([
      ['missing native identifier', undefined],
      ['invalid native identifier', { checkpoint: { runtime: 'pi-durable' } }]
    ] as const)('rebuilds %s into a child without native history', async (_label, runtimeAnchor) => {
      runtimeDriverRegistry.register({
        type: 'claude-code',
        validateSession: vi.fn(),
        connect: vi.fn(),
        fork: vi.fn()
      })
      await seedAgent('fork-agent', 'Fork Agent')
      dbh.db.update(agentTable).set({ type: 'pi-durable' }).where(eq(agentTable.id, 'fork-agent')).run()
      runtimeDriverRegistry.register({
        type: 'pi-durable',
        validateSession() {},
        isForkCheckpoint: (value) => DurableForkCheckpointSchema.safeParse(value).success,
        async connect() {
          throw new Error('History validation must not connect')
        },
        async fork() {
          throw new Error('Invalid checkpoints must not reach native preparation')
        }
      })
      await seedSession({ id: 'fork-source', agentId: 'fork-agent', name: 'Source', orderKey: 'fork-order' })
      const store = agentSessionContextService.createDurableStoreTx(dbh.db, 'fork-source.sqlite', 'bound')
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: 'fork-source',
        runtimeKind: 'pi-durable',
        durableStoreId: store.id,
        nativeThreadId: '1',
        status: 'active'
      })
      agentSessionMessageService.saveMessage({
        sessionId: 'fork-source',
        contextId: context.id,
        message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'success', data: { parts: [] } }
      })
      if (runtimeAnchor !== undefined) {
        agentSessionContextService.saveCheckpointTx(dbh.db, context.id, ASSISTANT_MESSAGE_ID, runtimeAnchor)
      }
      const directory = await mkdtemp(path.join(tmpdir(), 'rebuild-fork-'))
      const getPath = vi
        .spyOn(application, 'getPath')
        .mockImplementation((_key, filename) => (filename ? path.join(directory, filename) : directory))
      try {
        const childId = await new AgentSessionForkOperations().fork('fork-source', ASSISTANT_MESSAGE_ID)
        expect(agentSessionMessageService.getLastRuntimeResumeToken(childId)).toBeNull()
        expect(agentSessionMessageService.listSessionMessages(childId).items[0].id).not.toBe(ASSISTANT_MESSAGE_ID)
        expect(
          dbh.db
            .select()
            .from(agentSessionTable)
            .all()
            .map((row) => row.id)
            .sort()
        ).toEqual(['fork-source', SESSION_ID, childId].sort())
      } finally {
        getPath.mockRestore()
        await rm(directory, { recursive: true, force: true })
      }
    })

    it.each(['edit', 'delete'])('rolls back checkpoint invalidation and %s without notifying windows', (operation) => {
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: 'native',
        status: 'active'
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        contextId: context.id,
        runtimeAnchor: {
          checkpoint: { runtime: 'pi', runtimeSessionId: 'native', leafId: 'leaf' }
        },
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'answer' }] }
        }
      })
      notifyDataApiDataChangeMock.mockReset()
      if (operation === 'delete') {
        const remove = agentSessionMessageService.deleteSessionMessageTx.bind(agentSessionMessageService)
        vi.spyOn(agentSessionMessageService, 'deleteSessionMessageTx').mockImplementation((...args) => {
          remove(...args)
          throw new Error('transaction failed after delete')
        })
        expect(() => agentSessionMessageService.deleteSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)).toThrow(
          'transaction failed'
        )
      } else {
        vi.spyOn(agentSessionService, 'touchUpdatedAtTx').mockImplementation(() => {
          throw new Error('transaction failed after edit')
        })
        expect(() =>
          agentSessionMessageService.updateSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID, {
            data: { parts: [{ type: 'text', text: 'edited' }] }
          })
        ).toThrow('transaction failed')
      }
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
      expect(
        agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, ASSISTANT_MESSAGE_ID)!.at(-1)!.forkAnchor
      ).toBeDefined()
      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts).toEqual([
        { type: 'text', text: 'answer' }
      ])
    })

    it('keeps native checkpoints private and invalidates a selected history after edits', () => {
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: 'native',
        status: 'active'
      })
      const saved = agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        contextId: context.id,
        runtimeAnchor: {
          checkpoint: { runtime: 'pi', runtimeSessionId: 'native', leafId: 'leaf' }
        },
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'answer' }] }
        }
      })

      expect(saved.data).not.toHaveProperty('runtimeAnchor')
      const forgedData = {
        parts: [{ type: 'text' as const, text: 'edited' }],
        runtimeAnchor: { checkpoint: { runtime: 'pi', runtimeSessionId: 'forged', leafId: 'forged' } }
      }
      agentSessionMessageService.updateSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID, { data: forgedData })
      expect(
        agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, ASSISTANT_MESSAGE_ID)!.at(-1)!.forkAnchor
      ).toBeUndefined()
    })

    it.each([
      ['Source', 'Source (1)', 'Source (2)'],
      ['test(1)', 'unrelated', 'test(2)'],
      ['test (1)', 'test (2)', 'test (3)'],
      ['test(1)', 'test (4)', 'test(5)'],
      ['test(9)', 'test(2)', 'test(10)'],
      ['test(draft)', 'unrelated', 'test(draft) (1)'],
      ['test(1) notes', 'unrelated', 'test(1) notes (1)'],
      ['test(9007199254740992)', 'unrelated', 'test(9007199254740993)']
    ])('forks %s alongside %s as %s with increasing numbering', async (sourceName, existingName, expectedName) => {
      await seedAgent('fork-agent', 'Fork Agent')
      await seedSession({ id: 'fork-source', agentId: 'fork-agent', name: sourceName, orderKey: 'fork-order' })
      await seedSession({ id: 'existing-name', agentId: 'fork-agent', name: existingName, orderKey: 'existing-order' })
      const sourceCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: 'fork-source',
        runtimeKind: 'claude-code',
        nativeThreadId: 'original-token',
        status: 'active'
      })
      agentSessionMessageService.saveMessage({
        sessionId: 'fork-source',
        contextId: sourceCtx.id,
        runtimeAnchor: {
          checkpoint: { runtime: 'pi', runtimeSessionId: 'native', leafId: 'leaf' }
        },
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'answer' }] }
        }
      })
      const source = agentSessionForkService.read('fork-source', ASSISTANT_MESSAGE_ID)
      const journal = {
        version: 1 as const,
        operationId: 'test-operation',

        targetSessionId: 'fork-child',
        createdAt: Date.now(),
        artifactDirectory: '/test-owned-operation',
        published: [],
        committed: false
      }
      agentSessionMessageService.saveMessage({
        sessionId: 'fork-source',
        message: {
          id: USER_MESSAGE_ID,
          role: 'user',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'later' }] }
        }
      })
      const childContextId = 'fork-child-ctx'
      commitData({
        source,
        messageId: ASSISTANT_MESSAGE_ID,
        targetSessionId: journal.targetSessionId,
        createdAt: journal.createdAt,
        excludedIds: [],
        contexts: [
          {
            id: childContextId,
            runtimeKind: 'claude-code',
            durableStoreId: null,
            localProviderId: null,
            runtimeMeta: null,
            nativeThreadId: 'child-token'
          }
        ],
        checkpoints: [
          {
            contextId: childContextId,
            messageId: FILE_ENTRY_ID,
            checkpoint: source.messages[0].forkAnchor!
          }
        ],
        messages: source.messages.map((row) => ({
          ...row,
          partIds: undefined,
          id: FILE_ENTRY_ID,
          contextId: childContextId
        }))
      })
      expect(agentSessionService.getById('fork-child').workspaceId).toBe(source.workspace.id)
      expect(agentSessionService.getById('fork-child').name).toBe(expectedName)
      expect(agentSessionService.getById('existing-name').name).toBe(existingName)
      expect(agentSessionService.getById('fork-source').name).toBe(sourceName)
      const child = agentSessionMessageService.getSessionMessage('fork-child', FILE_ENTRY_ID)
      expect(agentSessionMessageService.getLastRuntimeResumeToken('fork-child')).toBe('child-token')
      expect(child.data.parts).toEqual(source.messages[0].data.parts)

      expect(agentSessionMessageService.readForkPrefixTx(dbh.db, 'fork-child', FILE_ENTRY_ID)![0].forkAnchor).toEqual(
        source.messages[0].forkAnchor
      )
      expect(child.stats).toBeNull()
      expect(child.delivery).toBeNull()
      if (sourceName === 'test(1)' && existingName === 'unrelated') {
        const childSource = agentSessionForkService.read('fork-child', FILE_ENTRY_ID)
        commitData({
          source: childSource,
          messageId: FILE_ENTRY_ID,
          targetSessionId: 'fork-grandchild',
          createdAt: journal.createdAt,
          excludedIds: [],
          messages: childSource.messages.map((row) => ({
            ...row,
            partIds: undefined,
            id: 'grandchild-message',
            contextId: null
          }))
        })
        expect(agentSessionService.getById('fork-grandchild').name).toBe('test(3)')
        commitData({
          source,
          messageId: ASSISTANT_MESSAGE_ID,
          targetSessionId: 'fork-sibling',
          createdAt: journal.createdAt,
          excludedIds: [],
          messages: source.messages.map((row) => ({
            ...row,
            partIds: undefined,
            id: 'sibling-message',
            contextId: null
          }))
        })
        expect(agentSessionService.getById('fork-sibling').name).toBe('test(4)')
        expect(agentSessionService.getById('fork-child').name).toBe('test(2)')
      }
      agentSessionService.deleteTx(dbh.db, 'fork-source')
      expect(agentSessionService.getById('fork-child').id).toBe('fork-child')
      expect(agentSessionForkService.hasPublishedSession(journal.targetSessionId)).toBe(true)
      expect(agentSessionMessageService.getLastRuntimeResumeToken('fork-child')).toBe('child-token')
    })

    it('publishes no child when the source prefix changed or its parent disappeared', async () => {
      await seedAgent('fork-agent', 'Fork Agent')
      await seedSession({ id: 'fork-source', agentId: 'fork-agent', name: 'Source', orderKey: 'fork-order' })
      agentSessionMessageService.saveMessage({
        sessionId: 'fork-source',
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'answer' }] }
        }
      })
      const source = agentSessionForkService.read('fork-source', ASSISTANT_MESSAGE_ID)
      const input = {
        source,
        messageId: ASSISTANT_MESSAGE_ID,
        excludedIds: [],
        messages: source.messages.map((row) => ({ ...row, id: FILE_ENTRY_ID })),
        targetSessionId: 'fork-child',
        createdAt: Date.now()
      }
      agentSessionMessageService.updateSessionMessage('fork-source', ASSISTANT_MESSAGE_ID, { data: { parts: [] } })
      expect(() => commitData(input)).toThrow('source_changed')
      agentSessionService.deleteTx(dbh.db, 'fork-source')
      expect(() => commitData(input)).toThrow('source_missing')
      expect(
        dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, 'fork-child')).get()
      ).toBeUndefined()
    })
  })

  describe('cross-session delivery', () => {
    it.each(['accepted', 'delivering'] as const)(
      'rejects edits to a %s delivery before native binding',
      async (state) => {
        await seedAgent('agent-a', 'Agent A')
        await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
        await seedSession({ id: 'receiver', agentId: 'agent-a', name: 'Receiver', orderKey: 'b1' })
        const request = agentSessionMessageService.acceptSessionDelivery({
          senderAgentId: 'agent-a',
          senderSessionId: 'sender',
          receiverSessionId: 'receiver',
          content: 'original instruction'
        })
        if (state === 'delivering')
          agentSessionMessageService.transitionSessionDelivery('receiver', request.id, 'delivering', {
            expected: ['accepted'],
            turnRef: 'running-reply'
          })
        const before = agentSessionMessageService.getSessionMessage('receiver', request.id)
        expect(() => agentSessionMessageService.deleteSessionMessage('receiver', request.id)).toThrow()
        expect(() =>
          agentSessionMessageService.updateSessionMessage('receiver', request.id, {
            data: { parts: [{ type: 'text', text: 'changed instruction' }] }
          })
        ).toThrow(expect.objectContaining({ code: 'RESOURCE_LOCKED' }))
        expect(agentSessionMessageService.getSessionMessage('receiver', request.id)).toEqual(before)
      }
    )

    it('persists same-Agent and cross-Agent envelopes before scheduling', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'same-target', agentId: 'agent-a', name: 'Same target', orderKey: 'b1' })
      await seedSession({ id: 'cross-target', agentId: 'agent-b', name: 'Cross target', orderKey: 'b2' })

      const sameAgent = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'same-target',
        content: 'same agent work'
      })
      const crossAgent = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'cross-target',
        content: 'cross agent work'
      })

      expect(sameAgent.delivery).toMatchObject({
        sender: { agentId: 'agent-a', sessionId: 'sender' },
        receiver: { agentId: 'agent-a', sessionId: 'same-target' },
        replyPolicy: 'none',
        status: 'accepted'
      })
      expect(crossAgent.delivery).toMatchObject({
        receiver: { agentId: 'agent-b', sessionId: 'cross-target' },
        status: 'accepted'
      })
      expect(agentSessionMessageService.listRecoverableSessionDeliveries().map((message) => message.id)).toEqual([
        sameAgent.id,
        crossAgent.id
      ])
      expect(
        agentSessionMessageService.listRecoverableSessionDeliveries('same-target').map((message) => message.id)
      ).toEqual([sameAgent.id])
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['same-target'] },
        { endpoint: '/agent-sessions', kind: 'order', dimension: 'lastActivityAt', entityIds: ['same-target'] },
        { endpoint: '/agent-sessions/:sessionId', entityIds: ['same-target'] },
        { endpoint: '/agent-sessions/latest' },
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'membership',
          routeParams: { sessionId: 'same-target' },
          entityIds: [sameAgent.id]
        }
      ])
    })

    it('atomically creates a same-Agent Session with its first delivery', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'shared-workspace',
        name: 'Shared',
        path: '/tmp/shared-workspace',
        type: 'user',
        orderKey: 'workspace-shared'
      })

      const created = agentSessionMessageService.createSessionWithDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        sessionName: 'Fresh work',
        workspace: { type: 'user', workspaceId: 'shared-workspace' },
        content: 'Start here'
      })

      expect(created.session).toMatchObject({
        agentId: 'agent-a',
        name: 'Fresh work',
        workspaceId: 'shared-workspace'
      })
      expect(created.message).toMatchObject({
        sessionId: created.session.id,
        data: { parts: [{ type: 'text', text: 'Start here' }] },
        delivery: {
          sender: { agentId: 'agent-a', sessionId: 'sender' },
          receiver: { agentId: 'agent-a', sessionId: created.session.id },
          replyPolicy: 'completion',
          status: 'accepted'
        }
      })
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-sessions', kind: 'membership', entityIds: [created.session.id] },
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'membership',
          entityIds: [created.message.id]
        }
      ])
    })

    it('atomically creates a Session for an explicit target Agent', async () => {
      await seedAgent('agent-a', 'Sender Agent')
      await seedAgent('agent-b', 'Target Agent')
      await seedSession({ id: 'sender-target', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'target-workspace',
        name: 'Target workspace',
        path: '/tmp/target-workspace',
        type: 'user',
        orderKey: 'workspace-target'
      })

      const created = agentSessionMessageService.createSessionWithDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender-target',
        targetAgentId: 'agent-b',
        sessionName: 'Target work',
        workspace: { type: 'user', workspaceId: 'target-workspace' },
        content: 'Work for target'
      })

      expect(created.session.agentId).toBe('agent-b')
      expect(created.message.delivery).toMatchObject({
        sender: { agentId: 'agent-a', sessionId: 'sender-target' },
        receiver: { agentId: 'agent-b', sessionId: created.session.id },
        status: 'accepted'
      })
    })

    it('rolls back the new Session when the sender identity is stale', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await dbh.db.insert(agentWorkspaceTable).values({
        id: 'rollback-workspace',
        name: 'Rollback',
        path: '/tmp/rollback-workspace',
        type: 'user',
        orderKey: 'workspace-rollback'
      })
      const sessionsBefore = await dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable)

      expect(() =>
        agentSessionMessageService.createSessionWithDelivery({
          senderAgentId: 'agent-b',
          senderSessionId: 'sender',
          sessionName: 'Must roll back',
          workspace: { type: 'user', workspaceId: 'rollback-workspace' },
          content: 'Do not persist'
        })
      ).toThrow()

      const sessionsAfter = await dbh.db.select({ id: agentSessionTable.id }).from(agentSessionTable)
      expect(sessionsAfter).toEqual(sessionsBefore)
      expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
    })

    it('rejects a forged sender identity without writing a message', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })

      expect(() =>
        agentSessionMessageService.acceptSessionDelivery({
          senderAgentId: 'agent-b',
          senderSessionId: 'sender',
          receiverSessionId: 'target',
          content: 'forged'
        })
      ).toThrowError(expect.objectContaining<Partial<AgentSessionDeliveryRoutingError>>({ code: 'SENDER_FORBIDDEN' }))
      expect(agentSessionMessageService.listSessionDeliveries('target')).toEqual([])
    })

    it('returns stable errors for missing, orphaned, and deleted targets', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-deleted', 'Deleted', Date.now())
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'orphan', name: 'Orphan', orderKey: 'b1' })
      await seedSession({ id: 'deleted-target', agentId: 'agent-deleted', name: 'Deleted target', orderKey: 'b2' })

      const send = (receiverSessionId: string) =>
        agentSessionMessageService.acceptSessionDelivery({
          senderAgentId: 'agent-a',
          senderSessionId: 'sender',
          receiverSessionId,
          content: 'work'
        })

      expect(() => send('missing')).toThrowError(expect.objectContaining({ code: 'TARGET_SESSION_NOT_FOUND' }))
      expect(() => send('orphan')).toThrowError(expect.objectContaining({ code: 'TARGET_SESSION_ORPHANED' }))
      expect(() => send('deleted-target')).toThrowError(expect.objectContaining({ code: 'TARGET_AGENT_DELETED' }))
    })

    it('rejects delivery from a trashed sender Session without writing to the target', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedSession({ id: 'trashed-sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0', deletedAt: 100 })
      await seedSession({ id: 'target', agentId: 'agent-a', name: 'Target', orderKey: 'b1' })

      expect(() =>
        agentSessionMessageService.acceptSessionDelivery({
          senderAgentId: 'agent-a',
          senderSessionId: 'trashed-sender',
          receiverSessionId: 'target',
          content: 'must not be accepted'
        })
      ).toThrowError(expect.objectContaining({ code: 'SENDER_FORBIDDEN' }))
      expect(agentSessionMessageService.listSessionDeliveries('target')).toEqual([])
    })

    it('rejects delivery to a trashed target Session without writing a message', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'trashed-target', agentId: 'agent-a', name: 'Target', orderKey: 'b1', deletedAt: 100 })

      expect(() =>
        agentSessionMessageService.acceptSessionDelivery({
          senderAgentId: 'agent-a',
          senderSessionId: 'sender',
          receiverSessionId: 'trashed-target',
          content: 'must not be accepted'
        })
      ).toThrowError(expect.objectContaining({ code: 'TARGET_SESSION_NOT_FOUND' }))
      expect(agentSessionMessageService.listSessionDeliveries('trashed-target')).toEqual([])
    })

    it('keeps accepted and delivering rows recoverable until terminal consumption', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-a', name: 'Target', orderKey: 'b1' })
      const accepted = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'durable work'
      })

      agentSessionMessageService.transitionSessionDelivery('target', accepted.id, 'delivering', {
        expected: ['accepted'],
        turnRef: 'assistant-turn'
      })
      expect(agentSessionMessageService.listRecoverableSessionDeliveries()).toHaveLength(1)

      const consumed = agentSessionMessageService.transitionSessionDelivery('target', accepted.id, 'consumed', {
        expected: ['delivering']
      })
      expect(consumed?.delivery).toMatchObject({ status: 'consumed', statusAt: expect.any(String) })
      expect(agentSessionMessageService.listRecoverableSessionDeliveries()).toEqual([])
    })

    it('rejects deleting a non-terminal delivery message', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-a', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'durable work'
      })

      expect(() => agentSessionMessageService.deleteSessionMessage('target', request.id)).toThrowError(
        expect.objectContaining({ code: 'RESOURCE_LOCKED' })
      )
      expect(agentSessionMessageService.getSessionMessage('target', request.id).id).toBe(request.id)
    })

    it('finalizes one frozen completion result after terminal persistence', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const assistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d090'
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: assistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Frozen result' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: assistantId
      })

      const first = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: assistantId,
        outcome: 'success'
      })
      const second = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: assistantId,
        outcome: 'success'
      })

      expect(first).toMatchObject({
        sessionId: 'sender',
        data: { parts: [{ type: 'text', text: 'Frozen result' }] },
        delivery: {
          inReplyTo: request.id,
          sourceMessageId: assistantId,
          outcome: 'success',
          status: 'accepted'
        }
      })
      expect(second).toBeNull()
      agentSessionMessageService.updateSessionMessage('target', assistantId, {
        data: { parts: [{ type: 'text', text: 'Edited later' }] }
      })
      expect(agentSessionMessageService.getSessionMessage('sender', first!.id).data).toEqual({
        parts: [{ type: 'text', text: 'Frozen result' }]
      })
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'success'
      })
      expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
        { endpoint: '/agent-sessions', kind: 'projection', entityIds: ['sender'] },
        { endpoint: '/agent-sessions', kind: 'order', dimension: 'lastActivityAt', entityIds: ['sender'] },
        { endpoint: '/agent-sessions/:sessionId', entityIds: ['sender'] },
        { endpoint: '/agent-sessions/latest' },
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'projection',
          routeParams: { sessionId: 'target' },
          entityIds: [request.id]
        },
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'membership',
          routeParams: { sessionId: 'sender' },
          entityIds: [first!.id]
        }
      ])
      expect(
        agentSessionMessageService
          .listSessionDeliveries({ sessionId: 'sender', requestId: request.id })
          .map((message) => message.id)
          .sort()
      ).toEqual([first!.id, request.id].sort())
    })

    it.each([false, true])('returns the child failure with partial output: %s', async (partial) => {
      await seedAgent('agent-a', 'Agent A')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-a', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'error',
          data: {
            parts: [
              ...(partial ? [{ type: 'text' as const, text: 'Partial result' }] : []),
              { type: 'data-error', data: { message: 'Selected model is unavailable', stack: 'private stack' } }
            ]
          }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: ASSISTANT_MESSAGE_ID
      })
      const input = {
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: ASSISTANT_MESSAGE_ID,
        outcome: 'failed' as const
      }
      const result = agentSessionMessageService.finalizeSessionDelivery(input)
      expect(result?.data.parts).toEqual([
        ...(partial ? [{ type: 'text', text: 'Partial result' }] : []),
        { type: 'text', text: 'Selected model is unavailable' }
      ])
      expect(result?.delivery).toMatchObject({
        outcome: 'failed',
        error: {
          code: 'TARGET_EXECUTION_FAILED',
          message: 'Selected model is unavailable'
        }
      })
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery?.error).toEqual(
        result?.delivery?.error
      )
      expect(agentSessionMessageService.finalizeSessionDelivery(input)).toBeNull()
      expect(JSON.stringify(result)).not.toContain('private stack')
    })

    it('records admission provenance when finalizing an admitted execution failure', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-a', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'none'
      })
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'error',
          data: { parts: [{ type: 'data-error', data: { message: 'boom' } }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: ASSISTANT_MESSAGE_ID
      })

      agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: ASSISTANT_MESSAGE_ID,
        outcome: 'failed'
      })

      // The finalized shape is what the failure notice renders: a consumed row
      // reporting the target failure. The provenance flag keeps it from
      // claiming the target never ran.
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'failed',
        error: { code: 'TARGET_EXECUTION_FAILED', message: 'boom' },
        admittedBeforeFailure: true
      })
    })

    it('records admission provenance on a failed completion result without an error part', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      // Stranded-assistant shape: recovery marks the turn terminal without a
      // data-error part, so finalization leaves the delivery error null.
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'error',
          data: { parts: [{ type: 'text', text: 'Partial work' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: ASSISTANT_MESSAGE_ID
      })

      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: ASSISTANT_MESSAGE_ID,
        outcome: 'failed'
      })

      // The completion envelope in the sender session must carry the same
      // post-admission provenance as the consumed request row.
      expect(result?.delivery).toMatchObject({
        status: 'accepted',
        outcome: 'failed',
        error: null,
        admittedBeforeFailure: true,
        inReplyTo: request.id
      })
    })

    it('does not write a completion result to a trashed caller when finalizing', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const assistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d091'
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: assistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Completed work' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: assistantId
      })
      agentSessionService.delete('sender')

      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: assistantId,
        outcome: 'success'
      })

      expect(result).toBeNull()
      expect(
        dbh.db
          .select({ id: agentSessionMessageTable.id })
          .from(agentSessionMessageTable)
          .where(and(eq(agentSessionMessageTable.sessionId, 'sender'), ne(agentSessionMessageTable.role, 'root')))
          .all()
      ).toEqual([])
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'failed',
        error: { code: 'CALLER_SESSION_DELETED' }
      })
    })

    it('does not write an error result to a trashed caller when delivery fails', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      agentSessionService.delete('sender')

      const result = agentSessionMessageService.failSessionDelivery(request, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })

      expect(result).toBeNull()
      expect(
        dbh.db
          .select({ id: agentSessionMessageTable.id })
          .from(agentSessionMessageTable)
          .where(and(eq(agentSessionMessageTable.sessionId, 'sender'), ne(agentSessionMessageTable.role, 'root')))
          .all()
      ).toEqual([])
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'failed',
        error: { code: 'TARGET_UNAVAILABLE' }
      })
    })

    it('re-queues a failed delivery for retry as a follow-up request', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'none'
      })
      agentSessionMessageService.failSessionDelivery(request, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })

      const retried = agentSessionMessageService.retrySessionDelivery('target', request.id)

      expect(retried).not.toBeNull()
      expect(retried?.id).not.toBe(request.id)
      expect(retried?.delivery).toMatchObject({ status: 'accepted', outcome: null, error: null })
      expect(retried?.data.parts).toEqual([{ type: 'text', text: 'Do the work' }])
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'failed',
        error: { code: 'TARGET_UNAVAILABLE' },
        retriedAsRequestId: retried?.id
      })
      expect(
        agentSessionMessageService
          .listRecoverableSessionDeliveries('target')
          .map((m) => m.id)
          .sort()
      ).toEqual([retried!.id].sort())
    })

    it('does not retry a delivery that was already retried', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'none'
      })
      agentSessionMessageService.failSessionDelivery(request, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })

      const retried = agentSessionMessageService.retrySessionDelivery('target', request.id)
      expect(retried).not.toBeNull()
      expect(agentSessionMessageService.retrySessionDelivery('target', request.id)).toBeNull()
    })

    it('delivers a completion retry onto a follow-up request and supersedes the stale failure', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const failedResult = agentSessionMessageService.failSessionDelivery(request, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })
      expect(failedResult?.delivery).toMatchObject({
        outcome: 'failed',
        inReplyTo: request.id,
        sourceMessageId: null
      })

      const retried = agentSessionMessageService.retrySessionDelivery('target', request.id)
      expect(retried?.delivery).toMatchObject({ status: 'accepted', outcome: null, error: null })
      // The failure report the sender never picked up is superseded instead of
      // running as stale input once the retry succeeds.
      expect(agentSessionMessageService.getSessionMessage('sender', failedResult!.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'failed',
        error: { code: 'TARGET_UNAVAILABLE' }
      })

      const assistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d091'
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: assistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Completed after retry' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', retried!.id, 'delivering', {
        expected: ['accepted'],
        turnRef: assistantId
      })
      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: retried!.id,
        assistantMessageId: assistantId,
        outcome: 'success'
      })

      expect(result?.delivery).toMatchObject({
        outcome: 'success',
        inReplyTo: retried!.id,
        sourceMessageId: assistantId
      })
      expect(result?.data.parts).toEqual([{ type: 'text', text: 'Completed after retry' }])
      expect(agentSessionMessageService.getSessionMessage('target', retried!.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'success'
      })
      // The original attempt stays failed and points at its follow-up.
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        retriedAsRequestId: retried!.id
      })
      // One frozen result per request: the superseded report and the new completion
      // never share a request row.
      expect(
        dbh.db
          .select({ id: agentSessionMessageTable.id })
          .from(agentSessionMessageTable)
          .where(eq(agentSessionMessageTable.deliveryInReplyTo, retried!.id))
          .all()
          .map((row) => row.id)
      ).toEqual([result!.id])
    })

    it('delivers a completion retry as a new result after the sender consumed the failure', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const failedResult = agentSessionMessageService.failSessionDelivery(request, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })
      // The sender processes the failure report first, consuming the frozen row.
      const senderAssistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d093'
      agentSessionMessageService.saveMessage({
        sessionId: 'sender',
        message: {
          id: senderAssistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Sender handled it' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('sender', failedResult!.id, 'delivering', {
        expected: ['accepted'],
        turnRef: senderAssistantId
      })
      expect(
        agentSessionMessageService.finalizeSessionDelivery({
          requestSessionId: 'sender',
          requestMessageId: failedResult!.id,
          assistantMessageId: senderAssistantId,
          outcome: 'success'
        })
      ).toBeNull()

      const retried = agentSessionMessageService.retrySessionDelivery('target', request.id)
      expect(retried?.delivery).toMatchObject({ status: 'accepted', outcome: null, error: null })

      const assistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d094'
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: assistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Completed after retry' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', retried!.id, 'delivering', {
        expected: ['accepted'],
        turnRef: assistantId
      })
      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: retried!.id,
        assistantMessageId: assistantId,
        outcome: 'success'
      })

      // The consumed failure report is preserved untouched and the retried
      // completion lands on its own durable row instead of rewriting admitted
      // input or leaving the request stuck.
      expect(result).not.toBeNull()
      expect(result?.id).not.toBe(failedResult?.id)
      expect(result?.delivery).toMatchObject({
        outcome: 'success',
        inReplyTo: retried!.id,
        sourceMessageId: assistantId
      })
      expect(agentSessionMessageService.getSessionMessage('sender', failedResult!.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'failed',
        error: { code: 'TARGET_UNAVAILABLE' }
      })
      expect(agentSessionMessageService.getSessionMessage('target', retried!.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'success'
      })
    })

    it('delivers a completion retry as a new result while the sender still processes the failure', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const failedResult = agentSessionMessageService.failSessionDelivery(request, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })
      // The sender picks up the failure report but has not finished it yet.
      const senderAssistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d095'
      agentSessionMessageService.saveMessage({
        sessionId: 'sender',
        message: {
          id: senderAssistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Sender handling it' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('sender', failedResult!.id, 'delivering', {
        expected: ['accepted'],
        turnRef: senderAssistantId
      })

      const retried = agentSessionMessageService.retrySessionDelivery('target', request.id)
      expect(retried?.delivery).toMatchObject({ status: 'accepted' })

      const assistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d096'
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: assistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Completed after retry' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', retried!.id, 'delivering', {
        expected: ['accepted'],
        turnRef: assistantId
      })
      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: retried!.id,
        assistantMessageId: assistantId,
        outcome: 'success'
      })

      // The in-flight failure report keeps its identity and the retried
      // completion is delivered on the follow-up request instead of consuming a
      // request without a reply.
      expect(result).not.toBeNull()
      expect(result?.id).not.toBe(failedResult?.id)
      expect(result?.delivery).toMatchObject({
        outcome: 'success',
        inReplyTo: retried!.id,
        sourceMessageId: assistantId
      })
      expect(agentSessionMessageService.getSessionMessage('sender', failedResult!.id).delivery).toMatchObject({
        status: 'delivering',
        outcome: 'failed'
      })
      expect(agentSessionMessageService.getSessionMessage('target', retried!.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'success'
      })
    })

    it('records a second admission failure on the follow-up request after the sender consumed the first', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const failedResult = agentSessionMessageService.failSessionDelivery(request, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })
      const senderAssistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d097'
      agentSessionMessageService.saveMessage({
        sessionId: 'sender',
        message: {
          id: senderAssistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Sender handled it' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('sender', failedResult!.id, 'delivering', {
        expected: ['accepted'],
        turnRef: senderAssistantId
      })
      agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'sender',
        requestMessageId: failedResult!.id,
        assistantMessageId: senderAssistantId,
        outcome: 'success'
      })

      const retried = agentSessionMessageService.retrySessionDelivery('target', request.id)
      const secondFailure = agentSessionMessageService.failSessionDelivery(retried!, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Still unavailable'
      })

      expect(secondFailure).not.toBeNull()
      expect(secondFailure?.id).not.toBe(failedResult?.id)
      expect(secondFailure?.delivery).toMatchObject({
        outcome: 'failed',
        inReplyTo: retried!.id,
        sourceMessageId: null
      })
      expect(agentSessionMessageService.getSessionMessage('sender', failedResult!.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'failed',
        error: { code: 'TARGET_UNAVAILABLE', message: 'Target unavailable' }
      })
    })

    it('refuses to retry failures that already ran past admission', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      agentSessionMessageService.failSessionDelivery(request, {
        code: 'CALLER_SESSION_DELETED',
        message: 'Caller Session was deleted'
      })

      expect(agentSessionMessageService.retrySessionDelivery('target', request.id)).toBeNull()
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed'
      })
    })

    it('does not retry a delivery that is not failed', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'none'
      })

      expect(agentSessionMessageService.retrySessionDelivery('target', request.id)).toBeNull()
    })

    it('retries a completion result row whose sender dispatch failed before admission', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const targetAssistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d098'
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: targetAssistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Completed' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: targetAssistantId
      })
      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: targetAssistantId,
        outcome: 'success'
      })
      expect(result?.delivery).toMatchObject({ status: 'accepted', outcome: 'success' })
      // Dispatch of the result into the sender fails before admission: the
      // frozen report must survive and the failure is recorded separately.
      agentSessionMessageService.failSessionDelivery(result!, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })
      expect(agentSessionMessageService.getSessionMessage('sender', result!.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'success',
        error: null,
        dispatchFailure: { code: 'TARGET_UNAVAILABLE', admittedBeforeFailure: false }
      })
      // Retry flips the same row back, preserving the reported outcome so the
      // sender can still consume the completion callback exactly once.
      const retried = agentSessionMessageService.retrySessionDelivery('sender', result!.id)
      expect(retried?.id).toBe(result!.id)
      expect(retried?.delivery).toMatchObject({
        status: 'accepted',
        outcome: 'success',
        error: null,
        dispatchFailure: null,
        inReplyTo: request.id
      })
      expect(agentSessionMessageService.retrySessionDelivery('sender', result!.id)).toBeNull()
    })

    it('does not retry a completion result row whose sender dispatch failed after admission', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const targetAssistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d098'
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: targetAssistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Completed' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: targetAssistantId
      })
      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: targetAssistantId,
        outcome: 'success'
      })
      const senderAssistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d092'
      agentSessionMessageService.saveMessage({
        sessionId: 'sender',
        message: {
          id: senderAssistantId,
          role: 'assistant',
          status: 'pending',
          data: { parts: [{ type: 'text', text: 'Working' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('sender', result!.id, 'delivering', {
        expected: ['accepted'],
        turnRef: senderAssistantId
      })
      agentSessionMessageService.failSessionDelivery(result!, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })
      expect(agentSessionMessageService.getSessionMessage('sender', result!.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'success',
        dispatchFailure: { code: 'TARGET_UNAVAILABLE', admittedBeforeFailure: true }
      })
      // The sender turn already started: redelivering would run it twice.
      expect(agentSessionMessageService.retrySessionDelivery('sender', result!.id)).toBeNull()
    })

    it('retries a legacy completion result row whose primary error is a proven pre-admission dispatch failure', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const targetAssistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d098'
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: targetAssistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Completed' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: targetAssistantId
      })
      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: targetAssistantId,
        outcome: 'success'
      })
      expect(result?.delivery).toMatchObject({ status: 'accepted', outcome: 'success' })
      // Simulate a row persisted before `dispatchFailure` existed: the sender-side
      // dispatch failure is the primary error, explicitly marked pre-admission.
      application.get('DbService').withWriteTx((tx) => {
        tx.update(agentSessionMessageTable)
          .set({
            deliveryStatus: 'failed',
            delivery: {
              ...result!.delivery!,
              outcome: 'failed',
              error: { code: 'TARGET_UNAVAILABLE', message: 'Target unavailable' },
              admittedBeforeFailure: false
            }
          })
          .where(eq(agentSessionMessageTable.id, result!.id))
          .run()
      })
      const retried = agentSessionMessageService.retrySessionDelivery('sender', result!.id)
      expect(retried?.id).toBe(result!.id)
      expect(retried?.delivery).toMatchObject({ status: 'accepted', outcome: 'failed', inReplyTo: request.id })
    })

    it('stamps post-admission provenance on an interrupted finalization and its completion result', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const targetAssistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d098'
      agentSessionMessageService.saveMessage({
        sessionId: 'target',
        message: {
          id: targetAssistantId,
          role: 'assistant',
          status: 'paused',
          data: { parts: [{ type: 'text', text: 'Partial' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: targetAssistantId
      })
      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'target',
        requestMessageId: request.id,
        assistantMessageId: targetAssistantId,
        outcome: 'interrupted'
      })
      expect(result?.delivery).toMatchObject({
        status: 'accepted',
        outcome: 'interrupted',
        admittedBeforeFailure: true
      })
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'interrupted',
        admittedBeforeFailure: true
      })
    })

    it('keeps a delivery result frozen while the sender processes it', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      const failedResult = agentSessionMessageService.failSessionDelivery(request, {
        code: 'TARGET_UNAVAILABLE',
        message: 'Target unavailable'
      })
      expect(failedResult?.delivery).toMatchObject({ outcome: 'failed' })
      const senderAssistantId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d092'
      agentSessionMessageService.saveMessage({
        sessionId: 'sender',
        message: {
          id: senderAssistantId,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Sender handled it' }] }
        }
      })
      agentSessionMessageService.transitionSessionDelivery('sender', failedResult!.id, 'delivering', {
        expected: ['accepted'],
        turnRef: senderAssistantId
      })

      const result = agentSessionMessageService.finalizeSessionDelivery({
        requestSessionId: 'sender',
        requestMessageId: failedResult!.id,
        assistantMessageId: senderAssistantId,
        outcome: 'success'
      })

      expect(result).toBeNull()
      expect(agentSessionMessageService.getSessionMessage('sender', failedResult!.id).delivery).toMatchObject({
        status: 'consumed',
        outcome: 'failed',
        error: { code: 'TARGET_UNAVAILABLE' }
      })
    })

    it('terminalizes an unfinished completion request before moving its target Session to Trash', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })

      agentSessionService.delete('target')

      const [result] = agentSessionMessageService.listSessionDeliveries({
        sessionId: 'sender',
        requestId: request.id
      })
      expect(result).toMatchObject({
        sessionId: 'sender',
        delivery: {
          inReplyTo: request.id,
          outcome: 'failed',
          error: { code: 'TARGET_SESSION_DELETED' }
        }
      })
      expect(agentSessionMessageService.listRecoverableSessionDeliveries('target')).toEqual([])

      agentSessionService.restore('target')
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'interrupted',
        error: { code: 'TARGET_SESSION_DELETED' }
      })
      // The interruption happened before admission, so fixing the cause and
      // retrying must stay possible.
      const retried = agentSessionMessageService.retrySessionDelivery('target', request.id)
      expect(retried).not.toBeNull()
      expect(retried?.delivery).toMatchObject({ status: 'accepted', outcome: null, error: null })
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        retriedAsRequestId: retried!.id
      })
    })

    it('denies retry for a delivering request interrupted by target session deletion', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: 'assistant-turn'
      })

      agentSessionService.delete('target')
      agentSessionService.restore('target')

      // The request had already been admitted when the Session was deleted, so
      // retrying would run the input twice.
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'interrupted',
        error: { code: 'TARGET_SESSION_DELETED' },
        admittedBeforeFailure: true
      })
      expect(agentSessionMessageService.retrySessionDelivery('target', request.id)).toBeNull()
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed'
      })
    })

    it('denies retry for a restored legacy session-deletion interruption without pre-admission proof', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: 'assistant-turn'
      })

      agentSessionService.delete('target')
      // Simulate a row persisted before admittedBeforeFailure existed: the
      // interruption may have happened after admission, so provenance is gone.
      const [stored] = await dbh.db
        .select({ delivery: agentSessionMessageTable.delivery })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, request.id))
      const legacyDelivery = { ...stored.delivery! }
      delete legacyDelivery.admittedBeforeFailure
      await dbh.db
        .update(agentSessionMessageTable)
        .set({ delivery: legacyDelivery })
        .where(eq(agentSessionMessageTable.id, request.id))

      agentSessionService.restore('target')
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'interrupted',
        error: { code: 'TARGET_SESSION_DELETED' }
      })
      expect(
        'admittedBeforeFailure' in (agentSessionMessageService.getSessionMessage('target', request.id).delivery ?? {})
      ).toBe(false)
      // Without proof the failure predates admission, retry must not requeue
      // the already-admitted input once the target is back.
      expect(agentSessionMessageService.retrySessionDelivery('target', request.id)).toBeNull()
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed'
      })
    })

    it('interrupts an active completion before deleting its Agent while retaining the target Session', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: 'assistant-turn'
      })

      agentService.deleteAgent('agent-b', { deleteSessions: false })

      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'interrupted',
        error: { code: 'TARGET_AGENT_DELETED' }
      })
      expect(agentSessionService.getById('target')).toMatchObject({ id: 'target', agentId: 'agent-b' })
      const [retained] = await dbh.db
        .select({ agentId: agentSessionTable.agentId })
        .from(agentSessionTable)
        .where(eq(agentSessionTable.id, 'target'))
      expect(retained.agentId).toBe('agent-b')
      const [result] = agentSessionMessageService.listSessionDeliveries({ sessionId: 'sender', requestId: request.id })
      expect(result.delivery).toMatchObject({
        inReplyTo: request.id,
        outcome: 'interrupted',
        error: { code: 'TARGET_AGENT_DELETED' }
      })

      agentService.restoreAgent('agent-b')
      expect(agentSessionService.getById('target').agentId).toBe('agent-b')
      // The request had already been admitted when the Agent was deleted, so
      // retrying would run the input twice.
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'interrupted',
        error: { code: 'TARGET_AGENT_DELETED' },
        admittedBeforeFailure: true
      })
      expect(agentSessionMessageService.retrySessionDelivery('target', request.id)).toBeNull()
    })

    it('denies retry for a restored legacy agent-deletion interruption without pre-admission proof', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: 'assistant-turn'
      })

      agentService.deleteAgent('agent-b', { deleteSessions: false })
      // Simulate a row persisted before admittedBeforeFailure existed: the
      // interruption may have happened after admission, so provenance is gone.
      const [stored] = await dbh.db
        .select({ delivery: agentSessionMessageTable.delivery })
        .from(agentSessionMessageTable)
        .where(eq(agentSessionMessageTable.id, request.id))
      const legacyDelivery = { ...stored.delivery! }
      delete legacyDelivery.admittedBeforeFailure
      await dbh.db
        .update(agentSessionMessageTable)
        .set({ delivery: legacyDelivery })
        .where(eq(agentSessionMessageTable.id, request.id))

      agentService.restoreAgent('agent-b')
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'interrupted',
        error: { code: 'TARGET_AGENT_DELETED' }
      })
      // Without proof the failure predates admission, retry must not requeue
      // the already-admitted input once the agent is back.
      expect(agentSessionMessageService.retrySessionDelivery('target', request.id)).toBeNull()
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed'
      })
    })

    it('does not write an interruption result to a trashed caller when retaining a deleted Agent Session', async () => {
      await seedAgent('agent-a', 'Agent A')
      await seedAgent('agent-b', 'Agent B')
      await seedSession({ id: 'sender', agentId: 'agent-a', name: 'Sender', orderKey: 'b0' })
      await seedSession({ id: 'target', agentId: 'agent-b', name: 'Target', orderKey: 'b1' })
      const request = agentSessionMessageService.acceptSessionDelivery({
        senderAgentId: 'agent-a',
        senderSessionId: 'sender',
        receiverSessionId: 'target',
        content: 'Do the work',
        replyPolicy: 'completion'
      })
      agentSessionMessageService.transitionSessionDelivery('target', request.id, 'delivering', {
        expected: ['accepted'],
        turnRef: 'assistant-turn'
      })
      agentSessionService.delete('sender')

      agentService.deleteAgent('agent-b', { deleteSessions: false })

      expect(
        dbh.db
          .select({ id: agentSessionMessageTable.id })
          .from(agentSessionMessageTable)
          .where(and(eq(agentSessionMessageTable.sessionId, 'sender'), ne(agentSessionMessageTable.role, 'root')))
          .all()
      ).toEqual([])
      expect(agentSessionMessageService.getSessionMessage('target', request.id).delivery).toMatchObject({
        status: 'failed',
        outcome: 'interrupted',
        error: { code: 'TARGET_AGENT_DELETED' }
      })
    })
  })

  describe('findCrashOrphanedAssistantMessages + resolveCrashOrphanedMessages (boot reconcile)', () => {
    it('finds only pending assistant rows and resolves them to error with the given data', async () => {
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
      const PENDING = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d010'
      const DONE = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d011'
      const PENDING_USER = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d012'
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { id: PENDING, role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { id: DONE, role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'done' }] } }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { id: PENDING_USER, role: 'user', status: 'pending', data: { parts: [{ type: 'text', text: 'q' }] } }
      })

      expect(agentSessionMessageService.findCrashOrphanedAssistantMessages()).toEqual([
        { id: PENDING, sessionId: SESSION_ID, data: { parts: [] } }
      ])

      now.mockReturnValue(5_000)
      const finalizedData = { parts: [{ type: 'text' as const, text: 'terminalized' }] }
      agentSessionMessageService.resolveCrashOrphanedMessages([{ id: PENDING, data: finalizedData }], [SESSION_ID])
      expect(agentSessionMessageService.findCrashOrphanedAssistantMessages()).toEqual([])
      const row = agentSessionMessageService.getSessionMessage(SESSION_ID, PENDING)
      const [session] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, SESSION_ID))
      expect(row.status).toBe('error')
      expect(row.data.parts).toEqual([
        { type: 'text', text: 'terminalized' },
        expect.objectContaining({
          type: 'data-error',
          data: expect.objectContaining({ i18nKey: 'turn.orphaned_by_restart', errorSource: 'local' })
        })
      ])
      expect(session.lastActivityAt).toBe(1_000)
    })

    it('attaches custom sentinel on empty orphaned rows and avoids duplicate data-error parts', () => {
      const EMPTY_PENDING = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d091'
      const ERRORED_PENDING = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d092'
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { id: EMPTY_PENDING, role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { id: ERRORED_PENDING, role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      const existingError = { type: 'data-error' as const, data: { name: 'Error', message: 'existing', stack: null } }

      agentSessionMessageService.resolveCrashOrphanedMessages(
        [
          { id: EMPTY_PENDING, data: { parts: [] } },
          { id: ERRORED_PENDING, data: { parts: [existingError] } }
        ],
        [SESSION_ID],
        'turn.interrupted'
      )

      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, EMPTY_PENDING).data.parts).toEqual([
        expect.objectContaining({
          type: 'data-error',
          data: expect.objectContaining({ i18nKey: 'turn.interrupted', errorSource: 'local' })
        })
      ])
      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ERRORED_PENDING).data.parts).toEqual([
        existingError
      ])
    })

    it('finds settled assistant rows whose approval registry was lost on restart', () => {
      const ORPHANED = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d013'
      const COMPLETE = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d014'
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: ORPHANED,
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              {
                type: 'dynamic-tool',
                toolCallId: 'tool-call-1',
                toolName: 'screenshot',
                state: 'approval-requested',
                input: {},
                approval: { id: 'approval-1' }
              }
            ]
          }
        }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: COMPLETE,
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              {
                type: 'dynamic-tool',
                toolCallId: 'tool-call-2',
                toolName: 'list_tabs',
                state: 'output-available',
                input: {},
                output: {}
              }
            ]
          }
        }
      })

      expect(agentSessionMessageService.findCrashOrphanedAssistantMessages()).toEqual([
        expect.objectContaining({ id: ORPHANED, sessionId: SESSION_ID })
      ])
    })

    it('finds boot orphans through indexes instead of scanning every message and part', () => {
      const plan: string[] = []
      const prepare = dbh.sqlite.prepare.bind(dbh.sqlite)
      const spy = vi.spyOn(dbh.sqlite, 'prepare').mockImplementation((source: string) => {
        const statement = prepare(source)
        if (!source.includes("'approval-requested'")) return statement
        const all = statement.all.bind(statement)
        statement.all = (...params: unknown[]) => {
          const rows = prepare('EXPLAIN QUERY PLAN ' + source).all(...params) as Array<{ detail: string }>
          plan.push(...rows.map((row) => row.detail))
          return all(...params)
        }
        return statement
      })

      try {
        agentSessionMessageService.findCrashOrphanedAssistantMessages(['claude-code'])
      } finally {
        spy.mockRestore()
      }

      expect(plan).toContain('SCAN part USING INDEX agent_session_message_part_approval_requested_idx')
      expect(plan).not.toContain('SCAN agent_session_message')
      expect(plan).not.toContain('SCAN part')
    })

    it('discards resume tokens only for the affected sessions', async () => {
      const OTHER_SESSION_ID = 'session-2'
      await seedSession({ id: OTHER_SESSION_ID, name: 'Other', orderKey: 'a1' })
      const PENDING = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d020'
      const EARLIER = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d021'
      const OTHER = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d022'
      const earlierCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: 'token-earlier',
        status: 'active'
      })
      const crashedCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: 'token-crashed',
        status: 'active'
      })
      const otherCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: OTHER_SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: 'token-other',
        status: 'active'
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        contextId: earlierCtx.id,
        message: { id: EARLIER, role: 'assistant', status: 'success', data: { parts: [] } }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        contextId: crashedCtx.id,
        message: { id: PENDING, role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      agentSessionMessageService.saveMessage({
        sessionId: OTHER_SESSION_ID,
        contextId: otherCtx.id,
        message: { id: OTHER, role: 'assistant', status: 'success', data: { parts: [] } }
      })

      agentSessionMessageService.resolveCrashOrphanedMessages([{ id: PENDING, data: { parts: [] } }], [SESSION_ID])

      // The whole crashed session loses its tokens — the earlier turn's token would still resume
      // the untrusted external CLI state, so the next connection must start without one.
      expect(agentSessionMessageService.getLastRuntimeResumeToken(SESSION_ID)).toBeNull()
      expect(agentSessionMessageService.getLastRuntimeResumeToken(OTHER_SESSION_ID)).toBe('token-other')
    })

    it('preserves an active migrated or forked context without input_context_id when a pre-start pending placeholder crashes', () => {
      const SETTLED = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d030'
      const NEXT_USER = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d031'
      const PRE_START_PENDING = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d032'
      const migratedCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: '459f4526-1111-4111-8111-111111111111',
        status: 'active'
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        contextId: migratedCtx.id,
        message: { id: SETTLED, role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'ok' }] } }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        parentId: SETTLED,
        message: { id: NEXT_USER, role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'next' }] } }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        parentId: NEXT_USER,
        message: { id: PRE_START_PENDING, role: 'assistant', status: 'pending', data: { parts: [] } }
      })

      agentSessionMessageService.resolveCrashOrphanedMessages(
        [{ id: PRE_START_PENDING, data: { parts: [] } }],
        [SESSION_ID]
      )

      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, PRE_START_PENDING).status).toBe('error')
      expect(agentSessionContextService.context(migratedCtx.id).status).toBe('active')
      expect(agentSessionMessageService.getLastRuntimeResumeToken(SESSION_ID)).toBe(
        '459f4526-1111-4111-8111-111111111111'
      )
      expect(agentSessionContextService.listActiveNativeThreadIds('claude-code')).toContain(
        '459f4526-1111-4111-8111-111111111111'
      )
    })

    it('preserves an active migrated context when an unactivated pending edit reservation crashes', () => {
      const SETTLED = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d040'
      const PENDING_EDIT = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d041'
      const activeCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: '459f4526-2222-4222-8222-222222222222',
        status: 'active'
      })
      const pendingEditCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: '459f4526-3333-4333-8333-333333333333',
        status: 'pending'
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        contextId: activeCtx.id,
        message: { id: SETTLED, role: 'assistant', status: 'success', data: { parts: [] } }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        contextId: pendingEditCtx.id,
        message: { id: PENDING_EDIT, role: 'assistant', status: 'pending', data: { parts: [] } }
      })

      agentSessionMessageService.resolveCrashOrphanedMessages([{ id: PENDING_EDIT, data: { parts: [] } }], [SESSION_ID])

      expect(agentSessionContextService.context(activeCtx.id).status).toBe('active')
      expect(agentSessionContextService.listActiveNativeThreadIds('claude-code')).toContain(
        '459f4526-2222-4222-8222-222222222222'
      )
    })
  })

  it('atomically settles a persisted background tool approval with the user-updated input', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'tool-AskUserQuestion',
              toolCallId: 'tool-call-1',
              state: 'approval-requested',
              input: { questions: [] },
              approval: { id: 'approval-1' }
            }
          ]
        }
      }
    })
    const updatedInput = { questions: [], answers: { Choice: 'SQLite' } }

    now.mockReturnValue(2_000)
    expect(
      agentSessionMessageService.applyToolApprovalDecision(
        SESSION_ID,
        ASSISTANT_MESSAGE_ID,
        {
          approvalId: 'approval-1',
          approved: true,
          updatedInput
        },
        'live'
      )
    ).toBe(true)

    const saved = agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
    expect(saved.data.parts?.[0]).toMatchObject({
      state: 'approval-responded',
      input: updatedInput,
      approval: { id: 'approval-1', approved: true }
    })
    const [session] = dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, SESSION_ID)).all()
    expect(session.lastActivityAt).toBe(2_000)
    now.mockRestore()
  })

  it('retires a parked approval card so it stops offering a decision the host no longer holds', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'tool-AskUserQuestion',
              toolCallId: 'tool-call-1',
              state: 'approval-requested',
              input: { questions: [] },
              approval: { id: 'approval-1' }
            }
          ]
        }
      }
    })

    const partIds = () =>
      agentSessionMessageService.getStoredMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID).map(({ partId }) => partId)
    const originalIds = partIds()
    expect(agentSessionMessageService.retireAbandonedApproval(SESSION_ID, 'approval-1', 'connection closed')).toBe(true)

    const saved = agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
    expect(saved.data.parts?.[0]).toMatchObject({ state: 'output-error', errorText: 'connection closed' })
    expect(partIds()).toEqual(originalIds)
    // A second sweep (another abort, or shutdown after the same teardown) must not rewrite the row.
    expect(agentSessionMessageService.retireAbandonedApproval(SESSION_ID, 'approval-1', 'connection closed')).toBe(
      false
    )
  })

  it('records a late answer on a retired card exactly once', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'tool-AskUserQuestion',
              toolCallId: 'tool-call-1',
              state: 'approval-requested',
              input: { questions: [] },
              approval: { id: 'approval-1' }
            }
          ]
        }
      }
    })
    agentSessionMessageService.retireAbandonedApproval(SESSION_ID, 'approval-1', 'connection closed')
    const decision = {
      approvalId: 'approval-1',
      approved: true,
      updatedInput: { questions: [], answers: { Choice: 'SQLite' } }
    }

    expect(
      agentSessionMessageService.applyToolApprovalDecision(SESSION_ID, ASSISTANT_MESSAGE_ID, decision, 'undelivered')
    ).toBe(true)
    expect(
      agentSessionMessageService.applyToolApprovalDecision(SESSION_ID, ASSISTANT_MESSAGE_ID, decision, 'undelivered')
    ).toBe(false)
    expect(
      agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts?.[0]
    ).toMatchObject({
      state: 'approval-responded',
      input: decision.updatedInput,
      approval: { id: 'approval-1', approved: true }
    })
  })

  it.each([false, true])(
    'rejects an undeliverable native answer using the original persisted card (retired=%s)',
    (retired) => {
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              {
                type: 'tool-AskUserQuestion',
                toolCallId: 'tool-call',
                state: 'approval-requested',
                input: { responseMode: 'native-request', questions: [] },
                approval: { id: 'approval' }
              }
            ]
          }
        }
      })
      if (retired) agentSessionMessageService.retireAbandonedApproval(SESSION_ID, 'approval', 'connection closed')
      const decision = { approvalId: 'approval', approved: true, updatedInput: { answers: { Choice: 'SQLite' } } }
      expect(
        agentSessionMessageService.applyToolApprovalDecision(SESSION_ID, ASSISTANT_MESSAGE_ID, decision, 'undelivered')
      ).toBe(false)
      const saved = agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
      expect(saved.data.parts?.[0]).toMatchObject({
        state: retired ? 'output-error' : 'approval-requested',
        input: { responseMode: 'native-request' }
      })
    }
  )

  it('leaves an answered approval card and other sessions untouched when retiring an abandoned one', async () => {
    await seedSession({ id: 'session-2', name: 'Other', orderKey: 'a1' })
    const answered = {
      type: 'tool-AskUserQuestion' as const,
      toolCallId: 'tool-call-answered',
      state: 'approval-requested' as const,
      input: { questions: [] },
      approval: { id: 'approval-answered' }
    }
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'success', data: { parts: [answered] } }
    })
    agentSessionMessageService.saveMessage({
      sessionId: 'session-2',
      message: {
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d099',
        role: 'assistant',
        status: 'success',
        data: { parts: [{ ...answered, approval: { id: 'approval-other' } }] }
      }
    })
    agentSessionMessageService.applyToolApprovalDecision(
      SESSION_ID,
      ASSISTANT_MESSAGE_ID,
      {
        approvalId: 'approval-answered',
        approved: true,
        updatedInput: { questions: [], answers: { Choice: 'SQLite' } }
      },
      'live'
    )

    expect(
      agentSessionMessageService.retireAbandonedApproval(SESSION_ID, 'approval-answered', 'connection closed')
    ).toBe(false)
    expect(agentSessionMessageService.retireAbandonedApproval('session-2', 'approval-other', 'connection closed')).toBe(
      true
    )

    expect(
      agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts?.[0]
    ).toMatchObject({ state: 'approval-responded', approval: { id: 'approval-answered', approved: true } })
    expect(
      agentSessionMessageService.getSessionMessage('session-2', '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d099').data.parts?.[0]
    ).toMatchObject({ state: 'output-error' })
  })

  it('settles a parked approval-requested card by approvalId when auto-resolved', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'tool-write',
              toolCallId: 'tool-call-write',
              state: 'approval-requested',
              input: { path: 'a.txt', content: 'hi' },
              approval: { id: 'approval-auto' }
            }
          ]
        }
      }
    })

    expect(
      agentSessionMessageService.applyPendingToolApprovalDecision(SESSION_ID, {
        approvalId: 'approval-auto',
        approved: true
      })
    ).toBe(true)
    expect(
      agentSessionMessageService.applyPendingToolApprovalDecision(SESSION_ID, {
        approvalId: 'approval-auto',
        approved: true
      })
    ).toBe(false)
    expect(
      agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts?.[0]
    ).toMatchObject({
      state: 'approval-responded',
      approval: { id: 'approval-auto', approved: true }
    })
  })

  it('keeps attachment refs in sync with agent-session message history', async () => {
    await dbh.db.insert(fileEntryTable).values({
      id: FILE_ENTRY_ID,
      origin: 'internal',
      name: 'report',
      ext: 'pdf',
      size: 42,
      cleanupPolicy: 'delete_when_unreferenced'
    })
    const filePart = {
      type: 'file' as const,
      url: 'file:///stale/location/report.pdf',
      mediaType: 'application/pdf',
      filename: 'report.pdf',
      providerMetadata: { cherry: { fileEntryId: FILE_ENTRY_ID } }
    }

    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'inspect' }, filePart, filePart] }
      }
    })

    expect(await dbh.db.select().from(agentSessionMessageFileRefTable)).toEqual([
      expect.objectContaining({ fileEntryId: FILE_ENTRY_ID, sourceId: USER_MESSAGE_ID, role: 'attachment' })
    ])

    agentSessionMessageService.updateSessionMessage(SESSION_ID, USER_MESSAGE_ID, {
      data: { parts: [{ type: 'text', text: 'attachment removed' }] }
    })
    expect(await dbh.db.select().from(agentSessionMessageFileRefTable)).toEqual([])

    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: USER_MESSAGE_ID, role: 'user', data: { parts: [filePart] } }
    })
    agentSessionMessageService.deleteSessionMessage(SESSION_ID, USER_MESSAGE_ID)
    expect(await dbh.db.select().from(agentSessionMessageFileRefTable)).toEqual([])
  })

  it('creates messages with service-owned audit timestamps', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)

    const saved = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'hello' }] }
      }
    })

    const [row] = await dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, USER_MESSAGE_ID))
    const [session] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, SESSION_ID))

    expect(row.createdAt).toBe(1_700_000_000_000)
    expect(row.updatedAt).toBe(1_700_000_000_000)
    expect(session.updatedAt).toBe(1_700_000_000_000)
    expect(session.lastActivityAt).toBe(1_700_000_000_000)
    expect(saved.createdAt).toBe('2023-11-14T22:13:20.000Z')
    expect(saved.updatedAt).toBe('2023-11-14T22:13:20.000Z')
  })

  it('rolls back the first message when the second message in a batch is invalid', () => {
    expect(() =>
      application.get('DbService').withWriteTx((tx) =>
        agentSessionMessageService.saveMessagesTx(tx, {
          sessionId: SESSION_ID,
          messages: [
            { id: USER_MESSAGE_ID, role: 'user', data: { parts: [{ type: 'text', text: 'run' }] } },
            { id: 'invalid-id', role: 'assistant', data: { parts: [] } }
          ]
        })
      )
    ).toThrow('Agent session message id must be a UUID')
    expect(
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, USER_MESSAGE_ID)).all()
    ).toEqual([])
  })

  it('writes neither user nor pending assistant when the session agent changed before the transaction', async () => {
    expect(() =>
      dbh.db.transaction((tx) =>
        agentSessionMessageService.saveMessagesTx(
          tx,
          {
            sessionId: SESSION_ID,
            messages: [
              {
                id: USER_MESSAGE_ID,
                role: 'user',
                status: 'success',
                data: { parts: [{ type: 'text', text: 'run' }] }
              },
              { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'pending', data: { parts: [] } }
            ]
          },
          'agent-that-no-longer-owns-session'
        )
      )
    ).toThrow(`Session with id '${SESSION_ID}' not found`)

    expect(
      await dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.sessionId, SESSION_ID))
    ).toEqual([])
  })

  it('writes neither message when the owning Agent changed after validation', async () => {
    await seedAgent('agent-a', 'Agent A')
    await dbh.db.update(agentSessionTable).set({ agentId: 'agent-a' }).where(eq(agentSessionTable.id, SESSION_ID))
    const [agent] = await dbh.db.select().from(agentTable).where(eq(agentTable.id, 'agent-a'))
    await dbh.db
      .update(agentTable)
      .set({ name: 'Agent A updated', updatedAt: agent.updatedAt + 1 })
      .where(eq(agentTable.id, 'agent-a'))

    expect(() =>
      dbh.db.transaction((tx) =>
        agentSessionMessageService.saveMessagesTx(
          tx,
          {
            sessionId: SESSION_ID,
            messages: [
              {
                id: USER_MESSAGE_ID,
                role: 'user',
                status: 'success',
                data: { parts: [{ type: 'text', text: 'run' }] }
              },
              { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'pending', data: { parts: [] } }
            ]
          },
          {
            id: 'agent-a',
            updatedAt: new Date(agent.updatedAt).toISOString(),
            model: 'provider::validated-model',
            type: 'claude-code'
          }
        )
      )
    ).toThrow("Agent 'agent-a' was modified by another user")

    expect(
      await dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.sessionId, SESSION_ID))
    ).toEqual([])
  })

  it('compares legacy cherry-claw rows by their normalized runtime type', async () => {
    dbh.db.insert(userProviderTable).values({ providerId: 'legacy', name: 'Legacy', orderKey: 'p0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'legacy::model',
        providerId: 'legacy',
        modelId: 'model',
        presetModelId: 'model',
        name: 'Legacy model',
        isEnabled: true,
        isHidden: false,
        orderKey: 'm0'
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values({
        id: 'legacy-agent',
        type: 'cherry-claw',
        name: 'Legacy Agent',
        instructions: '',
        model: 'legacy::model',
        orderKey: 'a0'
      })
      .run()
    dbh.db.update(agentSessionTable).set({ agentId: 'legacy-agent' }).where(eq(agentSessionTable.id, SESSION_ID)).run()
    const [agent] = dbh.db.select().from(agentTable).where(eq(agentTable.id, 'legacy-agent')).all()

    expect(() =>
      dbh.db.transaction((tx) =>
        agentSessionMessageService.saveMessagesTx(
          tx,
          {
            sessionId: SESSION_ID,
            messages: [
              {
                id: USER_MESSAGE_ID,
                role: 'user',
                status: 'success',
                data: { parts: [{ type: 'text', text: 'run' }] }
              },
              { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'pending', data: { parts: [] } }
            ]
          },
          {
            id: 'legacy-agent',
            updatedAt: new Date(agent.updatedAt).toISOString(),
            model: 'legacy::model',
            type: 'claude-code'
          }
        )
      )
    ).not.toThrow()
  })

  it('terminalizes a pending assistant after live persistence fails', () => {
    const resumeCtx = agentSessionContextService.reserveBranchTx(dbh.db, {
      sessionId: SESSION_ID,
      runtimeKind: 'claude-code',
      nativeThreadId: 'resume-token',
      status: 'active'
    })
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      contextId: resumeCtx.id,
      message: { id: USER_MESSAGE_ID, role: 'user', status: 'success', data: { parts: [] } }
    })
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    notifyDataApiDataChangeMock.mockClear()

    agentSessionMessageService.markAssistantMessageTerminalError(SESSION_ID, ASSISTANT_MESSAGE_ID)

    const marked = agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
    expect(marked.status).toBe('error')
    expect(marked.data.parts).toEqual([
      expect.objectContaining({
        type: 'data-error',
        data: expect.objectContaining({ i18nKey: 'turn.persist_failed', errorSource: 'local' })
      })
    ])
    expect(agentSessionMessageService.getLastRuntimeResumeToken(SESSION_ID)).toBe('resume-token')
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      {
        endpoint: '/agent-sessions/:sessionId/messages',
        kind: 'projection',
        routeParams: { sessionId: SESSION_ID },
        entityIds: [ASSISTANT_MESSAGE_ID]
      }
    ])
  })

  it('preserves existing parts and skips duplicate sentinel in markAssistantMessageTerminalError', () => {
    const PARTIAL_ID = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d098'
    const ALREADY_ERRORED_ID = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d099'
    const existingError = { type: 'data-error' as const, data: { name: 'Error', message: 'boom', stack: null } }

    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: PARTIAL_ID,
        role: 'assistant',
        status: 'pending',
        data: { parts: [{ type: 'text', text: 'partial' }] }
      }
    })
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ALREADY_ERRORED_ID,
        role: 'assistant',
        status: 'pending',
        data: { parts: [existingError] }
      }
    })

    agentSessionMessageService.markAssistantMessageTerminalError(SESSION_ID, PARTIAL_ID, {
      name: 'DeliveryError',
      message: 'launch failed',
      stack: null
    })
    agentSessionMessageService.markAssistantMessageTerminalError(SESSION_ID, ALREADY_ERRORED_ID)

    expect(agentSessionMessageService.getSessionMessage(SESSION_ID, PARTIAL_ID).data.parts).toEqual([
      { type: 'text', text: 'partial' },
      { type: 'data-error', data: { name: 'DeliveryError', message: 'launch failed', stack: null } }
    ])
    expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ALREADY_ERRORED_ID).data.parts).toEqual([
      existingError
    ])
  })

  it('keeps createdAt stable when updating an existing message', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)

    const created = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'hello' }] }
      }
    })
    now.mockReturnValue(1_700_000_000_500)
    const updated = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'edited' }] }
      }
    })

    const [row] = await dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, USER_MESSAGE_ID))
    const [session] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, SESSION_ID))

    expect(row.createdAt).toBe(1_700_000_000_000)
    expect(row.updatedAt).toBe(1_700_000_000_500)
    expect(session.updatedAt).toBe(1_700_000_000_500)
    expect(session.lastActivityAt).toBe(1_700_000_000_000)
    expect(updated.createdAt).toBe(created.createdAt)
    expect(updated.updatedAt).toBe('2023-11-14T22:13:20.500Z')
  })

  it('advances each pending assistant response segment but not a terminal rewrite', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'pending', data: { parts: [] } }
    })

    now.mockReturnValue(1_700_000_000_500)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'done' }] }
      }
    })

    now.mockReturnValue(1_700_000_001_000)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'projection rewrite' }] }
      }
    })

    const [message] = await dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, ASSISTANT_MESSAGE_ID))
    const [session] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, SESSION_ID))
    expect(session.lastActivityAt).toBe(1_700_000_000_500)
    expect(session.updatedAt).toBe(1_700_000_001_000)

    now.mockReturnValue(1_700_000_001_500)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'pending', data: message.data }
    })
    now.mockReturnValue(1_700_000_002_000)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'success', data: message.data }
    })

    const [continuedSession] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, SESSION_ID))
    expect(continuedSession.lastActivityAt).toBe(1_700_000_002_000)
  })

  it('keeps session activity after messages are deleted', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: USER_MESSAGE_ID, role: 'user', status: 'success', data: { parts: [] } }
    })
    now.mockReturnValue(2_000)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    now.mockReturnValue(3_000)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'success', data: { parts: [] } }
    })

    agentSessionMessageService.deleteSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
    const [session] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, SESSION_ID))
    expect(session.lastActivityAt).toBe(3_000)

    agentSessionMessageService.deleteSessionMessage(SESSION_ID, USER_MESSAGE_ID)
    const [emptySession] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, SESSION_ID))
    expect(emptySession.lastActivityAt).toBe(3_000)
  })

  it('publishes the data change derived from an inserted or updated message', () => {
    agentSessionMessageService.saveMessage(
      {
        sessionId: SESSION_ID,
        message: {
          id: USER_MESSAGE_ID,
          role: 'user',
          data: { parts: [{ type: 'text', text: 'hello' }] }
        }
      },
      { publishDataChange: true }
    )

    expect(notifyDataApiDataChangeMock).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        { endpoint: '/agent-sessions/latest' },
        {
          endpoint: '/agent-sessions/:sessionId/messages',
          kind: 'membership',
          routeParams: { sessionId: SESSION_ID },
          entityIds: [USER_MESSAGE_ID]
        }
      ])
    )

    agentSessionMessageService.saveMessage(
      {
        sessionId: SESSION_ID,
        message: {
          id: USER_MESSAGE_ID,
          role: 'user',
          data: { parts: [{ type: 'text', text: 'updated' }] }
        }
      },
      { publishDataChange: true }
    )

    expect(notifyDataApiDataChangeMock).toHaveBeenLastCalledWith([
      {
        endpoint: '/agent-sessions/:sessionId/messages',
        kind: 'projection',
        routeParams: { sessionId: SESSION_ID },
        entityIds: [USER_MESSAGE_ID]
      },
      { endpoint: '/agent-sessions/:sessionId/messages/:messageId', entityIds: [USER_MESSAGE_ID] }
    ])
  })

  it('reads and updates message data within the owning Agent session', async () => {
    const otherSessionId = 'session-other-update'
    await seedSession({ id: otherSessionId, name: 'Other Session', orderKey: 'b0' })
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'error',
        data: { parts: [{ type: 'data-error', data: { message: 'failed' } }] }
      }
    })

    expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).status).toBe('error')
    expect(() => agentSessionMessageService.getSessionMessage(otherSessionId, ASSISTANT_MESSAGE_ID)).toThrow(
      "Message with id '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d002' not found"
    )

    const data = {
      parts: [
        {
          type: 'data-error' as const,
          data: { message: 'failed' },
          providerMetadata: { cherry: { diagnosis: { summary: 'Check the provider' } } }
        }
      ]
    }
    const updated = agentSessionMessageService.updateSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID, { data })

    expect(updated.data).toEqual(data)
    expect(updated.status).toBe('error')
    expect(() =>
      agentSessionMessageService.updateSessionMessage(otherSessionId, ASSISTANT_MESSAGE_ID, { data })
    ).toThrow("Message with id '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d002' not found")
  })

  it('makes messages unaddressable while their Session is archived', async () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'archived session secret' }] }
      }
    })
    await dbh.db.update(agentSessionTable).set({ deletedAt: 100 }).where(eq(agentSessionTable.id, SESSION_ID))

    expect(() => agentSessionMessageService.listSessionMessages(SESSION_ID)).toThrow(
      `Session with id '${SESSION_ID}' not found`
    )
    expect(() => agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)).toThrow(
      `Session with id '${SESSION_ID}' not found`
    )
    expect(() =>
      agentSessionMessageService.updateSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        data: { parts: [{ type: 'text', text: 'changed while archived' }] }
      })
    ).toThrow(`Session with id '${SESSION_ID}' not found`)
    expect(() => agentSessionMessageService.deleteSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)).toThrow(
      `Session with id '${SESSION_ID}' not found`
    )
    expect(agentSessionMessageService.search({ q: 'archived session secret' }).items).toEqual([])
    expect(agentSessionMessageService.searchRanked({ q: 'archived session secret' })).toEqual([])

    agentSessionService.restore(SESSION_ID)

    expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts).toEqual([
      { type: 'text', text: 'archived session secret' }
    ])
    expect(agentSessionMessageService.search({ q: 'archived session secret' }).items).toHaveLength(1)
    expect(agentSessionMessageService.searchRanked({ q: 'archived session secret' })).toHaveLength(1)
  })

  it('preserves turnOptions when a data patch sends only parts', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'answer' }], turnOptions: { reasoningEffort: 'high', fastMode: true } }
      }
    })

    const updated = agentSessionMessageService.updateSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID, {
      data: { parts: [{ type: 'text', text: 'edited' }] }
    })

    expect(updated.data.parts).toEqual([{ type: 'text', text: 'edited' }])
    expect(updated.data.turnOptions).toEqual({ reasoningEffort: 'high', fastMode: true })
  })

  it('replaces parts on the original assistant row', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: ASSISTANT_MESSAGE_ID,
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            {
              type: 'tool-Agent',
              toolCallId: 'task-root',
              state: 'input-available',
              input: { prompt: 'Audit' }
            }
          ]
        }
      }
    })

    agentSessionMessageService.replaceMessageParts(SESSION_ID, ASSISTANT_MESSAGE_ID, [
      {
        type: 'tool-Agent',
        toolCallId: 'task-root',
        state: 'input-available',
        input: { prompt: 'Audit' }
      },
      {
        type: 'text',
        text: 'Subagent finished',
        providerMetadata: { cherry: { parentToolCallId: 'task-root' } }
      }
    ])

    const saved = agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
    expect(saved.status).toBe('success')
    expect(saved.data.parts).toEqual([
      expect.objectContaining({ toolCallId: 'task-root' }),
      expect.objectContaining({ type: 'text', text: 'Subagent finished' })
    ])
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      {
        endpoint: '/agent-sessions/:sessionId/messages',
        kind: 'projection',
        routeParams: { sessionId: SESSION_ID },
        entityIds: [ASSISTANT_MESSAGE_ID]
      }
    ])
  })

  it('appends a saved batch after the branch tip of a message that already has descendants', async () => {
    const [branch, older, newer, deeper, tipMessage, appended] = [
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e001',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e002',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e003',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e004',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e005',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e006'
    ]
    const text = (value: string) => ({ parts: [{ type: 'text' as const, text: value }] })
    dbh.db.transaction((tx) =>
      agentSessionMessageService.saveMessagesTx(tx, {
        sessionId: SESSION_ID,
        messages: [
          { id: branch, role: 'user', data: text('branch') },
          { id: older, role: 'assistant', data: text('older sibling') }
        ]
      })
    )
    for (const [parentId, id] of [
      [branch, newer],
      [newer, deeper],
      [deeper, tipMessage]
    ])
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        parentId,
        message: { id, role: 'assistant', data: text(id) }
      })
    // The older sibling must not win the walk: the newest child of each level does.
    dbh.db.update(agentSessionMessageTable).set({ createdAt: 1 }).where(eq(agentSessionMessageTable.id, older)).run()

    const resolveTip = vi.spyOn(agentSessionMessageService, 'branchTip')
    dbh.db.transaction((tx) =>
      agentSessionMessageService.saveMessagesTx(tx, {
        sessionId: SESSION_ID,
        messages: [
          { id: branch, role: 'user', data: text('branch edited') },
          { id: appended, role: 'assistant', data: text('appended') }
        ]
      })
    )

    const parentOf = (id: string) =>
      dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, id)).get()!.parentId
    expect(parentOf(appended)).toBe(tipMessage)
    // Only the following message of a batch needs the tip, and one statement resolves it.
    expect(resolveTip).toHaveBeenCalledTimes(1)
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      parentId: tipMessage,
      message: { id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e007', role: 'user', data: text('single') }
    })
    expect(resolveTip).toHaveBeenCalledTimes(1)
  })

  it('keeps the session timestamp aligned with a newly saved message batch', async () => {
    vi.spyOn(Date, 'now').mockReturnValueOnce(1_700_000_001_000).mockReturnValue(1_700_000_002_000)

    dbh.db.transaction((tx) =>
      agentSessionMessageService.saveMessagesTx(tx, {
        sessionId: SESSION_ID,
        messages: [
          {
            id: USER_MESSAGE_ID,
            role: 'user',
            data: { parts: [{ type: 'text', text: 'hello' }] }
          },
          {
            id: ASSISTANT_MESSAGE_ID,
            role: 'assistant',
            status: 'pending',
            data: { parts: [] }
          }
        ]
      })
    )

    const rows = await dbh.db.select().from(agentSessionMessageTable)
    const [session] = await dbh.db.select().from(agentSessionTable).where(eq(agentSessionTable.id, SESSION_ID))

    const content = rows.filter((row) => row.role !== 'root')
    expect(content).toHaveLength(2)
    expect(content.map((row) => row.createdAt)).toEqual([1_700_000_001_000, 1_700_000_001_000])
    expect(session.updatedAt).toBe(1_700_000_001_000)
  })

  it('pages live-session body-free metadata in a closed range without skipping timestamp ties', async () => {
    await seedSession({
      id: 'archived-range-session',
      name: 'Archived range session',
      orderKey: 'a1',
      deletedAt: 250
    })
    await seedSession({ id: 'live-range-session', name: 'Other live session', orderKey: 'a2' })
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: 'range-start',
        sessionId: SESSION_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'start' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: 'range-tie-a',
        sessionId: SESSION_ID,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'tie a' }] },
        status: 'success',
        createdAt: 200,
        updatedAt: 200
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: 'range-tie-z',
        sessionId: SESSION_ID,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'tie z' }] },
        status: 'success',
        createdAt: 200,
        updatedAt: 200
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: 'range-end',
        sessionId: SESSION_ID,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: '结束🙂\n"quoted"\\slash' }] },
        status: 'success',
        delivery: {
          version: 1,
          sender: { agentId: 'sender-agent', sessionId: 'sender-session' },
          receiver: { agentId: 'receiver-agent', sessionId: SESSION_ID },
          replyPolicy: 'completion',
          sourceMessageId: null,
          outcome: null,
          error: null,
          statusAt: '1970-01-01T00:00:00.300Z'
        },
        deliveryStatus: 'accepted',
        deliveryInReplyTo: null,
        deliveryTurnRef: null,
        createdAt: 300,
        updatedAt: 300
      },
      {
        parentId: seedSessionRoot(dbh.db, 'live-range-session'),
        id: 'other-live-range-middle',
        sessionId: 'live-range-session',
        role: 'user',
        data: { parts: [{ type: 'text', text: 'other session' }] },
        status: 'success',
        createdAt: 250,
        updatedAt: 250
      },
      {
        parentId: seedSessionRoot(dbh.db, 'archived-range-session'),
        id: 'archived-range-middle',
        sessionId: 'archived-range-session',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'must not be exported' }] },
        status: 'success',
        createdAt: 250,
        updatedAt: 250
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: 'range-before',
        sessionId: SESSION_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'before' }] },
        status: 'success',
        createdAt: 99,
        updatedAt: 99
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: 'range-after',
        sessionId: SESSION_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'after' }] },
        status: 'success',
        createdAt: 301,
        updatedAt: 301
      }
    ])

    const firstPage = agentSessionMessageService.listLiveCreatedInRangeMetadataPage({
      fromMs: 100,
      toMs: 300,
      limit: 3
    })
    const secondPage = agentSessionMessageService.listLiveCreatedInRangeMetadataPage({
      fromMs: 100,
      toMs: 300,
      limit: 2,
      cursor: firstPage.nextCursor
    })

    expect(firstPage.items.map((message) => message.id)).toEqual([
      'range-end',
      'other-live-range-middle',
      'range-tie-a'
    ])
    expect(secondPage.items.map((message) => message.id)).toEqual(['range-tie-z', 'range-start'])
    expect(secondPage.nextCursor).toBeUndefined()
    const scopedPage = agentSessionMessageService.listLiveCreatedInRangeMetadataPage({
      fromMs: 100,
      toMs: 300,
      sessionId: 'live-range-session',
      limit: 10
    })
    expect(scopedPage.items.map((message) => message.id)).toEqual(['other-live-range-middle'])
    for (const metadata of [...firstPage.items, ...secondPage.items]) {
      const entity = agentSessionMessageService.getSessionMessage(metadata.sessionId, metadata.id)
      expect(metadata).not.toHaveProperty('data')
      expect(metadata.createdAt).toBe(entity.createdAt)
      expect(metadata.entityJsonBytes).toBe(Buffer.byteLength(JSON.stringify(entity), 'utf8'))
    }
  })

  it('plans the global keyset range walk without a temporary order-by sort', () => {
    const plan = dbh.sqlite
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT agent_session_message.id
         FROM agent_session_message
         INNER JOIN agent_session ON agent_session.id = agent_session_message.session_id
         WHERE agent_session_message.created_at >= ?
           AND agent_session_message.created_at <= ?
           AND agent_session.deleted_at IS NULL
           AND (agent_session_message.created_at < ? OR (agent_session_message.created_at = ? AND agent_session_message.id > ?))
         ORDER BY agent_session_message.created_at DESC, agent_session_message.id ASC
         LIMIT ?`
      )
      .all(100, 300, 200, 200, 'cursor-id', 101) as Array<{ detail: string }>

    expect(plan.some(({ detail }) => detail.includes('USING INDEX agent_session_message_created_at_id_idx'))).toBe(true)
    expect(plan.some(({ detail }) => detail.includes('USE TEMP B-TREE FOR ORDER BY'))).toBe(false)
  })

  it('keeps a paginated steer with its Run and intervening inputs and restores their timeline positions', () => {
    const prompt = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Prompt' }] } }
    })
    const run = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      partIds: ['before', 'after-first', 'after-second'],
      positions: new Map([
        ['before', 2],
        ['after-first', 4],
        ['after-second', 6]
      ]),
      message: {
        role: 'assistant',
        status: 'success',
        data: {
          parts: [
            { type: 'text', text: 'Before' },
            { type: 'text', text: 'After first' },
            { type: 'text', text: 'After second' }
          ]
        }
      }
    })
    const first = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'First steer' }] } }
    })
    const second = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Second steer' }] } }
    })
    agentSessionMessageService.linkReply(SESSION_ID, [first.id, second.id], run.id)
    dbh.db.update(agentSessionMessageTable).set({ pos: 3 }).where(eq(agentSessionMessageTable.id, first.id)).run()
    dbh.db.update(agentSessionMessageTable).set({ pos: 5 }).where(eq(agentSessionMessageTable.id, second.id)).run()
    const page = agentSessionMessageService.listSessionMessages(SESSION_ID, { limit: 1, deferToolOutputs: true })
    expect(page.items.map((message) => message.id)).toEqual([second.id, first.id, run.id])
    expect(page.items[0]).toMatchObject({ replyId: run.id, pos: 5 })
    expect(page.items[1]).toMatchObject({ replyId: run.id, pos: 3 })
    expect(page.items[2]).toMatchObject({
      partIds: ['before', 'after-first', 'after-second'],
      partPositions: [2, 4, 6]
    })
    const older = agentSessionMessageService.listSessionMessages(SESSION_ID, { limit: 1, cursor: page.nextCursor })
    expect(older.items.map((message) => message.id)).toEqual([prompt.id])
  })

  it('publishes the first native placement so an already visible input can become a timeline boundary', () => {
    const input = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Steer' }] } }
    })
    const context = prepareClaudeBranch(SESSION_ID, '/test/placement')
    application
      .get('DbService')
      .withWriteTx((tx) => agentSessionMessageService.bindInputContextTx(tx, SESSION_ID, input.id, context.id))
    notifyDataApiDataChangeMock.mockClear()
    const pos = agentSessionMessageService.saveInputTimelinePosition(SESSION_ID, input.id, context.id, 10)
    expect(pos).toBe(11)
    expect(agentSessionMessageService.getSessionMessage(SESSION_ID, input.id).pos).toBe(pos)
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith([
      {
        endpoint: '/agent-sessions/:sessionId/messages',
        kind: 'projection',
        routeParams: { sessionId: SESSION_ID },
        entityIds: [input.id]
      }
    ])
    notifyDataApiDataChangeMock.mockClear()
    expect(agentSessionMessageService.saveInputTimelinePosition(SESSION_ID, input.id, context.id)).toBeUndefined()
    expect(notifyDataApiDataChangeMock).not.toHaveBeenCalled()
  })

  it('falls back to the newest page when list pagination receives a malformed cursor', async () => {
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: USER_MESSAGE_ID,
        sessionId: SESSION_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'older' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: ASSISTANT_MESSAGE_ID,
        sessionId: SESSION_ID,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'newer' }] },
        status: 'success',
        createdAt: 200,
        updatedAt: 200
      }
    ])

    linkSessionMessageChain(dbh.db, SESSION_ID, [USER_MESSAGE_ID, ASSISTANT_MESSAGE_ID])
    const result = agentSessionMessageService.listSessionMessages(SESSION_ID, {
      cursor: 'not-a-cursor',
      limit: 1
    })

    expect(result.items.map((item) => item.id)).toEqual([ASSISTANT_MESSAGE_ID])
    expect(result.nextCursor).toBe(`200:${ASSISTANT_MESSAGE_ID}`)
  })

  it('anchors list pagination at messageId and continues older pages with cursor', async () => {
    const older = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d301'
    const middle = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d302'
    const target = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d303'
    const newer = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d304'
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: older,
        sessionId: SESSION_ID,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'older' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: middle,
        sessionId: SESSION_ID,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'middle' }] },
        status: 'success',
        createdAt: 200,
        updatedAt: 200
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: target,
        sessionId: SESSION_ID,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'target' }] },
        status: 'success',
        createdAt: 300,
        updatedAt: 300
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: newer,
        sessionId: SESSION_ID,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'newer' }] },
        status: 'success',
        createdAt: 400,
        updatedAt: 400
      }
    ])

    linkSessionMessageChain(dbh.db, SESSION_ID, [older, middle, target, newer])
    const firstPage = agentSessionMessageService.listSessionMessages(SESSION_ID, {
      messageId: target,
      limit: 2
    })
    const secondPage = agentSessionMessageService.listSessionMessages(SESSION_ID, {
      messageId: target,
      cursor: firstPage.nextCursor,
      limit: 2
    })

    expect(firstPage.items.map((item) => item.id)).toEqual([target, middle])
    expect(firstPage.nextCursor).toBe(`200:${middle}`)
    expect(secondPage.items.map((item) => item.id)).toEqual([older])
    expect(secondPage.nextCursor).toBeUndefined()
  })

  it('falls back to the newest page when the anchor messageId is outside the requested session', async () => {
    const otherSessionId = 'session-other'
    const otherMessageId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d305'
    const newestMessageId = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d306'
    await seedSession({ id: otherSessionId, name: 'Other Session', orderKey: 'b0' })
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, otherSessionId),
        id: otherMessageId,
        sessionId: otherSessionId,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'other' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      },
      {
        parentId: seedSessionRoot(dbh.db, SESSION_ID),
        id: newestMessageId,
        sessionId: SESSION_ID,
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'newest' }] },
        status: 'success',
        createdAt: 200,
        updatedAt: 200
      }
    ])

    linkSessionMessageChain(dbh.db, SESSION_ID, [newestMessageId])
    const result = agentSessionMessageService.listSessionMessages(SESSION_ID, {
      messageId: otherMessageId
    })

    expect(result.items.map((item) => item.id)).toEqual([newestMessageId])
    expect(result.nextCursor).toBeUndefined()
  })

  it('indexes text parts but excludes reasoning, and keeps the FTS index in sync', async () => {
    // Privacy guard: `reasoning` parts hold the model's hidden chain-of-thought, which the session
    // UI does not render. They must never reach `searchable_text` (which global-search snippets
    // show verbatim) nor the FTS index. Only `text` parts are searchable.
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, SESSION_ID),
      id: USER_MESSAGE_ID,
      sessionId: SESSION_ID,
      role: 'user',
      data: {
        parts: [
          { type: 'text', text: 'hello' },
          { type: 'reasoning', text: 'thinking' }
        ]
      },
      status: 'success'
    })

    const [inserted] = await dbh.db
      .select()
      .from(agentSessionMessageTable)
      .where(eq(agentSessionMessageTable.id, USER_MESSAGE_ID))
    expect(inserted.searchableText).toBe('hello')

    const helloMatches = dbh.sqlite
      .prepare(
        `SELECT m.id
            FROM agent_session_message m
            JOIN agent_session_message_fts fts ON m.fts_rowid = fts.rowid
            WHERE agent_session_message_fts MATCH ?`
      )
      .all('hello') as Array<{ id: string }>
    expect(helloMatches.map((row) => String(row.id))).toEqual([USER_MESSAGE_ID])

    const thinkingMatches = dbh.sqlite
      .prepare(
        `SELECT m.id
            FROM agent_session_message m
            JOIN agent_session_message_fts fts ON m.fts_rowid = fts.rowid
            WHERE agent_session_message_fts MATCH ?`
      )
      .all('thinking') as Array<{ id: string }>
    expect(thinkingMatches).toHaveLength(0)

    agentSessionMessageService.updateSessionMessage(SESSION_ID, USER_MESSAGE_ID, {
      data: { parts: [{ type: 'text', text: 'updated target' }] }
    })

    const staleMatches = dbh.sqlite
      .prepare(
        `SELECT m.id
            FROM agent_session_message m
            JOIN agent_session_message_fts fts ON m.fts_rowid = fts.rowid
            WHERE agent_session_message_fts MATCH ?`
      )
      .all('thinking') as Array<{ id: string }>
    const targetMatches = dbh.sqlite
      .prepare(
        `SELECT m.id
            FROM agent_session_message m
            JOIN agent_session_message_fts fts ON m.fts_rowid = fts.rowid
            WHERE agent_session_message_fts MATCH ?`
      )
      .all('target') as Array<{ id: string }>

    expect(staleMatches).toHaveLength(0)
    expect(targetMatches.map((row) => String(row.id))).toEqual([USER_MESSAGE_ID])
  })

  it('searches session message parts text', async () => {
    await dbh.db.insert(agentTable).values({
      id: 'agent-search',
      type: 'claude-code',
      name: 'Search Agent',
      instructions: 'Search instructions',
      model: null,
      orderKey: 'a0'
    })
    await seedSession({
      id: 'session-search',
      agentId: 'agent-search',
      name: 'Session Search',
      orderKey: 's0',
      createdAt: 150,
      updatedAt: 150
    })
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'session-search'),
      id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d101',
      sessionId: 'session-search',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'The session message has a unique needle.' }] },
      status: 'success',
      createdAt: 300,
      updatedAt: 300
    })

    const result = agentSessionMessageService.search({ q: 'needle' })

    expect(result.items).toEqual([
      expect.objectContaining({
        messageId: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d101',
        sessionId: 'session-search',
        sessionName: 'Session Search',
        agentId: 'agent-search',
        agentName: 'Search Agent',
        role: 'assistant'
      })
    ])
    expect(result.items[0].snippet).toContain('unique needle')
  })

  it('finds code in an inline example by type name', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'Use `std::vector<order_item>`.' }] }
      }
    })

    expect(agentSessionMessageService.search({ q: 'order_item' }).items).toMatchObject([
      { messageId: USER_MESSAGE_ID, snippet: 'Use std::vector<order_item>.' }
    ])
  })

  it('finds code in a quoted fenced example by component name', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: '> ```jsx\n> <MCV_QuotedCheckout />\n> ```' }] }
      }
    })

    expect(agentSessionMessageService.search({ q: 'MCV_QuotedCheckout' }).items).toMatchObject([
      { messageId: USER_MESSAGE_ID, snippet: expect.stringContaining('<MCV_QuotedCheckout />') }
    ])
  })

  it('finds code in a fenced example with a longer closing fence', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: '```jsx\n<MCV_LongFenceCheckout />\n````' }] }
      }
    })

    expect(agentSessionMessageService.search({ q: 'MCV_LongFenceCheckout' }).items).toMatchObject([
      { messageId: USER_MESSAGE_ID, snippet: expect.stringContaining('<MCV_LongFenceCheckout />') }
    ])
  })

  it('retains raw-only matches for bare JSX tag via search_regexp path', () => {
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: USER_MESSAGE_ID,
        role: 'user',
        data: { parts: [{ type: 'text', text: 'Render <MCV_RawCheckout /> here.' }] }
      }
    })

    expect(agentSessionMessageService.search({ q: 'MCV_RawCheckout' }).items).toMatchObject([
      { messageId: USER_MESSAGE_ID }
    ])
  })

  it.each(['équipe', 'é', 'İstanbul', 'ΟΣ', 'თბილისი'])('finds Unicode text in a session message for %s', (q) => {
    const text = 'Équipe produit · İstanbul · ΚΟΣΜΟΣ · ᲗᲑᲘᲚᲘᲡᲘ'
    agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: { id: USER_MESSAGE_ID, role: 'user', data: { parts: [{ type: 'text', text }] } }
    })

    expect(agentSessionMessageService.search({ q }).items).toMatchObject([
      { messageId: USER_MESSAGE_ID, snippet: text }
    ])
  })

  it('matches extracted text instead of serialized JSON escapes', async () => {
    await seedSession({
      id: 'session-escaped',
      name: 'Session Escaped',
      orderKey: 'se0'
    })
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'session-escaped'),
      id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d102',
      sessionId: 'session-escaped',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'line one\nline two' }] },
      status: 'success',
      createdAt: 300,
      updatedAt: 300
    })

    const result = agentSessionMessageService.search({
      q: '"line one\nline two"'
    })

    expect(result.items.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d102'])
  })

  it('defaults session message search to substring matching', async () => {
    await seedSession({
      id: 'session-substring-default',
      name: 'Session Substring Default',
      orderKey: 'ssd0'
    })
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'session-substring-default'),
      id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1aa',
      sessionId: 'session-substring-default',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'abcneedledef is embedded in a larger token.' }] },
      status: 'success',
      createdAt: 300,
      updatedAt: 300
    })

    const result = agentSessionMessageService.search({ q: 'needle' })

    expect(result.items.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1aa'])
  })

  it('requires all search terms to match a session message', async () => {
    await seedSession({
      id: 'session-search-and',
      name: 'Session Search And',
      orderKey: 'ssa0'
    })
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'session-search-and'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1ba',
        sessionId: 'session-search-and',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'alpha needle appear together.' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-search-and'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1bb',
        sessionId: 'session-search-and',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle appears without the other term.' }] },
        status: 'success',
        createdAt: 200,
        updatedAt: 200
      }
    ])

    const result = agentSessionMessageService.search({ q: 'alpha needle' })

    expect(result.items.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1ba'])
  })

  it('ranks Agent-tool search by BM25 instead of requiring every term', async () => {
    await seedSession({ id: 'session-ranked', name: 'Session Ranked', orderKey: 'sr0' })
    await seedSession({ id: 'session-ranked-secondary', name: 'Session Ranked Secondary', orderKey: 'sr1' })
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'session-ranked-secondary'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1ca',
        sessionId: 'session-ranked-secondary',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'hyperfine benchmark setup' }] },
        status: 'success',
        createdAt: 300,
        updatedAt: 300
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-ranked'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1cb',
        sessionId: 'session-ranked',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'install and verify hyperfine with cowsay' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      }
    ])

    const result = agentSessionMessageService.searchRanked({ q: 'hyperfine cowsay', limit: 2 })

    expect(result.map((item) => item.messageId)).toEqual([
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1cb',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1ca'
    ])
  })

  it('applies ranked-search limit to distinct Sessions', async () => {
    await seedSession({ id: 'session-ranked-frequent', name: 'Ranked Frequent', orderKey: 'srf0' })
    await seedSession({ id: 'session-ranked-diverse', name: 'Ranked Diverse', orderKey: 'srd0' })
    insertAgentSessionMessages(dbh.db, [
      ...Array.from({ length: 25 }, (_, index) => ({
        id: `018f6ed6-73b8-7f40-8d0d-9bb2f8f1${String(index).padStart(4, '0')}`,
        sessionId: 'session-ranked-frequent',
        parentId: seedSessionRoot(dbh.db, 'session-ranked-frequent'),
        role: 'assistant' as const,
        data: { parts: [{ type: 'text' as const, text: 'needle' }] },
        status: 'success' as const,
        createdAt: 500 - index,
        updatedAt: 500 - index
      })),
      {
        parentId: seedSessionRoot(dbh.db, 'session-ranked-diverse'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1cf',
        sessionId: 'session-ranked-diverse',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle appears in another Session' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      }
    ])

    const result = agentSessionMessageService.searchRanked({ q: 'needle', limit: 2 })

    expect(result.map((item) => item.sessionId)).toEqual(['session-ranked-frequent', 'session-ranked-diverse'])
  })

  it('bounds synchronous ranked-search evidence scanning', async () => {
    await seedSession({ id: 'session-ranked-overflow', name: 'Ranked Overflow', orderKey: 'sro0' })
    await seedSession({ id: 'session-ranked-after-cap', name: 'Ranked After Cap', orderKey: 'srac0' })
    insertAgentSessionMessages(dbh.db, [
      ...Array.from({ length: 400 }, (_, index) => ({
        id: `ranked-overflow-${String(index).padStart(4, '0')}`,
        sessionId: 'session-ranked-overflow',
        parentId: seedSessionRoot(dbh.db, 'session-ranked-overflow'),
        role: 'assistant' as const,
        data: { parts: [{ type: 'text' as const, text: 'boundedneedle' }] },
        status: 'success' as const,
        createdAt: 1_000 - index,
        updatedAt: 1_000 - index
      })),
      {
        parentId: seedSessionRoot(dbh.db, 'session-ranked-after-cap'),
        id: 'ranked-after-cap',
        sessionId: 'session-ranked-after-cap',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'boundedneedle' }] },
        status: 'success',
        createdAt: 1,
        updatedAt: 1
      }
    ])

    expect(
      agentSessionMessageService.searchRanked({ q: 'boundedneedle', limit: 2 }).map((item) => item.sessionId)
    ).toEqual(['session-ranked-overflow'])
  })

  it('applies the Agent filter before the ranked-search limit', async () => {
    await seedAgent('agent-ranked-a', 'Ranked A')
    await seedAgent('agent-ranked-b', 'Ranked B')
    await seedSession({ id: 'session-ranked-a', agentId: 'agent-ranked-a', name: 'Ranked A', orderKey: 'sra0' })
    await seedSession({ id: 'session-ranked-b', agentId: 'agent-ranked-b', name: 'Ranked B', orderKey: 'srb0' })
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'session-ranked-a'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1cc',
        sessionId: 'session-ranked-a',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle from another Agent' }] },
        status: 'success',
        createdAt: 300,
        updatedAt: 300
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-ranked-b'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1cd',
        sessionId: 'session-ranked-b',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle from the requested Agent' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      }
    ])

    const result = agentSessionMessageService.searchRanked({ q: 'needle', agentId: 'agent-ranked-b', limit: 1 })

    expect(result.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1cd'])
  })

  it('supports exact identifiers, short CJK fallback, and empty ranked results', async () => {
    await seedSession({ id: 'session-ranked-shapes', name: 'Ranked Shapes', orderKey: 'srs0' })
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'session-ranked-shapes'),
      id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1ce',
      sessionId: 'session-ranked-shapes',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'TEST_ECHO_42 今天天气很好' }] },
      status: 'success',
      createdAt: 100,
      updatedAt: 100
    })

    expect(agentSessionMessageService.searchRanked({ q: 'TEST_ECHO_42' }).map((item) => item.messageId)).toEqual([
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1ce'
    ])
    expect(agentSessionMessageService.searchRanked({ q: '天气' }).map((item) => item.messageId)).toEqual([
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1ce'
    ])
    expect(agentSessionMessageService.searchRanked({ q: '全部不存在xyzzy' })).toEqual([])
  })

  it('deduplicates and caps pure-LIKE fallback terms below SQLite expression depth', async () => {
    await seedSession({ id: 'session-ranked-fallback-cap', name: 'Fallback Cap', orderKey: 'srfc0' })
    const uniqueShortTerms = Array.from({ length: 512 }, (_, index) => String.fromCodePoint(0x400 + index))
      .filter((term) => /^\p{L}$/u.test(term))
      .slice(0, 129)
    expect(uniqueShortTerms).toHaveLength(129)
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'session-ranked-fallback-cap'),
      id: 'ranked-fallback-cap',
      sessionId: 'session-ranked-fallback-cap',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: uniqueShortTerms.slice(0, 128).join(' ') }] },
      status: 'success',
      createdAt: 100,
      updatedAt: 100
    })

    expect(() =>
      agentSessionMessageService.searchRanked({ q: `${'a '.repeat(993)}${uniqueShortTerms[0]}` })
    ).not.toThrow()
    expect(
      agentSessionMessageService.searchRanked({ q: uniqueShortTerms.join(' ') }).map((item) => item.messageId)
    ).toEqual(['ranked-fallback-cap'])
  })

  it('treats LIKE wildcards as literal session-message search text after FTS prefiltering', async () => {
    await seedSession({
      id: 'session-search-literal',
      name: 'Session Search Literal',
      orderKey: 'ssl0'
    })
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'session-search-literal'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1bc',
        sessionId: 'session-search-literal',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'Save 50`%` off today.' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-search-literal'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1bd',
        sessionId: 'session-search-literal',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'Save 50X off today.' }] },
        status: 'success',
        createdAt: 200,
        updatedAt: 200
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-search-literal'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1be',
        sessionId: 'session-search-literal',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'Save 50_ off today.' }] },
        status: 'success',
        createdAt: 300,
        updatedAt: 300
      }
    ])

    const percentResult = agentSessionMessageService.search({ q: '50%' })
    const underscoreResult = agentSessionMessageService.search({ q: '50_' })

    expect(percentResult.items.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1bc'])
    expect(underscoreResult.items.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1be'])
  })

  it('uses the session message FTS index as the search candidate source', async () => {
    await seedSession({
      id: 'session-fts-candidate',
      name: 'Session FTS Candidate',
      orderKey: 'sfc0'
    })
    insertAgentSessionMessages(dbh.db, {
      parentId: seedSessionRoot(dbh.db, 'session-fts-candidate'),
      id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1ab',
      sessionId: 'session-fts-candidate',
      role: 'assistant',
      data: { parts: [{ type: 'text', text: 'needle exists in the base session message text.' }] },
      status: 'success',
      createdAt: 300,
      updatedAt: 300
    })

    const ftsRow = dbh.sqlite
      .prepare('SELECT fts_rowid, searchable_text FROM agent_session_message WHERE id = ?')
      .get('018f6ed6-73b8-7f40-8d0d-9bb2f8f1d1ab') as { fts_rowid: number; searchable_text: string }
    dbh.sqlite
      .prepare(
        `INSERT INTO agent_session_message_fts(agent_session_message_fts, rowid, searchable_text)
            VALUES ('delete', ?, ?)`
      )
      .run(ftsRow.fts_rowid, ftsRow.searchable_text)

    let result: Awaited<ReturnType<typeof agentSessionMessageService.search>>
    try {
      result = agentSessionMessageService.search({ q: 'needle' })
    } finally {
      dbh.sqlite.prepare(`INSERT INTO agent_session_message_fts(agent_session_message_fts) VALUES ('rebuild')`).run()
    }

    expect(result.items).toEqual([])
  })

  it('filters session message search by session id', async () => {
    await seedSessions([
      {
        id: 'session-source-filter',
        name: 'Session Source Filter',
        orderKey: 'sf0'
      },
      {
        id: 'session-source-other',
        name: 'Session Source Other',
        orderKey: 'sf1'
      }
    ])
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'session-source-filter'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d103',
        sessionId: 'session-source-filter',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'session-only needle' }] },
        status: 'success',
        createdAt: 300,
        updatedAt: 300
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-source-other'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d104',
        sessionId: 'session-source-other',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'other session needle' }] },
        status: 'success',
        createdAt: 200,
        updatedAt: 200
      }
    ])

    const result = agentSessionMessageService.search({
      q: 'needle',
      sessionId: 'session-source-filter'
    })

    expect(result.items.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d103'])
  })

  it('filters session message search by createdAtFrom', async () => {
    await seedSession({
      id: 'session-created-filter',
      name: 'Session Created Filter',
      orderKey: 'sc0'
    })
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'session-created-filter'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d108',
        sessionId: 'session-created-filter',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'older session needle' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 500
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-created-filter'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d109',
        sessionId: 'session-created-filter',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'newer session needle' }] },
        status: 'success',
        createdAt: 300,
        updatedAt: 300
      }
    ])

    const result = agentSessionMessageService.search({
      q: 'needle',
      createdAtFrom: '1970-01-01T00:00:00.250Z'
    })

    expect(result.items.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d109'])
  })

  it('paginates search with message ids as row-id cursors', async () => {
    await seedSession({
      id: 'session-page',
      name: 'Session Page',
      orderKey: 'sp0'
    })
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'session-page'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d105',
        sessionId: 'session-page',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle oldest' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-page'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d106',
        sessionId: 'session-page',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle middle' }] },
        status: 'success',
        createdAt: 200,
        updatedAt: 200
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-page'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d107',
        sessionId: 'session-page',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle newest' }] },
        status: 'success',
        createdAt: 300,
        updatedAt: 300
      }
    ])

    const firstPage = agentSessionMessageService.search({
      q: 'needle',
      sessionId: 'session-page',
      limit: 2
    })
    const secondPage = agentSessionMessageService.search({
      q: 'needle',
      sessionId: 'session-page',
      limit: 2,
      cursor: firstPage.nextCursor
    })

    expect(firstPage.items.map((item) => item.messageId)).toEqual([
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d107',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d106'
    ])
    expect(firstPage.nextCursor).toBe('200:018f6ed6-73b8-7f40-8d0d-9bb2f8f1d106')
    expect(secondPage.items.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d105'])
    expect(secondPage.nextCursor).toBeUndefined()
  })

  it('uses session message id as the search cursor tiebreaker when createdAt values match', async () => {
    await seedSession({
      id: 'session-page-tie',
      name: 'Session Page Tie',
      orderKey: 'spt0'
    })
    insertAgentSessionMessages(dbh.db, [
      {
        parentId: seedSessionRoot(dbh.db, 'session-page-tie'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d205',
        sessionId: 'session-page-tie',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle tie oldest' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-page-tie'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d206',
        sessionId: 'session-page-tie',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle tie middle' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      },
      {
        parentId: seedSessionRoot(dbh.db, 'session-page-tie'),
        id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d207',
        sessionId: 'session-page-tie',
        role: 'assistant',
        data: { parts: [{ type: 'text', text: 'needle tie newest' }] },
        status: 'success',
        createdAt: 100,
        updatedAt: 100
      }
    ])

    const firstPage = agentSessionMessageService.search({
      q: 'needle',
      sessionId: 'session-page-tie',
      limit: 2
    })
    const secondPage = agentSessionMessageService.search({
      q: 'needle',
      sessionId: 'session-page-tie',
      limit: 2,
      cursor: firstPage.nextCursor
    })

    expect(firstPage.items.map((item) => item.messageId)).toEqual([
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d207',
      '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d206'
    ])
    expect(firstPage.nextCursor).toBe('100:018f6ed6-73b8-7f40-8d0d-9bb2f8f1d206')
    expect(secondPage.items.map((item) => item.messageId)).toEqual(['018f6ed6-73b8-7f40-8d0d-9bb2f8f1d205'])
    expect(secondPage.nextCursor).toBeUndefined()
  })

  it('rejects malformed session message search cursors', () => {
    let malformedError: unknown
    try {
      agentSessionMessageService.search({ q: 'needle', cursor: 'not-a-cursor' })
    } catch (error) {
      malformedError = error
    }
    expect(malformedError).toMatchObject({ code: 'VALIDATION_ERROR' })

    let nonNumericKeyError: unknown
    try {
      agentSessionMessageService.search({ q: 'needle', cursor: 'abc:018f6ed6-73b8-7f40-8d0d-9bb2f8f1d206' })
    } catch (error) {
      nonNumericKeyError = error
    }
    expect(nonNumericKeyError).toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  describe('saveMessage — record projection ownership', () => {
    const USAGE_MESSAGE_ID = '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d301'
    const USAGE_AGENT_ID = 'agent-usage'

    beforeEach(() => {
      dbh.db
        .insert(agentTable)
        .values({
          id: USAGE_AGENT_ID,
          type: 'claude_code',
          name: 'Usage Agent',
          instructions: '',
          model: null,
          orderKey: 'a0'
        })
        .run()
      dbh.db
        .update(agentSessionTable)
        .set({ agentId: USAGE_AGENT_ID })
        .where(eq(agentSessionTable.id, SESSION_ID))
        .run()
    })

    function seedModel() {
      dbh.db.insert(userProviderTable).values({ providerId: 'anthropic', name: 'Anthropic', orderKey: 'p0' }).run()
      dbh.db
        .insert(userModelTable)
        .values({
          id: 'anthropic::claude-sonnet',
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          presetModelId: 'claude-sonnet',
          name: 'claude-sonnet',
          isEnabled: true,
          isHidden: false,
          orderKey: 'm0'
        })
        .run()
    }

    it('persists runtime timing without turning it into a usage record', async () => {
      seedModel()

      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        runtimeStats: {
          runtimeTiming: {
            startedAt: 1_000,
            completedAt: 2_000,
            spans: []
          }
        },
        message: {
          id: USAGE_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [] },
          modelId: 'anthropic::claude-sonnet'
        }
      })

      expect(dbh.db.select().from(aiUsageRecordTable).all()).toHaveLength(0)
      expect(
        dbh.db
          .select({ stats: agentSessionMessageTable.stats })
          .from(agentSessionMessageTable)
          .where(eq(agentSessionMessageTable.id, USAGE_MESSAGE_ID))
          .get()?.stats
      ).toEqual({
        requestCount: 0,
        estimatedRequestCount: 0,
        unpricedRequestCount: 0,
        costs: [],
        runtimeTiming: {
          startedAt: 1_000,
          completedAt: 2_000,
          spans: []
        }
      })
    })

    it('needs no route-owner flag to suppress stats-less message persistence', async () => {
      seedModel()

      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: USAGE_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [] },
          modelId: 'anthropic::claude-sonnet'
        }
      })

      expect(dbh.db.select().from(aiUsageRecordTable).all()).toHaveLength(0)
    })

    it('projects a provider-call record that arrived before the agent message row', async () => {
      seedModel()

      aiUsageRecordService.recordInvocation({
        requestId: 'gateway-provider-call',
        context: createAiUsageCaptureContext({
          providerId: 'anthropic',
          providerName: 'Anthropic',
          modelId: 'claude-sonnet',
          modelName: 'Claude Sonnet',
          credentialReceipt: {
            attribution: 'explicit',
            id: 'key-primary',
            label: 'Primary',
            masked: 'sk-a****aaaa'
          },
          source: { type: 'agent', id: USAGE_AGENT_ID, name: 'Usage Agent', icon: null },
          messageRef: { kind: 'agent-session', id: USAGE_MESSAGE_ID }
        }),
        modality: 'language',
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
        completedAt: 1_000
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: USAGE_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [] },
          modelId: 'anthropic::claude-sonnet'
        }
      })

      const rows = dbh.db.select().from(aiUsageRecordTable).all()
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({
        requestId: 'gateway-provider-call',
        totalTokens: 15,
        apiKeyId: 'key-primary',
        sourceType: 'agent',
        sourceId: USAGE_AGENT_ID
      })
      expect(
        dbh.db
          .select({ stats: agentSessionMessageTable.stats })
          .from(agentSessionMessageTable)
          .where(eq(agentSessionMessageTable.id, USAGE_MESSAGE_ID))
          .get()?.stats
      ).toMatchObject({ inputTokens: 10, outputTokens: 5, totalTokens: 15, requestCount: 1 })
    })

    it('retains a valid model and context when finalizing a pending answer with a checkpoint', () => {
      seedModel()
      const context = agentSessionContextService.reserveBranchTx(dbh.db, {
        sessionId: SESSION_ID,
        runtimeKind: 'claude-code',
        nativeThreadId: 'native',
        status: 'active'
      })
      const modelId = 'anthropic::claude-sonnet'
      const message = { id: USAGE_MESSAGE_ID, role: 'assistant' as const, data: {}, modelId } as const
      const runtimeAnchor = { checkpoint: { runtime: 'pi', runtimeSessionId: 'native', leafId: 'answer' } }
      for (const status of ['pending', 'success'] as const) {
        agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          contextId: context.id,
          message: { ...message, status },
          runtimeAnchor: status === 'success' ? runtimeAnchor : undefined
        })
        expect(
          dbh.db.select().from(agentSessionMessageTable).where(eq(agentSessionMessageTable.id, message.id)).get()
        ).toMatchObject({ modelId, contextId: context.id, status })
      }
      expect(agentSessionContextService.readCheckpointTx(dbh.db, context.id, message.id)).toEqual(runtimeAnchor)
    })

    it('does not infer usage from a persisted model snapshot after the model row is deleted', async () => {
      seedModel()
      const messageSnapshot = {
        id: 'agent-at-request-time',
        name: 'Agent at request time',
        model: {
          id: 'claude-sonnet',
          name: 'Claude Sonnet',
          provider: 'anthropic'
        }
      }

      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: USAGE_MESSAGE_ID,
          role: 'assistant',
          status: 'pending',
          data: { parts: [] },
          modelId: 'anthropic::claude-sonnet',
          messageSnapshot
        }
      })
      dbh.db.delete(userModelTable).where(eq(userModelTable.id, 'anthropic::claude-sonnet')).run()
      expect(
        dbh.db
          .select({ modelId: agentSessionMessageTable.modelId })
          .from(agentSessionMessageTable)
          .where(eq(agentSessionMessageTable.id, USAGE_MESSAGE_ID))
          .get()
      ).toEqual({ modelId: null })

      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: USAGE_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: { parts: [{ type: 'text', text: 'Completed answer' }] },
          modelId: 'anthropic::claude-sonnet'
        }
      })

      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, USAGE_MESSAGE_ID)).toMatchObject({
        modelId: null,
        messageSnapshot,
        status: 'success',
        data: { parts: [{ type: 'text', text: 'Completed answer' }] }
      })
      expect(dbh.db.select().from(aiUsageRecordTable).all()).toHaveLength(0)
    })

    it('does not record user messages or stats-less assistant messages', async () => {
      seedModel()

      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d302',
          role: 'user',
          status: 'success',
          data: { parts: [] }
        }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: '018f6ed6-73b8-7f40-8d0d-9bb2f8f1d303',
          role: 'assistant',
          status: 'success',
          data: { parts: [] },
          modelId: 'anthropic::claude-sonnet'
        }
      })

      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(dbh.db.select().from(aiUsageRecordTable).all()).toHaveLength(0)
    })
  })

  describe('agent_session_tool_output sidecar storage', () => {
    const oversizedOutputA = { content: 'a'.repeat(DEFER_TOOL_OUTPUT_BYTES + 128) }
    const oversizedOutputB = { content: 'b'.repeat(DEFER_TOOL_OUTPUT_BYTES + 256) }
    const smallOutput = { content: 'small' }

    it('resolves a deferred legacy inline output through the full-result reader', async () => {
      const parts = [
        {
          type: 'dynamic-tool' as const,
          toolName: 'Read',
          toolCallId: 'legacy-call',
          state: 'output-available' as const,
          input: {},
          output: oversizedOutputA
        }
      ]
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { id: ASSISTANT_MESSAGE_ID, role: 'assistant', status: 'success', data: { parts: [] } }
      })
      replaceAgentSessionMessagePartsTx(dbh.db, {
        sessionId: SESSION_ID,
        messageId: ASSISTANT_MESSAGE_ID,
        parts,
        timestampMs: Date.now()
      })

      const page = agentSessionMessageService.listSessionMessages(SESSION_ID, { deferToolOutputs: true })
      expect(page.items).toHaveLength(1)
      const part = page.items[0].data.parts?.[0]
      if (part?.type !== 'dynamic-tool' || part.state !== 'output-available' || !isDeferredToolOutput(part.output))
        throw new Error('Expected a deferred tool result')
      const { topicId, messageId, toolCallId } = part.output.$deferredToolResult
      await expect(findPersistedToolOutput(topicId, messageId, toolCallId)).resolves.toEqual({
        found: true,
        output: oversizedOutputA
      })
      expect(JSON.stringify(page).length).toBeLessThan(DEFER_TOOL_OUTPUT_BYTES)
      expect(agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts).toEqual(parts)
      expect(dbh.db.select().from(agentSessionToolOutputTable).all()).toEqual([])
    })

    it('reads a fork prefix beyond the shipped SQLite bind limit in resolver order', () => {
      const root = agentSessionMessageService.captureHead(SESSION_ID)
      const ids = Array.from({ length: 32766 }, (_, index) => `large-prefix-${index}`)
      dbh.db.transaction((tx) => {
        for (let start = 0; start < ids.length; start += 500)
          tx.insert(agentSessionMessageTable)
            .values(
              ids.slice(start, start + 500).map((id, offset) => ({
                id,
                sessionId: SESSION_ID,
                parentId: ids[start + offset - 1] ?? root,
                role: 'assistant',
                status: 'success',
                data: {}
              }))
            )
            .run()
        tx.update(agentSessionTable)
          .set({ activeNodeId: ids.at(-1)! })
          .where(eq(agentSessionTable.id, SESSION_ID))
          .run()
      })
      const prefix = agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, ids.at(-1)!)!
      expect(prefix.map((row) => row.id)).toEqual(ids)
    }, 20000)

    it('forks an earlier boundary without decoding later archived tool results', () => {
      const earlier = agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Earlier' }] } }
      })
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              {
                type: 'dynamic-tool',
                toolName: 'Read',
                toolCallId: 'later-large',
                state: 'output-available',
                input: {},
                output: oversizedOutputA
              }
            ]
          }
        }
      })
      const decode = vi.spyOn(agentSessionToolOutputTable.output, 'mapFromDriverValue')
      const prefix = agentSessionMessageService.readForkPrefixTx(dbh.db, SESSION_ID, earlier.id)!
      expect(prefix.map((row) => row.id)).toEqual([earlier.id])
      expect(prefix[0].data.parts).toEqual([{ type: 'text', text: 'Earlier' }])
      expect(decode).not.toHaveBeenCalled()
    })

    it('splits oversized tool outputs into agent_session_tool_output while keeping deferred list reads compact and hydrating full reads', () => {
      const saved = agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: {
            parts: [
              { type: 'text', text: 'Done reading' },
              {
                type: 'dynamic-tool',
                toolName: 'Read',
                toolCallId: 'call-large',
                state: 'output-available',
                input: { path: 'large.txt' },
                output: oversizedOutputA
              },
              {
                type: 'dynamic-tool',
                toolName: 'Read',
                toolCallId: 'call-small',
                state: 'output-available',
                input: { path: 'small.txt' },
                output: smallOutput
              }
            ]
          }
        }
      })

      expect(saved.data.parts).toEqual([
        { type: 'text', text: 'Done reading' },
        expect.objectContaining({ toolCallId: 'call-large', output: oversizedOutputA }),
        expect.objectContaining({ toolCallId: 'call-small', output: smallOutput })
      ])

      const storedParts = dbh.db
        .select({ payload: agentSessionMessagePartTable.payload })
        .from(agentSessionMessagePartTable)
        .where(eq(agentSessionMessagePartTable.messageId, ASSISTANT_MESSAGE_ID))
        .orderBy(agentSessionMessagePartTable.seq)
        .all()
        .map((row) => row.payload)
      const rawLargePart = storedParts[1] as { output?: unknown } | undefined
      expect(isDeferredToolOutput(rawLargePart?.output)).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(storedParts), 'utf8')).toBeLessThan(2048)

      const sidecarRows = dbh.db.select().from(agentSessionToolOutputTable).all()
      expect(sidecarRows).toHaveLength(1)
      expect(sidecarRows[0]).toMatchObject({
        messageId: ASSISTANT_MESSAGE_ID,
        toolCallId: 'call-large',
        sessionId: SESSION_ID,
        output: oversizedOutputA
      })

      const deferredPage = agentSessionMessageService.listSessionMessages(SESSION_ID, { deferToolOutputs: true })
      const sidecar = vi.spyOn(agentSessionToolOutputTable.output, 'mapFromDriverValue')
      const rendered = agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID, {
        deferToolOutputs: true
      })
      expect(rendered).toEqual(deferredPage.items[0])
      expect(sidecar.mock.calls.length).toBe(0)
      sidecar.mockRestore()
      const deferredLargePart = deferredPage.items[0]?.data.parts?.[1] as { output?: unknown } | undefined
      expect(isDeferredToolOutput(deferredLargePart?.output)).toBe(true)

      const hydratedPage = agentSessionMessageService.listSessionMessages(SESSION_ID)
      expect(hydratedPage.items[0]?.data.parts?.[1]).toMatchObject({ output: oversizedOutputA })

      const single = agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
      expect(single.data.parts?.[1]).toMatchObject({ output: oversizedOutputA })

      expect(agentSessionMessageService.getSessionToolOutput(SESSION_ID, ASSISTANT_MESSAGE_ID, 'call-large')).toEqual({
        found: true,
        output: oversizedOutputA
      })
      expect(agentSessionMessageService.getSessionToolOutput(SESSION_ID, ASSISTANT_MESSAGE_ID, 'call-small')).toEqual({
        found: true,
        output: smallOutput
      })

      const metadata = agentSessionMessageService.listLiveCreatedInRangeMetadataPage({
        fromMs: 0,
        toMs: Number.MAX_SAFE_INTEGER,
        limit: 10
      }).items[0]
      expect(metadata.entityJsonBytes).toBe(Buffer.byteLength(JSON.stringify(single), 'utf8'))
    })

    it('reads bounded serialized ranges without hydrating the complete stored result', () => {
      const output = { content: '汉😀'.repeat(100_000) }
      const serialized = JSON.stringify(output)
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          data: {
            parts: [
              {
                type: 'dynamic-tool',
                toolName: 'Read',
                toolCallId: 'call-range',
                state: 'output-available',
                input: {},
                output
              }
            ]
          }
        }
      })
      const parse = JSON.parse
      vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
        if (text === serialized) throw Error('Range read hydrated the complete output')
        return parse(text, reviver)
      })
      const first = agentSessionMessageService.getSessionToolOutputRange(
        SESSION_ID,
        ASSISTANT_MESSAGE_ID,
        'call-range',
        0
      )
      expect(first?.bytes.byteLength).toBeLessThanOrEqual(256 * 1024 + 4)
      expect(first?.bytes.toString()).toBe(
        Buffer.from(serialized)
          .subarray(0, 256 * 1024 + 4)
          .toString()
      )
      expect(first?.hasMore).toBe(true)
      expect(
        agentSessionMessageService.getSessionToolOutputRange(
          SESSION_ID,
          ASSISTANT_MESSAGE_ID,
          'call-range',
          Buffer.byteLength(serialized) + 1
        )
      ).toBeNull()
      expect(
        agentSessionMessageService.getSessionToolOutputRange(SESSION_ID, ASSISTANT_MESSAGE_ID, 'missing', 0)
      ).toBeUndefined()
    })

    it('keeps only the latest tool output, skips unchanged writes and cleans up removed or cascade-deleted outputs', () => {
      const part1Id = asMessagePartId(newMessagePartId())
      const part2Id = asMessagePartId(newMessagePartId())
      const tailId = asMessagePartId(newMessagePartId())
      const initial = agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        partBody: MessagePartBody.fromEntries([
          [
            part1Id,
            {
              pos: null,
              payload: {
                type: 'dynamic-tool',
                toolName: 'Read',
                toolCallId: 'call-1',
                state: 'output-available',
                input: {},
                output: oversizedOutputA
              }
            }
          ],
          [
            part2Id,
            {
              pos: null,
              payload: {
                type: 'dynamic-tool',
                toolName: 'Read',
                toolCallId: 'call-2',
                state: 'output-available',
                input: {},
                output: oversizedOutputB
              }
            }
          ]
        ]),
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'pending',
          data: {}
        }
      })
      expect(initial.id).toBe(ASSISTANT_MESSAGE_ID)

      dbh.db
        .update(agentSessionToolOutputTable)
        .set({ updatedAt: 1000 })
        .where(eq(agentSessionToolOutputTable.messageId, ASSISTANT_MESSAGE_ID))
        .run()

      agentSessionMessageService.replaceMessageParts(
        SESSION_ID,
        ASSISTANT_MESSAGE_ID,
        MessagePartBody.fromEntries([
          [
            part1Id,
            {
              pos: null,
              payload: {
                type: 'dynamic-tool',
                toolName: 'Read',
                toolCallId: 'call-1',
                state: 'output-available',
                input: {},
                output: oversizedOutputA
              }
            }
          ],
          [tailId, { pos: null, payload: { type: 'text', text: 'Completed' } }]
        ])
      )

      const remaining = dbh.db.select().from(agentSessionToolOutputTable).all()
      expect(remaining).toHaveLength(1)
      expect(remaining[0]).toMatchObject({
        messageId: ASSISTANT_MESSAGE_ID,
        toolCallId: 'call-1',
        partId: part1Id,
        updatedAt: 1000
      })

      agentSessionMessageService.replaceMessageParts(
        SESSION_ID,
        ASSISTANT_MESSAGE_ID,
        MessagePartBody.fromEntries([
          [
            part1Id,
            {
              pos: null,
              payload: {
                type: 'dynamic-tool',
                toolName: 'Read',
                toolCallId: 'call-1',
                state: 'output-available',
                input: {},
                output: oversizedOutputB
              }
            }
          ]
        ])
      )

      const replaced = dbh.db.select().from(agentSessionToolOutputTable).all()
      expect(replaced).toHaveLength(1)
      expect(replaced[0]).toMatchObject({
        messageId: ASSISTANT_MESSAGE_ID,
        toolCallId: 'call-1',
        partId: part1Id,
        output: oversizedOutputB,
        createdAt: remaining[0].createdAt
      })
      expect(
        agentSessionMessageService.getSessionToolOutput(SESSION_ID, ASSISTANT_MESSAGE_ID, 'call-1', part1Id)
      ).toEqual({
        found: true,
        output: oversizedOutputB
      })
      expect(
        agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts?.[0]
      ).toMatchObject({
        output: oversizedOutputB
      })

      agentSessionMessageService.deleteSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID)
      expect(dbh.db.select().from(agentSessionToolOutputTable).all()).toHaveLength(0)
    })

    it('rejects combining partBody with message.data.parts at compile time and falls back to legacy part_id empty rows', () => {
      if (false as boolean) {
        // @ts-expect-error partBody and message.data.parts cannot both be passed
        agentSessionMessageService.saveMessage({
          sessionId: SESSION_ID,
          partBody: MessagePartBody.fromFreshParts([{ type: 'text', text: 'conflict' }]),
          message: {
            id: ASSISTANT_MESSAGE_ID,
            role: 'assistant',
            status: 'success',
            data: { parts: [{ type: 'text', text: 'conflict' }] }
          }
        })
      }

      const partId = asMessagePartId(newMessagePartId())
      const legacyDeferred = {
        $deferredToolResult: {
          topicId: `agent-session:${SESSION_ID}`,
          messageId: ASSISTANT_MESSAGE_ID,
          toolCallId: 'legacy-call',
          byteLength: Buffer.byteLength(JSON.stringify(oversizedOutputA)),
          lineCount: 1
        }
      }
      agentSessionMessageService.saveMessage({
        sessionId: SESSION_ID,
        partBody: MessagePartBody.fromEntries([
          [
            partId,
            {
              pos: null,
              payload: {
                type: 'dynamic-tool',
                toolName: 'Read',
                toolCallId: 'legacy-call',
                state: 'output-available',
                input: {},
                output: legacyDeferred
              }
            }
          ]
        ]),
        message: {
          id: ASSISTANT_MESSAGE_ID,
          role: 'assistant',
          status: 'success',
          data: {}
        }
      })
      dbh.db
        .insert(agentSessionToolOutputTable)
        .values({
          messageId: ASSISTANT_MESSAGE_ID,
          toolCallId: 'legacy-call',
          partId: '',
          sessionId: SESSION_ID,
          output: oversizedOutputA,
          createdAt: 1000,
          updatedAt: 1000
        })
        .run()

      expect(
        agentSessionMessageService.getSessionToolOutput(SESSION_ID, ASSISTANT_MESSAGE_ID, 'legacy-call', partId)
      ).toEqual({
        found: true,
        output: oversizedOutputA
      })
      const range = agentSessionMessageService.getSessionToolOutputRange(
        SESSION_ID,
        ASSISTANT_MESSAGE_ID,
        'legacy-call',
        0,
        partId
      )
      expect(range?.bytes.toString()).toContain('a'.repeat(100))
      expect(
        agentSessionMessageService.getSessionMessage(SESSION_ID, ASSISTANT_MESSAGE_ID).data.parts?.[0]
      ).toMatchObject({
        toolCallId: 'legacy-call',
        output: oversizedOutputA
      })
    })
  })

  it('keeps edit version stable across passive context_usage updates and clears persisted context on branch switch or edit replacement', () => {
    const userA = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      message: {
        id: '11111111-1111-4111-8111-111111111111',
        role: 'user',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'first prompt' }] }
      }
    })
    const replyA = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      parentId: userA.id,
      message: {
        id: '11111111-1111-4111-8111-111111111112',
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'first answer' }] }
      }
    })
    const replyB = agentSessionMessageService.saveMessage({
      sessionId: SESSION_ID,
      parentId: userA.id,
      message: {
        id: '11111111-1111-4111-8111-111111111113',
        role: 'assistant',
        status: 'success',
        data: { parts: [{ type: 'text', text: 'sibling answer' }] }
      }
    })

    const savedSnapshot = {
      sessionId: SESSION_ID,
      result: {
        status: 'confirmed' as const,
        value: {
          model: 'gpt-5',
          revision: 'rev-branch',
          contextWindow: 200_000,
          used: { tokens: 40_000, precision: 'reported' as const },
          basis: 'current-context' as const
        }
      }
    }
    agentSessionService.saveContextUsage(SESSION_ID, savedSnapshot)
    expect(agentSessionService.getContextUsage(SESSION_ID)).toEqual(savedSnapshot)

    const activeHead = agentSessionMessageService.captureHead(SESSION_ID)
    const siblingHead = activeHead === replyA.id ? replyB.id : replyA.id

    // Selecting the already-active branch keeps persisted context usage intact.
    agentSessionMessageService.selectBranch(SESSION_ID, activeHead)
    expect(agentSessionService.getContextUsage(SESSION_ID)).toEqual(savedSnapshot)

    // Switching to another sibling branch clears stale persisted context usage.
    notifyDataApiDataChangeMock.mockClear()
    agentSessionMessageService.selectBranch(SESSION_ID, siblingHead)
    expect(agentSessionService.getContextUsage(SESSION_ID)).toBeNull()
    expect(notifyDataApiDataChangeMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        { endpoint: '/agent-sessions/:sessionId/context-usage', routeParams: { sessionId: SESSION_ID } }
      ])
    )

    // Passive context_usage refresh during edit must not invalidate the captured edit version.
    agentSessionService.saveContextUsage(SESSION_ID, savedSnapshot)
    const editSnapshot = dbh.db.transaction((tx) =>
      agentSessionMessageService.readEditSnapshotTx(tx, SESSION_ID, userA.id)
    )
    agentSessionService.saveContextUsage(SESSION_ID, {
      ...savedSnapshot,
      result: {
        status: 'confirmed',
        value: {
          ...savedSnapshot.result.value,
          revision: 'rev-hover',
          used: { tokens: 45_000, precision: 'reported' }
        }
      }
    })
    expect(() =>
      dbh.db.transaction((tx) => agentSessionMessageService.replaceEditBranchTx(tx, SESSION_ID, editSnapshot.plan))
    ).not.toThrow()
    expect(agentSessionService.getContextUsage(SESSION_ID)).toBeNull()
  })

  describe('listPendingApprovalParts and listPendingApprovalIdsBySessionIds', () => {
    function saveApprovalMessage(
      sessionId: string,
      messageId: string,
      approvalId: string,
      state = 'approval-requested'
    ) {
      agentSessionMessageService.saveMessage({
        sessionId,
        message: {
          id: messageId,
          role: 'assistant',
          status: 'paused',
          data: {
            parts: [
              {
                type: 'dynamic-tool',
                toolName: 'bash',
                toolCallId: `tc-${approvalId}`,
                state,
                input: { command: `echo ${approvalId}` },
                approval: { id: approvalId, ...(state !== 'approval-requested' ? { approved: true } : {}) }
              } as CherryMessagePart
            ]
          }
        }
      })
    }

    it('enforces all four session and agent eligibility predicates and supports filters', async () => {
      await seedAgent('agent-active', 'Active Agent')
      await seedAgent('agent-other', 'Other Agent')
      await seedAgent('agent-deleted', 'Deleted Agent', Date.now())

      await seedSessions([
        { id: 'sess-active-1', agentId: 'agent-active', name: 'Active 1', type: 'conversation', orderKey: 'b1' },
        { id: 'sess-active-2', agentId: 'agent-other', name: 'Active 2', type: 'conversation', orderKey: 'b2' },
        { id: 'sess-bg', agentId: 'agent-active', name: 'Background', type: 'background', orderKey: 'b3' },
        { id: 'sess-trashed', agentId: 'agent-active', name: 'Trashed', type: 'conversation', orderKey: 'b4' },
        { id: 'sess-orphan', agentId: null, name: 'Orphan', type: 'conversation', orderKey: 'b5' },
        { id: 'sess-del-agent', agentId: 'agent-deleted', name: 'Deleted Agent', type: 'conversation', orderKey: 'b6' }
      ])

      saveApprovalMessage('sess-active-1', '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e001', 'ap-active-1')
      saveApprovalMessage('sess-active-1', '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e002', 'ap-resolved', 'output-available')
      saveApprovalMessage('sess-active-2', '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e003', 'ap-active-2')
      saveApprovalMessage('sess-bg', '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e004', 'ap-bg')
      saveApprovalMessage('sess-trashed', '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e005', 'ap-trashed')
      saveApprovalMessage('sess-orphan', '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e006', 'ap-orphan')
      saveApprovalMessage('sess-del-agent', '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e007', 'ap-del-agent')
      await dbh.db
        .update(agentSessionTable)
        .set({ deletedAt: Date.now() })
        .where(eq(agentSessionTable.id, 'sess-trashed'))

      const all = agentSessionMessageService.listPendingApprovalParts()
      expect(all.map((row) => row.approvalId).sort()).toEqual(['ap-active-1', 'ap-active-2'])

      const filteredAgent = agentSessionMessageService.listPendingApprovalParts({ agentId: 'agent-active' })
      expect(filteredAgent.map((row) => row.approvalId)).toEqual(['ap-active-1'])

      const limited = agentSessionMessageService.listPendingApprovalParts({ limit: 1 })
      expect(limited).toHaveLength(1)

      const bySession = agentSessionMessageService.listPendingApprovalIdsBySessionIds([
        'sess-active-1',
        'sess-active-2',
        'sess-bg',
        'sess-trashed',
        'sess-orphan',
        'sess-del-agent'
      ])
      expect(bySession.get('sess-active-1')).toEqual(new Set(['ap-active-1']))
      expect(bySession.get('sess-active-2')).toEqual(new Set(['ap-active-2']))
      expect(bySession.has('sess-bg')).toBe(false)
      expect(bySession.has('sess-trashed')).toBe(false)
      expect(bySession.has('sess-orphan')).toBe(false)
      expect(bySession.has('sess-del-agent')).toBe(false)
      expect(agentSessionMessageService.listPendingApprovalIdsBySessionIds([])).toEqual(new Map())
    })

    it('uses the agent_session_message_part_approval_requested_idx partial index without scanning parts or messages', async () => {
      await seedAgent('agent-plan', 'Plan Agent')
      await seedSession({ id: 'sess-plan', agentId: 'agent-plan', name: 'Plan', type: 'conversation', orderKey: 'p1' })
      saveApprovalMessage('sess-plan', '018f6ed6-73b8-7f40-8d0d-9bb2f8f1e010', 'ap-plan')

      const plan: string[] = []
      const prepare = dbh.sqlite.prepare.bind(dbh.sqlite)
      const spy = vi.spyOn(dbh.sqlite, 'prepare').mockImplementation((source: string) => {
        const statement = prepare(source)
        if (!source.includes("'approval-requested'")) return statement
        const all = statement.all.bind(statement)
        statement.all = (...params: unknown[]) => {
          const rows = prepare('EXPLAIN QUERY PLAN ' + source).all(...params) as Array<{ detail: string }>
          plan.push(...rows.map((row) => row.detail))
          return all(...params)
        }
        return statement
      })

      try {
        const rows = agentSessionMessageService.listPendingApprovalParts()
        expect(rows.map((row) => row.approvalId)).toEqual(['ap-plan'])
      } finally {
        spy.mockRestore()
      }

      expect(plan.some((line) => line.includes('USING INDEX agent_session_message_part_approval_requested_idx'))).toBe(
        true
      )
      expect(plan).not.toContain('SCAN agent_session_message_part')
      expect(plan).not.toContain('SCAN agent_session_message')
    })
  })
})
