import type * as NodeChildProcess from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

import { MockMainPreferenceServiceExport, MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import { parse } from 'yaml'

import { BaseService } from '@main/core/lifecycle'
import { t } from '@main/i18n'
import type * as ProcessRunner from '@main/utils/processRunner'
import type { Model } from '@shared/data/types/model'
import { ENDPOINT_TYPE } from '@shared/data/types/model'
import type { Provider } from '@shared/data/types/provider'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli } from '@shared/types/codeCli'

import type * as DeepSeekHarnessConfigModule from '../config'

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  executeCommand: vi.fn(),
  isWin: false,
  appGet: vi.fn(),
  appGetPath: vi.fn(),
  spawn: vi.fn(),
  writeConfig: vi.fn(),
  rollbackConfig: vi.fn(),
  providerGet: vi.fn(),
  providerList: vi.fn(),
  providerGetApiKeys: vi.fn(),
  modelGet: vi.fn(),
  modelList: vi.fn(),
  gatewayStart: vi.fn(),
  gatewayEnsureKey: vi.fn(),
  gatewayGetConfig: vi.fn(),
  gatewayCreateScoped: vi.fn(),
  broadcast: vi.fn(),
  setShared: vi.fn(),
  loggerWarn: vi.fn()
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof NodeChildProcess>()),
  execFile: mocks.execFile
}))
vi.mock('@application', () => ({ application: { get: mocks.appGet, getPath: mocks.appGetPath } }))
vi.mock('@data/services/ProviderService', () => ({
  providerService: {
    getByProviderId: mocks.providerGet,
    getApiKeysForRuntime: mocks.providerGetApiKeys,
    list: mocks.providerList
  }
}))
vi.mock('@data/services/ModelService', () => ({ modelService: { getByKey: mocks.modelGet, list: mocks.modelList } }))
vi.mock('@main/core/platform', () => ({
  get isWin() {
    return mocks.isWin
  }
}))
vi.mock('@main/utils/processRunner', async (importOriginal) => ({
  ...(await importOriginal<typeof ProcessRunner>()),
  crossPlatformSpawn: mocks.spawn,
  executeCommand: mocks.executeCommand
}))
vi.mock('@main/utils/shellEnv', () => ({
  getRawShellEnv: vi.fn(async () => ({
    PATH: '/system/bin',
    CHERRY_STUDIO_CODEMATE_481BD06FDD6C_API_KEY: 'stale-inherited-key',
    CHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY: 'stale-gateway-key',
    CHERRY_STUDIO_CODEMATE_USER_API_KEY: 'unrelated'
  })),
  refreshShellEnv: vi.fn(async () => ({ PATH: '/managed/bin' }))
}))
vi.mock('@logger', () => ({
  loggerService: { withContext: () => ({ info: vi.fn(), warn: mocks.loggerWarn, error: vi.fn(), debug: vi.fn() }) }
}))
vi.mock('../config', async () => {
  const actual = await vi.importActual<typeof DeepSeekHarnessConfigModule>('../config')
  return {
    ...actual,
    writeDeepSeekHarnessConfig: mocks.writeConfig,
    rollbackDeepSeekHarnessConfig: mocks.rollbackConfig
  }
})

const { DeepSeekHarnessService } = await import('../DeepSeekHarnessService')

class FakeChild extends EventEmitter {
  override once(event: string, listener: (...args: unknown[]) => void): this {
    if (event === 'spawn' && this.pid) queueMicrotask(() => this.emit('spawn'))
    return super.once(event, listener)
  }

  stdout = new PassThrough()
  stderr = new PassThrough()
  pid: number
  exitCode: number | null = null
  signalCode: NodeJS.Signals | null = null

  constructor(pid: number) {
    super()
    this.pid = pid
  }

  close(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return
    this.exitCode = code
    this.signalCode = signal
    this.emit('close', code, signal)
  }
}

const provider = {
  id: 'anthropic',
  name: 'Anthropic',
  authType: 'api-key',
  isEnabled: true,
  authOptional: false,
  apiKeys: [{ id: 'key', isEnabled: true }],
  reportsActualCost: false,
  settings: {},
  endpointConfigs: { [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: 'https://api.anthropic.com' } }
} as Provider

const model = {
  id: 'anthropic::claude-sonnet',
  providerId: 'anthropic',
  apiModelId: 'claude-sonnet',
  name: 'Claude Sonnet',
  capabilities: [],
  supportsStreaming: true,
  isEnabled: true,
  isHidden: false,
  endpointTypes: [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]
} as Model

const startInput = {
  mode: 'direct' as const,
  uniqueModelId: 'anthropic::claude-sonnet' as const,
  agentPreset: 'inherit' as const,
  permissionMode: 'workspace-write' as const
}

const { ProcessManager } = await import('@main/services/process')
let processManager: InstanceType<typeof ProcessManager>

