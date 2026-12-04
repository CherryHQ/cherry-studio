import '@data/services/AgentGlobalSkillService'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { safeStorage } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import {
  agentProviderAuthorizationTable,
  agentProviderBindingTable,
  agentProviderTable
} from '@data/db/schemas/agentProvider'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { userModelTable } from '@data/db/schemas/userModel'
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
import { aiHandlers } from '@main/ipc/handlers/ai'
import { protectLocalAgentEnvironment, resolveLocalAgentCredentials } from '@main/services/localAgentCredentials'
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
    vi.restoreAllMocks()
    await rm(directory, { recursive: true, force: true })
  })

  const request = () => ({
    type: 'local' as const,
    name: 'Codex',
    model: null,
    localRuntime: { ...config }
  })

  it('blocks native model discovery on a cleared connection while preserving ACP sign-in methods', async () => {
    const wire = path.join(directory, 'wire.jsonl')
    const localRuntime = {
      executableOverride: process.execPath,
      args: [
        fileURLToPath(new URL('../../../ai/runtime/__tests__/fixtures/localAgent.mjs', import.meta.url)),
        'acp',
        'auth-required'
      ],
      env: { FIXTURE_LOG: wire },
      enabled: true
    }
    const agent = await createAgent({ ...request(), localRuntime })
    const providerId = agent.localRuntime!.providerId
    const input = { ...localRuntime, agentId: agent.id }
    const context = { senderId: 'main' }
    const check = aiHandlers['ai.local_agents.check']
    const models = aiHandlers['ai.local_agents.models']
    expect(await check(input, context)).toMatchObject({ ok: true, status: 'ready' })
    database.db.insert(agentProviderAuthorizationTable).values({ providerId, encryptedEnv: null }).run()

    await expect(models(input, context)).rejects.toMatchObject({ code: 'authentication-required' })
    expect(await check(input, context)).toMatchObject({
      ok: false,
      status: 'authentication-required',
      protocolInfo: { authMethods: [{ id: 'oauth-personal', name: 'Google', type: 'agent' }] }
    })
    const methods = (await readFile(wire, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).method)
    expect(methods).not.toContain('session/new')
  })

  it('clears only the selected provider authorization through IPC and preserves its shared bindings', async () => {
    const first = await createAgent(request())
    const providerId = first.localRuntime!.providerId
    const second = await createAgent(
      CreateAgentCommandSchema.parse({
        type: 'local',
        name: 'Shared connection',
        model: null,
        localRuntime: { providerId, enabled: true }
      })
    )
    const other = await createAgent({
      type: 'local',
      name: 'Other connection',
      model: null,
      localRuntime: { executableOverride: '/test/agent', enabled: true, args: [], env: {} }
    })
    database.db.insert(agentProviderAuthorizationTable).values({ providerId, encryptedEnv: 'test-envelope' }).run()
    const providers = database.db.select().from(agentProviderTable).all()
    const bindings = database.db.select().from(agentProviderBindingTable).all()
    const clear = aiHandlers['ai.local_agents.clear_authorization']
    const context = { senderId: 'main' }
    vi.spyOn(application.get('WindowManager'), 'getWindow').mockReturnValue({
      webContents: {}
    } as Electron.BrowserWindow)
    const otherProviderId = other.localRuntime!.providerId
    expect(await clear({ providerId: otherProviderId }, context)).toEqual({ cleared: false })
    database.db
      .insert(agentProviderAuthorizationTable)
      .values({ providerId: otherProviderId, encryptedEnv: 'other-envelope' })
      .run()

    expect(await clear({ providerId }, context)).toEqual({ cleared: true })
    expect(await clear({ providerId }, context)).toEqual({ cleared: true })
    await expect(clear({ providerId: 'missing-provider' }, context)).rejects.toThrow('Local Agent connection not found')
    const authorizations = database.db.select().from(agentProviderAuthorizationTable).all()
    expect(authorizations).toContainEqual({ providerId, encryptedEnv: null })
    expect(authorizations).toContainEqual({ providerId: otherProviderId, encryptedEnv: 'other-envelope' })
    expect(database.db.select().from(agentProviderTable).all()).toEqual(providers)
    expect(database.db.select().from(agentProviderBindingTable).all()).toEqual(bindings)
    for (const agentId of [first.id, second.id]) {
      expect(agentService.getAgent(agentId)?.localRuntime).toMatchObject({ providerId, authorizationStatus: 'cleared' })
    }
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

  it('keeps a compatible login on the original connection and isolates a known account change', async () => {
    const browserAccount = { methodId: 'cursor_login', accountId: 'account-a', profileRef: 'same-profile' }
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
    expect(changed?.localRuntime?.account).toEqual({ ...apiKeyAccount, profileRef: 'same-profile' })
    expect(changed?.localRuntime?.providerId).not.toBe(browserProvider)
    expect(agentProviderService.getProviderConfiguration(browserProvider)).toBeUndefined()

    const edited = agentService.updateAgent(agent.id, { localRuntime: { env: { DEBUG: '1' } } })
    expect(edited?.localRuntime?.account).toEqual({ methodId: 'cursor_api_key' })
  })

  it.each([
    { identity: 'missing', account: { methodId: 'codex_login' }, reuse: false },
    { identity: 'different', account: { methodId: 'codex_login', accountId: 'account-b' }, reuse: false },
    { identity: 'omitted', account: undefined, reuse: true },
    { identity: 'equal', account: { methodId: 'codex_login', accountId: 'account-a' }, reuse: true }
  ])('saves unchanged launch settings with a $identity account identity', async ({ account, reuse }) => {
    vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(true)
    vi.spyOn(safeStorage, 'getSelectedStorageBackend').mockReturnValue('gnome_libsecret')
    vi.spyOn(safeStorage, 'encryptString').mockImplementation((value) => Buffer.from(value).reverse())
    vi.spyOn(safeStorage, 'decryptString').mockImplementation((value) => Buffer.from(value).reverse().toString())
    const storedAccount = { methodId: 'codex_login', accountId: 'account-a' }
    const agent = await createAgent({
      ...request(),
      localRuntime: { ...config, account: storedAccount, env: { OPENAI_API_KEY: 'test-old-key' } }
    })
    const providerId = agent.localRuntime!.providerId

    await createAgent({
      ...request(),
      localRuntime: { ...config, account, env: { OTHER_TOKEN: 'test-new-token' } }
    })

    const binding = agentProviderService.getBinding(agent.id)!
    expect(binding.account).toEqual(account ?? storedAccount)
    if (reuse) {
      expect(binding.providerId).toBe(providerId)
      expect(resolveLocalAgentCredentials(binding).env).toEqual({
        OPENAI_API_KEY: 'test-old-key',
        OTHER_TOKEN: 'test-new-token'
      })
    } else {
      expect(binding.providerId).not.toBe(providerId)
      expect(resolveLocalAgentCredentials(binding).env).toEqual({ OTHER_TOKEN: 'test-new-token' })
    }
  })

  it('keeps protected keys out of settings and isolates a new launch from the old secrets', async () => {
    vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(true)
    vi.spyOn(safeStorage, 'getSelectedStorageBackend').mockReturnValue('gnome_libsecret')
    vi.spyOn(safeStorage, 'encryptString').mockImplementation((value) => Buffer.from(value).reverse())
    vi.spyOn(safeStorage, 'decryptString').mockImplementation((value) => Buffer.from(value).reverse().toString())
    const agent = await createAgent({
      ...request(),
      localRuntime: { ...config, env: { OPENAI_API_KEY: 'test-old-key', OTHER_TOKEN: 'test-private-token' } }
    })
    const originalBinding = agentProviderService.getBinding(agent.id)!
    expect(resolveLocalAgentCredentials(originalBinding).env).toEqual({
      OPENAI_API_KEY: 'test-old-key',
      OTHER_TOKEN: 'test-private-token'
    })
    expect(agent.localRuntime?.env).toEqual({})
    expect(database.db.select().from(agentProviderTable).get()?.env).toBeNull()
    expect(JSON.stringify(database.db.select().from(agentProviderAuthorizationTable).all())).not.toContain(
      'test-old-key'
    )
    agentService.updateAgent(agent.id, { localRuntime: { browserControl: 'readonly' } })
    expect(agentProviderService.getBinding(agent.id)?.encryptedEnv).toBe(originalBinding.encryptedEnv)

    const updated = await aiHandlers['ai.local_agents.update_settings'](
      { agentId: agent.id, settings: { env: { PROFILE: 'different', OPENAI_API_KEY: 'test-new-key' } } },
      { senderId: 'main' }
    )
    const current = agentProviderService.getBinding(agent.id)!
    expect(current.providerId).not.toBe(originalBinding.providerId)
    expect(resolveLocalAgentCredentials(current).env).toEqual({ PROFILE: 'different', OPENAI_API_KEY: 'test-new-key' })
    expect(updated?.localRuntime?.env).toEqual({ PROFILE: 'different' })
    expect(database.db.select().from(agentProviderTable).get()?.env).toEqual({ PROFILE: 'different' })

    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValueOnce(false)
    expect(() =>
      protectLocalAgentEnvironment({ env: { PROFILE: 'different', OPENAI_API_KEY: 'cannot-save' } }, agent.id)
    ).toThrow('Secure storage is unavailable')
    expect(agentProviderService.getBinding(agent.id)?.encryptedEnv).toBe(current.encryptedEnv)
    expect(database.db.select().from(agentProviderTable).get()?.env).toEqual({ PROFILE: 'different' })

    agentService.updateAgent(agent.id, {}, { localAccount: { methodId: 'codex_login', accountId: 'account-a' } })
    const changedAccount = await createAgent({
      ...request(),
      localRuntime: {
        ...config,
        env: { PROFILE: 'different', OTHER_TOKEN: 'test-account-b-token' },
        account: { methodId: 'codex_login', accountId: 'account-b' }
      }
    })
    const newAccountBinding = agentProviderService.getBinding(changedAccount.id)!
    expect(newAccountBinding.providerId).not.toBe(current.providerId)
    expect(resolveLocalAgentCredentials(newAccountBinding).env).toEqual({
      PROFILE: 'different',
      OTHER_TOKEN: 'test-account-b-token'
    })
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
    expect(() => agentService.updateAgent(agent.id, { configuration: { heartbeat_enabled: true } })).toThrow(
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
})
