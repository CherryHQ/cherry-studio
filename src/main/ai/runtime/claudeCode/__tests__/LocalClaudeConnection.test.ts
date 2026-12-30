import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import type { RuntimeCommandInvocation } from '@cherrystudio/agent-runtime'
import type {
  ClaudeObservation,
  ClaudeObservationSink,
  ClaudeThreadHandle
} from '@cherrystudio/agent-runtime-claude-code'
import type * as ClaudeRuntimeModule from '@cherrystudio/agent-runtime-claude-code'
import { createClaudeCodeRuntime } from '@cherrystudio/agent-runtime-claude-code'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentTaskRunTable } from '@data/db/schemas/agentTaskRun'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable } from '@data/db/schemas/job'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { agentSessionService } from '@data/services/AgentSessionService'
import { TASK_RUN_RESULT_JSON_SCHEMA } from '@main/ai/agents/taskRunResult'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { t } from '@main/i18n'
import { executeCommand } from '@main/utils/processRunner'
import type * as ProcessRunnerModule from '@main/utils/processRunner'
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'

import { resolveLocalLaunch } from '../../../agentSession/localContext'
import { acquireLocalAgentBrowserLease, LOCAL_AGENT_AUTOMATION_SERVER_NAME } from '../../../mcp/localAgentBrowserBridge'
import type * as BrowserBridgeModule from '../../../mcp/localAgentBrowserBridge'
import { acquireLocalAgentCapabilityLeases } from '../../../mcp/localAgentCapabilityBridge'
import type * as CapabilityBridgeModule from '../../../mcp/localAgentCapabilityBridge'
import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import type { AgentRuntimeEvent, LocalRuntimeConnectInput } from '../../types'
import { LocalClaudeConnection } from '../LocalClaudeConnection'
import type * as ClaudeLaunchModule from '../localClaudeLaunch'
import { resolveClaudeLaunch } from '../localClaudeLaunch'

vi.mock('@cherrystudio/agent-runtime-claude-code', async (load) => ({
  ...(await load<typeof ClaudeRuntimeModule>()),
  createClaudeCodeRuntime: vi.fn()
}))

vi.mock('../localClaudeLaunch', async (load) => ({
  ...(await load<typeof ClaudeLaunchModule>()),
  resolveClaudeLaunch: vi.fn()
}))

vi.mock('../../../mcp/localAgentBrowserBridge', async (load) => ({
  ...(await load<typeof BrowserBridgeModule>()),
  acquireLocalAgentBrowserLease: vi.fn()
}))

vi.mock('../../../mcp/localAgentCapabilityBridge', async (load) => ({
  ...(await load<typeof CapabilityBridgeModule>()),
  acquireLocalAgentCapabilityLeases: vi.fn(async () => ({ leases: [], dispose: async () => {} }))
}))

vi.mock('@main/utils/processRunner', async (load) => ({
  ...(await load<typeof ProcessRunnerModule>()),
  executeCommand: vi.fn()
}))

const db = setupTestDatabase()
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  MockMainPreferenceServiceUtils.resetMocks()
  MockApplicationUtils.resetServices()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

function linkTaskRunSession(sessionId: string, agentId: string): void {
  const taskId = randomUUID()
  db.db
    .insert(jobScheduleTable)
    .values({
      id: taskId,
      type: 'agent.task',
      name: `Task ${taskId}`,
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: {},
      catchUpPolicy: { kind: 'skip-missed' }
    })
    .run()
  db.db
    .insert(agentTaskRunTable)
    .values({
      taskId,
      agentId,
      trigger: 'schedule',
      status: 'running',
      scheduledAt: Date.now(),
      runSessionId: sessionId
    })
    .run()
}

