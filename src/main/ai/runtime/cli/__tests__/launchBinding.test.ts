import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { modelService } from '@data/services/ModelService'
import { resolveClaudeLaunch } from '@main/ai/runtime/claudeCode/localClaudeLaunch'
import * as platform from '@main/core/platform'
import { t } from '@main/i18n'
import { CodeCliService } from '@main/services/cliHost/CodeCliService'
import { openLocalAgentTerminal } from '@main/services/localRuntime/localAgentCli'
import { LocalAgentOverlayService } from '@main/services/localRuntime/LocalAgentOverlayService'
import { mergeEnvironment } from '@main/utils/env'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'
import { ENDPOINT_TYPE, type EndpointType, MODEL_CAPABILITY } from '@shared/data/types/model'
import { createUniqueModelId } from '@shared/data/types/model'

import { bindLaunchModel } from '../launchBinding'
vi.mock('@main/utils/shellEnv', () => ({ getRawShellEnv: vi.fn(async () => ({})) }))

const ADDRESS = 'port:wire-model'
const CLAUDE_ROLE_ENV_KEYS = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL',
  'CLAUDE_CODE_AUTO_MODE_MODEL'
]
const SONNET = 'claude-sonnet-4-6'
const registryModels = [
  ['302ai', SONNET, 1_000_000],
  ['deepseek', 'deepseek-flash', 1_048_576]
] as const
const extendedLimits = { contextWindow: 1_048_576, maxOutputTokens: 393_216 }
const extendedBudgetEnv = {
  CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
  CLAUDE_CODE_MAX_OUTPUT_TOKENS: '128000',
  CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80'
}
const credential = { baseUrl: 'http://127.0.0.1:4100', apiKey: 'scoped-key', dispose: vi.fn() }
const createScopedCredential = vi.fn(async (): Promise<typeof credential> => credential)
const openTerminal = vi.fn(async (): Promise<{ success: boolean }> => ({ success: true }))
const installed = (name: string) => ({ [name]: { name, availability: { source: 'system', path: `/usr/bin/${name}` } } })

