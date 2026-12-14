import { parse as parseToml } from 'smol-toml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parse as parseYaml } from 'yaml'

import { dataApiService } from '@data/DataApiService'
import type { CliConfigTarget, CliConfigWriteFile } from '@shared/cliConfig'
import { CLI_CONFIG_FILE_SPECS } from '@shared/cliConfig'
import { DataApiErrorFactory, ErrorCode } from '@shared/data/api/errors'
import type { ApiKeyEntry, Provider } from '@shared/data/types/provider'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli } from '@shared/types/codeCli'

import {
  clearCliConfig,
  extractConnectionFromCliConfigDraft,
  updateCliConfigDraftConfig,
  writeCliConfigDraft
} from '../index'

const mocks = vi.hoisted(() => ({ request: vi.fn() }))
const resolvedSpecPath = (target: CliConfigTarget) => `/resolved${CLI_CONFIG_FILE_SPECS[target].path}`
const hermesConfigPath = resolvedSpecPath('hermes-config')
const minimaxConfigPath = resolvedSpecPath('minimax-config')
const ompModelsPath = resolvedSpecPath('omp-models')
const ompAgentConfigPath = resolvedSpecPath('omp-settings')

vi.mock('@renderer/ipc', () => ({
  ipcApi: { request: mocks.request }
}))

/** Per-path DataApi.get mock returning provider / api-keys / model payloads.
 * Prefixes are matched longest-first so `/providers/:id/api-keys` is not
 * shadowed by the `/providers/:id` entry. */
function mockGet(handlers: Record<string, () => unknown>) {
  const prefixes = Object.keys(handlers).sort((a, b) => b.length - a.length)
  vi.mocked(dataApiService.get).mockImplementation(async (path: string) => {
    for (const prefix of prefixes) {
      if (path.startsWith(prefix)) return handlers[prefix]()
    }
    return undefined
  })
}

const anthropicProvider = {
  id: 'anthropic',
  name: 'Anthropic',
  endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://api.anthropic.com' } },
  defaultChatEndpoint: 'anthropic-messages'
} as unknown as Provider

const ollamaProvider = {
  id: 'ollama',
  name: 'Ollama',
  endpointConfigs: { 'anthropic-messages': { baseUrl: 'http://localhost:11434' } },
  defaultChatEndpoint: 'ollama-chat'
} as unknown as Provider

/** Keyless local server (authOptional) exposing both Anthropic and chat endpoints. */
const omlxProvider = {
  id: 'omlx',
  presetProviderId: 'omlx',
  name: 'oMLX',
  authOptional: true,
  endpointConfigs: {
    'anthropic-messages': { baseUrl: 'http://localhost:8000' },
    'openai-chat-completions': { baseUrl: 'http://localhost:8000' }
  },
  defaultChatEndpoint: 'openai-chat-completions'
} as unknown as Provider

const cherryinProvider = {
  id: 'cherryin',
  name: 'CherryIN',
  defaultChatEndpoint: 'openai-chat-completions',
  endpointConfigs: {
    'anthropic-messages': { baseUrl: 'https://open.cherryin.net' },
    'openai-chat-completions': { baseUrl: 'https://open.cherryin.net' }
  }
} as unknown as Provider

const openaiCompatProvider = {
  id: 'deepseek',
  name: 'DeepSeek',
  endpointConfigs: {
    'openai-chat-completions': { baseUrl: 'https://api.deepseek.com/v1' }
  },
  defaultChatEndpoint: 'openai-chat-completions'
} as unknown as Provider

/** Responses-capable provider — the only kind Codex can target (its binary
 * rejects `wire_api = "chat"`). */
const codexProvider = {
  ...openaiCompatProvider,
  endpointConfigs: { 'openai-responses': { baseUrl: 'https://api.deepseek.com/v1' } }
} as unknown as Provider

const enabledKey: ApiKeyEntry = { id: 'k1', key: 'sk-secret', isEnabled: true }