describe('DeepSeekHarnessService', () => {
  const children: FakeChild[] = []
  let processKill: MockInstance<typeof process.kill>

  beforeEach(() => {
    BaseService.resetInstances()
    processManager = new ProcessManager()
    vi.clearAllMocks()
    mocks.isWin = false
    children.length = 0
    mocks.appGetPath.mockImplementation((key: string) => {
      if (key === 'external.deepseek_harness.config') return '/mock/home/.dsh'
      if (key === 'feature.deepseek_harness.workspace') return '/mock/userData/Data/DeepSeekHarness/Workspace'
      throw new Error(`Unexpected application.getPath(${key})`)
    })
    mocks.executeCommand.mockResolvedValue('')
    mocks.execFile.mockImplementation(
      (
        _file: string,
        _args: string[],
        _options: object,
        callback: (error: Error | null, stdout: string, stderr: string) => void
      ) => callback(null, '', '')
    )
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'BinaryManager') {
        return {
          getToolSnapshots: vi.fn(async () => ({
            dsh: { availability: { source: 'system', path: '/usr/local/bin/dsh' } }
          }))
        }
      }
      if (name === 'ApiGatewayService') {
        return {
          start: mocks.gatewayStart,
          ensureValidApiKey: mocks.gatewayEnsureKey,
          getCurrentConfig: mocks.gatewayGetConfig,
          createScopedCredential: mocks.gatewayCreateScoped
        }
      }
      if (name === 'PreferenceService') return MockMainPreferenceServiceExport.preferenceService
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    mocks.providerGet.mockReturnValue(provider)
    mocks.providerList.mockReturnValue([provider])
    mocks.modelList.mockReturnValue([model])
    mocks.providerGetApiKeys.mockReturnValue([{ id: 'key', key: 'sk-direct', isEnabled: true }])
    mocks.modelGet.mockReturnValue(model)
    mocks.writeConfig.mockResolvedValue({
      credentials: { path: '/mock/home/.dsh/.credentials.yaml', written: 'written credentials' },
      settings: { path: '/mock/home/.dsh/settings.yaml', written: 'written settings' },
      profile: { path: '/mock/home/.dsh/cordis.patch.yml', written: 'written profile' },
      headless: { path: '/mock/home/.dsh/profiles/headless/cordis.patch.yml', written: 'written headless profile' }
    })
    mocks.rollbackConfig.mockResolvedValue(true)
    mocks.gatewayCreateScoped.mockImplementation(async ({ agentSessionId }) => ({
      baseUrl: 'http://127.0.0.1:45555',
      apiKey: `test-key-${agentSessionId}`,
      dispose: vi.fn()
    }))
    mocks.gatewayStart.mockResolvedValue(undefined)
    mocks.gatewayEnsureKey.mockResolvedValue('gateway-key')
    mocks.gatewayGetConfig.mockReturnValue({ host: '127.0.0.1', port: 23333 })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ status: 200, body: { cancel: vi.fn(async () => undefined) } }))
    )
    processKill = vi.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      const child = children.find((candidate) => -candidate.pid === pid)
      const closeSignal = signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM'
      if (child) queueMicrotask(() => child.close(null, closeSignal))
      return true
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function spawnChild(action: (child: FakeChild) => void): FakeChild {
    const child = new FakeChild(41000 + children.length)
    children.push(child)
    mocks.spawn.mockImplementationOnce(() => {
      queueMicrotask(() => action(child))
      return child
    })
    return child
  }

  it('rejects raw configuration writes while its managed service is running', async () => {
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    const service = new DeepSeekHarnessService()
    await service.start(startInput)
    const write = vi.fn(async () => undefined)
    try {
      await expect(service.writeConfigFiles(write)).rejects.toThrow('DeepSeek Harness')
      expect(write).not.toHaveBeenCalled()
    } finally {
      await service.stop()
    }
  })

  it('serializes concurrent starts into one child and confirms the ready URL with HTTP 200', async () => {
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    const service = new DeepSeekHarnessService()
    const [first, second] = await Promise.all([service.start(startInput), service.start(startInput)])

    expect(first).toEqual({ success: true, url: 'http://127.0.0.1:43123' })
    expect(second).toEqual(first)
    expect(mocks.spawn).toHaveBeenCalledOnce()
    expect(mocks.writeConfig).toHaveBeenCalledTimes(2)
    expect(mocks.spawn).toHaveBeenCalledWith(
      '/usr/local/bin/dsh',
      ['web', '--host', '127.0.0.1', '--port', '0', '--no-open'],
      expect.objectContaining({ cwd: '/mock/userData/Data/DeepSeekHarness/Workspace', detached: true })
    )
    expect(mocks.spawn.mock.calls[0][2].env).not.toHaveProperty('CHERRY_STUDIO_CODEMATE_481BD06FDD6C_API_KEY')
    expect(mocks.spawn.mock.calls[0][2].env).not.toHaveProperty('CHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY')
    expect(mocks.spawn.mock.calls[0][2].env).toHaveProperty('CHERRY_STUDIO_CODEMATE_USER_API_KEY', 'unrelated')
    expect(mocks.spawn.mock.calls[0][2].env).toHaveProperty('DSH_PERMISSION_MODE', 'workspace-write')
    expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:43123/', expect.anything())
    await service.stop()
  })

  it('probes and returns the complete authenticated URL printed by dsh 0.1.2-rc.1', async () => {
    vi.useFakeTimers()
    const token = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'
    const readyUrl = `http://127.0.0.1:43123/?token=${token}`
    vi.mocked(fetch).mockResolvedValueOnce({
      status: 303,
      headers: new Headers({ location: '/' }),
      body: { cancel: vi.fn(async () => undefined) }
    } as unknown as Response)
    spawnChild((child) => {
      child.stdout.write('dsh web: http://127.0.0.1:43123/?token=abcdefghijklmnop')
      child.stdout.write('qrstuvwxyzABCDEFGHIJKLMNOPQ\n')
    })
    const service = new DeepSeekHarnessService()
    const start = service.start(startInput)

    await vi.advanceTimersByTimeAsync(30_000)

    await expect(start).resolves.toEqual({ success: true, url: readyUrl })
    expect(fetch).toHaveBeenCalledWith(readyUrl, expect.objectContaining({ redirect: 'manual' }))
    await service.stop()
  })

  it.each([
    ['./', 'relative form emitted by dsh 0.1.7-rc.2'],
    ['http://127.0.0.1:43123/', 'absolute form targeting the same root resource']
  ])('exchanges the token for a 303 whose Location resolves to the root: %s (%s)', async (location) => {
    vi.useFakeTimers()
    const token = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'
    const readyUrl = `http://127.0.0.1:43123/?token=${token}`
    vi.mocked(fetch).mockResolvedValueOnce({
      status: 303,
      headers: new Headers({ location }),
      body: { cancel: vi.fn(async () => undefined) }
    } as unknown as Response)
    spawnChild((child) => {
      child.stdout.write('dsh web: http://127.0.0.1:43123/?token=abcdefghijklmnop')
      child.stdout.write('qrstuvwxyzABCDEFGHIJKLMNOPQ\n')
    })
    const service = new DeepSeekHarnessService()
    const start = service.start(startInput)

    await vi.advanceTimersByTimeAsync(30_000)

    await expect(start).resolves.toEqual({ success: true, url: readyUrl })
    await service.stop()
  })

  it('does not accept a 303 whose Location resolves elsewhere', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      status: 303,
      headers: new Headers({ location: '/admin' }),
      body: { cancel: vi.fn(async () => undefined) }
    } as unknown as Response)
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))

    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result).toEqual({
      success: false,
      message: expect.stringContaining('Web UI returned HTTP 303')
    })
  })

  it.each([
    'https://127.0.0.1:43123/?token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
    'http://localhost:43123/?token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
    'http://2130706433:43123/?token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
    'http://127.0.0.1:0/?token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
    'http://127.0.0.1:65536/?token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
    'http://127.0.0.1:43123/admin?token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ',
    'http://127.0.0.1:43123/?token=',
    'http://127.0.0.1:43123/?token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ&token=duplicate',
    'http://127.0.0.1:43123/?token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ&debug=true',
    'http://127.0.0.1:43123/?token=abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ#fragment'
  ])('rejects an unsafe ready URL: %s', async (readyUrl) => {
    spawnChild((child) => {
      child.stdout.write(`dsh web: ${readyUrl}\n`)
      queueMicrotask(() => child.close(1, null))
    })

    await expect(new DeepSeekHarnessService().start(startInput)).resolves.toMatchObject({ success: false })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('does not accept an unauthenticated 401 response as readiness', async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      status: 401,
      body: { cancel: vi.fn(async () => undefined) }
    } as unknown as Response)
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))

    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result).toEqual({
      success: false,
      message: expect.stringContaining('Web UI returned HTTP 401')
    })
  })

  it('redacts the launch token from startup diagnostics and process-error logs', async () => {
    const token = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'
    const readyUrl = `http://127.0.0.1:43123/?token=${token}`
    vi.mocked(fetch).mockRejectedValueOnce(new Error(`request failed for ${readyUrl}`))
    const child = spawnChild((process) => process.stdout.write(`dsh web: ${readyUrl}\n`))
    const result = await new DeepSeekHarnessService().start(startInput)
    child.emit('error', new Error(`socket failed for ${readyUrl}`))

    expect(result).toEqual({ success: false, message: expect.stringContaining('<redacted>') })
    expect(JSON.stringify(result)).not.toContain(token)
    const logged = JSON.stringify(mocks.loggerWarn.mock.calls)
    expect(logged).toContain('<redacted>')
    expect(logged).not.toContain(token)
  })

  it('restarts only the managed child when its launch permission changes', async () => {
    const firstChild = spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    const secondChild = spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43124\n'))
    const service = new DeepSeekHarnessService()

    await expect(service.start(startInput)).resolves.toMatchObject({ success: true })
    await expect(service.start({ ...startInput, permissionMode: 'read-only' })).resolves.toEqual({
      success: true,
      url: 'http://127.0.0.1:43124'
    })

    expect(processKill).toHaveBeenCalledWith(-firstChild.pid, 'SIGTERM')
    expect(mocks.spawn).toHaveBeenCalledTimes(2)
    expect(mocks.spawn.mock.calls[1][2].env).toHaveProperty('DSH_PERMISSION_MODE', 'read-only')
    expect(secondChild.exitCode).toBeNull()
    await service.stop()
  })

  it('applies native defaults without starting a WebUI process', async () => {
    const service = new DeepSeekHarnessService()
    await service.applyModel(startInput)
    expect(mocks.writeConfig).toHaveBeenCalledWith(
      '/mock/home/.dsh',
      expect.objectContaining({ modelId: 'claude-sonnet' })
    )
    expect(mocks.writeConfig.mock.calls[0][1]).not.toHaveProperty('supportsDeveloperRole')
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(service.getStatus()).toEqual({ status: 'stopped' })
  })

  it.each([false, true])(
    'propagates endpoint dialect.developerRole (%s) into direct DSH OpenAI projections',
    async (developerRole) => {
      const openAiProvider = {
        ...provider,
        id: 'relay',
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        endpointConfigs: {
          [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: {
            baseUrl: 'https://relay.example/v1',
            ...(developerRole ? { dialect: { developerRole: true } } : {})
          }
        }
      }
      const openAiModel = {
        ...model,
        id: 'relay::deepseek-r1',
        providerId: 'relay',
        apiModelId: 'deepseek-r1',
        endpointTypes: [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]
      }
      mocks.providerGet.mockReturnValue(openAiProvider)
      mocks.modelGet.mockReturnValue(openAiModel)

      await new DeepSeekHarnessService().applyModel({
        ...startInput,
        uniqueModelId: 'relay::deepseek-r1'
      })

      expect(mocks.writeConfig).toHaveBeenCalledWith(
        '/mock/home/.dsh',
        expect.objectContaining({
          protocol: 'openai-completions',
          modelId: 'deepseek-r1',
          supportsDeveloperRole: developerRole
        })
      )
    }
  )

  async function withGatewayHome(
    run: (context: {
      home: string
      preferences: typeof MockMainPreferenceServiceExport.preferenceService
    }) => Promise<void>
  ) {
    const preferences = MockMainPreferenceServiceExport.preferenceService
    const previous = preferences.get('feature.code_cli.configs')
    const dir = await mkdtemp(path.join(tmpdir(), 'dsh-gateway-'))
    const home = path.join(dir, 'home')
    mocks.appGetPath.mockImplementation((key: string, file?: string) => {
      if (key === 'external.deepseek_harness.config') return home
      if (key === 'feature.deepseek_harness.workspace') return path.join(dir, 'workspace')
      if (key === 'app.temp') return path.join(dir, file ?? '')
      throw new Error(`Unexpected application.getPath(${key})`)
    })
    await mkdir(home)
    await writeFile(path.join(home, 'cordis.patch.yml'), USER_PROFILE)
    try {
      await run({ home, preferences })
    } finally {
      await preferences.set('feature.code_cli.configs', previous ?? {})
      await rm(dir, { recursive: true, force: true })
    }
  }

  const USER_PROFILE = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      another-route:',
    '        api: openai-responses',
    '        baseURL: https://example.org'
  ].join('\n')
  const route = 'cherry-studio-codemate-gateway'

  it('saves a gateway selection with only its agent preset, without the user-facing gateway', async () => {
    await withGatewayHome(async ({ home, preferences }) => {
      const settings = { agentPreset: 'code', permissionMode: 'read-only' }
      await preferences.set('feature.code_cli.configs', {
        [CodeCli.DEEPSEEK_HARNESS]: {
          current: null,
          providers: { [CLI_API_GATEWAY_PROVIDER_ID]: { modelId: null, config: settings } }
        }
      })
      await new DeepSeekHarnessService().selectGatewayModel(startInput.uniqueModelId)

      expect(preferences.get('feature.code_cli.configs')?.[CodeCli.DEEPSEEK_HARNESS]).toEqual({
        current: CLI_API_GATEWAY_PROVIDER_ID,
        providers: { [CLI_API_GATEWAY_PROVIDER_ID]: { modelId: startInput.uniqueModelId, config: settings } }
      })
      expect(parse(await readFile(path.join(home, 'settings.yaml'), 'utf8'))).toEqual({
        'agent-presets': { default: 'code' }
      })
      expect(await readFile(path.join(home, 'cordis.patch.yml'), 'utf8')).toBe(USER_PROFILE)
      await expect(readFile(path.join(home, '.credentials.yaml'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(mocks.gatewayStart).not.toHaveBeenCalled()
      expect(mocks.gatewayEnsureKey).not.toHaveBeenCalled()
    })
  })

  it('gives concurrent ACP sessions their own gateway credential and patch, leaving the DSH home unchanged', async () => {
    await withGatewayHome(async ({ home }) => {
      const service = new DeepSeekHarnessService()
      await service.selectGatewayModel(startInput.uniqueModelId)
      const [first, second] = await Promise.all([service.prepareAgent('first'), service.prepareAgent('second')])
      expect(first?.gateway?.env.CHERRY_DSH_GATEWAY_API_KEY).toBe('test-key-first')
      expect(second?.gateway?.env.CHERRY_DSH_GATEWAY_API_KEY).toBe('test-key-second')
      expect(first?.gateway?.patchPath).not.toBe(second?.gateway?.patchPath)
      expect(mocks.gatewayCreateScoped.mock.calls.map(([scope]) => scope)).toEqual(
        ['first', 'second'].map((agentSessionId) => ({
          paths: ['/v1/chat/completions'],
          model: 'anthropic:claude-sonnet',
          agentSessionId
        }))
      )
      for (const launch of [first, second]) {
        expect(launch?.nativeModel).toBe(JSON.stringify([route, 'anthropic:claude-sonnet']))
        const overlay = await readFile(launch!.gateway!.patchPath, 'utf8')
        expect(overlay).not.toContain(launch!.gateway!.env.CHERRY_DSH_GATEWAY_API_KEY)
        expect(parse(overlay)).toEqual([
          { id: 'acp', config: { provider: route, model: 'anthropic:claude-sonnet' } },
          {
            id: 'llm-pi-ai',
            config: {
              providers: {
                'another-route': { api: 'openai-responses', baseURL: 'https://example.org' },
                [route]: expect.objectContaining({
                  baseURL: 'http://127.0.0.1:45555/v1',
                  apiKeyEnv: 'CHERRY_DSH_GATEWAY_API_KEY',
                  models: [expect.objectContaining({ id: 'anthropic:claude-sonnet' })]
                })
              }
            }
          }
        ])
      }
      expect(await readFile(path.join(home, 'cordis.patch.yml'), 'utf8')).toBe(USER_PROFILE)
      await first!.gateway!.dispose()
      await expect(readFile(first!.gateway!.patchPath)).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(readFile(second!.gateway!.patchPath)).resolves.toBeDefined()
      await second!.gateway!.dispose()

      await expect(service.prepareAgent()).rejects.toThrow(t('deepseek_harness.gateway_requires_default_profile'))
    })
  })

  it('prepares session-scoped gateway or native overrides without mutating global preferences or enabling modelSwitch', async () => {
    await withGatewayHome(async ({ home, preferences }) => {
      const pollutedProfile = [
        USER_PROFILE,
        `      ${route}:`,
        '        apiKeyEnv: CHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY',
        '        models:',
        '          - id: openai:legacy-model',
        '            name: Legacy'
      ].join('\n')
      await writeFile(path.join(home, 'cordis.patch.yml'), pollutedProfile)
      const saved = {
        [CodeCli.DEEPSEEK_HARNESS]: {
          current: CLI_API_GATEWAY_PROVIDER_ID,
          providers: {
            [CLI_API_GATEWAY_PROVIDER_ID]: { modelId: 'anthropic::previous' as const, config: { agentPreset: 'code' } }
          }
        }
      }
      await preferences.set('feature.code_cli.configs', saved)
      const service = new DeepSeekHarnessService()
      const other = { ...model, id: 'anthropic::other', apiModelId: 'other', name: 'Other model' }
      mocks.modelList.mockReturnValue([other, model])

      const cherry = await service.prepareAgent('session-cherry', {
        kind: 'cherry',
        modelId: startInput.uniqueModelId
      })
      expect(cherry?.nativeModel).toBe(JSON.stringify([route, 'anthropic:claude-sonnet']))
      expect(cherry?.gateway?.modelSwitch).toBeUndefined()
      expect(cherry?.gateway?.contextWindow).toBe(model.contextWindow)
      const overlay = parse(await readFile(cherry!.gateway!.patchPath, 'utf8'))
      expect(overlay[0]).toEqual({ id: 'acp', config: { provider: route, model: 'anthropic:claude-sonnet' } })
      expect(overlay[1].config.providers[route].models.map((entry: { id: string }) => entry.id)).toEqual([
        'anthropic:claude-sonnet'
      ])
      expect(overlay[1].config.providers['another-route']).toEqual({
        api: 'openai-responses',
        baseURL: 'https://example.org'
      })
      expect(preferences.get('feature.code_cli.configs')).toEqual(saved)
      expect(await readFile(path.join(home, 'cordis.patch.yml'), 'utf8')).toBe(pollutedProfile)
      await cherry!.gateway!.dispose()

      const native = await service.prepareAgent('session-native', {
        kind: 'native',
        modelId: '["deepseek","deepseek-chat"]'
      })
      expect(native).toBeUndefined()
      expect(mocks.writeConfig).not.toHaveBeenCalled()
    })
  })

  it('keeps an available historical model in the ACP catalog when the selected model changes', async () => {
    await withGatewayHome(async () => {
      const previous = {
        ...model,
        id: 'anthropic::previous',
        apiModelId: 'previous',
        name: 'Previous model',
        contextWindow: 0,
        reasoning: { selectableEfforts: ['high', 'ultra'] }
      }
      mocks.modelList.mockReturnValue([previous, model])
      const service = new DeepSeekHarnessService()
      await service.selectGatewayModel(startInput.uniqueModelId)
      const launch = await service.prepareAgent('resume')
      try {
        const [acp, llm] = parse(await readFile(launch!.gateway!.patchPath, 'utf8'))
        expect(acp.config).toMatchObject({ model: 'anthropic:claude-sonnet' })
        expect(llm.config.providers[route].models).toEqual(
          expect.arrayContaining([
            { id: 'anthropic:previous', name: 'Previous model', input: ['text'], reasoningEfforts: { high: 'high' } },
            expect.objectContaining({ id: 'anthropic:claude-sonnet' })
          ])
        )
        expect(mocks.gatewayCreateScoped.mock.lastCall?.[0]).toMatchObject({ model: 'anthropic:claude-sonnet' })
      } finally {
        await launch?.gateway?.dispose()
      }
    })
  })

  it('keeps the previous selection when the agent preset cannot be written', async () => {
    await withGatewayHome(async ({ home, preferences }) => {
      const saved = {
        [CodeCli.DEEPSEEK_HARNESS]: {
          current: CLI_API_GATEWAY_PROVIDER_ID,
          providers: {
            [CLI_API_GATEWAY_PROVIDER_ID]: { modelId: 'anthropic::previous' as const, config: { agentPreset: 'code' } }
          }
        }
      }
      await preferences.set('feature.code_cli.configs', saved)
      await mkdir(path.join(home, 'settings.yaml'))
      await expect(new DeepSeekHarnessService().selectGatewayModel(startInput.uniqueModelId)).rejects.toThrow()
      expect(preferences.get('feature.code_cli.configs')).toEqual(saved)
    })
  })

  it('uses an enabled API key obtained through CherryIN-style OAuth in direct mode', async () => {
    mocks.providerGet.mockReturnValue({ ...provider, authType: 'oauth' })
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    const service = new DeepSeekHarnessService()

    await expect(service.start(startInput)).resolves.toEqual({ success: true, url: 'http://127.0.0.1:43123' })
    expect(mocks.writeConfig).toHaveBeenCalledWith(
      '/mock/home/.dsh',
      expect.objectContaining({ credentialValue: 'sk-direct' })
    )
    await service.stop()
  })

  it('does not expose provider request headers through the DeepSeek Harness settings route', async () => {
    mocks.providerGet.mockReturnValue({
      ...provider,
      settings: { extraHeaders: { Authorization: 'Bearer header-secret', 'x-api-key': 'header-secret' } }
    })
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    const service = new DeepSeekHarnessService()

    await expect(service.start(startInput)).resolves.toMatchObject({ success: true })
    expect(mocks.writeConfig.mock.calls[0][1]).not.toHaveProperty('headers')
    await service.stop()
  })

  it('rejects direct mode when an OAuth-obtained API key is no longer available', async () => {
    mocks.providerGet.mockReturnValue({ ...provider, authType: 'oauth' })
    mocks.providerGetApiKeys.mockReturnValue([])

    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result).toEqual({ success: false, message: 'Provider anthropic has no enabled API key' })
    expect(mocks.writeConfig).not.toHaveBeenCalled()
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('rejects OAuth-only direct mode even when stale key metadata is present', async () => {
    mocks.providerGet.mockReturnValue({
      ...provider,
      authType: 'oauth',
      authMethods: ['oauth'],
      authOptional: true
    })
    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result).toEqual({ success: false, message: 'This provider must be used through the Unified Gateway' })
    expect(mocks.writeConfig).not.toHaveBeenCalled()
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('runs the WebUI on a service-scoped credential that lives until the process stops', async () => {
    await withGatewayHome(async ({ home }) => {
      const disposals: string[] = []
      let issued = 0
      mocks.gatewayCreateScoped.mockImplementation(async () => {
        const apiKey = `service-key-${++issued}`
        return { baseUrl: 'http://127.0.0.1:45555', apiKey, dispose: () => disposals.push(apiKey) }
      })
      const input = { ...startInput, mode: 'gateway' as const, agentPreset: 'code' as const }
      const service = new DeepSeekHarnessService()
      spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
      await expect(service.start(input)).resolves.toMatchObject({ success: true })

      const [, args, options] = mocks.spawn.mock.calls[0] as [string, string[], { env: NodeJS.ProcessEnv }]
      const patchPath = args[args.indexOf('--patch') + 1]
      expect(args[0]).toBe('web')
      expect(options.env.CHERRY_DSH_GATEWAY_API_KEY).toBe('service-key-1')
      expect(parse(await readFile(patchPath, 'utf8'))[0]).toEqual({
        id: 'agent-default-model',
        config: { provider: route, model: 'anthropic:claude-sonnet' }
      })
      expect(mocks.gatewayCreateScoped).toHaveBeenCalledWith({
        paths: ['/v1/chat/completions'],
        model: 'anthropic:claude-sonnet'
      })
      expect(mocks.gatewayStart).not.toHaveBeenCalled()
      expect(mocks.writeConfig).not.toHaveBeenCalled()
      expect(await readFile(path.join(home, 'cordis.patch.yml'), 'utf8')).toBe(USER_PROFILE)

      await expect(service.start(input)).resolves.toMatchObject({ success: true })
      expect(mocks.spawn).toHaveBeenCalledOnce()

      mocks.modelGet.mockReturnValue({ ...model, apiModelId: 'claude-opus' })
      spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43124\n'))
      await expect(service.start({ ...input, uniqueModelId: 'anthropic::claude-opus' })).resolves.toMatchObject({
        success: true
      })
      expect(mocks.spawn).toHaveBeenCalledTimes(2)
      expect(disposals).toEqual(['service-key-1'])
      await expect(readFile(patchPath)).rejects.toMatchObject({ code: 'ENOENT' })

      await service.stop()
      expect(disposals).toEqual(['service-key-1', 'service-key-2'])
    })
  })

  it('fails fast with a repair action when the managed install is missing dsh-scope (#19313)', async () => {
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'PreferenceService') return MockMainPreferenceServiceExport.preferenceService
      if (name === 'BinaryManager') {
        return {
          getToolSnapshots: vi.fn(async () => ({
            dsh: {
              availability: { source: 'mise', path: '/mock/mise/shims/dsh', version: '0.1.1-rc.2' },
              application: { status: 'broken', version: '0.1.1-rc.2' }
            }
          })),
          isToolPeerMissing: vi.fn(async () => true)
        }
      }
      if (name === 'ApiGatewayService') {
        return {
          start: mocks.gatewayStart,
          ensureValidApiKey: mocks.gatewayEnsureKey,
          getCurrentConfig: mocks.gatewayGetConfig
        }
      }
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.message).toContain('@deepseek-ai/dsh-scope')
      expect(result.message).toContain('@deepseek-ai/dsh-agent-loop')
      expect(result.message).toContain('Code → DeepSeek Harness → Install')
    }
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(mocks.writeConfig).not.toHaveBeenCalled()
  })

  it('localizes the missing-peer repair action instead of hardcoding English (#19313)', async () => {
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'PreferenceService') return MockMainPreferenceServiceExport.preferenceService
      if (name === 'BinaryManager') {
        return {
          getToolSnapshots: vi.fn(async () => ({
            dsh: {
              availability: { source: 'mise', path: '/mock/mise/shims/dsh', version: '0.1.1-rc.2' },
              application: { status: 'broken', version: '0.1.1-rc.2' }
            }
          })),
          isToolPeerMissing: vi.fn(async () => true)
        }
      }
      if (name === 'ApiGatewayService') {
        return {
          start: mocks.gatewayStart,
          ensureValidApiKey: mocks.gatewayEnsureKey,
          getCurrentConfig: mocks.gatewayGetConfig
        }
      }
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    MockMainPreferenceServiceUtils.setPreferenceValue('app.language', 'zh-CN')
    try {
      const result = await new DeepSeekHarnessService().start(startInput)

      expect(result.success).toBe(false)
      if (!result.success) {
        // Package identifiers stay literal; the surrounding guidance is localized.
        expect(result.message).toContain('@deepseek-ai/dsh-scope')
        expect(result.message).toContain('@deepseek-ai/dsh-agent-loop')
        expect(result.message).toContain('托管的 DeepSeek Harness 安装不完整')
        expect(result.message).not.toContain('Managed DeepSeek Harness installation is incomplete')
      }
    } finally {
      MockMainPreferenceServiceUtils.setPreferenceValue('app.language', null)
    }
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(mocks.writeConfig).not.toHaveBeenCalled()
  })

  it('fails fast when the managed install state cannot be determined (#19313)', async () => {
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'PreferenceService') return MockMainPreferenceServiceExport.preferenceService
      if (name === 'BinaryManager') {
        return {
          getToolSnapshots: vi.fn(async () => ({
            dsh: {
              availability: { source: 'mise', path: '/mock/mise/shims/dsh' },
              application: { status: 'unknown', reason: 'query_failed' }
            }
          }))
        }
      }
      if (name === 'ApiGatewayService') {
        return {
          start: mocks.gatewayStart,
          ensureValidApiKey: mocks.gatewayEnsureKey,
          getCurrentConfig: mocks.gatewayGetConfig
        }
      }
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.message).toContain('Cannot determine DeepSeek Harness state')
    }
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('preserves a working system executable when the managed copy is broken (#19313)', async () => {
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'BinaryManager') {
        return {
          getToolSnapshots: vi.fn(async () => ({
            dsh: {
              availability: { source: 'system', path: '/usr/local/bin/dsh' },
              application: { status: 'broken', version: '0.1.1-rc.2' }
            }
          }))
        }
      }
      if (name === 'ApiGatewayService') {
        return {
          start: mocks.gatewayStart,
          ensureValidApiKey: mocks.gatewayEnsureKey,
          getCurrentConfig: mocks.gatewayGetConfig
        }
      }
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    const service = new DeepSeekHarnessService()

    await expect(service.start(startInput)).resolves.toEqual({
      success: true,
      url: 'http://127.0.0.1:43123'
    })
    expect(mocks.spawn).toHaveBeenCalledWith('/usr/local/bin/dsh', expect.arrayContaining(['web']), expect.anything())
    await service.stop()
  })

  it('preserves a working system executable when the managed query fails (#19313)', async () => {
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'BinaryManager') {
        return {
          getToolSnapshots: vi.fn(async () => ({
            dsh: {
              availability: { source: 'system', path: '/usr/local/bin/dsh' },
              application: { status: 'unknown', reason: 'query_failed', message: 'mise ls boom' }
            }
          }))
        }
      }
      if (name === 'ApiGatewayService') {
        return {
          start: mocks.gatewayStart,
          ensureValidApiKey: mocks.gatewayEnsureKey,
          getCurrentConfig: mocks.gatewayGetConfig
        }
      }
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    const service = new DeepSeekHarnessService()

    await expect(service.start(startInput)).resolves.toEqual({
      success: true,
      url: 'http://127.0.0.1:43123'
    })
    expect(mocks.spawn).toHaveBeenCalledWith('/usr/local/bin/dsh', expect.arrayContaining(['web']), expect.anything())
    await service.stop()
  })

  it('carries a verified peer failure with no fallback into an actionable repair (#19313)', async () => {
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'PreferenceService') return MockMainPreferenceServiceExport.preferenceService
      if (name === 'BinaryManager') {
        return {
          getToolSnapshots: vi.fn(async () => ({
            dsh: {
              availability: { source: 'none' },
              application: { status: 'broken', version: '0.1.1-rc.2' }
            }
          })),
          isToolPeerMissing: vi.fn(async () => true)
        }
      }
      if (name === 'ApiGatewayService') {
        return {
          start: mocks.gatewayStart,
          ensureValidApiKey: mocks.gatewayEnsureKey,
          getCurrentConfig: mocks.gatewayGetConfig
        }
      }
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.message).toContain('@deepseek-ai/dsh-scope')
      expect(result.message).toContain('@deepseek-ai/dsh-agent-loop')
      expect(result.message).toContain('Code → DeepSeek Harness → Install')
    }
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(mocks.writeConfig).not.toHaveBeenCalled()
  })

  it('reports a generic runnable error for a shim-only broken install without naming the peer (#19313)', async () => {
    // An intact tree with a missing shim shares the same `broken` + `none`
    // snapshot as a verified peer loss. Only a verified peer may name
    // `dsh-scope`; otherwise keep the Install guidance with a generic message.
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'PreferenceService') return MockMainPreferenceServiceExport.preferenceService
      if (name === 'BinaryManager') {
        return {
          getToolSnapshots: vi.fn(async () => ({
            dsh: {
              availability: { source: 'none' },
              application: { status: 'broken', version: '0.1.1-rc.2' }
            }
          })),
          isToolPeerMissing: vi.fn(async () => false)
        }
      }
      if (name === 'ApiGatewayService') {
        return {
          start: mocks.gatewayStart,
          ensureValidApiKey: mocks.gatewayEnsureKey,
          getCurrentConfig: mocks.gatewayGetConfig
        }
      }
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.message).toContain('Code → DeepSeek Harness → Install')
      expect(result.message).not.toContain('dsh-scope')
    }
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(mocks.writeConfig).not.toHaveBeenCalled()
  })

  it('reports a generic runnable error for a managed mise broken install when the peer is present (#19313)', async () => {
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'ProcessManager') return processManager
      if (name === 'PreferenceService') return MockMainPreferenceServiceExport.preferenceService
      if (name === 'BinaryManager') {
        return {
          getToolSnapshots: vi.fn(async () => ({
            dsh: {
              availability: { source: 'mise', path: '/mock/mise/shims/dsh', version: '0.1.1-rc.2' },
              application: { status: 'broken', version: '0.1.1-rc.2' }
            }
          })),
          isToolPeerMissing: vi.fn(async () => false)
        }
      }
      if (name === 'ApiGatewayService') {
        return {
          start: mocks.gatewayStart,
          ensureValidApiKey: mocks.gatewayEnsureKey,
          getCurrentConfig: mocks.gatewayGetConfig
        }
      }
      if (name === 'IpcApiService') return { broadcast: mocks.broadcast }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      if (name === 'LocalAgentInstallService') return { acquirePresetLaunchLease: vi.fn(() => ({ dispose: vi.fn() })) }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.message).toContain('Code → DeepSeek Harness → Install')
      expect(result.message).not.toContain('dsh-scope')
    }
    expect(mocks.spawn).not.toHaveBeenCalled()
  })

  it('rolls back configuration and redacts credentials when the child exits before readiness', async () => {
    spawnChild((child) => {
      child.stderr.write('Authorization: Bearer sk-direct\napi_key=sk-direct\n')
      child.close(1, null)
    })
    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result.success).toBe(false)
    if (!result.success) {
      expect(result.message).toContain('<redacted>')
      expect(result.message).not.toContain('sk-direct')
    }
    expect(mocks.rollbackConfig).toHaveBeenCalledOnce()
  })

  it('records the dsh version with scrubbed env when launch fails', async () => {
    process.env.CHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY = 'probe-secret'
    try {
      mocks.executeCommand.mockResolvedValueOnce('0.1.5-rc.1\n')
      spawnChild((child) => {
        child.stderr.write('boom\n')
        child.close(1, null)
      })
      const result = await new DeepSeekHarnessService().start(startInput)

      expect(result.success).toBe(false)
      expect(mocks.executeCommand).toHaveBeenCalledWith(
        '/usr/local/bin/dsh',
        ['--version'],
        expect.objectContaining({ timeout: 3000 })
      )
      const probeEnv = mocks.executeCommand.mock.calls[0][2] as { env: NodeJS.ProcessEnv }
      expect(probeEnv.env).not.toHaveProperty('CHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY')
      expect(mocks.loggerWarn).toHaveBeenCalledWith('DeepSeek Harness failed to start', {
        dshVersion: '0.1.5-rc.1'
      })
    } finally {
      delete process.env.CHERRY_STUDIO_CODEMATE_GATEWAY_API_KEY
    }
  })

  it('still reports the launch failure when the version probe fails', async () => {
    mocks.executeCommand.mockRejectedValueOnce(new Error('spawn ENOENT'))
    vi.mocked(fetch).mockResolvedValueOnce({
      status: 401,
      body: { cancel: vi.fn(async () => undefined) }
    } as unknown as Response)
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))

    const result = await new DeepSeekHarnessService().start(startInput)

    expect(result).toEqual({
      success: false,
      message: expect.stringContaining('Web UI returned HTTP 401')
    })
    expect(mocks.loggerWarn).toHaveBeenCalledWith('DeepSeek Harness failed to start', {})
  })

  it('does not block launch for a populated home holding only archived sessions (#20395)', async () => {
    // Guards the #20443 revert: empty sessionIds alongside archivedSessionIds is a
    // valid archive-only home to the dsh runtime, so launch must proceed. A future
    // storage-shape gate reading either home key would block here and fail this test.
    const home = await mkdtemp(path.join(tmpdir(), 'dsh-home-'))
    try {
      await mkdir(path.join(home, 'storages'), { recursive: true })
      await writeFile(
        path.join(home, 'storages', 'workspace.json'),
        JSON.stringify({
          unit: { name: 'workspace', version: 2 },
          global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: ['s1', 's2', 's3', 's4'] },
          tables: { workspaces: { w1: { path: '/tmp/w1', title: 'w1', sessionIds: [] } } }
        })
      )
      await writeFile(
        path.join(home, 'storages', 'session_projcache.json'),
        JSON.stringify({ version: 3, compatibleVersions: [3, 4, 5, 6] })
      )
      mocks.appGetPath.mockImplementation((key: string) => {
        if (key === 'external.deepseek_harness.config') return home
        if (key === 'external.deepseek_harness.storages') return path.join(home, 'storages')
        if (key === 'feature.deepseek_harness.workspace') return '/mock/userData/Data/DeepSeekHarness/Workspace'
        throw new Error(`Unexpected application.getPath(${key})`)
      })
      spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
      const service = new DeepSeekHarnessService()

      await expect(service.start(startInput)).resolves.toEqual({
        success: true,
        url: 'http://127.0.0.1:43123'
      })
      expect(mocks.spawn).toHaveBeenCalledOnce()
      expect(mocks.execFile).not.toHaveBeenCalled()
      await service.stop()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('times out a silent child, terminates only its own process group, and rolls back config', async () => {
    vi.useFakeTimers()
    const child = spawnChild(() => undefined)
    const service = new DeepSeekHarnessService()
    const start = service.start(startInput)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(30_000)
    const result = await start

    expect(result).toEqual({ success: false, message: expect.stringContaining('startup timed out') })
    expect(processKill).toHaveBeenCalledWith(-child.pid, 'SIGTERM')
    expect(mocks.rollbackConfig).toHaveBeenCalledOnce()
  })

  it('escalates from SIGTERM to SIGKILL after the upstream cleanup window', async () => {
    vi.useFakeTimers()
    const child = spawnChild((process) => process.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    processKill.mockImplementation(((pid: number, signal?: NodeJS.Signals) => {
      if (signal === 'SIGKILL') queueMicrotask(() => child.close(null, signal))
      return pid === -child.pid
    }) as typeof process.kill)
    const service = new DeepSeekHarnessService()
    const start = service.start(startInput)
    await vi.advanceTimersByTimeAsync(0)
    await expect(start).resolves.toMatchObject({ success: true })

    const stop = service.stop()
    await vi.advanceTimersByTimeAsync(3000)
    await stop
    expect(processKill).toHaveBeenNthCalledWith(1, -child.pid, 'SIGTERM')
    expect(processKill).toHaveBeenNthCalledWith(2, -child.pid, 'SIGKILL')
    expect(service.getStatus()).toEqual({ status: 'stopped' })
  })

  it('terminates the complete Windows process tree before accepting wrapper exit', async () => {
    mocks.isWin = true
    // The shared runtime reads the Node platform directly when terminating the process tree.
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } }))
    const child = spawnChild((process) => process.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    mocks.execFile.mockImplementationOnce(
      (
        _file: string,
        _args: string[],
        _options: object,
        callback: (error: Error | null, stdout: string, stderr: string) => void
      ) => {
        child.close(null, 'SIGTERM')
        callback(null, '', '')
      }
    )
    const service = new DeepSeekHarnessService()
    await expect(service.start(startInput)).resolves.toMatchObject({ success: true })

    await service.stop()

    expect(mocks.execFile).toHaveBeenCalledWith(
      'taskkill',
      ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: expect.any(Number), killSignal: 'SIGKILL' },
      expect.any(Function)
    )
    expect(processKill).not.toHaveBeenCalled()
  })

  it('bounds graceful and forced termination below the lifecycle stop ceiling', async () => {
    vi.useFakeTimers()
    const child = spawnChild((process) => process.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    processKill.mockImplementation(() => true)
    const service = new DeepSeekHarnessService()
    const start = service.start(startInput)
    await vi.advanceTimersByTimeAsync(0)
    await expect(start).resolves.toMatchObject({ success: true })

    const stop = expect(service.stop()).rejects.toThrow('did not exit after forced termination')
    await vi.advanceTimersByTimeAsync(4000)

    await stop
    expect(processKill).toHaveBeenNthCalledWith(1, -child.pid, 'SIGTERM')
    expect(processKill).toHaveBeenNthCalledWith(2, -child.pid, 'SIGKILL')
  })

  it('fails startup without spawning when the agent installation is being updated', async () => {
    mocks.appGet.mockImplementation((name: string) => {
      if (name === 'LocalAgentInstallService') {
        return {
          acquirePresetLaunchLease: () => {
            throw new Error('Local agent is being updated')
          }
        }
      }
      if (name === 'CacheService') return { setShared: mocks.setShared }
      throw new Error(`Unexpected application.get(${name})`)
    })
    const service = new DeepSeekHarnessService()

    await expect(service.start(startInput)).resolves.toEqual({
      success: false,
      message: 'Local agent is being updated'
    })
    expect(mocks.spawn).not.toHaveBeenCalled()
    expect(service.getStatus()).toEqual({ status: 'error' })
  })

  it('uses child exit confirmation during application shutdown without probing HTTP again', async () => {
    spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
    const service = new DeepSeekHarnessService()
    await expect(service.start(startInput)).resolves.toMatchObject({ success: true })
    expect(fetch).toHaveBeenCalledOnce()

    await service._doStop()
    expect(fetch).toHaveBeenCalledOnce()
    expect(processKill).toHaveBeenCalledWith(-children[0].pid, 'SIGTERM')
  })

  it('interrupts a pending startup when application shutdown begins', async () => {
    spawnChild(() => undefined)
    const service = new DeepSeekHarnessService()
    const start = service.start(startInput)
    await vi.waitFor(() => expect(service.getStatus().status).toBe('starting'))

    await service._doStop()
    await expect(start).resolves.toEqual({ success: false, message: 'DeepSeek Harness startup was cancelled' })
    expect(processKill).toHaveBeenCalledWith(-children[0].pid, 'SIGTERM')
    expect(service.getStatus()).toEqual({ status: 'stopped' })
  })

  describe('shared status snapshots', () => {
    const statusPayloads = () =>
      mocks.setShared.mock.calls.filter(([key]) => key === 'feature.deepseek_harness.status').map(([, value]) => value)

    it('publishes starting then running on a successful start', async () => {
      spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
      const service = new DeepSeekHarnessService()

      await expect(service.start(startInput)).resolves.toMatchObject({ success: true })

      expect(statusPayloads()).toEqual([{ status: 'starting' }, { status: 'running', url: 'http://127.0.0.1:43123' }])
      await service.stop()
    })

    it('publishes error when the launch fails', async () => {
      spawnChild((child) => {
        child.stderr.write('boom\n')
        child.close(1, null)
      })
      const service = new DeepSeekHarnessService()

      await expect(service.start(startInput)).resolves.toMatchObject({ success: false })

      expect(statusPayloads().at(-1)).toEqual({ status: 'error' })
    })

    it('does not publish stopped while cleaning up a failed launch', async () => {
      // Timeout failure with the child still alive: cleanup kills it after the
      // terminal 'error' state is set, and the termination handler must stay quiet.
      vi.useFakeTimers()
      spawnChild(() => undefined)
      const service = new DeepSeekHarnessService()
      const start = service.start(startInput)
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(30_000)
      const result = await start

      expect(result.success).toBe(false)
      expect(statusPayloads()).toEqual([{ status: 'starting' }, { status: 'error' }])
      expect(service.getStatus()).toEqual({ status: 'error' })
    })

    it('publishes error immediately when the running child is killed, without waiting for a poll', async () => {
      const child = spawnChild((process) => process.stdout.write('dsh web: http://127.0.0.1:43123\n'))
      const service = new DeepSeekHarnessService()
      await expect(service.start(startInput)).resolves.toMatchObject({ success: true })
      mocks.setShared.mockClear()

      child.close(137, null)

      expect(statusPayloads()).toEqual([{ status: 'error' }])
      expect(service.getStatus()).toEqual({ status: 'error' })
    })

    it('announces stopped exactly once when a stop completes', async () => {
      spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
      const service = new DeepSeekHarnessService()
      await expect(service.start(startInput)).resolves.toMatchObject({ success: true })

      await service.stop()

      // The termination handler and stop() both reach setStatus, but same-value calls
      // are not transitions — the terminal 'stopped' must publish exactly once.
      expect(statusPayloads()).toEqual([
        { status: 'starting' },
        { status: 'running', url: 'http://127.0.0.1:43123' },
        { status: 'stopped' }
      ])
      expect(service.getStatus()).toEqual({ status: 'stopped' })
    })

    it('republishes running when a start hits the already-running fast path', async () => {
      spawnChild((child) => child.stdout.write('dsh web: http://127.0.0.1:43123\n'))
      const service = new DeepSeekHarnessService()
      await expect(service.start(startInput)).resolves.toMatchObject({ success: true })
      mocks.setShared.mockClear()

      await expect(service.start(startInput)).resolves.toMatchObject({ success: true })

      // The idempotent success is not a transition, but a renderer that missed the
      // original running event must still be corrected by this request.
      expect(statusPayloads()).toEqual([{ status: 'running', url: 'http://127.0.0.1:43123' }])
    })

    it('confirms stopped on a no-op stop of an already-stopped harness', async () => {
      const service = new DeepSeekHarnessService()

      await service.stop()

      expect(statusPayloads()).toEqual([{ status: 'stopped' }])
    })
  })
})