async function startLocalClaude(
  nativeModel = 'cherryin:anthropic/claude-haiku-4.5',
  headless = false,
  options?: {
    sessionType?: 'conversation' | 'background'
    linkedToTaskRun?: boolean
    gatewayBound?: boolean
    systemWorkspace?: boolean
    systemPrompt?: LocalRuntimeConnectInput['systemPrompt']
  }
) {
  const workspaceId = randomUUID()
  const sessionId = randomUUID()
  const agentId = randomUUID()
  const cwd = options?.systemWorkspace
    ? application.getPath('feature.agents.system_workspaces', workspaceId)
    : `/tmp/local-claude-test-${workspaceId}`
  db.db
    .insert(agentWorkspaceTable)
    .values({
      id: workspaceId,
      name: 'Work',
      type: options?.systemWorkspace ? 'system' : 'user',
      path: cwd,
      orderKey: 'a0'
    })
    .run()
  db.db
    .insert(agentSessionTable)
    .values({
      id: sessionId,
      type: options?.sessionType ?? 'conversation',
      workspaceId,
      name: 'Claude',
      orderKey: 'a0'
    })
    .run()

  vi.mocked(resolveClaudeLaunch).mockResolvedValue({
    installation: { componentId: 'claude', path: '/usr/local/bin/claude', source: 'system' },
    cwd,
    args: ['--verbose'],
    env: {},
    ...(options?.gatewayBound
      ? {
          modelBinding: {
            model: 'cherry-gateway:claude-haiku-4.5',
            env: {},
            args: [],
            files: {},
            dispose: async () => {}
          }
        }
      : {})
  })
  vi.mocked(acquireLocalAgentBrowserLease).mockResolvedValue(undefined)
  MockApplicationUtils.setService('ClaudeCodeProcessManager', { spawn: vi.fn() })

  let observationSink: ClaudeObservationSink | undefined
  let createdConfig: any
  const submitFollowUp = vi.fn(
    async ({ inputId }: { inputId: unknown; content: unknown }): Promise<any> => ({
      status: 'acknowledged',
      inputId,
      facts: ['dispatch-started']
    })
  )
  const handle: ClaudeThreadHandle = {
    thread: { id: 'thread-1' as any, backendId: 'backend-1' as any },
    claude: {
      sessionId: 'claude-native-1',
      state: () => ({ active: false }),
      relation: () => undefined,
      openChild: vi.fn(),
      start: () => ({ status: 'confirmed', value: undefined }),
      supportedCommands: async () => ({ status: 'confirmed', value: [] }),
      executeCommand: async ({ inputId }: RuntimeCommandInvocation) => ({
        status: 'acknowledged',
        inputId,
        facts: ['dispatch-started']
      }),
      supportedModels: async () => ({
        status: 'confirmed',
        value: [{ value: nativeModel, displayName: nativeModel, description: '' }]
      }),
      setEffort: async () => ({ status: 'confirmed', value: undefined }),
      setPermissionMode: async () => ({ status: 'confirmed', value: undefined }),
      archive: async () => ({
        status: 'confirmed',
        value: { content: [], legacy: {}, retracted: [] }
      }),
      stopTask: async () => ({ status: 'confirmed', value: undefined }),
      input: {
        followUp: {
          persistence: 'volatile',
          submit: submitFollowUp
        }
      },
      observe: async (sink) => {
        observationSink = sink
        return {
          status: 'confirmed',
          value: {
            drain: async () => {},
            stop: async () => {}
          }
        }
      }
    }
  } as unknown as ClaudeThreadHandle

  vi.mocked(createClaudeCodeRuntime).mockReturnValue({
    lookupInput: vi.fn(),
    settled: async () => {},
    shutdown: async () => {
      await observationSink?.({
        events: [{ type: 'closed', reason: 'shutdown' }],
        native: [],
        retracted: []
      })
      return { status: 'confirmed', value: undefined }
    },
    create: async (config) => {
      createdConfig = config
      return { status: 'confirmed', value: handle }
    },
    open: async () => ({ status: 'confirmed', value: handle })
  } as unknown as ReturnType<typeof createClaudeCodeRuntime>)

  const config: LocalAgentConfiguration = {
    presetId: 'claude',
    enabled: true,
    args: [],
    env: {},
    nativeModel
  }
  db.db
    .insert(agentTable)
    .values({ id: agentId, type: 'local', name: 'Claude', instructions: '', orderKey: 'a0' })
    .run()
  if (options?.linkedToTaskRun) linkTaskRunSession(sessionId, agentId)
  const runtime = agentProviderService.setBindingTx(db.db, agentId, config)
  const launch = localLaunch(runtime, runtime.providerId)
  const connection = new LocalClaudeConnection(
    {
      sessionId,
      agentId,
      modelId: 'runtime:agent',
      headless,
      systemPrompt: options?.systemPrompt,
      localTarget: launch.target
    },
    launch.config
  )
  const events: AgentRuntimeEvent[] = []
  const drained = (async () => {
    for await (const event of connection.events) events.push(event)
  })()

  cleanups.push(async () => {
    await connection.close()
    await drained
  })

  await connection.start(cwd)

  return {
    connection,
    sessionId,
    agentId,
    events,
    createdConfig,
    submitFollowUp,
    emitObservation: (obs: Partial<ClaudeObservation>) =>
      observationSink!({
        events: [],
        native: [],
        retracted: [],
        ...obs
      })
  }
}