describe('writeCliConfigDraft', () => {
  let written: { path: string; content: string } | null
  let writes: { path: string; content: string }[]
  let existing: Record<string, string>

  beforeEach(() => {
    mocks.request.mockClear()
    vi.mocked(dataApiService.get).mockClear()
    written = null
    writes = []
    existing = {}
    // Draft building still reads on-disk config files renderer-side
    // (`code_cli.read_config`); the mock maps declarative spec paths to
    // deterministic `/resolved…` entries for the `existing` fixture.
    mocks.request.mockImplementation(async (route: string, input: Record<string, unknown>) => {
      if (route === 'code_cli.read_config') {
        return {
          files: (input.targets as CliConfigTarget[]).map((target) => {
            const resolvedPath = resolvedSpecPath(target)
            return { target, path: resolvedPath, content: resolvedPath in existing ? existing[resolvedPath] : null }
          })
        }
      }
      // The disk mutation is main-process now (`code_cli.write_config` carries
      // a target, never a path). Translate each write target back to the
      // same deterministic path so the content fixtures stay unchanged.
      for (const file of input.files as CliConfigWriteFile[]) {
        if ('delete' in file) throw new Error('writeCliConfigDraft must not delete config files')
        const nextWrite = { path: resolvedSpecPath(file.target), content: file.content }
        written = nextWrite
        writes.push(nextWrite)
      }
      return { success: true }
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it.each([true, false])('synchronizes the OpenClaw native default model (success=%s)', async (success) => {
    mockGet({})
    mocks.request.mockImplementation(async (route, input) => {
      expect(route).toBe('openclaw.sync_config')
      expect(input).toEqual({ uniqueModelId: 'p::m' })
      return { success, message: 'config is not writable' }
    })
    const pending = writeCliConfigDraft({ cliTool: CodeCli.OPENCLAW, modelId: 'p::m' })
    if (success) await expect(pending).resolves.toBeUndefined()
    else await expect(pending).rejects.toThrow('config is not writable')
  })

  it('throws when the provider cannot be resolved', async () => {
    mockGet({ '/providers/ghost': () => undefined })
    await expect(writeCliConfigDraft({ cliTool: CodeCli.CLAUDE_CODE, modelId: 'ghost::claude-4' })).rejects.toThrow(
      /Provider not found/
    )
  })

  it('writes Hermes custom-runtime metadata separately from the API key', async () => {
    mockGet({
      '/providers/deepseek': () => openaiCompatProvider,
      '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
      '/models/': () => null
    })

    await writeCliConfigDraft({ cliTool: CodeCli.HERMES, modelId: 'deepseek::hermes-3' })

    expect(mocks.request).toHaveBeenCalledWith('code_cli.write_config', {
      cliTool: CodeCli.HERMES,
      files: [
        { target: 'hermes-config', content: expect.any(String) },
        { target: 'hermes-env', content: expect.any(String) }
      ]
    })
    const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
    const config = files.find((file) => file.target === 'hermes-config')
    const env = files.find((file) => file.target === 'hermes-env')
    if (!config || typeof config.content !== 'string' || !env || typeof env.content !== 'string') {
      throw new Error('Expected Hermes config and environment files')
    }

    expect(parseYaml(config.content)).toEqual({
      model: {
        provider: 'custom',
        default: 'hermes-3',
        base_url: 'https://api.deepseek.com/v1',
        api_key: '${CHERRY_HERMES_API_KEY}',
        api_mode: 'chat_completions'
      }
    })
    expect(config.content).not.toContain('sk-secret')
    expect(env.content).toContain('CHERRY_HERMES_API_KEY=sk-secret')
  })

  it('preserves user-owned YAML presentation while updating the Hermes model', async () => {
    existing[hermesConfigPath] = [
      '# user-owned comment',
      'model:',
      '  context_length: 200000 # keep inline comment',
      '  label: "keep quoted"',
      '  tags: [one, two]',
      'shared: &shared { enabled: true }',
      'reuse: *shared',
      ''
    ].join('\n')
    mockGet({
      '/providers/deepseek': () => openaiCompatProvider,
      '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
      '/models/': () => null
    })

    await writeCliConfigDraft({ cliTool: CodeCli.HERMES, modelId: 'deepseek::hermes-3' })

    const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
    const config = files.find((file) => file.target === 'hermes-config')
    if (!config || typeof config.content !== 'string') throw new Error('Expected Hermes config')
    expect(config.content).toContain('# user-owned comment')
    expect(config.content).toContain('context_length: 200000 # keep inline comment')
    expect(config.content).toContain('label: "keep quoted"')
    expect(config.content).toContain('tags: [ one, two ]')
    expect(config.content).toContain('shared: &shared { enabled: true }')
    expect(config.content).toContain('reuse: *shared')
    expect(parseYaml(config.content).model).toMatchObject({
      provider: 'custom',
      default: 'hermes-3',
      api_key: '${CHERRY_HERMES_API_KEY}'
    })
  })

  it('fills in an empty Hermes model section instead of rejecting it', async () => {
    existing[hermesConfigPath] = ['# user-owned comment', 'model:', 'telemetry: false', ''].join('\n')
    mockGet({
      '/providers/deepseek': () => openaiCompatProvider,
      '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
      '/models/': () => null
    })

    await writeCliConfigDraft({ cliTool: CodeCli.HERMES, modelId: 'deepseek::hermes-3' })

    const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
    const config = files.find((file) => file.target === 'hermes-config')
    if (!config || typeof config.content !== 'string') throw new Error('Expected Hermes config')
    expect(parseYaml(config.content)).toMatchObject({
      telemetry: false,
      model: { provider: 'custom', default: 'hermes-3', api_key: '${CHERRY_HERMES_API_KEY}' }
    })
    expect(config.content).toContain('# user-owned comment')
  })

  it('names the Hermes config file and path when it cannot be parsed', async () => {
    existing[hermesConfigPath] = 'model: [unclosed\n'
    mockGet({
      '/providers/deepseek': () => openaiCompatProvider,
      '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
      '/models/': () => null
    })

    await expect(writeCliConfigDraft({ cliTool: CodeCli.HERMES, modelId: 'deepseek::hermes-3' })).rejects.toThrow(
      /Failed to parse .+ at \/resolvedconfig\.yaml:/
    )
  })

  describe('minimax-code (~/.minimax/config.yaml)', () => {
    it('injects a custom_provider entry and defaultModel from an OpenAI-compatible provider', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.MINIMAX_CODE, modelId: 'deepseek::deepseek-chat' })

      expect(mocks.request).toHaveBeenCalledWith('code_cli.write_config', {
        cliTool: CodeCli.MINIMAX_CODE,
        files: [{ target: 'minimax-config', content: expect.any(String) }]
      })
      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const config = files[0]
      if (!config || typeof config.content !== 'string') throw new Error('Expected MiniMax config file')
      expect(parseYaml(config.content)).toEqual({
        custom_provider: {
          'cherry-DeepSeek': {
            api: 'openai-completions',
            name: 'DeepSeek',
            options: { apiKey: 'sk-secret', baseURL: 'https://api.deepseek.com/v1' },
            models: { 'deepseek-chat': {} }
          }
        },
        defaultModel: 'custom_provider:cherry-DeepSeek/deepseek-chat'
      })
    })

    it('prefers the Anthropic dialect when the provider exposes it', async () => {
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.MINIMAX_CODE, modelId: 'anthropic::claude-4' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const config = files[0]
      if (!config || typeof config.content !== 'string') throw new Error('Expected MiniMax config file')
      expect(parseYaml(config.content).custom_provider['cherry-Anthropic'].api).toBe('anthropic-messages')
    })

    it('preserves user-owned YAML presentation and replaces a stale Cherry provider', async () => {
      existing[minimaxConfigPath] = [
        '# user-owned comment',
        'custom_provider:',
        '  cherry-old: { options: { apiKey: stale, baseURL: https://old.example } }',
        'permissionMode: default # keep inline comment',
        ''
      ].join('\n')
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.MINIMAX_CODE, modelId: 'deepseek::deepseek-chat' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const config = files[0]
      if (!config || typeof config.content !== 'string') throw new Error('Expected MiniMax config file')
      expect(config.content).toContain('# user-owned comment')
      expect(config.content).toContain('permissionMode: default # keep inline comment')
      const parsed = parseYaml(config.content)
      expect(parsed.custom_provider['cherry-old']).toBeUndefined()
      expect(parsed.custom_provider['cherry-DeepSeek'].options.baseURL).toBe('https://api.deepseek.com/v1')
    })

    it('strips every stale Cherry provider on write, whatever its position', async () => {
      // `cherry-DeepSeek` sits BEFORE another stale key so an early-stopping
      // sweep (one that halts at the incoming key) would leave `cherry-older`
      // behind — the ordering bug this regression guards against.
      existing[minimaxConfigPath] = [
        'custom_provider:',
        '  cherry-DeepSeek:',
        '    options: { apiKey: stale, baseURL: https://stale.example }',
        '  cherry-older:',
        '    options: { apiKey: stale2, baseURL: https://older.example }',
        '  user-relay:',
        '    options: { apiKey: user-key, baseURL: https://relay.example }',
        ''
      ].join('\n')
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.MINIMAX_CODE, modelId: 'deepseek::deepseek-chat' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const config = files[0]
      if (!config || typeof config.content !== 'string') throw new Error('Expected MiniMax config file')
      const parsed = parseYaml(config.content)
      expect(Object.keys(parsed.custom_provider)).toEqual(['user-relay', 'cherry-DeepSeek'])
    })

    it('round-trips the connection through extract and update without drift', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.MINIMAX_CODE, modelId: 'deepseek::deepseek-chat' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const config = files[0]
      if (!config || typeof config.content !== 'string') throw new Error('Expected MiniMax config file')
      const draft = [
        {
          target: 'minimax-config',
          label: 'MiniMax Code config.yaml',
          path: minimaxConfigPath,
          language: 'yaml',
          content: config.content
        } as const
      ]
      expect(extractConnectionFromCliConfigDraft(CodeCli.MINIMAX_CODE, [...draft])).toEqual({
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-secret',
        model: 'deepseek-chat'
      })

      const updated = updateCliConfigDraftConfig(CodeCli.MINIMAX_CODE, [...draft], {})
      expect(parseYaml(updated[0].content)).toEqual(parseYaml(draft[0].content))
    })

    it('rejects the draft when the on-disk config cannot be parsed', async () => {
      existing[minimaxConfigPath] = 'custom_provider: [unclosed\n'
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.MINIMAX_CODE, modelId: 'deepseek::deepseek-chat' })
      ).rejects.toThrow(/Failed to parse MiniMax Code config\.yaml/)
    })
  })

  describe('omp (~/.omp/agent/models.yml + config.yml)', () => {
    const getWritten = (target: CliConfigTarget) => {
      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const config = files.find((file) => file.target === target)
      if (!config || typeof config.content !== 'string') throw new Error(`Expected OMP ${target} file`)
      return config.content
    }

    it('injects a providers entry and selects it as the default model role', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'deepseek::deepseek-chat' })

      expect(mocks.request).toHaveBeenCalledWith('code_cli.write_config', {
        cliTool: CodeCli.OMP,
        files: [
          { target: 'omp-models', content: expect.any(String) },
          { target: 'omp-settings', content: expect.any(String) }
        ]
      })
      expect(parseYaml(getWritten('omp-models'))).toEqual({
        providers: {
          'cherry-DeepSeek': {
            baseUrl: 'https://api.deepseek.com/v1',
            api: 'openai-completions',
            apiKey: 'sk-secret',
            models: [{ id: 'deepseek-chat', name: 'deepseek-chat', reasoning: false, input: ['text'] }]
          }
        }
      })
      expect(parseYaml(getWritten('omp-settings'))).toEqual({
        modelRoles: { default: 'cherry-DeepSeek/deepseek-chat' }
      })
    })

    it('prefers the Anthropic dialect when the provider exposes it', async () => {
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'anthropic::claude-4' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const modelsContent = files.find((file) => file.target === 'omp-models')
      if (!modelsContent || typeof modelsContent.content !== 'string') throw new Error('Expected OMP models file')
      expect(parseYaml(modelsContent.content).providers['cherry-Anthropic'].api).toBe('anthropic-messages')
      const settings = parseYaml(getWritten('omp-settings'))
      expect(settings.modelRoles.default).toBe('cherry-Anthropic/claude-4')
    })

    it('preserves user-owned YAML presentation and replaces a stale Cherry provider and default', async () => {
      existing[ompModelsPath] = [
        '# user-owned comment',
        'providers:',
        '  cherry-old: { baseUrl: https://old.example, api: openai-completions, apiKey: stale }',
        '  user-relay: { baseUrl: https://relay.example, api: openai-completions }',
        ''
      ].join('\n')
      existing[ompAgentConfigPath] = [
        '# config comment',
        'theme: dark',
        'modelRoles:',
        '  default: cherry-old/old-model',
        '  smol: user-relay/small-model',
        ''
      ].join('\n')
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'deepseek::deepseek-chat' })

      const modelsContent = getWritten('omp-models')
      expect(modelsContent).toContain('# user-owned comment')
      const parsedModels = parseYaml(modelsContent)
      expect(parsedModels.providers['cherry-old']).toBeUndefined()
      expect(parsedModels.providers['cherry-DeepSeek'].baseUrl).toBe('https://api.deepseek.com/v1')
      expect(parsedModels.providers['user-relay']).toBeDefined()
      const configContent = getWritten('omp-settings')
      expect(configContent).toContain('# config comment')
      const parsedConfig = parseYaml(configContent)
      expect(parsedConfig.theme).toBe('dark')
      expect(parsedConfig.modelRoles.default).toBe('cherry-DeepSeek/deepseek-chat')
      expect(parsedConfig.modelRoles.smol).toBe('user-relay/small-model')
    })

    it('forwards provider headers to the OMP provider entry', async () => {
      const providerWithHeaders = {
        ...openaiCompatProvider,
        settings: { extraHeaders: { 'X-Title': 'Cherry Studio', 'HTTP-Referer': 'https://cherry-ai.com' } }
      } as unknown as Provider
      mockGet({
        '/providers/deepseek': () => providerWithHeaders,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'deepseek::deepseek-chat' })

      expect(parseYaml(getWritten('omp-models')).providers['cherry-DeepSeek'].headers).toEqual({
        'X-Title': 'Cherry Studio',
        'HTTP-Referer': 'https://cherry-ai.com'
      })
    })

    it('round-trips the connection through extract and update without drift', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'deepseek::deepseek-chat' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const modelsFile = files.find((file) => file.target === 'omp-models')
      const configFile = files.find((file) => file.target === 'omp-settings')
      if (
        !modelsFile ||
        typeof modelsFile.content !== 'string' ||
        !configFile ||
        typeof configFile.content !== 'string'
      ) {
        throw new Error('Expected OMP models and config files')
      }
      const draft = [
        {
          target: 'omp-models',
          label: 'Oh My Pi models.yml',
          path: ompModelsPath,
          language: 'yaml',
          content: modelsFile.content
        } as const,
        {
          target: 'omp-settings',
          label: 'Oh My Pi config.yml',
          path: ompAgentConfigPath,
          language: 'yaml',
          content: configFile.content
        } as const
      ]
      expect(extractConnectionFromCliConfigDraft(CodeCli.OMP, [...draft])).toEqual({
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-secret',
        model: 'deepseek-chat'
      })

      const updated = updateCliConfigDraftConfig(CodeCli.OMP, [...draft], {})
      const updatedModels = updated.find((file) => file.target === 'omp-models')!
      const updatedConfig = updated.find((file) => file.target === 'omp-settings')!
      const draftModels = draft.find((file) => file.target === 'omp-models')!
      const draftConfig = draft.find((file) => file.target === 'omp-settings')!
      expect(parseYaml(updatedModels.content)).toEqual(parseYaml(draftModels.content))
      expect(parseYaml(updatedConfig.content)).toEqual(parseYaml(draftConfig.content))
    })

    it('reads the model from config.yml modelRoles.default when it points at the cherry provider', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'deepseek::deepseek-chat' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const modelsFile = files.find((file) => file.target === 'omp-models')
      if (!modelsFile || typeof modelsFile.content !== 'string') throw new Error('Expected OMP models file')
      const draft = [
        {
          target: 'omp-models',
          label: 'Oh My Pi models.yml',
          path: ompModelsPath,
          language: 'yaml',
          content: modelsFile.content
        } as const,
        {
          target: 'omp-settings',
          label: 'Oh My Pi config.yml',
          path: ompAgentConfigPath,
          language: 'yaml',
          content: 'modelRoles:\n  default: cherry-DeepSeek/deepseek-chat\n'
        } as const
      ]
      expect(extractConnectionFromCliConfigDraft(CodeCli.OMP, [...draft])?.model).toBe('deepseek-chat')
    })

    it('prefers modelRoles.default over the first models.yml entry when they differ', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'deepseek::deepseek-chat' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const modelsFile = files.find((file) => file.target === 'omp-models')
      if (!modelsFile || typeof modelsFile.content !== 'string') throw new Error('Expected OMP models file')
      const draft = [
        {
          target: 'omp-models',
          label: 'Oh My Pi models.yml',
          path: ompModelsPath,
          language: 'yaml',
          content: modelsFile.content
        } as const,
        {
          target: 'omp-settings',
          label: 'Oh My Pi config.yml',
          path: ompAgentConfigPath,
          language: 'yaml',
          content: 'modelRoles:\n  default: cherry-DeepSeek/other-model\n  smol: user/other\n'
        } as const
      ]
      expect(extractConnectionFromCliConfigDraft(CodeCli.OMP, [...draft])?.model).toBe('other-model')
    })

    it('preserves the draft content on update when no config changes are supplied', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'deepseek::deepseek-chat' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const modelsFile = files.find((file) => file.target === 'omp-models')
      const configFile = files.find((file) => file.target === 'omp-settings')
      if (
        !modelsFile ||
        typeof modelsFile.content !== 'string' ||
        !configFile ||
        typeof configFile.content !== 'string'
      ) {
        throw new Error('Expected OMP models and config files')
      }
      const draft = [
        {
          target: 'omp-models',
          label: 'Oh My Pi models.yml',
          path: ompModelsPath,
          language: 'yaml',
          content: modelsFile.content
        } as const,
        {
          target: 'omp-settings',
          label: 'Oh My Pi config.yml',
          path: ompAgentConfigPath,
          language: 'yaml',
          content: configFile.content
        } as const
      ]
      const updated = updateCliConfigDraftConfig(CodeCli.OMP, [...draft], {})
      // OMP update is currently a pass-through (no tool-param blob to re-render).
      expect(updated).toEqual(draft)
    })

    it('rejects the draft when the on-disk models config cannot be parsed', async () => {
      existing[ompModelsPath] = 'providers: [unclosed\n'
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await expect(writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'deepseek::deepseek-chat' })).rejects.toThrow(
        /Failed to parse Oh My Pi models\.yml/
      )
    })

    it('rejects the draft when the on-disk agent config cannot be parsed', async () => {
      existing[ompAgentConfigPath] = 'modelRoles: [unclosed\n'
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await expect(writeCliConfigDraft({ cliTool: CodeCli.OMP, modelId: 'deepseek::deepseek-chat' })).rejects.toThrow(
        /Failed to parse Oh My Pi config\.yml/
      )
    })
  })

  describe('claude-code (~/.claude/settings.json)', () => {
    it('injects ANTHROPIC_AUTH_TOKEN/BASE_URL/MODEL into the env block', async () => {
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'anthropic::claude-sonnet-4-5'
      })

      expect(written).not.toBeNull()
      const parsed = JSON.parse(written!.content)
      expect(parsed.env).toEqual({
        ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
        ANTHROPIC_AUTH_TOKEN: 'sk-secret',
        ANTHROPIC_MODEL: 'claude-sonnet-4-5'
      })
    })

    it('normalizes a versioned CherryIN endpoint before writing Claude Code config', async () => {
      const versionedCherryinProvider = {
        ...cherryinProvider,
        endpointConfigs: {
          ...cherryinProvider.endpointConfigs,
          'anthropic-messages': { baseUrl: 'https://open.cherryin.net/v1/' }
        }
      } as Provider
      mockGet({
        '/providers/cherryin': () => versionedCherryinProvider,
        '/providers/cherryin/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'cherryin::moonshotai/kimi-k3'
      })

      expect(JSON.parse(written!.content).env).toEqual({
        ANTHROPIC_BASE_URL: 'https://open.cherryin.net',
        ANTHROPIC_AUTH_TOKEN: 'sk-secret',
        ANTHROPIC_MODEL: 'moonshotai/kimi-k3'
      })
    })

    it('injects a placeholder auth token for Ollama, which needs no real API key', async () => {
      mockGet({
        '/providers/ollama': () => ollamaProvider,
        '/providers/ollama/api-keys': () => ({ keys: [] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'ollama::llama3'
      })

      expect(written).not.toBeNull()
      const parsed = JSON.parse(written!.content)
      expect(parsed.env).toEqual({
        ANTHROPIC_BASE_URL: 'http://localhost:11434',
        ANTHROPIC_AUTH_TOKEN: 'ollama',
        ANTHROPIC_MODEL: 'llama3'
      })
    })

    it('injects a per-provider placeholder auth token for a keyless local provider', async () => {
      mockGet({
        '/providers/omlx': () => omlxProvider,
        '/providers/omlx/api-keys': () => ({ keys: [] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'omlx::qwen3-coder-30b'
      })

      expect(written).not.toBeNull()
      const parsed = JSON.parse(written!.content)
      expect(parsed.env).toEqual({
        ANTHROPIC_BASE_URL: 'http://localhost:8000',
        ANTHROPIC_AUTH_TOKEN: 'omlx',
        ANTHROPIC_MODEL: 'qwen3-coder-30b'
      })
    })

    it('writes a keyless local provider through the Qwen Code writer without an API key', async () => {
      mockGet({
        '/providers/omlx': () => omlxProvider,
        '/providers/omlx/api-keys': () => ({ keys: [] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.QWEN_CODE,
        modelId: 'omlx::qwen3-coder-30b'
      })

      expect(written).not.toBeNull()
    })

    it('accepts a keyless Ollama provider and injects the placeholder token', async () => {
      mockGet({
        '/providers/ollama': () => ollamaProvider,
        '/providers/ollama/api-keys': () => ({ keys: [] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.MINIMAX_CODE, modelId: 'ollama::llama3' })

      const files = vi.mocked(mocks.request).mock.calls.at(-1)?.[1].files as CliConfigWriteFile[]
      const config = files[0]
      if (!config || typeof config.content !== 'string') throw new Error('Expected MiniMax config file')
      const parsed = parseYaml(config.content)
      expect(parsed.custom_provider['cherry-Ollama']).toMatchObject({
        api: 'anthropic-messages',
        options: { apiKey: 'ollama', baseURL: 'http://localhost:11434' }
      })
      expect(parsed.defaultModel).toBe('custom_provider:cherry-Ollama/llama3')
    })

    it('omits ANTHROPIC_MODEL for detailed Claude model config', async () => {
      existing['/resolved~/.claude/settings.json'] = JSON.stringify({
        env: {
          KEEP: '1',
          ANTHROPIC_MODEL: 'old-common'
        }
      })
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'anthropic::claude-sonnet-4-5',
        configBlob: {
          env: {
            ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-sonnet-4-5',
            ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: 'claude-sonnet-4-5'
          }
        },
        writePrimaryModel: false
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.env.KEEP).toBe('1')
      expect(parsed.env.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com')
      expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-secret')
      expect(parsed.env).not.toHaveProperty('ANTHROPIC_MODEL')
      expect(parsed.env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBe('claude-sonnet-4-5')
      expect(parsed.env.ANTHROPIC_DEFAULT_FABLE_MODEL_NAME).toBe('claude-sonnet-4-5')
    })

    // Fail-closed credential guard: the generated settings file carries one ANTHROPIC_AUTH_TOKEN
    // for every Claude role, so a role model whose effective key binding differs from the context
    // model's must abort the write instead of silently authenticating under the wrong
    // account/quota. The gateway path enforces bindings server-side and is not covered here.
    describe('role key binding guard', () => {
      const mainKey: ApiKeyEntry = { id: 'k1', key: 'sk-bound-main', isEnabled: true }
      const otherKey: ApiKeyEntry = { id: 'k2', key: 'sk-bound-other', isEnabled: true }
      const boundProviders = {
        '/providers/anthropic/api-keys': () => ({ keys: [mainKey, otherKey] }),
        '/providers/anthropic': () => anthropicProvider
      }
      const detailedBlob = (haiku: string, extra: Record<string, string> = {}) => ({
        env: {
          ANTHROPIC_DEFAULT_FABLE_MODEL: 'claude-main',
          ANTHROPIC_DEFAULT_HAIKU_MODEL: haiku,
          ...extra
        }
      })

      it('rejects when a detailed role model is bound to a different key, writing nothing', async () => {
        mockGet({
          ...boundProviders,
          '/models/anthropic::claude-main': () => ({ id: 'anthropic::claude-main', name: 'Main', apiKeyId: 'k1' }),
          '/models/anthropic::claude-fast': () => ({ id: 'anthropic::claude-fast', name: 'Fast', apiKeyId: 'k2' })
        })

        await expect(
          writeCliConfigDraft({
            cliTool: CodeCli.CLAUDE_CODE,
            modelId: 'anthropic::claude-main',
            configBlob: detailedBlob('claude-fast'),
            writePrimaryModel: false
          })
        ).rejects.toThrow('single credential')
        expect(writes).toEqual([])
      })

      it('resolves delimiter-containing raw role IDs within the selected provider before writing', async () => {
        mockGet({
          ...boundProviders,
          '/models/anthropic::claude-main': () => ({ id: 'anthropic::claude-main', name: 'Main', apiKeyId: null }),
          '/models/anthropic::vendor::haiku': () => ({ id: 'anthropic::vendor::haiku', name: 'Haiku', apiKeyId: 'k2' }),
          '/models/': () => null
        })
        await expect(
          writeCliConfigDraft({
            cliTool: CodeCli.CLAUDE_CODE,
            modelId: 'anthropic::claude-main',
            configBlob: detailedBlob('vendor::haiku'),
            writePrimaryModel: false
          })
        ).rejects.toThrow('single credential')
        expect(dataApiService.get).toHaveBeenCalledWith('/models/anthropic::vendor::haiku')
        expect(writes).toEqual([])
      })

      it('rejects when the context model is bound but a role model is not', async () => {
        mockGet({
          ...boundProviders,
          '/models/anthropic::claude-main': () => ({ id: 'anthropic::claude-main', name: 'Main', apiKeyId: 'k1' }),
          '/models/anthropic::claude-fast': () => ({ id: 'anthropic::claude-fast', name: 'Fast', apiKeyId: null })
        })

        await expect(
          writeCliConfigDraft({
            cliTool: CodeCli.CLAUDE_CODE,
            modelId: 'anthropic::claude-main',
            configBlob: detailedBlob('claude-fast'),
            writePrimaryModel: false
          })
        ).rejects.toThrow('single credential')
        expect(writes).toEqual([])
      })

      it('rejects an unverifiable role value while the context model is pinned to a key', async () => {
        mockGet({
          ...boundProviders,
          '/models/anthropic::claude-main': () => ({ id: 'anthropic::claude-main', name: 'Main', apiKeyId: 'k1' }),
          '/models/': () => null
        })

        await expect(
          writeCliConfigDraft({
            cliTool: CodeCli.CLAUDE_CODE,
            modelId: 'anthropic::claude-main',
            configBlob: detailedBlob('claude-not-in-cherry'),
            writePrimaryModel: false
          })
        ).rejects.toThrow('single credential')
        expect(writes).toEqual([])
      })

      it('writes when every configured role shares the context binding', async () => {
        mockGet({
          ...boundProviders,
          '/models/anthropic::claude-main': () => ({ id: 'anthropic::claude-main', name: 'Main', apiKeyId: 'k1' }),
          '/models/anthropic::claude-fast': () => ({ id: 'anthropic::claude-fast', name: 'Fast', apiKeyId: 'k1' }),
          '/models/anthropic::claude-agent': () => ({ id: 'anthropic::claude-agent', name: 'Agent', apiKeyId: 'k1' })
        })

        await writeCliConfigDraft({
          cliTool: CodeCli.CLAUDE_CODE,
          modelId: 'anthropic::claude-main',
          configBlob: detailedBlob('claude-fast', { CLAUDE_CODE_SUBAGENT_MODEL: 'claude-agent' }),
          writePrimaryModel: false
        })

        const parsed = JSON.parse(written!.content)
        expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-bound-main')
        expect(parsed.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-fast')
        expect(parsed.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('claude-agent')
      })

      it('preserves automatic selection when neither the context model nor a role binds a key', async () => {
        mockGet({
          ...boundProviders,
          '/models/anthropic::claude-main': () => ({ id: 'anthropic::claude-main', name: 'Main', apiKeyId: null }),
          '/models/anthropic::claude-fast': () => ({ id: 'anthropic::claude-fast', name: 'Fast', apiKeyId: null })
        })

        await writeCliConfigDraft({
          cliTool: CodeCli.CLAUDE_CODE,
          modelId: 'anthropic::claude-main',
          configBlob: detailedBlob('claude-fast'),
          writePrimaryModel: false
        })

        const parsed = JSON.parse(written!.content)
        expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-bound-main')
      })

      it('treats a NOT_FOUND role model read as genuine absence, bound context still rejects', async () => {
        mockGet({
          ...boundProviders,
          '/models/anthropic::claude-main': () => ({ id: 'anthropic::claude-main', name: 'Main', apiKeyId: 'k1' }),
          '/models/anthropic::claude-fast': () => {
            throw DataApiErrorFactory.notFound('Model', 'anthropic/claude-fast')
          }
        })

        await expect(
          writeCliConfigDraft({
            cliTool: CodeCli.CLAUDE_CODE,
            modelId: 'anthropic::claude-main',
            configBlob: detailedBlob('claude-fast'),
            writePrimaryModel: false
          })
        ).rejects.toThrow('single credential')
        expect(writes).toEqual([])
      })

      it('aborts the write when a role model read fails with a real error, writing nothing', async () => {
        mockGet({
          ...boundProviders,
          '/models/anthropic::claude-main': () => ({ id: 'anthropic::claude-main', name: 'Main', apiKeyId: null }),
          '/models/anthropic::claude-fast': () => {
            throw DataApiErrorFactory.create(ErrorCode.SERVICE_UNAVAILABLE, 'database offline')
          }
        })

        // The context model is unbound, so swallowing this failure would silently write.
        await expect(
          writeCliConfigDraft({
            cliTool: CodeCli.CLAUDE_CODE,
            modelId: 'anthropic::claude-main',
            configBlob: detailedBlob('claude-fast'),
            writePrimaryModel: false
          })
        ).rejects.toThrow('database offline')
        expect(writes).toEqual([])
      })

      it('keeps writing unknown role aliases when the context model is unbound', async () => {
        mockGet({
          ...boundProviders,
          '/models/': () => null
        })

        await writeCliConfigDraft({
          cliTool: CodeCli.CLAUDE_CODE,
          modelId: 'anthropic::claude-main',
          configBlob: detailedBlob('claude-not-in-cherry'),
          writePrimaryModel: false
        })

        const parsed = JSON.parse(written!.content)
        expect(parsed.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-not-in-cherry')
      })
    })

    it('round-trips a primary model together with an independent Subagent override', async () => {
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'anthropic::claude-sonnet-4-5',
        configBlob: { env: { CLAUDE_CODE_SUBAGENT_MODEL: 'claude-haiku-4-5' } }
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.env.ANTHROPIC_MODEL).toBe('claude-sonnet-4-5')
      expect(parsed.env.CLAUDE_CODE_SUBAGENT_MODEL).toBe('claude-haiku-4-5')
    })

    it('deep-merges, preserving unrelated keys (mcpServers/theme) and clearing stale managed env keys', async () => {
      existing['/resolved~/.claude/settings.json'] = JSON.stringify({
        mcpServers: { fs: { command: 'npx' } },
        theme: 'dark',
        env: { ANTHROPIC_AUTH_TOKEN: 'sk-stale', KEEP: '1' }
      })
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'anthropic::claude-sonnet-4-5'
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.mcpServers).toEqual({ fs: { command: 'npx' } })
      expect(parsed.theme).toBe('dark')
      expect(parsed.env.KEEP).toBe('1')
      // stale token dropped, new token injected
      expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe('sk-secret')
    })

    it('drops previous config quick-options / model-roles / attribution / reasoning effort on switch', async () => {
      // Simulate a CLI config file written by a previous config that had every
      // Cherry-managed field set. The new config asserts none of them, so all
      // Cherry-managed keys must be cleared (each config is independent).
      existing['/resolved~/.claude/settings.json'] = JSON.stringify({
        theme: 'dark',
        attribution: { commit: '', pr: '' },
        effortLevel: 'xhigh',
        permissions: { defaultMode: 'bypassPermissions', allow: ['Bash(ls)'] },
        env: {
          KEEP: '1',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'old-sonnet',
          ANTHROPIC_DEFAULT_SONNET_MODEL_NAME: 'old-sonnet',
          ANTHROPIC_DEFAULT_FABLE_MODEL: 'old-fable',
          ANTHROPIC_DEFAULT_FABLE_MODEL_NAME: 'old-fable',
          ENABLE_TOOL_SEARCH: 'true',
          CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1',
          CLAUDE_CODE_EFFORT_LEVEL: 'max',
          DISABLE_AUTOUPDATER: '1'
        }
      })
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'anthropic::claude-sonnet-4-5'
        // no configBlob: nothing re-asserted
      })

      const parsed = JSON.parse(written!.content)
      // unrelated key preserved
      expect(parsed.theme).toBe('dark')
      expect(parsed.env.KEEP).toBe('1')
      // stale managed env keys dropped
      expect(parsed.env).not.toHaveProperty('ANTHROPIC_DEFAULT_SONNET_MODEL')
      expect(parsed.env).not.toHaveProperty('ANTHROPIC_DEFAULT_SONNET_MODEL_NAME')
      expect(parsed.env).not.toHaveProperty('ANTHROPIC_DEFAULT_FABLE_MODEL')
      expect(parsed.env).not.toHaveProperty('ANTHROPIC_DEFAULT_FABLE_MODEL_NAME')
      expect(parsed.env).not.toHaveProperty('ENABLE_TOOL_SEARCH')
      expect(parsed.env).not.toHaveProperty('CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS')
      expect(parsed.env).not.toHaveProperty('CLAUDE_CODE_EFFORT_LEVEL')
      expect(parsed.env).not.toHaveProperty('DISABLE_AUTOUPDATER')
      // stale attribution dropped
      expect(parsed).not.toHaveProperty('attribution')
      // stale reasoning effort dropped
      expect(parsed).not.toHaveProperty('effortLevel')
      // stale managed permission mode dropped, user-owned permission rules preserved
      expect(parsed.permissions).toEqual({ allow: ['Bash(ls)'] })
    })

    it('writes only the managed Claude permission mode under permissions', async () => {
      existing['/resolved~/.claude/settings.json'] = JSON.stringify({
        permissions: { allow: ['Bash(ls)'] }
      })
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'anthropic::claude-sonnet-4-5',
        configBlob: { permissions: { defaultMode: 'acceptEdits', deny: ['Bash(rm -rf *)'] } }
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.permissions).toEqual({
        allow: ['Bash(ls)'],
        defaultMode: 'acceptEdits'
      })
    })

    it('writes an explicitly-supplied hand-edited draft verbatim for a real provider (no rebuild)', async () => {
      // Complement of the gateway-rebuild path: for a real provider, a supplied draft is written
      // through as-is — no rebuild, so the resolved provider key is NOT injected and the user's
      // hand-edited managed values survive. (Guards the `args.gateway || !files?.length` branch.)
      const editedDraft = {
        target: 'claude-settings' as const,
        label: 'Claude settings',
        path: '/resolved~/.claude/settings.json',
        language: 'json' as const,
        content: JSON.stringify({
          theme: 'dark',
          env: { ANTHROPIC_AUTH_TOKEN: 'hand-edited-token', ANTHROPIC_MODEL: 'hand-model' }
        })
      }
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'anthropic::claude-sonnet-4-5',
        files: [editedDraft]
      })

      // Written byte-for-byte: the resolved provider key (sk-secret) is never merged in.
      expect(written!.content).toBe(editedDraft.content)
    })

    it('writes the managed Claude reasoning effort', async () => {
      existing['/resolved~/.claude/settings.json'] = JSON.stringify({ theme: 'dark' })
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'anthropic::claude-sonnet-4-5',
        configBlob: { effortLevel: 'high' }
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.effortLevel).toBe('high')
      expect(parsed.theme).toBe('dark')
    })
  })

  describe('codex (~/.codex/config.toml + auth.json)', () => {
    const findWrite = (suffix: string) => writes.find((w) => w.path.endsWith(suffix))

    it('writes selected model capacity with the direct Responses connection', async () => {
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'deepseek::large-model', contextWindow: 1000000 })
      })
      await writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::large-model' })
      const config = parseToml(findWrite('config.toml')!.content) as Record<string, any>
      expect(config.model_context_window).toBe(1000000)
      expect(config.model).toBe('large-model')
      expect(config.model_provider).toBe('cherry-DeepSeek')
      expect(config.model_providers['cherry-DeepSeek'].base_url).toBe('https://api.deepseek.com/v1')
      expect(JSON.parse(findWrite('auth.json')!.content).OPENAI_API_KEY).toBe('sk-secret')
    })

    it.each(['null', 'missing', 'fresh'])('preserves existing limits when metadata is %s', async (kind) => {
      if (kind !== 'fresh')
        existing['/resolved~/.codex/config.toml'] =
          'model_context_window = 1000000\nmodel_auto_compact_token_limit = 900000\n'
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => (kind === 'missing' ? { id: 'deepseek::large-model' } : null)
      })
      await writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::large-model' })
      const config = parseToml(findWrite('config.toml')!.content) as Record<string, any>
      expect(config.model).toBe('large-model')
      if (kind === 'fresh') {
        expect(config).not.toHaveProperty('model_context_window')
        expect(config).not.toHaveProperty('model_auto_compact_token_limit')
      } else {
        expect(config.model_context_window).toBe(1000000)
        expect(config.model_auto_compact_token_limit).toBe(900000)
      }
    })

    // Fail-closed credential guard: on the direct path the model record carries the per-model
    // key binding, so a rejected metadata read must abort the write (nothing touches disk)
    // rather than silently authenticate under the first enabled key. The gateway path above
    // still degrades quietly because bindings are enforced server-side there.
    it('aborts the write when metadata is rejected (fail-closed credential guard)', async () => {
      existing['/resolved~/.codex/config.toml'] =
        'model_context_window = 1000000\nmodel_auto_compact_token_limit = 900000\n'
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => {
          throw new Error('unavailable')
        }
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::large-model' })
      ).rejects.toThrow('credential selection')
      expect(writes).toEqual([])
    })

    it('submits supplied direct-provider drafts verbatim despite different metadata', async () => {
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'deepseek::large-model', contextWindow: 1000000 })
      })
      const content = 'model_context_window = 800000\nuser_key = "keep"\n'
      const files = [
        { target: 'codex-config' as const, label: '', path: '', language: 'toml' as const, content },
        {
          target: 'codex-auth' as const,
          label: '',
          path: '',
          language: 'json' as const,
          content: '{"OPENAI_API_KEY":"custom"}'
        }
      ]
      await writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::large-model', files })
      expect(findWrite('config.toml')!.content).toBe(content)
      expect(findWrite('auth.json')!.content).toBe(files[1].content)
    })

    it('writes both auth.json (OPENAI_API_KEY) and config.toml with wire_api = responses', async () => {
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPENAI_CODEX,
        modelId: 'deepseek::deepseek-chat'
      })

      const tomlWrite = findWrite('config.toml')
      const authWrite = findWrite('auth.json')
      expect(tomlWrite).toBeTruthy()
      expect(authWrite).toBeTruthy()

      const { parse: parseToml } = await import('smol-toml')
      const parsed = parseToml(tomlWrite!.content) as Record<string, any>
      expect(parsed.model).toBe('deepseek-chat')
      expect(parsed.model_provider).toBe('cherry-DeepSeek')
      expect(parsed.model_providers['cherry-DeepSeek'].base_url).toBe('https://api.deepseek.com/v1')
      expect(parsed.model_providers['cherry-DeepSeek'].requires_openai_auth).toBe(true)
      // Codex rejects `wire_api = "chat"`; only the Responses API is supported.
      expect(parsed.model_providers['cherry-DeepSeek'].wire_api).toBe('responses')
      // key lives in auth.json now, not as a bearer token
      expect(parsed.model_providers['cherry-DeepSeek']).not.toHaveProperty('experimental_bearer_token')
      expect(parsed.model_providers['cherry-DeepSeek'].name).toBe('DeepSeek')
      // goal mode is off by default → no features block
      expect(parsed).not.toHaveProperty('features')

      const authParsed = JSON.parse(authWrite!.content)
      expect(authParsed.OPENAI_API_KEY).toBe('sk-secret')
    })

    it('rejects a chat-completions-only provider (Codex no longer supports wire_api = "chat")', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::deepseek-chat' })
      ).rejects.toThrow(/Responses API endpoint/)
      // No file is touched when the provider cannot back Codex.
      expect(writes).toEqual([])
    })

    it('replaces an existing Codex credential with the current model-bound key', async () => {
      existing['/resolved~/.codex/auth.json'] = JSON.stringify({ OPENAI_API_KEY: 'old-account', custom: 'keep' })
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({
          keys: [enabledKey, { id: 'key-b', key: 'current-bound-key', isEnabled: true }]
        }),
        '/models/': () => ({ id: 'deepseek::deepseek-chat', apiKeyId: 'key-b' })
      })
      await writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::deepseek-chat' })
      expect(JSON.parse(findWrite('auth.json')!.content)).toMatchObject({
        OPENAI_API_KEY: 'current-bound-key',
        custom: 'keep'
      })
    })

    it('switches auth.json from ChatGPT OAuth to API-key mode while preserving the official login', async () => {
      existing['/resolved~/.codex/auth.json'] = JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { id_token: 'oauth-jwt', access_token: 'oauth-access' }
      })
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPENAI_CODEX,
        modelId: 'deepseek::deepseek-chat'
      })

      const authParsed = JSON.parse(findWrite('auth.json')!.content)
      expect(authParsed.auth_mode).toBe('apikey')
      expect(authParsed.tokens).toEqual({ id_token: 'oauth-jwt', access_token: 'oauth-access' })
      expect(authParsed.OPENAI_API_KEY).toBe('sk-secret')
    })

    it('applies goal mode + remote compaction + permission mode + reasoning effort from the config blob', async () => {
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPENAI_CODEX,
        modelId: 'deepseek::deepseek-chat',
        configBlob: { goalMode: true, remoteCompaction: true, permissionMode: 'workspace', reasoningEffort: 'high' }
      })

      const { parse: parseToml } = await import('smol-toml')
      const parsed = parseToml(findWrite('config.toml')!.content) as Record<string, any>
      expect(parsed.features).toEqual({ goals: true })
      expect(parsed.model_providers['cherry-DeepSeek'].name).toBe('OpenAI')
      expect(parsed.approval_policy).toBe('on-request')
      expect(parsed.sandbox_mode).toBe('workspace-write')
      expect(parsed.model_reasoning_effort).toBe('high')
      expect(parsed).not.toHaveProperty('default_permissions')
    })

    it('preserves native tool options when applying only a new provider connection', async () => {
      existing['/resolved~/.codex/config.toml'] = [
        'model = "deepseek-chat"',
        'model_provider = "cherry-DeepSeek"',
        'approval_policy = "never"',
        'sandbox_mode = "danger-full-access"',
        'default_permissions = ":danger-full-access"',
        'model_reasoning_effort = "high"',
        '',
        '[features]',
        'goals = true',
        '',
        '[model_providers.cherry-DeepSeek]',
        'name = "OpenAI"',
        'base_url = "https://api.deepseek.com/v1"',
        'wire_api = "responses"',
        'requires_openai_auth = true',
        ''
      ].join('\n')
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPENAI_CODEX,
        modelId: 'deepseek::deepseek-chat'
        // no goalMode / remoteCompaction in the blob
      })

      const { parse: parseToml } = await import('smol-toml')
      const parsed = parseToml(findWrite('config.toml')!.content) as Record<string, any>
      expect(parsed).toMatchObject({
        features: { goals: true },
        approval_policy: 'never',
        sandbox_mode: 'danger-full-access',
        default_permissions: ':danger-full-access',
        model_reasoning_effort: 'high'
      })
      expect(parsed.model_providers['cherry-DeepSeek'].name).toBe('DeepSeek')
    })

    // Regression: Codex treats a model_providers[...].name of exactly "OpenAI" as a signal
    // that remote compaction is on, regardless of the actual toggle — so a provider whose
    // display name really is "OpenAI" must never be written verbatim unless that mode is on.
    it('avoids the "OpenAI" name collision when the provider is actually named OpenAI (remote compaction off)', async () => {
      const openaiNamedProvider = { ...codexProvider, name: 'OpenAI' }
      mockGet({
        '/providers/deepseek': () => openaiNamedProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::deepseek-chat' })

      const { parse: parseToml } = await import('smol-toml')
      const parsed = parseToml(findWrite('config.toml')!.content) as Record<string, any>
      expect(parsed.model_providers['cherry-OpenAI'].name).toBe('OpenAI (Cherry)')
    })

    it('writes the literal "OpenAI" name when remote compaction is actually on', async () => {
      const openaiNamedProvider = { ...codexProvider, name: 'OpenAI' }
      mockGet({
        '/providers/deepseek': () => openaiNamedProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPENAI_CODEX,
        modelId: 'deepseek::deepseek-chat',
        configBlob: { remoteCompaction: true }
      })

      const { parse: parseToml } = await import('smol-toml')
      const parsed = parseToml(findWrite('config.toml')!.content) as Record<string, any>
      expect(parsed.model_providers['cherry-OpenAI'].name).toBe('OpenAI')
    })

    it('uses the responses endpoint even when a chat-completions endpoint is also present', async () => {
      const responsesProvider = {
        ...openaiCompatProvider,
        endpointConfigs: {
          'openai-chat-completions': { baseUrl: 'https://chat.example.com' },
          'openai-responses': { baseUrl: 'https://api.deepseek.com/v1' }
        }
      } as unknown as Provider
      mockGet({
        '/providers/deepseek': () => responsesProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::deepseek-chat' })

      const { parse: parseToml } = await import('smol-toml')
      const parsed = parseToml(findWrite('config.toml')!.content) as Record<string, any>
      expect(parsed.model_providers['cherry-DeepSeek'].base_url).toBe('https://api.deepseek.com/v1')
      expect(parsed.model_providers['cherry-DeepSeek'].wire_api).toBe('responses')
    })

    it('throws when the provider has no Responses API endpoint', async () => {
      const noResponses = { ...openaiCompatProvider, endpointConfigs: {} } as unknown as Provider
      mockGet({
        '/providers/deepseek': () => noResponses,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::deepseek-chat' })
      ).rejects.toThrow(/Responses API endpoint/)
    })

    it('appends /v1 to a responses base_url missing the version segment', async () => {
      const noVersionProvider = {
        ...openaiCompatProvider,
        endpointConfigs: { 'openai-responses': { baseUrl: 'https://api.deepseek.com' } }
      } as unknown as Provider
      mockGet({
        '/providers/deepseek': () => noVersionProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::deepseek-chat' })

      const { parse: parseToml } = await import('smol-toml')
      const parsed = parseToml(findWrite('config.toml')!.content) as Record<string, any>
      expect(parsed.model_providers['cherry-DeepSeek'].base_url).toBe('https://api.deepseek.com/v1')
    })
  })

  describe('opencode (~/.config/opencode/opencode.json)', () => {
    const opencodeWrite = () => writes.find((w) => w.path.endsWith('opencode.json'))!

    const reasoningModel = {
      id: 'deepseek-chat',
      name: 'DeepSeek Chat',
      reasoning: { selectableEfforts: ['low', 'medium', 'high'] }
    } as unknown

    it('writes a Cherry-* provider with the model and no reasoning by default', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'deepseek::deepseek-chat'
      })

      const parsed = JSON.parse(opencodeWrite().content)
      const provider = parsed.provider['cherry-DeepSeek']
      expect(provider.npm).toBe('@ai-sdk/openai-compatible')
      expect(provider.options.apiKey).toBe('sk-secret')
      expect(provider.options.baseURL).toBe('https://api.deepseek.com/v1')
      const model = provider.models['deepseek-chat']
      expect(model.name).toBe('deepseek-chat')
      expect(model).not.toHaveProperty('reasoning')
      expect(model).not.toHaveProperty('limit')
      // Top-level default-model selector — OpenCode's launch reads the model from here
      // (no --model flag), so it must reference the exact provider key + model key above.
      expect(parsed.model).toBe('cherry-DeepSeek/deepseek-chat')
    })

    it('forwards provider headers to OpenCode options', async () => {
      const providerWithRequestOptions = {
        ...openaiCompatProvider,
        settings: {
          extraHeaders: { 'HTTP-Referer': 'https://cherry-ai.com', 'X-Title': 'Cherry Studio' }
        }
      } as Provider
      mockGet({
        '/providers/deepseek': () => providerWithRequestOptions,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'deepseek::deepseek-chat'
      })

      const options = JSON.parse(opencodeWrite().content).provider['cherry-DeepSeek'].options
      expect(options.headers).toEqual({
        'HTTP-Referer': 'https://cherry-ai.com',
        'X-Title': 'Cherry Studio'
      })
    })

    it('writes OpenCode model limits from Cherry model metadata', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ contextWindow: 65536, maxOutputTokens: 8192 })
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'deepseek::deepseek-chat'
      })

      expect(JSON.parse(opencodeWrite().content).provider['cherry-DeepSeek'].models['deepseek-chat'].limit).toEqual({
        context: 65536,
        output: 8192
      })
    })

    it.each([{ contextWindow: 1048576 }, { maxOutputTokens: 8192 }, { contextWindow: 1048576, maxOutputTokens: 0 }])(
      'keeps the OpenCode provider valid with incomplete model limits: %j',
      async (limits) => {
        mockGet({
          '/providers/deepseek': () => openaiCompatProvider,
          '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
          '/models/': () => limits
        })
        await writeCliConfigDraft({ cliTool: CodeCli.OPEN_CODE, modelId: 'deepseek::deepseek-chat' })
        const parsed = JSON.parse(opencodeWrite().content)
        expect(parsed.provider['cherry-DeepSeek'].models['deepseek-chat']).not.toHaveProperty('limit')
        expect(parsed.model).toBe('cherry-DeepSeek/deepseek-chat')
      }
    )

    it('enables anthropic thinking when reasoning is on', async () => {
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'anthropic::claude-sonnet-4-5',
        configBlob: { env: { OPENCODE_REASONING: 'true' } }
      })

      const parsed = JSON.parse(opencodeWrite().content)
      const provider = parsed.provider['cherry-Anthropic']
      expect(provider.options.baseURL).toBe('https://api.anthropic.com/v1')
      const model = provider.models['claude-sonnet-4-5']
      expect(model.reasoning).toBe(true)
      expect(model.options.thinking).toEqual({ budgetTokens: 10000, type: 'enabled' })
    })

    it('injects a placeholder auth token for Ollama, which needs no real API key', async () => {
      mockGet({
        '/providers/ollama': () => ollamaProvider,
        '/providers/ollama/api-keys': () => ({ keys: [] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'ollama::llama3'
      })

      const parsed = JSON.parse(opencodeWrite().content)
      const provider = parsed.provider['cherry-Ollama']
      expect(provider.npm).toBe('@ai-sdk/anthropic')
      expect(provider.options.apiKey).toBe('ollama')
      expect(provider.options.baseURL).toBe('http://localhost:11434/v1')
    })

    it('uses reasoningEffort for openai-compatible models that support it', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => reasoningModel
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'deepseek::deepseek-chat',
        configBlob: { env: { OPENCODE_REASONING: 'true' } }
      })

      const parsed = JSON.parse(opencodeWrite().content)
      const model = parsed.provider['cherry-DeepSeek'].models['deepseek-chat']
      expect(model.reasoning).toBe(true)
      expect(model.options.reasoningEffort).toBe('medium')
      // Non-gateway mode also prefers the record's display name over the raw model id.
      expect(model.name).toBe('DeepSeek Chat')
    })

    // Regression: catalog seeds deepseek/dmxapi without `/v1`. @ai-sdk/openai-compatible
    // appends `/chat/completions` directly to baseURL, so a bare host produced
    // `https://api.deepseek.com/chat/completions` → 404.
    it('appends /v1 to an OpenAI-compatible baseURL missing the version', async () => {
      const noVersionProvider = {
        ...openaiCompatProvider,
        endpointConfigs: { 'openai-chat-completions': { baseUrl: 'https://api.deepseek.com' } }
      } as unknown as Provider
      mockGet({
        '/providers/deepseek': () => noVersionProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OPEN_CODE, modelId: 'deepseek::deepseek-chat' })

      const parsed = JSON.parse(opencodeWrite().content)
      expect(parsed.provider['cherry-DeepSeek'].options.baseURL).toBe('https://api.deepseek.com/v1')
    })

    it('uses the model endpoint type and matching baseURL for mixed providers', async () => {
      const mixedProvider = {
        id: 'mixed',
        name: 'Mixed',
        endpointConfigs: {
          'anthropic-messages': { baseUrl: 'https://anthropic.example.com' },
          'openai-chat-completions': { baseUrl: 'https://chat.example.com/v1' }
        },
        defaultChatEndpoint: 'anthropic-messages'
      } as unknown as Provider

      mockGet({
        '/providers/mixed': () => mixedProvider,
        '/providers/mixed/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'gpt-compatible', endpointTypes: ['openai-chat-completions'] })
      })

      await writeCliConfigDraft({ cliTool: CodeCli.OPEN_CODE, modelId: 'mixed::gpt-compatible' })

      const provider = JSON.parse(opencodeWrite().content).provider['cherry-Mixed']
      expect(provider.npm).toBe('@ai-sdk/openai-compatible')
      expect(provider.options.baseURL).toBe('https://chat.example.com/v1')
    })

    it('writes the global OpenCode permission mode', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'deepseek::deepseek-chat',
        configBlob: { permissionMode: 'ask' }
      })

      const parsed = JSON.parse(opencodeWrite().content)
      expect(parsed.permission).toBe('ask')
    })

    it('writes automatic compaction to the OpenCode config file', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'deepseek::deepseek-chat',
        configBlob: { autoCompact: true }
      })

      const parsed = JSON.parse(opencodeWrite().content)
      expect(parsed.compaction.auto).toBe(true)
      expect(parsed).not.toHaveProperty('autoCompact')
    })
  })

  describe('qwen-code (~/.qwen/settings.json)', () => {
    it('applies supported settings from the config blob and drops removed settings', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'deepseek-chat', name: 'DeepSeek Chat' })
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.QWEN_CODE,
        modelId: 'deepseek::deepseek-chat',
        configBlob: {
          general: { vimMode: true, enableAutoUpdate: false, outputLanguage: 'zh-CN', cleanupPeriodDays: 7 },
          ui: { hideBanner: true },
          privacy: { usageStatisticsEnabled: false },
          tools: { approvalMode: 'auto' },
          context: { fileName: ['QWEN.md', 'AGENTS.md'] },
          permissions: {
            autoMode: {
              classifyAllShell: true,
              hints: { allow: ['Run local tests'], softDeny: ['Touch production DB'] }
            }
          }
        }
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.general).toMatchObject({
        vimMode: true,
        enableAutoUpdate: false
      })
      expect(parsed.ui.hideBanner).toBe(true)
      expect(parsed.privacy.usageStatisticsEnabled).toBe(false)
      expect(parsed.tools).toEqual({ approvalMode: 'auto' })
      expect(parsed.context).toBeUndefined()
      expect(parsed.permissions.autoMode).toEqual({
        classifyAllShell: true
      })
      expect(parsed.modelProviders.openai[0]).toMatchObject({
        id: 'deepseek-chat',
        name: 'DeepSeek Chat',
        baseUrl: 'https://api.deepseek.com/v1',
        envKey: 'CHERRY_QWEN_API_KEY'
      })
    })

    it('preserves a field Cherry has no UI for instead of silently deleting it', async () => {
      // `context.fileName` is MANAGED (clear.ts wipes it) but not WRITABLE
      // (no UI control writes it), so a save must leave it untouched.
      existing['/resolved~/.qwen/settings.json'] = JSON.stringify({ context: { fileName: ['QWEN.md'] } })
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'deepseek-chat', name: 'DeepSeek Chat' })
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.QWEN_CODE,
        modelId: 'deepseek::deepseek-chat',
        configBlob: { general: { vimMode: true } }
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.context).toEqual({ fileName: ['QWEN.md'] })
    })
  })

  describe('kimi-code (~/.kimi-code/config.toml)', () => {
    it('applies supported settings from the config blob and drops removed settings', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'deepseek-chat', contextWindow: 65536 })
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.KIMI_CODE,
        modelId: 'deepseek::deepseek-chat',
        configBlob: {
          default_permission_mode: 'auto',
          default_plan_mode: true,
          telemetry: false,
          thinking: { enabled: true, effort: 'high' },
          loop_control: { max_steps_per_turn: 12, max_retries_per_step: 2, reserved_context_size: 50000 },
          background: { max_running_tasks: 4, keep_alive_on_exit: true },
          experimental: { micro_compaction: true }
        }
      })

      const { parse: parseToml } = await import('smol-toml')
      const parsed = parseToml(written!.content) as Record<string, any>
      expect(parsed.default_model).toBe('cherry-DeepSeek')
      expect(parsed.default_permission_mode).toBe('auto')
      expect(parsed.default_plan_mode).toBe(true)
      expect(parsed.telemetry).toBe(false)
      expect(parsed.thinking).toEqual({ enabled: true })
      expect(parsed.loop_control).toBeUndefined()
      expect(parsed.background).toEqual({ keep_alive_on_exit: true })
      expect(parsed.experimental).toEqual({ micro_compaction: true })
      expect(parsed.models['cherry-DeepSeek'].max_context_size).toBe(65536)
    })

    it('preserves a field Cherry has no UI for instead of silently deleting it', async () => {
      // `loop_control.*` is MANAGED (clear.ts wipes it) but not WRITABLE
      // (no UI control writes it), so a save must leave it untouched.
      existing['/resolved~/.kimi-code/config.toml'] = 'loop_control = { max_steps_per_turn = 12 }'
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'deepseek-chat', contextWindow: 65536 })
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.KIMI_CODE,
        modelId: 'deepseek::deepseek-chat',
        configBlob: { thinking: { enabled: true } }
      })

      const { parse: parseToml } = await import('smol-toml')
      const parsed = parseToml(written!.content) as Record<string, any>
      expect(parsed.loop_control).toEqual({ max_steps_per_turn: 12 })
    })
  })

  describe('cherry gateway (synthetic provider — gateway URL + gateway key, never the real provider key)', () => {
    const GATEWAY_BASE_URL = 'http://127.0.0.1:23333'
    // Field-complete synthetic provider, mirroring useApiGatewayProvider: all three
    // endpoints point at the local gateway, so any CLI's endpoint pick resolves to it.
    const gatewayProvider = {
      id: CLI_API_GATEWAY_PROVIDER_ID,
      name: '统一网关',
      endpointConfigs: {
        'anthropic-messages': { baseUrl: GATEWAY_BASE_URL },
        'openai-chat-completions': { baseUrl: GATEWAY_BASE_URL },
        'openai-responses': { baseUrl: GATEWAY_BASE_URL }
      },
      defaultChatEndpoint: 'anthropic-messages'
    } as unknown as Provider
    const gateway = { provider: gatewayProvider, apiKey: 'cs-sk-gateway' }

    it('routes a cross-protocol (OpenAI) model through the gateway for claude-code', async () => {
      mockGet({ '/models/': () => ({ id: 'deepseek-chat' }) })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'deepseek::deepseek-chat',
        gateway
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.env).toEqual({
        ANTHROPIC_BASE_URL: GATEWAY_BASE_URL,
        ANTHROPIC_AUTH_TOKEN: 'cs-sk-gateway',
        // Gateway addressing: single colon, providerId:apiModelId (NOT the "::" internal id).
        ANTHROPIC_MODEL: 'deepseek:deepseek-chat'
      })
      // The real provider is never read, so its key can't leak into the CLI config file.
      expect(dataApiService.get).not.toHaveBeenCalledWith('/providers/deepseek')
      expect(dataApiService.get).not.toHaveBeenCalledWith('/providers/deepseek/api-keys')
    })

    it('addresses by the model record apiModelId when it differs from the internal model id', async () => {
      mockGet({ '/models/': () => ({ id: 'deepseek-chat', apiModelId: 'deepseek-reasoner' }) })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'deepseek::deepseek-chat',
        gateway
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.env.ANTHROPIC_MODEL).toBe('deepseek:deepseek-reasoner')
    })

    it('names the OpenCode provider "cherry-gateway" (not the localized-title-sanitized "cherry-Cherry-")', async () => {
      mockGet({ '/models/': () => ({ id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 1048576 }) })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'deepseek::deepseek-chat',
        gateway
      })

      const parsed = JSON.parse(writes.find((w) => w.path.endsWith('opencode.json'))!.content)
      const provider = parsed.provider['cherry-gateway']
      expect(provider).toBeTruthy()
      expect(provider.options.baseURL).toBe(`${GATEWAY_BASE_URL}/v1`)
      expect(provider.options.apiKey).toBe('cs-sk-gateway')
      // The map key stays the addressing id; `name` is what OpenCode's UI shows, so it
      // carries the display name instead of the opaque gateway id.
      expect(provider.models['deepseek:deepseek-chat'].name).toBe('DeepSeek Chat')
      expect(provider.models['deepseek:deepseek-chat']).not.toHaveProperty('limit')
      // The gateway-addressed model id contains ":" and OpenCode splits the selector at the
      // FIRST "/", so this exact string resolves to provider "cherry-gateway" + that model key.
      expect(parsed.model).toBe('cherry-gateway/deepseek:deepseek-chat')
    })

    it('falls back to the bare model id as the OpenCode display name when the record has none', async () => {
      mockGet({ '/models/': () => ({ id: 'deepseek-chat' }) })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPEN_CODE,
        modelId: 'deepseek::deepseek-chat',
        gateway
      })

      const parsed = JSON.parse(writes.find((w) => w.path.endsWith('opencode.json'))!.content)
      expect(parsed.provider['cherry-gateway'].models['deepseek:deepseek-chat'].name).toBe('deepseek-chat')
    })

    it('rebuilds supplied Codex drafts with model capacity and preserves compaction', async () => {
      mockGet({
        '/models/': () => ({ id: 'deepseek::large-model', apiModelId: 'large-api-model', contextWindow: 1000000 })
      })
      const files = [
        {
          target: 'codex-config' as const,
          label: '',
          path: '',
          language: 'toml' as const,
          content: 'model_context_window = 800000\nmodel_auto_compact_token_limit = 900000\nuser_key = "keep"\n'
        },
        {
          target: 'codex-auth' as const,
          label: '',
          path: '',
          language: 'json' as const,
          content: '{"OPENAI_API_KEY":"stale"}'
        }
      ]
      await writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::large-model', gateway, files })
      const config = parseToml(writes.find((w) => w.path.endsWith('config.toml'))!.content) as Record<string, any>
      expect(config.model_context_window).toBe(1000000)
      expect(config.model_auto_compact_token_limit).toBe(900000)
      expect(config.user_key).toBe('keep')
      expect(config.model).toBe('deepseek:large-api-model')
      expect(config.model_provider).toBe('cherry-gateway')
      expect(config.model_providers['cherry-gateway'].base_url).toBe(`${GATEWAY_BASE_URL}/v1`)
      expect(JSON.parse(writes.find((w) => w.path.endsWith('auth.json'))!.content).OPENAI_API_KEY).toBe('cs-sk-gateway')
    })

    it.each(['null', 'missing', 'rejected'])(
      'preserves Codex limits through gateway when metadata is %s',
      async (kind) => {
        existing['/resolved~/.codex/config.toml'] =
          'model_context_window = 1000000\nmodel_auto_compact_token_limit = 900000\n'
        mockGet({
          '/models/': () => {
            if (kind === 'rejected') throw new Error('unavailable')
            return kind === 'missing' ? { id: 'deepseek::large-model' } : null
          }
        })
        await writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::large-model', gateway })
        const config = parseToml(writes.find((w) => w.path.endsWith('config.toml'))!.content) as Record<string, any>
        expect(config.model).toBe('deepseek:large-model')
        expect(config.model_context_window).toBe(1000000)
        expect(config.model_auto_compact_token_limit).toBe(900000)
      }
    )

    it('writes the gateway URL + key + gateway-addressed model for codex under the "cherry-gateway" key', async () => {
      mockGet({ '/models/': () => ({ id: 'deepseek-chat' }) })

      await writeCliConfigDraft({
        cliTool: CodeCli.OPENAI_CODEX,
        modelId: 'deepseek::deepseek-chat',
        gateway
      })

      const { parse: parseToml } = await import('smol-toml')
      const tomlWrite = writes.find((w) => w.path.endsWith('config.toml'))!
      const authWrite = writes.find((w) => w.path.endsWith('auth.json'))!
      const parsed = parseToml(tomlWrite.content) as Record<string, any>
      expect(parsed.model).toBe('deepseek:deepseek-chat')
      expect(parsed.model_provider).toBe('cherry-gateway')
      expect(parsed.model_providers['cherry-gateway'].base_url).toBe(`${GATEWAY_BASE_URL}/v1`)
      expect(JSON.parse(authWrite.content).OPENAI_API_KEY).toBe('cs-sk-gateway')
    })

    it('writes Pi models/settings with the gateway endpoint, key, and gateway-addressed model', async () => {
      mockGet({
        '/models/': () => ({
          id: 'deepseek::deepseek-chat',
          apiModelId: 'deepseek-chat',
          name: 'DeepSeek Chat',
          endpointTypes: ['openai-chat-completions']
        })
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.PI,
        modelId: 'deepseek::deepseek-chat',
        gateway
      })

      const models = JSON.parse(writes.find((w) => w.path.endsWith('models.json'))!.content)
      expect(models.providers['cherry-gateway']).toMatchObject({
        baseUrl: `${GATEWAY_BASE_URL}/v1`,
        api: 'openai-completions',
        apiKey: 'cs-sk-gateway',
        models: [{ id: 'deepseek:deepseek-chat', name: 'DeepSeek Chat' }]
      })
      const settings = JSON.parse(writes.find((w) => w.path.endsWith('settings.json'))!.content)
      expect(settings).toMatchObject({
        defaultProvider: 'cherry-gateway',
        defaultModel: 'deepseek:deepseek-chat'
      })
      expect(dataApiService.get).not.toHaveBeenCalledWith('/providers/deepseek')
    })

    it('rejects the CherryAI managed default model and writes nothing', async () => {
      mockGet({ '/models/': () => ({ id: 'qwen' }) })

      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.CLAUDE_CODE, modelId: 'cherryai::qwen', gateway })
      ).rejects.toThrow(/gateway/)
      expect(writes).toEqual([])
    })

    it('rebuilds from the edited draft: preserves hand-edited unmanaged fields and injects the fresh key', async () => {
      // Reviewer's data-loss path: the preview draft the user hand-edited carries a stale/empty
      // gateway key. A gateway save must NOT write it verbatim (stale key) and must NOT rebuild from
      // disk (losing the edits) — it rebuilds from the supplied draft, so unmanaged edits survive and
      // the managed credential/model are re-injected fresh.
      const editedDraft = {
        target: 'claude-settings' as const,
        label: 'Claude settings',
        path: '/resolved~/.claude/settings.json',
        language: 'json' as const,
        content: JSON.stringify({
          theme: 'dark',
          env: { ANTHROPIC_AUTH_TOKEN: 'stale-preview-key', KEEP: '1' }
        })
      }
      mockGet({ '/models/': () => ({ id: 'deepseek-chat' }) })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'deepseek::deepseek-chat',
        files: [editedDraft],
        gateway
      })

      const parsed = JSON.parse(written!.content)
      // hand-edited unmanaged fields survive
      expect(parsed.theme).toBe('dark')
      expect(parsed.env.KEEP).toBe('1')
      // managed credential/model re-injected fresh (stale preview key replaced)
      expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe('cs-sk-gateway')
      expect(parsed.env.ANTHROPIC_BASE_URL).toBe(GATEWAY_BASE_URL)
      expect(parsed.env.ANTHROPIC_MODEL).toBe('deepseek:deepseek-chat')
    })

    it('rebuilds purely from a complete draft when every on-disk read fails', async () => {
      // A complete in-memory draft must not depend on the disk: a transient read
      // failure (EACCES/EBUSY) must not block a rebuild the draft already covers.
      const editedDraft = {
        target: 'claude-settings' as const,
        label: 'Claude settings',
        path: '/resolved~/.claude/settings.json',
        language: 'json' as const,
        content: JSON.stringify({ theme: 'dark', env: { KEEP: '1' } })
      }
      mockGet({ '/models/': () => ({ id: 'deepseek-chat' }) })
      mocks.request.mockImplementation(async (route: string, input: Record<string, unknown>) => {
        if (route === 'code_cli.read_config') throw new Error('EACCES: permission denied')
        for (const file of input.files as CliConfigWriteFile[]) {
          // This path asserts writes only; delete entries never reach it (the suite pins that).
          const nextWrite = {
            path: resolvedSpecPath(file.target),
            content: (file as { content: string }).content
          }
          written = nextWrite
          writes.push(nextWrite)
        }
        return { success: true }
      })

      await writeCliConfigDraft({
        cliTool: CodeCli.CLAUDE_CODE,
        modelId: 'deepseek::deepseek-chat',
        files: [editedDraft],
        gateway
      })

      const parsed = JSON.parse(written!.content)
      expect(parsed.theme).toBe('dark')
      expect(parsed.env.KEEP).toBe('1')
      expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe('cs-sk-gateway')
    })
  })

  describe('clear on disable deletes Cherry-managed keys', () => {
    it('removes managed env keys and top-level keys from claude settings', async () => {
      existing['/resolved~/.claude/settings.json'] = JSON.stringify({
        theme: 'dark',
        env: { ANTHROPIC_AUTH_TOKEN: 'sk-injected', KEEP: '1' }
      })
      await clearCliConfig({ cliTool: CodeCli.CLAUDE_CODE })

      const afterClear = JSON.parse(writes.at(-1)!.content)
      expect(afterClear.theme).toBe('dark')
      expect(afterClear.env.KEEP).toBe('1')
      expect(afterClear.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    })
  })

  describe('parse-failure safety (never overwrite a malformed CLI config file)', () => {
    it('aborts the codex write instead of clobbering a malformed config.toml', async () => {
      existing['/resolved~/.codex/config.toml'] = 'this is = = not valid toml [[['
      mockGet({
        '/providers/openai': () => codexProvider,
        '/providers/openai/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await expect(writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'openai::gpt-4o' })).rejects.toThrow(
        /Failed to parse/
      )
      // Crucially, nothing was written — the malformed file is left intact.
      expect(writes).toEqual([])
    })

    it('aborts the opencode write instead of clobbering a malformed opencode.json', async () => {
      existing['/resolved~/.config/opencode/opencode.json'] = '{ not json ]]]'
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.OPEN_CODE, modelId: 'deepseek::deepseek-chat' })
      ).rejects.toThrow(/Failed to parse/)
      expect(writes).toEqual([])
    })
  })

  describe('assertCliConfigCredentials via writeCliConfigDraft (never write an unauthenticated config)', () => {
    it('rejects claude-code with no API key and writes nothing', async () => {
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [] }),
        '/models/': () => null
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.CLAUDE_CODE, modelId: 'anthropic::claude-sonnet-4-5' })
      ).rejects.toThrow(/missing the API key/)
      expect(writes).toEqual([])
    })

    it('rejects explicit managed files with no API key and writes nothing', async () => {
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [] }),
        '/models/': () => null
      })

      await expect(
        writeCliConfigDraft({
          cliTool: CodeCli.CLAUDE_CODE,
          modelId: 'anthropic::claude-sonnet-4-5',
          files: [
            {
              target: 'claude-settings',
              label: 'Claude settings',
              path: '/resolved~/.claude/settings.json',
              language: 'json',
              content: '{}'
            }
          ]
        })
      ).rejects.toThrow(/missing the API key/)
      expect(writes).toEqual([])
    })

    it('rejects codex with no API key and writes nothing', async () => {
      mockGet({
        '/providers/deepseek': () => codexProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [] }),
        '/models/': () => null
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.OPENAI_CODEX, modelId: 'deepseek::deepseek-chat' })
      ).rejects.toThrow(/missing the API key/)
      expect(writes).toEqual([])
    })

    it('rejects opencode with no API key and writes nothing', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [] }),
        '/models/': () => ({ id: 'deepseek-chat', contextWindow: 65536 })
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.OPEN_CODE, modelId: 'deepseek::deepseek-chat' })
      ).rejects.toThrow(/missing required fields/)
      expect(writes).toEqual([])
    })

    it('rejects qwen-code with no API key and writes nothing', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [] }),
        '/models/': () => ({ id: 'deepseek-chat', name: 'DeepSeek Chat' })
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.QWEN_CODE, modelId: 'deepseek::deepseek-chat' })
      ).rejects.toThrow(/missing the API key/)
      expect(writes).toEqual([])
    })

    it('rejects kimi-code with no API key and writes nothing', async () => {
      mockGet({
        '/providers/deepseek': () => openaiCompatProvider,
        '/providers/deepseek/api-keys': () => ({ keys: [] }),
        '/models/': () => ({ id: 'deepseek-chat', contextWindow: 65536 })
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.KIMI_CODE, modelId: 'deepseek::deepseek-chat' })
      ).rejects.toThrow(/missing the API key/)
      expect(writes).toEqual([])
    })

    it('rejects opencode with an API key but no resolvable endpoint base URL, and writes nothing', async () => {
      const noEndpointProvider = { id: 'noendpoint', name: 'NoEndpoint', endpointConfigs: {} } as unknown as Provider
      mockGet({
        '/providers/noendpoint': () => noEndpointProvider,
        '/providers/noendpoint/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'some-model', contextWindow: 65536 })
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.OPEN_CODE, modelId: 'noendpoint::some-model' })
      ).rejects.toThrow(/missing required fields/)
      expect(writes).toEqual([])
    })

    it('rejects qwen-code with an API key but no OpenAI-compatible endpoint base URL, and writes nothing', async () => {
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' })
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.QWEN_CODE, modelId: 'anthropic::claude-sonnet-4-5' })
      ).rejects.toThrow(/missing the OpenAI endpoint base URL/)
      expect(writes).toEqual([])
    })

    it('rejects kimi-code with an API key but no OpenAI-compatible endpoint base URL, and writes nothing', async () => {
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => ({ id: 'claude-sonnet-4-5', contextWindow: 200000 })
      })
      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.KIMI_CODE, modelId: 'anthropic::claude-sonnet-4-5' })
      ).rejects.toThrow(/missing the OpenAI endpoint base URL/)
      expect(writes).toEqual([])
    })
  })

  describe('read-error safety (a real read failure must not be treated as "file missing")', () => {
    it('aborts instead of treating a permission-denied read as an empty/new file', async () => {
      // The file exists, but reading it fails transiently (e.g. EACCES/EBUSY).
      // Before the fix this was swallowed and treated as "file doesn't exist
      // yet", which would silently wipe every unmanaged key from the real file.
      existing['/resolved~/.claude/settings.json'] = JSON.stringify({ hooks: { foo: 'bar' } })
      mocks.request.mockImplementation(async (route: string) => {
        if (route === 'code_cli.read_config') throw new Error('EACCES: permission denied')
        return { success: true }
      })
      mockGet({
        '/providers/anthropic': () => anthropicProvider,
        '/providers/anthropic/api-keys': () => ({ keys: [enabledKey] }),
        '/models/': () => null
      })

      await expect(
        writeCliConfigDraft({ cliTool: CodeCli.CLAUDE_CODE, modelId: 'anthropic::claude-sonnet-4-5' })
      ).rejects.toThrow(/EACCES/)
      // Nothing was sent to the main-process writer — the real file (and its
      // unmanaged keys) is untouched. (Snapshot/rollback safety around the
      // write itself is a main-side property, pinned in configWriter tests.)
      expect(mocks.request.mock.calls.some(([route]) => route === 'code_cli.write_config')).toBe(false)
    })
  })
})
