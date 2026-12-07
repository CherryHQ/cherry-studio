import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createSdkMcpServer, startup, type SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { childTimeline } from '@test-helpers/childTimeline'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { eq } from 'drizzle-orm'
import sharp from 'sharp'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'

import { runtimeId, type InputState } from '@cherrystudio/agent-runtime'
import type { ClaudeObservation, ClaudeThreadHandle } from '@cherrystudio/agent-runtime-claude-code'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentSessionMessageTable as sessionMessagesTable } from '@data/db/schemas/agentSessionMessage'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { providerService } from '@data/services/ProviderService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { savedChildView } from '@main/ai/agentSession/childArchive'
import { ChildThreadProjection } from '@main/ai/agentSession/ChildThreadProjection'
import { bindNativeInput } from '@main/ai/agentSession/nativeSubmission'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { ThreadMessageProjection } from '@main/ai/agentSession/ThreadMessageProjection'
import { createAssistantFileAttachmentHandle } from '@main/ai/messages/assistantFileAttachments'
import { prepareClaudeBranch, reserveClaudeBranchTx } from '@main/ai/runtime/claudeCode/claudeContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { pipeMessageStream } from '@main/ai/streamManager/pipeMessageStream'
import { createClaudeAgentToolPolicySnapshot } from '@main/ai/tools/adapters/claudeCode/agentTools'
import { serializeError } from '@main/ai/utils/serializeError'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { gatewayPromptOptions, prepareGatewayMessage } from '@main/features/apiGateway/prepareGatewayMessage'
import { MODEL_CAPABILITY } from '@shared/data/types/model'
import { getSentryLogContext } from '@shared/utils/sentry'

import { ClaudeFeed } from '../../../../../../packages/agent-runtime-claude-code/src/observation'
import { ClaudeOwner } from '../../../../../../packages/agent-runtime-claude-code/src/owner'
import { fixture, spawnChild } from '../../../../../../packages/agent-runtime-claude-code/tests/nativeFixture'
import { assistantMessage, wireProcess } from '../../../../../../packages/agent-runtime-claude-code/tests/wireFixture'
import type { AgentRuntimeConnection, AgentRuntimeEvent, AgentRuntimeConnectInput } from '../../types'
import type * as AgentSessionWarmup from '../agentSessionWarmup'
import { buildLiveFlagEnv } from '../agentSessionWarmup'
import { ClaudeCodeRuntimeDriver } from '../ClaudeCodeRuntimeDriver'
import { ClaudeCodeSessionStateService } from '../ClaudeCodeSessionStateService'
import type { ClaudeSdkConnection } from '../ClaudeSdkConnection'
import { buildClaudeCodeHooks } from '../hooks'
import type { ClaudeCodeProcessDiagnostics } from '../processExitDiagnostics'
import { createClaudeCodeQueryOptions } from '../queryOptions'
import type * as SettingsBuilder from '../settingsBuilder'

vi.mock(
  '@cherrystudio/agent-runtime-claude-code',
  () => import('../../../../../../packages/agent-runtime-claude-code/src')
)

const ports = vi.hoisted(() => ({ build: vi.fn(), consume: vi.fn(), spawn: vi.fn(), derive: vi.fn() }))
vi.mock('../agentSessionWarmup', async (original) => {
  const actual = await original<typeof AgentSessionWarmup>()
  ports.derive.mockImplementation(actual.deriveConnectionConfig)
  return {
    ...actual,
    buildClaudeCodeQueryRequestForAgentSession: ports.build,
    deriveConnectionConfig: ports.derive
  }
})
vi.mock('../settingsBuilder', async (original) => ({
  ...(await original<typeof SettingsBuilder>()),
  registerMcpSessionCatalogSync: vi.fn()
}))

const dbh = setupTestDatabase()
const sessionContexts = (sessionId: string) =>
  dbh.db.select().from(agentSessionContextTable).where(eq(agentSessionContextTable.sessionId, sessionId)).all()
const cleanups: (() => Promise<void>)[] = []
let fixtureSessionState: ClaudeCodeSessionStateService | undefined
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
  MockApplicationUtils.resetServices()
  fixtureSessionState = undefined
  BaseService.resetInstances()
  vi.clearAllMocks()
})

function fixtureConnectionConfig(): AgentSessionWarmup.ConnectionConfig {
  const model = 'claude-sonnet-4-6'
  return {
    rebuildSignature: 'native-test',
    rebuildFactFingerprints: {},
    live: {
      toolPolicy: { permissionMode: null, disabledTools: [], mcps: [] },
      model: {
        uniqueModelId: 'native-test::claude-sonnet-4-6',
        sdkModelId: model,
        modelIds: { primary: model, opus: model, sonnet: model, haiku: model },
        contextWindow: undefined,
        maxOutputTokens: undefined,
        requestedOutputTokens: 32000,
        autoCompactWindow: undefined,
        hasPinnedSubagentModel: false,
        hasPinnedWorkflowSubagentModel: false,
        hasPinnedMaxOutputTokens: false,
        hasPinnedMaxContextTokens: false,
        usageModels: []
      },
      reasoning: { reasoningEffort: 'default', routeBranch: 'external-cli' }
    }
  }
}

async function desktop(options: Parameters<typeof fixture>[0] = {}) {
  MockApplicationUtils.setService('ClaudeCodeWarmQueryManager', { consume: ports.consume })
  MockApplicationUtils.setService('ClaudeCodeProcessManager', { spawn: ports.spawn })
  const sessionState = (fixtureSessionState ??= new ClaudeCodeSessionStateService())
  MockApplicationUtils.setService('ClaudeCodeSessionStateService', sessionState)
  const test = await fixture(options)
  cleanups.push(() => test.close())
  const workspaceId = randomUUID()
  const sessionId = randomUUID()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: workspaceId, name: 'Native test', type: 'user', path: test.options.cwd, orderKey: 'a0' })
    .run()
  dbh.db.insert(agentSessionTable).values({ id: sessionId, workspaceId, name: 'Root', orderKey: 'a0' }).run()
  ports.build.mockResolvedValue({
    key: sessionId,
    options: {
      ...test.options,
      env: {
        ...test.options.env,
        CLAUDE_CONFIG_DIR: test.configDir,
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1'
      }
    },
    settings: { mcpServers: options.mcpServers },
    sdkModelId: 'claude-sonnet-4-6',
    connectionConfig: fixtureConnectionConfig(),
    usageCapture: {
      owner: 'agent-sdk',
      providerId: 'native-test',
      credentialReceipt: { attribution: 'unknown' },
      source: null,
      frozenModels: []
    }
  })
  ports.consume.mockResolvedValue(undefined)
  ports.spawn.mockImplementation((options: SpawnOptions, diagnostics: ClaudeCodeProcessDiagnostics) => {
    const child = test.options.spawnClaudeCodeProcess!(options)
    diagnostics.exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    return child
  })
  let connection: AgentRuntimeConnection | undefined
  const events: AgentRuntimeEvent[] = []
  const nativeInputs: InputState[] = []
  const input = (text: string) => ({
    message: messages.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
    })
  })
  const connect = async (
    nativeSessionId?: string,
    branchHead?: string,
    consume = true,
    host?: AgentRuntimeConnectInput
  ) => {
    connection = await new ClaudeCodeRuntimeDriver().connect({
      sessionId,
      agentId: randomUUID(),
      modelId: 'native-test::claude-sonnet-4-6',
      nativeSessionId,
      branchHead,
      ...host
    })
    const current = connection
    const handle = (current as unknown as { handle: ClaudeThreadHandle }).handle
    await handle.observe((event) => {
      if (event.type === 'snapshot') nativeInputs.push(...event.inputs)
      if (event.type === 'input.changed') nativeInputs.push(event.input)
    })
    const reading = (async () => {
      if (!consume) return
      for await (const event of current.events) events.push(event)
    })()
    cleanups.push(async () => {
      await current.close()
      await reading
    })
    return current
  }
  const wait = async <T extends AgentRuntimeEvent['type']>(
    type: T,
    predicate: (event: Extract<AgentRuntimeEvent, { type: T }>) => boolean = () => true
  ) => {
    const hasType = (event: AgentRuntimeEvent): event is Extract<AgentRuntimeEvent, { type: T }> => event.type === type
    const find = () =>
      events.find((event): event is Extract<AgentRuntimeEvent, { type: T }> => hasType(event) && predicate(event))
    await expect.poll(() => find() ?? events.find((event) => event.type === 'error'), { timeout: 15000 }).toBeDefined()
    expect(events.filter((event) => event.type === 'error')).toEqual([])
    return find()!
  }
  return { ...test, sessionId, sessionState, input, connect, events, wait, nativeInputs }
}

function seedNativeRouting(sessionId: string, primary: string, ...otherModels: string[]) {
  const agentId = randomUUID()
  dbh.db
    .insert(userProviderTable)
    .values({
      providerId: 'native-test',
      name: 'Test',
      orderKey: 'a0',
      isEnabled: true,
      endpointConfigs: { 'anthropic-messages': { baseUrl: 'https://fixture.example' } },
      defaultChatEndpoint: 'anthropic-messages'
    })
    .run()
  for (const model of [primary, ...otherModels]) {
    dbh.db
      .insert(userModelTable)
      .values({
        id: `native-test::${model}`,
        providerId: 'native-test',
        modelId: model,
        name: model,
        capabilities: [MODEL_CAPABILITY.REASONING],
        isEnabled: true,
        contextWindow: 200000,
        maxOutputTokens: 32000,
        supportsStreaming: true,
        orderKey: model
      })
      .run()
  }
  dbh.db
    .insert(agentTable)
    .values({
      id: agentId,
      type: 'claude-code',
      name: 'Agent',
      instructions: '',
      model: `native-test::${primary}`,
      orderKey: 'a0'
    })
    .run()
  dbh.db.update(agentSessionTable).set({ agentId }).where(eq(agentSessionTable.id, sessionId)).run()
  return agentId
}

function isToolResultRequest(body: { messages: unknown[] }) {
  const last = body.messages.at(-1) as { content?: unknown } | undefined
  return (
    Array.isArray(last?.content) &&
    last.content.some(
      (block) => typeof block === 'object' && block !== null && (block as { type?: string }).type === 'tool_result'
    )
  )
}

async function resolveGatewayOptions({
  body,
  headers
}: Awaited<ReturnType<Awaited<ReturnType<typeof desktop>>['request']>>) {
  const requestHeaders = new Headers()
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) requestHeaders.set(key, Array.isArray(value) ? value.join(', ') : value)
  }
  return gatewayPromptOptions(
    await prepareGatewayMessage({
      params: body,
      inputFormat: 'anthropic',
      outputFormat: 'anthropic',
      fastMode: requestHeaders.get('x-cherry-fast-mode') === 'true',
      requestHeaders
    }),
    undefined
  )
}

