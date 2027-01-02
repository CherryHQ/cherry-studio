import { mockPreferenceState } from '@test-mocks/renderer/PreferenceService'
import { MockUseCacheUtils } from '@test-mocks/renderer/useCache'
import { mockUseQuery } from '@test-mocks/renderer/useDataApi'
import { render, renderHook, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { PropsWithChildren } from 'react'
import { SWRConfig } from 'swr'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ipcApi } from '@renderer/ipc'
import { getLocalAgentCliToolId, LOCAL_AGENT_PRESETS, LOCAL_CLI_AGENT_PRESETS } from '@shared/ai/localAgent'
import { getCliConfigTargets } from '@shared/cliConfig'
import { CHERRY_CLOUD_PROVIDER_ID } from '@shared/data/presets/cherryai'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli } from '@shared/types/codeCli'

import { LocalAgentCliConfig } from '../components/LocalAgentCliConfig'
import { ManagedLocalAgentDetails } from '../components/ManagedLocalAgentDetails'
import { useManagedLocalAgentDetails } from '../hooks/useManagedLocalAgentDetails'

vi.mock('@renderer/components/LazyCodeEditor', () => ({
  LazyCodeEditor: ({ value }: { value: string }) => <textarea aria-label="config" value={value} readOnly />
}))
vi.unmock('@cherrystudio/ui')
vi.mock('@renderer/ipc', () => ({ ipcApi: { request: vi.fn() }, useIpcOn: vi.fn() }))
vi.mock('@renderer/hooks/useMiniAppPopup', () => ({ useMiniAppPopup: () => ({ openSmartMiniApp: vi.fn() }) }))
vi.mock('@renderer/hooks/useApiGateway', () => ({
  useApiGateway: () => ({
    apiGatewayConfig: { host: '127.0.0.1', port: 23333, apiKey: null },
    apiGatewayRunning: false,
    startApiGateway: vi.fn()
  })
}))
const modelId = 'deepseek::deepseek-chat' as const
const model = {
  id: modelId,
  providerId: 'deepseek',
  apiModelId: 'deepseek-chat',
  name: 'DeepSeek Chat',
  isEnabled: true,
  endpointTypes: ['openai-chat-completions'],
  capabilities: [],
  supportsStreaming: true,
  isHidden: false
}

function WithIsolatedSwrCache({ children }: PropsWithChildren) {
  return <SWRConfig value={{ provider: () => new Map() }}>{children}</SWRConfig>
}

beforeEach(() => {
  vi.clearAllMocks()
  MockUseCacheUtils.resetMocks()
  mockPreferenceState.set('feature.code_cli.configs', {})
  mockPreferenceState.set('chat.default_model_id', null)
  const providers: Array<{
    id: string
    presetProviderId?: string
    name: string
    isEnabled: boolean
    authType: string
    authOptional: boolean
    apiKeys: never[]
    endpointConfigs: Record<string, { baseUrl: string }>
  }> = [
    {
      id: 'deepseek',
      presetProviderId: 'deepseek',
      name: 'DeepSeek',
      isEnabled: true,
      authType: 'api-key',
      authOptional: true,
      apiKeys: [],
      endpointConfigs: {
        'anthropic-messages': { baseUrl: 'https://api.deepseek.com/anthropic' },
        'openai-chat-completions': { baseUrl: 'https://api.deepseek.com' }
      }
    }
  ]
  providers.push({ ...providers[0], id: 'team-gateway', name: 'Team Gateway', presetProviderId: undefined })
  const models = [
    model,
    {
      ...model,
      providerId: 'team-gateway',
      apiModelId: 'vendor/deepseek-chat',
      id: 'team-gateway::vendor/deepseek-chat'
    },
    { ...model, id: 'deepseek::deepseek-pro', apiModelId: 'deepseek-pro', name: 'DeepSeek Pro', group: 'My favorites' }
  ]
  mockUseQuery.mockImplementation((path) => ({
    data: (path === '/providers' ? providers : path === '/models' ? models : undefined) as never,
    isLoading: false,
    isRefreshing: false,
    error: undefined,
    refetch: vi.fn().mockResolvedValue(undefined),
    mutate: vi.fn()
  }))
  vi.mocked(ipcApi.request).mockImplementation(async (route) =>
    route === 'deepseek_harness.start' ? { success: true, url: 'http://127.0.0.1:43123' } : { success: true }
  )
})

