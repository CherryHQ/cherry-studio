import '@data/services/AgentGlobalSkillService'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable } from '@data/db/schemas/agentSessionMessage'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { aiUsageRecordService } from '@data/services/AiUsageRecordService'
import { createAgent } from '@main/ai/agents/createAgent'
import { AgentSessionMessageBackend } from '@main/ai/agentSession/persistence/AgentSessionMessageBackend'
import { LocalRuntimeDriver } from '@main/ai/runtime/LocalRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AgentChatContextProvider } from '@main/ai/streamManager/context/AgentChatContextProvider'
import { getProviderModelId } from '@shared/ai/executionIdentity'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'
import { CreateAgentCommandSchema } from '@shared/ipc/schemas/ai'

const config: LocalAgentConfiguration = { presetId: 'codex', enabled: true, args: [], env: {} }

describe('local agents on migrated SQLite', () => {
  const database = setupTestDatabase()
  let directory: string
  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'cherry-local-agent-db-'))
    vi.mocked(application.getPath).mockReturnValue(directory)
    runtimeDriverRegistry.register(new LocalRuntimeDriver())
  })
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true })
  })

  const request = () => ({
    type: 'local' as const,
    name: 'Codex',
    model: null,
    localRuntime: { ...config }
  })

  it('creates one preset identity under concurrent enables and retains it across disable/re-enable', async () => {
    const [a, b] = await Promise.all([createAgent(request()), createAgent(request())])
    expect(a.id).toBe(b.id)
    expect(database.db.select().from(agentTable).all()).toHaveLength(1)
    const session = agentSessionService.create({ name: 'Test session', agentId: a.id, workspace: { type: 'system' } })
    const user = agentSessionMessageService.saveMessage({
      sessionId: session.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'retained history' }] } }
    })
    agentService.updateAgent(a.id, { localRuntime: { enabled: false } })
    expect(() =>
      agentSessionService.create({ name: 'Test session', agentId: a.id, workspace: { type: 'system' } })
    ).toThrow('disabled')
    await expect(
      new AgentChatContextProvider().validateDispatch({
        topicId: `agent-session:${session.id}`,
        trigger: 'submit-message',
        userMessageParts: [{ type: 'text', text: 'blocked' }]
      })
    ).rejects.toThrow('disabled')
    const enabled = await createAgent(request())
    expect(enabled.id).toBe(a.id)
    expect(enabled.orderKey).toBe(a.orderKey)
    expect(agentSessionMessageService.getSessionMessage(session.id, user.id).data.parts).toEqual([
      { type: 'text', text: 'retained history' }
    ])
    expect(database.db.select().from(userModelTable).all()).toHaveLength(0)
  })

  it('persists a native model choice and clears it when following the CLI again', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Model selection',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    agentService.updateAgent(agent.id, { localRuntime: { nativeModel: 'cli-model' } })
    expect(agentService.getAgent(agent.id)?.localRuntime?.nativeModel).toBe('cli-model')
    agentService.updateAgent(agent.id, { localRuntime: { nativeModel: undefined } })
    expect(agentService.getAgent(agent.id)?.localRuntime?.nativeModel).toBeUndefined()
    expect(agentSessionService.getById(session.id).agentId).toBe(agent.id)
    expect(database.db.select().from(userModelTable).all()).toHaveLength(0)
  })

  it('changes the catalog fingerprint for credential and account changes in the same millisecond', async () => {
    const agent = await createAgent(request())
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const save = (encryptedEnv: string | null, accountId = 'account-one') =>
        agentProviderService.setBindingTx(database.db, agent.id, {
          encryptedEnv,
          account: { methodId: 'native', accountId }
        })
      const first = save('sealed-first')
      expect(save('sealed-first').providerCatalogFingerprint).toBe(first.providerCatalogFingerprint)
      const rotated = save('sealed-second')
      const signedIn = save('sealed-second', 'account-two')
      const cleared = save(null, 'account-two')
      const projections = [first, rotated, signedIn, cleared]
      for (const projection of projections) expect(projection.providerId).toBe(first.providerId)
      expect(new Set(projections.map((projection) => projection.providerCatalogFingerprint)).size).toBe(
        projections.length
      )
      expect(agentProviderService.getProjection(agent.id)).toEqual(cleared)

      const [provider] = database.db.select().from(agentProviderTable).all()
      expect(provider.updatedAt).toBe(now)
    } finally {
      clock.mockRestore()
    }
  })

  it('merges editor fields with the latest model and enable state inside the write transaction', async () => {
    const agent = await createAgent(request())
    agentService.updateAgent(agent.id, {
      localRuntime: { nativeModel: 'new-model', enabled: false }
    })
    const updated = agentService.updateAgent(agent.id, {
      localRuntime: { args: ['app-server', '--test'], env: { TEST: 'value' }, executableOverride: undefined }
    })
    expect(updated?.localRuntime).toMatchObject({
      ...config,
      enabled: false,
      nativeModel: 'new-model',
      args: ['app-server', '--test'],
      env: { TEST: 'value' }
    })
    expect(agentService.getAgent(agent.id)?.localRuntime).toEqual(updated?.localRuntime)
  })

  it('shares a provider across Agents with independent defaults and retains backend ownership after a switch', async () => {
    const original = await createAgent({
      ...request(),
      localRuntime: { ...config, args: ['--custom-profile'], env: { PROFILE: 'shared' } }
    })
    const originalProviderId = original.localRuntime!.providerId
    const second = await createAgent(
      CreateAgentCommandSchema.parse({
        name: 'Shared Codex',
        type: 'local',
        model: null,
        localRuntime: { providerId: originalProviderId, enabled: true, nativeModel: 'second' }
      })
    )
    agentService.updateAgent(original.id, { localRuntime: { nativeModel: 'first' } })
    expect(agentProviderService.getBinding(original.id)).toMatchObject({
      providerId: originalProviderId,
      nativeModel: 'first'
    })
    expect(agentProviderService.getBinding(second.id)).toMatchObject({
      providerId: originalProviderId,
      nativeModel: 'second',
      args: ['--custom-profile'],
      env: { PROFILE: 'shared' }
    })
    expect(database.db.select().from(agentProviderTable).all()).toHaveLength(1)
    expect(
      database.db
        .select()
        .from(agentTable)
        .all()
        .map((row) => row.configuration)
    ).toEqual([{}, {}])

    const session = agentSessionService.create({
      name: 'Provider Switch',
      agentId: original.id,
      workspace: { type: 'system' }
    })
    const existingContext = agentSessionContextService.reserveBranchTx(database.db, {
      sessionId: session.id,
      runtimeKind: 'local',
      localProviderId: originalProviderId,
      nativeThreadId: 'thread-1',
      status: 'active'
    })
    agentService.updateAgent(original.id, { localRuntime: { executableOverride: '/another/codex' } })
    expect(agentProviderService.getBinding(original.id)?.providerId).not.toBe(originalProviderId)
    expect(database.db.select().from(agentSessionContextTable).get()).toMatchObject({
      id: existingContext.id,
      localProviderId: originalProviderId,
      status: 'active'
    })
    expect(agentProviderService.getProviderConfiguration(originalProviderId)?.executableOverride).toBeUndefined()
    expect(agentProviderService.getBinding(second.id)?.providerId).toBe(originalProviderId)
    expect(database.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('drops a replaced connection and its protected environment once nothing references it', async () => {
    const agent = await createAgent({ ...request(), localRuntime: { ...config, env: { PROFILE: 'a' } } })
    const first = agent.localRuntime!.providerId
    agentService.updateAgent(agent.id, { localRuntime: { env: { PROFILE: 'b' } } })
    const second = agentProviderService.getBinding(agent.id)!.providerId
    expect(second).not.toBe(first)
    expect(agentProviderService.getProviderConfiguration(first)).toBeUndefined()

    const session = agentSessionService.create({ name: 'Resumable', agentId: agent.id, workspace: { type: 'system' } })
    agentSessionContextService.reserveBranchTx(database.db, {
      sessionId: session.id,
      runtimeKind: 'local',
      localProviderId: second,
      nativeThreadId: 'thread-1',
      status: 'active'
    })
    agentService.updateAgent(agent.id, { localRuntime: { env: { PROFILE: 'c' } } })
    const third = agentProviderService.getBinding(agent.id)!.providerId
    expect(agentProviderService.getProviderConfiguration(second)?.env).toEqual({ PROFILE: 'b' })

    agentService.deleteAgent(agent.id)
    agentService.deleteAgent(agent.id, { permanent: true })
    expect(agentProviderService.getProviderConfiguration(third)).toBeUndefined()
    expect(agentProviderService.getProviderConfiguration(second)?.env).toEqual({ PROFILE: 'b' })
    expect(database.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('inherits bundled launch defaults when a preset override is reset', async () => {
    const agent = await createAgent({
      type: 'local',
      name: 'Auggie',
      model: null,
      localRuntime: {
        presetId: 'auggie',
        enabled: true,
        args: ['--other'],
        env: { AUGMENT_DISABLE_AUTO_UPDATE: '0' }
      }
    })

    const restored = agentService.updateAgent(agent.id, {
      localRuntime: { args: ['--acp'], env: { AUGMENT_DISABLE_AUTO_UPDATE: '1' } }
    })!
    expect(restored.localRuntime).toMatchObject({ presetId: 'auggie', args: [], env: {} })
    expect(
      database.db
        .select()
        .from(agentProviderTable)
        .all()
        .find((row) => row.id === restored.localRuntime?.providerId)
    ).toMatchObject({ presetId: 'auggie', executable: null, args: null, env: null })
  })

  it('keeps the provider when replacing the confirmed login', async () => {
    const browserAccount = { methodId: 'cursor_login', accountId: 'account-a' }
    const agent = await createAgent({
      type: 'local',
      name: 'Cursor',
      model: null,
      localRuntime: { presetId: 'cursor', enabled: true, account: browserAccount }
    })
    const browserProvider = agent.localRuntime!.providerId
    const refreshed = agentService.updateAgent(agent.id, {}, { localAccount: browserAccount })
    expect(refreshed?.localRuntime?.providerId).toBe(browserProvider)

    const apiKeyAccount = { methodId: 'cursor_api_key', accountId: 'account-b' }
    const changed = agentService.updateAgent(agent.id, {}, { localAccount: apiKeyAccount })
    expect(changed?.localRuntime?.account).toEqual(apiKeyAccount)
    expect(changed?.localRuntime?.providerId).toBe(browserProvider)
    expect(agentProviderService.getProviderConfiguration(browserProvider)?.account).toEqual(apiKeyAccount)

    const edited = agentService.updateAgent(agent.id, { localRuntime: { env: { DEBUG: '1' } } })
    expect(edited?.localRuntime?.account).toEqual({ methodId: 'cursor_api_key' })
  })

  it('routes and persists a native-model reply without a provider/model foreign key', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Test session',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const context = new AgentChatContextProvider()
    const validated = await context.validateDispatch({
      topicId: `agent-session:${session.id}`,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'hello' }]
    })
    expect(validated.uniqueModelId).toBe(`runtime:${agent.id}`)
    expect(getProviderModelId(validated.uniqueModelId)).toBeUndefined()
    const persisted = application.get('DbService').withWriteTx((tx) =>
      context.persistDispatchTx(tx, validated, {
        id: agent.id,
        updatedAt: agent.updatedAt,
        model: null,
        type: 'local'
      })
    )
    const snapshot = { ...validated.messageSnapshot, nativeModel: { runtime: 'codex', id: 'native-model' } }
    const backend = new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: persisted.assistantMessageId,
      runtimeResumeToken: 'native-thread',
      messageSnapshot: () => snapshot
    })
    const usageRecord = {
      requestId: 'acp:test-turn',
      context: {
        providerId: 'local-agent:kilo',
        providerName: null,
        modelId: 'kilo/kilo-auto/free',
        modelName: null,
        pricingSnapshot: null,
        trustProviderReportedCost: false,
        reportedCostCurrency: null,
        credentialReceipt: { attribution: 'auth' as const, method: 'external-cli' as const },
        source: { type: 'agent' as const, id: agent.id, name: agent.name, icon: null },
        messageRef: { kind: 'agent-session' as const, id: persisted.assistantMessageId }
      },
      modality: 'language' as const,
      usage: {
        inputTokens: 150,
        outputTokens: 25,
        totalTokens: 175,
        noCacheTokens: 100,
        cacheReadTokens: 40,
        cacheWriteTokens: 10,
        reasoningTokens: 5
      },
      completedAt: Date.now()
    }
    aiUsageRecordService.recordInvocation(usageRecord)
    aiUsageRecordService.recordInvocation(usageRecord)
    backend.persistAssistant({
      status: 'success',
      finalMessage: { id: persisted.assistantMessageId, role: 'assistant', parts: [{ type: 'text', text: 'world' }] }
    })
    const message = agentSessionMessageService.getSessionMessage(session.id, persisted.assistantMessageId)
    expect(message.stats).toMatchObject({
      inputTokens: 150,
      outputTokens: 25,
      totalTokens: 175,
      inputTokenDetails: { noCacheTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 10 },
      outputTokenDetails: { reasoningTokens: 5 }
    })
    expect(message.stats?.timeCompletionMs).toBeUndefined()
    expect(message.modelId).toBeNull()
    expect(message.messageSnapshot).toEqual(snapshot)
    expect(database.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('reuses a busy-rejected persisted input on retry without duplicating the user row (#26463)', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({ name: 'Busy retry', agentId: agent.id, workspace: { type: 'system' } })
    const context = new AgentChatContextProvider()
    const expectedAgent = { id: agent.id, updatedAt: agent.updatedAt, model: null, type: 'local' as const }
    const topicId = `agent-session:${session.id}`
    const firstValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }]
    })
    const first = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, firstValidated, expectedAgent))
    const originalUserId = first.userMessage.id
    // The native runtime rejects the admitted prompt as busy; the pending
    // reply terminalizes with the busy diagnosis and no native turn ran.
    // Production persistence folds the terminal error into a structured
    // `data-error` part (`PersistenceListener`), with no admitted output.
    new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: first.assistantMessageId
    }).persistAssistant({
      status: 'error',
      finalMessage: {
        id: first.assistantMessageId,
        role: 'assistant',
        parts: [
          {
            type: 'data-error',
            data: {
              name: 'RequestError',
              message: 'RequestError -32600: another turn is already in progress',
              code: '-32600',
              data: { code: 'turn.agent_busy' },
              providerErrorCategory: 'busy'
            }
          }
        ]
      }
    })
    expect(agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId).status).toBe('error')

    const retryValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }],
      resendUnsentMessageId: originalUserId
    })
    expect(retryValidated.userMessageId).toBe(originalUserId)
    expect(retryValidated.resendUnsent).toMatchObject({ id: originalUserId, replyId: first.assistantMessageId })

    const retried = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, retryValidated, expectedAgent))
    expect(retried.userMessage.id).toBe(originalUserId)
    expect(retried.assistantMessageId).not.toBe(first.assistantMessageId)

    const users = agentSessionMessageService
      .listSessionMessages(session.id)
      .items.filter((message) => message.role === 'user')
    expect(users.map((message) => message.id)).toEqual([originalUserId])
    expect(users[0].data.parts).toEqual([{ type: 'text', text: 'follow up' }])
    expect(() => agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId)).toThrow()
    expect(agentSessionMessageService.getSessionMessage(session.id, retried.assistantMessageId)).toMatchObject({
      role: 'assistant',
      status: 'pending'
    })
    expect(agentSessionMessageService.branchTip(session.id, originalUserId)).toBe(retried.assistantMessageId)

    // Naming a completed row that Main cannot confirm as busy-rejected falls
    // back to a fresh send instead of dead-ending Retry as already resent.
    new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: retried.assistantMessageId
    }).persistAssistant({
      status: 'success',
      finalMessage: {
        id: retried.assistantMessageId,
        role: 'assistant',
        parts: [{ type: 'text', text: 'done' }]
      }
    })
    const freshValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'again' }],
      resendUnsentMessageId: originalUserId
    })
    expect(freshValidated.userMessageId).not.toBe(originalUserId)
    expect(freshValidated.resendUnsent).toBeUndefined()
    const fresh = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, freshValidated, expectedAgent))
    expect(fresh.userMessage.data.parts).toEqual([{ type: 'text', text: 'again' }])
  })

  it('does not reuse an admitted partial reply that quotes busy wording but fails with a network error (#26541)', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Admitted partial',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const context = new AgentChatContextProvider()
    const expectedAgent = { id: agent.id, updatedAt: agent.updatedAt, model: null, type: 'local' as const }
    const topicId = `agent-session:${session.id}`
    const firstValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }]
    })
    const first = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, firstValidated, expectedAgent))
    const originalUserId = first.userMessage.id
    // The turn was admitted and produced partial output quoting the busy
    // wording, then failed with an unrelated network interruption. Like
    // production persistence, the busy-quoting prose survives next to the
    // structured terminal `data-error` part — prose alone must never mark
    // this reply as a never-admitted busy rejection.
    new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: first.assistantMessageId
    }).persistAssistant({
      status: 'error',
      finalMessage: {
        id: first.assistantMessageId,
        role: 'assistant',
        parts: [
          { type: 'text', text: 'The previous turn is still generating (turn.agent_busy); partial answer…' },
          {
            type: 'data-error',
            data: { name: 'Error', message: 'fetch failed: connection reset by peer', code: 'ECONNRESET' }
          }
        ]
      }
    })
    expect(agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId).status).toBe('error')

    const retryValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }],
      resendUnsentMessageId: originalUserId
    })
    // Not busy-rejected: Retry falls back to a fresh send with a new user
    // row, and the admitted partial reply is retained, not dropped.
    expect(retryValidated.userMessageId).not.toBe(originalUserId)
    expect(retryValidated.resendUnsent).toBeUndefined()
    const retried = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, retryValidated, expectedAgent))
    expect(retried.userMessage.id).toBe(retryValidated.userMessageId)
    const users = agentSessionMessageService
      .listSessionMessages(session.id)
      .items.filter((message) => message.role === 'user')
    expect(users).toHaveLength(2)
    expect(agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId)).toMatchObject({
      role: 'assistant',
      status: 'error'
    })
  })

  it('does not reuse a provider reply whose busy tag contradicts its HTTP status (#26541)', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Provider busy wording',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const context = new AgentChatContextProvider()
    const expectedAgent = { id: agent.id, updatedAt: agent.updatedAt, model: null, type: 'local' as const }
    const topicId = `agent-session:${session.id}`
    const firstValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }]
    })
    const first = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, firstValidated, expectedAgent))
    const originalUserId = first.userMessage.id
    new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: first.assistantMessageId
    }).persistAssistant({
      status: 'error',
      finalMessage: {
        id: first.assistantMessageId,
        role: 'assistant',
        parts: [
          {
            type: 'data-error',
            data: {
              name: 'APIError',
              message: 'The server is still busy',
              statusCode: 503,
              providerErrorCategory: 'busy'
            }
          }
        ]
      }
    })

    const retryValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }],
      resendUnsentMessageId: originalUserId
    })
    expect(retryValidated.userMessageId).not.toBe(originalUserId)
    expect(retryValidated.resendUnsent).toBeUndefined()
    expect(agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId)).toMatchObject({
      role: 'assistant',
      status: 'error'
    })
  })

  it('does not reuse a provider reply whose text-only diagnostic leads with an HTTP status (#26541)', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Text-only provider busy wording',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const context = new AgentChatContextProvider()
    const expectedAgent = { id: agent.id, updatedAt: agent.updatedAt, model: null, type: 'local' as const }
    const topicId = `agent-session:${session.id}`
    const firstValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }]
    })
    const first = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, firstValidated, expectedAgent))
    const originalUserId = first.userMessage.id
    // A placed Pi Durable provider failure wrapped as a plain Error: no
    // structured status field, the `503:` prefix lives only in the message,
    // and an upstream layer already tagged it `busy`. None of that may
    // authorize dropping the admitted reply on Retry.
    new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: first.assistantMessageId
    }).persistAssistant({
      status: 'error',
      finalMessage: {
        id: first.assistantMessageId,
        role: 'assistant',
        parts: [
          {
            type: 'data-error',
            data: {
              name: 'Error',
              message: '503: The server is still busy',
              providerErrorCategory: 'busy'
            }
          }
        ]
      }
    })

    const retryValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }],
      resendUnsentMessageId: originalUserId
    })
    expect(retryValidated.userMessageId).not.toBe(originalUserId)
    expect(retryValidated.resendUnsent).toBeUndefined()
    expect(agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId)).toMatchObject({
      role: 'assistant',
      status: 'error'
    })
  })

  it('does not reuse a natively placed input even when its reply looks busy-rejected (#26541)', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Natively placed busy wording',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const context = new AgentChatContextProvider()
    const expectedAgent = { id: agent.id, updatedAt: agent.updatedAt, model: null, type: 'local' as const }
    const topicId = `agent-session:${session.id}`
    const firstValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }]
    })
    const first = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, firstValidated, expectedAgent))
    const originalUserId = first.userMessage.id
    new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: first.assistantMessageId
    }).persistAssistant({
      status: 'error',
      finalMessage: {
        id: first.assistantMessageId,
        role: 'assistant',
        parts: [
          {
            type: 'data-error',
            data: {
              name: 'RequestError',
              message: 'RequestError -32600: another turn is already in progress',
              code: '-32600',
              data: { code: 'turn.agent_busy' },
              providerErrorCategory: 'busy'
            }
          }
        ]
      }
    })
    // The runtime placed this input natively before failing — it carries a
    // timeline position — so the turn was admitted regardless of the
    // busy-looking terminal error.
    database.sqlite.prepare(`UPDATE agent_session_message SET pos = 1 WHERE id = ?`).run(originalUserId)

    const retryValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }],
      resendUnsentMessageId: originalUserId
    })
    expect(retryValidated.userMessageId).not.toBe(originalUserId)
    expect(retryValidated.resendUnsent).toBeUndefined()
    expect(agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId)).toMatchObject({
      role: 'assistant',
      status: 'error'
    })
    expect(agentSessionMessageService.branchTip(session.id, originalUserId)).toBe(first.assistantMessageId)
  })

  it('keeps a busy-looking reply when its native input binding cannot be released (#26541)', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Unreleasable busy binding',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const context = new AgentChatContextProvider()
    const expectedAgent = { id: agent.id, updatedAt: agent.updatedAt, model: null, type: 'local' as const }
    const topicId = `agent-session:${session.id}`
    const firstValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }]
    })
    const first = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, firstValidated, expectedAgent))
    const originalUserId = first.userMessage.id
    new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: first.assistantMessageId
    }).persistAssistant({
      status: 'error',
      finalMessage: {
        id: first.assistantMessageId,
        role: 'assistant',
        parts: [
          {
            type: 'data-error',
            data: {
              name: 'RequestError',
              message: 'RequestError -32600: another turn is already in progress',
              code: '-32600',
              data: { code: 'turn.agent_busy' },
              providerErrorCategory: 'busy'
            }
          }
        ]
      }
    })

    const bindingSpy = vi
      .spyOn(agentSessionMessageService, 'inputBinding')
      .mockReturnValue({ contextId: 'context-1', nativeInputId: null })
    const releaseSpy = vi.spyOn(agentSessionMessageService, 'releaseInputBindingTx').mockReturnValue(false)
    try {
      const retryValidated = await context.validateDispatch({
        topicId,
        trigger: 'submit-message',
        userMessageParts: [{ type: 'text', text: 'follow up' }],
        resendUnsentMessageId: originalUserId
      })
      expect(retryValidated.resendUnsent).toMatchObject({ id: originalUserId, bindingContextId: 'context-1' })
      // Release refuses because the input was natively placed: persistence
      // must abort (rolling back) instead of deleting the admitted reply.
      expect(() =>
        application.get('DbService').withWriteTx((tx) => context.persistDispatchTx(tx, retryValidated, expectedAgent))
      ).toThrow()
      expect(releaseSpy).toHaveBeenCalled()
      expect(agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId)).toMatchObject({
        role: 'assistant',
        status: 'error'
      })
      expect(agentSessionMessageService.branchTip(session.id, originalUserId)).toBe(first.assistantMessageId)
    } finally {
      bindingSpy.mockRestore()
      releaseSpy.mockRestore()
    }
  })

  it('does not reuse a crash-recovered placed input stamped nativePlaced without a pos (#26541)', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Crash recovered placed input',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const context = new AgentChatContextProvider()
    const expectedAgent = { id: agent.id, updatedAt: agent.updatedAt, model: null, type: 'local' as const }
    const topicId = `agent-session:${session.id}`
    const firstValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }]
    })
    const first = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, firstValidated, expectedAgent))
    const originalUserId = first.userMessage.id
    // Crash-recovery window: the durable runtime placed this input, then the
    // host crashed before writing its timeline position. `settleRecoveredReply`
    // stamps `nativePlaced` while `pos`/native id stay null, and the recovered
    // reply terminalizes with a status-less busy-looking error. The input was
    // admitted, so it must never be treated as a busy non-admission.
    application.get('DbService').withWriteTx((tx) => {
      tx.update(agentSessionMessageTable)
        .set({ data: sql`json_set(${agentSessionMessageTable.data}, '$.nativePlaced', json('true'))` })
        .where(eq(agentSessionMessageTable.id, originalUserId))
        .run()
    })
    expect(agentSessionMessageService.nativelyPlaced(session.id, originalUserId)).toBe(true)
    expect(agentSessionMessageService.getSessionMessage(session.id, originalUserId).pos).toBeNull()
    new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: first.assistantMessageId
    }).persistAssistant({
      status: 'error',
      finalMessage: {
        id: first.assistantMessageId,
        role: 'assistant',
        parts: [
          {
            type: 'data-error',
            data: {
              name: 'RequestError',
              message: 'RequestError -32600: another turn is already in progress',
              code: '-32600',
              data: { code: 'turn.agent_busy' },
              providerErrorCategory: 'busy'
            }
          }
        ]
      }
    })

    const retryValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }],
      resendUnsentMessageId: originalUserId
    })
    // Placed input: Retry falls back to a fresh send and the admitted reply
    // is retained instead of being dropped as a busy rejection.
    expect(retryValidated.userMessageId).not.toBe(originalUserId)
    expect(retryValidated.resendUnsent).toBeUndefined()
    application.get('DbService').withWriteTx((tx) => context.persistDispatchTx(tx, retryValidated, expectedAgent))
    expect(agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId)).toMatchObject({
      role: 'assistant',
      status: 'error'
    })
  })

  it('does not reuse a busy-rejected row while a sibling branch is selected (#26541)', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Busy sibling branch',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const context = new AgentChatContextProvider()
    const expectedAgent = { id: agent.id, updatedAt: agent.updatedAt, model: null, type: 'local' as const }
    const topicId = `agent-session:${session.id}`
    const rootId = agentSessionMessageService.captureHead(session.id)
    const firstValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }]
    })
    const first = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, firstValidated, expectedAgent))
    const originalUserId = first.userMessage.id
    new AgentSessionMessageBackend({
      sessionId: session.id,
      assistantMessageId: first.assistantMessageId
    }).persistAssistant({
      status: 'error',
      finalMessage: {
        id: first.assistantMessageId,
        role: 'assistant',
        parts: [
          {
            type: 'data-error',
            data: {
              name: 'RequestError',
              message: 'RequestError -32600: another turn is already in progress',
              code: '-32600',
              data: { code: 'turn.agent_busy' },
              providerErrorCategory: 'busy'
            }
          }
        ]
      }
    })

    // A sibling branch under the same root becomes the selected head.
    const siblingUser = agentSessionMessageService.saveMessage({
      sessionId: session.id,
      parentId: rootId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'sibling' }] } }
    })
    const siblingReply = agentSessionMessageService.saveMessage({
      sessionId: session.id,
      parentId: siblingUser.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'sibling reply' }] } }
    })
    agentSessionMessageService.selectBranch(session.id, siblingReply.id)
    expect(agentSessionMessageService.captureHead(session.id)).toBe(siblingReply.id)

    const retryValidated = await context.validateDispatch({
      topicId,
      trigger: 'submit-message',
      userMessageParts: [{ type: 'text', text: 'follow up' }],
      resendUnsentMessageId: originalUserId
    })
    // Reusing the hidden branch's row in place would run the retry where the
    // user cannot see it; Retry falls back to a fresh send on the selected branch.
    expect(retryValidated.userMessageId).not.toBe(originalUserId)
    expect(retryValidated.resendUnsent).toBeUndefined()
    expect(retryValidated.parentMessageId).toBe(siblingReply.id)
    const retried = application
      .get('DbService')
      .withWriteTx((tx) => context.persistDispatchTx(tx, retryValidated, expectedAgent))
    expect(retried.userMessage.id).toBe(retryValidated.userMessageId)
    expect(agentSessionMessageService.branchTip(session.id, siblingReply.id)).toBe(retried.assistantMessageId)
    // The hidden branch's rejected reply is untouched.
    expect(agentSessionMessageService.getSessionMessage(session.id, first.assistantMessageId)).toMatchObject({
      role: 'assistant',
      status: 'error'
    })
    expect(agentSessionMessageService.branchTip(session.id, originalUserId)).toBe(first.assistantMessageId)
  })

  it('rejects silent native restoration when a resume token is passed without an active local context and no handoff', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Interrupted',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    await expect(
      new LocalRuntimeDriver().connect({
        sessionId: session.id,
        agentId: agent.id,
        modelId: `runtime:${agent.id}`,
        nativeSessionId: 'orphan-thread'
      })
    ).rejects.toThrow('cannot be restored')
  })

  it('keeps a used session directory immutable and rejects generic model resources', async () => {
    const agent = await createAgent(request())
    const session = agentSessionService.create({
      name: 'Test session',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    expect(() => agentService.updateAgent(agent.id, { configuration: { scheduler_enabled: true } })).toThrow(
      'own their model'
    )
    expect(() => agentSessionService.setWorkspace(session.id, { type: 'system' })).not.toThrow()
    agentSessionMessageService.saveMessage({
      sessionId: session.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'lock directory' }] } }
    })
    expect(() => agentSessionService.setWorkspace(session.id, { type: 'system' })).toThrow('after messages')
    expect(agentService.getAgent(agent.id)?.localRuntime).toMatchObject(config)
  })

  it('resolves prompt variables in agent instructions before passing systemPrompt to runtime adapters', async () => {
    database.db.insert(userProviderTable).values({ providerId: 'test', name: 'Test', orderKey: 'a0' }).run()
    database.db
      .insert(userModelTable)
      .values({
        id: 'test::session-model',
        providerId: 'test',
        modelId: 'session-model',
        name: 'Session Model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    const agent = await createAgent({
      type: 'local',
      name: 'ACP Prompt Test',
      model: null,
      localRuntime: {
        enabled: true,
        executableOverride: process.execPath,
        nativeModel: 'native-fallback',
        args: [],
        env: {}
      }
    })
    agentService.updateAgent(agent.id, { instructions: 'Date {{date}} | Model {{model_name}}' })
    const sessionId = crypto.randomUUID()
    database.db.transaction((tx) =>
      agentSessionService.createTx(
        tx,
        sessionId,
        { name: 'Prompt Vars', agentId: agent.id, workspace: { type: 'system' } },
        'conversation',
        Date.now(),
        null,
        { kind: 'cherry', modelId: 'test::session-model' }
      )
    )
    const session = agentSessionService.getById(sessionId)

    const acpDriver = await import('@main/ai/runtime/acp/acpDriver')
    const captured: Array<string | { mode: 'append' | 'override'; text: string } | undefined> = []
    const capturedConfigs: LocalAgentConfiguration[] = []
    using connectSpy = vi.spyOn(acpDriver, 'connect').mockImplementation(async (input, config) => {
      captured.push(input.systemPrompt)
      capturedConfigs.push(config)
      return {} as never
    })

    const driver = new LocalRuntimeDriver()
    await driver.connect({ sessionId: session.id, agentId: agent.id, modelId: `runtime:${agent.id}` })
    await driver.connect({ sessionId: session.id, agentId: agent.id, modelId: `runtime:${agent.id}`, headless: true })

    expect(connectSpy).toHaveBeenCalledTimes(2)
    expect(typeof captured[0]).toBe('string')
    expect(captured[0]).not.toContain('{{date}}')
    expect(captured[0]).not.toContain('{{model_name}}')
    expect(captured[0]).toContain('Model test::session-model')
    expect(captured[1]).toContain('Model native-fallback')
    expect(capturedConfigs[0]).toMatchObject({
      sourceModelViaGateway: true,
      sourceModelId: 'test::session-model',
      nativeModel: undefined
    })
    expect(capturedConfigs[1]).toMatchObject({
      nativeModel: 'native-fallback',
      sourceModelId: undefined,
      sourceModelViaGateway: undefined
    })
  })
})