it('switches the foreground model and reasoning before a blocked native child continues', async () => {
  const a = 'claude-sonnet-4-6'
  const b = 'claude-opus-4-6'
  const rejected = 'claude-sonnet-4-5'
  const modelId = 'native-test::claude-sonnet-4-6'
  const nextModelId = 'native-test::claude-opus-4-6'
  const rejectedModelId = 'native-test::claude-sonnet-4-5'
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  let childAtTool = false
  const startedAgentIds: string[] = []
  const stoppedAgentIds: string[] = []
  let builtHooks: ReturnType<typeof buildClaudeCodeHooks> | undefined
  const sessionHooks = () =>
    (builtHooks ??= buildClaudeCodeHooks({
      sessionId: test.sessionId,
      cwd: test.options.cwd,
      agentDataPath: test.configDir,
      builtinRole: undefined,
      mountedServers: new Set(),
      pluginDirectories: new Map(),
      supportsImages: false
    }))
  let blockedFirstChildStop = false
  const test = await desktop({
    tools: ['Agent', 'Read'],
    allowedTools: ['Agent', 'Read'],
    agents: {
      probe: {
        description: 'Adapter child',
        prompt: 'Return the requested content.',
        tools: ['Read'],
        model: 'inherit'
      }
    },
    hooks: {
      SubagentStart: [
        {
          hooks: [
            async (input, toolUseId, options) => {
              if (input.hook_event_name === 'SubagentStart') startedAgentIds.push(input.agent_id)
              return sessionHooks()!.SubagentStart![0].hooks[0](input, toolUseId, options)
            }
          ]
        }
      ],
      SubagentStop: [
        {
          hooks: [
            async (input, toolUseId, options) => {
              if (input.hook_event_name === 'SubagentStop') stoppedAgentIds.push(input.agent_id)
              return sessionHooks()!.SubagentStop![0].hooks[0](input, toolUseId, options)
            },
            async (input) => {
              if (input.hook_event_name === 'SubagentStop' && input.agent_id === startedAgentIds[0]) {
                if (!blockedFirstChildStop) {
                  expect(input.stop_hook_active).toBe(false)
                  blockedFirstChildStop = true
                  return { decision: 'block', reason: 'Continue child after blocked stop' }
                }
                expect(input.stop_hook_active).toBe(true)
              }
              return {}
            }
          ]
        }
      ],
      PreToolUse: [
        {
          matcher: 'Read',
          hooks: [
            async () => {
              childAtTool = true
              await blocked
              return {}
            }
          ]
        }
      ]
    }
  })
  const file = path.join(test.options.cwd, 'probe.txt')
  await writeFile(file, 'Child tool input')
  MockApplicationUtils.setService('ApiGatewayService', {
    getInternalGatewayOrigin: () => test.options.env!.ANTHROPIC_BASE_URL,
    isInternalRequest: () => true,
    getAgentSessionId: () => test.sessionId
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', { getTurnTrustedNotifyChannels: () => undefined })
  const agentId = seedNativeRouting(test.sessionId, a, b, rejected)
  const launchOptions = { uniqueModelId: modelId, reasoningEffort: 'low', serviceTier: 'standard', fastMode: false }
  const nextOptions = { uniqueModelId: nextModelId, reasoningEffort: 'high', serviceTier: 'flex', fastMode: true }
  const derived = await ports.derive(test.sessionId, modelId, 'low')
  if (!derived.ok)
    throw mockMainLoggerService.warn.mock.lastCall?.[1]?.error ?? new Error('Cannot derive fixture route')
  const start = await ports.build()
  const env = buildLiveFlagEnv(derived.config.live.model, derived.config.live.reasoning, { 'X-Probe': 'preserved' })
  const sdkModelId = derived.config.live.model.sdkModelId
  ports.build.mockResolvedValue({
    ...start,
    sdkModelId,
    connectionConfig: derived.config,
    contextWindow: { model: sdkModelId, tokens: 200000 },
    settings: { ...start.settings, env },
    options: {
      ...start.options,
      model: sdkModelId,
      env: { ...start.options.env, ...env },
      settings: { autoCompactWindow: derived.config.live.model.autoCompactWindow }
    }
  })
  try {
    const connection = await test.connect(undefined, undefined, true, {
      sessionId: test.sessionId,
      agentId,
      modelId,
      reasoningEffort: 'low'
    })
    await connection.send(test.input('Start verification child'))
    const first = await test.request()
    expect(first.body.model).toBe(`native-test:${a}`)
    expect(first.headers['x-claude-code-agent-id']).toBeUndefined()
    expect(await resolveGatewayOptions(first)).toMatchObject(launchOptions)
    first.reply.block(spawnChild('toolu_hot_child', true))
    first.reply.finish('tool_use')
    const requests = [await test.request(), await test.request()]
    const parent = requests.find(({ body }) => isToolResultRequest(body))!
    const child = requests.find(({ body }) => !isToolResultRequest(body))!
    expect(parent).toBeDefined()
    expect(child).toBeDefined()
    expect(parent.headers['x-claude-code-agent-id']).toBeUndefined()
    expect(startedAgentIds).toHaveLength(1)
    expect(child.headers['x-claude-code-agent-id']).toBe(startedAgentIds[0])
    expect(child.body.model).toBe(`native-test:${a}`)
    expect(await resolveGatewayOptions(child)).toMatchObject(launchOptions)
    child.reply.block({ type: 'tool_use', id: 'toolu_hot_read', name: 'Read', input: { file_path: file } })
    child.reply.finish('tool_use')
    parent.reply.block({ type: 'text', text: 'Parent done' })
    parent.reply.finish()
    await test.wait('turn-complete')
    await expect.poll(() => childAtTool).toBe(true)
    const pid = test.children[0].pid
    const handle = connection['handle'] as ClaudeThreadHandle
    const flags = vi.spyOn(handle.claude, 'applyFlagSettings')
    const settings = { reasoningEffort: 'high', serviceTier: 'flex', fastMode: true } as const
    expect(await connection.reconcile({ modelId: nextModelId, ...settings })).toBe('patched')
    expect(flags.mock.calls).toEqual([[{ env: expect.any(Object) }]])
    expect(test.requests.find(({ body }) => body.max_tokens === 1)?.body.model).toBe(`native-test:${b}`)
    await connection.send(test.input('Reply on the new model'))
    const foreground = await test.request()
    expect(test.children.map((process) => process.pid)).toEqual([pid])
    expect(foreground.body.model).toBe(`native-test:${b}`)
    expect(foreground.headers['x-claude-code-agent-id']).toBeUndefined()
    expect(foreground.headers['x-probe']).toBe('preserved')
    expect(await resolveGatewayOptions(foreground)).toMatchObject(nextOptions)
    foreground.reply.block(spawnChild('toolu_hot_new_child', true))
    foreground.reply.finish('tool_use')
    const nextRequests = [await test.request(), await test.request()]
    const nextParent = nextRequests.find(({ body }) => isToolResultRequest(body))!
    const newChild = nextRequests.find(({ body }) => !isToolResultRequest(body))!
    expect(startedAgentIds).toHaveLength(2)
    expect(newChild.headers['x-claude-code-agent-id']).toBe(startedAgentIds[1])
    expect(await resolveGatewayOptions(newChild)).toMatchObject(nextOptions)
    nextParent.reply.block({ type: 'text', text: 'Foreground B' })
    nextParent.reply.finish()
    await expect.poll(() => test.events.filter((event) => event.type === 'turn-complete').length).toBe(2)

    release()
    const continued = await test.request()
    expect(continued.body.model).toBe(`native-test:${a}`)
    expect(continued.headers['x-claude-code-agent-id']).toBe(startedAgentIds[0])
    expect(JSON.stringify(continued.body.messages)).toContain('toolu_hot_read')
    expect(continued.headers['x-probe']).toBe('preserved')
    expect(await resolveGatewayOptions(continued)).toMatchObject(launchOptions)
    continued.reply.block({ type: 'text', text: 'Child A first stop attempt' })
    continued.reply.finish()
    const afterBlockedStop = await test.request()
    expect(blockedFirstChildStop).toBe(true)
    expect(afterBlockedStop.body.model).toBe(`native-test:${a}`)
    expect(afterBlockedStop.headers['x-claude-code-agent-id']).toBe(startedAgentIds[0])
    expect(JSON.stringify(afterBlockedStop.body.messages)).toContain('Continue child after blocked stop')
    expect(await resolveGatewayOptions(afterBlockedStop)).toMatchObject(launchOptions)
    afterBlockedStop.reply.block({ type: 'text', text: 'Child A completed' })
    afterBlockedStop.reply.finish()
    const notification = await test.request()
    notification.reply.block({ type: 'text', text: 'Completion received' })
    notification.reply.finish()
    await expect.poll(() => JSON.stringify(test.events)).toContain('Completion received')
    await expect.poll(() => stoppedAgentIds).toContain(startedAgentIds[0])
    await expect
      .poll(() => test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, startedAgentIds[0]))
      .toBeUndefined()

    expect(test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, startedAgentIds[1])).toEqual(settings)
    const thirdSettings = { reasoningEffort: 'medium', serviceTier: 'standard', fastMode: false } as const
    expect(await connection.reconcile({ modelId: nextModelId, ...thirdSettings })).toBe('patched')
    newChild.reply.block({ type: 'tool_use', id: 'toolu_hot_read_b', name: 'Read', input: { file_path: file } })
    newChild.reply.finish('tool_use')
    const newChildContinuation = await test.request()
    expect(newChildContinuation.body.model).toBe(`native-test:${b}`)
    expect(newChildContinuation.headers['x-claude-code-agent-id']).toBe(startedAgentIds[1])
    expect(newChildContinuation.headers['x-cherry-reasoning-effort']).toBe('medium')
    expect(await resolveGatewayOptions(newChildContinuation)).toMatchObject(nextOptions)
    newChildContinuation.reply.block({ type: 'text', text: 'Child B completed' })
    newChildContinuation.reply.finish()
    const newNotification = await test.request()
    newNotification.reply.block({ type: 'text', text: 'New child completion received' })
    newNotification.reply.finish()
    await expect.poll(() => stoppedAgentIds).toContain(startedAgentIds[1])
    await expect
      .poll(() => test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, startedAgentIds[1]))
      .toBeUndefined()
    expect(test.children.map((process) => process.pid)).toEqual([pid])
    test.refuseModelProbe(400, {
      type: 'error',
      error: { type: 'invalid_request_error', message: 'max_output_tokens must be at least 16' }
    })
    expect(await connection.reconcile({ modelId: rejectedModelId, ...thirdSettings })).toBe('rebuild')
    expect(
      test.requests.map(({ body }) => ({ model: body.model, max_tokens: body.max_tokens })),
      JSON.stringify(mockMainLoggerService.info.mock.calls)
    ).toContainEqual({ model: `native-test:${rejected}`, max_tokens: 1 })
    expect(mockMainLoggerService.warn).toHaveBeenCalledWith(
      'Live Claude model change failed',
      expect.objectContaining({
        error: expect.objectContaining({ message: expect.stringContaining('max_output_tokens must be at least 16') })
      })
    )
  } finally {
    release()
  }
}, 30000)