describe('managed local Agent details', () => {
  beforeEach(() => {
    const getRect = HTMLElement.prototype.getBoundingClientRect
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.matches('[data-slot="scroll-area-viewport"], .dynamic-virtual-list')
        ? new DOMRect(0, 0, 400, 320)
        : getRect.call(this)
    })
  })

  afterEach(() => vi.restoreAllMocks())

  it('waits for Cloud entitlement before enabling OpenClaw launch with a Cloud default model', async () => {
    const cloudId = `${CHERRY_CLOUD_PROVIDER_ID}::cloud-default` as const
    mockPreferenceState.set('chat.default_model_id', cloudId)
    const query = mockUseQuery.getMockImplementation()!
    mockUseQuery.mockImplementation((path, options) => {
      const result = query(path, options)
      if (path === '/providers') {
        return {
          ...result,
          data: [{ id: CHERRY_CLOUD_PROVIDER_ID, name: 'CherryAI', isEnabled: true, apiKeys: [] }] as never
        }
      }
      if (path === '/models') {
        return { ...result, data: [{ ...model, providerId: CHERRY_CLOUD_PROVIDER_ID, id: cloudId }] as never }
      }
      return result
    })
    const receipt = Promise.withResolvers<unknown>()
    vi.mocked(ipcApi.request).mockImplementation(async (route) =>
      route === 'cherry_cloud.account.get' ? receipt.promise : { success: true }
    )
    const { result } = renderHook(() => useManagedLocalAgentDetails(CodeCli.OPENCLAW), {
      wrapper: WithIsolatedSwrCache
    })

    expect(result.current.webUi.canLaunch).toBe(false)
    receipt.resolve({
      status: { scopeId: 'openclaw-default-model' },
      models: {
        freshness: 'fresh',
        value: {
          entitledModelIds: [cloudId],
          gatewayAvailableModelIds: [cloudId],
          availableModelIds: { agent: [], general: [] }
        }
      }
    })
    await waitFor(() => expect(result.current.webUi.canLaunch).toBe(true))
  })

  it('exposes the native settings file declared by each file-backed model preset', () => {
    const missing = LOCAL_CLI_AGENT_PRESETS.flatMap(({ id, modelConfig }) => {
      if (!modelConfig) return []
      const targets = getCliConfigTargets(getLocalAgentCliToolId(id) ?? id)
      return targets.some((target) => target === modelConfig.target) ? [] : [{ id, target: modelConfig.target }]
    })
    expect(missing).toEqual([])
  })

  it('lets the user stop an owned OpenClaw gateway after its health probe fails', async () => {
    const tool = CodeCli.OPENCLAW
    MockUseCacheUtils.setSharedCacheValue('feature.openclaw.gateway_owned', true)
    MockUseCacheUtils.setSharedCacheValue('feature.openclaw.gateway_status', 'stopped')

    render(
      <ManagedLocalAgentDetails
        tool={tool}
        preset={LOCAL_AGENT_PRESETS.find((preset) => preset.id === tool)}
        detection={{ presetId: tool, path: '/usr/local/bin/openclaw', source: 'system' }}
        installing={false}
        onInstall={vi.fn()}
        onNavigate={vi.fn()}
        onCancelNavigation={vi.fn()}
        onSaved={vi.fn()}
      />
    )

    const stop = screen.getByRole('button', { name: '停止服务' })
    expect(stop).toBeEnabled()
    expect(screen.queryByRole('button', { name: '打开 WebUI' })).not.toBeInTheDocument()
    await userEvent.click(stop)
    expect(ipcApi.request).toHaveBeenCalledWith('openclaw.stop_gateway')
  })

  it('groups gateway models by provider', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(320)
    const tool = CodeCli.DEEPSEEK_HARNESS
    render(
      <ManagedLocalAgentDetails
        tool={tool}
        preset={LOCAL_AGENT_PRESETS.find((preset) => preset.id === tool)}
        detection={{ presetId: tool, path: '/usr/local/bin/tool', source: 'system' }}
        installing={false}
        onInstall={vi.fn()}
        onNavigate={vi.fn()}
        onCancelNavigation={vi.fn()}
        onSaved={vi.fn()}
      />
    )
    const list = within(screen.getByRole('region', { name: '模型' }))
    const deepSeek = list.getByRole('button', { name: '深度求索', expanded: true })
    expect(list.getAllByRole('button', { name: /DeepSeek Chat/ })).toHaveLength(2)
    await userEvent.click(deepSeek)
    expect(list.getByRole('button', { name: 'Team Gateway', expanded: true })).toBeVisible()
    expect(list.getAllByRole('button', { name: /DeepSeek Chat/ })).toHaveLength(1)
    expect(list.queryByRole('button', { name: /DeepSeek Pro/ })).toBeNull()
  })

  it('preserves preset identity for copied provider models in managed options', () => {
    const copiedProvider = {
      id: 'dashscope-work',
      name: 'Work',
      isEnabled: true,
      authType: 'api-key',
      authOptional: true,
      apiKeys: [],
      presetProviderId: 'dashscope',
      endpointConfigs: {
        'openai-chat-completions': { baseUrl: 'https://example.test' }
      }
    }
    const copiedModel = {
      ...model,
      id: 'dashscope-work::qwen3' as const,
      providerId: 'dashscope-work',
      apiModelId: 'qwen3',
      name: 'Qwen3'
    }
    const query = mockUseQuery.getMockImplementation()!
    mockUseQuery.mockImplementation((path, options) => {
      const result = query(path, options)
      if (path === '/providers') return { ...result, data: [copiedProvider] as never }
      if (path === '/models') return { ...result, data: [copiedModel] as never }
      return result
    })
    const { result } = renderHook(() => useManagedLocalAgentDetails(CodeCli.DEEPSEEK_HARNESS), {
      wrapper: WithIsolatedSwrCache
    })

    expect(result.current.modelList.models).toEqual([
      expect.objectContaining({
        providerId: 'dashscope-work',
        presetProviderId: 'dashscope',
        group: 'Work',
        name: 'Qwen3'
      })
    ])
  })

  it.each([CodeCli.OPENCLAW, CodeCli.DEEPSEEK_HARNESS] as const)(
    'keeps the saved unavailable Cloud model disabled for %s',
    async (tool) => {
      vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(320)
      const savedId = `${CHERRY_CLOUD_PROVIDER_ID}::old` as const
      const availableId = `${CHERRY_CLOUD_PROVIDER_ID}::available` as const
      mockPreferenceState.set('feature.code_cli.configs', {
        [tool]: {
          current: CLI_API_GATEWAY_PROVIDER_ID,
          providers: { [CLI_API_GATEWAY_PROVIDER_ID]: { modelId: savedId } }
        }
      })
      const query = mockUseQuery.getMockImplementation()!
      mockUseQuery.mockImplementation((path, options) => {
        const result = query(path, options)
        if (path === '/providers') {
          return {
            ...result,
            data: [{ id: CHERRY_CLOUD_PROVIDER_ID, name: 'CherryAI', isEnabled: true, apiKeys: [] }] as never
          }
        }
        if (path === '/models') {
          return {
            ...result,
            data: [
              { ...model, providerId: CHERRY_CLOUD_PROVIDER_ID, id: savedId, name: 'Saved Cloud' },
              { ...model, providerId: CHERRY_CLOUD_PROVIDER_ID, id: availableId, name: 'Available Cloud' },
              {
                ...model,
                providerId: CHERRY_CLOUD_PROVIDER_ID,
                id: `${CHERRY_CLOUD_PROVIDER_ID}::gone`,
                name: 'Other Old Cloud'
              }
            ] as never
          }
        }
        return result
      })
      vi.mocked(ipcApi.request).mockImplementation(async (route) =>
        route === 'cherry_cloud.account.get'
          ? {
              status: { scopeId: `cloud-${tool}` },
              models: {
                freshness: 'fresh',
                value: {
                  entitledModelIds: [availableId],
                  gatewayAvailableModelIds: [availableId],
                  availableModelIds: { agent: [], general: [] }
                }
              }
            }
          : { success: true }
      )
      render(
        <ManagedLocalAgentDetails
          tool={tool}
          preset={LOCAL_AGENT_PRESETS.find((preset) => preset.id === tool)}
          detection={{ presetId: tool, path: '/usr/local/bin/tool', source: 'system' }}
          installing={false}
          onInstall={vi.fn()}
          onNavigate={vi.fn()}
          onCancelNavigation={vi.fn()}
          onSaved={vi.fn()}
        />,
        { wrapper: WithIsolatedSwrCache }
      )
      const list = within(screen.getByRole('region', { name: '模型' }))
      expect(await list.findByRole('button', { name: /Available Cloud/ })).toBeEnabled()
      const saved = list.getByRole('button', { name: /Saved Cloud/, pressed: true })
      expect(saved).toBeDisabled()
      expect(list.queryByRole('button', { name: /Other Old Cloud/ })).not.toBeInTheDocument()
    }
  )

  it.each([CodeCli.OPENCLAW, CodeCli.DEEPSEEK_HARNESS] as const)(
    'opens %s native files without requiring a selected Cherry model',
    async (tool) => {
      const target = tool === CodeCli.OPENCLAW ? 'openclaw-config' : 'dsh-settings'
      const path = tool === CodeCli.OPENCLAW ? '/home/test/.openclaw/openclaw.json' : '/home/test/.dsh/settings.yaml'
      const content = tool === CodeCli.OPENCLAW ? '{"gateway":{"port":18790}}' : 'agent-presets:\n  default: standard\n'
      vi.mocked(ipcApi.request).mockImplementation(async (route) =>
        route === 'code_cli.read_config'
          ? {
              files: [
                {
                  target,
                  path,
                  content
                }
              ]
            }
          : { success: true }
      )
      render(
        <ManagedLocalAgentDetails
          tool={tool}
          preset={LOCAL_AGENT_PRESETS.find((preset) => preset.id === tool)}
          detection={{ presetId: tool, path: '/usr/local/bin/tool', source: 'system' }}
          cliConfigEntry={<LocalAgentCliConfig tool={tool} />}
          installing={false}
          onInstall={vi.fn()}
          onNavigate={vi.fn()}
          onCancelNavigation={vi.fn()}
          onSaved={vi.fn()}
        />
      )
      await userEvent.click(screen.getByRole('button', { name: 'CLI 配置文件' }))
      const dialog = await screen.findByRole('dialog')
      expect(within(dialog).getByText(path)).toBeVisible()
      expect(within(dialog).queryByRole('combobox')).not.toBeInTheDocument()
    }
  )
})
