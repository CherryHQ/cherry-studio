import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai'
import { Harness } from '@earendil-works/pi-durable'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { setupTestDatabase } from '@test-helpers/db'
import { seedCoordinatorTurn } from '@test-helpers/db/coordinatorTurn'
import { callKeyOf } from '@test-helpers/piTestSupport'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { runtimeId } from '@cherrystudio/agent-runtime'
import { defineServerPlugin } from '@cherrystudio/plugin-sdk/server'
import { agentWorkspaceEnvironmentTable as environments } from '@data/db/schemas/agentWorkspaceEnvironment'
import { assistantWorkTable } from '@data/db/schemas/personalAssistant'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { agentSessionService as sessions } from '@data/services/AgentSessionService'
import { agentWorkspaceService } from '@data/services/AgentWorkspaceService'
import { artifactService } from '@data/services/ArtifactService'
import { personalAssistantService as pa } from '@data/services/PersonalAssistantService'
import { AgentWorkspaceStorageService } from '@main/ai/agents/AgentWorkspaceStorageService'
import { prepareDurableDesktop } from '@main/ai/runtime/piDurable/durableDesktop'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { createPiInteractionPorts } from '@main/ai/toolApproval/piToolGate'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { BaseService } from '@main/core/lifecycle'
import { PluginRegistryService } from '@main/services/plugins/PluginRegistryService'
import { getBuiltinServerPlugins } from '@main/services/plugins/registerBuiltinPlugins'
import { ENDPOINT_TYPE } from '@shared/data/types/model'

import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { describeDispatchWork, dispatchWork } from '../coordinatorDispatch'
import { readForkResources } from '../fork/resources'

vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn(async () => ({})),
  getPathFromEnvironment: vi.fn(() => undefined)
}))

const MODEL = 'wire::default-model'