it('keeps a SendMessage-resumed child pinned when the prior run terminal delivery is held', async () => {
  const startedAgentIds: string[] = []
  let builtHooks: ReturnType<typeof buildClaudeCodeHooks> | undefined
  const sessionHooks = () =>
    (builtHooks ??= buildClaudeCodeHooks({
      sessionId: test.sessionId,
      cwd: test.options.cwd,
      agentDataPath: test.configDir,
      builtinRole: undefined,
      mountedServers: new Set(),
      pluginDirectories: new Map(),
      supportsImages: false
    }))
  const test = await desktop({
    tools: ['Agent', 'SendMessage', 'Read'],
    allowedTools: ['Agent', 'SendMessage', 'Read'],
    agents: {
      probe: {
        description: 'Adapter child',
        prompt: 'Return the requested content.',
        tools: ['Read'],
        model: 'inherit'
      }
    },
    hooks: {
      SubagentStart: [
        {
          hooks: [
            (input, toolUseId, options) => {
              if (input.hook_event_name === 'SubagentStart') startedAgentIds.push(input.agent_id)
              return sessionHooks()!.SubagentStart![0].hooks[0](input, toolUseId, options)
            }
          ]
        }
      ],
      SubagentStop: [
        {
          hooks: [(input, toolUseId, options) => sessionHooks()!.SubagentStop![0].hooks[0](input, toolUseId, options)]
        }
      ]
    }
  })
  const file = path.join(test.options.cwd, 'probe.txt')
  await writeFile(file, 'Child tool input')
  const model = 'claude-sonnet-4-6'
  const modelId = `native-test::${model}`
  const ownerAgentId = seedNativeRouting(test.sessionId, model)
  MockApplicationUtils.setService('ApiGatewayService', {
    getInternalGatewayOrigin: () => test.options.env!.ANTHROPIC_BASE_URL,
    isInternalRequest: () => true,
    getAgentSessionId: () => test.sessionId
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', { getTurnTrustedNotifyChannels: () => undefined })
  const launchSettings = { reasoningEffort: 'low', serviceTier: 'standard', fastMode: false } as const
  const launchOptions = { uniqueModelId: modelId, ...launchSettings }
  const nextSettings = { reasoningEffort: 'high', serviceTier: 'flex', fastMode: true } as const
  const nextOptions = { uniqueModelId: modelId, ...nextSettings }
  const thirdSettings = { reasoningEffort: 'medium', serviceTier: 'standard', fastMode: false } as const
  const derived = await ports.derive(test.sessionId, modelId, launchSettings.reasoningEffort)
  if (!derived.ok)
    throw mockMainLoggerService.warn.mock.lastCall?.[1]?.error ?? new Error('Cannot derive fixture route')
  const start = await ports.build()
  const env = buildLiveFlagEnv(derived.config.live.model, derived.config.live.reasoning, {})
  const { sdkModelId, autoCompactWindow } = derived.config.live.model
  ports.build.mockResolvedValue({
    ...start,
    sdkModelId,
    connectionConfig: derived.config,
    contextWindow: { model: sdkModelId, tokens: 200000 },
    settings: { ...start.settings, env },
    options: {
      ...start.options,
      model: sdkModelId,
      env: { ...start.options.env, ...env },
      settings: { autoCompactWindow }
    }
  })
  const connection = await test.connect(undefined, undefined, true, {
    sessionId: test.sessionId,
    agentId: ownerAgentId,
    modelId,
    ...launchSettings
  })
  const observerHeld = Promise.withResolvers<void>()
  const releaseObserver = Promise.withResolvers<void>()
  const run1NotificationDelivered = Promise.withResolvers<void>()
  const rootObserver = connection as AgentRuntimeConnection & { handleControl: ClaudeSdkConnection['handleControl'] }
  const handleControl = rootObserver.handleControl.bind(rootObserver)
  let held = false
  const observer = vi.spyOn(rootObserver, 'handleControl').mockImplementation(async (control, contextId) => {
    if (control.type !== 'background-task-event') return handleControl(control, contextId)
    const { message } = control.data
    if (message.subtype === 'task_started' && !held) {
      held = true
      observerHeld.resolve()
      await releaseObserver.promise
    }
    const result = await handleControl(control, contextId)
    if (message.subtype === 'task_notification' && message.task_id === startedAgentIds[0]) {
      run1NotificationDelivered.resolve()
    }
    return result
  })
  try {
    await connection.send(test.input('Start child to resume'))
    const first = await test.request()
    expect(await resolveGatewayOptions(first)).toMatchObject(launchOptions)
    first.reply.block(spawnChild('toolu_resume_child', false))
    first.reply.finish('tool_use')

    const run1 = await test.request()
    const [agentId] = startedAgentIds
    expect(agentId).toBeDefined()
    expect(run1.headers['x-claude-code-agent-id']).toBe(agentId)
    expect(await resolveGatewayOptions(run1)).toMatchObject(launchOptions)
    await observerHeld.promise
    run1.reply.block({ type: 'text', text: 'Run 1 done' })
    run1.reply.finish()

    const afterRun1 = await test.request()
    expect(isToolResultRequest(afterRun1.body)).toBe(true)
    expect(test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, agentId)).toEqual(launchSettings)
    expect(await connection.reconcile({ modelId, ...nextSettings })).toBe('patched')
    afterRun1.reply.block({
      type: 'tool_use',
      id: 'toolu_resume_send',
      name: 'SendMessage',
      input: { to: agentId, message: 'Continue in run 2', summary: 'Resume child' }
    })
    afterRun1.reply.finish('tool_use')

    const resumedRequests = [await test.request(), await test.request()]
    const resumeParent = resumedRequests.find(({ body }) => isToolResultRequest(body))!
    const run2 = resumedRequests.find(({ body }) => !isToolResultRequest(body))!
    expect(startedAgentIds).toEqual([agentId, agentId])
    expect(run2.headers['x-claude-code-agent-id']).toBe(agentId)
    expect(test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, agentId)).toEqual(nextSettings)
    expect.soft(await resolveGatewayOptions(run2)).toMatchObject(nextOptions)
    resumeParent.reply.block({ type: 'text', text: 'Parent resumed child' })
    resumeParent.reply.finish()

    releaseObserver.resolve()
    await run1NotificationDelivered.promise
    await test.wait('turn-complete')
    expect(await connection.reconcile({ modelId, ...thirdSettings })).toBe('patched')
    run2.reply.block({ type: 'tool_use', id: 'toolu_run2_read', name: 'Read', input: { file_path: file } })
    run2.reply.finish('tool_use')

    const run2Continued = await test.request()
    expect(run2Continued.headers['x-claude-code-agent-id']).toBe(agentId)
    expect(run2Continued.headers['x-cherry-reasoning-effort']).toBe('medium')
    expect.soft(await resolveGatewayOptions(run2Continued)).toMatchObject(nextOptions)
    run2Continued.reply.block({ type: 'text', text: 'Run 2 done' })
    run2Continued.reply.finish()
    const run2Notification = await test.request()
    run2Notification.reply.block({ type: 'text', text: 'Run 2 notification received' })
    run2Notification.reply.finish()
    await expect.poll(() => test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, agentId)).toBeUndefined()
  } finally {
    releaseObserver.resolve()
    observer.mockRestore()
  }
}, 30000)

it('keeps a child pinned across recovery replay until a live task notification arrives', async () => {
  const wire = wireProcess()
  const test = await desktop({ spawnClaudeCodeProcess: () => wire.process })
  const modelId = 'native-test::claude-sonnet-4-6'
  const agentId = seedNativeRouting(test.sessionId, 'claude-sonnet-4-6')
  MockApplicationUtils.setService('ApiGatewayService', {
    getInternalGatewayOrigin: () => test.options.env!.ANTHROPIC_BASE_URL
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', { getTurnTrustedNotifyChannels: () => undefined })
  const derived = await ports.derive(test.sessionId, modelId, 'low')
  if (!derived.ok) throw new Error('Cannot derive fixture route')
  expect(derived.config.live.reasoning.routeBranch).toBe('gateway')
  ports.build.mockResolvedValue({ ...(await ports.build()), connectionConfig: derived.config })
  const connection = await test.connect(undefined, undefined, true, {
    sessionId: test.sessionId,
    agentId,
    modelId,
    reasoningEffort: 'low',
    serviceTier: 'standard',
    fastMode: false
  })

  test.sessionState.captureSubagentGatewayTurnOptions(test.sessionId, 'child-replay')
  const notification = {
    type: 'system' as const,
    subtype: 'task_notification' as const,
    task_id: 'child-replay',
    status: 'completed' as const,
    output_file: '',
    summary: 'Done',
    uuid: randomUUID(),
    session_id: test.sessionId
  }
  const observer = connection as unknown as { acceptNative(batch: ClaudeObservation): void }
  observer.acceptNative({
    events: [],
    controls: [],
    native: [{ source: 'live', message: notification }],
    retracted: []
  })
  expect(test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, 'child-replay')).toEqual({
    reasoningEffort: 'low',
    serviceTier: 'standard',
    fastMode: false
  })

  observer.acceptNative({
    events: [],
    controls: [{ type: 'background-task-event', data: { message: notification, status: 'completed' } }],
    native: [{ source: 'live', message: notification }],
    retracted: []
  })
  expect(test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, 'child-replay')).toBeUndefined()
})

it.each(['gateway', 'external-cli'] as const)('reconciles effort changes on the %s route', async (branch) => {
  const wire = wireProcess()
  const test = await desktop({ spawnClaudeCodeProcess: () => wire.process })
  const modelId = 'native-test::claude-sonnet-4-6'
  const agentId = seedNativeRouting(test.sessionId, 'claude-sonnet-4-6')
  MockApplicationUtils.setService('ApiGatewayService', {
    getInternalGatewayOrigin: () => test.options.env!.ANTHROPIC_BASE_URL
  })
  MockApplicationUtils.setService('AgentSessionRuntimeService', { getTurnTrustedNotifyChannels: () => undefined })
  const getProvider = providerService.getByProviderId.bind(providerService)
  if (branch === 'external-cli') {
    const provider = vi.spyOn(providerService, 'getByProviderId').mockImplementation((id) => ({
      ...getProvider(id),
      authMethods: ['external-cli']
    }))
    onTestFinished(() => provider.mockRestore())
  }
  const derived = await ports.derive(test.sessionId, modelId, 'low')
  if (!derived.ok) throw new Error('Cannot derive fixture route')
  expect(derived.config.live.reasoning.routeBranch).toBe(branch)
  ports.build.mockResolvedValue({ ...(await ports.build()), connectionConfig: derived.config })
  const connection = await test.connect(undefined, undefined, true, {
    sessionId: test.sessionId,
    agentId,
    modelId,
    reasoningEffort: 'low'
  })
  const handle = connection['handle'] as ClaudeThreadHandle
  const model = vi.spyOn(handle.claude, 'setModel')
  const applyFlags = handle.claude.applyFlagSettings.bind(handle.claude)
  const flags = vi.spyOn(handle.claude, 'applyFlagSettings')
  if (branch === 'external-cli') {
    expect(await connection.reconcile({ modelId, reasoningEffort: 'high' })).toBe('rebuild')
    expect(flags).not.toHaveBeenCalled()
  } else {
    flags.mockImplementationOnce(async (settings) => {
      test.sessionState.captureSubagentGatewayTurnOptions(test.sessionId, 'before-confirmation')
      expect(test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, 'before-confirmation')).toEqual({
        reasoningEffort: 'low',
        serviceTier: 'standard',
        fastMode: false
      })
      return applyFlags(settings)
    })
    const settings = { reasoningEffort: 'high', serviceTier: 'flex', fastMode: true } as const
    expect(await connection.reconcile({ modelId, ...settings })).toBe('patched')
    expect(flags.mock.calls).toEqual([[{ env: expect.any(Object) }]])
    test.sessionState.captureSubagentGatewayTurnOptions(test.sessionId, 'after-confirmation')
    expect(test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, 'after-confirmation')).toEqual(settings)
    flags.mockResolvedValueOnce({
      status: 'unknown',
      error: { operation: 'applyFlagSettings', code: 'native-error', message: 'Native flag control failed' }
    })
    expect(
      await connection.reconcile({ modelId, reasoningEffort: 'low', serviceTier: 'standard', fastMode: false })
    ).toBe('rebuild')
    test.sessionState.captureSubagentGatewayTurnOptions(test.sessionId, 'after-failed-confirmation')
    expect(test.sessionState.getSubagentGatewayTurnOptions(test.sessionId, 'after-failed-confirmation')).toEqual(
      settings
    )
  }
  expect(model).not.toHaveBeenCalled()
})

it.each(['route', 'thinkingConfig', 'supportsImages', 'promptModelName', 'autoCompactWindow'])(
  'rebuilds before sending native model controls when %s changes',
  async (fact) => {
    const wire = wireProcess()
    const test = await desktop({ spawnClaudeCodeProcess: () => wire.process })
    const connection = await test.connect()
    const handle = connection['handle'] as ClaudeThreadHandle
    const model = vi.spyOn(handle.claude, 'setModel')
    const flags = vi.spyOn(handle.claude, 'applyFlagSettings')
    const config = fixtureConnectionConfig()
    config.rebuildSignature = fact
    config.rebuildFactFingerprints = { [fact]: 'changed' }
    config.live.model.sdkModelId = 'claude-opus-4-6'
    ports.derive.mockResolvedValueOnce({ ok: true, config })
    expect(await connection.reconcile({ modelId: 'native-test::claude-opus-4-6' })).toBe('rebuild')
    expect(model).not.toHaveBeenCalled()
    expect(flags).not.toHaveBeenCalled()
  }
)

it.each(['same model', 'previous model in another slot'] as const)(
  'rebuilds before changing frozen Claude CLI pricing for the %s',
  async (scenario) => {
    const wire = wireProcess()
    const test = await desktop({ spawnClaudeCodeProcess: () => wire.process })
    const start = await ports.build()
    const config = fixtureConnectionConfig()
    const { uniqueModelId, sdkModelId } = config.live.model
    const pricingSnapshot = {
      currency: 'USD',
      inputPerMillionTokens: 3,
      outputPerMillionTokens: 15,
      capturedAt: '2026-12-01T00:00:00.000Z'
    } as const
    const frozen = {
      modelId: uniqueModelId,
      apiModelId: sdkModelId,
      modelName: sdkModelId,
      aliases: [sdkModelId],
      pricingSnapshot
    }
    const liveModel = { ...frozen, pricingSnapshot: { ...pricingSnapshot, capturedAt: undefined } }
    config.live.model.usageModels = [liveModel]
    ports.build.mockResolvedValueOnce({
      ...start,
      connectionConfig: config,
      usageCapture: { ...start.usageCapture, frozenModels: [frozen] }
    })
    const connection = await test.connect()
    const handle = connection['handle'] as ClaudeThreadHandle
    const model = vi.spyOn(handle.claude, 'setModel')
    const flags = vi.spyOn(handle.claude, 'applyFlagSettings')
    const next = fixtureConnectionConfig()
    if (scenario === 'previous model in another slot') {
      const primary = 'claude-opus-4-6'
      next.live.model.uniqueModelId = 'native-test::claude-opus-4-6'
      next.live.model.sdkModelId = primary
      next.live.model.modelIds.primary = primary
    }
    next.live.model.usageModels = [
      { ...liveModel, pricingSnapshot: { ...liveModel.pricingSnapshot, inputPerMillionTokens: 4 } }
    ]
    ports.derive.mockResolvedValueOnce({ ok: true, config: next })
    expect(await connection.reconcile({ modelId: next.live.model.uniqueModelId })).toBe('rebuild')
    expect(model).not.toHaveBeenCalled()
    expect(flags).not.toHaveBeenCalled()
    expect(connection.usageCapture).toMatchObject({
      owner: 'agent-sdk',
      frozenModels: [{ modelId: uniqueModelId, pricingSnapshot }]
    })

    const aliases = [sdkModelId, 'new-alias']
    next.live.model.usageModels = [{ ...liveModel, aliases }]
    ports.derive.mockResolvedValueOnce({ ok: true, config: next })
    expect(await connection.reconcile({ modelId: next.live.model.uniqueModelId })).toBe('patched')
    expect(connection.usageCapture).toMatchObject({
      owner: 'agent-sdk',
      frozenModels: [{ modelId: uniqueModelId, pricingSnapshot, aliases }]
    })
  }
)

