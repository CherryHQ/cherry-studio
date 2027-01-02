import { mockBuiltinPlugins } from '@test-helpers/builtinPlugins'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { REASONING_FORMAT_PROFILES } from '@cherrystudio/provider-registry'
import { CHERRY_CLOUD_MODEL_GROUP, CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { ENDPOINT_TYPE, type EndpointType, type Model, MODEL_CAPABILITY } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { computeLanguageCost } from '@shared/utils/usagePricing'

const mocks = vi.hoisted(() => ({
  getSessionById: vi.fn(),
  getAgent: vi.fn(),
  getProviderByProviderId: vi.fn(),
  getModelByKey: vi.fn(),
  resolveApiKey: vi.fn(),
  getApiKeysForRuntime: vi.fn(),
  getLastRuntimeResumeToken: vi.fn(),
  resolveEffectiveEndpoint: vi.fn(),
  buildSessionSettings: vi.fn(),
  buildClaudeSkillScope: vi.fn(),
  findChannelBySessionId: vi.fn(),
  findMcpServerByIdOrName: vi.fn(),
  getMcpInstructions: vi.fn(),
  hostedMountKey: vi.fn(),
  preferenceGet: vi.fn(),
  apiGatewayEnsureInternal: vi.fn(),
  apiGatewayStart: vi.fn(),
  apiGatewayGetAgentSessionUsageHeaders: vi.fn(),
  internalGateway: { baseUrl: 'http://127.0.0.1:23333', apiKey: 'gateway-key' },
  resolveReasoningProfile: vi.fn(),
  getAppLanguage: vi.fn(),
  getProxyEnvironment: vi.fn(),
  getClaudeCodeLoginShellEnvironment: vi.fn(),
  getTurnTrustedNotifyChannels: vi.fn(),
  isRunSession: vi.fn()
}))

vi.mock('@data/services/AgentSessionService', () => ({
  agentSessionService: { getById: mocks.getSessionById }
}))

vi.mock('@data/services/AgentTaskRunService', () => ({
  agentTaskRunService: { isRunSession: mocks.isRunSession }
}))

vi.mock('@data/services/AgentService', () => ({
  agentService: { getAgent: mocks.getAgent }
}))

vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: mocks.getProviderByProviderId,
    resolveApiKey: mocks.resolveApiKey,
    getApiKeysForRuntime: mocks.getApiKeysForRuntime
  }
}))

vi.mock('@data/services/ModelService', () => ({
  modelService: { getByKey: mocks.getModelByKey }
}))

vi.mock('@data/services/AgentSessionMessageService', () => ({
  agentSessionMessageService: { getLastRuntimeResumeToken: mocks.getLastRuntimeResumeToken }
}))

vi.mock('@data/services/ProviderRegistryService', () => ({
  providerRegistryService: {
    resolveReasoningProfile: mocks.resolveReasoningProfile
  }
}))

vi.mock('@data/services/McpServerService', () => ({
  mcpServerService: { findByIdOrName: mocks.findMcpServerByIdOrName }
}))

vi.mock('@data/services/AgentChannelService', () => ({
  agentChannelService: { findBySessionId: mocks.findChannelBySessionId }
}))

vi.mock('@application', () => ({
  application: {
    get: vi.fn((name: string) => {
      if (name === 'ApiGatewayService') {
        return {
          ensureInternalGateway: mocks.apiGatewayEnsureInternal,
          getInternalGatewayOrigin: () => mocks.internalGateway.baseUrl,
          start: mocks.apiGatewayStart,
          getAgentSessionUsageHeaders: mocks.apiGatewayGetAgentSessionUsageHeaders
        }
      }
      if (name === 'PreferenceService') {
        return { get: mocks.preferenceGet }
      }
      if (name === 'AgentSessionRuntimeService') {
        return { getTurnTrustedNotifyChannels: mocks.getTurnTrustedNotifyChannels }
      }
      if (name === 'PluginRegistryService') {
        return { getHostedMcpServer: () => ({ mountKey: mocks.hostedMountKey }) }
      }
      if (name === 'McpRuntimeService') {
        return { getConnectedServerInstructions: mocks.getMcpInstructions }
      }
      throw new Error(`Unexpected application.get(${name})`)
    })
  }
}))

vi.mock('@main/i18n', () => ({
  getAppLanguage: mocks.getAppLanguage
}))

vi.mock('@main/services/proxy/proxyEnv', () => ({
  CHERRY_NODE_PROXY_BYPASS_RULES_ENV: 'CHERRY_STUDIO_NODE_PROXY_BYPASS_RULES',
  CHERRY_NODE_PROXY_RULES_ENV: 'CHERRY_STUDIO_NODE_PROXY_RULES',
  getProxyEnvironment: mocks.getProxyEnvironment
}))

vi.mock('../../../provider/endpoint', () => ({
  resolveEffectiveEndpoint: mocks.resolveEffectiveEndpoint
}))

vi.mock('../settingsBuilder', () => ({
  buildClaudeCodeSessionSettings: mocks.buildSessionSettings,
  buildClaudeSkillScope: mocks.buildClaudeSkillScope,
  getClaudeCodeLoginShellEnvironment: mocks.getClaudeCodeLoginShellEnvironment
}))

const {
  buildClaudeCodeQueryRequestForAgentSession,
  buildClaudeCodeWarmQueryRequestForAgentSession,
  deriveConnectionConfig
} = await import('../agentSessionWarmup')
const { TASK_RUN_RESULT_JSON_SCHEMA } = await import('@main/ai/agents/taskRunResult')

function resolveTestEffectiveEndpoint(provider: Provider, model: Model, preferredEndpointType?: EndpointType) {
  const preferred =
    preferredEndpointType &&
    model.endpointTypes?.includes(preferredEndpointType) &&
    provider.endpointConfigs?.[preferredEndpointType]?.baseUrl
      ? preferredEndpointType
      : undefined
  const endpointType =
    preferred ??
    model.endpointTypes?.[0] ??
    provider.defaultChatEndpoint ??
    (provider.endpointConfigs?.[ENDPOINT_TYPE.ANTHROPIC_MESSAGES] ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES : undefined)
  return {
    endpointType,
    baseUrl: (endpointType && provider.endpointConfigs?.[endpointType]?.baseUrl) || 'https://api.example.com'
  }
}

