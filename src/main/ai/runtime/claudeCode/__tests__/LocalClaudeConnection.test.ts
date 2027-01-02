import { randomUUID } from 'node:crypto'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainPreferenceServiceUtils } from '@test-mocks/main/PreferenceService'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { runtimeId, type RuntimeCommandInvocation } from '@cherrystudio/agent-runtime'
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
import type { LocalAgentConfiguration } from '@shared/ai/localAgent'

import { resolveLocalLaunch } from '../../../agentSession/localContext'
import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import type { AgentRuntimeEvent } from '../../types'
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
    env?: Record<string, string>
  }
) {
  const workspaceId = randomUUID()
  const sessionId = randomUUID()
  const agentId = randomUUID()
  const cwd = `/tmp/local-claude-test-${workspaceId}`
  db.db
    .insert(agentWorkspaceTable)
    .values({ id: workspaceId, name: 'Work', type: 'user', path: cwd, orderKey: 'a0' })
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
    env: options?.env ?? {},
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
  MockApplicationUtils.setService('ClaudeCodeProcessManager', { spawn: vi.fn() })

  let observationSink: ClaudeObservationSink | undefined
  const observationSinks: ClaudeObservationSink[] = []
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
        observationSinks.push(sink)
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
      for (const sink of observationSinks) {
        await sink({
          events: [{ type: 'closed', reason: 'shutdown' }],
          native: [],
          retracted: []
        })
      }
      return { status: 'confirmed', value: undefined }
    },
    create: async (config) => {
      createdConfig = config
      return { status: 'confirmed', value: handle }
    },
    open: async ({ id }) => ({
      status: 'confirmed',
      value: {
        ...handle,
        claude: { ...handle.claude, sessionId: id }
      }
    })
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
  const localRuntime = agentProviderService.createRuntimeTx(db.db, { name: 'Claude', settings: config })
  const runtime = agentProviderService.setAgentBindingTx(db.db, agentId, {
    runtimeId: localRuntime.id,
    enabled: config.enabled,
    nativeModel: config.nativeModel
  })
  const launch = localLaunch(runtime, runtime.providerId)
  const connection = new LocalClaudeConnection(
    { sessionId, agentId, modelId: 'runtime:agent', headless, localTarget: launch.target },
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
    const localRuntime = agentProviderService.createRuntimeTx(db.db, {
      name: 'Claude',
      settings: {
        presetId: 'claude',
        enabled: true,
        args: [],
        env: {},
        nativeModel: 'agent-default-sonnet'
      }
    })
    agentProviderService.setAgentBindingTx(db.db, agentId, {
      runtimeId: localRuntime.id,
      enabled: true,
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
    agentProviderService.setAgentBindingTx(db.db, agentId, { nativeModel: 'other-agent-default' })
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

  it('re-delivers unchanged identity after a Claude session context replacement (/clear)', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { application } = await import('@application')
    const { agentDataDirectoryPath } = await import('@main/ai/agents/agentDataDirectory')
    const builtinAgentPlugins = await import('@main/services/plugins/builtinAgentPlugins')

    const agentsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'claude-identity-'))
    const { connection, sessionId, agentId, submitFollowUp, emitObservation } = await startLocalClaude()
    const agentDir = agentDataDirectoryPath(agentsRoot, agentId)
    await fs.mkdir(path.join(agentDir, 'memory'), { recursive: true })
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Claude persistent fact')
    vi.spyOn(builtinAgentPlugins, 'isPluginToolEnabled').mockReturnValue(true)
    const originalGetPath = vi.mocked(application.getPath).getMockImplementation()
    vi.mocked(application.getPath).mockImplementation((key, ...rest) =>
      key === 'feature.agents.data' ? agentsRoot : (originalGetPath?.(key, ...rest) ?? agentsRoot)
    )

    try {
      const m1 = agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first' }] } }
      })
      await connection.send({ message: m1 })
      expect(submitFollowUp).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(submitFollowUp.mock.calls[0])).toContain('Claude persistent fact')

      const m2 = agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'second' }] } }
      })
      await connection.send({ message: m2 })
      expect(submitFollowUp).toHaveBeenCalledTimes(2)
      expect(JSON.stringify(submitFollowUp.mock.calls[1])).not.toContain('Claude persistent fact')

      // Simulate native Claude session replacement (e.g., `/clear`).
      await emitObservation({
        controls: [{ type: 'session', sessionId: 'claude-native-cleared' }]
      })

      const m3 = agentSessionMessageService.saveMessage({
        sessionId,
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'after clear' }] } }
      })
      await connection.send({ message: m3 })
      expect(submitFollowUp).toHaveBeenCalledTimes(3)
      expect(JSON.stringify(submitFollowUp.mock.calls[2])).toContain('Claude persistent fact')
    } finally {
      await fs.rm(agentsRoot, { recursive: true, force: true })
    }
  })

  it('gates turnSignal on active turn state across send(), interrupt(), and control failure', async () => {
    let capturedTurnSignal: (() => AbortSignal) | undefined
    const { MockApplicationUtils: appMocks } = await import('@test-mocks/main/application')
    appMocks.setService('ApiGatewayService', {
      issueSessionMcpGateway: vi.fn(async (input: { turnSignal?: () => AbortSignal }) => {
        capturedTurnSignal = input.turnSignal
        return undefined
      })
    })

    const { connection, sessionId, emitObservation } = await startLocalClaude()
    expect(capturedTurnSignal).toBeDefined()

    // Idle before first turn -> aborted.
    expect(capturedTurnSignal!().aborted).toBe(true)

    const m1 = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'turn 1' }] } }
    })
    await connection.send({ message: m1 })
    const turn1Signal = capturedTurnSignal!()
    expect(turn1Signal.aborted).toBe(false)

    // interrupt() aborts the active signal and keeps turnSignal aborted while idle.
    await connection.interrupt()
    expect(turn1Signal.aborted).toBe(true)
    expect(capturedTurnSignal!().aborted).toBe(true)

    // Next send() allocates a fresh unaborted signal.
    const m2 = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'turn 2' }] } }
    })
    await connection.send({ message: m2 })
    const turn2Signal = capturedTurnSignal!()
    expect(turn2Signal.aborted).toBe(false)

    // Terminal failure aborts turn2Signal and keeps turnSignal aborted while idle.
    await emitObservation({
      controls: [
        {
          type: 'result',
          sessionId: 'claude-native-1',
          terminal: true,
          failure: { subtype: 'error_during_execution', errors: ['boom'] }
        } as any
      ]
    })
    expect(turn2Signal.aborted).toBe(true)
    expect(capturedTurnSignal!().aborted).toBe(true)
  })

  it('renews turnSignal when an autonomous continuation starts after a terminal foreground turn', async () => {
    const { SessionMcpGateway } = await import('@main/ai/mcp/gateway/SessionMcpGateway')
    let capturedTurnSignal: (() => AbortSignal) | undefined
    const { MockApplicationUtils: appMocks } = await import('@test-mocks/main/application')
    appMocks.setService('ApiGatewayService', {
      issueSessionMcpGateway: vi.fn(async (input: { turnSignal?: () => AbortSignal }) => {
        capturedTurnSignal = input.turnSignal
        return undefined
      })
    })

    const { connection, sessionId, emitObservation } = await startLocalClaude()
    const m1 = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'start background job' }] } }
    })
    await connection.send({ message: m1 })
    const foregroundSignal = capturedTurnSignal!()
    expect(foregroundSignal.aborted).toBe(false)

    await emitObservation({
      controls: [{ type: 'result', sessionId: 'claude-native-1', terminal: true } as any]
    })
    expect(foregroundSignal.aborted).toBe(true)

    await emitObservation({
      controls: [{ type: 'autonomous-turn-state', state: 'started' } as any]
    })
    const autonomousSignal = capturedTurnSignal!()
    expect(autonomousSignal.aborted).toBe(false)

    const gateway = new SessionMcpGateway({
      leaseId: 'lease-autonomous',
      sessionId,
      agentId: 'agent-autonomous',
      headless: false,
      signal: new AbortController().signal,
      turnSignal: capturedTurnSignal,
      permissionMode: () => 'bypassPermissions',
      disabledTools: () => [],
      interaction: () => ({ currentTurn: 'interactive', userResponse: 'stream' }),
      providers: [
        {
          id: 'builtin',
          listTools: async () => [
            {
              canonicalKey: 'knowledge/kb_search',
              wirePrefix: 'knowledge',
              rawToolName: 'kb_search',
              target: { kind: 'skills' as const },
              tool: { name: 'kb_search', description: 'Search', inputSchema: { type: 'object', properties: {} } },
              providerId: 'builtin'
            }
          ],
          callTool: async () => ({ content: [{ type: 'text', text: 'provider ran' }] })
        }
      ]
    })
    try {
      const initRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-autonomous', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream'
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } }
          })
        })
      )
      const mcpSessionId = initRes.headers.get('mcp-session-id')!
      await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-autonomous', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-session-id': mcpSessionId
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
        })
      )
      const callRes = await gateway.handleRequest(
        new Request('http://127.0.0.1/v1/internal/mcp/lease-autonomous', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-session-id': mcpSessionId
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'knowledge__kb_search', arguments: {} }
          })
        })
      )
      const callText = await callRes.text()
      expect(callText).toContain('provider ran')
      expect(callText).not.toContain('Turn completed')
    } finally {
      await gateway.dispose()
    }
  })

  it('keeps turnSignal coherent across pending background results, send submission window, interrupt+steer, and closed events', async () => {
    let capturedTurnSignal: (() => AbortSignal) | undefined
    const { MockApplicationUtils: appMocks } = await import('@test-mocks/main/application')
    appMocks.setService('ApiGatewayService', {
      issueSessionMcpGateway: vi.fn(async (input: { turnSignal?: () => AbortSignal }) => {
        capturedTurnSignal = input.turnSignal
        return undefined
      })
    })

    const { connection, sessionId, submitFollowUp, emitObservation } = await startLocalClaude()
    const deferredSubmit = Promise.withResolvers<any>()
    submitFollowUp.mockReturnValueOnce(deferredSubmit.promise)

    // 1. In-flight send() submission window must expose an unaborted turnSignal immediately.
    const m1 = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'in-flight' }] } }
    })
    const sendPromise = connection.send({ message: m1 })
    await vi.waitFor(() => expect(submitFollowUp).toHaveBeenCalledTimes(1))
    expect(capturedTurnSignal!().aborted).toBe(false)
    deferredSubmit.resolve({ status: 'acknowledged', inputId: 'in-1', facts: ['accepted'] })
    await sendPromise
    expect(capturedTurnSignal!().aborted).toBe(false)

    // 2. Pending background results keep turnSignal alive past foreground result until cleared.
    await emitObservation({
      controls: [{ type: 'background-results', result: { status: 'confirmed', value: [{ id: 'bg-1' }] } } as any]
    })
    await emitObservation({
      controls: [{ type: 'result', sessionId: 'claude-native-1', terminal: true } as any]
    })
    expect(capturedTurnSignal!().aborted).toBe(false)
    await emitObservation({
      controls: [{ type: 'background-results', result: { status: 'confirmed', value: [] } } as any]
    })
    expect(capturedTurnSignal!().aborted).toBe(true)

    // 3. After interrupt(), steer.submit() renews turnSignal even before result arrives.
    await emitObservation({ controls: [{ type: 'autonomous-turn-state', state: 'started' } as any] })
    const preInterrupt = capturedTurnSignal!()
    expect(preInterrupt.aborted).toBe(false)
    await connection.interrupt()
    expect(preInterrupt.aborted).toBe(true)
    const steerHandle = (connection as unknown as { handle?: { claude: { input?: { steer?: { submit: any } } } } })
      .handle?.claude.input
    expect(steerHandle).toBeDefined()
    steerHandle!.steer = {
      submit: vi.fn().mockResolvedValue({ status: 'acknowledged', inputId: 'steer-1', facts: ['accepted'] })
    }
    const mSteer = agentSessionMessageService.saveMessage({
      sessionId,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'steer!' }] } }
    })
    const steerOutcome = await connection.threadInput!.steer!.submit({
      inputId: runtimeId('steer-1'),
      message: mSteer
    })
    expect(steerOutcome.status).toBe('acknowledged')
    expect(capturedTurnSignal!().aborted).toBe(false)

    // 4. Native closed event aborts the in-flight signal.
    await emitObservation({ controls: [{ type: 'autonomous-turn-state', state: 'started' } as any] })
    const beforeClose = capturedTurnSignal!()
    expect(beforeClose.aborted).toBe(false)
    await emitObservation({ events: [{ type: 'closed', reason: 'crash' } as any] })
    expect(beforeClose.aborted).toBe(true)
    expect(capturedTurnSignal!().aborted).toBe(true)
  })

  it('maps effective ENABLE_TOOL_SEARCH=false to on-demand and auto/unset to native-ts', async () => {
    const capturedTiers: Array<string | undefined> = []
    const { MockApplicationUtils: appMocks } = await import('@test-mocks/main/application')
    appMocks.setService('ApiGatewayService', {
      issueSessionMcpGateway: vi.fn(async (input: { capabilityTier?: string }) => {
        capturedTiers.push(input.capabilityTier)
        return undefined
      })
    })

    const cases: Array<{ env?: Record<string, string>; expected: string }> = [
      { env: undefined, expected: 'native-ts' },
      { env: { ENABLE_TOOL_SEARCH: 'false' }, expected: 'on-demand' },
      { env: { Enable_Tool_Search: 'FALSE' }, expected: 'on-demand' },
      { env: { ENABLE_TOOL_SEARCH: 'auto:5' }, expected: 'native-ts' },
      { env: { ENABLE_TOOL_SEARCH: '' }, expected: 'native-ts' },
      { env: { ENABLE_TOOL_SEARCH: 'off' }, expected: 'native-ts' }
    ]
    for (const testCase of cases) {
      const started = await startLocalClaude(undefined, false, testCase.env ? { env: testCase.env } : undefined)
      await started.connection.close()
    }

    expect(capturedTiers).toEqual(cases.map((testCase) => testCase.expected))
  })
})