it.each(['model', 'flags'] as const)('returns rebuild if the live %s control fails', async (step) => {
  const wire = wireProcess()
  const test = await desktop({ spawnClaudeCodeProcess: () => wire.process })
  const connection = await test.connect()
  const handle = connection['handle'] as ClaudeThreadHandle
  const model = vi.spyOn(handle.claude, 'setModel')
  const flags = vi.spyOn(handle.claude, 'applyFlagSettings')
  const failure = {
    status: 'unknown',
    error: { operation: step, code: 'native-error', message: 'Native control was rejected' }
  } as const
  if (step === 'model') model.mockResolvedValueOnce(failure)
  else flags.mockResolvedValueOnce(failure)
  const next = fixtureConnectionConfig()
  const b = 'claude-opus-4-6'
  next.live.model = {
    ...next.live.model,
    uniqueModelId: 'native-test::claude-opus-4-6',
    sdkModelId: b,
    modelIds: { primary: b, opus: b, sonnet: b, haiku: b }
  }
  ports.derive.mockResolvedValueOnce({ ok: true, config: next })
  expect(await connection.reconcile({ modelId: next.live.model.uniqueModelId })).toBe('rebuild')
  expect(model).toHaveBeenCalledWith(b, undefined)
  if (step === 'model') expect(flags).not.toHaveBeenCalled()
  else {
    expect(flags).toHaveBeenCalledOnce()
    const original = fixtureConnectionConfig()
    ports.derive.mockResolvedValueOnce({ ok: true, config: original })
    expect(await connection.reconcile({ modelId: original.live.model.uniqueModelId })).toBe('rebuild')
    expect(model).toHaveBeenCalledOnce()
  }
})

function setupBackgroundReply(test: Awaited<ReturnType<typeof desktop>>) {
  const agentId = randomUUID()
  const modelId = 'native-test::claude-sonnet-4-6'
  dbh.db.insert(userProviderTable).values({ providerId: 'native-test', name: 'Test', orderKey: 'a0' }).run()
  dbh.db
    .insert(userModelTable)
    .values({
      id: modelId,
      providerId: 'native-test',
      modelId: 'claude-sonnet-4-6',
      name: 'Model',
      capabilities: [],
      supportsStreaming: true,
      orderKey: 'a0'
    })
    .run()
  dbh.db
    .insert(agentTable)
    .values({ id: agentId, type: 'claude-code', name: 'Agent', instructions: '', model: modelId, orderKey: 'a0' })
    .run()
  dbh.db.update(agentSessionTable).set({ agentId }).where(eq(agentSessionTable.id, test.sessionId)).run()
  BaseService.resetInstances()
  runtimeDriverRegistry.clearForTest()
  runtimeDriverRegistry.register({
    type: 'claude-code',
    validateSession: () => {},
    connect: async (input) => {
      const connection = await test.connect(undefined, undefined, false, input)
      vi.spyOn(connection, 'reconcile').mockResolvedValue('current')
      return connection
    }
  })
  const service = new AgentSessionRuntimeService()
  MockApplicationUtils.setService('AgentSessionRuntimeService', service)
  const unexpected: unknown[] = []
  MockApplicationUtils.setService('AiStreamManager', {
    getInteractionWindow: () => undefined,
    retireToolApproval: () => false,
    startRuntimeTurn: (input: unknown) => unexpected.push(input),
    broadcastTopicError: (...args: unknown[]) => unexpected.push(args),
    drainRuntimeReply: async () => {},
    abort: () => {}
  })
  cleanups.push(async () => {
    await service.closeSession(test.sessionId)
    runtimeDriverRegistry.clearForTest()
    BaseService.resetInstances()
  })
  return { agentId, modelId, service, unexpected } as const
}

it('continues product history and keeps SDK background notifications in one Main reply', async () => {
  const test = await desktop()
  const { agentId, modelId, service, unexpected } = setupBackgroundReply(test)
  test.input('Remember historical mango')
  const historical = messages.saveMessage({
    sessionId: test.sessionId,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Mango recorded' }] } }
  })
  const user = test.input('Run two background reviews').message
  const reply = messages.saveMessage({
    sessionId: test.sessionId,
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const handle = service.beginTurn({
    sessionId: test.sessionId,
    topicId: `agent-session:${test.sessionId}`,
    agentId,
    agentType: 'claude-code',
    modelId,
    assistantMessageId: reply.id,
    userMessage: user,
    headless: true
  })
  const source = service.openTurnStream({
    sessionId: test.sessionId,
    turnId: handle.turnId,
    signal: handle.abortController.signal
  })
  if (source.kind !== 'messages') throw new Error('Expected message stream')
  const reading = pipeMessageStream(
    source,
    handle.abortController.signal,
    { id: reply.id, role: 'assistant' },
    () => {},
    () => {},
    () => {}
  )
  const request = await Promise.race([
    test.request(),
    reading.then((result) => {
      throw new Error(JSON.stringify({ result, unexpected }))
    })
  ])
  expect(JSON.stringify(request.body.messages)).toContain('Remember historical mango')
  expect(JSON.stringify(request.body.messages)).toContain('Mango recorded')
  expect(messages.getSessionMessage(test.sessionId, historical.id).data.parts).toEqual([
    { type: 'text', text: 'Mango recorded' }
  ])
  request.reply.block(spawnChild('toolu_review_a', true))
  request.reply.block(spawnChild('toolu_review_b', true))
  request.reply.finish('tool_use')
  const requests = [await test.request(), await test.request(), await test.request()]
  const parent = requests.find((value) => JSON.stringify(value.body.messages).includes('tool_result'))!
  const children = requests.filter((value) => value !== parent)
  parent.reply.block({ type: 'text', text: 'Delegated reviews' })
  parent.reply.finish()
  await expect.poll(() => test.nativeInputs.some((input) => input.outcome === 'completed')).toBe(true)
  expect(service.isSessionBusy(test.sessionId)).toBe(true)
  let ended = false
  void reading.then(() => {
    ended = true
  })
  for (const [index, child] of children.entries()) {
    child.reply.block({ type: 'text', text: `Child ${index} finding` })
    child.reply.finish()
    const notification = await test.request()
    expect(ended).toBe(false)
    expect(service.isSessionBusy(test.sessionId)).toBe(true)
    notification.reply.block({ type: 'text', text: index === 0 ? 'First review received' : 'Final combined summary' })
    notification.reply.finish()
  }
  await expect.poll(() => ended, { timeout: 15000 }).toBe(true)
  const result = await reading
  expect(result.threw).toBeUndefined()
  for (const listener of handle.listeners)
    await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
  const rows = dbh.db
    .select()
    .from(sessionMessagesTable)
    .where(eq(sessionMessagesTable.sessionId, test.sessionId))
    .all()
    .filter((row) => row.role === 'assistant')
  expect(rows.map((row) => row.id)).toEqual([historical.id, reply.id])
  expect(
    messages
      .getSessionMessage(test.sessionId, reply.id)
      .data.parts?.filter((part) => part.type === 'text')
      .map((part) => part.text)
  ).toEqual(['Delegated reviews', 'First review received', 'Final combined summary'])
  expect(service.isSessionBusy(test.sessionId)).toBe(false)
  expect(unexpected).toEqual([])
  expect(mockMainLoggerService.warn).not.toHaveBeenCalledWith(
    'Background result attribution is unknown',
    expect.anything()
  )
}, 30000)

it('settles the original Main reply when the CLI background wake is rejected', async () => {
  const test = await desktop()
  const { agentId, modelId, service, unexpected } = setupBackgroundReply(test)
  const user = test.input('Run a background review').message
  const reply = messages.saveMessage({
    sessionId: test.sessionId,
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const handle = service.beginTurn({
    sessionId: test.sessionId,
    topicId: `agent-session:${test.sessionId}`,
    agentId,
    agentType: 'claude-code',
    modelId,
    assistantMessageId: reply.id,
    userMessage: user,
    headless: true
  })
  const source = service.openTurnStream({
    sessionId: test.sessionId,
    turnId: handle.turnId,
    signal: handle.abortController.signal
  })
  if (source.kind !== 'messages') throw new Error('Expected message stream')
  const reading = pipeMessageStream(
    source,
    handle.abortController.signal,
    { id: reply.id, role: 'assistant' },
    () => {},
    () => {},
    () => {}
  )
  const request = await test.request()
  const callId = 'toolu_rejected_review'
  request.reply.block(spawnChild(callId, true))
  request.reply.finish('tool_use')
  const requests = [await test.request(), await test.request()]
  const parent = requests.find((value) => JSON.stringify(value.body.messages).includes(`"tool_use_id":"${callId}"`))!
  const child = requests.find((value) => value !== parent)!
  parent.reply.block({ type: 'text', text: 'Delegated review' })
  parent.reply.finish()
  await expect.poll(() => test.nativeInputs.some((input) => input.outcome === 'completed')).toBe(true)
  expect(service.isSessionBusy(test.sessionId)).toBe(true)

  test.refuseRequests(400, { type: 'error', error: { type: 'invalid_request_error', message: 'Wake rejected' } })
  child.reply.block({ type: 'text', text: 'Review complete' })
  child.reply.finish()
  const { threw, finalMessage } = await reading
  expect(threw?.error).toMatchObject({ statusCode: 400, message: expect.stringContaining('Wake rejected') })
  expect(finalMessage?.id).toBe(reply.id)
  expect(finalMessage?.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'Delegated review' }))
  for (const listener of handle.listeners)
    await listener.onError({ status: 'error', error: serializeError(threw!.error), finalMessage }, threw!.error)

  const rows = dbh.db
    .select()
    .from(sessionMessagesTable)
    .where(eq(sessionMessagesTable.sessionId, test.sessionId))
    .all()
    .filter((row) => row.role === 'assistant')
  expect(rows.map((row) => row.id)).toEqual([reply.id])
  const saved = messages.getSessionMessage(test.sessionId, reply.id)
  expect(saved.status).toBe('error')
  expect(saved.data.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'Delegated review' }))
  expect(saved.data.parts).toContainEqual(
    expect.objectContaining({
      type: 'data-error',
      data: expect.objectContaining({ message: expect.stringContaining('Wake rejected') })
    })
  )
  expect(service.isSessionBusy(test.sessionId)).toBe(false)
  expect(unexpected).toEqual([])
}, 30000)

// A native priority input must roll the host only when consumed; the child owns its own stored output.
it('joins native steer to the shared answer while keeping foreground child history independent', async () => {
  const test = await desktop()
  const first = test.input('Delegate to a child')
  const connection = await test.connect()
  await connection.send(first)
  const request = await test.request()
  using refresh = vi.spyOn(ClaudeOwner.prototype, 'refresh')
  request.reply.block(spawnChild('toolu_desktop'))
  request.reply.finish('tool_use')
  const child = await test.request()
  await expect
    .poll(() => childTimeline(test.sessionId, 'toolu_desktop')?.snapshot().messages[0])
    .toMatchObject({
      role: 'user',
      parts: [{ type: 'text', text: 'Child toolu_desktop' }]
    })
  expect(refresh).not.toHaveBeenCalled()
  const second = test.input('Use the revised requirement')
  bindNativeInput(test.sessionId, connection.contextId!, second.message)
  await expect(
    connection.threadInput!.steer!.submit({
      inputId: runtimeId(second.message.id),
      ...second,
      systemReminder: true
    })
  ).resolves.toMatchObject({ status: 'acknowledged' })
  await expect
    .poll(() =>
      test.nativeInputs.some((state) => state.inputId === second.message.id && state.facts.includes('dispatch-started'))
    )
    .toBe(true)
  child.reply.block({ type: 'text', text: 'Independent child answer' })
  child.reply.finish()
  const response = await test.request()
  const steerEntry = response.body.messages.find((message) =>
    JSON.stringify(message).includes('Use the revised requirement')
  )
  expect(steerEntry).toBeDefined()
  const steerPayload = JSON.stringify(steerEntry)
  // Measured provider payloads wrap Cherry's block in the vendor's own outer <system-reminder>.
  expect(steerPayload.match(/The user sent the following message:/g)).toHaveLength(1)
  const cherryStart = steerPayload.indexOf('The user sent the following message:')
  const cherryEnd = steerPayload.indexOf('</system-reminder>', cherryStart)
  expect(cherryEnd).toBeGreaterThan(cherryStart)
  const cherryReminder = steerPayload.slice(cherryStart, cherryEnd)
  expect(cherryReminder).toContain('Use the revised requirement')
  expect(cherryReminder).toContain('arrived while you were already working')
  expect(cherryReminder).toContain('a new instruction from the user, not a continuation of the current task')
  expect(cherryReminder).toContain('Finish the step already in flight if it cannot be interrupted')
  expect(cherryReminder).toContain('Before any further work and before ending this turn, you must write')
  expect(cherryReminder).toContain('one short user-visible sentence that restates what the user asked for')
  expect(cherryReminder).toContain('Then either act on the message or state when it will be handled')
  expect(cherryReminder).toContain('Do not silently defer it to a later turn')
  expect(cherryReminder).toContain(
    "Where it conflicts with the remainder of your current plan, the user's message takes priority"
  )
  expect(steerPayload).toContain('Use the revised requirement')
  response.reply.block({ type: 'text', text: 'Revised root answer' })
  response.reply.finish()
  const boundary = await test.wait('steer-boundary')
  expect(boundary.inputIds).toEqual([second.message.id])
  await test.wait('turn-complete')
  const replies = [
    ...new Map(test.nativeInputs.filter((state) => state.outcome).map((state) => [state.inputId, state])).values()
  ]
  expect(replies.map((state) => state.inputId)).toEqual(expect.arrayContaining([first.message.id, second.message.id]))
  const context = contexts.context(contexts.childArchive(test.sessionId, 'toolu_desktop')!.id)
  expect(context).toBeDefined()
  await expect.poll(() => JSON.stringify(savedChildView(context).messages)).toContain('Independent child answer')

  const rootBodies = test.events
    .filter((event) => event.type === 'message-projection')
    .flatMap((event) => event.projection.messages)
  expect(
    rootBodies.filter((message) =>
      message.parts.some((part) => part.type === 'text' && part.text === 'Independent child answer')
    )
  ).toHaveLength(0)
  expect(test.events.filter((event) => event.type === 'error')).toEqual([])
}, 30000)