describe('buildClaudeCodeQueryRequestForAgentSession resume-token precedence', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resolveReasoningProfile.mockReturnValue({
      format: 'anthropic',
      wire: REASONING_FORMAT_PROFILES.anthropic.wire
    })
    mocks.getSessionById.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      workspace: { type: 'user', path: '/workspace/project' }
    })
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'provider-1::model-1' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example.com' } }
    })
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'claude-sonnet', contextWindow: 128_000 })
    mocks.resolveEffectiveEndpoint.mockImplementation(resolveTestEffectiveEndpoint)
    mocks.resolveApiKey.mockReturnValue({
      value: 'api-key',
      apiKeySelection: { attribution: 'explicit', id: 'key-a', masked: 'api-****-key' }
    })
    mocks.getApiKeysForRuntime.mockReturnValue([{ key: 'api-key', isEnabled: true }])
    mocks.buildClaudeSkillScope.mockResolvedValue({ skills: [], skillRoots: [] })
    mocks.findChannelBySessionId.mockReturnValue(null)
    mocks.findMcpServerByIdOrName.mockReturnValue(undefined)
    mocks.preferenceGet.mockReturnValue(undefined)
    mocks.internalGateway = { baseUrl: 'http://127.0.0.1:23333', apiKey: 'gateway-key' }
    mocks.apiGatewayEnsureInternal.mockImplementation(async () => ({ ...mocks.internalGateway }))
    mocks.apiGatewayStart.mockResolvedValue(undefined)
    mocks.apiGatewayGetAgentSessionUsageHeaders.mockReturnValue({ 'x-cherry-agent-session-id': 'session-1' })
    mocks.getProxyEnvironment.mockReturnValue({})
    mocks.getClaudeCodeLoginShellEnvironment.mockResolvedValue({})
    // settingsBuilder receives `lastAgentSessionId` and reflects it as `resume`;
    // mirror that so the builder's own precedence is what the test exercises.
    mocks.buildSessionSettings.mockImplementation(async (_session, _provider, options) => ({
      ...options.thinkingOptions,
      env: {},
      ...(options?.lastAgentSessionId ? { resume: options.lastAgentSessionId } : {})
    }))
  })

  it('uses the explicit effectiveResume token and ignores the persisted one', async () => {
    mocks.getLastRuntimeResumeToken.mockReturnValue('persisted-token')

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', 'explicit-token')

    expect(request?.options.resume).toBe('explicit-token')
    expect(mocks.getLastRuntimeResumeToken).not.toHaveBeenCalled()
  })

  it('builds a channel session in the mode stored on the channel, not the one of its Agent', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      configuration: { permission_mode: 'bypassPermissions' }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      null,
      undefined,
      'default',
      false,
      [],
      'standard',
      true,
      'default'
    )

    expect(mocks.buildSessionSettings.mock.lastCall?.[3]).toMatchObject({
      configuration: { permission_mode: 'default' }
    })
    expect(request?.connectionConfig?.live.toolPolicy.permissionMode).toBe('default')
  })

  it('falls back to the persisted resume token when no explicit token is given', async () => {
    mocks.getLastRuntimeResumeToken.mockReturnValue('persisted-token')

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.options.resume).toBe('persisted-token')
    expect(mocks.getLastRuntimeResumeToken).toHaveBeenCalledWith('session-1')
  })

  it('leaves resume undefined when neither an explicit nor a persisted token exists', async () => {
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.options.resume).toBeUndefined()
    expect(mocks.getLastRuntimeResumeToken).toHaveBeenCalledWith('session-1')
  })

  it('passes the per-turn knowledge selection into settings and the warm signature', async () => {
    const request = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      undefined,
      'default',
      false,
      ['kb-selected']
    )

    expect(request?.knowledgeBaseIds).toEqual(['kb-selected'])
  })

  it('keeps main service-tier argument position and fingerprints source-chat identity independently', async () => {
    const context = '[channel-context] channel=feishu chat_id=oc_123 chat_type=group'
    const request = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      undefined,
      'default',
      false,
      ['kb-selected'],
      'standard',
      context
    )
    expect(mocks.buildSessionSettings).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ knowledgeBaseIds: ['kb-selected'], channelContext: context }),
      expect.anything()
    )
    const same = await deriveConnectionConfig(
      'session-1',
      undefined,
      'default',
      false,
      ['kb-selected'],
      'standard',
      context
    )
    const other = await deriveConnectionConfig(
      'session-1',
      undefined,
      'default',
      false,
      ['kb-selected'],
      'standard',
      context.replace('oc_123', 'oc_other')
    )
    const absent = await deriveConnectionConfig('session-1', undefined, 'default', false, ['kb-selected'], 'standard')
    if (!request || !same.ok || !other.ok || !absent.ok) throw new Error('expected routable context configurations')
    expect(request.connectionConfig.rebuildSignature).toBe(same.config.rebuildSignature)
    expect(other.config.rebuildSignature).not.toBe(same.config.rebuildSignature)
    expect(absent.config.rebuildSignature).not.toBe(same.config.rebuildSignature)
  })

  it('opts interactive cold and warm queries into native prediction and disables headless generation', async () => {
    mocks.preferenceGet.mockImplementation((key) => (key === 'agent.input.suggestions.enabled' ? true : undefined))
    expect((await buildClaudeCodeQueryRequestForAgentSession('session-1'))?.options.promptSuggestions).toBe(true)
    expect((await buildClaudeCodeWarmQueryRequestForAgentSession('session-1'))?.options.promptSuggestions).toBe(true)
    expect(
      (
        await buildClaudeCodeQueryRequestForAgentSession(
          'session-1',
          undefined,
          undefined,
          'default',
          false,
          [],
          'standard',
          undefined,
          true
        )
      )?.options.promptSuggestions
    ).toBe(false)
    mocks.preferenceGet.mockImplementation((key) => (key === 'agent.input.suggestions.enabled' ? false : undefined))
    expect((await buildClaudeCodeWarmQueryRequestForAgentSession('session-1'))?.options.promptSuggestions).toBe(false)
  })

  // AC6: a task run session ends with a schema-checked result; other sessions keep free text.
  it('enforces the task run result schema on cold and warm queries of a run session only', async () => {
    mocks.isRunSession.mockReturnValue(false)
    expect((await buildClaudeCodeQueryRequestForAgentSession('session-1'))?.options.outputFormat).toBeUndefined()
    const before = await deriveConnectionConfig('session-1')

    mocks.isRunSession.mockReturnValue(true)
    for (const request of [
      await buildClaudeCodeQueryRequestForAgentSession('session-1'),
      await buildClaudeCodeWarmQueryRequestForAgentSession('session-1')
    ]) {
      expect(request?.options.outputFormat).toEqual({ type: 'json_schema', schema: TASK_RUN_RESULT_JSON_SCHEMA })
    }
    const after = await deriveConnectionConfig('session-1')
    if (!before.ok || !after.ok) throw new Error('expected connection configs')
    expect(after.config.rebuildSignature).not.toBe(before.config.rebuildSignature)
    expect(mocks.isRunSession).toHaveBeenCalledWith('session-1')
  })

  it('passes the connection rebuild signature into the warm query request', async () => {
    const warmRequest = await buildClaudeCodeWarmQueryRequestForAgentSession('session-1')
    const current = await deriveConnectionConfig('session-1')

    if (!warmRequest || !current.ok) throw new Error('expected warm request and current config')
    expect(warmRequest.connectionRebuildSignature).toBe(current.config.rebuildSignature)
  })

  it.each([
    ['official Claude via gateway', 'https://api.anthropic.com', 'claude-sonnet-4-5', false, true],
    ['official non-Claude via gateway', 'https://api.anthropic.com', 'kimi-k2', false, false],
    ['compat Claude', 'https://api.moonshot.ai', 'claude-sonnet-4-5', false, false],
    ['compat non-Claude via gateway', 'https://api.moonshot.cn/anthropic', 'kimi-k3.1-pro', false, false],
    ['gateway with empty baseUrl', '', 'claude-sonnet-4-5', false, false],
    ['login Kimi', '', 'kimi-k2', true, false],
    ['login Claude', '', 'claude-sonnet-4-5', true, true]
  ])('resolves document support for %s', async (_label, baseUrl, apiModelId, external, expected) => {
    mocks.getProviderByProviderId.mockReturnValue(
      external
        ? { id: 'provider-1', authMethods: ['external-cli'] }
        : { id: 'provider-1', endpointConfigs: { 'anthropic-messages': { baseUrl } } }
    )
    if (!external && !baseUrl) {
      mocks.resolveEffectiveEndpoint.mockImplementation(() => ({
        endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
        baseUrl: ''
      }))
    }
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId })
    const warm = await buildClaudeCodeWarmQueryRequestForAgentSession('session-1')
    const derived = await deriveConnectionConfig('session-1')
    expect(mocks.buildSessionSettings).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ supportsDocuments: expected }),
      expect.anything()
    )
    if (!warm || !derived.ok) throw new Error('expected route')
    expect(warm.connectionRebuildSignature).toBe(derived.config.rebuildSignature)
  })

  it('denies document support when official Anthropic gateway uses only openai-chat-completions', async () => {
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.anthropic.com' } }
    })
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'claude-sonnet-4-5' })
    await buildClaudeCodeQueryRequestForAgentSession('session-1')
    expect(mocks.buildSessionSettings).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ supportsDocuments: false }),
      expect.anything()
    )
  })

  it.each(['unresolved', 'kimi'])('denies document support for a %s secondary model', async (secondary) => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'provider-1::model-1', planModel: 'provider-1::secondary' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      authMethods: ['external-cli']
    })
    mocks.getModelByKey.mockImplementation((_provider: string, id: string) =>
      id === 'model-1'
        ? { id, apiModelId: 'claude-sonnet-4-5' }
        : secondary === 'unresolved'
          ? undefined
          : { id, apiModelId: 'kimi-k2' }
    )
    await buildClaudeCodeQueryRequestForAgentSession('session-1')
    expect(mocks.buildSessionSettings).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ supportsDocuments: false }),
      expect.anything()
    )
  })

  it('allows document support on a gateway when a cross-provider secondary also uses official Anthropic Claude', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'provider-1::model-1', planModel: 'other::model-2' })
    mocks.getProviderByProviderId.mockImplementation((id: string) => ({
      id,
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } }
    }))
    mocks.getModelByKey.mockImplementation((_provider: string, id: string) => ({ id, apiModelId: 'claude-sonnet-4-5' }))
    await buildClaudeCodeQueryRequestForAgentSession('session-1')
    expect(mocks.buildSessionSettings).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ supportsDocuments: true }),
      expect.anything()
    )
  })

  it.each([
    [
      'compat planModel host with Claude',
      { planModel: 'other::model-2' },
      'https://api.moonshot.ai',
      'claude-sonnet-4-5',
      false
    ],
    [
      'official planModel host with non-Claude',
      { planModel: 'other::model-2' },
      'https://api.anthropic.com',
      'kimi-k2',
      false
    ],
    ['unresolved planModel', { planModel: 'other::model-2' }, 'https://api.anthropic.com', undefined, true],
    [
      'compat smallModel host with Claude',
      { smallModel: 'other::model-2' },
      'https://api.moonshot.ai',
      'claude-sonnet-4-5',
      false
    ]
  ])(
    'denies document support on a gateway with %s',
    async (_label, slots, secondaryBaseUrl, secondaryApiModelId, unresolved) => {
      mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'provider-1::model-1', ...slots })
      mocks.getProviderByProviderId.mockImplementation((id: string) => ({
        id,
        endpointConfigs: {
          'anthropic-messages': { baseUrl: id === 'provider-1' ? 'https://api.anthropic.com' : secondaryBaseUrl }
        }
      }))
      mocks.getModelByKey.mockImplementation((_provider: string, id: string) =>
        id === 'model-1'
          ? { id, apiModelId: 'claude-sonnet-4-5' }
          : unresolved
            ? undefined
            : { id, apiModelId: secondaryApiModelId }
      )
      await buildClaudeCodeQueryRequestForAgentSession('session-1')
      expect(mocks.buildSessionSettings).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ supportsDocuments: false }),
        expect.anything()
      )
    }
  )

  it('changes gateway route signature and document support when an unresolved Claude secondary becomes recognized', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      planModel: 'provider-1::claude-sonnet-4-5'
    })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } }
    })
    let resolved = false
    mocks.getModelByKey.mockImplementation((_provider: string, id: string) =>
      id === 'model-1' ? { id, apiModelId: 'claude-sonnet-4-5' } : resolved ? { id, apiModelId: id } : undefined
    )

    const before = await deriveConnectionConfig('session-1')
    await buildClaudeCodeQueryRequestForAgentSession('session-1')
    expect(mocks.buildSessionSettings).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ supportsDocuments: false }),
      expect.anything()
    )

    resolved = true
    const after = await deriveConnectionConfig('session-1')
    await buildClaudeCodeQueryRequestForAgentSession('session-1')
    expect(mocks.buildSessionSettings).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ supportsDocuments: true }),
      expect.anything()
    )

    if (!before.ok || !after.ok) throw new Error('expected routes')
    expect(before.config.rebuildFactFingerprints.route).not.toBe(after.config.rebuildFactFingerprints.route)
    expect(before.config.rebuildSignature).not.toBe(after.config.rebuildSignature)
  })

  it('uses the captured connection model for document support after the agent model changes', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'provider-1::kimi' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      authMethods: ['external-cli']
    })
    mocks.getModelByKey.mockImplementation((_provider: string, id: string) => ({
      id,
      apiModelId: id === 'captured' ? 'claude-sonnet-4-5' : 'kimi-k2'
    }))
    await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, 'provider-1::captured')
    expect(mocks.buildSessionSettings).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ supportsDocuments: true }),
      expect.anything()
    )
  })

  it('changes route signature when an unresolved Claude secondary becomes recognized', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      planModel: 'provider-1::claude-sonnet-4-5'
    })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      authMethods: ['external-cli']
    })
    let resolved = false
    mocks.getModelByKey.mockImplementation((_provider: string, id: string) =>
      id === 'model-1' ? { id, apiModelId: 'claude-sonnet-4-5' } : resolved ? { id, apiModelId: id } : undefined
    )
    const before = await deriveConnectionConfig('session-1')
    resolved = true
    const after = await deriveConnectionConfig('session-1')
    if (!before.ok || !after.ok) throw new Error('expected routes')
    expect(before.config.rebuildFactFingerprints.route).not.toBe(after.config.rebuildFactFingerprints.route)
  })

  it('prewarms the agent default model when the session carries an override', async () => {
    mocks.getSessionById.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'provider-1::model-2',
      workspace: { type: 'user', path: '/workspace/project' }
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      planModel: 'provider-1::model-plan',
      smallModel: 'provider-1::model-small'
    })
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: modelId,
      contextWindow: 128_000
    }))

    const warmRequest = await buildClaudeCodeWarmQueryRequestForAgentSession('session-1')
    const agentDefaultRequest = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      'provider-1::model-1',
      'default',
      false,
      [],
      'standard',
      undefined,
      false
    )
    const overrideRequest = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(warmRequest?.connectionRebuildSignature).toBe(agentDefaultRequest?.connectionConfig.rebuildSignature)
    expect(overrideRequest?.connectionConfig.rebuildSignature).not.toBe(
      agentDefaultRequest?.connectionConfig.rebuildSignature
    )
  })

  it('pins the rebuild baseline to the context window used to materialize settings', async () => {
    const model = { id: 'model-1', apiModelId: 'claude-sonnet', contextWindow: 128_000 }
    mocks.getModelByKey.mockReturnValue(model)
    mocks.buildSessionSettings.mockImplementationOnce(async (_session, _provider, options) => {
      expect(options).toEqual(expect.objectContaining({ contextWindow: 128_000 }))
      model.contextWindow = 1_000_000
      return { env: {} }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    model.contextWindow = 128_000
    const current = await deriveConnectionConfig('session-1')
    if (!request || !current.ok) throw new Error('expected materialized request and current config')

    expect(request.connectionConfig.rebuildSignature).toBe(current.config.rebuildSignature)
    expect(request.connectionConfig.rebuildFactFingerprints.contextWindow).toBe(
      current.config.rebuildFactFingerprints.contextWindow
    )
  })

  it('captures the proxy fingerprint from the environment that materializes settings', async () => {
    mocks.getProxyEnvironment.mockReturnValue({ HTTP_PROXY: 'http://proxy-new.example.com:8080' })
    mocks.buildSessionSettings.mockResolvedValueOnce({
      env: { HTTP_PROXY: 'http://proxy-old.example.com:8080' }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    const current = await deriveConnectionConfig('session-1')

    if (!request || !current.ok) throw new Error('expected materialized request and current config')
    expect(request.connectionConfig.rebuildFactFingerprints.proxyEnvironment).not.toBe(
      current.config.rebuildFactFingerprints.proxyEnvironment
    )
  })

  it('uses the Agent static binding instead of the per-turn selection', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      knowledgeBaseIds: ['kb-bound']
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      undefined,
      'default',
      false,
      ['kb-selected']
    )

    expect(request?.knowledgeBaseIds).toEqual(['kb-bound'])
  })

  it('routes with the connection-scoped model override instead of the agent latest model', async () => {
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))

    // A live turn's connection pins the model captured at turn creation; the agent may have been
    // edited to a different model since (here: agent.model is still provider-1::model-1).
    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, 'provider-1::model-2')

    expect(request?.sdkModelId).toBe('provider-1:model-2-api')
    // The whole route follows the override — the unset plan/small defaults must pin to the captured
    // model too, not fall back to the agent's latest `provider-1::model-1`.
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_MODEL: 'provider-1:model-2-api',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'provider-1:model-2-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:model-2-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:model-2-api'
    })
  })

  it('defaults the gateway sub-agent to the captured connection model instead of the agent latest model', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'openai::gpt-main' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'openai',
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://openai.example.com' } }
    })
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, 'openai::gpt-captured')

    for (const env of [request?.settings.env, request?.options.env]) {
      expect(env).toMatchObject({
        ANTHROPIC_MODEL: 'openai:gpt-captured-api',
        CLAUDE_CODE_SUBAGENT_MODEL: 'openai:gpt-captured-api'
      })
    }
  })

  // Catches the provider key, which joins env only here, reaching a contained command that runs without a card.
  it('unsets the final env for sandboxed commands except the allowlist', async () => {
    mocks.buildSessionSettings.mockResolvedValue({
      env: { PATH: '/usr/bin', HOME: '/home/user', GITHUB_TOKEN: 'token' },
      sandbox: { enabled: true }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.settings.env).toMatchObject({ ANTHROPIC_API_KEY: 'gateway-key', GITHUB_TOKEN: 'token' })
    const denied = request?.settings.sandbox?.credentials?.envVars?.map(({ name, mode }) => `${name}:${mode}`)
    expect(denied).toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY:deny', 'GITHUB_TOKEN:deny']))
    expect(denied).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(PATH|HOME):/)]))
  })

  it('forces ENABLE_TOOL_SEARCH=false when the connection model rejects dynamically-loaded tools', async () => {
    // Kimi non-K3 rejects dynamic tool declarations; explicit false prevents the CLI default
    // from enabling search when the variable is absent.
    mocks.buildSessionSettings.mockResolvedValue({ env: { ENABLE_TOOL_SEARCH: 'auto' } })
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'kimi-for-coding', contextWindow: 262_144 })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.settings.env).toMatchObject({ ENABLE_TOOL_SEARCH: 'false' })
  })

  it('keeps ENABLE_TOOL_SEARCH for models that accept dynamically-loaded tools', async () => {
    mocks.buildSessionSettings.mockResolvedValue({ env: { ENABLE_TOOL_SEARCH: 'auto' } })
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'kimi-k3', contextWindow: 262_144 })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.settings.env).toMatchObject({ ENABLE_TOOL_SEARCH: 'auto' })
  })

  it('gates ToolSearch on the per-turn connection model, not the agent model', async () => {
    // agent.model is Claude, but this turn's connection was captured on kimi-for-coding — the
    // toggle must follow the connection model (the one that actually receives the declarations).
    mocks.buildSessionSettings.mockResolvedValue({ env: { ENABLE_TOOL_SEARCH: 'auto' } })
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: modelId === 'model-2' ? 'kimi-for-coding' : 'claude-sonnet',
      contextWindow: 262_144
    }))

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, 'provider-1::model-2')

    expect(request?.settings.env).toMatchObject({ ANTHROPIC_MODEL: 'provider-1:kimi-for-coding' })
    expect(request?.settings.env).toMatchObject({ ENABLE_TOOL_SEARCH: 'false' })
  })

  it('preserves an explicit ENABLE_TOOL_SEARCH=false through model routing', async () => {
    // Explicit off is the user-side remedy when deferral breaks; routing must not delete it
    // back to the CLI enabled default (absent) on incompatible models (#26728).
    mocks.buildSessionSettings.mockResolvedValue({
      env: { ENABLE_TOOL_SEARCH: 'false' },
      disallowedTools: []
    })
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'kimi-for-coding', contextWindow: 262_144 })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.settings.env).toMatchObject({ ENABLE_TOOL_SEARCH: 'false' })
  })

  describe('ToolSearch effective model slots', () => {
    beforeEach(() => {
      mocks.buildSessionSettings.mockResolvedValue({ env: { ENABLE_TOOL_SEARCH: 'auto' } })
      mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
        id: modelId,
        apiModelId: modelId === 'model-1' ? 'claude-sonnet-4-5' : 'kimi-for-coding',
        contextWindow: 128_000
      }))
    })

    it('disables ToolSearch for an incompatible effective small model on the same-provider gateway route', async () => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'provider-1::model-1',
        smallModel: 'provider-1::model-2'
      })

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

      expect(request).toBeDefined()
      if (!request) throw new Error('expected request')
      for (const env of [request.settings.env, request.options.env]) {
        expect(env).toMatchObject({
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
          ANTHROPIC_MODEL: 'provider-1:claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:kimi-for-coding'
        })
        expect(env).toHaveProperty('ENABLE_TOOL_SEARCH', 'false')
        expect(env).toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL', 'provider-1:claude-sonnet-4-5')
      }
    })

    it('disables ToolSearch for an incompatible effective plan model on the same-provider gateway route', async () => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'provider-1::model-1',
        planModel: 'provider-1::model-2'
      })

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

      expect(request).toBeDefined()
      if (!request) throw new Error('expected request')
      for (const env of [request.settings.env, request.options.env]) {
        expect(env).toMatchObject({
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
          ANTHROPIC_MODEL: 'provider-1:claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:kimi-for-coding',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:claude-sonnet-4-5'
        })
        expect(env).toHaveProperty('ENABLE_TOOL_SEARCH', 'false')
        expect(env).toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL', 'provider-1:claude-sonnet-4-5')
      }
    })

    it('keeps ToolSearch when all effective slots are compatible', async () => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'provider-1::model-1',
        planModel: 'provider-1::model-2',
        smallModel: 'provider-1::model-3'
      })
      mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
        id: modelId,
        apiModelId: modelId === 'model-1' ? 'claude-sonnet-4-5' : modelId === 'model-2' ? 'kimi-k3' : 'gpt-5',
        contextWindow: 128_000
      }))

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

      expect(request).toBeDefined()
      if (!request) throw new Error('expected request')
      for (const env of [request.settings.env, request.options.env]) {
        expect(env).toMatchObject({
          ANTHROPIC_MODEL: 'provider-1:claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:kimi-k3',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:gpt-5',
          ENABLE_TOOL_SEARCH: 'auto'
        })
      }
    })

    it.each([undefined, null])(
      'keeps ToolSearch when unset plan and small slots fall back to primary',
      async (unset) => {
        mocks.getAgent.mockReturnValue({
          id: 'agent-1',
          model: 'provider-1::model-1',
          planModel: unset,
          smallModel: unset
        })

        const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

        expect(request).toBeDefined()
        if (!request) throw new Error('expected request')
        for (const env of [request.settings.env, request.options.env]) {
          expect(env).toMatchObject({
            ANTHROPIC_MODEL: 'provider-1:claude-sonnet-4-5',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'provider-1:claude-sonnet-4-5',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:claude-sonnet-4-5',
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:claude-sonnet-4-5',
            ENABLE_TOOL_SEARCH: 'auto'
          })
        }
      }
    )

    it('ignores incompatible off-provider slots pinned away by external-cli', async () => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'claude-code::model-1',
        planModel: 'provider-1::model-2',
        smallModel: 'provider-2::model-3'
      })
      mocks.getProviderByProviderId.mockImplementation((providerId: string) => ({
        id: providerId,
        ...(providerId === 'claude-code' ? { authMethods: ['external-cli'] } : {}),
        endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } }
      }))

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

      expect(request).toBeDefined()
      if (!request) throw new Error('expected request')
      expect(request.usageCapture).toMatchObject({
        owner: 'agent-sdk',
        credentialReceipt: { attribution: 'auth', method: 'external-cli' }
      })
      for (const env of [request.settings.env, request.options.env]) {
        expect(env).toMatchObject({
          ANTHROPIC_MODEL: 'claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-4-5',
          ENABLE_TOOL_SEARCH: 'auto'
        })
        expect(env).not.toHaveProperty('ANTHROPIC_BASE_URL')
        expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
      }
    })

    it('checks same-provider external-cli slots that remain effective', async () => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'claude-code::model-1',
        smallModel: 'claude-code::model-2'
      })
      mocks.getProviderByProviderId.mockReturnValue({
        id: 'claude-code',
        authMethods: ['external-cli'],
        endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } }
      })

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

      expect(request).toBeDefined()
      if (!request) throw new Error('expected request')
      expect(request.usageCapture).toMatchObject({
        owner: 'agent-sdk',
        credentialReceipt: { attribution: 'auth', method: 'external-cli' }
      })
      for (const env of [request.settings.env, request.options.env]) {
        expect(env).toMatchObject({
          ANTHROPIC_MODEL: 'claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'kimi-for-coding'
        })
        expect(env).toHaveProperty('ENABLE_TOOL_SEARCH', 'false')
        expect(env).not.toHaveProperty('ANTHROPIC_BASE_URL')
      }
    })

    it('disables ToolSearch for an incompatible gateway small slot despite the subagent default', async () => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'provider-1::model-1',
        smallModel: 'provider-2::model-2'
      })
      mocks.getProviderByProviderId.mockImplementation((providerId: string) => ({
        id: providerId,
        endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example.com' } }
      }))

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

      expect(request).toBeDefined()
      if (!request) throw new Error('expected request')
      for (const env of [request.settings.env, request.options.env]) {
        expect(env).toMatchObject({
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
          ANTHROPIC_MODEL: 'provider-1:claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-2:kimi-for-coding',
          CLAUDE_CODE_SUBAGENT_MODEL: 'provider-1:claude-sonnet-4-5'
        })
        expect(env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL_FORCE')
        expect(env).toHaveProperty('ENABLE_TOOL_SEARCH', 'false')
      }
    })

    it('keeps ToolSearch when a captured primary pins away incompatible edited slots', async () => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'provider-1::model-2',
        planModel: 'provider-1::model-2',
        smallModel: 'provider-1::model-3'
      })

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, 'provider-1::model-1')

      expect(request).toBeDefined()
      if (!request) throw new Error('expected request')
      for (const env of [request.settings.env, request.options.env]) {
        expect(env).toMatchObject({
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
          ANTHROPIC_MODEL: 'provider-1:claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'provider-1:claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:claude-sonnet-4-5',
          ENABLE_TOOL_SEARCH: 'auto'
        })
      }
    })

    it('keeps ToolSearch for an unknown local model in a gateway tier', async () => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'provider-1::model-1',
        smallModel: 'custom-local::model-2'
      })
      mocks.getProviderByProviderId.mockImplementation((providerId: string) => ({
        id: providerId,
        endpointConfigs: {
          'anthropic-messages': {
            baseUrl: providerId === 'custom-local' ? 'http://localhost:8000' : 'https://anthropic.example.com'
          }
        }
      }))
      mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
        id: modelId,
        apiModelId: modelId === 'model-1' ? 'claude-sonnet-4-5' : 'local-model-x',
        contextWindow: 128_000
      }))

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

      expect(request).toBeDefined()
      if (!request) throw new Error('expected request')
      for (const env of [request.settings.env, request.options.env]) {
        expect(env).toMatchObject({
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
          ANTHROPIC_MODEL: 'provider-1:claude-sonnet-4-5',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'custom-local:local-model-x',
          ENABLE_TOOL_SEARCH: 'auto'
        })
      }
    })
  })

  it('captures the baseline from the same agent snapshot that materializes the request', async () => {
    const materializedAgent = {
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { env_vars: { FOO: '1' } }
    }
    const editedAgent = {
      ...materializedAgent,
      configuration: { env_vars: { FOO: '2' } }
    }
    mocks.getAgent.mockReturnValue(materializedAgent)
    mocks.buildSessionSettings.mockImplementationOnce(async (_session, _provider, _options, agentSnapshot) => {
      expect(agentSnapshot).toBe(materializedAgent)
      // Simulate an agent edit while the async settings builder is still materializing the request.
      mocks.getAgent.mockReturnValue(editedAgent)
      return { env: agentSnapshot.configuration.env_vars, skills: [] }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    const current = await deriveConnectionConfig('session-1')

    expect(request?.settings.env?.FOO).toBe('1')
    expect(current.ok).toBe(true)
    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).not.toBe(current.config.rebuildSignature)
  })

  it('captures the channel binding that materializes the request and rebuilds after a later binding', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { builtin_role: 'assistant' }
    })
    mocks.buildSessionSettings.mockImplementationOnce(async (_session, _provider, options) => {
      expect(options?.linkedChannelSnapshot).toBeNull()
      // Simulate an external channel binding while settings are still being materialized.
      mocks.findChannelBySessionId.mockReturnValue({ id: 'channel-1', sessionId: 'session-1', agentId: 'agent-1' })
      return { env: {}, skills: [] }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    const current = await deriveConnectionConfig('session-1')

    expect(current.ok).toBe(true)
    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).not.toBe(current.config.rebuildSignature)
  })

  it('carries the turn notification authority into the prewarm request that keys warm reuse', async () => {
    const notificationContext = {
      sourceChannel: null,
      channels: [{ id: 'channel-1', type: 'telegram' }],
      allowAnyOwnedChannel: false
    } as const
    mocks.getTurnTrustedNotifyChannels.mockReturnValue(notificationContext.channels)

    const warmRequest = await buildClaudeCodeWarmQueryRequestForAgentSession('session-1')

    expect(warmRequest?.notificationContext).toEqual(notificationContext)
  })

  it('captures provider and model facts from the route materialized before a connect-time edit', async () => {
    const materializedProvider = {
      id: 'provider-1',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://old.example.com' } }
    }
    const editedProvider = {
      id: 'provider-1',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://new.example.com' } }
    }
    mocks.getProviderByProviderId.mockReturnValue(materializedProvider)
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'old-model' })
    mocks.resolveEffectiveEndpoint.mockImplementation((provider) => ({
      endpointType: ENDPOINT_TYPE.ANTHROPIC_MESSAGES,
      baseUrl: provider.endpointConfigs[ENDPOINT_TYPE.ANTHROPIC_MESSAGES].baseUrl
    }))
    mocks.buildSessionSettings.mockImplementationOnce(async () => {
      // Simulate provider/model edits while the async settings builder is still materializing.
      mocks.getProviderByProviderId.mockReturnValue(editedProvider)
      mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'new-model' })
      return { env: {}, skills: [] }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    const current = await deriveConnectionConfig('session-1')

    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_MODEL: 'provider-1:old-model'
    })
    expect(current.ok).toBe(true)
    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).not.toBe(current.config.rebuildSignature)
  })

  it('captures MCP definition facts from the snapshot materialized before a connect-time edit', async () => {
    const materializedServer = {
      id: 'mcp-1',
      name: 'server',
      type: 'stdio',
      command: 'npx old-server'
    }
    const editedServer = { ...materializedServer, command: 'npx new-server' }
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: ['mcp-1'],
      configuration: {}
    })
    mocks.findMcpServerByIdOrName.mockReturnValue(materializedServer)
    mocks.buildSessionSettings.mockImplementationOnce(async (_session, _provider, options) => {
      expect(options?.mcpServerSnapshots?.get('mcp-1')).toBe(materializedServer)
      // Simulate an MCP definition edit while the async settings builder is still materializing.
      mocks.findMcpServerByIdOrName.mockReturnValue(editedServer)
      return { env: {}, skills: [] }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    const current = await deriveConnectionConfig('session-1')

    expect(current.ok).toBe(true)
    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).not.toBe(current.config.rebuildSignature)
  })

  it('pins explicit plan/small to the captured primary for an overridden connection instead of the latest edited sub-models', async () => {
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    // The agent's primary is still provider-1::model-1, but plan/small were edited to point at another
    // provider in the same begin-turn-before-open-stream window that pinned the connection to model-2.
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      planModel: 'openai::gpt-plan',
      smallModel: 'other::small'
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, 'provider-1::model-2')

    // A later edit cannot move a captured turn onto different root or background models.
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_MODEL: 'provider-1:model-2-api',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'provider-1:model-2-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:model-2-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:model-2-api',
      ANTHROPIC_API_KEY: 'gateway-key'
    })
    expect(request?.usageCapture).toEqual({ owner: 'provider-calls' })
  })

  it('keeps configured plan/small aliases on an ordinary session model override (inv_f7cde0553102c364)', async () => {
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      planModel: 'provider-1::model-plan',
      smallModel: 'provider-1::model-small'
    })
    // The session carries its own model override: current session state, NOT
    // a stale captured turn - the configured Sonnet/Haiku aliases must survive
    // the switch (cherry-pr-review inv_f7cde0553102c364).
    mocks.getSessionById.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'provider-1::model-2',
      workspace: { type: 'user', path: '/workspace/project' }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_MODEL: 'provider-1:model-2-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:model-plan-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:model-small-api'
    })

    // A live turn captured on the CURRENT override is fresh too: the aliases
    // still apply rather than pinning to the primary.
    const liveRequest = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, 'provider-1::model-2')
    expect(liveRequest?.settings.env).toMatchObject({
      ANTHROPIC_MODEL: 'provider-1:model-2-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:model-plan-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:model-small-api'
    })

    // The connection-signature derivation agrees with query construction: no
    // spurious rebuild from the override alone.
    const current = await deriveConnectionConfig('session-1')
    expect(current.ok).toBe(true)
    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).toBe(current.config.rebuildSignature)
  })

  it('keeps configured aliases when a headless run supplies the agent default behind a session override (inv_2a46bb6139db6292)', async () => {
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      planModel: 'provider-1::model-plan',
      smallModel: 'provider-1::model-small'
    })
    // The interactive session carries its own override; a scheduled run
    // resolves against the agent default and supplies it as the connection
    // model. That capture is current for headless resolution, NOT a stale
    // interactive capture — the aliases must survive (cherry-pr-review
    // inv_2a46bb6139db6292#f1).
    mocks.getSessionById.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'provider-1::model-2',
      workspace: { type: 'user', path: '/workspace/project' }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      'provider-1::model-1',
      'default',
      false,
      [],
      'standard',
      undefined,
      true,
      undefined,
      true
    )
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_MODEL: 'provider-1:model-1-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:model-plan-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:model-small-api'
    })

    const current = await deriveConnectionConfig(
      'session-1',
      'provider-1::model-1',
      'default',
      false,
      [],
      'standard',
      undefined,
      true,
      undefined,
      true
    )
    expect(current.ok).toBe(true)
    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).toBe(current.config.rebuildSignature)
  })

  it('keeps the target Session primary and configured Plan/Small aliases for headless delivery', async () => {
    mocks.preferenceGet.mockImplementation((key) => (key === 'agent.input.suggestions.enabled' ? true : undefined))
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-X',
      planModel: 'provider-1::model-P',
      smallModel: 'provider-1::model-S'
    })
    mocks.getSessionById.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'provider-1::model-Y',
      workspace: { type: 'user', path: '/workspace/project' }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      'provider-1::model-Y',
      'default',
      false,
      [],
      'standard',
      undefined,
      true,
      undefined,
      false
    )
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_MODEL: 'provider-1:model-Y-api',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'provider-1:model-Y-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:model-P-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:model-S-api'
    })
    expect(request?.options.promptSuggestions).toBe(false)
    const current = await deriveConnectionConfig(
      'session-1',
      'provider-1::model-Y',
      'default',
      false,
      [],
      'standard',
      undefined,
      true,
      undefined,
      false
    )
    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).toBe(current.config.rebuildSignature)

    mocks.getSessionById.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'provider-1::model-X',
      workspace: { type: 'user', path: '/workspace/project' }
    })
    const stale = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      'provider-1::model-Y',
      'default',
      false,
      [],
      'standard',
      undefined,
      true,
      undefined,
      false
    )
    expect(stale?.settings.env).toMatchObject({
      ANTHROPIC_MODEL: 'provider-1:model-Y-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:model-Y-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:model-Y-api'
    })
    const staleConfig = await deriveConnectionConfig(
      'session-1',
      'provider-1::model-Y',
      'default',
      false,
      [],
      'standard',
      undefined,
      true,
      undefined,
      false
    )
    if (!stale || !staleConfig.ok) throw new Error('expected stale request and config')
    expect(stale.connectionConfig.rebuildSignature).toBe(staleConfig.config.rebuildSignature)
  })

  it('pins aliases to the captured default when an interactive turn captured it before a session switch (inv_d81d8d063f588b6a)', async () => {
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      planModel: 'provider-1::model-plan',
      smallModel: 'provider-1::model-small'
    })
    // The turn captured the then-current resolution (the agent default); the
    // session has SINCE switched to its own override and the Sonnet/Haiku
    // aliases were edited in the same window. Matching the agent default by
    // equality does NOT make the capture current for an interactive turn —
    // the aliases must pin to the captured primary, not leak the newer edits
    // (cherry-pr-review inv_d81d8d063f588b6a#f1).
    mocks.getSessionById.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      model: 'provider-1::model-2',
      workspace: { type: 'user', path: '/workspace/project' }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, 'provider-1::model-1')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_MODEL: 'provider-1:model-1-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:model-1-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:model-1-api'
    })

    // The connection-signature derivation agrees with query construction.
    const current = await deriveConnectionConfig('session-1', 'provider-1::model-1')
    expect(current.ok).toBe(true)
    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).toBe(current.config.rebuildSignature)
  })

  it('keeps upstream key rotation and key-set edits outside the warm query credentials', async () => {
    mocks.getApiKeysForRuntime.mockReturnValue([
      { key: 'key-a', isEnabled: true },
      { key: 'key-b', isEnabled: true }
    ])
    mocks.resolveApiKey
      .mockReturnValueOnce({
        value: 'key-a',
        apiKeySelection: { attribution: 'explicit', id: 'key-a', masked: 'key-****-a' }
      })
      .mockReturnValueOnce({
        value: 'key-b',
        apiKeySelection: { attribution: 'explicit', id: 'key-b', masked: 'key-****-b' }
      })

    const first = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    const second = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    // Upstream keys belong to gateway execution, never the warm subprocess.
    expect(first?.settings.env?.ANTHROPIC_API_KEY).toBe('gateway-key')
    expect(second?.settings.env?.ANTHROPIC_API_KEY).toBe('gateway-key')
    expect(first?.credentialsFingerprint).toBe(second?.credentialsFingerprint)

    mocks.getApiKeysForRuntime.mockReturnValue([{ key: 'key-a', isEnabled: true }])
    const afterKeyRemoval = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(afterKeyRemoval?.credentialsFingerprint).toBe(first?.credentialsFingerprint)
    expect(mocks.resolveApiKey).not.toHaveBeenCalled()
    expect(mocks.getApiKeysForRuntime).not.toHaveBeenCalled()
  })

  it('keeps upstream provider headers out of the native gateway client', async () => {
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example.com' } },
      settings: {
        extraHeaders: {
          'http-referer': 'https://custom.example.com',
          'x-title': 'Custom App',
          'X-Provider': 'provider-value',
          'x-shared': 'provider-value'
        }
      }
    })
    mocks.buildSessionSettings.mockResolvedValueOnce({
      env: {
        ANTHROPIC_CUSTOM_HEADERS: 'X-Agent: agent-value\nX-Shared: agent-value'
      }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.settings.env?.ANTHROPIC_CUSTOM_HEADERS).toBe(
      'X-Agent: agent-value\nx-cherry-agent-session-id: session-1\nX-Cherry-Fast-Mode: false\nX-Cherry-Reasoning-Effort: default\nX-Cherry-Service-Tier: standard\nX-Shared: agent-value'
    )
  })

  it('routes same-provider Anthropic models through the gateway without exporting upstream credentials', async () => {
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.sdkModelId).toBe('provider-1:claude-sonnet')
    for (const env of [request?.settings.env, request?.options.env]) {
      expect(env).toMatchObject({
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
        ANTHROPIC_API_KEY: 'gateway-key',
        ANTHROPIC_AUTH_TOKEN: 'gateway-key',
        ANTHROPIC_MODEL: 'provider-1:claude-sonnet',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'provider-1:claude-sonnet',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:claude-sonnet',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'provider-1:claude-sonnet',
        CLAUDE_CODE_SUBAGENT_MODEL: 'provider-1:claude-sonnet'
      })
    }
    expect(request?.usageCapture).toEqual({ owner: 'provider-calls' })
    expect(mocks.resolveApiKey).not.toHaveBeenCalled()
    expect(mocks.getApiKeysForRuntime).not.toHaveBeenCalled()
  })

  it('routes an OpenCode Go OpenAI-compatible model through the gateway despite its Anthropic endpoint', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'opencode::deepseek-v4-pro' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'opencode',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://opencode.ai/zen/go/v1' },
        [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://opencode.ai/zen/go/v1' }
      }
    })
    mocks.getModelByKey.mockReturnValue({
      id: 'deepseek-v4-pro',
      apiModelId: 'deepseek-v4-pro',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
    })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(mocks.apiGatewayEnsureInternal).toHaveBeenCalled()
    expect(request?.sdkModelId).toBe('opencode:deepseek-v4-pro')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_MODEL: 'opencode:deepseek-v4-pro'
    })
    expect(request?.usageCapture).toEqual({ owner: 'provider-calls' })
  })

  it('routes a model that declares Anthropic Messages behind another dialect through the gateway', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'deepseek::deepseek-v4-flash' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'deepseek',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.deepseek.com/anthropic' },
        [ENDPOINT_TYPE.OPENAI_RESPONSES]: { baseUrl: 'https://api.deepseek.com' }
      }
    })
    mocks.getModelByKey.mockReturnValue({
      id: 'deepseek-v4-flash',
      apiModelId: 'deepseek-v4-flash',
      endpointTypes: [
        ENDPOINT_TYPE.OPENAI_RESPONSES,
        ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        ENDPOINT_TYPE.ANTHROPIC_MESSAGES
      ]
    })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.usageCapture).toEqual({ owner: 'provider-calls' })
    expect(request?.sdkModelId).toBe('deepseek:deepseek-v4-flash')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_MODEL: 'deepseek:deepseek-v4-flash'
    })
  })

  it('routes Cherry Cloud models through the local gateway regardless of endpoint type', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: `${CHERRY_CLOUD_PROVIDER_ID}::deepseek-free` })
    mocks.getProviderByProviderId.mockReturnValue({
      id: CHERRY_CLOUD_PROVIDER_ID,
      endpointConfigs: {
        [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://cloud.example/v1' }
      }
    })
    mocks.getModelByKey.mockReturnValue({
      id: 'deepseek-free',
      apiModelId: 'deepseek-free',
      group: CHERRY_CLOUD_MODEL_GROUP,
      endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)
    mocks.internalGateway = { baseUrl: 'http://127.0.0.1:23333', apiKey: 'gateway-key' }

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    const current = await deriveConnectionConfig('session-1')

    if (!current.ok) throw new Error('expected ok derive')
    expect(mocks.apiGatewayEnsureInternal).toHaveBeenCalled()
    expect(request?.connectionConfig.rebuildSignature).toBe(current.config.rebuildSignature)
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_MODEL: `${CHERRY_CLOUD_PROVIDER_ID}:deepseek-free`
    })
    expect(mocks.resolveApiKey).not.toHaveBeenCalled()
  })

  it('routes a declared Anthropic model through the gateway when the provider configures no Messages base URL', async () => {
    // Without a Messages base URL there is nothing to point ANTHROPIC_BASE_URL at; falling back to the
    // effective host would post Messages bodies at an OpenAI-compatible endpoint.
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'custom::relay-model' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'custom',
      defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://relay.example.com' } }
    })
    mocks.getModelByKey.mockReturnValue({
      id: 'relay-model',
      apiModelId: 'relay-model',
      endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS, ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
    })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(mocks.apiGatewayEnsureInternal).toHaveBeenCalled()
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_MODEL: 'custom:relay-model'
    })
  })

  it('estimates native subscription usage at the scheduled peak without a request start event', async () => {
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      authMethods: ['external-cli'],
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example.com' } },
      settings: {
        billing: {
          defaultMultiplier: 0.5,
          scheduleEnabled: true,
          timeZone: 'UTC',
          periods: [
            { id: 'peak', name: '09:00–18:00', start: '09:00', end: '18:00', mode: 'multiplier', multiplier: 4 }
          ]
        }
      }
    })
    mocks.getModelByKey.mockReturnValue({
      id: 'model-1',
      apiModelId: 'claude-sonnet',
      pricing: {
        input: { perMillionTokens: 2, currency: 'USD' },
        output: { perMillionTokens: 6, currency: 'USD' }
      }
    })
    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    if (request?.usageCapture.owner !== 'agent-sdk') throw new Error('Expected subscription SDK capture')
    const snapshot = request.usageCapture.frozenModels[0].pricingSnapshot
    expect(snapshot?.billing).toMatchObject({ reason: 'peak_fallback', multiplier: 4, periodId: 'peak' })
    expect(snapshot?.billing?.pricedAt).toBeUndefined()
    expect(computeLanguageCost({ inputTokens: 1_000_000, outputTokens: 1_000_000 }, snapshot!)?.cost).toBe(32)
  })

  it.each([false, true])(
    'routes model slots independently when the small model is missing: %s',
    async (smallModelMissing) => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'provider-1::model-1',
        planModel: 'provider-1::model-2',
        smallModel: 'provider-1::model-3'
      })
      mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => {
        if (smallModelMissing && modelId === 'model-3') throw new Error('small model not in table')
        return { id: modelId, apiModelId: `${modelId}-api` }
      })
      mocks.getLastRuntimeResumeToken.mockReturnValue(null)

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

      expect(request?.options.env).toMatchObject({
        ANTHROPIC_MODEL: 'provider-1:model-1-api',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-1:model-2-api',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: smallModelMissing ? 'provider-1:model-3' : 'provider-1:model-3-api'
      })
      expect(request?.usageCapture).toEqual({ owner: 'provider-calls' })
    }
  )

  it('appends [1m] for a >=1M model on an Anthropic-preset provider repointed at a custom proxy', async () => {
    // Provider derived from the Anthropic preset (presetProviderId stays 'anthropic') but its Base URL
    // was changed to a custom proxy — must NOT be treated as first-party, so the 1M suffix still applies.
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'my-anthropic-proxy',
      presetProviderId: 'anthropic',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.mycorp.com' } }
    })
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'claude-sonnet', contextWindow: 1_000_000 })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.sdkModelId).toBe('my-anthropic-proxy:claude-sonnet[1m]')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_MODEL: 'my-anthropic-proxy:claude-sonnet[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'my-anthropic-proxy:claude-sonnet[1m]',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'my-anthropic-proxy:claude-sonnet[1m]',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'my-anthropic-proxy:claude-sonnet[1m]'
    })
  })

  it('skips [1m] for a >=1M model on the first-party Anthropic endpoint (Claude Code manages it)', async () => {
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'anthropic',
      presetProviderId: 'anthropic',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } }
    })
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'claude-sonnet-4-5', contextWindow: 1_000_000 })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.sdkModelId).toBe('anthropic:claude-sonnet-4-5')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_MODEL: 'anthropic:claude-sonnet-4-5'
    })
  })

  it('appends [1m] on the gateway route for a >=1M third-party Anthropic model', async () => {
    // Anthropic-protocol proxy with a declared 1M window; a plan model on another provider forces the
    // gateway branch, which used to drop the suffix and cap the CLI's local budget at 200K.
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'loveapi::claude-opus-5-5',
      planModel: 'openai::gpt-plan'
    })
    mocks.getProviderByProviderId.mockImplementation((providerId: string) =>
      providerId === 'loveapi'
        ? {
            id: 'loveapi',
            endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://loveapi.example.com' } }
          }
        : {
            id: providerId,
            endpointConfigs: { 'openai-chat-completions': { baseUrl: `https://${providerId}.example.com` } }
          }
    )
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) =>
      modelId === 'claude-opus-5-5'
        ? { id: modelId, apiModelId: modelId, contextWindow: 1_000_000 }
        : { id: modelId, apiModelId: `${modelId}-api` }
    )
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.sdkModelId).toBe('loveapi:claude-opus-5-5[1m]')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_MODEL: 'loveapi:claude-opus-5-5[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'loveapi:claude-opus-5-5[1m]',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'openai:gpt-plan-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'loveapi:claude-opus-5-5[1m]'
    })
    expect(request?.settings.env?.CLAUDE_CODE_SUBAGENT_MODEL).toBe('loveapi:claude-opus-5-5[1m]')
    expect.soft(request?.settings.env?.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL).toBe('loveapi:claude-opus-5-5[1m]')
    expect(request?.options.env).toMatchObject({
      CLAUDE_CODE_SUBAGENT_MODEL: 'loveapi:claude-opus-5-5[1m]',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'openai:gpt-plan-api'
    })
    expect.soft(request?.options.env?.CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL).toBe('loveapi:claude-opus-5-5[1m]')
  })

  it('keeps the gateway route unsuffixed on the first-party Anthropic endpoint', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'anthropic::claude-opus-5-5',
      planModel: 'openai::gpt-plan'
    })
    mocks.getProviderByProviderId.mockImplementation((providerId: string) =>
      providerId === 'anthropic'
        ? {
            id: 'anthropic',
            presetProviderId: 'anthropic',
            endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } }
          }
        : {
            id: providerId,
            endpointConfigs: { 'openai-chat-completions': { baseUrl: `https://${providerId}.example.com` } }
          }
    )
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) =>
      modelId === 'claude-opus-5-5'
        ? { id: modelId, apiModelId: modelId, contextWindow: 1_000_000 }
        : { id: modelId, apiModelId: `${modelId}-api` }
    )
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.sdkModelId).toBe('anthropic:claude-opus-5-5')
    expect(request?.settings.env?.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:23333')
  })

  it('uses the gateway credential for keyless Ollama models', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'ollama::qwen3:14b' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'ollama',
      presetProviderId: 'ollama',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'http://localhost:11434' } }
    })
    mocks.getModelByKey.mockReturnValue({ id: 'qwen3:14b', apiModelId: 'qwen3:14b' })
    mocks.resolveApiKey.mockReturnValue({ value: '', apiKeySelection: { attribution: 'unknown' } })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.sdkModelId).toBe('ollama:qwen3:14b')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_API_KEY: 'gateway-key',
      ANTHROPIC_AUTH_TOKEN: 'gateway-key',
      ANTHROPIC_MODEL: 'ollama:qwen3:14b',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'ollama:qwen3:14b',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'ollama:qwen3:14b',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'ollama:qwen3:14b'
    })
    expect(mocks.apiGatewayStart).not.toHaveBeenCalled()
  })

  it('uses the gateway credential for an auth-optional local provider', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'omlx::qwen3-coder-30b' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'omlx',
      presetProviderId: 'omlx',
      authOptional: true,
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'http://localhost:8000' } }
    })
    mocks.getModelByKey.mockReturnValue({ id: 'qwen3-coder-30b', apiModelId: 'qwen3-coder-30b' })
    mocks.resolveApiKey.mockReturnValue({ value: '', apiKeySelection: { attribution: 'unknown' } })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_API_KEY: 'gateway-key',
      ANTHROPIC_AUTH_TOKEN: 'gateway-key'
    })
  })

  it('routes non-Anthropic provider models through the local API gateway', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'openai::gpt-main',
      planModel: 'openai::gpt-plan',
      smallModel: 'other::small'
    })
    mocks.getProviderByProviderId.mockImplementation((providerId: string) => ({
      id: providerId,
      endpointConfigs: { 'openai-chat-completions': { baseUrl: `https://${providerId}.example.com` } },
      settings: { extraHeaders: { 'X-Upstream-Secret': `${providerId}-secret` } }
    }))
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.internalGateway = { baseUrl: 'http://127.0.0.1:24444', apiKey: 'gateway-key' }
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(mocks.apiGatewayEnsureInternal).toHaveBeenCalled()
    expect(request?.sdkModelId).toBe('openai:gpt-main-api')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:24444',
      ANTHROPIC_API_KEY: 'gateway-key',
      ANTHROPIC_AUTH_TOKEN: 'gateway-key',
      API_TIMEOUT_MS: '1800000',
      API_FORCE_IDLE_TIMEOUT: '0',
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: '1800000',
      CLAUDE_CODE_AUTO_MODE_SERVER: '0',
      ANTHROPIC_MODEL: 'openai:gpt-main-api',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'openai:gpt-main-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'openai:gpt-plan-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'other:small-api'
    })
    expect(request?.settings.env?.ANTHROPIC_CUSTOM_HEADERS).toBe(
      'x-cherry-agent-session-id: session-1\nX-Cherry-Fast-Mode: false\nX-Cherry-Reasoning-Effort: default\nX-Cherry-Service-Tier: standard'
    )
    expect(request?.options.env?.API_TIMEOUT_MS).toBe('1800000')
    for (const env of [request?.settings.env, request?.options.env]) {
      expect(env).toMatchObject({
        ANTHROPIC_MODEL: 'openai:gpt-main-api',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'openai:gpt-main-api',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'openai:gpt-plan-api',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'other:small-api',
        CLAUDE_CODE_SUBAGENT_MODEL: 'openai:gpt-main-api'
      })
      expect.soft(env).toMatchObject({ CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'openai:gpt-main-api' })
      expect(env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL_FORCE')
      expect(env).not.toHaveProperty('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL_FORCE')
    }
    expect(request?.usageCapture).toEqual({ owner: 'provider-calls' })
  })

  it.each([
    ['', 'openai:gpt-main-api'],
    [' \t ', 'openai:gpt-main-api'],
    ['other:sub-api', 'other:sub-api'],
    ['openrouter:anthropic/claude:beta', 'openrouter:anthropic/claude:beta'],
    [' sonnet ', ' sonnet '],
    ['claude-sonnet-4-6-code', 'claude-sonnet-4-6-code']
  ])('resolves the gateway sub-agent pin %j to %j', async (pin, expected) => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'openai::gpt-main',
      planModel: 'openai::gpt-plan',
      smallModel: 'other::small'
    })
    mocks.getProviderByProviderId.mockImplementation((providerId: string) => ({
      id: providerId,
      endpointConfigs: { 'openai-chat-completions': { baseUrl: `https://${providerId}.example.com` } }
    }))
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.buildSessionSettings.mockResolvedValue({
      env: { CLAUDE_CODE_SUBAGENT_MODEL: pin, CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1' }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    for (const env of [request?.settings.env, request?.options.env]) {
      expect(env).toMatchObject({
        ANTHROPIC_MODEL: 'openai:gpt-main-api',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'openai:gpt-main-api',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'openai:gpt-plan-api',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'other:small-api',
        CLAUDE_CODE_SUBAGENT_MODEL: expected,
        CLAUDE_CODE_SUBAGENT_MODEL_FORCE: '1'
      })
    }
  })

  it.each([
    [undefined, 'openai:gpt-main-api'],
    ['', 'openai:gpt-main-api'],
    [' \t ', 'openai:gpt-main-api'],
    ['other:wf-api', 'other:wf-api'],
    ['openrouter:anthropic/claude:beta', 'openrouter:anthropic/claude:beta'],
    ['sonnet', 'sonnet'],
    [' sonnet ', ' sonnet '],
    ['claude-sonnet-4-6-code', 'claude-sonnet-4-6-code'],
    ['inherit', 'inherit']
  ])(
    'resolves the gateway workflow sub-agent pin %j to %j, preserving explicit bare IDs and inherit',
    async (pin, expected) => {
      mocks.getAgent.mockReturnValue({
        id: 'agent-1',
        model: 'openai::gpt-main',
        planModel: 'openai::gpt-plan',
        smallModel: 'other::small'
      })
      mocks.getProviderByProviderId.mockImplementation((providerId: string) => ({
        id: providerId,
        endpointConfigs: { 'openai-chat-completions': { baseUrl: `https://${providerId}.example.com` } }
      }))
      mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
        id: modelId,
        apiModelId: `${modelId}-api`
      }))
      mocks.buildSessionSettings.mockResolvedValue({ env: { CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: pin } })

      const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

      for (const env of [request?.settings.env, request?.options.env]) {
        expect.soft(env).toMatchObject({
          ANTHROPIC_MODEL: 'openai:gpt-main-api',
          ANTHROPIC_DEFAULT_OPUS_MODEL: 'openai:gpt-main-api',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'openai:gpt-plan-api',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: 'other:small-api',
          CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: expected,
          CLAUDE_CODE_SUBAGENT_MODEL: 'openai:gpt-main-api'
        })
      }
    }
  )

  it('defaults the gateway workflow sub-agent independently of an explicit Task pin', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'openai::gpt-main',
      planModel: 'openai::gpt-plan',
      smallModel: 'other::small'
    })
    mocks.getProviderByProviderId.mockImplementation((providerId: string) => ({
      id: providerId,
      endpointConfigs: { 'openai-chat-completions': { baseUrl: `https://${providerId}.example.com` } }
    }))
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.buildSessionSettings.mockResolvedValue({ env: { CLAUDE_CODE_SUBAGENT_MODEL: 'other:task-api' } })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    for (const env of [request?.settings.env, request?.options.env]) {
      expect.soft(env).toMatchObject({
        CLAUDE_CODE_SUBAGENT_MODEL: 'other:task-api',
        CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: 'openai:gpt-main-api'
      })
    }
  })

  it('preserves explicit timeout controls for local API gateway routes', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'openai::gpt-main' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'openai',
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://openai.example.com' } }
    })
    mocks.getModelByKey.mockReturnValue({ id: 'gpt-main', apiModelId: 'gpt-main-api' })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)
    mocks.buildSessionSettings.mockResolvedValue({
      env: {
        API_TIMEOUT_MS: '3600000',
        API_FORCE_IDLE_TIMEOUT: '1',
        CLAUDE_STREAM_IDLE_TIMEOUT_MS: '900000',
        CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: '600000'
      }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(request?.options.env).toMatchObject({
      API_TIMEOUT_MS: '3600000',
      API_FORCE_IDLE_TIMEOUT: '1',
      CLAUDE_STREAM_IDLE_TIMEOUT_MS: '900000',
      CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS: '600000'
    })
  })

  it('bypasses the materialized API gateway host and removes IPv6 CIDR without making the rebuild baseline stale', async () => {
    const proxyUrl = 'http://remote-proxy.example:7890'
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'openai::gpt-main' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'openai',
      endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://openai.example.com' } }
    })
    mocks.getModelByKey.mockReturnValue({ id: 'gpt-main', apiModelId: 'gpt-main' })
    mocks.internalGateway = { baseUrl: 'http://127.0.0.2:23333', apiKey: 'gateway-key' }
    mocks.getProxyEnvironment.mockReturnValue({
      HTTP_PROXY: proxyUrl,
      NO_PROXY: 'fe80::/10,::ffff:127.0.0.0/104'
    })
    mocks.buildSessionSettings.mockResolvedValue({
      env: { HTTP_PROXY: proxyUrl, NO_PROXY: 'fe80::/10,::ffff:127.0.0.0/104' }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    const current = await deriveConnectionConfig('session-1')

    if (!request || !current.ok) throw new Error('expected materialized request and current config')
    expect(request.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.2:23333',
      NO_PROXY: 'localhost,127.0.0.1,::1,127.0.0.2',
      no_proxy: 'localhost,127.0.0.1,::1,127.0.0.2'
    })
    expect(request.connectionConfig.rebuildSignature).toBe(current.config.rebuildSignature)
  })

  it('freezes the selected gateway service tier in request headers and connection identity', async () => {
    mocks.buildSessionSettings.mockResolvedValueOnce({
      env: { ANTHROPIC_CUSTOM_HEADERS: 'x-cherry-service-tier: fast' }
    })
    const request = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      undefined,
      'default',
      false,
      [],
      'flex'
    )
    expect(request?.settings.env?.ANTHROPIC_CUSTOM_HEADERS).toContain('X-Cherry-Service-Tier: flex')
    const current = await deriveConnectionConfig('session-1', undefined, 'default', false, [], 'flex')
    const changed = await deriveConnectionConfig('session-1')
    if (!current.ok || !changed.ok) throw new Error('expected routable gateway configuration')
    expect(request?.connectionConfig.rebuildSignature).toBe(current.config.rebuildSignature)
    expect(current.config.rebuildSignature).not.toBe(changed.config.rebuildSignature)
  })

  it.each(['default', 'none', 'auto', 'ultra'] as const)(
    'carries the original %s reasoning selection to gateway execution',
    async (reasoningEffort) => {
      const request = await buildClaudeCodeQueryRequestForAgentSession(
        'session-1',
        undefined,
        undefined,
        reasoningEffort
      )
      expect(request?.options.env?.ANTHROPIC_CUSTOM_HEADERS).toContain(`X-Cherry-Reasoning-Effort: ${reasoningEffort}`)
      expect(request?.options.thinking).toBeUndefined()
      expect(request?.options.effort).toBeUndefined()
    }
  )

  it('preserves native thinking control for CLI subscriptions', async () => {
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      authMethods: ['external-cli'],
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } }
    })
    mocks.getModelByKey.mockReturnValue({
      id: 'model-1',
      apiModelId: 'claude-sonnet',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: { selectableEfforts: ['none', 'auto'] }
    })
    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, undefined, 'none')
    expect(request?.options.thinking).toEqual({ type: 'disabled' })
    expect(request?.options.env?.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined()
  })

  it('keeps CLI default effort undefined for always-on adaptive models while honoring explicit selections', async () => {
    const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      authMethods: ['external-cli'],
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } }
    })
    mocks.getModelByKey.mockReturnValue({
      id: 'model-1',
      apiModelId: 'claude-fable-5-2',
      capabilities: [MODEL_CAPABILITY.REASONING],
      reasoning: {
        controls: [{ kind: 'effort', values: [...efforts], default: 'high' }],
        selectableEfforts: [...efforts],
        defaultEffort: 'high'
      }
    })
    mocks.resolveReasoningProfile.mockReturnValue({
      format: 'anthropic',
      wire: REASONING_FORMAT_PROFILES.anthropic.alwaysOnWire
    })

    const defaultRequest = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      undefined,
      'default'
    )
    expect(defaultRequest?.options.effort).toBeUndefined()
    expect(defaultRequest?.options.thinking).toEqual({ type: 'adaptive', display: 'summarized' })

    const explicitRequest = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, undefined, 'high')
    expect(explicitRequest?.options.effort).toBe('high')
    expect(explicitRequest?.options.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
  })

  it('carries Codex Fast through the internal gateway header', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'openai-codex::gpt-5-4' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'openai-codex',
      fastMode: { transport: 'openai-priority' },
      endpointConfigs: { 'openai-responses': { baseUrl: 'https://chatgpt.com/backend-api/codex' } }
    })
    mocks.getModelByKey.mockReturnValue({
      id: 'gpt-5-4',
      apiModelId: 'gpt-5.4',
      supportsFastMode: true
    })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, undefined, 'default', true)

    // `mergeAnthropicCustomHeaders` canonicalizes to a case-insensitively sorted, deduplicated list.
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_CUSTOM_HEADERS:
        'x-cherry-agent-session-id: session-1\nX-Cherry-Fast-Mode: true\nX-Cherry-Reasoning-Effort: default\nX-Cherry-Service-Tier: standard'
    })
  })

  it.each([false, true])(
    'preserves captured Gateway Fast=%s over inherited headers and model capability',
    async (fastMode) => {
      mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'claude-sonnet', supportsFastMode: false })
      mocks.buildSessionSettings.mockResolvedValue({
        env: { ANTHROPIC_CUSTOM_HEADERS: `x-cherry-fast-mode: ${!fastMode}\nX-Custom: retained` }
      })

      const request = await buildClaudeCodeQueryRequestForAgentSession(
        'session-1',
        undefined,
        undefined,
        'default',
        fastMode
      )

      expect(request?.options.env?.ANTHROPIC_CUSTOM_HEADERS).toContain(`X-Cherry-Fast-Mode: ${fastMode}`)
      expect(request?.options.env?.ANTHROPIC_CUSTOM_HEADERS).toContain('X-Custom: retained')
    }
  )

  it('keeps native Fast in the startup baseline when model support changes during materialization', async () => {
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      authMethods: ['external-cli'],
      fastMode: { transport: 'claude-code' }
    })
    const model = { id: 'model-1', apiModelId: 'claude-sonnet', supportsFastMode: true }
    mocks.getModelByKey.mockReturnValue(model)
    mocks.buildSessionSettings.mockImplementationOnce(async (_session, _provider, options) => {
      mocks.getModelByKey.mockReturnValue({ ...model, supportsFastMode: false })
      return { env: {}, settings: { fastMode: options.fastMode } }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, undefined, 'default', true)
    const current = await deriveConnectionConfig('session-1', undefined, 'default', true)

    expect(request?.options.settings).toMatchObject({ fastMode: true })
    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).not.toBe(current.config.rebuildSignature)
  })

  it('finishes the captured request when its model is removed during materialization', async () => {
    mocks.buildSessionSettings.mockImplementationOnce(async () => {
      mocks.getModelByKey.mockImplementation(() => {
        throw new Error('model was removed')
      })
      return { env: {} }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    const current = await deriveConnectionConfig('session-1')

    expect(request?.options.model).toBe('provider-1:claude-sonnet')
    expect(current.ok).toBe(false)
  })

  it('preserves existing Anthropic custom headers when enabling Codex Fast', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'openai-codex::gpt-5-4' })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'openai-codex',
      fastMode: { transport: 'openai-priority' },
      endpointConfigs: { 'openai-responses': { baseUrl: 'https://chatgpt.com/backend-api/codex' } }
    })
    mocks.getModelByKey.mockReturnValue({
      id: 'gpt-5-4',
      apiModelId: 'gpt-5.4',
      supportsFastMode: true
    })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)
    mocks.buildSessionSettings.mockResolvedValueOnce({
      env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Custom-Header: retained' }
    })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1', undefined, undefined, 'default', true)

    // Sorted canonical order — the retained custom header survives the merge.
    expect(request?.settings.env?.ANTHROPIC_CUSTOM_HEADERS).toBe(
      'x-cherry-agent-session-id: session-1\nX-Cherry-Fast-Mode: true\nX-Cherry-Reasoning-Effort: default\nX-Cherry-Service-Tier: standard\nX-Custom-Header: retained'
    )
  })

  it('pins cross-provider plan/small models onto the primary for an external-cli (claude-code) agent instead of routing through the gateway', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'claude-code::sonnet',
      planModel: 'openai::gpt-plan',
      smallModel: 'other::small'
    })
    mocks.getProviderByProviderId.mockImplementation((providerId: string) =>
      providerId === 'claude-code'
        ? {
            id: 'claude-code',
            authMethods: ['external-cli'],
            endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } },
            settings: { extraHeaders: { 'X-Upstream-Secret': 'subscription-secret' } }
          }
        : {
            id: providerId,
            endpointConfigs: { 'openai-chat-completions': { baseUrl: `https://${providerId}.example.com` } }
          }
    )
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      undefined,
      'default',
      false,
      [],
      'flex'
    )

    // Stays on the subscription login: no gateway, no injected API key, and the
    // off-provider plan/small models collapse to the primary claude-code model.
    expect(mocks.apiGatewayEnsureInternal).not.toHaveBeenCalled()
    expect(mocks.apiGatewayStart).not.toHaveBeenCalled()
    expect(request?.sdkModelId).toBe('sonnet-api')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_MODEL: 'sonnet-api',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'sonnet-api',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'sonnet-api',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'sonnet-api'
    })
    expect(request?.settings.env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL')
    expect(request?.options.env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL')
    expect(request?.settings.env).not.toHaveProperty('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL')
    expect(request?.options.env).not.toHaveProperty('CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL')
    expect(request?.settings.env).not.toHaveProperty('CLAUDE_CODE_AUTO_MODE_SERVER')
    expect(request?.options.env).not.toHaveProperty('CLAUDE_CODE_AUTO_MODE_SERVER')
    expect(request?.settings.env).not.toHaveProperty('ANTHROPIC_API_KEY')
    expect(request?.settings.env).not.toHaveProperty('ANTHROPIC_BASE_URL')
    expect(request?.settings.env).not.toHaveProperty('ANTHROPIC_CUSTOM_HEADERS')
    expect(request?.usageCapture).toEqual({
      owner: 'agent-sdk',
      credentialReceipt: { attribution: 'auth', method: 'external-cli' },
      providerId: 'claude-code',
      providerName: null,
      source: { type: 'agent', id: 'agent-1', name: null, icon: null },
      frozenModels: [
        {
          modelId: 'sonnet',
          apiModelId: 'sonnet-api',
          modelName: 'sonnet',
          pricingSnapshot: null,
          aliases: ['sonnet-api', 'sonnet']
        }
      ]
    })
  })

  it.each(['', 'sonnet', 'provider:model'])('preserves the external-cli sub-agent pin %j', async (pin) => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'claude-code::sonnet',
      planModel: 'openai::gpt-plan',
      smallModel: 'other::small'
    })
    mocks.getProviderByProviderId.mockImplementation((providerId: string) => ({
      id: providerId,
      ...(providerId === 'claude-code' ? { authMethods: ['external-cli'] } : {}),
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } }
    }))
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.buildSessionSettings.mockResolvedValue({ env: { CLAUDE_CODE_SUBAGENT_MODEL: pin } })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    for (const env of [request?.settings.env, request?.options.env]) {
      expect(env).toMatchObject({ ANTHROPIC_MODEL: 'sonnet-api', CLAUDE_CODE_SUBAGENT_MODEL: pin })
    }
  })

  it('rebuilds for a changed Gateway Fast selection independently of model support', async () => {
    mocks.getModelByKey.mockReturnValue({ id: 'model-1', apiModelId: 'claude-sonnet', supportsFastMode: false })
    const request = await buildClaudeCodeQueryRequestForAgentSession(
      'session-1',
      undefined,
      undefined,
      'default',
      false
    )
    const current = await deriveConnectionConfig('session-1', undefined, 'default', true)

    if (!request || !current.ok) throw new Error('expected request and current config')
    expect(request.connectionConfig.rebuildSignature).not.toBe(current.config.rebuildSignature)
  })

  it('routes Gemini provider models through the local API gateway', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'gemini::gemini-2.5-pro'
    })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'gemini',
      presetProviderId: 'gemini',
      defaultChatEndpoint: 'google-generate-content',
      authType: 'api-key',
      endpointConfigs: { 'google-generate-content': { baseUrl: 'https://generativelanguage.googleapis.com' } }
    })
    mocks.getModelByKey.mockReturnValue({ id: 'gemini-2.5-pro', apiModelId: 'gemini-2.5-pro' })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')

    expect(mocks.apiGatewayEnsureInternal).toHaveBeenCalled()
    expect(mocks.apiGatewayStart).not.toHaveBeenCalled()
    expect(request?.sdkModelId).toBe('gemini:gemini-2.5-pro')
    expect(request?.settings.env).toMatchObject({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:23333',
      ANTHROPIC_API_KEY: 'gateway-key',
      ANTHROPIC_AUTH_TOKEN: 'gateway-key',
      ANTHROPIC_MODEL: 'gemini:gemini-2.5-pro',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'gemini:gemini-2.5-pro',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'gemini:gemini-2.5-pro',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'gemini:gemini-2.5-pro'
    })
  })
})