describe('LocalClaudeConnection', () => {
  function mockCapability(name: string) {
    const dispose = vi.fn(async () => {})
    vi.mocked(acquireLocalAgentCapabilityLeases).mockResolvedValueOnce({
      leases: [{ name, url: 'http://127.0.0.1:4100/tools', token: 'test', headers: {}, dispose }],
      dispose
    })
    return dispose
  }

  it.each([
    { version: '2.1.325', headless: false },
    { version: 'unknown', headless: true }
  ])(
    'keeps native Claude usable without automatic MCP tools on $version (headless=$headless)',
    async ({ version, headless }) => {
      const dispose = mockCapability('extensions')
      vi.mocked(executeCommand).mockResolvedValueOnce(version)
      const { createdConfig } = await startLocalClaude(
        'sonnet',
        headless,
        headless ? { sessionType: 'background', linkedToTaskRun: true } : {}
      )
      expect(createdConfig.mcpServers).toBeUndefined()
      expect(createdConfig.mcpServersDelivery).toBeUndefined()
      expect(dispose).toHaveBeenCalledOnce()
    }
  )

  it('delivers automatic tools at the minimum supported native Claude version', async () => {
    mockCapability('extensions')
    vi.mocked(executeCommand).mockResolvedValueOnce('2.1.326 (Claude Code)')
    const { createdConfig } = await startLocalClaude('sonnet')
    expect(createdConfig.mcpServers.extensions.url).toBe('http://127.0.0.1:4100/tools')
  })

  it('does not silently drop explicitly attached MCP servers on old Claude versions', async () => {
    mockCapability('cherry_github')
    vi.mocked(executeCommand).mockResolvedValueOnce('2.1.325')
    await expect(startLocalClaude('sonnet')).rejects.toThrow(
      t('local_agent.runtime_required', { runtime: 'Claude Code', version: '2.1.326' })
    )
  })

  it('keeps the shared Cherry skill mirror out of no-project sessions while retaining native user skills', async () => {
    const managed = await startLocalClaude(undefined, false, { systemWorkspace: true })
    const project = await startLocalClaude()
    const headless = await startLocalClaude(undefined, true, { systemWorkspace: true })

    expect(managed.createdConfig?.settingSources).toEqual(['user'])
    expect(project.createdConfig?.settingSources).toEqual(['user', 'project', 'local'])
    expect(headless.createdConfig?.settingSources).toEqual([])
  })

  it('keeps replacement instructions editable when Claude resumes the conversation', async () => {
    const { createdConfig } = await startLocalClaude(undefined, false, {
      systemPrompt: { mode: 'override', text: 'Reply as Cedar.' }
    })

    expect(createdConfig.systemPrompt).toEqual({ type: 'custom', prompt: 'Reply as Cedar.', snapshot: false })
  })

  it('settles a native local command as feedback without opening a reply', async () => {
    const { connection, sessionId, events, emitObservation } = await startLocalClaude()
    const head = agentSessionMessageService.captureHead(sessionId)
    const requestId = randomUUID()
    const submitted = connection.runSlashCommand('usage', '', requestId, head)
    await emitObservation({
      native: [
        {
          source: 'live',
          message: {
            type: 'result',
            subtype: 'success',
            uuid: randomUUID(),
            session_id: 'claude-native-1',
            user_message_uuid: requestId,
            local_command: 'usage',
            is_error: false,
            result: 'Usage details'
          } as any
        }
      ]
    })
    await expect(submitted).resolves.toEqual({ severity: 'info', title: 'Usage details' })
    expect(agentSessionMessageService.captureHead(sessionId)).toBe(head)
    expect(events.some(({ type }) => type === 'autonomous-turn-state')).toBe(false)
  })

  it('rejects a remembered detached skill path even when the user granted ordinary reads for the session', async () => {
    const { agentId, events, createdConfig } = await startLocalClaude()
    const signal = new AbortController().signal
    const read = (filePath: string) =>
      createdConfig.canUseTool('Read', { file_path: filePath }, { toolUseID: randomUUID(), signal })
    const nativeRead = read('.claude/skills/project/references/stock.md')
    const approval = await vi.waitFor(() => {
      const event = events.find((e) => e.type === 'tool-approval-request')
      if (!event) throw new Error('Waiting for project file approval')
      return event.request
    })
    toolApprovalRegistry.dispatch(approval.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'allow_session' }
    })
    await expect(nativeRead).resolves.toMatchObject({ behavior: 'allow' })
    const retired = application.getPath(
      'feature.agents.data',
      `${agentId}/skill-mounts/1234567890abcdef/claude-fdecba0987654321/skills/dispatch/references/stock.md`
    )
    await expect(read(retired)).resolves.toMatchObject({ behavior: 'deny' })
    await expect(read('notes.md')).resolves.toMatchObject({ behavior: 'allow' })
    expect(events.filter((e) => e.type === 'tool-approval-request')).toHaveLength(1)
  })

  it('emits unified decision options in canUseTool and caches session grants', async () => {
    const { events, createdConfig } = await startLocalClaude()
    const canUseTool = createdConfig.canUseTool
    const signal = new AbortController().signal

    const firstPrompt = canUseTool(
      'Bash',
      { command: 'ls' },
      {
        toolUseID: 'call-1',
        signal,
        suggestions: [
          { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'allow', destination: 'userSettings' }
        ]
      }
    )

    const approval = await vi.waitFor(() => {
      const found = events.find((e) => e.type === 'tool-approval-request' && e.request.toolCallId === 'call-1')
      if (found?.type !== 'tool-approval-request') throw new Error('Waiting for Bash approval')
      return found
    })
    expect(
      (approval.request.providerMetadata?.cherry as { approval?: { options?: unknown } })?.approval?.options
    ).toEqual([
      { optionId: 'allow', decision: 'accept', label: 'allow', name: 'Allow' },
      { optionId: 'allow_session', decision: 'acceptForSession', label: 'allow_session', name: 'Allow for session' },
      { optionId: 'deny', decision: 'decline', label: 'deny', name: 'Deny' }
    ])

    toolApprovalRegistry.dispatch(approval.request.approvalId, {
      approved: true,
      updatedInput: { localPermissionOption: 'allow_session' }
    })

    await expect(firstPrompt).resolves.toMatchObject({
      behavior: 'allow',
      updatedInput: { command: 'ls' },
      updatedPermissions: [{ destination: 'session' }]
    })

    // Second call for the same tool name skips prompting in the same session.
    await expect(canUseTool('Bash', { command: 'pwd' }, { toolUseID: 'call-2', signal })).resolves.toEqual({
      behavior: 'allow',
      updatedInput: { command: 'pwd' }
    })

    // Denying another tool returns deny behavior.
    const editPrompt = canUseTool('Write', { file_path: 'a.txt' }, { toolUseID: 'call-3', signal })
    const editApproval = await vi.waitFor(() => {
      const found = events.find((e) => e.type === 'tool-approval-request' && e.request.toolCallId === 'call-3')
      if (found?.type !== 'tool-approval-request') throw new Error('Waiting for Write approval')
      return found
    })
    expect(editApproval.request.providerMetadata?.cherry).toMatchObject({ approval: { acceptsDenialReason: true } })
    toolApprovalRegistry.dispatch(editApproval.request.approvalId, {
      approved: false,
      reason: 'User declined'
    })
    await expect(editPrompt).resolves.toEqual({ behavior: 'deny', message: 'User declined' })
  })

  it('reports native turn usage without treating the result as a context reading', async () => {
    const { events, emitObservation } = await startLocalClaude()

    await emitObservation({
      native: [
        {
          source: 'live',
          message: {
            type: 'result',
            subtype: 'success',
            uuid: 'msg-local-cmd',
            session_id: 'claude-native-1',
            local_command: true,
            usage: { input_tokens: 99, output_tokens: 1 },
            modelUsage: { 'cherryin:anthropic/claude-haiku-4.5': { contextWindow: 200_000 } }
          } as any
        },
        {
          source: 'live',
          message: {
            type: 'result',
            subtype: 'success',
            uuid: 'msg-real-turn',
            session_id: 'claude-native-1',
            is_error: false,
            result: 'ok',
            usage: {
              input_tokens: 3,
              cache_read_input_tokens: 1000,
              cache_creation_input_tokens: 200,
              output_tokens: 45
            },
            modelUsage: {
              'cherryin:anthropic/claude-haiku-4.5': { contextWindow: 200_000 }
            }
          } as any
        }
      ]
    })

    await vi.waitFor(() => expect(events.filter((e) => e.type === 'local-turn-usage')).toHaveLength(1))

    expect(events.filter((e) => e.type === 'local-turn-usage')).toEqual([
      {
        type: 'local-turn-usage',
        summary: expect.objectContaining({
          nativeSessionId: 'claude-native-1',
          model: 'cherryin:anthropic/claude-haiku-4.5',
          correlation: 'unknown',
          usage: {
            inputTokens: 1203,
            outputTokens: 45,
            totalTokens: 1248,
            noCacheTokens: 3,
            cacheReadTokens: 1000,
            cacheWriteTokens: 200
          }
        })
      }
    ])

    expect(events.filter((e) => e.type === 'context-usage')).toEqual([])
  })

  it('reports gateway correlation when the local Claude launch has a Cherry gateway model binding', async () => {
    const { events, emitObservation } = await startLocalClaude('cherryin:anthropic/claude-haiku-4.5', false, {
      gatewayBound: true
    })

    await emitObservation({
      native: [
        {
          source: 'live',
          message: {
            type: 'result',
            subtype: 'success',
            uuid: 'msg-gateway-turn',
            session_id: 'claude-native-gw',
            is_error: false,
            result: 'ok',
            usage: { input_tokens: 10, output_tokens: 5 }
          } as any
        }
      ]
    })

    await vi.waitFor(() => expect(events.filter((e) => e.type === 'local-turn-usage')).toHaveLength(1))
    expect(events.find((e) => e.type === 'local-turn-usage')).toMatchObject({
      type: 'local-turn-usage',
      summary: {
        nativeSessionId: 'claude-native-gw',
        correlation: 'gateway'
      }
    })
  })

  it('passes promptSuggestions based on preference and headless, reads suggestions, and reconciles toggles', async () => {
    MockMainPreferenceServiceUtils.setPreferenceValue('agent.input.suggestions.enabled', true)
    const interactive = await startLocalClaude(undefined, false)
    expect(interactive.createdConfig.promptSuggestions).toBe(true)
    expect(await interactive.connection.reconcile({ headless: false })).toBe('current')

    await interactive.emitObservation({
      native: [
        {
          source: 'live',
          message: {
            type: 'result',
            subtype: 'success',
            uuid: 'msg-suggest-result',
            session_id: 'claude-native-1',
            is_error: false,
            result: 'done',
            usage: { input_tokens: 1, output_tokens: 1 },
            modelUsage: {}
          } as any
        },
        {
          source: 'live',
          message: {
            type: 'prompt_suggestion',
            uuid: 'msg-suggest',
            session_id: 'claude-native-1',
            suggestion: 'run the tests'
          } as any
        }
      ]
    })
    await expect(interactive.connection.predictPrompt(new AbortController().signal)).resolves.toBe('run the tests')

    MockMainPreferenceServiceUtils.setPreferenceValue('agent.input.suggestions.enabled', false)
    expect(await interactive.connection.reconcile({ headless: false })).toBe('rebuild')

    const disabled = await startLocalClaude(undefined, false)
    expect(disabled.createdConfig.promptSuggestions).toBe(false)
    await expect(disabled.connection.predictPrompt(new AbortController().signal)).resolves.toBe('')

    const headless = await startLocalClaude(undefined, true)
    expect(headless.createdConfig.promptSuggestions).toBe(false)
    MockMainPreferenceServiceUtils.setPreferenceValue('agent.input.suggestions.enabled', true)
    expect(await headless.connection.reconcile({ headless: true })).toBe('current')
  })

  it('applies per-session localModel across start and resume and keeps reconcile valid after Agent default edits', async () => {
    const workspaceId = randomUUID()
    const sessionId = randomUUID()
    const agentId = randomUUID()
    const cwd = '/tmp/local-claude-session-model'
    db.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', type: 'user', path: cwd, orderKey: 'a0' })
      .run()
    db.db
      .insert(agentTable)
      .values({ id: agentId, type: 'local', name: 'Claude', instructions: '', orderKey: 'a0' })
      .run()
    agentProviderService.setBindingTx(db.db, agentId, {
      presetId: 'claude',
      enabled: true,
      args: [],
      env: {},
      nativeModel: 'agent-default-sonnet'
    })
    agentSessionService.createTx(
      db.db,
      sessionId,
      { agentId, name: 'Pinned Claude', workspace: { type: 'user', workspaceId } },
      'conversation',
      Date.now(),
      null,
      { kind: 'native', modelId: 'session-pinned-opus' }
    )

    vi.mocked(resolveClaudeLaunch).mockResolvedValue({
      installation: { componentId: 'claude', path: '/usr/local/bin/claude', source: 'system' },
      cwd,
      args: ['--verbose'],
      env: {}
    })
    vi.mocked(acquireLocalAgentBrowserLease).mockResolvedValue(undefined)
    MockApplicationUtils.setService('ClaudeCodeProcessManager', { spawn: vi.fn() })

    const createdModels: Array<string | undefined> = []
    const openedModels: Array<string | undefined> = []
    const sinks = new Set<ClaudeObservationSink>()
    const handle = {
      thread: { id: 'thread-1' as any, backendId: 'backend-1' as any },
      claude: {
        sessionId: 'claude-native-1',
        state: () => ({ active: false }),
        relation: () => undefined,
        openChild: vi.fn(),
        start: () => ({ status: 'confirmed', value: undefined }),
        supportedCommands: async () => ({ status: 'confirmed', value: [] }),
        executeCommand: vi.fn(),
        supportedModels: async () => ({
          status: 'confirmed',
          value: [{ value: 'session-pinned-opus', displayName: 'Session Opus', description: '' }]
        }),
        setEffort: async () => ({ status: 'confirmed', value: undefined }),
        setPermissionMode: async () => ({ status: 'confirmed', value: undefined }),
        archive: async () => ({ status: 'confirmed', value: { content: [], legacy: {}, retracted: [] } }),
        stopTask: async () => ({ status: 'confirmed', value: undefined }),
        input: { followUp: { persistence: 'volatile', submit: vi.fn() } },
        observe: async (sink: ClaudeObservationSink) => {
          sinks.add(sink)
          return { status: 'confirmed', value: { drain: async () => {}, stop: async () => {} } }
        }
      }
    } as unknown as ClaudeThreadHandle

    vi.mocked(createClaudeCodeRuntime).mockImplementation(
      ({ load }) =>
        ({
          lookupInput: vi.fn(),
          settled: async () => {},
          shutdown: async () => {
            for (const sink of sinks) {
              await sink({ events: [{ type: 'closed', reason: 'shutdown' }], native: [], retracted: [] })
            }
            return { status: 'confirmed', value: undefined }
          },
          create: async (config) => {
            createdModels.push(config.model)
            return { status: 'confirmed', value: handle }
          },
          open: async (thread) => {
            const config = await load?.(thread)
            openedModels.push(config?.model)
            return { status: 'confirmed', value: handle }
          }
        }) as unknown as ReturnType<typeof createClaudeCodeRuntime>
    )

    const drainConnection = (connection: LocalClaudeConnection) => {
      const drained = (async () => {
        const events: AgentRuntimeEvent[] = []
        for await (const event of connection.events) {
          events.push(event)
        }
        return events
      })()
      cleanups.push(async () => {
        await connection.close()
        await drained
      })
    }

    const launch1 = resolveLocalLaunch(sessionId, agentId)!
    const conn1 = new LocalClaudeConnection(
      { sessionId, agentId, modelId: 'runtime:agent', localTarget: launch1.target },
      launch1.config
    )
    drainConnection(conn1)
    await conn1.start(cwd)
    expect(createdModels).toEqual(['session-pinned-opus'])

    // Changing the Agent default must keep this pinned session reconciled and keep resume on its pinned model.
    agentProviderService.setBindingTx(db.db, agentId, { nativeModel: 'other-agent-default' })
    expect(await conn1.reconcile({})).toBe('current')
    const anchor = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first' }] } }
    })
    expect(conn1.claimLocalContext(anchor.id)).toBe(true)

    const launch2 = resolveLocalLaunch(sessionId, agentId)!
    const conn2 = new LocalClaudeConnection(
      { sessionId, agentId, modelId: 'runtime:agent', localTarget: launch2.target, resumeToken: 'claude-native-1' },
      launch2.config
    )
    drainConnection(conn2)
    await conn2.start(cwd)
    expect(openedModels).toEqual(['session-pinned-opus'])

    // Headless turns resolve against the Agent default rather than the interactive session override.
    const headlessLaunch = resolveLocalLaunch(sessionId, agentId, undefined, { headless: true })!
    const headlessConn = new LocalClaudeConnection(
      { sessionId, agentId, modelId: 'runtime:agent', localTarget: headlessLaunch.target, headless: true },
      headlessLaunch.config
    )
    drainConnection(headlessConn)
    await headlessConn.start(cwd)
    expect(createdModels[1]).toBe('other-agent-default')
    expect(await headlessConn.reconcile({ headless: true })).toBe('current')
    const headlessAnchor = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'headless' }] } }
    })
    expect(headlessConn.claimLocalContext(headlessAnchor.id)).toBe(true)
  })

  it('does not leave runActive stuck after a rejected send submission', async () => {
    const { connection, sessionId, events, submitFollowUp, emitObservation } = await startLocalClaude()
    submitFollowUp.mockResolvedValueOnce({
      status: 'rejected',
      inputId: 'rejected-1',
      error: { operation: 'submit', code: 'unavailable', message: 'Submission rejected' }
    })

    const turn = {
      message: agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'hello' }] } }
      })
    }
    await expect(connection.send(turn)).rejects.toThrow('Submission rejected')

    // Slash commands must remain available instead of permanently failing with "unavailable or busy"
    const head = agentSessionMessageService.captureHead(sessionId)
    const requestId = randomUUID()
    const command = connection.runSlashCommand('usage', '', requestId, head)
    await emitObservation({
      native: [
        {
          source: 'live',
          message: {
            type: 'result',
            subtype: 'success',
            uuid: randomUUID(),
            session_id: 'claude-native-1',
            user_message_uuid: requestId,
            local_command: 'usage',
            is_error: false,
            result: 'Usage details'
          } as any
        }
      ]
    })
    await expect(command).resolves.toEqual({ severity: 'info', title: 'Usage details' })

    // A subsequent input-boundary on an idle connection must classify as run-started, not steer-boundary
    await emitObservation({
      controls: [{ type: 'input-boundary', inputIds: ['next-msg'] }]
    })
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'run-started', inputIds: ['next-msg'] }))
    expect(events.some((e) => e.type === 'steer-boundary')).toBe(false)
  })

  it('blocks slash commands while send is in flight and recovers when overlapping sends throw', async () => {
    const { connection, sessionId, submitFollowUp, emitObservation } = await startLocalClaude()
    const firstDeferred = Promise.withResolvers<any>()
    const secondDeferred = Promise.withResolvers<any>()
    submitFollowUp.mockReturnValueOnce(firstDeferred.promise).mockReturnValueOnce(secondDeferred.promise)

    const makeTurn = (text: string) => ({
      message: agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
      })
    })

    const firstSend = connection.send(makeTurn('first'))
    await vi.waitFor(() => expect(submitFollowUp).toHaveBeenCalledTimes(1))

    // Concurrent slash command while send is awaiting submit must still be rejected as busy
    const head = agentSessionMessageService.captureHead(sessionId)
    await expect(connection.runSlashCommand('usage', '', randomUUID(), head)).rejects.toThrow(
      'Claude session is unavailable or busy'
    )

    const secondSend = connection.send(makeTurn('second'))
    await vi.waitFor(() => expect(submitFollowUp).toHaveBeenCalledTimes(2))

    firstDeferred.reject(new Error('first failed'))
    secondDeferred.reject(new Error('second failed'))
    await expect(firstSend).rejects.toThrow('first failed')
    await expect(secondSend).rejects.toThrow('second failed')

    // After all in-flight sends settle with errors, the connection is idle again
    const requestId = randomUUID()
    const command = connection.runSlashCommand('usage', '', requestId, head)
    await emitObservation({
      native: [
        {
          source: 'live',
          message: {
            type: 'result',
            subtype: 'success',
            uuid: randomUUID(),
            session_id: 'claude-native-1',
            user_message_uuid: requestId,
            local_command: 'usage',
            is_error: false,
            result: 'Recovered'
          } as any
        }
      ]
    })
    await expect(command).resolves.toEqual({ severity: 'info', title: 'Recovered' })
  })

  it('preserves active run state when a follow-up send fails during an active turn', async () => {
    const { connection, sessionId, events, submitFollowUp, emitObservation } = await startLocalClaude()

    await emitObservation({
      controls: [{ type: 'autonomous-turn-state', state: 'started' }]
    })

    submitFollowUp.mockResolvedValueOnce({
      status: 'rejected',
      inputId: 'steer-fail',
      error: { operation: 'submit', code: 'unavailable', message: 'Busy' }
    })

    const turn = {
      message: agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'follow-up' }] } }
      })
    }
    await expect(connection.send(turn)).rejects.toThrow('Busy')

    const head = agentSessionMessageService.captureHead(sessionId)
    await expect(connection.runSlashCommand('usage', '', randomUUID(), head)).rejects.toThrow(
      'Claude session is unavailable or busy'
    )

    await emitObservation({
      controls: [{ type: 'input-boundary', inputIds: ['steer-1'] }]
    })
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'steer-boundary', inputIds: ['steer-1'] }))
  })

  // AC6: local Claude task run sessions enforce the run result schema; conversations and unlinked sessions do not.
  it('sets outputFormat only on background sessions linked to an agent task run', async () => {
    const runSession = await startLocalClaude(undefined, true, { sessionType: 'background', linkedToTaskRun: true })
    expect(runSession.createdConfig.outputFormat).toEqual({
      type: 'json_schema',
      schema: TASK_RUN_RESULT_JSON_SCHEMA
    })

    const conversation = await startLocalClaude(undefined, true, {
      sessionType: 'conversation',
      linkedToTaskRun: true
    })
    expect(conversation.createdConfig.outputFormat).toBeUndefined()

    const unlinkedBackground = await startLocalClaude(undefined, true, {
      sessionType: 'background',
      linkedToTaskRun: false
    })
    expect(unlinkedBackground.createdConfig.outputFormat).toBeUndefined()
  })

  it('requests rebuild on reconcile when a background session becomes a task run session', async () => {
    const { connection, sessionId, agentId, createdConfig } = await startLocalClaude(undefined, true, {
      sessionType: 'background',
      linkedToTaskRun: false
    })
    expect(createdConfig.outputFormat).toBeUndefined()
    await expect(connection.reconcile({ headless: true })).resolves.toBe('current')

    linkTaskRunSession(sessionId, agentId)
    await expect(connection.reconcile({ headless: true })).resolves.toBe('rebuild')
  })

  it('passes custom local systemPrompt, claude-plugin mount, and merged MCP leases on start', async () => {
    const workspaceId = randomUUID()
    const sessionId = randomUUID()
    const agentId = randomUUID()
    const cwd = `/tmp/local-claude-custom-${workspaceId}`
    db.db
      .insert(agentWorkspaceTable)
      .values({ id: workspaceId, name: 'Work', type: 'user', path: cwd, orderKey: 'a0' })
      .run()
    db.db
      .insert(agentSessionTable)
      .values({ id: sessionId, type: 'conversation', workspaceId, name: 'Claude Custom', orderKey: 'a0' })
      .run()
    db.db
      .insert(agentTable)
      .values({
        id: agentId,
        type: 'local',
        name: 'Claude Custom',
        instructions: 'Always cite lines.',
        configuration: { local_profile: true },
        orderKey: 'a0'
      })
      .run()

    vi.mocked(resolveClaudeLaunch).mockResolvedValue({
      installation: { componentId: 'claude', path: '/usr/local/bin/claude', source: 'system' },
      cwd,
      args: ['--verbose'],
      env: {}
    })
    vi.mocked(executeCommand).mockResolvedValue('2.1.327 (Claude Code)\n')
    vi.mocked(acquireLocalAgentBrowserLease).mockResolvedValue({
      url: 'http://127.0.0.1:4100/browser',
      token: 'tok-browser',
      headers: { authorization: 'Bearer tok-browser' },
      dispose: async () => {}
    })
    vi.mocked(acquireLocalAgentCapabilityLeases).mockResolvedValue({
      leases: [
        {
          name: 'cherry_github',
          url: 'http://127.0.0.1:4100/github',
          token: 'tok-gh',
          headers: { authorization: 'Bearer tok-gh' },
          dispose: async () => {}
        }
      ],
      dispose: async () => {}
    })
    MockApplicationUtils.setService('ClaudeCodeProcessManager', { spawn: vi.fn() })

    let createdConfig: any
    let observationSink: ClaudeObservationSink | undefined
    const handle: ClaudeThreadHandle = {
      thread: { id: 'thread-custom' as any, backendId: 'backend-1' as any },
      claude: {
        sessionId: 'claude-native-custom',
        state: () => ({ active: false }),
        relation: () => undefined,
        openChild: vi.fn(),
        start: () => ({ status: 'confirmed', value: undefined }),
        supportedCommands: async () => ({ status: 'confirmed', value: [] }),
        supportedModels: async () => ({ status: 'confirmed', value: [] }),
        archive: async () => ({ status: 'confirmed', value: { content: [], legacy: {}, retracted: [] } }),
        observe: async (sink) => {
          observationSink = sink
          return { status: 'confirmed', value: { drain: async () => {}, stop: async () => {} } }
        }
      }
    } as unknown as ClaudeThreadHandle
    vi.mocked(createClaudeCodeRuntime).mockReturnValue({
      lookupInput: vi.fn(),
      settled: async () => {},
      shutdown: async () => {
        await observationSink?.({ events: [{ type: 'closed', reason: 'shutdown' }], native: [], retracted: [] })
        return { status: 'confirmed', value: undefined }
      },
      create: async (cfg) => {
        createdConfig = cfg
        return { status: 'confirmed', value: handle }
      },
      open: async () => ({ status: 'confirmed', value: handle })
    } as unknown as ReturnType<typeof createClaudeCodeRuntime>)

    const runtime = agentProviderService.setBindingTx(db.db, agentId, {
      presetId: 'claude',
      enabled: true,
      args: [],
      env: {}
    })
    const launch = localLaunch(runtime, runtime.providerId)
    const connection = new LocalClaudeConnection(
      {
        sessionId,
        agentId,
        modelId: 'runtime:agent',
        headless: false,
        localTarget: launch.target,
        systemPrompt: 'Always cite lines.',
        localSkillMount: { mode: 'claude-plugin', pluginPath: '/tmp/cherry-skill-plugin' }
      },
      launch.config
    )
    const drainedEvents: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) {
        drainedEvents.push(event)
      }
    })()
    cleanups.push(async () => {
      await connection.close()
      await drained
    })

    await connection.start(cwd)

    expect(createdConfig.systemPrompt).toEqual({
      type: 'preset',
      preset: 'claude_code',
      append: 'Always cite lines.',
      snapshot: false
    })
    expect(createdConfig.plugins).toEqual([{ type: 'local', path: '/tmp/cherry-skill-plugin' }])
    expect(createdConfig.mcpServers).toMatchObject({
      [LOCAL_AGENT_AUTOMATION_SERVER_NAME]: {
        type: 'http',
        url: 'http://127.0.0.1:4100/browser',
        headers: { authorization: 'Bearer tok-browser' }
      },
      cherry_github: {
        type: 'http',
        url: 'http://127.0.0.1:4100/github',
        headers: { authorization: 'Bearer tok-gh' }
      }
    })
  })
})