// Finishing before the steer is consumed must produce one subsequent native turn, not a host resend.
it('accepts steer across native completion and closes the actual subprocess', async () => {
  const test = await desktop()
  const first = test.input('First')
  const connection = await test.connect()
  await connection.send(first)
  const request = await test.request()
  request.reply.block({ type: 'text', text: 'First answer' })
  request.reply.finish()
  await test.wait('turn-complete')
  const second = test.input('Next')
  bindNativeInput(test.sessionId, connection.contextId!, second.message)
  await expect(
    connection.threadInput!.steer!.submit({
      inputId: runtimeId(second.message.id),
      ...second
    })
  ).resolves.toMatchObject({ status: 'acknowledged' })
  const next = await test.request()
  next.reply.block({ type: 'text', text: 'Second answer' })
  next.reply.finish()
  await expect.poll(() => test.events.filter((event) => event.type === 'turn-complete').length).toBe(2)
  expect(test.events.filter((event) => event.type === 'run-started')).toEqual([
    expect.objectContaining({ inputIds: [second.message.id] })
  ])
  await connection.closeForEdit!()
  expect(test.children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true)
  expect(test.events.filter((event) => event.type === 'error')).toEqual([])
}, 30000)

// Backup and close must join blocked child observation before final persistence and retain saved history.
it.each(['backup', 'close'] as const)(
  'drains blocked background child output for %s and reopens history',
  async (mode) => {
    const test = await desktop()
    const input = test.input('Start background work')
    const connection = await test.connect()
    await connection.send(input)
    const request = await test.request()
    using refresh = vi.spyOn(ClaudeOwner.prototype, 'refresh')
    request.reply.block(spawnChild('toolu_background_desktop', true))
    request.reply.finish('tool_use')
    const requests = [await test.request(), await test.request()]
    const parent = requests.find((value) => JSON.stringify(value.body.messages).includes('tool_result'))!
    const child = requests.find((value) => value !== parent)!
    const opening = () => childTimeline(test.sessionId, 'toolu_background_desktop')?.snapshot().messages[0]
    await expect.poll(opening).toMatchObject({
      role: 'user',
      parts: [{ type: 'text', text: 'Child toolu_background_desktop' }]
    })
    const liveOpening = opening()
    expect(refresh).not.toHaveBeenCalled()
    parent.reply.block({ type: 'text', text: 'Parent done' })
    parent.reply.finish()
    await test.wait('turn-complete')
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered = false
    const accept = ThreadMessageProjection.prototype.accept
    const observer = vi.spyOn(ThreadMessageProjection.prototype, 'accept').mockImplementation(async function (
      this: ThreadMessageProjection,
      ...args
    ) {
      if (!entered && JSON.stringify(args).includes('Late child block two')) {
        entered = true
        await blocked
      }
      return accept.apply(this, args)
    })
    let drained = false
    const draining = connection.drainChildWrites!().then(() => {
      drained = true
    })
    let closed = false
    let closing: Promise<void> | undefined
    try {
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(drained).toBe(false)
      child.reply.block({ type: 'text', text: 'Late child block one' })
      child.reply.block({ type: 'text', text: 'Late child block two' })
      child.reply.finish()
      const notification = await test.request()
      notification.reply.block({ type: 'text', text: 'Child completion received' })
      notification.reply.finish()
      await expect.poll(() => entered).toBe(true)
      if (mode === 'close') {
        closing = Promise.resolve(connection.close()).then(() => {
          closed = true
        })
      }
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(drained).toBe(false)
      expect(closed).toBe(false)
    } finally {
      release()
      observer.mockRestore()
    }
    await Promise.all([closing, draining])
    if (mode === 'backup')
      expect(test.children.some((child) => child.exitCode === null && child.signalCode === null)).toBe(true)
    const context = contexts.context(contexts.childArchive(test.sessionId, 'toolu_background_desktop')!.id)
    await expect.poll(() => JSON.stringify(savedChildView(context).messages)).toContain('Late child block two')
    const childResponses = test.events
      .filter((event) => event.type === 'response-start')
      .filter((event) => event.messageId)
    expect(new Set(childResponses.map((event) => event.responseId)).size).toBe(1)
    expect(new Set(childResponses.map((event) => event.messageId)).size).toBe(1)
    if (mode === 'backup')
      expect(test.events.filter((event) => event.type === 'background-results').at(-1)).toMatchObject({
        result: { status: 'confirmed', value: [] }
      })
    const saved = savedChildView(contexts.context(context.id)).messages
    const replies = saved.filter((message) => message.role === 'assistant')
    expect(replies).toHaveLength(1)
    expect(replies[0].parts.filter((part) => part.type === 'text').map((part) => part.text)).toEqual([
      'Late child block one',
      'Late child block two'
    ])
    const changes = dbh.sqlite.prepare('SELECT total_changes() AS count').get()
    await new Promise((resolve) => setTimeout(resolve, 160))
    expect(dbh.sqlite.prepare('SELECT total_changes() AS count').get()).toEqual(changes)
    await connection.close()
    await test.connect()
    await expect.poll(() => Boolean(childTimeline(test.sessionId, 'toolu_background_desktop'))).toBe(true)
    const projection = childTimeline(test.sessionId, 'toolu_background_desktop')
    expect(projection!.snapshot().canSubmit).toBe(false)
    expect(projection!.snapshot().messages[0]).toEqual(liveOpening)
    expect(projection!.snapshot().messages).toEqual(saved)
  },
  30000
)

// A warm subprocess must keep its actual serving credential and sole Query ownership after handoff.
it('adopts a real warm process with its captured credential receipt', async () => {
  const test = await desktop()
  const input = test.input('Use the warm process')
  const context = prepareClaudeBranch(test.sessionId, test.configDir)
  const warm = await startup({
    options: {
      ...test.options,
      sessionId: context.nativeThreadId!,
      env: { ...test.options.env, CLAUDE_CONFIG_DIR: test.configDir }
    }
  })

  const child = test.children[0]
  const receipt = { attribution: 'explicit', id: 'serving-key', masked: 'test-***' }
  ports.consume.mockResolvedValue({
    warmQuery: warm,
    processDiagnostics: {
      reference: 'warm-process',
      exited: new Promise<void>((resolve) => child.once('exit', () => resolve()))
    },
    usageCapture: {
      owner: 'agent-sdk',
      providerId: 'native-test',
      credentialReceipt: receipt,
      source: null,
      frozenModels: []
    }
  })
  const connection = await test.connect()
  await connection.send(input)
  const response = await test.request()
  response.reply.block({ type: 'text', text: 'Warm response' })
  response.reply.finish()
  await test.wait('turn-complete')
  expect(connection.usageCapture).toMatchObject({ owner: 'agent-sdk', credentialReceipt: receipt })
  expect(test.children).toHaveLength(1)
  await connection.closeForEdit!()
  expect(child.exitCode !== null || child.signalCode !== null).toBe(true)
}, 30000)

// A failed cold attach must retry the saved child binding even when the root has no direct creation evidence.
it('restores nested children under their immediate parent after an attachment failure', async () => {
  const test = await desktop({
    agents: {
      probe: { description: 'Nested child', prompt: 'Run the requested child', tools: ['Agent'], model: 'inherit' }
    }
  })
  const connection = await test.connect()
  await connection.send(test.input('Nested children'))
  const root = await test.request()
  root.reply.block(spawnChild('toolu_outer'))
  root.reply.finish('tool_use')
  const child = await test.request()
  child.reply.block(spawnChild('toolu_inner'))
  child.reply.finish('tool_use')
  const grandchild = await test.request()
  grandchild.reply.block({ type: 'text', text: 'Grandchild answer' })
  grandchild.reply.finish()
  const childResult = await test.request()
  childResult.reply.block({ type: 'text', text: 'Child answer' })
  childResult.reply.finish()
  const rootResult = await test.request()
  rootResult.reply.block({ type: 'text', text: 'Root answer' })
  rootResult.reply.finish()
  await test.wait('turn-complete')
  const outer = contexts.context(contexts.childArchive(test.sessionId, 'toolu_outer')!.id)
  const inner = contexts.context(contexts.childArchive(test.sessionId, 'toolu_inner')!.id)
  expect(inner.parentContextId).toBe(outer.id)
  await expect.poll(() => JSON.stringify(savedChildView(inner).messages)).toContain('Grandchild answer')
  expect(
    savedChildView(outer).messages.flatMap((message) => message.parts.filter((part) => part.type === 'text'))
  ).not.toContainEqual(expect.objectContaining({ text: 'Grandchild answer' }))
  await connection.close()
  const saved = savedChildView(inner).messages
  let failed = false
  const originalAttach = ChildThreadProjection.prototype.attach
  const attach = vi
    .spyOn(ChildThreadProjection.prototype, 'attach')
    .mockImplementation(function (this: ChildThreadProjection) {
      if (!failed && this.context.id === inner.id) {
        failed = true
        return Promise.reject(new Error('Child attachment temporarily unavailable'))
      }
      return originalAttach.call(this)
    })
  try {
    await test.connect()
    await expect.poll(() => failed).toBe(true)
    expect(savedChildView(contexts.context(inner.id)).messages).toEqual(saved)
    expect(childTimeline(test.sessionId, 'toolu_inner')?.snapshot().messages).toEqual(saved)
    expect(contexts.children(outer.id).filter((context) => context.spawnToolCallId === 'toolu_inner')).toHaveLength(1)
  } finally {
    attach.mockRestore()
  }
}, 30000)

// Stopping one native task must not close the Query owner or interrupt a sibling's projection.
it('stops one background child while its sibling persists its answer', async () => {
  const test = await desktop()
  const connection = await test.connect()
  await connection.send(test.input('Two background children'))
  const root = await test.request()
  root.reply.block(spawnChild('toolu_stop', true))
  root.reply.block(spawnChild('toolu_keep', true))
  root.reply.finish('tool_use')
  const requests = [await test.request(), await test.request(), await test.request()]
  const parent = requests.find((request) => JSON.stringify(request.body.messages).includes('tool_result'))!
  const stopped = requests.find(
    (request) => request !== parent && JSON.stringify(request.body.messages).includes('Child toolu_stop')
  )!
  const kept = requests.find((request) => request !== parent && request !== stopped)!
  parent.reply.block({ type: 'text', text: 'Parent done' })
  parent.reply.finish()
  await test.wait('turn-complete')
  const { tasks } = await test.wait('background-tasks', (event) =>
    event.tasks.some((task) => task.toolCallId === 'toolu_stop')
  )
  const task = tasks.find((task) => task.toolCallId === 'toolu_stop')!
  expect(await connection.stopTask!(task.id)).toBe(true)
  await stopped.reply.closed
  kept.reply.block({ type: 'text', text: 'Sibling survived' })
  kept.reply.finish()
  const context = contexts.context(contexts.childArchive(test.sessionId, 'toolu_keep')!.id)
  await expect.poll(() => JSON.stringify(savedChildView(context).messages)).toContain('Sibling survived')
  expect(test.events.filter((event) => event.type === 'error')).toEqual([])
}, 30000)

