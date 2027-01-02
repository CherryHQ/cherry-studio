import { MockUseDataApiUtils, mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { renderHook, waitFor } from '@testing-library/react'
import { createElement, type PropsWithChildren } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { dataApiService } from '@data/DataApiService'
import { ipcApi } from '@renderer/ipc'
import type { CliConfigTarget } from '@shared/cliConfig'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import type { AgentEntity } from '@shared/data/types/agent'
import { createUniqueModelId } from '@shared/data/types/model'
import { CodeCli, DEEPSEEK_HARNESS_GATEWAY_ROUTE } from '@shared/types/codeCli'

import { useLocalAgentModelSelection } from '../useLocalAgentModelSelection'

const gatewayState = vi.hoisted(() => ({ start: vi.fn<() => Promise<boolean>>() }))
vi.mock('@renderer/hooks/useApiGateway', () => ({
  useApiGateway: () => ({
    apiGatewayConfig: { host: '127.0.0.1', port: 23333, apiKey: null },
    apiGatewayRunning: false,
    startApiGateway: gatewayState.start
  })
}))
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() }, useIpcOn: vi.fn() }))

const provider = {
  id: 'custom',
  name: 'Custom Provider',
  isEnabled: true,
  authType: 'api-key',
  endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://example.test' } }
}
const model = {
  id: createUniqueModelId('custom', 'claude-test'),
  name: 'Claude Test',
  capabilities: ['reasoning', 'function-call'],
  providerId: 'custom',
  endpointTypes: ['anthropic-messages']
}
const agent: AgentEntity = {
  createdAt: '',
  updatedAt: '',
  orderKey: 'a0',
  model: null,
  modelName: null,
  id: 'agent',
  type: 'local',
  name: 'Pi',
  localRuntime: { runtimeId: 'rt-pi', providerId: 'pi-provider', presetId: 'pi-acp', enabled: true, args: [], env: {} }
}
let disk: Map<CliConfigTarget, string>

afterEach(() => vi.unstubAllGlobals())
beforeEach(() => {
  vi.stubGlobal('__APP_EDITION__', 'global')
  gatewayState.start.mockResolvedValue(true)
  vi.stubGlobal('api', { preference: { get: vi.fn().mockResolvedValue('gateway-secret') } })
  disk = new Map([['pi-settings', '{"theme":"dark"}']])
  MockUseDataApiUtils.mockQueryData('/providers', [provider] as never)
  const query = mockUseQuery.getMockImplementation()!
  mockUseQuery.mockImplementation((path, options) =>
    path === '/models' ? { ...query(path, options), data: [model] } : query(path, options)
  )
  vi.mocked(dataApiService.get).mockImplementation(async (path) => {
    if (path === '/providers/custom') return provider as never
    if (path === '/providers/custom/api-keys')
      return { keys: [{ id: 'key', key: 'test-secret', isEnabled: true }] } as never
    if (path === `/models/${model.id}`) return model as never
    return undefined as never
  })
  vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
    if (route === 'code_cli.read_config') {
      const { targets } = input as { targets: CliConfigTarget[] }
      return {
        files: targets.map((target) => ({ target, path: `/test/${target}`, content: disk.get(target) ?? null }))
      }
    }
    if (route === 'ai.local_agents.select_model') {
      const selection = input as {
        nativeModel?: string
        sourceModelId?: string
        sourceModelViaGateway?: boolean
      }
      return {
        ...agent,
        localRuntime: {
          ...agent.localRuntime,
          nativeModel: selection.nativeModel,
          sourceModelId: selection.sourceModelId,
          sourceModelViaGateway: selection.sourceModelViaGateway
        }
      }
    }
    throw new Error(`Unexpected route ${route}`)
  })
})

it('offers only native models and Cherry models through the gateway', () => {
  const { result } = renderHook(() =>
    useLocalAgentModelSelection(agent.localRuntime, [
      {
        id: 'anthropic/native',
        name: 'Native',
        registryModel: { id: 'registry-id', capabilities: ['function-call'], inputModalities: ['text', 'image'] }
      }
    ])
  )
  expect(result.current.models.find((option) => option.id === 'anthropic/native')?.tags).toEqual([
    'image-recognition',
    'function-call'
  ])
  const gatewayOption = result.current.models.find((option) => option.source === 'gateway')
  expect(gatewayOption?.group).toBe('Custom Provider')
  expect(gatewayOption?.tags).toEqual(['reasoning', 'function-call'])
  expect(result.current.models.map(({ id, source }) => ({ id, source }))).toEqual([
    { id: 'anthropic/native', source: 'native' },
    { id: `gateway-model:${model.id}`, source: 'gateway' }
  ])
})

