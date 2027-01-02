import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { jsonRpcResponseSchema } from '@cherrystudio/remote-protocol'
import {
  agentCheckpointPageSchema as legacyPageSchema,
  agentEventBatchSchema as legacyBatchSchema,
  applyAgentEvents as applyLegacyEvents,
  installAgentCheckpoint as installLegacyCheckpoint
} from '@cherrystudio/remote-protocol-v0/agent'
import {
  AGENT_INSTRUCTIONS_MAX_BYTES,
  type AgentMethod,
  type AgentParams,
  type AgentResult
} from '@cherrystudio/remote-protocol/agent'
import { createDeviceIdentity, deviceIdentityId, type SecureChannel } from '@cherrystudio/remote-transport'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentKnowledgeBaseTable, agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { knowledgeBaseTable } from '@data/db/schemas/knowledge'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import { agentSessionService } from '@data/services/AgentSessionService'
import { apiGatewayPairedDeviceService } from '@data/services/ApiGatewayPairedDeviceService'
import { modelService } from '@data/services/ModelService'
import {
  ConfirmationRequiredError,
  type SessionModelSelectionInput
} from '@main/ai/agentSession/AgentSessionRuntimeService'
import type * as LocalRuntimeDriver from '@main/ai/runtime/LocalRuntimeDriver'
import { BaseService, Emitter } from '@main/core/lifecycle'
import type { LocalAgentSessionInfo, LocalAgentSessionView } from '@shared/ai/localAgent'
import { DEEPSEEK_HARNESS_GATEWAY_ROUTE } from '@shared/types/codeCli'

import { RemoteAgentHub } from '../agentJournal'
import { sha256 } from '../agentQueries'
import { AttachmentPresenceService } from '../AttachmentPresenceService'
import { clearLocalAgentModelCache, localNativeProviderId } from '../localAgentModels'
import { RemoteConnection } from '../RemoteConnection'
import { RemotePairing } from '../RemotePairing'
import { RemoteTokens } from '../RemoteTokens'
import { attachSessionSyncBridge } from '../sessionSyncBridge'

const fake = vi.hoisted(() => {
  const localViews = new Map<string, LocalAgentSessionView>()
  const effortOverrides = new Map<string, { configId: string; value: string; modelId?: string }>()
  let busySessions = new Set<string>()
  const cloudReceipt: {
    models: {
      freshness: 'unknown' | 'fresh' | 'stale'
      observedRevision?: number
      error?: string | null
      value?: {
        availableModelIds: { agent: string[]; general: string[] }
        quotaExhaustedModelIds: string[]
      }
    }
  } = { models: { freshness: 'unknown', error: null } }

  return {
    localViews,
    effortOverrides,
    get busySessions() {
      return busySessions
    },
    set busySessions(next: Set<string>) {
      busySessions = next
    },
    cloud: {
      receipt: cloudReceipt,
      syncEntitledModelsIfStale: vi.fn(async () => undefined)
    },
    listLocalAgentModels: vi.fn(),
    selectLocalSessionModel: vi.fn(),
    setLocalThoughtLevel: vi.fn(),
    setLocalConfigOption: vi.fn(),
    prepareLocalSessionControls: vi.fn(),
    setSessionModel: vi.fn(),
    manager: {
      hasLiveStream: () => false,
      hasUnsettledTopicWork: (topicId: string) => busySessions.has(topicId.replace(/^agent-session:/, '')),
      addListener: () => false
    }
  }
})

let localUpdatedEmitter: Emitter<{ sessionId: string; view: LocalAgentSessionView }>

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory({
    CherryCloudService: {
      getAccountReceipt: () => fake.cloud.receipt,
      syncEntitledModelsIfStale: () => fake.cloud.syncEntitledModelsIfStale()
    },
    AiStreamManager: fake.manager,
    AgentSessionRuntimeService: {
      get onLocalSessionUpdated() {
        return localUpdatedEmitter.event
      },
      assertSessionWritable() {},
      getSessionBusyState: (sessionId: string) => ({ busy: fake.busySessions.has(sessionId) }),
      getLocalSessionView: (sessionId: string) => fake.localViews.get(sessionId) ?? { info: null },
      assertFullAccessConfirmation: (permissionMode?: string, confirmedFullAccess?: boolean) => {
        if (permissionMode === 'bypassPermissions' && confirmedFullAccess !== true) {
          throw new ConfirmationRequiredError('Full access permission mode requires explicit confirmation')
        }
      },
      setSessionModel: (sessionId: string, input: SessionModelSelectionInput) => fake.setSessionModel(sessionId, input),
      setLocalThoughtLevel: (sessionId: string, controlId: string, value: string, modelId?: string) =>
        fake.setLocalThoughtLevel(sessionId, controlId, value, modelId),
      setLocalConfigOption: (
        sessionId: string,
        configId: string,
        value: string | boolean,
        options?: { enforceRiskConfirmation?: boolean; confirmedRisk?: boolean }
      ) => fake.setLocalConfigOption(sessionId, configId, value, options),
      prepareLocalSessionControls: (sessionId: string) => fake.prepareLocalSessionControls(sessionId),
      getLocalSessionEffortOverride: (sessionId: string) => fake.effortOverrides.get(sessionId),
      setIdleLocalThoughtLevel: (sessionId: string, effort: { configId: string; value: string; modelId?: string }) => {
        if (fake.busySessions.has(sessionId)) throw new AgentSessionEditError('busy')
        fake.effortOverrides.set(sessionId, effort)
        const view = fake.localViews.get(sessionId) ?? { info: null }
        localUpdatedEmitter.fire({ sessionId, view })
        return view
      },
      saveLocalSessionEffortOverride: (
        sessionId: string,
        effort: { configId: string; value: string; modelId?: string }
      ) => {
        fake.effortOverrides.set(sessionId, effort)
      }
    }
  } as never)
})

vi.mock('@main/ai/runtime/LocalRuntimeDriver', async (importOriginal) => {
  const original = await importOriginal<typeof LocalRuntimeDriver>()
  return {
    ...original,
    listLocalAgentModels: (...args: Parameters<typeof original.listLocalAgentModels>) =>
      fake.listLocalAgentModels(...args)
  }
})

function makeChannel(remoteIdentity: string, notifications: unknown[]): SecureChannel {
  return {
    remoteIdentity,
    protocolVersion: 1,
    offeredVersions: [1],
    async read() {
      throw new Error('Unused')
    },
    async write(value) {
      notifications.push(value)
    },
    async close() {},
    abort() {}
  }
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 10))
const integrity = { sha256 }