// A native reset must select a fresh context without losing the old saved root identity.
it('binds repeated native resets after Main captures a prewarm branch head, retaining earlier contexts', async () => {
  const test = await desktop()
  const connection = await test.connect(undefined, messages.captureHead(test.sessionId))
  await connection.send(test.input('Before clear'))
  const first = await test.request()
  first.reply.block({ type: 'text', text: 'Original answer' })
  first.reply.finish()
  await test.wait('turn-complete')
  const original = test.events.find((event) => event.type === 'message-projection')!
  if (original.type !== 'message-projection') throw new Error('Missing initial context')
  const context = contexts.context(original.projection.contextId)
  await connection.send(test.input('/clear'))
  await expect.poll(() => test.events.filter((event) => event.type === 'turn-complete').length).toBe(2)
  await connection.send(test.input('After clear'))
  const next = await test.request()
  expect(JSON.stringify(next.body.messages)).not.toContain('Before clear')
  next.reply.block({ type: 'text', text: 'New answer' })
  next.reply.finish()
  await expect.poll(() => test.events.filter((event) => event.type === 'turn-complete').length).toBe(3)
  const latest = test.events.findLast((event) => event.type === 'message-projection')!
  if (latest.type !== 'message-projection') throw new Error('Missing new context')
  expect(latest.projection.contextId).not.toBe(context.id)
  expect(contexts.context(context.id).nativeThreadId).toBe(context.nativeThreadId)
  expect(contexts.context(latest.projection.contextId).nativeThreadId).not.toBe(context.nativeThreadId)
  await connection.send(test.input('/clear'))
  await expect.poll(() => test.events.filter((event) => event.type === 'turn-complete').length).toBe(4)
  await connection.send(test.input('After second clear'))
  const last = await test.request()
  expect(JSON.stringify(last.body.messages)).not.toContain('After clear')
  last.reply.block({ type: 'text', text: 'Second new answer' })
  last.reply.finish()
  await expect.poll(() => test.events.filter((event) => event.type === 'turn-complete').length).toBe(5)
  expect(
    sessionContexts(test.sessionId)
      .map((value) => value.nativeThreadId)
      .filter((id) => id !== null)
  ).toHaveLength(3)
  expect(test.events.filter((event) => event.type === 'error')).toEqual([])
}, 60000)

it.each(['managed', 'external', 'failure', 'history'])(
  'dispatches real %s image bytes through the native owner',
  async (kind) => {
    const test = await desktop()
    // Keep the injected encoder failure from reusing a previously cached success.
    const background = kind === 'failure' ? '#654321' : '#123456'
    const bytes = await sharp({ create: { width: 1000, height: 4, channels: 3, background } })
      .png()
      .toBuffer()
    MockApplicationUtils.setService('FileManager', {
      getPhysicalPath: vi.fn().mockResolvedValue(undefined),
      getById: vi.fn().mockResolvedValue({ ext: 'png' }),
      read: vi.fn().mockResolvedValue({ content: bytes.toString('base64'), mime: 'image/png' })
    })
    const input = {
      message: messages.saveMessage({
        sessionId: test.sessionId,
        message: {
          role: 'user',
          status: 'success',
          data: {
            parts: [
              { type: 'text', text: 'Describe this image' },
              kind === 'managed'
                ? {
                    type: 'file',
                    url: '',
                    mediaType: 'image/png',
                    filename: 'strip.png',
                    providerMetadata: { cherry: { fileEntryId: 'entry-1' } }
                  }
                : {
                    type: 'file',
                    url: `data:image/png;base64,${bytes.toString('base64')}`,
                    mediaType: 'application/octet-stream',
                    filename: 'strip.png'
                  }
            ]
          }
        }
      })
    }
    const current = kind === 'history' ? test.input('Describe the earlier image') : input
    const command =
      kind === 'history'
        ? { ...current, context: await readSessionHistory(test.sessionId, current.message.id) }
        : current
    const connection = await test.connect()
    const extend =
      kind === 'failure'
        ? vi.spyOn(sharp.prototype, 'extend').mockImplementationOnce(() => {
            throw new Error('encoder failed')
          })
        : undefined
    try {
      await connection.send(command)
    } finally {
      extend?.mockRestore()
    }
    const request = await test.request()
    const image = request.body.messages
      .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
      .find((part) => part.type === 'image')
    expect(image?.source.type).toBe('base64')
    if (!image || image.source.type !== 'base64') throw new Error('Missing inline image')
    expect(image.source.media_type).toBe('image/png')
    const sent = Buffer.from(image.source.data, 'base64')
    expect(await sharp(sent).metadata()).toMatchObject({ width: 1000, height: kind === 'failure' ? 4 : 15 })
    if (kind === 'failure') {
      expect(sent).toEqual(bytes)
      expect(JSON.stringify(request.body.messages)).not.toContain('could not read')
    }
    request.reply.block({ type: 'text', text: 'Image received' })
    request.reply.finish()
    await test.wait('turn-complete')
  },
  30000
)

// Switching input ownership to the package must retain native images and tool-readable attachment paths.
it('submits native image blocks and local document paths through the common owner', async () => {
  const test = await desktop({ mcpServers: { 'assistant-files': createSdkMcpServer({ name: 'assistant-files' }) } })
  const attachment = `${test.options.cwd}/details.txt`
  await writeFile(attachment, 'Local attachment')
  const fileEntryId = randomUUID()
  const managedPath = path.join(test.directory, `${fileEntryId}.txt`)
  await writeFile(managedPath, 'Managed attachment')
  MockApplicationUtils.setService('FileManager', { getPhysicalPath: () => managedPath })
  const image = (
    await sharp({ create: { width: 20, height: 20, channels: 3, background: '#123456' } })
      .png()
      .toBuffer()
  ).toString('base64')
  const input = {
    message: messages.saveMessage({
      sessionId: test.sessionId,
      message: {
        role: 'user',
        status: 'success',
        data: {
          parts: [
            {
              type: 'text',
              text: 'Inspect these attachments',
              providerMetadata: {
                cherry: {
                  composer: {
                    version: 1,
                    tokens: [{ id: 'file:report', kind: 'file', label: 'report.txt', index: 0, textOffset: 0 }]
                  }
                }
              }
            },
            {
              type: 'file',
              filename: 'report.txt',
              mediaType: 'text/plain',
              url: '',
              providerMetadata: { cherry: { fileEntryId, fileTokenSourceId: 'report' } }
            },
            { type: 'file', mediaType: 'image/png', url: `data:image/png;base64,${image}` },
            { type: 'file', mediaType: 'text/plain', filename: 'details.txt', url: pathToFileURL(attachment).href }
          ]
        }
      }
    })
  }
  const connection = await test.connect()
  await connection.send(input)
  const request = await test.request()
  const content = request.body.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
  const sentText = content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n')
  expect(sentText).toContain(path.resolve(attachment))
  expect(content).toContainEqual(
    expect.objectContaining({
      type: 'image',
      source: expect.objectContaining({ type: 'base64', media_type: 'image/png', data: image })
    })
  )
  expect(sentText).toContain('Inspect these attachments')
  expect(sentText).toContain(`"report.txt" (handle: ${createAssistantFileAttachmentHandle(fileEntryId)})`)
  request.reply.block({ type: 'text', text: 'Attachments received' })
  request.reply.finish()
  await test.wait('turn-complete')
  const saved = dbh.db.select().from(sessionMessagesTable).where(eq(sessionMessagesTable.id, input.message.id)).get()
  expect(saved).toMatchObject({ inputContextId: expect.any(String), nativeInputId: null })
  expect(test.nativeInputs.some((state) => state.inputId === input.message.id && state.outcome === 'completed')).toBe(
    true
  )
}, 30000)

it.each(['rejected', 'unsupported', 'unknown'] as const)(
  'retains only uncertain Claude input bindings after %s',
  async (status) => {
    const test = await desktop()
    const connection = await test.connect()
    const user = test.input('not accepted')
    const handle = (connection as unknown as { handle: ClaudeThreadHandle }).handle
    vi.spyOn(handle.claude.input!.followUp!, 'submit').mockResolvedValue({
      status,
      inputId: runtimeId(user.message.id),
      error: { operation: 'submit', code: 'fixture', message: status }
    })
    await expect(connection.send(user)).rejects.toThrow(status)
    if (status === 'unknown') {
      expect(messages.inputBinding(test.sessionId, user.message.id)?.contextId).toBeDefined()
      expect(() => messages.deleteSessionMessage(test.sessionId, user.message.id)).toThrow('native input binding')
    } else {
      expect(messages.inputBinding(test.sessionId, user.message.id)).toBeUndefined()
      messages.updateSessionMessage(test.sessionId, user.message.id, {
        data: { parts: [{ type: 'text', text: 'corrected' }] }
      })
      messages.deleteSessionMessage(test.sessionId, user.message.id)
      expect(() => messages.getSessionMessage(test.sessionId, user.message.id)).toThrow()
    }
  },
  30000
)

// Editing the first user turn reserves a new native identity, without creating an archive to resume.
it('creates a reserved empty Claude branch and reopens it after its first answer', async () => {
  const test = await desktop()
  const original = prepareClaudeBranch(test.sessionId, test.configDir)
  contexts.activateContext(original.id, original.nativeThreadId!, { supersedeSession: false })
  const edited = test.input('Edited first request')
  const nativeId = randomUUID()
  dbh.db.transaction((tx) => {
    const reserved = reserveClaudeBranchTx(tx, test.sessionId, edited.message.id, nativeId)
    messages.stampMessageContextTx(tx, test.sessionId, [edited.message.id], reserved.id)
  })
  const request = await ports.build()
  ports.build.mockImplementation(async (_sessionId: string, resume?: string | null) => ({
    ...request,
    options: { ...request.options, resume: resume ?? undefined }
  }))
  const connection = await test.connect(nativeId, edited.message.id)
  await connection.send(edited)
  const response = await test.request()
  response.reply.block({ type: 'text', text: 'Edited branch answer' })
  response.reply.finish()
  await test.wait('turn-complete')
  await connection.closeForEdit!()
  expect(messages.getLastRuntimeResumeToken(test.sessionId, edited.message.id)).toBe(nativeId)
  const selected = prepareClaudeBranch(test.sessionId, test.configDir)
  expect(selected).toMatchObject({ nativeThreadId: nativeId, status: 'active' })
  expect(contexts.context(original.id).nativeThreadId).toBe(original.nativeThreadId)
  test.events.length = 0
  const reopened = await test.connect(nativeId, edited.message.id)
  await reopened.send(test.input('Continue edited branch'))
  const continuation = await test.request()
  expect(JSON.stringify(continuation.body.messages)).toContain('Edited branch answer')
  continuation.reply.block({ type: 'text', text: 'Restored edited branch' })
  continuation.reply.finish()
  await test.wait('turn-complete')
}, 30000)

it.each(['missing archive', 'invalid token', 'missing binding'])(
  'rebuilds Claude context from the selected product history after %s',
  async (failure) => {
    const test = await desktop()
    const token = failure === 'invalid token' ? 'invalid-session-id' : randomUUID()
    const previous = test.input('Remember the blue notebook')
    const original = prepareClaudeBranch(test.sessionId, test.configDir, token, previous.message.id)
    if (failure === 'missing archive') contexts.activateContext(original.id, token, { supersedeSession: false })
    if (failure === 'missing binding') dbh.db.transaction((tx) => contexts.detachBranchTx(tx, original.id))
    const answer = messages.saveMessage({
      sessionId: test.sessionId,
      contextId: original.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Notebook saved' }] } }
    })
    const request = await ports.build()
    ports.build.mockImplementation(async (_sessionId: string, resume?: string | null) => ({
      ...request,
      options: { ...request.options, resume: resume ?? undefined }
    }))
    const next = test.input('What should you remember?')
    if (failure === 'missing archive') {
      dbh.db.transaction((tx) => {
        messages.bindInputContextTx(tx, test.sessionId, next.message.id, original.id)
        tx.update(sessionMessagesTable)
          .set({ nativeInputId: 'stale-input' })
          .where(eq(sessionMessagesTable.id, next.message.id))
          .run()
      })
    }
    const connection = await test.connect(undefined, answer.id)
    expect(connection.contextId).not.toBe(original.id)
    await connection.send({
      ...next,
      context: await readSessionHistory(test.sessionId, next.message.id, connection.contextId)
    })
    const response = await test.request()
    expect(JSON.stringify(response.body.messages)).toContain('Remember the blue notebook')
    expect(JSON.stringify(response.body.messages)).toContain('Notebook saved')
    response.reply.block({ type: 'text', text: 'Context recovered' })
    response.reply.finish()
    await test.wait('turn-complete')
    expect(messages.inputBinding(test.sessionId, next.message.id)).toMatchObject({ contextId: connection.contextId })
    expect(messages.inputBinding(test.sessionId, next.message.id)?.nativeInputId).not.toBe('stale-input')
    await connection.closeForEdit!()
    const reopened = await test.connect(undefined, answer.id)
    expect(reopened.contextId).toBe(connection.contextId)
    const followup = test.input('Continue again')
    expect(await readSessionHistory(test.sessionId, followup.message.id, reopened.contextId)).toBeUndefined()
  },
  30000
)

