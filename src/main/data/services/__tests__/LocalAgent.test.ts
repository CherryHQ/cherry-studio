import '@data/services/AgentGlobalSkillService'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf: Buffer) => buf.toString('utf8').replace(/^enc:/, '')
  }
}))

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderTable, localRuntimeTable } from '@data/db/schemas/agentProvider'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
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
import { protectLocalAgentEnvironment, resolveLocalAgentCredentials } from '@main/services/localAgentCredentials'
import { getProviderModelId } from '@shared/ai/executionIdentity'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'
import { CreateAgentCommandSchema } from '@shared/ipc/schemas/ai'

const config: LocalAgentConfiguration = { presetId: 'codex', enabled: true, args: [], env: {} }

describe('local runtimes and agents on migrated SQLite', () => {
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

  function seedRuntime(
    overrides: Partial<LocalAgentConfiguration> & { account?: { methodId: string; accountId?: string } } = {},
    name = 'Codex'
  ) {
    return agentService.createLocalRuntime({
      name,
      settings: { ...config, ...overrides }
    })
  }

  async function seedLocalAgent(
    overrides: Partial<LocalAgentConfiguration> & { account?: { methodId: string; accountId?: string } } = {},
    name = 'Codex'
  ) {
    const runtime = seedRuntime(overrides, name)
    const agent = await createAgent({
      type: 'local',
      name,
      model: null,
      localRuntime: { runtimeId: runtime.id, enabled: true }
    })
    return { runtime, agent }
  }

  it('keeps one preset runtime identity across disable/re-enable without archiving agents or history', async () => {
    const runtime1 = seedRuntime()
    const runtime2 = seedRuntime()
    expect(runtime1.id).toBe(runtime2.id)
    expect(database.db.select().from(localRuntimeTable).all()).toHaveLength(1)

    const agent = await createAgent({
      type: 'local',
      name: 'Codex',
      model: null,
      localRuntime: { runtimeId: runtime1.id, enabled: true }
    })
    const session = agentSessionService.create({
      name: 'Test session',
      agentId: agent.id,
      workspace: { type: 'system' }
    })
    const user = agentSessionMessageService.saveMessage({
      sessionId: session.id,
      message: { role: 'user', data: { parts: [{ type: 'text', text: 'retained history' }] } }
    })

    // Disabling the runtime disables bound agents without soft-deleting the agent row.
    agentService.updateLocalRuntime(runtime1.id, { settings: { enabled: false } })
    expect(agentService.getAgent(agent.id)?.deletedAt).toBeUndefined()
    expect(agentService.getAgent(agent.id)?.localRuntime?.enabled).toBe(false)
    expect(() =>
      agentSessionService.create({ name: 'Test session', agentId: agent.id, workspace: { type: 'system' } })
    ).toThrow('disabled')
    await expect(
      new AgentChatContextProvider().validateDispatch({
        topicId: `agent-session:${session.id}`,
        trigger: 'submit-message',
        userMessageParts: [{ type: 'text', text: 'blocked' }]
      })
    ).rejects.toThrow('disabled')

    // Re-enabling the runtime restores the existing agent immediately.
    agentService.updateLocalRuntime(runtime1.id, { settings: { enabled: true } })
    expect(agentService.getAgent(agent.id)?.localRuntime?.enabled).toBe(true)
    expect(database.db.select().from(agentTable).all()).toHaveLength(1)
    expect(agentSessionMessageService.getSessionMessage(session.id, user.id).data.parts).toEqual([
      { type: 'text', text: 'retained history' }
    ])
    expect(database.db.select().from(userModelTable).all()).toHaveLength(0)
  })

  it('persists a per-agent native model choice and clears it when following the CLI again', async () => {
    const { agent } = await seedLocalAgent()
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
    const { runtime, agent } = await seedLocalAgent()
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const save = (encryptedEnv: string | null, accountId = 'account-one') =>
        agentService.updateLocalRuntime(runtime.id, {
          settings: { encryptedEnv, account: { methodId: 'native', accountId } }
        }).runtime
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
      expect(agentProviderService.getProjection(agent.id)?.providerCatalogFingerprint).toBe(
        cleared.providerCatalogFingerprint
      )

      const [provider] = database.db.select().from(agentProviderTable).all()
      expect(provider.updatedAt).toBe(now)
    } finally {
      clock.mockRestore()
    }
  })

  it('merges runtime editor fields with the latest model and enable state inside the write transaction', async () => {
    const { runtime, agent } = await seedLocalAgent()
    agentService.updateLocalRuntime(runtime.id, {
      settings: { nativeModel: 'new-model', enabled: false }
    })
    const { runtime: updated } = agentService.updateLocalRuntime(runtime.id, {
      settings: { args: ['app-server', '--test'], env: { TEST: 'value' }, executableOverride: undefined }
    })
    expect(updated).toMatchObject({
      ...config,
      enabled: false,
      nativeModel: 'new-model',
      args: ['app-server', '--test'],
      env: { TEST: 'value' }
    })
    expect(agentService.getAgent(agent.id)?.localRuntime).toMatchObject({
      ...config,
      enabled: false,
      nativeModel: 'new-model',
      args: ['app-server', '--test'],
      env: { TEST: 'value' }
    })
  })

  it('shares one local_runtime across equal Agents with independent overrides and rotates provider snapshots without breaking runtimeId', async () => {
    const runtime = seedRuntime({ args: ['--custom-profile'], env: { PROFILE: 'shared' } })
    const originalProviderId = runtime.providerId
    const first = await createAgent({
      type: 'local',
      name: 'Codex One',
      model: null,
      localRuntime: { runtimeId: runtime.id, enabled: true, nativeModel: 'first' }
    })
    const second = await createAgent(
      CreateAgentCommandSchema.parse({
        name: 'Codex Two',
        type: 'local',
        model: null,
        localRuntime: { runtimeId: runtime.id, enabled: true, nativeModel: 'second' }
      })
    )
    expect(agentProviderService.getBinding(first.id)).toMatchObject({
      runtimeId: runtime.id,
      providerId: originalProviderId,
      nativeModel: 'first'
    })
    expect(agentProviderService.getBinding(second.id)).toMatchObject({
      runtimeId: runtime.id,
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
      agentId: first.id,
      workspace: { type: 'system' }
    })
    const existingContext = agentSessionContextService.reserveBranchTx(database.db, {
      sessionId: session.id,
      runtimeKind: 'local',
      localProviderId: originalProviderId,
      nativeThreadId: 'thread-1',
      status: 'active'
    })

    // Updating launch settings on the runtime rotates current_provider_id while keeping runtime.id stable.
    const { runtime: rotated } = agentService.updateLocalRuntime(runtime.id, {
      settings: { executableOverride: '/another/codex' }
    })
    expect(rotated.id).toBe(runtime.id)
    expect(rotated.providerId).not.toBe(originalProviderId)
    expect(agentProviderService.getBinding(first.id)?.providerId).toBe(rotated.providerId)
    expect(agentProviderService.getBinding(second.id)?.providerId).toBe(rotated.providerId)
    expect(database.db.select().from(agentSessionContextTable).get()).toMatchObject({
      id: existingContext.id,
      localProviderId: originalProviderId,
      status: 'active'
    })
    expect(agentProviderService.getProviderConfiguration(originalProviderId)?.executableOverride).toBeUndefined()
    expect(database.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('drops a replaced provider snapshot once nothing references it', async () => {
    const { runtime, agent } = await seedLocalAgent({ env: { PROFILE: 'a' } })
    const first = runtime.providerId
    const second = agentService.updateLocalRuntime(runtime.id, { settings: { env: { PROFILE: 'b' } } }).runtime
      .providerId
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
    const third = agentService.updateLocalRuntime(runtime.id, { settings: { env: { PROFILE: 'c' } } }).runtime
      .providerId
    expect(agentProviderService.getProviderConfiguration(second)?.env).toEqual({ PROFILE: 'b' })
    expect(agentProviderService.getProviderConfiguration(third)?.env).toEqual({ PROFILE: 'c' })

    // Deleting the agent keeps the preset runtime and its active provider snapshot intact.
    agentService.deleteAgent(agent.id)
    agentService.deleteAgent(agent.id, { permanent: true })
    expect(agentProviderService.getRuntime(runtime.id)).toBeDefined()
    expect(agentProviderService.getProviderConfiguration(third)?.env).toEqual({ PROFILE: 'c' })
    expect(agentProviderService.getProviderConfiguration(second)?.env).toEqual({ PROFILE: 'b' })
    expect(database.sqlite.pragma('foreign_key_check')).toEqual([])
  })

  it('inherits bundled launch defaults when a preset override is reset', async () => {
    const runtime = agentService.createLocalRuntime({
      name: 'Auggie',
      settings: {
        presetId: 'auggie',
        enabled: true,
        args: ['--other'],
        env: { AUGMENT_DISABLE_AUTO_UPDATE: '0' }
      }
    })

    const { runtime: restored } = agentService.updateLocalRuntime(runtime.id, {
      settings: { args: ['--acp'], env: { AUGMENT_DISABLE_AUTO_UPDATE: '1' } }
    })
    expect(restored).toMatchObject({ presetId: 'auggie', args: [], env: {} })
    expect(
      database.db
        .select()
        .from(agentProviderTable)
        .all()
        .find((row) => row.id === restored.providerId)
    ).toMatchObject({ presetId: 'auggie', executable: null, args: null, env: null })
  })

  it('keeps the provider when replacing the confirmed login', async () => {
    const browserAccount = { methodId: 'cursor_login', accountId: 'account-a' }
    const runtime = agentService.createLocalRuntime({
      name: 'Cursor',
      settings: { presetId: 'cursor', enabled: true, account: browserAccount }
    })
    const browserProvider = runtime.providerId
    const refreshed = agentService.updateLocalRuntime(runtime.id, { settings: { account: browserAccount } }).runtime
    expect(refreshed.providerId).toBe(browserProvider)

    const apiKeyAccount = { methodId: 'cursor_api_key', accountId: 'account-b' }
    const changed = agentService.updateLocalRuntime(runtime.id, { settings: { account: apiKeyAccount } }).runtime
    expect(changed.account).toEqual(apiKeyAccount)
    expect(changed.providerId).toBe(browserProvider)
    expect(agentProviderService.getProviderConfiguration(browserProvider)?.account).toEqual(apiKeyAccount)

    const edited = agentService.updateLocalRuntime(runtime.id, { settings: { env: { DEBUG: '1' } } }).runtime
    expect(edited.account).toEqual({ methodId: 'cursor_api_key' })
  })

  it('routes and persists a native-model reply without a provider/model foreign key', async () => {
    const { agent } = await seedLocalAgent()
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

  it('rejects silent native restoration when a resume token is passed without an active local context and no handoff', async () => {
    const { agent } = await seedLocalAgent()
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
    const { agent } = await seedLocalAgent()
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
    const runtime = agentService.createLocalRuntime({
      name: 'ACP Prompt Test',
      settings: {
        enabled: true,
        executableOverride: process.execPath,
        nativeModel: 'native-fallback',
        args: [],
        env: {}
      }
    })
    const agent = await createAgent({
      type: 'local',
      name: 'ACP Prompt Test',
      model: null,
      localRuntime: { runtimeId: runtime.id, enabled: true }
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

  it('persists a first-time runtime created with protected API key credentials via protectLocalAgentEnvironment', () => {
    const prepared = protectLocalAgentEnvironment({
      presetId: 'cursor',
      enabled: true,
      env: { CURSOR_API_KEY: 'sk-first-time-key', FOO: 'bar' }
    })
    const runtime = agentService.createLocalRuntime({
      name: 'Cursor',
      settings: prepared
    })
    expect(runtime).toMatchObject({ presetId: 'cursor', enabled: true, env: { FOO: 'bar' } })
    const stored = agentProviderService.getRuntimeWithCredentials(runtime.id)
    expect(stored?.encryptedEnv).toBeTruthy()
    expect(stored?.env).toEqual({ FOO: 'bar' })
    expect(resolveLocalAgentCredentials(stored!).env).toEqual({
      FOO: 'bar',
      CURSOR_API_KEY: 'sk-first-time-key'
    })
  })
})