describe('Personal Assistant work environment', () => {
  const dbh = setupTestDatabase()
  let root: string
  let workingCopy: string
  let recent: string
  let checkout: string
  let workspaceId: string
  let host: ReturnType<typeof seedCoordinatorTurn>
  let executor: ReturnType<typeof agentService.createAgentWithId>

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-coordinator-locations-')))
    workingCopy = path.join(root, 'workspace-a')
    checkout = path.join(root, 'checkout-a')
    recent = path.join(root, 'workspace-b')
    await Promise.all([mkdir(workingCopy), mkdir(checkout), mkdir(recent)])
    const getPath = vi.mocked(application.getPath).getMockImplementation()!
    vi.spyOn(application, 'getPath').mockImplementation((key, file) => {
      if (key === 'app.userdata') return path.dirname(dbh.sqlite.name)
      if (key === 'app.database.file') return dbh.sqlite.name
      if (key === 'feature.agents.command_parser_assets') return getPath(key, file)
      if (key.startsWith('feature.agents.') || key.startsWith('feature.plugins.user_assets.'))
        return path.join(root, key, file ?? '')
      if (key === 'feature.provider_registry.data') return path.resolve('packages/provider-registry/data', file ?? '')
      return getPath(key, file)
    })
    MockMainPreferenceServiceUtils.setPreferenceValue('chat.default_model_id', MODEL)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.browser.agent_control.enabled', false)
    MockMainPreferenceServiceUtils.setPreferenceValue('app.computer_use.agent_control.enabled', false)
    host = seedCoordinatorTurn(dbh.db)
    MockApplicationUtils.setService('McpCatalogService', {
      listTools: () => [],
      warmToolsCache: async () => {},
      onToolsCacheUpdated: () => ({ dispose() {} })
    })
    MockApplicationUtils.setService('McpRuntimeService', {
      getConnectedServerInstructions: () => undefined,
      onCatalogChanged: () => ({ dispose() {} }),
      onResourceUpdated: () => ({ dispose() {} })
    })
    MockApplicationUtils.setService('ApiGatewayService', { getInternalGatewayOrigin: () => undefined })
    dbh.db
      .insert(userProviderTable)
      .values({
        providerId: 'wire',
        name: 'Wire provider',
        isEnabled: true,
        orderKey: 'a0',
        endpointConfigs: { [ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS]: { baseUrl: 'https://openai.test/v1' } },
        defaultChatEndpoint: ENDPOINT_TYPE.OPENAI_CHAT_COMPLETIONS
      })
      .run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: MODEL,
        providerId: 'wire',
        modelId: 'default-model',
        name: 'Default model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    executor = agentService.createAgentWithId('environment-executor', {
      type: 'pi-durable',
      name: 'Environment executor',
      model: MODEL
    })
    workspaceId = agentWorkspaceService.findOrCreateByPath(workingCopy).id
    const recentWorkspaceId = agentWorkspaceService.findOrCreateByPath(recent).id
    sessions.create({
      agentId: executor.id,
      name: 'Recent',
      workspace: { type: 'user', workspaceId: recentWorkspaceId }
    })
    dbh.db
      .insert(environments)
      .values({
        id: 'environment-a',
        name: 'Checkout A',
        path: checkout,
        workspaceId,
        pluginId: 'builtin.vcs',
        provisionerId: 'worktree'
      })
      .run()
  })

  afterEach(async () => {
    BaseService.resetInstances()
    MockApplicationUtils.resetServices()
    runtimeDriverRegistry.clearForTest()
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  function request() {
    return {
      message: 'Write the report',
      target_agent_id: executor.id,
      workspace_id: workspaceId,
      environment: 'environment-a'
    }
  }

  async function seedGitCheckout() {
    await rm(checkout, { recursive: true })
    const env = {
      PATH: process.env.PATH,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid'
    }
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workingCopy, env, stdio: 'pipe' })
    git('init', '-b', 'main')
    await writeFile(path.join(workingCopy, 'report.md'), 'main checkout')
    git('add', 'report.md')
    git('commit', '-m', 'seed')
    git('worktree', 'add', '-b', 'isolated-test', checkout)
    await writeFile(path.join(recent, 'report.md'), 'recent workspace')
  }

  it('writes only into the explicitly selected Git worktree and keeps the original and recent roots outside approval', async () => {
    await seedGitCheckout()
    const turn = host.next('request', 'Write the report')
    const input = request()
    const described = describeDispatchWork(turn, input)
    const work = await dispatchWork(turn, input, undefined, described.identity)
    const session = sessions.getById(work.sessionId)
    expect(session).toMatchObject({ workspaceId, environmentId: 'environment-a' })

    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      getLiveAssistantMessageId: () => undefined,
      getInteractionState: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      getTurnTrustedNotifyChannels: () => undefined
    })
    const desktop = await prepareDurableDesktop({
      sessionId: session.id,
      agentId: executor.id,
      modelId: MODEL,
      permissionModeOverride: 'acceptEdits'
    })
    const model = fauxProvider({ tokensPerSecond: 100_000 })
    model.setResponses([
      fauxAssistantMessage(fauxToolCall('write', { path: 'agent-output.md', content: 'only checkout A' }), {
        stopReason: 'toolUse'
      }),
      fauxAssistantMessage('Done')
    ])
    const models = createModels()
    models.setProvider(model.provider)
    const runtime = await Harness.open(
      new MemoryStorage(),
      {
        registry: desktop.registry,
        models,
        env: () => desktop.environment
      },
      BACKGROUND_CONTEXT
    )
    try {
      const conversation = await runtime.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: { ...desktop.agentConfig, model: { provider: 'faux', modelId: 'faux-1' } }
        },
        BACKGROUND_CONTEXT
      )
      const submission = await conversation.submit(
        {
          type: 'input',
          content: 'Create agent-output.md',
          requestId: 'write'
        },
        BACKGROUND_CONTEXT
      )
      runtime.resume()
      await submission.wait(BACKGROUND_CONTEXT)
      await expect(readFile(path.join(checkout, 'agent-output.md'), 'utf8')).resolves.toBe('only checkout A')
      const thread = runtimeId<'thread'>(String(conversation.id))
      const { approvals } = createPiInteractionPorts({
        root: () => thread,
        approval: desktop.approval,
        toolCallIdentity: async (call) => ({ toolCallId: call.key }),
        emit(event) {
          if (event.type === 'tool-approval-request') {
            toolApprovalRegistry.dispatch(event.request.approvalId, { approved: false })
          }
        }
      })
      const edit = (file: string) =>
        approvals.authorize(
          {
            thread,
            key: callKeyOf(file),
            tool: 'edit',
            args: { path: file },
            nested: false,
            signal: new AbortController().signal
          },
          async () => false,
          (ask) => ask()
        )
      for (const directory of [recent, workingCopy]) {
        await expect(readFile(path.join(directory, 'agent-output.md'))).rejects.toMatchObject({ code: 'ENOENT' })
        await expect(edit(path.join(directory, 'report.md'))).resolves.toMatchObject({ kind: 'denied' })
      }
      await expect(edit('agent-output.md')).resolves.toMatchObject({ kind: 'granted' })

      expect(artifactService.list({ agentId: executor.id }).items).toEqual([])
    } finally {
      await runtime.close(BACKGROUND_CONTEXT)
      await desktop.close()
    }
  })

  it.each(['released', 'missing'] as const)('does not accept an explicit %s environment', async (state) => {
    if (state === 'released') {
      dbh.db.update(environments).set({ releasedAt: Date.now() }).where(eq(environments.id, 'environment-a')).run()
    } else {
      await rm(checkout, { recursive: true })
    }
    const turn = host.next('blocked', 'Write the report')
    await expect(dispatchWork(turn, request())).rejects.toThrow()
    expect(dbh.db.select().from(assistantWorkTable).all()).toHaveLength(0)
    expect(host.kick).not.toHaveBeenCalled()
  })

  it('does not approve or accept a saved checkout redirected to its primary workspace', async () => {
    await rename(checkout, path.join(root, 'prior-checkout'))
    await symlink(workingCopy, checkout, 'junction')
    const origin = host.next('redirected', 'Write the report')
    expect(() => describeDispatchWork(origin, request())).toThrow()
    await expect(dispatchWork(origin, request())).rejects.toThrow()
    expect(dbh.db.select().from(assistantWorkTable).all()).toEqual([])
    expect(host.kick).not.toHaveBeenCalled()
  })

  it('does not silently retarget a replacement checkout between acceptance and claim', async () => {
    const work = await dispatchWork(host.next('replaced', 'Write the report'), request())
    await rename(checkout, path.join(root, 'held-original'))
    await mkdir(checkout)
    await writeFile(path.join(checkout, 'report.md'), 'protected replacement')
    expect(() => pa.assertWorkDeliveryTx(dbh.db, work.sessionId, work.deliveryId)).toThrow()
    expect(await readFile(path.join(checkout, 'report.md'), 'utf8')).toBe('protected replacement')
    expect(messages.getSessionMessage(work.sessionId, work.deliveryId).delivery?.status).toBe('accepted')
  })

  it('rechecks the bound environment at delivery claim', async () => {
    const work = await dispatchWork(host.next('requested', 'Write the report'), request())
    expect(() => pa.assertWorkDeliveryTx(dbh.db, work.sessionId, work.deliveryId)).not.toThrow()
    dbh.db.update(environments).set({ releasedAt: Date.now() }).where(eq(environments.id, 'environment-a')).run()
    expect(() => pa.assertWorkDeliveryTx(dbh.db, work.sessionId, work.deliveryId)).toThrow()
  })
  async function installGitProvider() {
    BaseService.resetInstances()
    const registry = new PluginRegistryService()
    MockApplicationUtils.setService('PluginRegistryService', registry)
    MockApplicationUtils.setService('AgentWorkspaceStorageService', new AgentWorkspaceStorageService())
    const engine = new AgentSessionRuntimeService()
    const actor = application.get('AgentSessionRuntimeService')
    MockApplicationUtils.setService('AgentSessionRuntimeService', {
      ...actor,
      withDispatchWorktree: engine.withDispatchWorktree.bind(engine)
    })
    const gitPath = execFileSync(process.platform === 'win32' ? 'where' : 'which', ['git'], { encoding: 'utf8' })
      .split(/\r?\n/)[0]
      .trim()
    const plugin = getBuiltinServerPlugins().find((mod) => mod.id === 'builtin.vcs')!
    await registry.registerPlugin(
      defineServerPlugin({
        id: plugin.id,
        hooks: plugin.hooks,
        setup: (ctx) =>
          plugin.setup!({
            ...ctx,
            paths: { ...ctx.paths, data: path.join(root, 'vcs') },
            system: {
              ...ctx.system,
              findExecutable: async (name) => (name === 'git' ? gitPath : null),
              shellEnv: async () => ({
                PATH: process.env.PATH ?? '',
                GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
                GIT_CONFIG_NOSYSTEM: '1'
              })
            }
          })
      })
    )
    expect(registry.getRuntime(plugin.id).runtimeState).toBe('active')
    return registry
  }

  it('creates a checkout and a private work item once even on concurrent replay', async () => {
    await seedGitCheckout()
    await installGitProvider()
    const provisioning = vi.spyOn(application.get('AgentSessionRuntimeService'), 'withDispatchWorktree')
    const origin = host.next('isolate', 'Isolate this work.')
    const input = {
      workspace_id: workspaceId,
      new_worktree: true,
      message: 'Isolate this work.',
      target_agent_id: executor.id
    }
    const view = describeDispatchWork(origin, input)
    expect(view.preview).toMatchObject({ effect: 'new-worktree', workingDirectory: workingCopy })
    const [first, again] = await Promise.all([
      dispatchWork(origin, input, undefined, view.identity),
      dispatchWork(origin, input, undefined, view.identity)
    ])
    expect(again).toEqual(first)
    const worker = sessions.getById(first.sessionId)
    expect(worker.environment?.id).toBeTruthy()
    expect(worker.environment!.path).not.toBe(checkout)
    expect(worker.environment!.path).not.toBe(workingCopy)
    expect(await readFile(path.join(worker.environment!.path, 'report.md'), 'utf8')).toBe('main checkout')
    expect(dbh.db.select().from(assistantWorkTable).all()).toMatchObject([{ environmentId: worker.environment!.id }])
    expect(dbh.db.select().from(environments).all()).toHaveLength(2)
    expect(await readForkResources()).toEqual([])
    expect(host.kick).toHaveBeenCalledExactlyOnceWith(worker.id)
    expect(gitState()).toHaveLength(3)
    expect(provisioning).toHaveBeenCalledTimes(1)
  })
  function gitState() {
    return execFileSync('git', ['worktree', 'list', '--porcelain'], {
      cwd: workingCopy,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null'
      }
    })
      .split('\n')
      .filter((row) => row.startsWith('worktree '))
  }

  it('compensates only the uncommitted checkout when the delivery transaction fails', async () => {
    await seedGitCheckout()
    await installGitProvider()
    const initial = gitState()
    const origin = host.next('rollback', 'Use a new worktree.')
    dbh.sqlite.exec(
      "CREATE TEMP TRIGGER fail_work BEFORE INSERT ON assistant_work BEGIN SELECT RAISE(ABORT,'work interrupted'); END;"
    )
    try {
      await expect(
        dispatchWork(origin, {
          workspace_id: workspaceId,
          new_worktree: true,
          message: 'Use a new worktree.',
          target_agent_id: executor.id
        })
      ).rejects.toThrow(/work interrupted/)
    } finally {
      dbh.sqlite.exec('DROP TRIGGER fail_work')
    }
    expect(gitState()).toEqual(initial)
    expect(
      dbh.db
        .select()
        .from(environments)
        .all()
        .map((row) => row.id)
    ).toEqual(['environment-a'])
    expect(await readFile(path.join(checkout, 'report.md'), 'utf8')).toBe('main checkout')
    expect(await readForkResources()).toEqual([])
    expect(host.kick).not.toHaveBeenCalled()
  })

  it('keeps plain directories usable and refuses an explicit checkout that cannot be provisioned', async () => {
    await installGitProvider()
    const origin = host.next('plain', 'Plain directory')
    const request = { workspace_id: workspaceId, message: 'Plain directory', target_agent_id: executor.id }
    await expect(dispatchWork(origin, { ...request, new_worktree: true })).rejects.toThrow()
    expect(dbh.db.select().from(assistantWorkTable).all()).toEqual([])
    const original = await dispatchWork(origin, request)
    expect(sessions.getById(original.sessionId).workspaceId).toBe(workspaceId)
    await expect(dispatchWork(origin, { ...request, new_worktree: true })).rejects.toThrow()
    expect(host.kick).toHaveBeenCalledTimes(1)
  })
})