it('reuses the original Claude archive with a stale hint or missing product binding', async () => {
  const test = await desktop()
  const first = await test.connect()
  await first.send(test.input('Remember the blue notebook'))
  const response = await test.request()
  response.reply.block({ type: 'text', text: 'Notebook saved' })
  response.reply.finish()
  await test.wait('turn-complete')
  await first.closeForEdit!()
  const original = contexts.context(first.contextId!)
  const answer = messages.saveMessage({
    sessionId: test.sessionId,
    contextId: original.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Notebook saved' }] } }
  })
  const reopened = await test.connect('stale-token', answer.id)
  expect(reopened.contextId).toBe(original.id)
  await reopened.closeForEdit!()
  dbh.db.transaction((tx) => contexts.detachBranchTx(tx, original.id))

  const restored = await test.connect('stale-token', answer.id)
  expect(restored.contextId).not.toBe(original.id)
  expect(contexts.context(restored.contextId!).nativeThreadId).not.toBe(original.nativeThreadId)
  const next = test.input('What should you remember?')
  const history = await readSessionHistory(test.sessionId, next.message.id, restored.contextId)
  expect(history).toBeDefined()
  test.events.length = 0
  await restored.send({ ...next, context: history })
  const continuation = await test.request()
  expect(JSON.stringify(continuation.body.messages)).toContain('Remember the blue notebook')
  continuation.reply.block({ type: 'text', text: 'Context kept' })
  continuation.reply.finish()
  await test.wait('turn-complete')
}, 30000)

// A slow desktop observer must settle from a recovered baseline after the bounded feed folds its result.
it('recovers current content and one terminal result after observer overflow, then accepts another input', async () => {
  const test = await desktop()
  const observed: { feed?: ClaudeFeed } = {}
  const publish = ClaudeFeed.prototype.publish
  const feedSpy = vi.spyOn(ClaudeFeed.prototype, 'publish').mockImplementation(function (
    this: ClaudeFeed,
    events,
    native,
    ...rest
  ) {
    if (native?.some((entry) => entry.source === 'live' && entry.message.type === 'assistant')) observed.feed = this
    return publish.call(this, events, native, ...rest)
  })
  const observe = ClaudeFeed.prototype.observe
  const paused = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let held = false
  const spy = vi
    .spyOn(ClaudeFeed.prototype, 'observe')
    .mockImplementation(function (this: ClaudeFeed, sink, needsRecovery) {
      return observe.call(
        this,
        async (batch) => {
          if (
            needsRecovery &&
            !held &&
            batch.events.some((event) => event.type === 'message.reconcile' && event.message.role === 'assistant')
          ) {
            held = true
            paused.resolve()
            await resume.promise
          }
          await sink(batch)
        },
        needsRecovery
      )
    })
  try {
    const connection = await test.connect()
    const first = test.input('Produce many blocks')
    await connection.send(first)
    const request = await test.request()
    request.reply.block({ type: 'text', text: 'First block' })
    await paused.promise
    for (let index = 0; index < 130; index++) request.reply.block({ type: 'text', text: `Block ${index}. ` })
    request.reply.block({ type: 'text', text: 'Final recovered answer' })
    request.reply.finish()
    await expect
      .poll(
        () => test.nativeInputs.some((input) => input.inputId === first.message.id && input.outcome === 'completed'),
        { timeout: 15000 }
      )
      .toBe(true)
    // More lifecycle updates can arrive after the result while this observer is still blocked.
    for (let index = 0; index < 101; index++)
      observed.feed!.publish([{ type: 'activity.changed', activity: { state: 'idle' } }])
    resume.resolve()
    await test.wait('turn-complete')
    const projections = test.events.flatMap((event) => (event.type === 'message-projection' ? [event.projection] : []))
    expect(
      projections.some((view) =>
        view.messages.some(
          (message) =>
            view.live.includes(message.id) &&
            message.parts.some((part) => part.type === 'text' && part.text.includes('Final recovered answer'))
        )
      )
    ).toBe(true)
    expect(test.events.filter((event) => event.type === 'turn-complete')).toHaveLength(1)
    test.events.length = 0
    await connection.send(test.input('Next input'))
    const next = await test.request()
    next.reply.block({ type: 'text', text: 'Next answer' })
    next.reply.finish()
    await test.wait('turn-complete')
    expect(test.events.filter((event) => event.type === 'turn-complete')).toHaveLength(1)
  } finally {
    resume.resolve()
    spy.mockRestore()
    feedSpy.mockRestore()
  }
}, 60000)

it.each(['unmappable child', 'root compaction'] as const)(
  'continues the current service reply after %s',
  async (scenario) => {
    const wire = wireProcess()
    const test = await desktop()
    const build = ports.build.getMockImplementation()!
    ports.build.mockImplementation(async () => ({
      ...(await build()),
      contextWindow: { model: 'test', tokens: 100000 }
    }))
    MockApplicationUtils.setService('ClaudeCodeProcessManager', {
      spawn: (_options: SpawnOptions, diagnostics: ClaudeCodeProcessDiagnostics) => {
        diagnostics.exited = new Promise<void>((resolve) => wire.process.once('exit', () => resolve()))
        return wire.process
      }
    })
    cleanups.push(async () => wire.exit())
    const agentId = randomUUID()
    const modelId = 'native-test::claude-sonnet-4-6'
    dbh.db.insert(userProviderTable).values({ providerId: 'native-test', name: 'Test', orderKey: 'a0' }).run()
    dbh.db
      .insert(userModelTable)
      .values({
        id: modelId,
        providerId: 'native-test',
        modelId: 'claude-sonnet-4-6',
        name: 'Model',
        capabilities: [],
        supportsStreaming: true,
        orderKey: 'a0'
      })
      .run()
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'claude-code', name: 'Agent', instructions: '', model: modelId, orderKey: 'a0' })
      .run()
    dbh.db.update(agentSessionTable).set({ agentId }).where(eq(agentSessionTable.id, test.sessionId)).run()
    BaseService.resetInstances()
    runtimeDriverRegistry.clearForTest()
    let nativeHandle: ClaudeThreadHandle | undefined
    runtimeDriverRegistry.register({
      type: 'claude-code',
      validateSession: () => {},
      connect: async (input) => {
        const connection = await test.connect(undefined, undefined, false, input)
        nativeHandle = (connection as unknown as { handle: ClaudeThreadHandle }).handle
        vi.spyOn(connection, 'reconcile').mockResolvedValue('current')
        const events = connection.events
        Object.defineProperty(connection, 'events', {
          value: (async function* () {
            for await (const event of events) {
              test.events.push(event)
              yield event
            }
          })()
        })
        return connection
      }
    })
    const service = new AgentSessionRuntimeService()
    MockApplicationUtils.setService('AgentSessionRuntimeService', service)
    MockApplicationUtils.setService('AiStreamManager', {
      getInteractionWindow: () => undefined,
      startRuntimeTurn: () => {},
      broadcastTopicError: () => {},
      drainRuntimeReply: async () => {},
      abort: () => {}
    })
    cleanups.push(async () => {
      await service.closeSession(test.sessionId)
      runtimeDriverRegistry.clearForTest()
      BaseService.resetInstances()
    })
    const user = test.input('Continue after interruption').message
    const reply = messages.saveMessage({
      sessionId: test.sessionId,
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const handle = service.beginTurn({
      sessionId: test.sessionId,
      topicId: `agent-session:${test.sessionId}`,
      agentId,
      agentType: 'claude-code',
      modelId,
      assistantMessageId: reply.id,
      userMessage: user,
      headless: true
    })
    const source = service.openTurnStream({
      sessionId: test.sessionId,
      turnId: handle.turnId,
      signal: handle.abortController.signal
    })
    if (source.kind !== 'messages') throw new Error('Expected message stream')
    let current = ''
    const reading = pipeMessageStream(
      source,
      handle.abortController.signal,
      { id: reply.id, role: 'assistant' },
      (message) => {
        current = JSON.stringify(message.parts)
      },
      () => {},
      () => {}
    )
    await expect.poll(() => wire.inputs.length).toBe(1)
    const sessionId = sessionContexts(test.sessionId).find((context) => context.nativeThreadId)!.nativeThreadId!
    const inputId = wire.inputs[0].uuid!
    const text = (value: string) => ({ type: 'text' as const, text: value, citations: null })
    const baseline = assistantMessage(
      sessionId,
      [text('Earlier root content'), { type: 'tool_use', id: 'toolu_root', name: 'Agent', input: {} }],
      { user_message_uuid: inputId }
    )
    wire.send(baseline)
    await test.wait('message-projection', (event) =>
      JSON.stringify(event.projection.messages).includes('Earlier root content')
    )
    const readArchive = vi.spyOn(nativeHandle!.claude, 'archive')
    if (scenario === 'unmappable child') {
      wire.send(
        assistantMessage(sessionId, [text('Unmappable child content')], {
          parent_tool_use_id: 'toolu_missing',
          user_message_uuid: inputId
        })
      )
    } else {
      wire.send({
        type: 'stream_event',
        uuid: randomUUID(),
        session_id: sessionId,
        parent_tool_use_id: null,
        event: { type: 'message_start', message: { ...baseline.message, content: [] } }
      })
      await test.wait('context-usage', (event) => event.result.status === 'confirmed')
      const beforeBoundary = test.events.length
      wire.send({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: randomUUID(),
        session_id: sessionId,
        compact_metadata: { trigger: 'manual', pre_tokens: 1 }
      })
      await test.wait(
        'context-usage',
        (event) => event.result.status === 'unknown' && event.result.error.code === 'compacted'
      )
      await expect
        .poll(() =>
          test.events
            .slice(beforeBoundary)
            .some(
              (event) =>
                event.type === 'message-projection' &&
                JSON.stringify(event.projection.messages).includes('Earlier root content')
            )
        )
        .toBe(true)
    }
    const continuation = assistantMessage(sessionId, [text('Main continues')], { user_message_uuid: inputId })
    wire.send(continuation)
    const projected = await test.wait('message-projection', (event) =>
      event.projection.messages.some(
        (message) =>
          event.projection.live.includes(message.id) &&
          message.parts.some((part) => part.type === 'text' && part.text === 'Main continues')
      )
    )
    expect(projected.projection.live).toContain(continuation.uuid)
    await expect.poll(() => current).toContain('Main continues')
    if (scenario === 'root compaction') expect(readArchive.mock.calls).toEqual([])
    expect(service.isSessionBusy(test.sessionId)).toBe(true)
    if (scenario === 'unmappable child')
      wire.send(assistantMessage(sessionId, [text('Main finishes')], { user_message_uuid: inputId }))
    wire.send({
      type: 'result',
      subtype: 'success',
      uuid: randomUUID(),
      session_id: sessionId,
      user_message_uuid: inputId,
      duration_ms: 1,
      duration_api_ms: 1,
      is_error: false,
      num_turns: 1,
      result: '',
      stop_reason: 'end_turn',
      total_cost_usd: 0,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        output_tokens_details: { thinking_tokens: 0 },
        fallback_credit: null,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        iterations: [],
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: 'standard',
        inference_geo: 'us',
        speed: 'standard'
      },
      modelUsage: {},
      permission_denials: []
    })
    const result = await reading
    expect(result.threw).toBeUndefined()
    if (!result.finalMessage) throw new Error('Missing final message')
    expect(JSON.stringify(result.finalMessage.parts)).toContain('Main continues')
    if (scenario === 'unmappable child') {
      const texts = result.finalMessage.parts.filter((part) => part.type === 'text').map((part) => part.text)
      expect(texts.indexOf('Main continues')).toBeLessThan(texts.indexOf('Main finishes'))
      expect(texts).toContain('Main finishes')
    }
    for (const listener of handle.listeners)
      await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
    const rows = dbh.db
      .select()
      .from(sessionMessagesTable)
      .where(eq(sessionMessagesTable.sessionId, test.sessionId))
      .all()
      .filter((row) => row.role === 'assistant')
    expect(rows.filter((row) => JSON.stringify(row).includes('Main continues'))).toHaveLength(1)
    expect(JSON.stringify(test.events.filter((event) => event.type === 'message-projection'))).not.toContain(
      'Unmappable child content'
    )
    expect(test.events.filter((event) => event.type === 'error')).toEqual([])
  },
  30000
)

