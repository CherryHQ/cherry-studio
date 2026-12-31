import '@data/services/AgentGlobalSkillService'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentService } from '@data/services/AgentService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { resolveLocalLaunch } from '@main/ai/agentSession/localContext'
import type * as Platform from '@main/core/platform'
import { t } from '@main/i18n'
import { codeCliHandlers } from '@main/ipc/handlers/codeCli'
import { CodeCliService } from '@main/services/cliHost/CodeCliService'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'
import { createUniqueModelId } from '@shared/data/types/model'
import { CodeCli } from '@shared/types/codeCli'

import { selectLocalAgentModel } from '../selectModel'

const platform = vi.hoisted(() => ({ isWin: process.platform === 'win32' }))
vi.mock('@main/core/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof Platform>()),
  get isWin() {
    return platform.isWin
  }
}))
vi.mock('@main/utils/shellEnv', () => ({ getRawShellEnv: vi.fn(async () => ({})) }))

describe('local Agent model selection', () => {
  setupTestDatabase()
  let home: string
  const service = new CodeCliService()
  const originalRead = application.get('CodeCliService').readConfigFiles
  const originalWrite = application.get('CodeCliService').writeConfigFiles
  beforeAll(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'cherry-global-model-'))
    vi.mocked(application.getPath).mockImplementation((_key, filename) => path.join(home, filename ?? ''))
    application.get('CodeCliService').readConfigFiles = service.readConfigFiles.bind(service)
    application.get('CodeCliService').writeConfigFiles = service.writeConfigFiles.bind(service)
  })
  afterAll(async () => {
    application.get('CodeCliService').readConfigFiles = originalRead
    application.get('CodeCliService').writeConfigFiles = originalWrite
    await rm(home, { recursive: true, force: true })
  })

  function createLocalAgent(id: string, name: string, config: Partial<LocalAgentConfiguration>) {
    const { nativeModel, sourceModelId, sourceModelViaGateway, browserControl, ...runtimeSettings } = config
    const runtime = agentService.createLocalRuntime({
      name,
      settings: { enabled: true, args: [], env: {}, ...runtimeSettings }
    })
    return agentService.createAgentWithId(id, {
      name,
      type: 'local',
      model: null,
      localRuntime: {
        runtimeId: runtime.id,
        enabled: config.enabled ?? true,
        ...(nativeModel !== undefined ? { nativeModel } : {}),
        ...(sourceModelId !== undefined ? { sourceModelId } : {}),
        ...(sourceModelViaGateway !== undefined ? { sourceModelViaGateway } : {}),
        ...(browserControl !== undefined ? { browserControl } : {})
      }
    })
  }

  it.each([
    ['antigravity-acp', 'gemini'],
    ['cursor', 'composer']
  ] as const)('stores and clears the %s model on the Agent', async (presetId, model) => {
    const config = { presetId, enabled: true, args: [], env: {} }
    const agent = createLocalAgent(`local-${presetId}`, presetId, config)
    await selectLocalAgentModel(agent.id, model)
    expect(agentService.getAgent(agent.id)?.localRuntime?.nativeModel).toBe(model)
    await selectLocalAgentModel(agent.id)
    expect(agentService.getAgent(agent.id)?.localRuntime).toMatchObject(config)
  })

  it.each([
    ['claude', '.claude/settings.json', '{"model":"sonnet","env":{"ANTHROPIC_MODEL":"sonnet"}}\n'],
    ['codex', '.codex/config.toml', 'model = "gpt-5.4"\n']
  ] as const)(
    'changes and clears the %s chat override without editing native model configuration',
    async (presetId, file, original) => {
      const filename = path.join(home, file)
      await mkdir(path.dirname(filename), { recursive: true })
      await writeFile(filename, original)
      const config = { presetId, enabled: true, args: [], env: {} }
      const agent = createLocalAgent(`local-${presetId}`, presetId, config)

      await selectLocalAgentModel(agent.id, 'explicit')
      expect(agentService.getAgent(agent.id)?.localRuntime?.nativeModel).toBe('explicit')
      expect(await readFile(filename, 'utf8')).toBe(original)

      await selectLocalAgentModel(agent.id)
      expect(agentService.getAgent(agent.id)?.localRuntime).toMatchObject(config)
      expect(await readFile(filename, 'utf8')).toBe(original)
    }
  )

  it('keeps the stored Codex selection unchanged when selecting the same option again', async () => {
    const agent = createLocalAgent('codex-repeat-model', 'Codex', { presetId: 'codex' })
    using updateAgent = vi.spyOn(agentService, 'updateAgent')
    expect((await selectLocalAgentModel(agent.id)).updatedAt).toBe(agent.updatedAt)
    expect(updateAgent).not.toHaveBeenCalled()

    const selected = await selectLocalAgentModel(agent.id, 'explicit')
    expect(selected.localRuntime?.nativeModel).toBe('explicit')
    expect(selected.localRuntime?.providerCatalogFingerprint).toBe(agent.localRuntime?.providerCatalogFingerprint)
    expect((await selectLocalAgentModel(agent.id, 'explicit')).updatedAt).toBe(selected.updatedAt)
    expect(updateAgent).toHaveBeenCalledTimes(1)

    const restored = await selectLocalAgentModel(agent.id)
    expect(restored.localRuntime?.nativeModel).toBeUndefined()
    expect((await selectLocalAgentModel(agent.id)).updatedAt).toBe(restored.updatedAt)
    expect(updateAgent).toHaveBeenCalledTimes(2)
  })

  it('keeps individual Agent selections when editing their shared native config', async () => {
    const first = createLocalAgent('pi-first', 'Pi', { presetId: 'pi-acp', nativeModel: 'one/model' })
    const second = createLocalAgent('pi-second', 'Pi', { presetId: 'pi-acp', nativeModel: 'two/model' })
    const nativeConfig = '{"defaultProvider":"custom","defaultModel":"new"}'
    const [file] = await service.readConfigFiles(['pi-settings'])

    await service.writeConfigFiles({ cliTool: CodeCli.PI, files: [{ target: 'pi-settings', content: nativeConfig }] })

    expect(await readFile(file.path, 'utf8')).toBe(nativeConfig)
    expect(agentService.getAgent(first.id)?.localRuntime?.nativeModel).toBe('one/model')
    expect(agentService.getAgent(second.id)?.localRuntime?.nativeModel).toBe('two/model')
  })

  it('keeps the Poolside native model on the Agent and refuses a Cherry model it cannot bind', async () => {
    const [file] = await service.readConfigFiles(['poolside-settings'])
    await mkdir(path.dirname(file.path), { recursive: true })
    await writeFile(file.path, 'model: user\n')
    const agent = createLocalAgent('local-poolside', 'Poolside', { presetId: 'poolside' })
    await selectLocalAgentModel(agent.id, 'poolside/laguna-xs-2.1')
    await expect(
      selectLocalAgentModel(agent.id, undefined, {
        sourceModelId: createUniqueModelId('provider', 'test'),
        sourceModelViaGateway: true
      })
    ).rejects.toThrow(t('code_cli.model.cherry_model_unsupported'))
    expect(await readFile(file.path, 'utf8')).toBe('model: user\n')
    expect(agentService.getAgent(agent.id)?.localRuntime?.nativeModel).toBe('poolside/laguna-xs-2.1')
  })

  it.each([
    ['qwen', 'qwen-settings', '{"model":{"name":"user-model"}}'],
    ['kilo', 'kilo-config', '{"model":"user/model"}'],
    ['copilot', 'copilot-settings', '{"model":"user-model"}'],
    ['mistral-vibe', 'vibe-config', 'active_model = "user"\n'],
    ['claude', 'claude-settings', '{"env":{"ANTHROPIC_MODEL":"user"}}'],
    ['codex', 'codex-config', 'model = "user"\n']
  ] as const)(
    'stores a %s Cherry model on the Agent alone and leaves the CLI files untouched',
    async (presetId, target, content) => {
      const [file] = await service.readConfigFiles([target])
      await mkdir(path.dirname(file.path), { recursive: true })
      await writeFile(file.path, content)
      const agent = createLocalAgent(`cherry-${presetId}`, presetId, { presetId, nativeModel: 'native' })
      const sourceModelId = createUniqueModelId('provider', 'model')

      const selected = await selectLocalAgentModel(agent.id, undefined, { sourceModelId, sourceModelViaGateway: true })
      expect(selected.localRuntime).toMatchObject({ sourceModelId, sourceModelViaGateway: true })
      expect(selected.localRuntime?.nativeModel).toBeUndefined()
      expect(await readFile(file.path, 'utf8')).toBe(content)

      const restored = await selectLocalAgentModel(agent.id)
      expect(restored.localRuntime?.sourceModelId).toBeUndefined()
      expect(restored.localRuntime?.sourceModelViaGateway).toBeUndefined()
    }
  )

  it.each([
    ['factory-droid', { sourceModelViaGateway: true }],
    ['pi-acp', { sourceModelViaGateway: false }]
  ] as const)('rejects a %s Cherry model it cannot bind at launch', async (presetId, selection) => {
    const agent = createLocalAgent(`unbound-${presetId}`, presetId, { presetId, nativeModel: 'native' })
    await expect(
      selectLocalAgentModel(agent.id, undefined, {
        sourceModelId: createUniqueModelId('provider', 'model'),
        ...selection
      })
    ).rejects.toThrow(t('code_cli.model.cherry_model_unsupported'))
    expect(agentService.getAgent(agent.id)?.localRuntime?.nativeModel).toBe('native')
  })

  it('saves a model for a custom ACP session without a global preset', async () => {
    const agent = createLocalAgent('custom-local', 'Custom', {
      executableOverride: '/custom/acp',
      nativeModel: 'previous'
    })
    await selectLocalAgentModel(agent.id, 'next')
    expect(agentService.getAgent(agent.id)?.localRuntime?.nativeModel).toBe('next')
  })

  it('selects the Codex model when only the Cline data directory differs', async () => {
    const agent = createLocalAgent('codex-independent-env', 'Codex', {
      presetId: 'codex',
      env: { CLINE_DATA_DIR: '/other/cline' }
    })
    const selected = await selectLocalAgentModel(agent.id, 'next')
    expect(selected.localRuntime?.nativeModel).toBe('next')
  })

  it('checks editor drafts inside the queue so concurrent writes cannot share a stale snapshot', async () => {
    const agent = createLocalAgent('queued-pi', 'Pi', { presetId: 'pi-acp', nativeModel: 'saved/selection' })
    const original = '{"defaultProvider":"native","defaultModel":"original"}'
    await service.writeConfigFiles({
      cliTool: CodeCli.PI,
      files: [{ target: 'pi-settings', content: original }]
    })
    const writes = await Promise.allSettled(
      ['first', 'second'].map((model) =>
        service.writeConfigFiles({
          cliTool: CodeCli.PI,
          files: [
            { target: 'pi-settings', content: JSON.stringify({ defaultProvider: 'native', defaultModel: model }) }
          ],
          expectedFiles: [{ target: 'pi-settings', content: original }]
        })
      )
    )

    expect(writes[0].status).toBe('fulfilled')
    expect(writes[1]).toMatchObject({ status: 'rejected', reason: new Error(t('code_cli.config_changed')) })
    expect(JSON.parse(await readFile(path.join(home, '.pi/agent/settings.json'), 'utf8')).defaultModel).toBe('first')
    expect(agentService.getAgent(agent.id)?.localRuntime?.nativeModel).toBe('saved/selection')
  })

  it('keeps an Agent-owned Cherry model when the global CLI config changes', async () => {
    const sourceModelId = createUniqueModelId('custom', 'example')
    const agent = createLocalAgent('editor-cherry', 'Claude', {
      presetId: 'claude',
      sourceModelId,
      sourceModelViaGateway: true
    })
    const content = '{"model":"global","effortLevel":"high"}'
    await service.writeConfigFiles({ cliTool: CodeCli.CLAUDE_CODE, files: [{ target: 'claude-settings', content }] })

    expect(await readFile(path.join(home, '.claude/settings.json'), 'utf8')).toBe(content)
    const runtime = agentService.getAgent(agent.id)?.localRuntime
    expect(runtime).toMatchObject({ sourceModelId, sourceModelViaGateway: true })
    expect(runtime?.nativeModel).toBeUndefined()
  })

  it('retains model source for parameter edits and rejects an editor draft after an external edit', async () => {
    const sourceModelId = createUniqueModelId('custom', 'example')
    const agent = createLocalAgent('editor-claude', 'Claude', {
      presetId: 'claude',
      sourceModelId,
      sourceModelViaGateway: true
    })
    const original = '{"env":{"ANTHROPIC_MODEL":"example"},"effortLevel":"medium"}'
    await service.writeConfigFiles({
      cliTool: CodeCli.CLAUDE_CODE,
      files: [{ target: 'claude-settings', content: original }]
    })
    const input = {
      cliTool: CodeCli.CLAUDE_CODE as const,
      files: [{ target: 'claude-settings' as const, content: original.replace('medium', 'high') }],
      expectedFiles: [{ target: 'claude-settings' as const, content: original }]
    }
    expect(await codeCliHandlers['code_cli.write_config'](input, { senderId: 'test' })).toEqual({ success: true })
    expect(agentService.getAgent(agent.id)?.localRuntime?.sourceModelId).toBe(sourceModelId)
    const result = await codeCliHandlers['code_cli.write_config'](
      { ...input, files: [{ target: 'claude-settings', content: '{}' }] },
      { senderId: 'test' }
    )
    expect(result.success).toBe(false)
    expect(JSON.parse(await readFile(path.join(home, '.claude/settings.json'), 'utf8')).effortLevel).toBe('high')
    expect(agentService.getAgent(agent.id)?.localRuntime?.sourceModelId).toBe(sourceModelId)
  })

  it('stores a managed DeepSeek Harness Cherry model on the profile binding alone and rejects non-default launches', async () => {
    const base = createLocalAgent('dsh-base', 'DeepSeek Harness', { presetId: CodeCli.DEEPSEEK_HARNESS })
    const sibling = createLocalAgent('dsh-sibling', 'DSH Sibling', {
      presetId: CodeCli.DEEPSEEK_HARNESS,
      nativeModel: 'sibling-native'
    })
    const custom = createLocalAgent('dsh-custom', 'DSH Custom', {
      presetId: CodeCli.DEEPSEEK_HARNESS
    })
    const explicitDefaultArgs = createLocalAgent('dsh-default-args', 'DSH Default Args', {
      presetId: CodeCli.DEEPSEEK_HARNESS,
      args: ['--profile', 'acp']
    })
    const sourceModelId = createUniqueModelId('openai', 'gpt-4o')

    const selected = await selectLocalAgentModel(custom.id, undefined, {
      sourceModelId,
      sourceModelViaGateway: true
    })
    expect(selected.localRuntime).toMatchObject({ sourceModelId, sourceModelViaGateway: true })
    expect(agentService.getAgent(base.id)?.localRuntime?.sourceModelId).toBeUndefined()
    expect(agentService.getAgent(sibling.id)?.localRuntime?.nativeModel).toBe('sibling-native')
    expect(agentService.getAgent(sibling.id)?.localRuntime?.sourceModelId).toBeUndefined()

    const defaultArgsSelected = await selectLocalAgentModel(explicitDefaultArgs.id, undefined, {
      sourceModelId,
      sourceModelViaGateway: true
    })
    expect(defaultArgsSelected.localRuntime).toMatchObject({ sourceModelId, sourceModelViaGateway: true })

    const customHome = createLocalAgent('dsh-custom-home', 'DSH Custom Home', {
      presetId: CodeCli.DEEPSEEK_HARNESS,
      env: { DSH_HOME: '/tmp/custom-dsh-home' }
    })
    await expect(
      selectLocalAgentModel(customHome.id, undefined, { sourceModelId, sourceModelViaGateway: true })
    ).rejects.toThrow(t('code_cli.model.cherry_model_unsupported'))

    const nonDefaultArgs = createLocalAgent('dsh-non-default-args', 'DSH Non-Default Args', {
      presetId: CodeCli.DEEPSEEK_HARNESS,
      args: ['--profile', 'custom']
    })
    await expect(
      selectLocalAgentModel(nonDefaultArgs.id, undefined, { sourceModelId, sourceModelViaGateway: true })
    ).rejects.toThrow(t('code_cli.model.cherry_model_unsupported'))
    expect(agentService.getAgent(nonDefaultArgs.id)?.localRuntime?.sourceModelId).toBeUndefined()
    expect(agentService.getAgent(nonDefaultArgs.id)?.localRuntime?.sourceModelViaGateway).toBeUndefined()

    const customExecutable = createLocalAgent('dsh-custom-exec', 'DSH Custom Exec', {
      presetId: CodeCli.DEEPSEEK_HARNESS,
      executableOverride: '/custom/dsh'
    })
    await expect(
      selectLocalAgentModel(customExecutable.id, undefined, { sourceModelId, sourceModelViaGateway: true })
    ).rejects.toThrow(t('code_cli.model.cherry_model_unsupported'))
    expect(agentService.getAgent(customExecutable.id)?.localRuntime?.sourceModelId).toBeUndefined()
    expect(agentService.getAgent(customExecutable.id)?.localRuntime?.sourceModelViaGateway).toBeUndefined()
  })

  it('keeps DeepSeek Harness agents free of incompatible Cherry bindings across profile env and runtime rotations', async () => {
    const sourceModelId = createUniqueModelId('openai', 'gpt-4o')
    const base = createLocalAgent('dsh-shared-base', 'DeepSeek Harness Base', {
      presetId: CodeCli.DEEPSEEK_HARNESS
    })
    const runtimeId = base.localRuntime!.runtimeId
    const createBoundAgent = (id: string, name: string, extraConfig: Record<string, unknown> = {}) =>
      agentService.createAgentWithId(id, {
        name,
        type: 'local',
        model: null,
        configuration: extraConfig,
        localRuntime: { runtimeId, enabled: true }
      })

    // 1. Agent created with its own DSH_HOME rejects Cherry selection and resolves to native-default.
    const profileHomeAtCreate = createBoundAgent('dsh-profile-home-create', 'DSH Profile Home', {
      env_vars: { DSH_HOME: '/tmp/profile-dsh-home' }
    })
    await expect(
      selectLocalAgentModel(profileHomeAtCreate.id, undefined, { sourceModelId, sourceModelViaGateway: true })
    ).rejects.toThrow(t('code_cli.model.cherry_model_unsupported'))
    const launchAtCreate = resolveLocalLaunch('', profileHomeAtCreate.id)
    expect(launchAtCreate?.target.model).toEqual({ kind: 'native-default' })
    expect(launchAtCreate?.config.sourceModelViaGateway).toBeUndefined()

    // 2. Adding profile DSH_HOME after selecting a Cherry model clears both binding and session overrides.
    const custom = createBoundAgent('dsh-profile-shared', 'DSH Custom Shared')
    const sibling = createBoundAgent('dsh-profile-sibling', 'DSH Sibling Shared')
    await selectLocalAgentModel(sibling.id, 'sibling-native')
    await selectLocalAgentModel(custom.id, undefined, { sourceModelId, sourceModelViaGateway: true })
    expect(agentService.getAgent(custom.id)?.localRuntime?.sourceModelId).toBe(sourceModelId)
    expect(agentService.getAgent(base.id)?.localRuntime?.sourceModelId).toBeUndefined()

    const workspace = application
      .get('DbService')
      .withWriteTx((tx) => agentWorkspaceService.findOrCreateByPathTx(tx, path.join(home, 'dsh-shared-workspace')))
    const session = agentSessionService.create({
      agentId: custom.id,
      name: 'DSH Session',
      workspace: { type: 'user', workspaceId: workspace.id }
    })
    agentSessionService.setLocalModel(session.id, { kind: 'cherry', modelId: sourceModelId })

    agentService.updateAgent(custom.id, { configuration: { env_vars: { DSH_HOME: '/tmp/profile-dsh-home' } } })
    expect(agentService.getAgent(custom.id)?.localRuntime?.sourceModelId).toBeUndefined()
    expect(agentService.getAgent(custom.id)?.localRuntime?.sourceModelViaGateway).toBeUndefined()
    expect(agentSessionService.getLocalModel(session.id)).toBeUndefined()
    expect(resolveLocalLaunch(session.id, custom.id)?.target.model).toEqual({ kind: 'native-default' })

    // Clear profile DSH_HOME and re-select Cherry model for runtime rotation checks.
    agentService.updateAgent(custom.id, { configuration: { env_vars: {} } })
    await selectLocalAgentModel(custom.id, undefined, { sourceModelId, sourceModelViaGateway: true })
    agentSessionService.setLocalModel(session.id, { kind: 'cherry', modelId: sourceModelId })

    // 3. Runtime rotating to non-default args clears custom Cherry binding & session override, preserving sibling native model.
    agentService.updateLocalRuntime(runtimeId, { settings: { args: ['--profile', 'custom'] } })
    expect(agentService.getAgent(custom.id)?.localRuntime?.sourceModelId).toBeUndefined()
    expect(agentSessionService.getLocalModel(session.id)).toBeUndefined()
    expect(agentService.getAgent(sibling.id)?.localRuntime?.nativeModel).toBe('sibling-native')
    expect(resolveLocalLaunch(session.id, custom.id)?.target.model).toEqual({ kind: 'native-default' })

    // 4. Runtime rotating to explicit DSH_HOME clears custom Cherry binding & session override.
    agentService.updateLocalRuntime(runtimeId, { settings: { args: ['--profile', 'acp'] } })
    await selectLocalAgentModel(custom.id, undefined, { sourceModelId, sourceModelViaGateway: true })
    agentSessionService.setLocalModel(session.id, { kind: 'cherry', modelId: sourceModelId })
    agentService.updateLocalRuntime(runtimeId, { settings: { env: { DSH_HOME: '/tmp/base-dsh-home' } } })
    expect(agentService.getAgent(custom.id)?.localRuntime?.sourceModelId).toBeUndefined()
    expect(agentSessionService.getLocalModel(session.id)).toBeUndefined()
    expect(resolveLocalLaunch(session.id, custom.id)?.target.model).toEqual({ kind: 'native-default' })

    // 5. Runtime rotating to executableOverride clears custom Cherry binding & session override.
    agentService.updateLocalRuntime(runtimeId, { settings: { clearEnvironment: ['DSH_HOME'] } })
    await selectLocalAgentModel(custom.id, undefined, { sourceModelId, sourceModelViaGateway: true })
    agentSessionService.setLocalModel(session.id, { kind: 'cherry', modelId: sourceModelId })
    agentService.updateLocalRuntime(runtimeId, { settings: { executableOverride: '/custom/dsh' } })
    expect(agentService.getAgent(custom.id)?.localRuntime?.sourceModelId).toBeUndefined()
    expect(agentSessionService.getLocalModel(session.id)).toBeUndefined()
    expect(resolveLocalLaunch(session.id, custom.id)?.target.model).toEqual({ kind: 'native-default' })
  })
})