describe('deriveConnectionConfig', () => {
  const sessionWithWorkspace = {
    id: 'session-1',
    agentId: 'agent-1',
    workspace: { type: 'user', path: '/workspace/project' }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getSessionById.mockReturnValue(sessionWithWorkspace)
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: {}
    })
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example.com' } }
    })
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`
    }))
    mocks.resolveEffectiveEndpoint.mockImplementation(resolveTestEffectiveEndpoint)
    mocks.getApiKeysForRuntime.mockReturnValue([{ key: 'api-key', isEnabled: true }])
    mocks.buildClaudeSkillScope.mockResolvedValue({ skills: [], skillRoots: [] })
    mocks.findChannelBySessionId.mockReturnValue(null)
    mocks.findMcpServerByIdOrName.mockReturnValue(undefined)
    mocks.preferenceGet.mockReturnValue(undefined)
    mocks.internalGateway = { baseUrl: 'http://127.0.0.1:23333', apiKey: 'gateway-key' }
    mocks.getAppLanguage.mockReturnValue('en-US')
    mocks.getProxyEnvironment.mockReturnValue({})
    mocks.getClaudeCodeLoginShellEnvironment.mockResolvedValue({})
  })

  async function deriveSignature() {
    const result = await deriveConnectionConfig('session-1', undefined, 'default', false, [])
    if (!result.ok) throw new Error('expected ok derive')
    return result.config
  }

  it('rebuilds a Claude connection after a hosted server rebind even when its catalog and server ID stay identical', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: ['mcp-1'],
      configuration: {}
    })
    mocks.findMcpServerByIdOrName.mockReturnValue({
      id: 'mcp-1',
      name: 'review',
      type: 'inMemory',
      installSource: 'plugin',
      sourcePluginId: 'cherry.github',
      isActive: true
    })
    mocks.hostedMountKey.mockReturnValue('mounted')
    const first = await deriveSignature()
    expect((await deriveSignature()).rebuildSignature).toBe(first.rebuildSignature)
    mocks.hostedMountKey.mockReturnValue('new-mount')
    expect((await deriveSignature()).rebuildSignature).not.toBe(first.rebuildSignature)
  })

  it('is a pure read: no rotation advance, no gateway effects, no settings materialization', async () => {
    const result = await deriveConnectionConfig('session-1')

    expect(result.ok).toBe(true)
    expect(mocks.resolveApiKey).not.toHaveBeenCalled()
    expect(mocks.apiGatewayEnsureInternal).not.toHaveBeenCalled()
    expect(mocks.apiGatewayStart).not.toHaveBeenCalled()
    // mkdir / builtin-agent provisioning / shared snapshot update all live inside
    // buildClaudeCodeSessionSettings — derive must never enter it.
    expect(mocks.buildSessionSettings).not.toHaveBeenCalled()
  })

  it('flags a rebuild when the auto-compact trigger percentage changes', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { auto_compact_pct: 50 }
    })
    const lowered = await deriveSignature()

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { auto_compact_pct: 80 }
    })
    const raised = await deriveSignature()

    expect(lowered.rebuildSignature).not.toBe(raised.rebuildSignature)
    expect(lowered.rebuildFactFingerprints.autoCompactPct).not.toBe(raised.rebuildFactFingerprints.autoCompactPct)
  })

  it('treats an unset percentage as the default and ignores the knob under an explicit env_vars override', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: {}
    })
    const unset = await deriveSignature()

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { auto_compact_pct: 80 }
    })
    const explicitDefault = await deriveSignature()
    // Saving the default must not rebuild a connection that was already on it.
    expect(unset.rebuildSignature).toBe(explicitDefault.rebuildSignature)

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { env_vars: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' }, auto_compact_pct: 30 }
    })
    const overrideLow = await deriveSignature()
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { env_vars: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '60' }, auto_compact_pct: 70 }
    })
    const overrideHigh = await deriveSignature()
    // The env_vars entry wins over the knob, so a knob edit changes nothing and must not rebuild.
    expect(overrideLow.rebuildSignature).toBe(overrideHigh.rebuildSignature)
    // But changing the winning env entry itself still rebuilds via the envVars fact.
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { env_vars: { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '65' }, auto_compact_pct: 70 }
    })
    const overrideEdited = await deriveSignature()
    expect(overrideHigh.rebuildSignature).not.toBe(overrideEdited.rebuildSignature)
  })

  it('does not rebuild a reused task when a pinned agent percentage ignores the task preference', async () => {
    mocks.getSessionById.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      isTaskReuseTarget: true,
      workspace: { type: 'user', path: '/workspace/project' }
    })
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { auto_compact_pct: 80 }
    })
    mocks.preferenceGet.mockImplementation((key: string) =>
      key === 'chat.context_settings.compress.threshold_percent' ? 80 : undefined
    )
    const before = await deriveSignature()
    mocks.preferenceGet.mockImplementation((key: string) =>
      key === 'chat.context_settings.compress.threshold_percent' ? 60 : undefined
    )
    const after = await deriveSignature()
    expect(after.rebuildSignature).toBe(before.rebuildSignature)
  })

  it('fingerprints the effective task percentage when the agent knob is unset', async () => {
    // Session reuse + General Settings 60%: the warm process spawns at 60.
    mocks.getSessionById.mockReturnValue({
      id: 'session-1',
      agentId: 'agent-1',
      isTaskReuseTarget: true,
      workspace: { type: 'user', path: '/workspace/project' }
    })
    mocks.preferenceGet.mockImplementation((key: string) =>
      key === 'chat.context_settings.compress.threshold_percent' ? 60 : undefined
    )
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: {}
    })
    const unset = await deriveSignature()

    // PATCHing an explicit 80 must refresh the warm subprocess: the builder now
    // resolves 80 while the warm process still runs 60.
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { auto_compact_pct: 80 }
    })
    const patched = await deriveSignature()
    expect(unset.rebuildSignature).not.toBe(patched.rebuildSignature)
    expect(unset.rebuildFactFingerprints.autoCompactPct).not.toBe(patched.rebuildFactFingerprints.autoCompactPct)

    // The unset fingerprint matches an explicit 60: both resolve to the same effective value.
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { auto_compact_pct: 60 }
    })
    const explicit60 = await deriveSignature()
    expect(unset.rebuildFactFingerprints.autoCompactPct).toBe(explicit60.rebuildFactFingerprints.autoCompactPct)
  })

  it('does not start the gateway even when the route resolves to it', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      planModel: 'other-provider::gpt-plan',
      disabledTools: [],
      mcps: [],
      configuration: {}
    })
    mocks.getProviderByProviderId.mockImplementation((providerId: string) => ({ id: providerId }))

    const result = await deriveConnectionConfig('session-1')

    expect(result.ok).toBe(true)
    expect(mocks.apiGatewayEnsureInternal).not.toHaveBeenCalled()
    expect(mocks.apiGatewayStart).not.toHaveBeenCalled()
  })

  it('changes a Cloud route rebuild signature when the internal gateway restarts', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: `${CHERRY_CLOUD_PROVIDER_ID}::deepseek-free`,
      disabledTools: [],
      mcps: [],
      configuration: {}
    })
    mocks.getProviderByProviderId.mockReturnValue({ id: CHERRY_CLOUD_PROVIDER_ID })
    mocks.getModelByKey.mockReturnValue({
      id: 'deepseek-free',
      apiModelId: 'deepseek-free',
      group: CHERRY_CLOUD_MODEL_GROUP
    })
    mocks.internalGateway = { baseUrl: 'http://127.0.0.1:23333', apiKey: 'gateway-key-1' }
    const first = await deriveSignature()

    mocks.internalGateway = { baseUrl: 'http://127.0.0.1:40002', apiKey: 'gateway-key-1' }
    const changed = await deriveSignature()

    expect(changed.rebuildSignature).not.toBe(first.rebuildSignature)
  })

  it('is stable across repeated derivation and across key rotation', async () => {
    const first = await deriveSignature()
    const second = await deriveSignature()

    expect(second.rebuildSignature).toBe(first.rebuildSignature)
    expect(second.rebuildFactFingerprints).toEqual(first.rebuildFactFingerprints)
  })

  it('does not bake upstream prices or capture time into the warm gateway route', async () => {
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`,
      pricing: {
        input: { perMillionTokens: 1, currency: 'USD' as const },
        output: { perMillionTokens: 2, currency: 'USD' as const }
      }
    }))
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-07-30T00:00:00.000Z'))
      const first = await deriveSignature()
      vi.setSystemTime(new Date('2026-07-30T00:01:00.000Z'))
      const second = await deriveSignature()

      expect(second.rebuildSignature).toBe(first.rebuildSignature)
      expect(second.rebuildFactFingerprints.route).toBe(first.rebuildFactFingerprints.route)

      mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
        id: modelId,
        apiModelId: `${modelId}-api`,
        pricing: {
          input: { perMillionTokens: 3, currency: 'USD' as const },
          output: { perMillionTokens: 2, currency: 'USD' as const }
        }
      }))
      const repriced = await deriveSignature()

      expect(repriced.rebuildFactFingerprints.route).toBe(second.rebuildFactFingerprints.route)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps upstream header edits outside the warm gateway route', async () => {
    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example.com' } },
      settings: { extraHeaders: { 'X-Tenant': 'tenant-a' } }
    })
    const first = await deriveSignature()

    mocks.getProviderByProviderId.mockReturnValue({
      id: 'provider-1',
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://anthropic.example.com' } },
      settings: { extraHeaders: { 'X-Tenant': 'tenant-b' } }
    })
    const changed = await deriveSignature()

    expect(changed.rebuildSignature).toBe(first.rebuildSignature)
  })

  it('changes the rebuild signature when the effective agent language changes', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { language: 'English' }
    })
    const english = await deriveSignature()

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { language: '中文' }
    })
    const chinese = await deriveSignature()

    expect(chinese.rebuildSignature).not.toBe(english.rebuildSignature)
    expect(
      Object.keys(english.rebuildFactFingerprints).filter(
        (name) => english.rebuildFactFingerprints[name] !== chinese.rebuildFactFingerprints[name]
      )
    ).toEqual(['language'])
  })

  it('rebuilds a warm connection when prompt overrides or the native prompt switch change', async () => {
    const base = { id: 'agent-1', model: 'provider-1::model-1', disabledTools: [], mcps: [] }
    mocks.getAgent.mockReturnValue(base)
    const original = await deriveSignature()

    const configuration = { prompt_overrides: { report_artifacts: 'Report in one sentence.' } }
    mocks.getAgent.mockReturnValue({ ...base, configuration })
    const overridden = await deriveSignature()
    expect(overridden.rebuildSignature).not.toBe(original.rebuildSignature)

    mocks.getAgent.mockReturnValue({
      ...base,
      configuration: { ...configuration, claude_code_native_prompt_enabled: false }
    })
    const withoutNativePrompt = await deriveSignature()
    expect(withoutNativePrompt.rebuildSignature).not.toBe(overridden.rebuildSignature)
  })

  it('changes the rebuild signature when the global agent.language preference changes', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: {}
    })
    mocks.preferenceGet.mockImplementation((key: string) =>
      key === 'agent.language' ? 'English' : key === 'app.user.name' ? 'TestUser' : undefined
    )
    const english = await deriveSignature()

    mocks.preferenceGet.mockImplementation((key: string) =>
      key === 'agent.language' ? '中文' : key === 'app.user.name' ? 'TestUser' : undefined
    )
    const chinese = await deriveSignature()

    expect(chinese.rebuildSignature).not.toBe(english.rebuildSignature)
    expect(
      Object.keys(english.rebuildFactFingerprints).filter(
        (name) => english.rebuildFactFingerprints[name] !== chinese.rebuildFactFingerprints[name]
      )
    ).toEqual(['language'])
  })

  it('reuses a warm session for live approval changes but rebuilds for tool changes', async () => {
    const signature = async () => (await deriveSignature()).rebuildSignature
    const before = await signature()
    mockBuiltinPlugins([], { 'builtin.web-search': { tools: { mcp: { web_search: { autoApprove: false } } } } })
    expect(await signature()).toBe(before)
    mockBuiltinPlugins([], { 'builtin.web-search': { tools: { mcp: { web_search: { enabled: false } } } } })
    expect(await signature()).not.toBe(before)
  })

  it('ignores changes to unmounted knowledge and doctor tools', async () => {
    const signature = async () => (await deriveSignature()).rebuildSignature
    const before = await signature()
    mockBuiltinPlugins(['builtin.knowledge'], { 'builtin.app': { tools: { mcp: { doctor_fix: { enabled: false } } } } })
    expect(await signature()).toBe(before)
  })

  it.each(['builtin.app', 'builtin.files', 'builtin.schedules'])(
    'rebuilds a warm connection when %s is disabled',
    async (id) => {
      const enabled = await deriveSignature()
      mockBuiltinPlugins([id])
      expect((await deriveSignature()).rebuildSignature).not.toBe(enabled.rebuildSignature)
    }
  )

  // Catches a warm connection that keeps offering, or keeps hiding, render_ui after the switch flips.
  it('changes the rebuild signature when the inline UI switch changes', async () => {
    mocks.preferenceGet.mockImplementation((key: string) => (key === 'chat.gen_ui.enabled' ? true : undefined))
    const on = await deriveSignature()

    mocks.preferenceGet.mockImplementation((key: string) => (key === 'chat.gen_ui.enabled' ? false : undefined))
    const off = await deriveSignature()

    expect(on.rebuildSignature).not.toBe(off.rebuildSignature)
  })

  it('picks up a lower task threshold on the next warm connection reconcile', async () => {
    mocks.getSessionById.mockReturnValue({ ...sessionWithWorkspace, isTaskReuseTarget: true })
    let percent = 80
    mocks.preferenceGet.mockImplementation((key: string) =>
      key === 'chat.context_settings.compress.threshold_percent' ? percent : undefined
    )
    const initial = await deriveSignature()
    percent = 60
    expect((await deriveSignature()).rebuildSignature).not.toBe(initial.rebuildSignature)
  })

  it('changes only the prompt username rebuild fact when the user name changes', async () => {
    mocks.preferenceGet.mockImplementation((key: string) => (key === 'app.user.name' ? 'Alice' : undefined))
    const alice = await deriveSignature()

    mocks.preferenceGet.mockImplementation((key: string) => (key === 'app.user.name' ? 'Bob' : undefined))
    const bob = await deriveSignature()

    expect(bob.rebuildSignature).not.toBe(alice.rebuildSignature)
    expect(
      Object.keys(alice.rebuildFactFingerprints).filter(
        (name) => alice.rebuildFactFingerprints[name] !== bob.rebuildFactFingerprints[name]
      )
    ).toEqual(['promptUserName'])
  })

  it('changes only the prompt model name rebuild fact when the resolved Agent model name changes', async () => {
    const agent = {
      id: 'agent-1',
      model: 'provider-1::model-1',
      modelName: 'Model One',
      disabledTools: [],
      mcps: [],
      configuration: {}
    }
    mocks.getAgent.mockReturnValue(agent)
    const original = await deriveSignature()

    mocks.getAgent.mockReturnValue({ ...agent, modelName: 'Renamed Model' })
    const renamed = await deriveSignature()

    expect(renamed.rebuildSignature).not.toBe(original.rebuildSignature)
    expect(
      Object.keys(original.rebuildFactFingerprints).filter(
        (name) => original.rebuildFactFingerprints[name] !== renamed.rebuildFactFingerprints[name]
      )
    ).toEqual(['promptModelName'])
  })

  it('fingerprints the session override model name instead of the parent agent default', async () => {
    mocks.getSessionById.mockReturnValue({
      ...sessionWithWorkspace,
      model: 'provider-1::model-2'
    })
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      name: modelId === 'model-2' ? 'Override Model' : 'Default Model',
      apiModelId: `${modelId}-api`
    }))

    const withOverride = await deriveConnectionConfig('session-1')
    mocks.getSessionById.mockReturnValue(sessionWithWorkspace)
    const agentDefault = await deriveConnectionConfig('session-1')

    if (!withOverride.ok || !agentDefault.ok) throw new Error('expected ok derive')
    expect(withOverride.config.rebuildSignature).not.toBe(agentDefault.config.rebuildSignature)
    const changedFacts = Object.keys(agentDefault.config.rebuildFactFingerprints).filter(
      (name) => agentDefault.config.rebuildFactFingerprints[name] !== withOverride.config.rebuildFactFingerprints[name]
    )
    expect(changedFacts).toContain('modelId')
    expect(changedFacts).toContain('promptModelName')
  })

  it('changes only the proxy-environment rebuild fact when the effective Cherry proxy changes', async () => {
    mocks.getProxyEnvironment.mockReturnValue({ HTTP_PROXY: 'http://proxy-a.example.com:8080' })
    const first = await deriveSignature()

    mocks.getProxyEnvironment.mockReturnValue({ HTTP_PROXY: 'http://proxy-b.example.com:8080' })
    const changed = await deriveSignature()

    expect(changed.rebuildSignature).not.toBe(first.rebuildSignature)
    expect(
      Object.keys(first.rebuildFactFingerprints).filter(
        (name) => first.rebuildFactFingerprints[name] !== changed.rebuildFactFingerprints[name]
      )
    ).toEqual(['proxyEnvironment'])
  })

  it('keeps the rebuild signature stable for semantically equivalent proxy bypass variables', async () => {
    const proxyUrl = 'http://proxy.example.com:8080'
    mocks.getProxyEnvironment.mockReturnValue({
      HTTP_PROXY: proxyUrl,
      no_proxy: 'service.internal; localhost 127.0.0.1 ::1 [::1]'
    })
    const fromLowercase = await deriveSignature()

    mocks.getProxyEnvironment.mockReturnValue({
      HTTP_PROXY: proxyUrl,
      NO_PROXY: 'service.internal,localhost,127.0.0.1,::1'
    })
    const fromUppercase = await deriveSignature()

    expect(fromUppercase.rebuildSignature).toBe(fromLowercase.rebuildSignature)
    expect(fromUppercase.rebuildFactFingerprints.proxyEnvironment).toBe(
      fromLowercase.rebuildFactFingerprints.proxyEnvironment
    )
  })

  it('derives proxy rebuild facts from the provenance-aware login-shell snapshot', async () => {
    const currentProxyEnvironment = { HTTP_PROXY: 'http://current-cherry-proxy.example:7890' }
    mocks.getProxyEnvironment.mockReturnValue(currentProxyEnvironment)
    mocks.getClaudeCodeLoginShellEnvironment.mockResolvedValueOnce({
      SOCKS_PROXY: 'socks5://user-shell-proxy.example:1080'
    })
    const withUserShellProxy = await deriveSignature()

    mocks.getClaudeCodeLoginShellEnvironment.mockResolvedValueOnce({})
    const withoutUserShellProxy = await deriveSignature()

    expect(mocks.getClaudeCodeLoginShellEnvironment).toHaveBeenCalledWith(currentProxyEnvironment)
    expect(withUserShellProxy.rebuildSignature).not.toBe(withoutUserShellProxy.rebuildSignature)
    expect(withUserShellProxy.rebuildFactFingerprints.proxyEnvironment).not.toBe(
      withoutUserShellProxy.rebuildFactFingerprints.proxyEnvironment
    )
  })

  it('keeps the rebuild signature stable for semantically equivalent Agent bypass env vars', async () => {
    const proxyUrl = 'http://agent-proxy.example.com:8080'
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: {
        env_vars: {
          HTTP_PROXY: proxyUrl,
          no_proxy: 'service.internal; localhost 127.0.0.1 ::1 [::1]'
        }
      }
    })
    const fromLowercase = await deriveSignature()

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: {
        env_vars: {
          HTTP_PROXY: proxyUrl,
          NO_PROXY: 'service.internal,localhost,127.0.0.1,::1'
        }
      }
    })
    const fromUppercase = await deriveSignature()

    expect(fromUppercase.rebuildSignature).toBe(fromLowercase.rebuildSignature)
    expect(fromUppercase.rebuildFactFingerprints.proxyEnvironment).toBe(
      fromLowercase.rebuildFactFingerprints.proxyEnvironment
    )
  })

  it('reports only the proxy-environment rebuild fact when an Agent proxy URL changes', async () => {
    const agentWithProxy = (proxyUrl: string) => ({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { env_vars: { HTTP_PROXY: proxyUrl } }
    })
    mocks.getAgent.mockReturnValue(agentWithProxy('http://agent-proxy-a.example.com:8080'))
    const first = await deriveSignature()

    mocks.getAgent.mockReturnValue(agentWithProxy('http://agent-proxy-b.example.com:8080'))
    const changed = await deriveSignature()

    expect(changed.rebuildSignature).not.toBe(first.rebuildSignature)
    expect(
      Object.keys(first.rebuildFactFingerprints).filter(
        (name) => first.rebuildFactFingerprints[name] !== changed.rebuildFactFingerprints[name]
      )
    ).toEqual(['proxyEnvironment'])
  })

  it('invalidates the warm prompt when the bootstrap opt-out flips', async () => {
    const agent = {
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { bootstrap_disabled: false }
    }
    mocks.getAgent.mockReturnValue(agent)
    const enabled = await deriveSignature()
    mocks.getAgent.mockReturnValue({ ...agent, configuration: { bootstrap_disabled: true } })
    const disabled = await deriveSignature()
    expect(disabled.rebuildSignature).not.toBe(enabled.rebuildSignature)
    mocks.getAgent.mockReturnValue(agent)
    expect((await deriveSignature()).rebuildSignature).toBe(enabled.rebuildSignature)
  })

  it('rebuilds when task notification recipients change', async () => {
    mocks.getTurnTrustedNotifyChannels.mockReturnValue([{ id: 'channel-1', type: 'telegram' }])
    const first = await deriveSignature()
    mocks.getTurnTrustedNotifyChannels.mockReturnValue([{ id: 'channel-2', type: 'feishu' }])

    expect((await deriveSignature()).rebuildSignature).not.toBe(first.rebuildSignature)
  })

  it('changes the rebuild signature when model context metadata changes', async () => {
    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`,
      contextWindow: 128_000
    }))
    const original = await deriveSignature()

    mocks.getModelByKey.mockImplementation((_providerId: string, modelId: string) => ({
      id: modelId,
      apiModelId: `${modelId}-api`,
      contextWindow: 256_000
    }))
    const changed = await deriveSignature()

    expect(changed.rebuildSignature).not.toBe(original.rebuildSignature)
    expect(
      Object.keys(original.rebuildFactFingerprints).filter(
        (name) => original.rebuildFactFingerprints[name] !== changed.rebuildFactFingerprints[name]
      )
    ).toEqual(['contextWindow'])
  })

  it('rebuilds when browser control or browser permissions change', async () => {
    const originalGet = mocks.preferenceGet.getMockImplementation()
    const base = await deriveSignature()
    mocks.preferenceGet.mockImplementation((key) =>
      key === 'app.browser.agent_control.enabled' ? true : originalGet?.(key)
    )
    const enabled = await deriveSignature()
    expect(enabled.rebuildSignature).not.toBe(base.rebuildSignature)
  })

  it('changes the rebuild signature for each rebuild-group input', async () => {
    const base = await deriveSignature()

    mocks.findChannelBySessionId.mockReturnValue({ id: 'channel-1', sessionId: 'session-1', agentId: 'agent-1' })
    const channelChanged = await deriveSignature()
    expect(channelChanged.rebuildSignature).not.toBe(base.rebuildSignature)
    mocks.findChannelBySessionId.mockReturnValue(null)

    mocks.getSessionById.mockReturnValue({ ...sessionWithWorkspace, workspace: { type: 'user', path: '/elsewhere' } })
    const workspaceChanged = await deriveSignature()
    expect(workspaceChanged.rebuildSignature).not.toBe(base.rebuildSignature)
    mocks.getSessionById.mockReturnValue(sessionWithWorkspace)

    mocks.buildClaudeSkillScope.mockResolvedValue({ skills: ['new-skill'], skillRoots: [] })
    const skillsChanged = await deriveSignature()
    expect(skillsChanged.rebuildSignature).not.toBe(base.rebuildSignature)
    mocks.buildClaudeSkillScope.mockResolvedValue({ skills: ['new-skill'], skillRoots: ['/skills/new-skill'] })
    const skillRootsChanged = await deriveSignature()
    expect(skillRootsChanged.rebuildSignature).not.toBe(skillsChanged.rebuildSignature)
    mocks.buildClaudeSkillScope.mockResolvedValue({ skills: [], skillRoots: [] })

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      planModel: 'provider-1::model-2',
      disabledTools: [],
      mcps: [],
      configuration: {}
    })
    const planModelChanged = await deriveSignature()
    expect(planModelChanged.rebuildSignature).not.toBe(base.rebuildSignature)

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { bootstrap_completed: false }
    })
    const bootstrapChanged = await deriveSignature()
    expect(bootstrapChanged.rebuildSignature).not.toBe(base.rebuildSignature)

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: ['WebSearch'],
      mcps: [],
      configuration: {}
    })
    const disabledToolsChanged = await deriveSignature()
    expect(disabledToolsChanged.rebuildSignature).not.toBe(base.rebuildSignature)

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: ['mcp-1'],
      configuration: {}
    })
    mocks.findMcpServerByIdOrName.mockReturnValue({
      id: 'mcp-1',
      name: 'server',
      type: 'stdio',
      command: 'npx old-server'
    })
    const withMcp = await deriveSignature()
    expect(withMcp.rebuildSignature).not.toBe(base.rebuildSignature)

    // Same MCP id, edited definition — the definition facts must be signed, not just the id.
    mocks.findMcpServerByIdOrName.mockReturnValue({
      id: 'mcp-1',
      name: 'server',
      type: 'stdio',
      command: 'npx new-server'
    })
    const mcpDefinitionChanged = await deriveSignature()
    expect(mcpDefinitionChanged.rebuildSignature).not.toBe(withMcp.rebuildSignature)
    mocks.getMcpInstructions.mockReturnValueOnce({
      serverId: 'mcp-1',
      serverName: 'server',
      text: 'Use search before reading.',
      truncated: false
    })
    const instructionsArrived = await deriveSignature()
    expect(instructionsArrived.rebuildSignature).not.toBe(mcpDefinitionChanged.rebuildSignature)
  })

  it('fingerprints knowledge-base bindings as a set', async () => {
    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      knowledgeBaseIds: ['kb-b', 'kb-a'],
      configuration: {}
    })
    const bound = await deriveSignature()

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      knowledgeBaseIds: ['kb-a', 'kb-b'],
      configuration: {}
    })
    const reordered = await deriveSignature()

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      knowledgeBaseIds: ['kb-a'],
      configuration: {}
    })
    const unbound = await deriveSignature()

    expect(reordered.rebuildSignature).toBe(bound.rebuildSignature)
    expect(unbound.rebuildSignature).not.toBe(bound.rebuildSignature)
  })

  it('fingerprints composer knowledge selection only when the Agent has no static binding', async () => {
    const unselected = await deriveConnectionConfig('session-1', undefined, 'default', false, [])
    const selected = await deriveConnectionConfig('session-1', undefined, 'default', false, ['kb-selected'])
    if (!unselected.ok || !selected.ok) throw new Error('expected ok derive')
    expect(selected.config.rebuildSignature).not.toBe(unselected.config.rebuildSignature)

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      knowledgeBaseIds: ['kb-bound'],
      configuration: {}
    })
    const firstSelection = await deriveConnectionConfig('session-1', undefined, 'default', false, ['kb-a'])
    const secondSelection = await deriveConnectionConfig('session-1', undefined, 'default', false, ['kb-b'])
    if (!firstSelection.ok || !secondSelection.ok) throw new Error('expected ok derive')
    expect(secondSelection.config.rebuildSignature).toBe(firstSelection.config.rebuildSignature)
  })

  it('rebuilds across Plan Only and disabled tool changes while other permission mode changes stay live', async () => {
    const base = await deriveSignature()

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { permission_mode: 'acceptEdits' }
    })
    const policyChanged = await deriveSignature()

    expect(policyChanged.rebuildSignature).toBe(base.rebuildSignature)
    expect(policyChanged.live.toolPolicy).toEqual({
      permissionMode: 'acceptEdits',
      disabledTools: [],
      mcps: []
    })
    expect(base.live.toolPolicy.permissionMode).toBeNull()

    const plan = await deriveConnectionConfig(
      'session-1',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
      'plan'
    )
    if (!plan.ok) throw new Error('expected Plan Only configuration')
    expect(plan.config.rebuildSignature).not.toBe(policyChanged.rebuildSignature)

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: ['WebSearch'],
      mcps: [],
      configuration: { permission_mode: 'acceptEdits' }
    })
    const disabledToolsChanged = await deriveSignature()

    expect(disabledToolsChanged.rebuildSignature).not.toBe(policyChanged.rebuildSignature)
    expect(disabledToolsChanged.live.toolPolicy.disabledTools).toEqual(['WebSearch'])

    mocks.getAgent.mockReturnValue({
      id: 'agent-1',
      model: 'provider-1::model-1',
      disabledTools: [],
      mcps: [],
      configuration: { permission_mode: 'acceptEdits' }
    })
    const toolReenabled = await deriveSignature()
    expect(toolReenabled.rebuildSignature).toBe(policyChanged.rebuildSignature)
  })

  it('reports unroutable for deleted agents, missing workspaces and deleted provider rows', async () => {
    mocks.getAgent.mockReturnValue(undefined)
    expect(await deriveConnectionConfig('session-1')).toEqual({ ok: false, reason: 'unroutable' })

    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: 'provider-1::model-1', configuration: {} })
    mocks.getSessionById.mockReturnValue({ id: 'session-1', agentId: 'agent-1' })
    expect(await deriveConnectionConfig('session-1')).toEqual({ ok: false, reason: 'unroutable' })

    mocks.getSessionById.mockReturnValue(sessionWithWorkspace)
    mocks.getProviderByProviderId.mockImplementation(() => {
      throw new Error('Provider not found')
    })
    expect(await deriveConnectionConfig('session-1')).toEqual({ ok: false, reason: 'unroutable' })
  })

  it('serves a session model override after the agent default is cleared', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: null, disabledTools: [], mcps: [], configuration: {} })
    mocks.getSessionById.mockReturnValue({ ...sessionWithWorkspace, model: 'provider-1::model-1' })

    const result = await deriveConnectionConfig('session-1')
    expect(result.ok).toBe(true)
  })

  it('still reports unroutable when neither session override nor agent default provides a model', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: null, disabledTools: [], mcps: [], configuration: {} })
    mocks.getSessionById.mockReturnValue(sessionWithWorkspace)

    expect(await deriveConnectionConfig('session-1')).toEqual({ ok: false, reason: 'unroutable' })
  })

  it('builds a query request from the session override after the agent default is cleared', async () => {
    mocks.getAgent.mockReturnValue({ id: 'agent-1', model: null, disabledTools: [], mcps: [], configuration: {} })
    mocks.getSessionById.mockReturnValue({
      ...sessionWithWorkspace,
      model: 'provider-1::model-1'
    })
    mocks.getLastRuntimeResumeToken.mockReturnValue(null)
    mocks.resolveReasoningProfile.mockReturnValue({
      format: 'anthropic',
      wire: REASONING_FORMAT_PROFILES.anthropic.wire
    })
    mocks.resolveApiKey.mockReturnValue({
      value: 'api-key',
      apiKeySelection: { attribution: 'explicit', id: 'key-a', masked: 'api-****-key' }
    })
    mocks.apiGatewayGetAgentSessionUsageHeaders.mockReturnValue({
      'x-cherry-agent-session-id': 'session-1',
      'x-cherry-internal-usage-token': 'internal-token'
    })
    mocks.buildSessionSettings.mockResolvedValue({ env: {} })

    const request = await buildClaudeCodeQueryRequestForAgentSession('session-1')
    expect(request?.sdkModelId).toBe('provider-1:model-1-api')
    expect(mocks.buildSessionSettings).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'provider-1::model-1' }),
      expect.anything(),
      expect.objectContaining({ effectiveModelId: 'provider-1::model-1' }),
      expect.anything()
    )
  })
})