// Committed sources use bare UUIDs; historical content cannot satisfy the current turn's salvage threshold.
it.each(['current-answer', 'history-only', 'user-only', 'pending-background-result'])(
  'salvages only current assistant output after native JSON truncation (%s)',
  async (source) => {
    const historyOnly = source === 'history-only'
    const pendingBackgroundResult = source === 'pending-background-result'
    const wire = wireProcess()
    const test = await desktop({ spawnClaudeCodeProcess: () => wire.process })
    const connection = await test.connect()
    const context = sessionContexts(test.sessionId).find((context) => context.nativeThreadId)!
    if (historyOnly) {
      await connection.send(test.input('Previous input'))
      await expect.poll(() => wire.inputs.length).toBe(1)
      wire.send(
        assistantMessage(
          context.nativeThreadId!,
          [{ type: 'text', text: 'Historical answer'.repeat(60), citations: null }],
          { user_message_uuid: wire.inputs[0].uuid }
        )
      )
      wire.send({
        type: 'result',
        subtype: 'success',
        uuid: randomUUID(),
        session_id: context.nativeThreadId!,
        user_message_uuid: wire.inputs[0].uuid,
        duration_ms: 1,
        duration_api_ms: 1,
        is_error: false,
        num_turns: 1,
        result: '',
        stop_reason: 'end_turn',
        total_cost_usd: 0,
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          output_tokens_details: { thinking_tokens: 0 },
          fallback_credit: null,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
          iterations: [],
          server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
          service_tier: 'standard',
          inference_geo: 'us',
          speed: 'standard'
        },
        modelUsage: {},
        permission_denials: []
      })
      await test.wait('turn-complete')
      test.events.length = 0
    }
    await connection.send(test.input(source === 'user-only' ? 'Current user prompt'.repeat(60) : 'Current input'))
    await expect.poll(() => wire.inputs.length).toBe(historyOnly ? 2 : 1)
    const current = assistantMessage(
      context.nativeThreadId!,
      [
        {
          type: 'text',
          text:
            source === 'current-answer' || pendingBackgroundResult
              ? 'Current answer'.repeat(60)
              : 'Short current answer',
          citations: null
        }
      ],
      { user_message_uuid: wire.inputs.at(-1)!.uuid }
    )
    if (source === 'user-only') {
      const user = { ...wire.inputs.at(-1)!, session_id: context.nativeThreadId!, parent_tool_use_id: null }
      wire.send(user)
      await test.wait('message-projection', (event) => event.projection.live.includes(user.uuid!))
    }
    wire.send(current)
    await test.wait('message-projection', (event) => event.projection.live.includes(current.uuid))
    if (pendingBackgroundResult) {
      wire.send({
        type: 'system',
        subtype: 'background_tasks_changed',
        uuid: randomUUID(),
        session_id: context.nativeThreadId!,
        tasks: [{ task_id: 'child', run_id: 'run-1', task_type: 'local_agent', description: 'work' }]
      })
      await test.wait('background-tasks', (event) => event.tasks.some((task) => task.id === 'child'))
    }
    const archiveDir = path.join(
      test.configDir,
      'projects',
      (await realpath(test.options.cwd)).replace(/[^a-zA-Z0-9]/g, '-')
    )
    await mkdir(archiveDir, { recursive: true })
    await writeFile(
      path.join(archiveDir, `${context.nativeThreadId}.jsonl`),
      [...wire.inputs, current]
        .map((entry, index, entries) =>
          JSON.stringify({
            ...entry,
            isSidechain: false,
            sessionId: context.nativeThreadId,
            cwd: test.options.cwd,
            parentUuid: entries[index - 1]?.uuid ?? null,
            timestamp: new Date().toISOString()
          })
        )
        .join('\n') + '\n'
    )
    wire.fail(new SyntaxError('Unexpected end of JSON input'))
    await expect
      .poll(() => test.events.some((event) => event.type === 'turn-complete' || event.type === 'error'), {
        timeout: 15000
      })
      .toBe(true)
    if (source !== 'current-answer') expect(test.events.filter((event) => event.type === 'error')).toHaveLength(1)
    else expect(test.events.filter((event) => event.type === 'error')).toEqual([])
    expect(test.events.filter((event) => event.type === 'turn-complete')).toHaveLength(
      source === 'current-answer' ? 1 : 0
    )
    const reported = mockMainLoggerService.error.mock.calls
      .map((call) => call[1])
      .find((entry) => entry?.operation === 'agent.claude.prompt')
    expect(reported).toMatchObject({
      failure: { runtime: 'claude-code', outcome: source === 'current-answer' ? 'recovered' : 'failed' }
    })
    wire.exit()
  },
  30000
)

it('maps native SDK usage to product token totals once per response', async () => {
  const wire = wireProcess()
  const test = await desktop({ spawnClaudeCodeProcess: () => wire.process })
  const connection = await test.connect()
  await connection.send(test.input('Report usage'))
  await expect.poll(() => wire.inputs.length).toBe(1)
  const context = sessionContexts(test.sessionId).find((context) => context.nativeThreadId)!
  const assistant = assistantMessage(context.nativeThreadId!, [{ type: 'text', text: 'Done', citations: null }])
  assistant.message.usage = {
    ...assistant.message.usage,
    input_tokens: 13,
    cache_read_input_tokens: 19,
    cache_creation_input_tokens: 17,
    output_tokens: 23
  }
  wire.send(assistant)
  wire.send({
    type: 'stream_event',
    uuid: randomUUID(),
    session_id: context.nativeThreadId!,
    parent_tool_use_id: null,
    event: { type: 'message_stop' }
  })
  await test.wait('usage')
  wire.send(assistant)
  wire.exit()
  await connection.close()
  expect(test.events.filter((event) => event.type === 'usage')).toMatchObject([
    {
      invocation: {
        requestId: `claude-agent:${assistant.message.id}`,
        responseId: assistant.message.id,
        model: assistant.message.model,
        usage: {
          inputTokens: 49,
          outputTokens: 23,
          totalTokens: 72,
          noCacheTokens: 13,
          cacheReadTokens: 19,
          cacheWriteTokens: 17
        }
      }
    }
  ])
})

it.each([
  { subtype: 'error_during_execution', message: 'Native failure', eligible: true },
  { subtype: 'error_max_turns', message: 'Limit reached', eligible: false },
  { subtype: 'error_during_execution', message: 'insufficient balance', eligible: false }
] as const)(
  'publishes and classifies a failed first result: $message',
  async ({ subtype, message: errorMessage, eligible }) => {
    const wire = wireProcess()
    const test = await desktop({ spawnClaudeCodeProcess: () => wire.process })
    const connection = await test.connect()
    const context = sessionContexts(test.sessionId).find((context) => context.nativeThreadId)!
    await connection.send(test.input('First input fails'))
    await expect.poll(() => wire.inputs.length).toBe(1)
    wire.send({
      type: 'result',
      subtype,
      uuid: randomUUID(),
      session_id: context.nativeThreadId!,
      user_message_uuid: wire.inputs[0].uuid,
      duration_ms: 1,
      duration_api_ms: 1,
      is_error: true,
      num_turns: 1,
      stop_reason: null,
      total_cost_usd: 0,
      errors: [errorMessage],
      modelUsage: {},
      permission_denials: [],
      usage: {
        input_tokens: 1,
        output_tokens: 0,
        output_tokens_details: { thinking_tokens: 0 },
        fallback_credit: null,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        iterations: [],
        server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
        service_tier: 'standard',
        inference_geo: 'us',
        speed: 'standard'
      }
    })
    await expect
      .poll(() => test.events.find((event) => event.type === 'error'))
      .toMatchObject({
        error: { message: errorMessage, reportingHandled: true }
      })
    const resume = test.events.findIndex(
      (event) => event.type === 'resume-token' && event.token === context.nativeThreadId
    )
    expect(resume).toBeGreaterThanOrEqual(0)
    expect(resume).toBeLessThan(test.events.findIndex((event) => event.type === 'error'))
    expect(test.events.some((event) => event.type === 'turn-complete')).toBe(false)
    const records = mockMainLoggerService.error.mock.calls
      .map((call) => call[1])
      .filter((entry) => entry?.operation === 'agent.claude.prompt' && !entry.reportingHandled)
    expect(records).toHaveLength(1)
    expect(getSentryLogContext({ ...records[0], level: 'error' }) !== undefined).toBe(eligible)
    wire.exit()
  }
)

// Catches a mid-turn mode switch that only reaches the next turn: the real SDK subprocess would run
// (or refuse) the turn's next tool call under the mode the user just left.
it.each([
  { from: 'bypassPermissions', to: 'default', runs: false },
  { from: 'default', to: 'bypassPermissions', runs: true }
] as const)(
  'applies a $from → $to switch to the running turn',
  async ({ from, to, runs }) => {
    const modelId = 'native-test::claude-sonnet-4-6'
    const { permissionMode, allowDangerouslySkipPermissions } = createClaudeCodeQueryOptions({
      modelId,
      settings: { permissionMode: from }
    })
    const test = await desktop({ permissionMode, allowDangerouslySkipPermissions, tools: ['Bash'] })
    const agentId = randomUUID()
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'claude-code', name: 'Agent', instructions: '', orderKey: 'a0' })
      .run()
    const agent = agentService.getAgent(agentId)!
    const snapshot = await createClaudeAgentToolPolicySnapshot({
      ...agent,
      configuration: { ...agent.configuration, permission_mode: from }
    })
    const refresh = snapshot.update
    vi.spyOn(snapshot, 'update').mockImplementation(async (nextAgent) => {
      expect(snapshot.getPermissionMode()).toBe(to)
      await refresh(nextAgent)
    })
    const built = await ports.build()
    built.settings.toolPolicySnapshot = snapshot
    built.connectionConfig.live.toolPolicy.permissionMode = from
    const connection = await test.connect(undefined, undefined, true, { sessionId: test.sessionId, agentId, modelId })
    await connection.send(test.input('Write the marker'))
    const first = await test.request()

    const { live } = built.connectionConfig
    ports.derive.mockResolvedValueOnce({
      ok: true,
      config: { ...built.connectionConfig, live: { ...live, toolPolicy: { ...live.toolPolicy, permissionMode: to } } }
    })
    expect(await connection.reconcile({ modelId })).toBe('patched')
    expect(snapshot.getPermissionMode()).toBe(to)
    first.reply.block({
      type: 'tool_use',
      id: 'toolu_marker',
      name: 'Bash',
      input: { command: `node -e "require('fs').writeFileSync('marker.txt', 'x')"`, description: 'Write marker' }
    })
    first.reply.finish('tool_use')
    const second = await test.request()
    second.reply.block({ type: 'text', text: 'Done' })
    second.reply.finish()
    await test.wait('turn-complete')
    expect(existsSync(path.join(test.options.cwd, 'marker.txt'))).toBe(runs)
  },
  30000
)

it('interrupts an active native request before retiring its owner and permits a new connection', async () => {
  const test = await desktop()
  const connection = await test.connect()
  await connection.send(test.input('Start a response that will be stopped'))
  const request = await test.request()
  request.reply.block({ type: 'text', text: 'Content before stop' })
  await expect.poll(() => JSON.stringify(test.events)).toContain('Content before stop')

  await connection.interrupt!()
  await expect
    .poll(() => test.events.some((event) => event.type === 'error' || event.type === 'turn-complete'))
    .toBe(true)
  await connection.close()
  expect(test.children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true)
  expect(JSON.stringify(test.events)).toContain('Content before stop')

  test.events.length = 0
  const next = await test.connect()
  await next.send(test.input('Continue after stopping'))
  const resumed = await test.request()
  resumed.reply.block({ type: 'text', text: 'New response after stop' })
  resumed.reply.finish()
  await test.wait('turn-complete')
  expect(JSON.stringify(test.events)).toContain('New response after stop')
}, 30000)

it.each(['unanswered', 'rejected'] as const)(
  'retires the native process when interrupt is %s',
  async (failure) => {
    const test = await desktop()
    const connection = await test.connect()
    const handle = (connection as unknown as { handle: ClaudeThreadHandle }).handle
    vi.spyOn(handle, 'interrupt').mockImplementation(() =>
      failure === 'unanswered'
        ? new Promise(() => {})
        : Promise.resolve({
            status: 'unknown',
            error: { operation: 'interrupt', code: 'native-error', message: 'No receipt' }
          })
    )
    await connection.send(test.input('Wait for cancellation'))
    await test.request()
    await connection.interrupt!()
    expect(test.children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true)
    await connection.close()
  },
  15000
)