it('preserves source preset identity on copied provider options and selected fallback', () => {
  const copiedProvider = { ...provider, id: 'dashscope-work', name: 'Work', presetProviderId: 'dashscope' }
  const copiedModel = {
    ...model,
    id: 'dashscope-work::qwen3' as const,
    name: 'Qwen3',
    providerId: 'dashscope-work',
    apiModelId: 'qwen3'
  }
  MockUseDataApiUtils.mockQueryData('/providers', [copiedProvider] as never)
  const query = mockUseQuery.getMockImplementation()!
  mockUseQuery.mockImplementation((path, options) =>
    path === '/models' ? { ...query(path, options), data: [copiedModel] } : query(path, options)
  )
  const { result, rerender } = renderHook((config) => useLocalAgentModelSelection(config, []), {
    initialProps: agent.localRuntime
  })

  expect(result.current.models.find((option) => option.source === 'gateway')).toMatchObject({
    providerId: 'dashscope-work',
    presetProviderId: 'dashscope',
    group: 'Work'
  })

  const fallbackId = 'dashscope-work::removed' as const
  rerender({ ...agent.localRuntime!, sourceModelId: fallbackId, sourceModelViaGateway: true })
  expect(result.current.models.find((option) => option.id === `gateway-model:${fallbackId}`)).toMatchObject({
    providerId: 'dashscope-work',
    presetProviderId: 'dashscope',
    group: 'Work'
  })
})

it.each([
  ['antigravity-acp', 'gemini'],
  ['cursor', 'composer']
] as const)('selects advertised %s models while keeping gateway models unavailable', async (presetId, id) => {
  const config = { ...agent.localRuntime!, presetId }
  const { result } = renderHook(() => useLocalAgentModelSelection(config, [{ id, name: id }]))
  expect(result.current.sourceRestrictions?.native).toBeUndefined()
  expect(result.current.sourceRestrictions?.gateway).toBeTruthy()
  const selected = await result.current.select(agent, id)
  expect(selected?.localRuntime?.nativeModel).toBe(id)
  await expect(result.current.select(agent, 'gateway-model:missing')).rejects.toThrow()
})

it('rejects stale direct-provider selections without changing CLI files', async () => {
  const { result } = renderHook(() => useLocalAgentModelSelection(agent.localRuntime, []))
  await expect(result.current.select(agent, `cherry-model:${model.id}`)).rejects.toThrow()
  expect([...disk]).toEqual([['pi-settings', '{"theme":"dark"}']])
})

it('saves and clears a launch-only gateway model without writing shared CLI files', async () => {
  const config = { ...agent.localRuntime!, presetId: 'deepagents' }
  const { result, rerender } = renderHook((current) => useLocalAgentModelSelection(current, []), {
    initialProps: config
  })
  const gatewayModel = result.current.models.find((entry) => entry.source === 'gateway')!
  const selected = await result.current.select({ ...agent, localRuntime: config }, gatewayModel.id)
  expect(selected?.localRuntime).toMatchObject({ sourceModelId: model.id, sourceModelViaGateway: true })
  rerender({ ...config, sourceModelId: model.id, sourceModelViaGateway: true })
  expect(result.current.value).toBe(gatewayModel.id)
  const cleared = await result.current.select(selected!)
  expect(cleared?.localRuntime?.sourceModelId).toBeUndefined()
  expect([...disk]).toEqual([['pi-settings', '{"theme":"dark"}']])
})

it('binds a Cherry model on the Agent alone, without starting the gateway or touching CLI files', async () => {
  const native = [{ id: 'anthropic/native', name: 'Native' }]
  const { result, rerender } = renderHook((config) => useLocalAgentModelSelection(config, native), {
    initialProps: agent.localRuntime
  })
  const selected = await result.current.select(agent, `gateway-model:${model.id}`)
  expect(selected?.localRuntime).toMatchObject({ sourceModelId: model.id, sourceModelViaGateway: true })
  expect(gatewayState.start).not.toHaveBeenCalled()
  expect([...disk]).toEqual([['pi-settings', '{"theme":"dark"}']])
  rerender(selected!.localRuntime)
  expect(result.current.value).toBe(`gateway-model:${model.id}`)
  const restored = await result.current.select(selected!, 'anthropic/native')
  expect(restored?.localRuntime).toMatchObject({ nativeModel: 'anthropic/native' })
  expect(restored?.localRuntime?.sourceModelId).toBeUndefined()
})

it('offers no Cherry models to an agent Cherry cannot bind at launch', async () => {
  const config = { ...agent.localRuntime!, presetId: 'factory-droid' }
  const { result } = renderHook(() => useLocalAgentModelSelection(config, [{ id: 'native', name: 'native' }]))
  expect(result.current.models.some((option) => option.source === 'gateway')).toBe(false)
  await expect(result.current.select(agent, `gateway-model:${model.id}`)).rejects.toThrow()
})