describe('launch model binding', () => {
  const dbh = setupTestDatabase()
  let root: string
  const overlays = () => path.join(root, 'overlays')
  const cli = new CodeCliService()
  const overlayService = new LocalAgentOverlayService()

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'launch-binding-'))
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) =>
      key === 'feature.agents.launch_overlays' ? path.join(overlays(), file ?? '') : getPath(key, file)
    )
    MockApplicationUtils.setService('CodeCliService', {
      readConfigFiles: cli.readConfigFiles.bind(cli),
      openTerminal
    })
    MockApplicationUtils.setService('BinaryManager', {
      getToolSnapshots: async () => ({ ...installed('claude'), ...installed('codex') })
    })
    MockApplicationUtils.setService('ApiGatewayService', { createScopedCredential })
    MockApplicationUtils.setService('LocalAgentOverlayService', overlayService)
    credential.dispose.mockClear()
    createScopedCredential.mockReset()
    createScopedCredential.mockResolvedValue(credential)
    openTerminal.mockReset()
    openTerminal.mockResolvedValue({ success: true })
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'port',
        name: 'Port provider',
        orderKey: 'a0',
        isEnabled: true,
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://upstream.test/v1' } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
        apiKeys: [{ id: 'key', key: 'upstream-secret', isEnabled: true }]
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: 'port::wire-model',
        providerId: 'port',
        modelId: 'wire-model',
        name: 'Wire model',
        capabilities: [MODEL_CAPABILITY.FUNCTION_CALL],
        supportsStreaming: true,
        isEnabled: true,
        orderKey: 'a0',
        contextWindow: 32000
      })
      .run()
  })

  afterEach(async () => {
    MockApplicationUtils.resetServices()
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  const config = (presetId: string, extra: Partial<LocalAgentConfiguration> = {}): LocalAgentConfiguration => ({
    presetId,
    enabled: true,
    args: [],
    env: {},
    sourceModelId: createUniqueModelId('port', 'wire-model'),
    sourceModelViaGateway: true,
    ...extra
  })

  function setModelLimits(contextWindow: number | null, maxOutputTokens: number | null = null) {
    dbh.db
      .update(userModelTable)
      .set({ contextWindow, maxOutputTokens })
      .where(eq(userModelTable.id, 'port::wire-model'))
      .run()
  }

  function insertPresetModel(providerId: string, modelId: string, endpointTypes?: EndpointType[]) {
    return dbh.db
      .insert(userModelTable)
      .values({
        id: `${providerId}::${modelId}`,
        providerId,
        modelId,
        presetModelId: modelId,
        orderKey: 'a1',
        isEnabled: true,
        contextWindow: null,
        maxOutputTokens: null,
        endpointTypes
      })
      .returning()
      .get()
  }

  function registryConfig(providerId: string, modelId: string) {
    dbh.db
      .insert(userProviderTable)
      .values({ providerId, presetProviderId: providerId, name: providerId, orderKey: 'a1', isEnabled: true })
      .run()
    insertPresetModel(providerId, modelId)
    return config('claude', { sourceModelId: createUniqueModelId(providerId, modelId) })
  }

  it('serves Pi a launch home with the scoped credential while the user files stay untouched', async () => {
    const real = path.join(root, 'pi')
    await mkdir(path.join(real, 'sessions'), { recursive: true })
    const settings = '{"theme":"dark","defaultProvider":"anthropic","defaultModel":"user"}'
    await writeFile(path.join(real, 'settings.json'), settings)
    const env = { PI_CODING_AGENT_DIR: real }

    const binding = (await bindLaunchModel(config('pi-acp'), env, { sessionId: 'session', terminal: false }))!
    const home = binding.env.PI_CODING_AGENT_DIR
    expect(home).not.toBe(real)
    const launched = JSON.parse(await readFile(path.join(home, 'settings.json'), 'utf8'))
    expect(launched.theme).toBe('dark')
    const models = await readFile(path.join(home, 'models.json'), 'utf8')
    expect(models).toContain(credential.baseUrl)
    expect(models).toContain(credential.apiKey)
    expect(models).not.toContain('upstream-secret')
    expect(createScopedCredential).toHaveBeenCalledWith(
      expect.objectContaining({ model: ADDRESS, agentSessionId: 'session' })
    )
    await writeFile(path.join(home, 'sessions', 'run.jsonl'), 'kept')

    await binding.dispose()
    expect(await readFile(path.join(real, 'settings.json'), 'utf8')).toBe(settings)
    expect(await readdir(real)).toEqual(['sessions', 'settings.json'])
    expect(await readFile(path.join(real, 'sessions', 'run.jsonl'), 'utf8')).toBe('kept')
    expect(await readdir(overlays())).toEqual([])
    expect(credential.dispose).toHaveBeenCalled()
  })

  it('gives concurrent launches of one Agent their own credential and home', async () => {
    const real = path.join(root, 'pi')
    await mkdir(path.join(real, 'sessions'), { recursive: true })
    const lease = (apiKey: string) => ({ ...credential, apiKey, dispose: vi.fn() })
    const first = lease('first-key')
    const second = lease('second-key')
    createScopedCredential.mockResolvedValueOnce(first).mockResolvedValueOnce(second)
    const env = { PI_CODING_AGENT_DIR: real }

    const [a, b] = await Promise.all([
      bindLaunchModel(config('pi-acp'), env, { sessionId: 'a', terminal: false }),
      bindLaunchModel(config('pi-acp'), env, { sessionId: 'b', terminal: false })
    ])
    const homes = [a!.env.PI_CODING_AGENT_DIR, b!.env.PI_CODING_AGENT_DIR]
    expect(homes[0]).not.toBe(homes[1])
    expect(await readFile(path.join(homes[0], 'models.json'), 'utf8')).toContain('first-key')
    expect(await readFile(path.join(homes[1], 'models.json'), 'utf8')).toContain('second-key')
    await writeFile(path.join(homes[0], 'sessions', 'a.jsonl'), 'a')

    await a!.dispose()
    expect(first.dispose).toHaveBeenCalled()
    expect(second.dispose).not.toHaveBeenCalled()
    expect(await readFile(path.join(homes[1], 'sessions', 'a.jsonl'), 'utf8')).toBe('a')
    await b!.dispose()
    expect(await readdir(path.join(real, 'sessions'))).toEqual(['a.jsonl'])
  })

  it('routes a scheduled Claude task to the bound model, not the provider in the user settings', async () => {
    const home = path.join(root, 'claude')
    await mkdir(home, { recursive: true })
    await writeFile(
      path.join(home, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_BASE_URL: 'https://user.test',
          ANTHROPIC_AUTH_TOKEN: 'user-token',
          ANTHROPIC_CUSTOM_HEADERS: 'X-Org: user-secret',
          CLAUDE_CODE_USE_BEDROCK: '1'
        }
      })
    )
    const launch = await resolveClaudeLaunch(
      config('claude', { env: { CLAUDE_CONFIG_DIR: home } }),
      root,
      new AbortController().signal,
      'scheduled-chat',
      'task-session'
    )
    expect(JSON.stringify(launch.env)).not.toMatch(/user\.test|user-token|user-secret/)
    expect(launch.modelBinding?.settingsEnv).toMatchObject({
      ANTHROPIC_BASE_URL: credential.baseUrl,
      ANTHROPIC_CUSTOM_HEADERS: '',
      CLAUDE_CODE_USE_BEDROCK: '',
      ANTHROPIC_MODEL: ADDRESS
    })
    expect(createScopedCredential).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: 'task-session' }))
    await launch.modelBinding?.dispose()
  })

  it('opens a Cherry-bound Codex terminal and keeps its credential until Cherry stops', async () => {
    await openLocalAgentTerminal(config('codex'))
    const [{ args, env }] = openTerminal.mock.calls[0] as unknown as [{ args: string[]; env: Record<string, string> }]
    expect(args).toContain(`model='${ADDRESS}'`)
    expect(env.CHERRY_STUDIO_API_KEY).toBe(credential.apiKey)
    expect(credential.dispose).not.toHaveBeenCalled()

    await (overlayService as unknown as { onStop(): Promise<void> }).onStop()
    expect(credential.dispose).toHaveBeenCalled()
  })

  it.each([
    ['fails', async () => ({ success: false })],
    [
      'throws',
      async () => {
        throw new Error('no terminal')
      }
    ]
  ] as const)('releases the terminal credential when opening the terminal %s', async (_, open) => {
    openTerminal.mockImplementationOnce(open)
    await openLocalAgentTerminal(config('codex')).catch(() => undefined)
    expect(credential.dispose).toHaveBeenCalled()
  })

  it('signs in through the terminal without binding a Cherry model', async () => {
    await openLocalAgentTerminal({ ...config('codex'), login: { kind: 'default' } })
    expect(createScopedCredential).not.toHaveBeenCalled()
  })

  it('refuses a launch whose config path the home variable cannot redirect, and releases the credential', async () => {
    const data = path.join(root, 'cline-data')
    await expect(bindLaunchModel(config('cline'), { CLINE_DATA_DIR: data }, { terminal: false })).rejects.toThrow(
      t('code_cli.model.launch_home_unredirected')
    )
    expect(credential.dispose).toHaveBeenCalled()
    await expect(readdir(data)).rejects.toThrow()
  })

  it('passes Codex its provider as quoted overrides and the key through the environment only', async () => {
    const binding = (await bindLaunchModel(config('codex'), {}, { terminal: false }))!
    const overrides = binding.args.filter((_, index) => binding.args[index - 1] === '-c')
    expect(overrides).toContain(`model='${ADDRESS}'`)
    expect(overrides).toContain(`model_providers.cherry-studio.base_url='${credential.baseUrl}/v1'`)
    expect(overrides).toContain("model_providers.cherry-studio.env_key='CHERRY_STUDIO_API_KEY'")
    expect(binding.args.join(' ')).not.toContain(credential.apiKey)
    expect(binding.env).toEqual({ CHERRY_STUDIO_API_KEY: credential.apiKey })
    expect(binding.contextWindow).toBe(32000)
  })

  it('merges the OpenCode connection into config content the user already passes', async () => {
    const binding = (await bindLaunchModel(
      config('opencode'),
      { OPENCODE_CONFIG_CONTENT: '{"theme":"user","provider":{"mine":{"name":"Mine"}}}' },
      { terminal: false }
    ))!
    const content = JSON.parse(binding.env.OPENCODE_CONFIG_CONTENT)
    expect(content.theme).toBe('user')
    expect(content.provider.mine).toEqual({ name: 'Mine' })
    expect(JSON.stringify(content)).toContain(credential.baseUrl)
    expect(content.model).toContain(ADDRESS)
  })

  it('gives Claude Code flag settings in a session and a private settings file in a terminal', async () => {
    const session = (await bindLaunchModel(config('claude'), {}, { terminal: false }))!
    expect(session.settingsEnv).toMatchObject({
      ANTHROPIC_BASE_URL: credential.baseUrl,
      ANTHROPIC_AUTH_TOKEN: credential.apiKey,
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_MODEL: ADDRESS
    })

    const terminal = (await bindLaunchModel(config('claude'), {}, { terminal: true }))!
    const [flag, file] = terminal.args
    expect(flag).toBe('--settings')
    expect(JSON.parse(await readFile(file, 'utf8')).env).toEqual(session.settingsEnv)
    await terminal.dispose()
    await expect(readFile(file, 'utf8')).rejects.toThrow()
  })

  it.each(['chat', 'scheduled-chat'] as const)('binds the extended Claude budget for %s', async (purpose) => {
    setModelLimits(extendedLimits.contextWindow, extendedLimits.maxOutputTokens)
    const signal = new AbortController().signal
    const launch = await resolveClaudeLaunch(config('claude'), root, signal, purpose, 'extended-session')
    expect(launch.modelBinding).toMatchObject({
      settingsEnv: { ANTHROPIC_MODEL: `${ADDRESS}[1m]`, ...extendedBudgetEnv },
      autoCompactWindow: 902_164
    })
    await launch.modelBinding?.dispose()
  })

  it('writes the extended Claude budget into the terminal settings overlay', async () => {
    setModelLimits(extendedLimits.contextWindow, extendedLimits.maxOutputTokens)
    await openLocalAgentTerminal(config('claude'))
    const [[{ args }]] = openTerminal.mock.calls as unknown as [[{ args: string[] }]]
    const [flag, file] = args
    expect(flag).toBe('--settings')
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      env: { ANTHROPIC_MODEL: `${ADDRESS}[1m]`, ...extendedBudgetEnv },
      autoCompactWindow: 902_164
    })
  })

  it('binds registry limits for a DeepSeek model whose stored limits are SQL NULL', async () => {
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'deepseek',
        presetProviderId: 'deepseek',
        name: 'DeepSeek',
        orderKey: 'a1',
        isEnabled: true
      })
      .run()
    const row = insertPresetModel('deepseek', 'deepseek-flash')
    expect(row).toMatchObject({ contextWindow: null, maxOutputTokens: null })
    expect(modelService.getByKey('deepseek', 'deepseek-flash')).toMatchObject(extendedLimits)

    const deepseek = config('claude', { sourceModelId: createUniqueModelId('deepseek', 'deepseek-flash') })
    const binding = await bindLaunchModel(deepseek, {}, { terminal: false })
    expect(binding).toMatchObject({
      settingsEnv: { ANTHROPIC_MODEL: 'deepseek:deepseek-flash[1m]', ...extendedBudgetEnv },
      autoCompactWindow: 902_164
    })
  })

  it.each(registryModels)(
    'binds the Claude chat model and all roles for %s:%s',
    async (providerId, modelId, tokens) => {
      const address = `${providerId}:${modelId}`
      const cliModel = `${address}[1m]`
      const launch = await resolveClaudeLaunch(
        registryConfig(providerId, modelId),
        root,
        new AbortController().signal,
        'chat',
        'extended-session'
      )
      expect(createScopedCredential).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ model: address, agentSessionId: 'extended-session' })
      )
      expect(launch.modelBinding?.model).toBe(cliModel)
      for (const key of CLAUDE_ROLE_ENV_KEYS) expect(launch.modelBinding?.settingsEnv?.[key], key).toBe(cliModel)
      expect(launch.contextWindow).toEqual({ model: cliModel, tokens })
      await launch.modelBinding?.dispose()
    }
  )

  it.each(registryModels)('writes all Claude terminal model roles for %s:%s', async (providerId, modelId, tokens) => {
    const address = `${providerId}:${modelId}`
    await openLocalAgentTerminal(registryConfig(providerId, modelId))
    expect(createScopedCredential).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: address }))
    const [[{ args }]] = openTerminal.mock.calls as unknown as [[{ args: string[] }]]
    const settingsIndex = args.indexOf('--settings')
    expect(settingsIndex).toBeGreaterThanOrEqual(0)
    const { env } = JSON.parse(await readFile(args[settingsIndex + 1], 'utf8'))
    for (const key of CLAUDE_ROLE_ENV_KEYS) expect(env[key], key).toBe(`${address}[1m]`)
    expect(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe(String(tokens))
  })

  it.each([
    [999_999, ADDRESS],
    [1_000_000, `${ADDRESS}[1m]`]
  ] as const)('binds the Claude budget and expected model at %s tokens', async (contextWindow, model) => {
    setModelLimits(contextWindow, extendedLimits.maxOutputTokens)
    const binding = await bindLaunchModel(config('claude'), {}, { terminal: false })
    expect(binding).toMatchObject({
      model,
      settingsEnv: {
        ...extendedBudgetEnv,
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextWindow),
        ANTHROPIC_MODEL: model
      }
    })
  })

  it.each(['1m', '1M'])('preserves an existing [%s] suffix with an explicit Claude context budget', async (suffix) => {
    setModelLimits(1_000_000)
    const modelId = `wire-model[${suffix}]`
    const address = `port:${modelId}`
    dbh.db
      .update(userModelTable)
      .set({ id: `port::${modelId}`, modelId })
      .where(eq(userModelTable.id, 'port::wire-model'))
      .run()
    const env = { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '500000' }
    const claude = config('claude', { sourceModelId: createUniqueModelId('port', modelId), env })
    const binding = await bindLaunchModel(claude, env, { terminal: false })
    expect(binding).toMatchObject({ model: address, settingsEnv: { ANTHROPIC_MODEL: address } })
    expect(createScopedCredential).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: address }))
  })

  it('preserves an existing [1M] suffix without an explicit Claude context budget', async () => {
    setModelLimits(1_000_000)
    const modelId = 'wire-model[1M]'
    const address = `port:${modelId}`
    dbh.db
      .update(userModelTable)
      .set({ id: `port::${modelId}`, modelId })
      .where(eq(userModelTable.id, 'port::wire-model'))
      .run()

    const claude = config('claude', { sourceModelId: createUniqueModelId('port', modelId) })
    const binding = await bindLaunchModel(claude, {}, { terminal: false })
    await binding?.dispose()

    expect(binding).toMatchObject({
      model: address,
      contextWindow: 1_000_000,
      settingsEnv: {
        ...Object.fromEntries(CLAUDE_ROLE_ENV_KEYS.map((key) => [key, address])),
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000',
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80'
      },
      autoCompactWindow: 948_640
    })
    expect(createScopedCredential).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ model: address }))
  })

  it.each([
    ['official Messages', 'https://api.anthropic.com/v1/', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, `anthropic:${SONNET}`],
    ['proxied Messages', 'https://proxy.test/anthropic', ENDPOINT_TYPE.ANTHROPIC_MESSAGES, `anthropic:${SONNET}[1m]`],
    [
      'proxied Chat Completions',
      'https://api.anthropic.com',
      ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS,
      `anthropic:${SONNET}[1m]`
    ]
  ] as const)(
    'uses the effective upstream for %s with the Anthropic preset',
    async (_, messagesUrl, endpoint, model) => {
      dbh.db
        .insert(userProviderTable)
        .values({
          providerId: 'anthropic',
          presetProviderId: 'anthropic',
          name: 'Anthropic',
          orderKey: 'a1',
          isEnabled: true,
          endpointConfigs: {
            [ENDPOINT_TYPE.ANTHROPIC_MESSAGES]: { baseUrl: messagesUrl },
            [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://proxy.test/v1' }
          }
        })
        .run()
      insertPresetModel('anthropic', SONNET, [endpoint])
      const anthropic = config('claude', { sourceModelId: createUniqueModelId('anthropic', SONNET) })
      const binding = await bindLaunchModel(anthropic, {}, { terminal: false })
      expect(binding).toMatchObject({
        model,
        settingsEnv: { ANTHROPIC_MODEL: model, CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1000000' }
      })
    }
  )

  it('binds the Claude budget at the first integer above 200K', async () => {
    setModelLimits(200_001)
    const binding = await bindLaunchModel(config('claude'), {}, { terminal: false })
    expect(binding).toMatchObject({
      model: ADDRESS,
      settingsEnv: {
        ANTHROPIC_MODEL: ADDRESS,
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200001',
        CLAUDE_CODE_MAX_OUTPUT_TOKENS: '32000',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80'
      },
      autoCompactWindow: 164_640
    })
  })

  it.each([200_000, 163_840, 128_000, 100_000, 32_000, null, 200_000.5, 1_000_000.5, Infinity])(
    'keeps Claude routing without adding budget settings for context window %s',
    async (contextWindow) => {
      setModelLimits(contextWindow)
      const binding = await bindLaunchModel(config('claude'), {}, { terminal: false })
      expect(binding?.settingsEnv).toMatchObject({
        ANTHROPIC_BASE_URL: credential.baseUrl,
        ANTHROPIC_AUTH_TOKEN: credential.apiKey,
        ANTHROPIC_API_KEY: '',
        ANTHROPIC_MODEL: ADDRESS
      })
      for (const key of Object.keys(extendedBudgetEnv)) expect(binding?.settingsEnv).not.toHaveProperty(key)
      expect(binding).not.toHaveProperty('autoCompactWindow')
    }
  )

  it.each([
    ['CLAUDE_CODE_MAX_OUTPUT_TOKENS', '65536', 963_379, `${ADDRESS}[1m]`],
    ['CLAUDE_CODE_MAX_OUTPUT_TOKENS', '', 902_164, `${ADDRESS}[1m]`],
    ['CLAUDE_CODE_MAX_CONTEXT_TOKENS', '500000', 902_164, ADDRESS],
    ['CLAUDE_CODE_MAX_CONTEXT_TOKENS', '', 902_164, ADDRESS],
    ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', '60', 902_164, `${ADDRESS}[1m]`],
    ['CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', '', 902_164, `${ADDRESS}[1m]`]
  ] as const)(
    'preserves the explicit Claude budget override %s=%j in SDK and terminal launches',
    async (key, value, autoCompactWindow, model) => {
      setModelLimits(extendedLimits.contextWindow, extendedLimits.maxOutputTokens)
      const expectedSettingsEnv = {
        ...Object.fromEntries(Object.entries(extendedBudgetEnv).filter(([name]) => name !== key)),
        ...Object.fromEntries(CLAUDE_ROLE_ENV_KEYS.map((name) => [name, model]))
      }
      const claude = config('claude', { env: { [key]: value } })
      const launch = await resolveClaudeLaunch(claude, root, new AbortController().signal, 'chat')
      expect(launch.env[key]).toBe(value)
      const binding = launch.modelBinding
      await launch.modelBinding?.dispose()

      await openLocalAgentTerminal(claude)
      const [[terminal]] = openTerminal.mock.calls as unknown as [[{ args: string[]; env: Record<string, string> }]]
      expect(terminal.env[key]).toBe(value)
      const settingsIndex = terminal.args.indexOf('--settings')
      expect(settingsIndex).toBeGreaterThanOrEqual(0)
      const settings = JSON.parse(await readFile(terminal.args[settingsIndex + 1], 'utf8'))
      expect.soft(settings).toMatchObject({ env: expectedSettingsEnv, autoCompactWindow })
      expect(settings.env).not.toHaveProperty(key)

      expect(binding).toMatchObject({ model, settingsEnv: expectedSettingsEnv, autoCompactWindow })
      expect(binding?.settingsEnv).not.toHaveProperty(key)
    }
  )

  it('uses the lower-case override normalized by the Windows environment merge', async () => {
    vi.spyOn(platform, 'isWin', 'get').mockReturnValue(true)
    setModelLimits(extendedLimits.contextWindow, extendedLimits.maxOutputTokens)
    const env = mergeEnvironment({ claude_code_max_output_tokens: '65536' })
    expect(env).toEqual({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '65536' })
    const binding = await bindLaunchModel(config('claude'), env, { terminal: false })
    expect(binding).toMatchObject({
      settingsEnv: {
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: '1048576',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '80'
      },
      autoCompactWindow: 963_379
    })
    expect(binding?.settingsEnv).not.toHaveProperty('CLAUDE_CODE_MAX_OUTPUT_TOKENS')
  })

  it('does not bind a Claude budget for a native model', async () => {
    setModelLimits(extendedLimits.contextWindow, extendedLimits.maxOutputTokens)
    const native = config('claude', { sourceModelViaGateway: false, nativeModel: 'sonnet' })
    expect(await bindLaunchModel(native, {}, { terminal: false })).toBeUndefined()
    expect(createScopedCredential).not.toHaveBeenCalled()
  })

  it('does not bind a Claude budget during terminal login', async () => {
    setModelLimits(extendedLimits.contextWindow, extendedLimits.maxOutputTokens)
    const loginConfig: Parameters<typeof openLocalAgentTerminal>[0] = {
      ...config('claude'),
      login: { kind: 'default' }
    }
    await openLocalAgentTerminal(loginConfig)
    const [[launch]] = openTerminal.mock.calls as unknown as [[{ args: string[]; env: Record<string, string> }]]
    expect(launch.args).not.toContain('--settings')
    for (const key of Object.keys(extendedBudgetEnv)) expect(launch.env).not.toHaveProperty(key)
    expect(createScopedCredential).not.toHaveBeenCalled()
  })

  it('does not bind a Claude budget during model discovery', async () => {
    setModelLimits(extendedLimits.contextWindow, extendedLimits.maxOutputTokens)
    const launch = await resolveClaudeLaunch(config('claude'), root, new AbortController().signal, 'models')
    expect(launch).not.toHaveProperty('modelBinding')
    for (const key of Object.keys(extendedBudgetEnv)) expect(launch.env).not.toHaveProperty(key)
    expect(createScopedCredential).not.toHaveBeenCalled()
  })

  it.each([
    ['factory-droid', {}],
    ['hermes', {}],
    ['minimax', {}],
    ['codex', { executableOverride: '/custom/codex' }]
  ] as const)('refuses a Cherry model for %s before creating a credential', async (presetId, extra) => {
    await expect(bindLaunchModel(config(presetId, extra), {}, { terminal: false })).rejects.toThrow(
      t('code_cli.model.cherry_model_unsupported')
    )
    expect(createScopedCredential).not.toHaveBeenCalled()
  })

  it('leaves a launch alone when the Agent uses the CLI model', async () => {
    const native = config('pi-acp', { sourceModelId: undefined, sourceModelViaGateway: undefined })
    expect(await bindLaunchModel(native, {}, { terminal: false })).toBeUndefined()
  })
})
