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

import { resolveSessionLocalModelSelection, useLocalAgentModelSelection } from '../useLocalAgentModelSelection'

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
  localRuntime: { providerId: 'pi-provider', presetId: 'pi-acp', enabled: true, args: [], env: {} }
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

it('disables DeepSeek Harness global CLI gateway models and normalizes Cursor auto in session scope', () => {
  const dshConfig = { ...agent.localRuntime!, presetId: CodeCli.DEEPSEEK_HARNESS }
  const { result: dshResult } = renderHook(() =>
    useLocalAgentModelSelection(dshConfig, [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }], undefined, {
      scope: 'session'
    })
  )
  expect(dshResult.current.models.some((option) => option.source === 'gateway')).toBe(false)
  expect(dshResult.current.sourceRestrictions?.gateway).toBeTruthy()
  expect(dshResult.current.value).toBeUndefined()

  const cursorConfig = { ...agent.localRuntime!, presetId: 'cursor', nativeModel: 'auto' }
  const { result: agentScopeCursor } = renderHook(() =>
    useLocalAgentModelSelection(cursorConfig, [{ id: 'composer', name: 'Composer' }])
  )
  expect(agentScopeCursor.current.value).toBe('auto')
  expect(agentScopeCursor.current.followCliLabel).toBeUndefined()

  const { result: cursorExplicitAuto } = renderHook(() =>
    useLocalAgentModelSelection(cursorConfig, [{ id: 'composer', name: 'Composer' }], undefined, {
      scope: 'session'
    })
  )
  expect(cursorExplicitAuto.current.value).toBe('auto')
  expect(cursorExplicitAuto.current.followCliLabel).toBeTruthy()

  const { result: cursorDefaultFollow } = renderHook(() =>
    useLocalAgentModelSelection(
      { ...cursorConfig, nativeModel: undefined },
      [{ id: 'composer', name: 'Composer' }],
      undefined,
      { scope: 'session' }
    )
  )
  expect(cursorDefaultFollow.current.value).toBeUndefined()
  expect(cursorDefaultFollow.current.followCliLabel).toBeTruthy()

  expect(resolveSessionLocalModelSelection('cursor', undefined)).toBeUndefined()
  expect(resolveSessionLocalModelSelection('cursor', 'auto')).toEqual({ kind: 'native', modelId: 'auto' })
  expect(resolveSessionLocalModelSelection('cursor', 'composer')).toEqual({ kind: 'native', modelId: 'composer' })
  expect(resolveSessionLocalModelSelection('opencode', `gateway-model:${model.id}`)).toEqual({
    kind: 'cherry',
    modelId: model.id
  })
  expect(resolveSessionLocalModelSelection('opencode', 'gateway-model:custom:single-colon')).toBeUndefined()
})