it.each(['saved agent', 'active DeepSeek Harness session'] as const)(
  'keeps the unavailable Cloud model disabled for a %s',
  async (selection) => {
    const cloudModel = (name: string) => ({
      ...model,
      id: createUniqueModelId(CHERRY_CLOUD_PROVIDER_ID, name),
      name,
      providerId: CHERRY_CLOUD_PROVIDER_ID
    })
    const available = cloudModel('available')
    const saved = cloudModel('saved')
    const delisted = cloudModel('delisted')
    MockUseDataApiUtils.mockQueryData('/providers', [
      provider,
      { ...provider, id: CHERRY_CLOUD_PROVIDER_ID, name: 'CherryAI' }
    ] as never)
    const query = mockUseQuery.getMockImplementation()!
    mockUseQuery.mockImplementation((path, options) =>
      path === '/models' ? { ...query(path, options), data: [model, available, saved, delisted] } : query(path, options)
    )
    vi.mocked(ipcApi.request).mockResolvedValue({
      status: { scopeId: selection },
      models: {
        freshness: 'fresh',
        value: {
          entitledModelIds: [available.id],
          gatewayAvailableModelIds: [available.id],
          availableModelIds: { agent: [], general: [] }
        }
      }
    })
    const activeModel = JSON.stringify([DEEPSEEK_HARNESS_GATEWAY_ROUTE, `${CHERRY_CLOUD_PROVIDER_ID}:saved`])
    const existingSession = selection === 'active DeepSeek Harness session'
    const config = existingSession
      ? { ...agent.localRuntime!, presetId: CodeCli.DEEPSEEK_HARNESS }
      : { ...agent.localRuntime!, sourceModelViaGateway: true, sourceModelId: saved.id }
    const { result } = renderHook(
      () =>
        useLocalAgentModelSelection(
          config,
          existingSession ? [{ id: activeModel, name: saved.name }] : [],
          existingSession ? activeModel : undefined
        ),
      {
        wrapper: ({ children }: PropsWithChildren) =>
          createElement(SWRConfig, { value: { provider: () => new Map() } }, children)
      }
    )

    await waitFor(() => expect(result.current.models.map(({ name }) => name)).toContain(available.name))
    expect(result.current.models.map(({ name }) => name)).not.toContain(delisted.name)
    expect(result.current.models.find(({ id }) => id === result.current.value)).toMatchObject({
      name: saved.name,
      restriction: expect.any(String)
    })
    await expect(result.current.select(agent, result.current.value)).rejects.toThrow()
  }
)

it('uses binding-scoped selection for custom DeepSeek Harness profiles without mutating shared CLI preferences', async () => {
  const customDshAgent: AgentEntity = {
    ...agent,
    id: 'dsh-profile',
    name: 'DSH Profile',
    configuration: {},
    localRuntime: {
      runtimeId: 'rt-dsh',
      providerId: 'dsh-provider',
      presetId: CodeCli.DEEPSEEK_HARNESS,
      enabled: true,
      args: [],
      env: {}
    }
  }
  const baseDshAgent: AgentEntity = {
    ...customDshAgent,
    id: 'dsh-base',
    name: 'DSH Base',
    configuration: undefined
  }
  vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
    if (route === 'ai.local_agents.select_model') {
      const selection = input as { sourceModelId?: string; sourceModelViaGateway?: boolean }
      return {
        ...customDshAgent,
        localRuntime: {
          ...customDshAgent.localRuntime,
          sourceModelId: selection.sourceModelId,
          sourceModelViaGateway: selection.sourceModelViaGateway
        }
      }
    }
    if (route === 'deepseek_harness.select_gateway_model') return undefined
    throw new Error(`Unexpected route ${route}`)
  })

  const { result: customResult } = renderHook(() =>
    useLocalAgentModelSelection(customDshAgent.localRuntime, [], undefined, { bindingScoped: true })
  )
  await customResult.current.select(customDshAgent, `gateway-model:${model.id}`)
  expect(ipcApi.request).toHaveBeenCalledWith('ai.local_agents.select_model', {
    agentId: customDshAgent.id,
    nativeModel: undefined,
    sourceModelId: model.id,
    sourceModelViaGateway: true
  })
  expect(ipcApi.request).not.toHaveBeenCalledWith('deepseek_harness.select_gateway_model', expect.anything())

  vi.mocked(ipcApi.request).mockClear()
  const { result: baseResult } = renderHook(() => useLocalAgentModelSelection(baseDshAgent.localRuntime, []))
  await baseResult.current.select(baseDshAgent, `gateway-model:${model.id}`)
  expect(ipcApi.request).toHaveBeenCalledWith('deepseek_harness.select_gateway_model', {
    uniqueModelId: model.id
  })
})

