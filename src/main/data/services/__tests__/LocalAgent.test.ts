import '@data/services/AgentGlobalSkillService'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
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
import type * as Platform from '@main/core/platform'
import { detectLocalAgents } from '@main/services/localRuntime/localAgentCli'
import { getProviderModelId } from '@shared/ai/executionIdentity'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'
import { CreateAgentCommandSchema } from '@shared/ipc/schemas/ai'

const platformState = vi.hoisted(() => ({ isWin: process.platform === 'win32' }))
vi.mock('@main/core/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof Platform>()),
  get isWin() {
    return platformState.isWin
  }
}))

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
    platformState.isWin = process.platform === 'win32'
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

  it('restores an archived preset local agent while clearing or updating its executable override', async () => {
    const agent = await createAgent({
      ...request(),
      localRuntime: {
        ...config,
        executableOverride: '/stale/WindowsApps/OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0/app/resources/codex.exe',
        args: ['app-server', '--legacy'],
        env: { OLD_FLAG: '1' },
        nativeModel: 'gpt-5-codex'
      }
    })
    agentService.deleteAgent(agent.id)
    expect(agentService.getAgent(agent.id)).toBeNull()

    const { agent: restored } = database.db.transaction((tx) =>
      agentService.restoreAgentTx(tx, agent.id, {
        executableOverride: undefined,
        args: ['app-server'],
        env: { CODEX_HOME: '/custom/codex-home' }
      })
    )

    expect(restored.deletedAt).toBeUndefined()
    expect(restored.localRuntime).toMatchObject({
      presetId: 'codex',
      enabled: true,
      executableOverride: undefined,
      args: [],
      env: { CODEX_HOME: '/custom/codex-home' },
      nativeModel: 'gpt-5-codex'
    })
  })

  it('reconciles stale preset executable overrides on manual detection while preserving same-package credentials and valid overrides', async () => {
    platformState.isWin = true
    const windowsAppsRoot = path.join(directory, 'Program Files', 'WindowsApps')
    const staleCodexPath = path.join(
      windowsAppsRoot,
      'OpenAI.Codex_26.1212.4238.0_x64__2p2nqsd0c76g0',
      'app',
      'resources',
      'codex.exe'
    )
    const updatedCodexPath = path.join(
      windowsAppsRoot,
      'OpenAI.Codex_26.1215.4371.0_x64__2p2nqsd0c76g0',
      'app',
      'resources',
      'codex.exe'
    )
    const validCustomClaudePath = path.join(directory, 'custom-claude.exe')
    const detectedOpencodePath = path.join(directory, 'system-bin', 'opencode.exe')
    for (const file of [updatedCodexPath, validCustomClaudePath, detectedOpencodePath]) {
      await mkdir(path.dirname(file), { recursive: true })
      await writeFile(file, '#!/bin/sh\n', { mode: 0o755 })
    }

    const codexAgent = await createAgent({
      ...request(),
      localRuntime: {
        ...config,
        executableOverride: staleCodexPath,
        nativeModel: 'gpt-5-codex'
      }
    })
    const originalCodexBinding = database.db.transaction((tx) =>
      agentProviderService.setBindingTx(tx, codexAgent.id, {
        encryptedEnv: 'sealed-codex-secret',
        account: { methodId: 'codex-browser', accountId: 'acct-codex' }
      })
    )
    const sessionId = crypto.randomUUID()
    database.db.transaction((tx) =>
      agentSessionService.createTx(
        tx,
        sessionId,
        { name: 'Codex Session', agentId: codexAgent.id, workspace: { type: 'system' } },
        'conversation',
        Date.now(),
        null,
        { kind: 'native', modelId: 'gpt-5-codex-session' }
      )
    )
    // Archive Codex to reproduce the exact archived-preset state from Issue #29004.
    agentService.deleteAgent(codexAgent.id)

    const claudeAgent = await createAgent({
      type: 'local',
      name: 'Claude Code',
      model: null,
      localRuntime: {
        presetId: 'claude',
        enabled: true,
        executableOverride: validCustomClaudePath,
        args: [],
        env: {}
      }
    })
    const opencodeAgent = await createAgent({
      type: 'local',
      name: 'OpenCode',
      model: null,
      localRuntime: {
        presetId: 'opencode',
        enabled: true,
        executableOverride: path.join(directory, 'deleted-custom', 'opencode.exe'),
        args: [],
        env: {}
      }
    })

    const binaryManager = application.get('BinaryManager')
    vi.mocked(binaryManager.getToolSnapshots).mockResolvedValue({
      codex: {
        name: 'codex',
        availability: { source: 'system', path: path.join(directory, 'system-bin', 'codex.exe') }
      },
      claude: {
        name: 'claude',
        availability: { source: 'system', path: path.join(directory, 'system-bin', 'claude.exe') }
      },
      opencode: { name: 'opencode', availability: { source: 'system', path: detectedOpencodePath } }
    })

    // Passive detection without reconcileOverrides must remain read-only.
    await detectLocalAgents()
    expect(agentProviderService.getBinding(codexAgent.id)?.executableOverride).toBe(staleCodexPath)

    // Manual Re-detect reconciles invalid overrides across both active and archived presets.
    await detectLocalAgents({ reconcileOverrides: true })

    // 1. Stale Store WindowsApps path updates in-place to the new Store version (Option 1A) without losing credentials or session model.
    const repairedCodex = agentProviderService.getBinding(codexAgent.id)
    expect(repairedCodex).toMatchObject({
      providerId: originalCodexBinding.providerId,
      executableOverride: updatedCodexPath,
      encryptedEnv: 'sealed-codex-secret',
      account: { methodId: 'codex-browser', accountId: 'acct-codex' },
      nativeModel: 'gpt-5-codex'
    })
    agentService.restoreAgent(codexAgent.id)
    expect(agentSessionService.getLocalModel(sessionId)).toEqual({
      kind: 'native',
      modelId: 'gpt-5-codex-session'
    })

    // 2. Valid custom executableOverride is left untouched.
    expect(agentProviderService.getBinding(claudeAgent.id)?.executableOverride).toBe(validCustomClaudePath)

    // 3. Invalid non-Store executableOverride clears back to undefined when a valid preset installation is detected.
    expect(agentProviderService.getBinding(opencodeAgent.id)?.executableOverride).toBeUndefined()

    // 4. On macOS/Linux (isWin = false), WindowsApps paths are treated as ordinary missing paths rather than Store packages.
    platformState.isWin = false
    await rm(updatedCodexPath)
    await detectLocalAgents({ reconcileOverrides: true })
    expect(agentProviderService.getBinding(codexAgent.id)?.executableOverride).toBeUndefined()
    expect(agentSessionService.getLocalModel(sessionId)).toBeUndefined()
  })
})