describe('remote agent controls (#30652)', () => {
  const dbh = setupTestDatabase()
  let hub: RemoteAgentHub
  let connection: RemoteConnection
  let bridgeDisposable: { dispose(): void }
  let notifications: unknown[]
  let deviceId: string
  let remoteIdentity: string
  let requestId = 0

  function seedProvider(providerId: string, name: string) {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId, name, isEnabled: true, orderKey: 'a0' })
      .onConflictDoNothing()
      .run()
  }

  function seedModel(
    providerId: string,
    modelId: string,
    name: string,
    extra: Partial<typeof userModelTable.$inferInsert> = {}
  ) {
    seedProvider(providerId, providerId === 'anthropic' ? 'Anthropic' : providerId === 'openai' ? 'OpenAI' : providerId)
    dbh.db
      .insert(userModelTable)
      .values({
        id: `${providerId}::${modelId}`,
        providerId,
        modelId,
        name,
        capabilities: ['function-call', 'reasoning'],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        ...extra
      })
      .run()
  }

  async function call<M extends AgentMethod>(method: M, params: AgentParams<M>): Promise<AgentResult<M>> {
    const response = await connection.rpc.receive({ jsonrpc: '2.0', id: ++requestId, method, params }, undefined)
    const parsed = jsonRpcResponseSchema.parse(response)
    if ('error' in parsed) throw parsed.error
    return parsed.result as AgentResult<M>
  }

  async function callRaw(method: string, params: unknown) {
    const response = await connection.rpc.receive({ jsonrpc: '2.0', id: ++requestId, method, params }, undefined)
    return jsonRpcResponseSchema.parse(response)
  }

  beforeEach(async () => {
    localUpdatedEmitter = new Emitter<{ sessionId: string; view: LocalAgentSessionView }>()
    fake.localViews.clear()
    fake.effortOverrides.clear()
    fake.busySessions = new Set()
    fake.cloud.receipt = { models: { freshness: 'unknown', error: null } }
    fake.cloud.syncEntitledModelsIfStale.mockReset().mockResolvedValue(undefined)
    fake.listLocalAgentModels.mockReset().mockResolvedValue({ models: [] })
    fake.selectLocalSessionModel.mockReset()
    fake.setLocalThoughtLevel.mockReset()
    fake.setLocalConfigOption.mockReset()
    fake.prepareLocalSessionControls.mockReset()
    fake.setSessionModel.mockReset()
    clearLocalAgentModelCache()
    MockApplicationUtils.setService('AttachmentPresenceService', new AttachmentPresenceService())

    // Wire realistic default setSessionModel behavior backed by real AgentSessionService.
    fake.setSessionModel.mockImplementation(async (sessionId: string, input: SessionModelSelectionInput) => {
      if (fake.busySessions.has(sessionId)) throw new AgentSessionEditError('busy')
      if (input.kind === 'builtin') {
        agentSessionService.update(sessionId, { model: input.modelId })
      } else {
        const view = fake.localViews.get(sessionId)
        if (input.selection?.kind === 'native' && view?.info) {
          fake.selectLocalSessionModel(sessionId, input.selection.modelId)
          view.info = {
            ...view.info,
            activeModel: { id: input.selection.modelId, name: input.selection.modelId }
          }
          localUpdatedEmitter.fire({ sessionId, view })
        }
        agentSessionService.updateLocalModel(sessionId, input.selection)
      }
    })

    hub = new RemoteAgentHub()
    bridgeDisposable = attachSessionSyncBridge(hub)
    notifications = []
    const deviceKey = await createDeviceIdentity()
    remoteIdentity = deviceIdentityId(deviceKey)
    const pairing = new RemotePairing()
    const tokens = new RemoteTokens()
    const invitation = pairing.create()
    connection = new RemoteConnection(
      makeChannel(remoteIdentity, notifications),
      pairing,
      tokens,
      () => {},
      hub,
      async () => ({ desktopIdentity: 'desktop-test', endpoints: [], relay: null })
    )
    const hello = await callRaw('connection.hello', { protocolVersions: [1] })
    expect('result' in hello && hello.result).toMatchObject({ protocolVersion: 1 })
    const claim = await callRaw('pairing.claim', {
      invitationId: invitation.invitationId,
      invitationSecret: invitation.invitationSecret,
      deviceName: 'Phone',
      platform: 'ios',
      capabilities: ['agent']
    })
    const claimId = 'result' in claim ? (claim.result as { claimId: string }).claimId : ''
    pairing.decide(claimId, ['agent'])
    const approved = await callRaw('pairing.get', { claimId })
    deviceId = 'result' in approved ? (approved.result as { deviceId: string }).deviceId : ''
    expect(deviceId).toBeTruthy()
  })

  afterEach(() => {
    bridgeDisposable.dispose()
    connection.dispose()
    hub.dispose()
    clearLocalAgentModelCache()
    MockApplicationUtils.resetServices()
    BaseService.resetInstances()
  })

  it('redacts secrets and host paths in agent.agents.get and bounds instructions to 16 KiB UTF-8', async () => {
    seedModel('anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6')
    const longInstructions = '你好世界!'.repeat(2_000) // ~26 KiB UTF-8
    agentService.createAgentWithId('agent-builtin', {
      name: 'Built-in Coder',
      type: 'claude-code',
      model: 'anthropic::claude-sonnet-4-6',
      instructions: longInstructions,
      configuration: {
        permission_mode: 'auto',
        reasoning_effort: 'high',
        env_vars: { SUPER_SECRET_TOKEN: 'sk-never-leak-12345' }
      }
    })

    // Attach MCP server with secret headers/env/command, Skill with host path, and KB.
    dbh.db
      .insert(mcpServerTable)
      .values({
        id: 'mcp-secret',
        name: 'Private MCP',
        type: 'stdio',
        isActive: true,
        command: '/usr/local/bin/secret-mcp-binary',
        args: ['--token=secret-arg'],
        env: { MCP_API_KEY: 'mcp-secret-val' },
        headers: { Authorization: 'Bearer top-secret-header' },
        baseUrl: 'https://internal.corp/mcp',
        sortOrder: 0,
        createdAt: 1,
        updatedAt: 1
      })
      .run()
    dbh.db.insert(agentMcpServerTable).values({ agentId: 'agent-builtin', mcpServerId: 'mcp-secret' }).run()
    dbh.db
      .insert(agentGlobalSkillTable)
      .values({
        id: 'skill-1',
        name: 'Review Skill',
        description: 'Reviews PRs from /Users/secret/path',
        folderName: 'review-skill',
        source: 'user',
        contentHash: 'abc123',
        isEnabled: true,
        createdAt: 1,
        updatedAt: 1
      })
      .run()
    dbh.db
      .insert(knowledgeBaseTable)
      .values({
        id: '00000000-0000-4000-8000-000000000001',
        name: 'Architecture KB',
        embeddingModelId: 'anthropic::claude-sonnet-4-6',
        dimensions: 1536,
        status: 'completed',
        chunkSize: 500,
        chunkOverlap: 50,
        orderKey: 'a0',
        createdAt: 1,
        updatedAt: 1
      })
      .run()
    dbh.db
      .insert(agentKnowledgeBaseTable)
      .values({ agentId: 'agent-builtin', knowledgeBaseId: '00000000-0000-4000-8000-000000000001' })
      .run()

    const { agent: builtin } = await call('agent.agents.get', { agentId: 'agent-builtin' })
    expect(builtin.agentType).toBe('claude-code')
    expect(builtin.instructionsTruncated).toBe(true)
    expect(Buffer.byteLength(builtin.instructions ?? '', 'utf8')).toBeLessThanOrEqual(AGENT_INSTRUCTIONS_MAX_BYTES)
    expect(builtin.mcps).toEqual([{ id: 'mcp-secret', name: 'Private MCP', enabled: true }])
    expect(builtin.skills).toEqual([{ id: 'skill-1', name: 'Review Skill', enabled: false }])
    expect(builtin.knowledgeBases).toEqual([
      { id: '00000000-0000-4000-8000-000000000001', name: 'Architecture KB', enabled: true }
    ])
    expect(builtin.model).toMatchObject({
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      source: 'cherry',
      providerIconHint: 'anthropic'
    })
    expect(builtin.modelDefaultKind).toBe('explicit')
    expect(builtin.permission.status).toBe('available')
    expect(builtin.permission.options.find((o) => o.mode === 'bypassPermissions')?.requiresConfirmation).toBe(true)

    const builtinSerialized = JSON.stringify(builtin)
    for (const secret of [
      'SUPER_SECRET_TOKEN',
      'sk-never-leak-12345',
      'secret-mcp-binary',
      'secret-arg',
      'MCP_API_KEY',
      'mcp-secret-val',
      'top-secret-header',
      'internal.corp',
      '/Users/secret/path',
      'env_vars'
    ]) {
      expect(builtinSerialized).not.toContain(secret)
    }

    // Local agent with env, encryptedEnv, executableOverride, args, account.
    const secretRuntime = agentService.createLocalRuntime({
      name: 'Local Secret',
      settings: {
        presetId: 'codex',
        enabled: true,
        executableOverride: '/Users/alice/private/codex-bin',
        args: ['--api-key', 'secret-cli-arg'],
        env: { CUSTOM_LOCAL_ENV: 'local-env-should-not-leak' },
        encryptedEnv: 'enc:ciphertext-secret',
        account: { methodId: 'oauth', accountId: 'acct-private-123', profileRef: '/Users/alice/.codex' }
      }
    })
    agentService.createAgentWithId('agent-local-secret', {
      name: 'Local Secret',
      type: 'local',
      model: null,
      localRuntime: { runtimeId: secretRuntime.id, enabled: true }
    })
    const { agent: local } = await call('agent.agents.get', { agentId: 'agent-local-secret' })
    expect(local.agentType).toBe('local')
    expect(local.mcps).toBeUndefined()
    expect(local.skills).toBeUndefined()
    expect(local.knowledgeBases).toBeUndefined()
    expect(local.localRuntime).toEqual({
      enabled: true,
      protocol: 'codex',
      presetId: 'codex',
      presetName: 'Codex',
      supportsGatewayModels: false,
      supportsSessionRestoreCheck: false
    })
    const localSerialized = JSON.stringify(local)
    for (const secret of [
      'codex-bin',
      'secret-cli-arg',
      'CUSTOM_LOCAL_ENV',
      'local-env-should-not-leak',
      'ciphertext-secret',
      'acct-private-123',
      '/Users/alice',
      'executableOverride',
      'encryptedEnv'
    ]) {
      expect(localSerialized).not.toContain(secret)
    }
  })

  it('enriches agent.agents.list and agent.models.list with capabilities, effort, serviceTier, and icon hints', async () => {
    seedModel('openai', 'gpt-5', 'GPT-5', {
      capabilities: ['reasoning', 'function-call', 'image-recognition'],
      reasoning: { selectableEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }
    })
    agentService.createAgentWithId('agent-rich', {
      name: 'Rich Builtin',
      type: 'claude-code',
      model: 'openai::gpt-5',
      configuration: { permission_mode: 'acceptEdits' }
    })
    const codexRuntime = agentService.createLocalRuntime({
      name: 'Local Codex',
      settings: { presetId: 'codex', enabled: true, args: [], env: {} }
    })
    agentService.createAgentWithId('agent-local-codex', {
      name: 'Local Codex',
      type: 'local',
      model: null,
      localRuntime: { runtimeId: codexRuntime.id, enabled: true }
    })
    fake.listLocalAgentModels.mockResolvedValue({
      models: [
        {
          id: 'gpt-5.3-codex',
          name: 'GPT-5.3 Codex',
          effort: {
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' }
            ],
            defaultValue: 'low'
          },
          registryModel: { id: 'gpt-5.3-codex', capabilities: ['reasoning', 'function-call'] }
        }
      ]
    })

    const agents = await call('agent.agents.list', {})
    const rich = agents.items.find((a) => a.agentId === 'agent-rich')
    expect(rich).toMatchObject({
      agentType: 'claude-code',
      modelDefaultKind: 'explicit',
      permissionMode: 'acceptEdits',
      model: {
        providerId: 'openai',
        modelId: 'gpt-5',
        source: 'cherry',
        iconModelId: 'gpt-5',
        providerIconHint: 'openai'
      }
    })
    const codex = agents.items.find((a) => a.agentId === 'agent-local-codex')
    expect(codex).toMatchObject({
      agentType: 'local',
      presetId: 'codex',
      modelDefaultKind: 'native-default',
      model: null
    })

    const builtinModels = await call('agent.models.list', { agentId: 'agent-rich' })
    const gpt5 = builtinModels.items.find((m) => m.modelId === 'gpt-5')
    expect(gpt5).toMatchObject({
      source: 'cherry',
      iconModelId: 'gpt-5',
      providerIconHint: 'openai',
      capabilities: expect.arrayContaining(['reasoning', 'function-call', 'image-recognition']),
      effort: expect.objectContaining({
        defaultValue: 'medium',
        options: expect.arrayContaining([{ value: 'high', name: 'high' }])
      })
    })

    const localModels = await call('agent.models.list', { agentId: 'agent-local-codex' })
    const nativeCodex = localModels.items.find((m) => m.modelId === 'gpt-5.3-codex')
    expect(nativeCodex).toMatchObject({
      source: 'local-native',
      iconModelId: 'gpt-5.3-codex',
      providerIconHint: 'openai-codex',
      effort: {
        defaultValue: 'low',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' }
        ]
      },
      capabilities: ['reasoning', 'function-call']
    })
  })

  it('updates built-in agent controls, enforces confirmedFullAccess, rejects unsupported modes, and emits session.updated preserving historyRevision', async () => {
    seedModel('openai', 'gpt-5', 'GPT-5', {
      capabilities: ['reasoning', 'function-call'],
      reasoning: { selectableEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }
    })
    seedModel('anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6')
    agentService.createAgentWithId('agent-pi', {
      name: 'Pi Agent',
      type: 'pi-durable',
      model: 'openai::gpt-5',
      configuration: { permission_mode: 'auto' }
    })
    const session = agentSessionService.create({
      agentId: 'agent-pi',
      name: 'Pi Chat',
      workspace: { type: 'system' }
    })

    // Subscribe to session so we verify sessionSyncBridge pushes session.updated with invariant historyRevision.
    const before = await call('agent.sessions.get', { sessionId: session.id })
    const sub = await call('agent.sessions.subscribe', { sessionId: session.id })
    expect(sub.mode).toBe('checkpoint')
    if (sub.mode !== 'checkpoint') throw new Error('expected checkpoint')
    const page = await call('agent.checkpoints.read', {
      subscriptionId: sub.subscriptionId,
      checkpointId: sub.checkpoint.checkpointId
    })
    // v0 compatibility check on checkpoint carrying session.controls.
    expect(legacyPageSchema.safeParse(page).success).toBe(true)
    const legacyInstalled = installLegacyCheckpoint(sub.checkpoint, [legacyPageSchema.parse(page)], {}, integrity)
    expect(legacyInstalled.ok).toBe(true)

    await call('agent.subscriptions.activate', {
      subscriptionId: sub.subscriptionId,
      appliedCursor: sub.checkpoint.cursor
    })
    notifications.length = 0

    // Pi does not support 'plan'.
    await expect(
      call('agent.agents.updateControls', { agentId: 'agent-pi', permissionMode: 'plan' })
    ).rejects.toMatchObject({ data: { reason: 'CONFLICT' } })

    // bypassPermissions without confirmedFullAccess -> CONFLICT with confirmationRequired.
    await expect(
      call('agent.agents.updateControls', { agentId: 'agent-pi', permissionMode: 'bypassPermissions' })
    ).rejects.toMatchObject({
      data: { reason: 'CONFLICT', details: { confirmationRequired: true } }
    })

    // Succeeds with confirmedFullAccess: true + reasoningEffort + reasoningValidationModel.
    const { agent: updated } = await call('agent.agents.updateControls', {
      agentId: 'agent-pi',
      permissionMode: 'bypassPermissions',
      confirmedFullAccess: true,
      reasoningEffort: 'high',
      reasoningValidationModel: { providerId: 'openai', modelId: 'gpt-5' }
    })
    expect(updated.permission.currentMode).toBe('bypassPermissions')
    expect(updated.reasoningEffort).toBe('high')

    await tick()
    const eventBatches = notifications
      .filter(
        (msg): msg is { method: string; params: unknown } =>
          typeof msg === 'object' && msg !== null && 'method' in msg && msg.method === 'agent.events'
      )
      .map((msg) => msg.params)
    expect(eventBatches.length).toBeGreaterThan(0)
    // v0 compatibility on live session.updated event batch.
    for (const batch of eventBatches) {
      expect(legacyBatchSchema.safeParse(batch).success).toBe(true)
    }
    if (legacyInstalled.ok) {
      let proj = legacyInstalled.projection
      for (const batch of eventBatches) {
        const applied = applyLegacyEvents(proj, batch as never, {}, integrity)
        expect(applied.ok).toBe(true)
        if (applied.ok) proj = applied.projection
      }
      expect(proj.session.historyRevision).toBe(before.session.historyRevision)
    }

    const after = await call('agent.sessions.get', { sessionId: session.id })
    expect(after.session.historyRevision).toBe(before.session.historyRevision)
    expect(after.session.controls?.permissionMode).toBe('bypassPermissions')
    expect(after.session.controls?.reasoningEffort).toBe('high')

    // agent.sessions.list omits heavy controls.
    const listed = await call('agent.sessions.list', { agentId: 'agent-pi' })
    expect(listed.items[0].controls).toBeUndefined()
  })

  it('handles session setModel, setEffort, setConfigOption (with confirmedRisk), prepareControls, busy guards, and create effort', async () => {
    seedModel('openai', 'gpt-5', 'GPT-5')
    const acpRuntime = agentService.createLocalRuntime({
      name: 'ACP Agent',
      settings: { presetId: 'opencode', enabled: true, args: [], env: {} }
    })
    agentService.createAgentWithId('agent-acp', {
      name: 'ACP Agent',
      type: 'local',
      model: null,
      localRuntime: { runtimeId: acpRuntime.id, enabled: true }
    })
    const binding = agentProviderService.getBinding('agent-acp')!
    const nativeProvider = localNativeProviderId(binding.providerId)
    fake.listLocalAgentModels.mockResolvedValue({
      models: [
        { id: 'opencode-a', name: 'OpenCode A' },
        { id: 'opencode-b', name: 'OpenCode B' }
      ]
    })

    // Create session with initial effort override persisted to local_agent.session_overrides.
    const createCommandId = randomUUID()
    const created = await call('agent.sessions.create', {
      commandId: createCommandId,
      agentId: 'agent-acp',
      workspace: { kind: 'system' },
      model: { providerId: nativeProvider, modelId: 'opencode-a' },
      effort: { value: 'high' }
    })
    expect(created.status).toBe('applied')
    const sessionId = created.sessionId!
    expect(fake.effortOverrides.get(sessionId)).toEqual({
      configId: '',
      value: 'high',
      modelId: 'opencode-a'
    })

    // Finding #12: idempotent create retry recovers missing effort override without clobbering later edits.
    fake.effortOverrides.delete(sessionId)
    const retried = await call('agent.sessions.create', {
      commandId: createCommandId,
      agentId: 'agent-acp',
      workspace: { kind: 'system' },
      model: { providerId: nativeProvider, modelId: 'opencode-a' },
      effort: { value: 'high' }
    })
    expect(retried.sessionId).toBe(sessionId)
    expect(fake.effortOverrides.get(sessionId)).toEqual({
      configId: '',
      value: 'high',
      modelId: 'opencode-a'
    })
    fake.effortOverrides.set(sessionId, { configId: 'acp-effort', value: 'low', modelId: 'opencode-a' })
    await call('agent.sessions.create', {
      commandId: createCommandId,
      agentId: 'agent-acp',
      workspace: { kind: 'system' },
      model: { providerId: nativeProvider, modelId: 'opencode-a' },
      effort: { value: 'high' }
    })
    expect(fake.effortOverrides.get(sessionId)).toEqual({
      configId: 'acp-effort',
      value: 'low',
      modelId: 'opencode-a'
    })

    // Built-in agent rejects effort on agent.sessions.create.
    agentService.createAgentWithId('agent-builtin-create', {
      name: 'Builtin',
      type: 'claude-code',
      model: 'openai::gpt-5'
    })
    const rejectedEffort = await call('agent.sessions.create', {
      commandId: randomUUID(),
      agentId: 'agent-builtin-create',
      workspace: { kind: 'system' },
      effort: { value: 'high' }
    })
    expect(rejectedEffort).toMatchObject({ status: 'rejected', error: { reason: 'CONFLICT' } })

    const initial = await call('agent.sessions.get', { sessionId })
    const initialHistoryRevision = initial.session.historyRevision
    expect(initial.session.controls?.localState).toBe('idle')

    // prepareControls hydrates live view for ACP sessions and emits onLocalSessionUpdated -> session.updated.
    const liveInfo: LocalAgentSessionInfo = {
      models: [
        { id: 'opencode-a', name: 'OpenCode A' },
        { id: 'opencode-b', name: 'OpenCode B' }
      ],
      activeModel: { id: 'opencode-a', name: 'OpenCode A' },
      modelSelection: 'selectable',
      images: true,
      resume: true,
      thoughtLevel: {
        id: 'acp-effort',
        currentValue: 'high',
        application: 'session',
        modelId: 'opencode-a',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'high', name: 'High' }
        ]
      },
      configOptions: [
        {
          id: 'allow_all',
          name: 'Allow All',
          type: 'boolean',
          currentValue: false,
          confirmationValue: true
        },
        {
          id: 'sandbox_mode',
          name: 'Sandbox',
          type: 'select',
          currentValue: 'restricted',
          options: [
            { value: 'restricted', name: 'Restricted' },
            { value: 'full', name: 'Full Access', requiresConfirmation: true }
          ]
        }
      ]
    }
    fake.prepareLocalSessionControls.mockImplementation(async (id: string) => {
      const view: LocalAgentSessionView = { providerId: binding.providerId, presetId: 'opencode', info: liveInfo }
      fake.localViews.set(id, view)
      localUpdatedEmitter.fire({ sessionId: id, view })
      return view
    })

    const prepared = await call('agent.sessions.prepareControls', { sessionId })
    expect(fake.prepareLocalSessionControls).toHaveBeenCalledWith(sessionId)
    expect(prepared.session.historyRevision).toBe(initialHistoryRevision)
    expect(prepared.session.controls).toMatchObject({
      localState: 'connected',
      modelSelection: 'selectable',
      effort: { controlId: 'acp-effort', currentValue: 'high' }
    })

    // setModel switches live local model and preserves historyRevision.
    const switched = await call('agent.sessions.setModel', {
      sessionId,
      model: { providerId: nativeProvider, modelId: 'opencode-b' }
    })
    expect(switched.session.historyRevision).toBe(initialHistoryRevision)
    expect(switched.session.controls?.model?.modelId).toBe('opencode-b')
    expect(agentSessionService.getLocalModel(sessionId)).toEqual({ kind: 'native', modelId: 'opencode-b' })

    // setEffort updates effort and preserves historyRevision (both with explicit modelId and omitting optional modelId).
    fake.setLocalThoughtLevel.mockImplementation(async (id: string, _c: string, value: string, modelId?: string) => {
      const view = fake.localViews.get(id)
      if (view?.info?.thoughtLevel) {
        if (view.info.thoughtLevel.modelId !== modelId) {
          throw new Error('This session option is no longer available')
        }
        view.info = { ...view.info, thoughtLevel: { ...view.info.thoughtLevel, currentValue: value } }
        localUpdatedEmitter.fire({ sessionId: id, view })
        return view.info
      }
      return liveInfo
    })
    const effortRes = await call('agent.sessions.setEffort', {
      sessionId,
      controlId: 'acp-effort',
      value: 'low',
      modelId: 'opencode-a'
    })
    expect(effortRes.session.historyRevision).toBe(initialHistoryRevision)
    expect(effortRes.session.controls?.effort?.currentValue).toBe('low')

    // Omitting optional modelId still resolves activeThoughtLevel.modelId on connected local sessions.
    const effortOmittedModel = await call('agent.sessions.setEffort', {
      sessionId,
      controlId: 'acp-effort',
      value: 'high'
    })
    expect(effortOmittedModel.session.controls?.effort?.currentValue).toBe('high')

    // Explicitly passing a stale/mismatched modelId still rejects with CONFLICT.
    await expect(
      call('agent.sessions.setEffort', {
        sessionId,
        controlId: 'acp-effort',
        value: 'low',
        modelId: 'stale-model'
      })
    ).rejects.toMatchObject({ data: { reason: 'CONFLICT' } })

    // setConfigOption enforces confirmedRisk on confirmationValue & requiresConfirmation.
    fake.setLocalConfigOption.mockImplementation(
      async (
        id: string,
        configId: string,
        value: string | boolean,
        opts?: { enforceRiskConfirmation?: boolean; confirmedRisk?: boolean }
      ) => {
        if (opts?.enforceRiskConfirmation && !opts.confirmedRisk) {
          if (configId === 'allow_all' && value === true)
            throw new ConfirmationRequiredError('Risk confirmation required')
          if (configId === 'sandbox_mode' && value === 'full')
            throw new ConfirmationRequiredError('Risk confirmation required')
        }
        const view = fake.localViews.get(id)
        const targetInfo = view?.info ?? liveInfo
        const opt = targetInfo.configOptions?.find((o) => o.id === configId)
        if (opt?.type === 'boolean' && typeof value === 'boolean') opt.currentValue = value
        if (opt?.type === 'select' && typeof value === 'string') opt.currentValue = value
        if (view?.info) localUpdatedEmitter.fire({ sessionId: id, view })
        return targetInfo
      }
    )

    await expect(
      call('agent.sessions.setConfigOption', { sessionId, configId: 'allow_all', value: true })
    ).rejects.toMatchObject({ data: { reason: 'CONFLICT', details: { confirmationRequired: true } } })
    const riskConfirmed = await call('agent.sessions.setConfigOption', {
      sessionId,
      configId: 'allow_all',
      value: true,
      confirmedRisk: true
    })
    expect(riskConfirmed.session.historyRevision).toBe(initialHistoryRevision)
    expect(riskConfirmed.session.controls?.configOptions?.find((o) => o.configId === 'allow_all')?.currentValue).toBe(
      true
    )

    await expect(
      call('agent.sessions.setConfigOption', { sessionId, configId: 'sandbox_mode', value: 'full' })
    ).rejects.toMatchObject({ data: { reason: 'CONFLICT', details: { confirmationRequired: true } } })
    const selectConfirmed = await call('agent.sessions.setConfigOption', {
      sessionId,
      configId: 'sandbox_mode',
      value: 'full',
      confirmedRisk: true
    })
    expect(
      selectConfirmed.session.controls?.configOptions?.find((o) => o.configId === 'sandbox_mode')?.currentValue
    ).toBe('full')

    // Busy session returns CONFLICT.
    fake.busySessions.add(sessionId)
    await expect(
      call('agent.sessions.setModel', {
        sessionId,
        model: { providerId: nativeProvider, modelId: 'opencode-a' }
      })
    ).rejects.toMatchObject({ data: { reason: 'CONFLICT' } })
  })

  it('rechecks authorization after async awaits and rejects with GRANT_REVOKED when revoked mid-flight', async () => {
    const revokeRuntime = agentService.createLocalRuntime({
      name: 'Revoke Local ACP',
      settings: { presetId: 'opencode', enabled: true, args: [], env: {} }
    })
    agentService.createAgentWithId('agent-revoke', {
      name: 'Revoke Local ACP',
      type: 'local',
      model: null,
      localRuntime: { runtimeId: revokeRuntime.id, enabled: true }
    })
    const session = agentSessionService.create({
      agentId: 'agent-revoke',
      name: 'Chat',
      workspace: { type: 'system' }
    })

    fake.prepareLocalSessionControls.mockImplementation(async () => {
      apiGatewayPairedDeviceService.revokeRemoteCapability(deviceId, 'agent')
      return { info: null }
    })

    await expect(call('agent.sessions.prepareControls', { sessionId: session.id })).rejects.toMatchObject({
      data: { reason: 'GRANT_REVOKED' }
    })
  })

  it('supports setEffort across built-in and idle non-ACP local runtimes, and gates prepareControls to ACP only', async () => {
    seedModel('openai', 'gpt-5', 'GPT-5', {
      capabilities: ['reasoning', 'function-call'],
      reasoning: { selectableEfforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }
    })

    // Built-in claude-code & pi-durable: prepareControls returns immediately, setEffort updates reasoning_effort.
    for (const agentType of ['claude-code', 'pi-durable'] as const) {
      const agentId = `agent-${agentType}`
      agentService.createAgentWithId(agentId, {
        name: `Agent ${agentType}`,
        type: agentType,
        model: 'openai::gpt-5',
        configuration: { permission_mode: 'auto', reasoning_effort: 'medium' }
      })
      const session = agentSessionService.create({
        agentId,
        name: `Session ${agentType}`,
        workspace: { type: 'system' }
      })
      const before = await call('agent.sessions.get', { sessionId: session.id })
      expect(before.session.controls?.effort).toMatchObject({
        controlId: 'reasoning_effort',
        currentValue: 'medium',
        application: 'next-turn',
        modelId: 'gpt-5'
      })

      // Finding #2: prepareControls returns immediately without invoking prepareLocalSessionControls.
      const prepared = await call('agent.sessions.prepareControls', { sessionId: session.id })
      expect(prepared.session.sessionId).toBe(session.id)
      expect(fake.prepareLocalSessionControls).not.toHaveBeenCalled()

      // Finding #1: setEffort works on built-in sessions and preserves historyRevision.
      const updated = await call('agent.sessions.setEffort', {
        sessionId: session.id,
        controlId: 'reasoning_effort',
        value: 'high',
        modelId: 'gpt-5'
      })
      expect(updated.session.historyRevision).toBe(before.session.historyRevision)
      expect(updated.session.controls?.reasoningEffort).toBe('high')
      expect(updated.session.controls?.effort?.currentValue).toBe('high')

      // Unsupported value rejects with CONFLICT.
      await expect(
        call('agent.sessions.setEffort', {
          sessionId: session.id,
          controlId: 'reasoning_effort',
          value: 'ultra'
        })
      ).rejects.toMatchObject({ data: { reason: 'CONFLICT' } })
    }

    // Idle non-ACP Local (claude, codex, cursor): prepareControls returns immediately, setEffort persists idle override.
    const localCases = [
      {
        presetId: 'claude' as const,
        requestControlId: 'claude-effort',
        expectedControlId: 'claude-effort',
        catalogEffortId: 'claude-effort',
        expectedApplication: 'session' as const,
        modelId: 'sonnet',
        resolvedModel: 'claude-sonnet-5',
        value: 'high'
      },
      {
        presetId: 'codex' as const,
        requestControlId: 'codex-effort',
        expectedControlId: 'codex-effort',
        catalogEffortId: undefined,
        expectedApplication: 'next-turn' as const,
        modelId: 'gpt-5.3-codex',
        resolvedModel: undefined,
        value: 'high'
      },
      {
        presetId: 'cursor' as const,
        requestControlId: 'effort',
        expectedControlId: 'reasoning_effort',
        catalogEffortId: 'reasoning_effort',
        expectedApplication: 'next-turn' as const,
        modelId: 'composer',
        resolvedModel: undefined,
        value: 'high'
      }
    ]

    for (const item of localCases) {
      const agentId = `agent-idle-${item.presetId}`
      const idleRuntime = agentService.createLocalRuntime({
        name: `Idle ${item.presetId}`,
        settings: { presetId: item.presetId, enabled: true, args: [], env: {} }
      })
      agentService.createAgentWithId(agentId, {
        name: `Idle ${item.presetId}`,
        type: 'local',
        model: null,
        localRuntime: { runtimeId: idleRuntime.id, enabled: true, nativeModel: item.modelId }
      })
      const session = agentSessionService.create({
        agentId,
        name: `Session ${item.presetId}`,
        workspace: { type: 'system' }
      })
      fake.listLocalAgentModels.mockResolvedValue({
        models: [
          {
            id: item.modelId,
            name: item.modelId,
            ...(item.resolvedModel ? { resolvedModel: item.resolvedModel } : {}),
            effort: {
              ...(item.catalogEffortId ? { id: item.catalogEffortId } : {}),
              options: [
                { value: 'low', name: 'Low' },
                { value: 'high', name: 'High' }
              ],
              defaultValue: 'low'
            }
          }
        ]
      })

      // agent.models.list advertises the exact effort controlId for clients up front.
      const listedModels = await call('agent.models.list', { agentId })
      expect(listedModels.items.find((m) => m.modelId === item.modelId)?.effort?.controlId).toBe(item.expectedControlId)

      const prepared = await call('agent.sessions.prepareControls', { sessionId: session.id })
      expect(prepared.session.controls?.localState).toBe('idle')
      expect(fake.prepareLocalSessionControls).not.toHaveBeenCalled()

      const res = await call('agent.sessions.setEffort', {
        sessionId: session.id,
        controlId: item.requestControlId,
        value: item.value,
        modelId: item.modelId
      })
      expect(res.session.controls?.effort).toMatchObject({
        controlId: item.expectedControlId,
        currentValue: item.value,
        application: item.expectedApplication,
        modelId: item.modelId
      })
      expect(fake.effortOverrides.get(session.id)).toEqual({
        configId: item.expectedControlId,
        value: item.value,
        modelId: item.modelId
      })

      // Invalid controlId or unsupported value rejects with CONFLICT.
      await expect(
        call('agent.sessions.setEffort', {
          sessionId: session.id,
          controlId: 'wrong-control',
          value: item.value,
          modelId: item.modelId
        })
      ).rejects.toMatchObject({ data: { reason: 'CONFLICT' } })
    }

    // Idle Codex accepts 'default' reset and exposes Default in options with next-turn application.
    const codexSession = agentSessionService.create({
      agentId: 'agent-idle-codex',
      name: 'Codex Default Effort',
      workspace: { type: 'system' }
    })
    fake.listLocalAgentModels.mockResolvedValue({
      models: [
        {
          id: 'gpt-5.3-codex',
          name: 'GPT-5.3 Codex',
          effort: {
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' }
            ],
            defaultValue: 'low'
          }
        }
      ]
    })
    const codexReset = await call('agent.sessions.setEffort', {
      sessionId: codexSession.id,
      controlId: 'codex-effort',
      value: 'default',
      modelId: 'gpt-5.3-codex'
    })
    expect(codexReset.session.controls?.effort).toMatchObject({
      controlId: 'codex-effort',
      currentValue: 'default',
      application: 'next-turn',
      options: expect.arrayContaining([{ value: 'default', name: 'Default' }])
    })

    // Local session switched to a Cherry Gateway model rejects idle native setEffort and hides stale native effort.
    agentSessionService.updateLocalModel(codexSession.id, { kind: 'cherry', modelId: 'openai::gpt-5' })
    const gatewayProjected = await call('agent.sessions.get', { sessionId: codexSession.id })
    expect(gatewayProjected.session.controls?.effort).toBeUndefined()
    await expect(
      call('agent.sessions.setEffort', {
        sessionId: codexSession.id,
        controlId: 'codex-effort',
        value: 'high'
      })
    ).rejects.toMatchObject({ data: { reason: 'CONFLICT' } })

    // Cursor agent.sessions.create canonicalizes accepted aliases ('effort' -> 'reasoning_effort') using catalog metadata.
    const cursorBinding = agentProviderService.getBinding('agent-idle-cursor')!
    fake.listLocalAgentModels.mockResolvedValue({
      models: [
        {
          id: 'composer',
          name: 'Composer',
          effort: {
            id: 'reasoning_effort',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'xhigh', name: 'Extra high' }
            ],
            defaultValue: 'low'
          }
        }
      ]
    })
    const createdCursor = await call('agent.sessions.create', {
      commandId: randomUUID(),
      agentId: 'agent-idle-cursor',
      workspace: { kind: 'system' },
      model: { providerId: localNativeProviderId(cursorBinding.providerId), modelId: 'composer' },
      effort: { controlId: 'effort', value: 'xhigh' }
    })
    expect(createdCursor.status).toBe('applied')
    expect(fake.effortOverrides.get(createdCursor.sessionId!)).toEqual({
      configId: 'reasoning_effort',
      value: 'xhigh',
      modelId: 'composer'
    })
  })

  it('reflects saved non-default permission_mode for idle local agents, preserves Claude resolvedModel iconModelId, rejects builtin null model default, projects live ACP and DSH gateway models, and batches agent list model lookups', async () => {
    seedModel('openai', 'gpt-5', 'GPT-5')
    seedModel('anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6')

    // Finding #4: idle Codex/Claude/Cursor Local agents reflect saved non-default permission_mode in agent.agents.get and agent.sessions.get.
    for (const { presetId, savedMode } of [
      { presetId: 'codex' as const, savedMode: 'bypassPermissions' as const },
      { presetId: 'claude' as const, savedMode: 'bypassPermissions' as const },
      { presetId: 'cursor' as const, savedMode: 'plan' as const }
    ]) {
      const agentId = `agent-perm-${presetId}`
      const permRuntime = agentService.createLocalRuntime({
        name: `Perm ${presetId}`,
        settings: { presetId, enabled: true, args: [], env: {} }
      })
      agentService.createAgentWithId(agentId, {
        name: `Perm ${presetId}`,
        type: 'local',
        model: null,
        configuration: { permission_mode: savedMode },
        localRuntime: { runtimeId: permRuntime.id, enabled: true }
      })
      const session = agentSessionService.create({
        agentId,
        name: `Perm Session ${presetId}`,
        workspace: { type: 'system' }
      })
      const { agent: detailNoSession } = await call('agent.agents.get', { agentId })
      expect(detailNoSession.permission.currentMode).toBe(savedMode)
      const matchedChoice = detailNoSession.permission.options.find((o) => o.mode === savedMode)
      expect(matchedChoice).toBeDefined()
      expect(detailNoSession.permission.currentValue).toBe(matchedChoice!.value)

      const { agent: detailWithIdleSession } = await call('agent.agents.get', { agentId, sessionId: session.id })
      expect(detailWithIdleSession.permission.currentMode).toBe(savedMode)
      expect(detailWithIdleSession.permission.currentValue).toBe(matchedChoice!.value)

      const { session: idleSession } = await call('agent.sessions.get', { sessionId: session.id })
      expect(idleSession.controls?.permissionMode).toBe(savedMode)
    }

    // Finding #7: Claude alias row preserves canonical resolvedModel in iconModelId.
    const claudeAgentId = 'agent-perm-claude'
    fake.listLocalAgentModels.mockResolvedValueOnce({
      models: [{ id: 'sonnet', name: 'Sonnet', resolvedModel: 'claude-sonnet-5' }]
    })
    const claudeModels = await call('agent.models.list', { agentId: claudeAgentId })
    expect(claudeModels.items.find((m) => m.modelId === 'sonnet')).toMatchObject({
      source: 'local-native',
      modelId: 'sonnet',
      iconModelId: 'claude-sonnet-5'
    })

    // Finding #8: built-in agent default model cannot be cleared with null in agent.agents.updateControls,
    // while built-in session override clearing and local agent default clearing remain supported.
    agentService.createAgentWithId('agent-builtin-req', {
      name: 'Builtin Req',
      type: 'claude-code',
      model: 'openai::gpt-5'
    })
    await expect(
      call('agent.agents.updateControls', { agentId: 'agent-builtin-req', model: null })
    ).rejects.toMatchObject({ data: { reason: 'CONFLICT' } })
    const builtinSession = agentSessionService.create({
      agentId: 'agent-builtin-req',
      name: 'Builtin Session',
      model: 'anthropic::claude-sonnet-4-6',
      workspace: { type: 'system' }
    })
    const clearedSessionModel = await call('agent.sessions.setModel', { sessionId: builtinSession.id, model: null })
    expect(clearedSessionModel.session.controls?.modelOverride).toBe(false)
    const clearedLocalDefault = await call('agent.agents.updateControls', { agentId: 'agent-perm-codex', model: null })
    expect(clearedLocalDefault.agent.modelDefaultKind).toBe('native-default')

    // Finding #6: connected ACP session projects active live runtime model even when an older native override is persisted.
    const liveAcpRuntime = agentService.createLocalRuntime({
      name: 'Live ACP',
      settings: { presetId: 'opencode', enabled: true, args: [], env: {} }
    })
    agentService.createAgentWithId('agent-live-acp', {
      name: 'Live ACP',
      type: 'local',
      model: null,
      localRuntime: { runtimeId: liveAcpRuntime.id, enabled: true }
    })
    const acpBinding = agentProviderService.getBinding('agent-live-acp')!
    const liveAcpSession = agentSessionService.create({
      agentId: 'agent-live-acp',
      name: 'Live ACP Session',
      workspace: { type: 'system' }
    })
    agentSessionService.updateLocalModel(liveAcpSession.id, { kind: 'native', modelId: 'old-override-model' })
    fake.localViews.set(liveAcpSession.id, {
      providerId: acpBinding.providerId,
      presetId: 'opencode',
      info: {
        models: [
          { id: 'old-override-model', name: 'Old Override' },
          { id: 'desktop-live-model', name: 'Desktop Live' }
        ],
        activeModel: { id: 'desktop-live-model', name: 'Desktop Live' },
        modelSelection: 'selectable',
        images: true,
        resume: true
      }
    })
    const { session: projectedLiveAcp } = await call('agent.sessions.get', { sessionId: liveAcpSession.id })
    expect(projectedLiveAcp.controls?.model).toMatchObject({
      providerId: localNativeProviderId(acpBinding.providerId),
      modelId: 'desktop-live-model',
      name: 'Desktop Live'
    })

    // Finding #9: managed DeepSeek Harness live activeModel gateway routing alias projects Cherry Gateway identity.
    const dshRuntime = agentService.createLocalRuntime({
      name: 'DeepSeek Harness',
      settings: { presetId: 'deepseek-harness', enabled: true, args: [], env: {} }
    })
    agentService.createAgentWithId('agent-dsh', {
      name: 'DeepSeek Harness',
      type: 'local',
      model: null,
      localRuntime: {
        runtimeId: dshRuntime.id,
        enabled: true,
        sourceModelViaGateway: true,
        sourceModelId: 'openai::gpt-5'
      }
    })
    const dshBinding = agentProviderService.getBinding('agent-dsh')!
    const dshSession = agentSessionService.create({
      agentId: 'agent-dsh',
      name: 'DSH Session',
      workspace: { type: 'system' }
    })
    fake.localViews.set(dshSession.id, {
      providerId: dshBinding.providerId,
      presetId: 'deepseek-harness',
      info: {
        models: [],
        activeModel: { id: JSON.stringify([DEEPSEEK_HARNESS_GATEWAY_ROUTE, 'openai:gpt-5']) },
        images: true,
        resume: true
      }
    })
    const { session: projectedDsh } = await call('agent.sessions.get', { sessionId: dshSession.id })
    expect(projectedDsh.controls?.model).toMatchObject({
      source: 'cherry',
      providerId: 'openai',
      modelId: 'gpt-5',
      name: 'GPT-5'
    })

    // Finding #11: agent.agents.list batch-resolves configured models via findByIdsTx instead of per-agent findByIdTx.
    const findByIdSpy = vi.spyOn(modelService, 'findByIdTx')
    const findByIdsSpy = vi.spyOn(modelService, 'findByIdsTx')
    try {
      const listed = await call('agent.agents.list', {})
      expect(listed.items.find((a) => a.agentId === 'agent-builtin-req')?.model?.modelId).toBe('gpt-5')
      expect(listed.items.find((a) => a.agentId === 'agent-dsh')?.model).toMatchObject({
        source: 'cherry',
        providerId: 'openai',
        modelId: 'gpt-5'
      })
      expect(findByIdSpy).not.toHaveBeenCalled()
      expect(findByIdsSpy).toHaveBeenCalledTimes(1)
    } finally {
      findByIdSpy.mockRestore()
      findByIdsSpy.mockRestore()
    }
  })

  it('compacts oversized configOptions to keep session.controls within the 16 KiB event batch budget', async () => {
    const bigOptsRuntime = agentService.createLocalRuntime({
      name: 'Big Options',
      settings: { presetId: 'codex', enabled: true, args: [], env: {} }
    })
    agentService.createAgentWithId('agent-big-opts', {
      name: 'Big Options',
      type: 'local',
      model: null,
      localRuntime: { runtimeId: bigOptsRuntime.id, enabled: true }
    })
    const binding = agentProviderService.getBinding('agent-big-opts')!
    const session = agentSessionService.create({
      agentId: 'agent-big-opts',
      name: 'Chat',
      workspace: { type: 'system' }
    })

    const hugeOptions: NonNullable<LocalAgentSessionInfo['configOptions']> = Array.from({ length: 16 }, (_, idx) => ({
      id: `opt-${idx}`,
      name: `Option ${idx} `.repeat(10),
      description: 'D'.repeat(400),
      type: 'select' as const,
      currentValue: 'v-0',
      options: Array.from({ length: 20 }, (__, j) => ({
        value: `v-${j}`,
        name: `Choice ${j} `.repeat(8),
        description: 'C'.repeat(400)
      }))
    }))

    fake.localViews.set(session.id, {
      providerId: binding.providerId,
      presetId: 'codex',
      info: {
        models: [],
        images: false,
        resume: true,
        configOptions: hugeOptions
      }
    })

    const { session: projected } = await call('agent.sessions.get', { sessionId: session.id })
    expect(projected.controls).toBeDefined()
    expect(Buffer.byteLength(JSON.stringify(projected.controls), 'utf8')).toBeLessThanOrEqual(6_144)
    expect(projected.controls?.configOptionsTruncated).toBe(true)
  })
})