it('hides and rejects Cherry gateway models for custom DeepSeek Harness profiles inheriting non-default args', async () => {
  const nonDefaultDshAgent: AgentEntity = {
    ...agent,
    id: 'dsh-non-default-profile',
    name: 'DSH Non-Default Profile',
    configuration: {},
    localRuntime: {
      runtimeId: 'rt-dsh',
      providerId: 'dsh-provider',
      presetId: CodeCli.DEEPSEEK_HARNESS,
      enabled: true,
      args: ['--profile', 'custom'],
      env: {}
    }
  }
  const explicitDefaultDshAgent: AgentEntity = {
    ...nonDefaultDshAgent,
    id: 'dsh-default-profile',
    name: 'DSH Default Profile',
    localRuntime: {
      ...nonDefaultDshAgent.localRuntime!,
      args: ['--profile', 'acp']
    }
  }
  vi.mocked(ipcApi.request).mockClear()
  const { result: nonDefaultResult } = renderHook(() =>
    useLocalAgentModelSelection(nonDefaultDshAgent.localRuntime, [], undefined, { bindingScoped: true })
  )
  expect(nonDefaultResult.current.models.some((option) => option.source === 'gateway')).toBe(false)
  expect(nonDefaultResult.current.sourceRestrictions?.gateway).toBeTruthy()
  await expect(nonDefaultResult.current.select(nonDefaultDshAgent, `gateway-model:${model.id}`)).rejects.toThrow()
  expect(ipcApi.request).not.toHaveBeenCalledWith('ai.local_agents.select_model', expect.anything())
  expect(ipcApi.request).not.toHaveBeenCalledWith('deepseek_harness.select_gateway_model', expect.anything())

  vi.mocked(ipcApi.request).mockClear()
  vi.mocked(ipcApi.request).mockImplementation(async (route, input) => {
    if (route === 'ai.local_agents.select_model') {
      const selection = input as { sourceModelId?: string; sourceModelViaGateway?: boolean }
      return {
        ...explicitDefaultDshAgent,
        localRuntime: {
          ...explicitDefaultDshAgent.localRuntime,
          sourceModelId: selection.sourceModelId,
          sourceModelViaGateway: selection.sourceModelViaGateway
        }
      }
    }
    throw new Error(`Unexpected route ${route}`)
  })
  const { result: defaultResult } = renderHook(() =>
    useLocalAgentModelSelection(explicitDefaultDshAgent.localRuntime, [], undefined, { bindingScoped: true })
  )
  expect(defaultResult.current.models.some((option) => option.source === 'gateway')).toBe(true)
  await defaultResult.current.select(explicitDefaultDshAgent, `gateway-model:${model.id}`)
  expect(ipcApi.request).toHaveBeenCalledWith('ai.local_agents.select_model', {
    agentId: explicitDefaultDshAgent.id,
    nativeModel: undefined,
    sourceModelId: model.id,
    sourceModelViaGateway: true
  })
  expect(ipcApi.request).not.toHaveBeenCalledWith('deepseek_harness.select_gateway_model', expect.anything())
})

it('hides and rejects Cherry gateway models when a custom DeepSeek Harness profile sets DSH_HOME in profile env_vars', async () => {
  const profileEnvDshAgent: AgentEntity = {
    ...agent,
    id: 'dsh-profile-env-home',
    name: 'DSH Profile Env Home',
    configuration: {
      env_vars: { DSH_HOME: '/tmp/profile-dsh-home' }
    },
    localRuntime: {
      runtimeId: 'rt-dsh',
      providerId: 'dsh-provider',
      presetId: CodeCli.DEEPSEEK_HARNESS,
      enabled: true,
      args: [],
      env: {}
    }
  }
  vi.mocked(ipcApi.request).mockClear()
  const { result } = renderHook(() =>
    useLocalAgentModelSelection(profileEnvDshAgent.localRuntime, [], undefined, {
      bindingScoped: true,
      profileEnv: profileEnvDshAgent.configuration?.env_vars
    })
  )
  expect(result.current.models.some((option) => option.source === 'gateway')).toBe(false)
  expect(result.current.sourceRestrictions?.gateway).toBeTruthy()
  await expect(result.current.select(profileEnvDshAgent, `gateway-model:${model.id}`)).rejects.toThrow()
  expect(ipcApi.request).not.toHaveBeenCalledWith('ai.local_agents.select_model', expect.anything())
  expect(ipcApi.request).not.toHaveBeenCalledWith('deepseek_harness.select_gateway_model', expect.anything())
})
