import '@data/services/AgentGlobalSkillService'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { setupTestDatabase } from '@test-helpers/db'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import type * as Platform from '@main/core/platform'
import { t } from '@main/i18n'
import { codeCliHandlers } from '@main/ipc/handlers/codeCli'
import { CodeCliService } from '@main/services/cliHost/CodeCliService'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'
import { createUniqueModelId } from '@shared/data/types/model'
import { CLI_API_GATEWAY_PROVIDER_ID, CodeCli } from '@shared/types/codeCli'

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
  const database = setupTestDatabase()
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
    return agentService.createAgentWithId(id, {
      name,
      type: 'local',
      model: null,
      localRuntime: { enabled: true, args: [], env: {}, ...config }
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

  it.each([
    ['local-token', '••••••••', 'custom'],
    ['gateway-token', '••••••••', CLI_API_GATEWAY_PROVIDER_ID],
    ['foreign-token', '••••••••[external]', CLI_API_GATEWAY_PROVIDER_ID],
    ['foreign-token', '••••••••[external]', 'custom']
  ])('matches a saved Claude credential in Main (%s)', async (token, preview, providerId) => {
    await application.get('PreferenceService').set('feature.api_gateway.api_key', 'gateway-token')
    database.db
      .insert(userProviderTable)
      .values({
        providerId: 'custom',
        name: 'Custom',
        orderKey: 'a0',
        apiKeys: [{ id: 'one', key: 'local-token', isEnabled: true }]
      })
      .run()
    const content = JSON.stringify({
      env: { ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_BASE_URL: 'https://example.test', ANTHROPIC_MODEL: 'test' }
    })
    await service.writeConfigFiles({ cliTool: CodeCli.CLAUDE_CODE, files: [{ target: 'claude-settings', content }] })
    const { files } = await codeCliHandlers['code_cli.read_config'](
      { targets: ['claude-settings'], preview: { cliTool: CodeCli.CLAUDE_CODE, providerId } },
      { senderId: 'test' }
    )
    expect(JSON.parse(files[0].content!).env.ANTHROPIC_AUTH_TOKEN).toBe(preview)
    expect(await readFile(path.join(home, '.claude/settings.json'), 'utf8')).toBe(content)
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
})
