import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'
import { CodexSession } from '@cherrystudio/agent-runtime-codex'
import type { ToolApprovalOption } from '@cherrystudio/agent-runtime/tools'
import { agentProviderTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { TASK_RUN_RESULT_JSON_SCHEMA } from '@main/ai/agents/taskRunResult'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { readCherryCallMeta } from '@shared/data/types/uiParts'

import { RootMessageProjection } from '../../../agentSession/RootMessageProjection'
import { localLaunch } from '../../__tests__/fixtures/localLaunch'
import { finalObservedParts } from '../../__tests__/observedParts'
import type { AgentRuntimeEvent, AgentRuntimeUserInput } from '../../types'
import { CodexSessionHost } from '../CodexSessionHost'

type CodexLaunchHost = Parameters<typeof CodexSession.launch>[2]

vi.mock('../../../agentSession/localContext', () => ({
  localContext: () => ({ id: 'local-context', runtimeKind: 'local', localProviderId: 'local-backend' }),
  localBindingMatches: () => true,
  computeLocalAgentProfileSignature: () => '',
  bindLocalContext: (id: string, nativeThreadId: string) => ({
    id,
    runtimeKind: 'local',
    localProviderId: 'local-backend',
    nativeThreadId
  })
}))

vi.mock('@application', async () => {
  const { mockApplicationFactory } = await import('@test-mocks/main/application')
  return mockApplicationFactory()
})

const resolveCodexLaunchMock = vi.hoisted(() =>
  vi.fn<() => Promise<Record<string, unknown>>>(async () => ({
    executable: 'codex',
    args: ['app-server'],
    env: {},
    hasExplicitOpenAiEnvOverride: false
  }))
)
vi.mock('../codexLaunch', () => ({
  resolveCodexLaunch: resolveCodexLaunchMock
}))

const isRunSession = vi.hoisted(() => vi.fn(() => false))
vi.mock('@data/services/AgentTaskRunService', () => ({ agentTaskRunService: { isRunSession } }))

vi.mock('../../../mcp/localAgentBrowserBridge', () => ({
  LOCAL_AGENT_AUTOMATION_SERVER_NAME: 'cherry-automation',
  acquireLocalAgentBrowserLease: async () => undefined
}))

const acquireCapabilityLeasesMock = vi.hoisted(() =>
  vi.fn(async () => ({
    leases: [] as Array<{
      name: string
      url: string
      token: string
      headers: Record<string, string>
      dispose: () => Promise<void>
    }>,
    dispose: async () => {}
  }))
)
vi.mock('../../../mcp/localAgentCapabilityBridge', () => ({
  acquireLocalAgentCapabilityLeases: acquireCapabilityLeasesMock
}))

const DEFAULT_APPROVAL_OPTIONS: ToolApprovalOption[] = [
  { optionId: 'accept', name: 'Allow', decision: 'accept', label: 'allow' },
  { optionId: 'decline', name: 'Deny', decision: 'decline', label: 'deny' }
]

async function startHostSession() {
  let capturedHost: CodexLaunchHost | undefined
  let capturedOptions: Parameters<typeof CodexSession.launch>[1] | undefined
  vi.spyOn(CodexSession, 'launch').mockImplementation(async (_launch, options, host) => {
    capturedHost = host
    capturedOptions = options
    return {
      id: 'root-thread',
      info: {
        mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
        models: [],
        commands: [],
        supportsImages: false,
        images: false,
        supportsEffort: false
      },
      send: async () => {},
      interrupt: async () => {},
      close: async () => {}
    } as unknown as CodexSession
  })

  const launch = localLaunch({
    presetId: 'codex',
    enabled: true,
    executableOverride: 'codex',
    args: ['app-server'],
    env: {}
  })
  const connection = new CodexSessionHost('session-1', 'agent-1', launch.config, launch.target, false)
  const events: AgentRuntimeEvent[] = []
  const drained = (async () => {
    for await (const event of connection.events) events.push(event)
  })()

  await connection.start('/repo')
  await connection.send({
    message: { id: 'user-msg-1', data: { parts: [{ type: 'text', text: 'Run task' }] } }
  } as AgentRuntimeUserInput)

  if (!capturedHost) throw new Error('Expected CodexSession.launch host callbacks')

  return {
    host: capturedHost,
    options: capturedOptions,
    events,
    async waitForApprovalRequest(toolCallId: string) {
      return vi.waitFor(() => {
        const match = events.find(
          (event): event is Extract<AgentRuntimeEvent, { type: 'tool-approval-request' }> =>
            event.type === 'tool-approval-request' && event.request.toolCallId === toolCallId
        )
        expect(match).toBeDefined()
        return match!
      })
    },
    async cleanup() {
      capturedHost?.emit({ type: 'finished', reason: 'stop' })
      await connection.close()
      await drained
    }
  }
}

describe('CodexSessionHost task run result', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  // AC6: a task run session ends with a schema-checked result; other sessions keep free text.
  it('launches a task run session with the result schema and other sessions without it', async () => {
    for (const runSession of [true, false]) {
      isRunSession.mockReturnValue(runSession)
      const session = await startHostSession()
      try {
        expect(isRunSession).toHaveBeenCalledWith('session-1')
        expect(session.options?.outputSchema).toEqual(runSession ? TASK_RUN_RESULT_JSON_SCHEMA : undefined)
      } finally {
        await session.cleanup()
      }
    }
  })
})

describe('CodexSessionHost approval canonical tool projection', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('emits canonical shell tool metadata on standalone Codex: Command approval requests', async () => {
    const session = await startHostSession()
    const controller = new AbortController()
    try {
      const approvalPromise = session.host.approve(
        {
          itemId: 'cmd-1',
          title: 'Codex: Command',
          input: {
            threadId: 't1',
            turnId: 'turn-1',
            itemId: 'cmd-1',
            command: '/bin/zsh -lc "pnpm test"',
            cwd: '/repo'
          },
          options: DEFAULT_APPROVAL_OPTIONS
        },
        controller.signal
      )

      const approval = await session.waitForApprovalRequest('cmd-1')
      expect(approval.request.toolName).toBe('Codex: Command')
      expect(readCherryCallMeta({ callProviderMetadata: approval.request.providerMetadata })).toMatchObject({
        approval: { options: DEFAULT_APPROVAL_OPTIONS, denialDelivery: 'steer' },
        canonicalTool: {
          kind: 'shell',
          rawName: 'commandExecution',
          title: 'pnpm test',
          status: 'in_progress',
          command: 'pnpm test',
          cwd: '/repo'
        }
      })

      const part = finalObservedParts(session.events).find(
        (entry) => entry.type === 'dynamic-tool' && entry.toolCallId === 'cmd-1'
      )
      expect(part?.type === 'dynamic-tool' ? readCherryCallMeta(part)?.canonicalTool : undefined).toMatchObject({
        kind: 'shell',
        rawName: 'commandExecution',
        command: 'pnpm test',
        cwd: '/repo'
      })

      toolApprovalRegistry.dispatch(approval.request.approvalId, {
        approved: true,
        updatedInput: { localPermissionOption: 'accept' }
      })
      await expect(approvalPromise).resolves.toEqual({ approved: true, optionId: 'accept' })
    } finally {
      await session.cleanup()
    }
  })

  it('emits canonical edit tool metadata on standalone Codex: File change approval requests', async () => {
    const session = await startHostSession()
    const controller = new AbortController()
    try {
      const approvalPromise = session.host.approve(
        {
          itemId: 'fc-1',
          title: 'Codex: File change',
          input: {
            threadId: 't1',
            turnId: 'turn-1',
            itemId: 'fc-1',
            changes: [
              { path: '/repo/a.ts', kind: { type: 'update', move_path: null }, diff: '@@ -1 +1 @@\n-old\n+new' }
            ]
          },
          options: DEFAULT_APPROVAL_OPTIONS
        },
        controller.signal
      )

      const approval = await session.waitForApprovalRequest('fc-1')
      expect(approval.request.toolName).toBe('Codex: File change')
      expect(readCherryCallMeta({ callProviderMetadata: approval.request.providerMetadata })).toMatchObject({
        approval: { options: DEFAULT_APPROVAL_OPTIONS, denialDelivery: 'steer' },
        canonicalTool: {
          kind: 'edit',
          rawName: 'fileChange',
          title: '/repo/a.ts',
          status: 'in_progress',
          filePath: '/repo/a.ts',
          oldString: 'old',
          newString: 'new'
        }
      })

      const part = finalObservedParts(session.events).find(
        (entry) => entry.type === 'dynamic-tool' && entry.toolCallId === 'fc-1'
      )
      expect(part?.type === 'dynamic-tool' ? readCherryCallMeta(part)?.canonicalTool : undefined).toMatchObject({
        kind: 'edit',
        rawName: 'fileChange',
        filePath: '/repo/a.ts'
      })

      toolApprovalRegistry.dispatch(approval.request.approvalId, {
        approved: true,
        updatedInput: { localPermissionOption: 'accept' }
      })
      await expect(approvalPromise).resolves.toEqual({ approved: true, optionId: 'accept' })
    } finally {
      await session.cleanup()
    }
  })

  it('updates canonicalTool from merged approval details after a preliminary item/started tool event', async () => {
    const session = await startHostSession()
    const controller = new AbortController()
    try {
      session.host.emit({
        type: 'tool',
        itemId: 'cmd-2',
        name: 'commandExecution',
        input: { id: 'cmd-2', type: 'commandExecution', command: '' }
      })

      const approvalPromise = session.host.approve(
        {
          itemId: 'cmd-2',
          title: 'Codex: Command',
          input: {
            id: 'cmd-2',
            type: 'commandExecution',
            command: '/bin/zsh -lc "git status"',
            cwd: '/repo',
            threadId: 't1',
            turnId: 'turn-1',
            itemId: 'cmd-2'
          },
          options: DEFAULT_APPROVAL_OPTIONS
        },
        controller.signal
      )

      const approval = await session.waitForApprovalRequest('cmd-2')
      expect(
        readCherryCallMeta({ callProviderMetadata: approval.request.providerMetadata })?.canonicalTool
      ).toMatchObject({
        kind: 'shell',
        rawName: 'commandExecution',
        title: 'git status',
        command: 'git status',
        cwd: '/repo'
      })

      const part = finalObservedParts(session.events).find(
        (entry) => entry.type === 'dynamic-tool' && entry.toolCallId === 'cmd-2'
      )
      expect(part?.type === 'dynamic-tool' ? readCherryCallMeta(part)?.canonicalTool : undefined).toMatchObject({
        kind: 'shell',
        command: 'git status',
        cwd: '/repo'
      })

      toolApprovalRegistry.dispatch(approval.request.approvalId, {
        approved: false,
        updatedInput: { localPermissionOption: 'decline' }
      })
      await expect(approvalPromise).resolves.toEqual({ approved: false, optionId: 'decline' })
    } finally {
      await session.cleanup()
    }
  })

  it('preserves Codex: Permissions approval options without inventing canonicalTool', async () => {
    const session = await startHostSession()
    const controller = new AbortController()
    try {
      const approvalPromise = session.host.approve(
        {
          itemId: 'perm-1',
          title: 'Codex: Permissions',
          input: {
            threadId: 't1',
            turnId: 'turn-1',
            itemId: 'perm-1',
            permissions: { network: { enabled: true } }
          },
          options: DEFAULT_APPROVAL_OPTIONS
        },
        controller.signal
      )

      const approval = await session.waitForApprovalRequest('perm-1')
      expect(approval.request.toolName).toBe('Codex: Permissions')
      const cherry = readCherryCallMeta({ callProviderMetadata: approval.request.providerMetadata })
      expect(cherry?.approval).toEqual({ options: DEFAULT_APPROVAL_OPTIONS })
      expect(cherry?.canonicalTool).toBeUndefined()

      toolApprovalRegistry.dispatch(approval.request.approvalId, {
        approved: true,
        updatedInput: { localPermissionOption: 'accept' }
      })
      await expect(approvalPromise).resolves.toEqual({ approved: true, optionId: 'accept' })
    } finally {
      await session.cleanup()
    }
  })
})

describe('CodexSessionHost running command output', () => {
  const dbh = setupTestDatabase()

  afterEach(() => {
    vi.restoreAllMocks()
  })

  const command = (item: Record<string, unknown> = {}) => ({
    id: 'cmd-1',
    type: 'commandExecution',
    command: 'pnpm build',
    cwd: '/repo',
    status: 'inProgress',
    commandActions: [],
    aggregatedOutput: null,
    ...item
  })

  const shellOutput = (part: Parameters<typeof readCherryCallMeta>[0]) => {
    const tool = readCherryCallMeta(part)?.canonicalTool
    return tool?.kind === 'shell' ? tool.terminal?.output : undefined
  }

  /** Applies host events the way AgentSessionRuntimeService does and reports what the renderer is sent. */
  function project(events: readonly AgentRuntimeEvent[]) {
    dbh.db
      .insert(agentWorkspaceTable)
      .values({ id: 'ws-1', name: 'Work', type: 'user', path: '/repo', orderKey: 'a0' })
      .run()
    dbh.db.insert(agentProviderTable).values({ id: 'provider-1', presetId: 'codex' }).run()
    dbh.db
      .insert(agentSessionTable)
      .values({ id: 'session-1', workspaceId: 'ws-1', name: 'Root', orderKey: 'a0' })
      .run()
    dbh.db
      .insert(agentSessionContextTable)
      .values({
        id: 'local-context',
        sessionId: 'session-1',
        runtimeKind: 'local',
        localProviderId: 'provider-1',
        status: 'active',
        nativeThreadId: 'root-thread'
      })
      .run()
    const reply = messages.saveMessage({
      sessionId: 'session-1',
      message: { role: 'assistant', status: 'pending', data: { parts: [] } }
    })
    const projection = new RootMessageProjection('local-context', { lastPos: 0 })
    const accepted = events.flatMap((event) => {
      if (event.type === 'message-projection') projection.accept(event.projection, reply.id)
      if (event.type === 'message.parts') return projection.changePart(event)
      return event.type === 'local-tool-terminal' ? projection.changeTerminal(event) : []
    })
    const card = projection.parts(reply.id)?.find((part) => part.type === 'dynamic-tool')
    if (!card) throw new Error('Expected the command card')
    return {
      card,
      sent: accepted.map(({ patch }) =>
        patch.type === 'part-put' && patch.terminalPatch ? patch.terminalPatch : patch
      )
    }
  }

  it('sends each chunk once and keeps appending to the same card after a mid-turn message', async () => {
    const chunks = ['  indented\n', 'second\n', '\n', 'after steer']
    const session = await startHostSession()
    session.host.emit({ type: 'tool', itemId: 'cmd-1', name: 'commandExecution', input: command() })
    for (const delta of chunks) {
      if (delta === chunks.at(-1)) session.host.emit({ type: 'steer-boundary', inputIds: [runtimeId('steer-1')] })
      session.host.emit({ type: 'tool-output-delta', itemId: 'cmd-1', delta })
    }
    await session.cleanup()

    const { card, sent } = project(session.events)
    expect(sent.map((patch) => (patch.type === 'part-tool-terminal' ? patch.delta.append : patch.type))).toEqual([
      'part-add',
      ...chunks
    ])
    expect(shellOutput(card)).toBe(chunks.join(''))
  })

  it('keeps earlier output when a running command asks for approval', async () => {
    const session = await startHostSession()
    try {
      session.host.emit({ type: 'tool', itemId: 'cmd-1', name: 'commandExecution', input: command() })
      session.host.emit({ type: 'tool-output-delta', itemId: 'cmd-1', delta: 'before\n' })
      const decision = session.host.approve(
        { itemId: 'cmd-1', title: 'Codex: Command', input: command(), options: DEFAULT_APPROVAL_OPTIONS },
        new AbortController().signal
      )
      const { request } = await session.waitForApprovalRequest('cmd-1')
      expect(shellOutput({ callProviderMetadata: request.providerMetadata })).toBe('before\n')

      toolApprovalRegistry.dispatch(request.approvalId, {
        approved: true,
        updatedInput: { localPermissionOption: 'accept' }
      })
      await decision
      session.host.emit({ type: 'tool-output-delta', itemId: 'cmd-1', delta: 'after\n' })
    } finally {
      await session.cleanup()
    }

    expect(shellOutput(project(session.events).card)).toBe('before\nafter\n')
  })

  it.each([
    { kind: 'shell', commandActions: [] },
    { kind: 'search', commandActions: [{ type: 'search', command: 'rg foo', query: 'foo', path: null }] }
  ])('keeps the streamed output of a $kind command whose result carries none', async ({ commandActions }) => {
    const session = await startHostSession()
    const completed = command({ commandActions, status: 'completed', exitCode: 0 })
    session.host.emit({ type: 'tool', itemId: 'cmd-1', name: 'commandExecution', input: command({ commandActions }) })
    session.host.emit({ type: 'tool-output-delta', itemId: 'cmd-1', delta: 'a.ts:1:foo' })
    session.host.emit({ type: 'tool', itemId: 'cmd-1', name: 'commandExecution', input: completed })
    session.host.emit({ type: 'tool-result', itemId: 'cmd-1', output: completed, failed: false })
    await session.cleanup()

    expect(project(session.events).card).toMatchObject({ state: 'output-available', output: 'a.ts:1:foo' })
  })
})

describe('CodexSessionHost local-turn-usage correlation', () => {
  afterEach(() => {
    resolveCodexLaunchMock.mockReset()
    resolveCodexLaunchMock.mockResolvedValue({
      executable: 'codex',
      args: ['app-server'],
      env: {},
      hasExplicitOpenAiEnvOverride: false
    })
    vi.restoreAllMocks()
  })

  it.each([
    { bound: true, expected: 'gateway' },
    { bound: false, expected: 'unknown' }
  ])('reports correlation=$expected when modelBinding bound=$bound', async ({ bound, expected }) => {
    resolveCodexLaunchMock.mockResolvedValue({
      executable: 'codex',
      args: ['app-server'],
      env: {},
      hasExplicitOpenAiEnvOverride: false,
      ...(bound ? { modelBinding: { model: 'cherry-gateway:gpt-5', dispose: async () => {} } } : {})
    })
    const session = await startHostSession()
    try {
      session.host.emit({
        type: 'usage',
        threadId: 'thread-1',
        model: 'gpt-5-codex',
        usage: {
          inputTokens: 100,
          outputTokens: 20,
          totalTokens: 120,
          cacheReadTokens: 0,
          noCacheTokens: 100,
          reasoningTokens: 0
        },
        lastRequest: { turnId: 'turn-1', inputTokens: 100, modelContextWindow: 200_000 }
      })
      await vi.waitFor(() => expect(session.events.some((event) => event.type === 'local-turn-usage')).toBe(true))
      const usageEvent = session.events.find(
        (event): event is Extract<AgentRuntimeEvent, { type: 'local-turn-usage' }> => event.type === 'local-turn-usage'
      )
      expect(usageEvent?.summary.correlation).toBe(expected)
    } finally {
      await session.cleanup()
    }
  })

  it('forwards developerInstructions, CODEX_HOME overlay env, and capability MCP leases', async () => {
    const dispose = vi.fn(async () => {})
    const disposeOverlay = vi.fn(async () => {})
    resolveCodexLaunchMock.mockResolvedValueOnce({
      executable: 'codex',
      args: ['app-server'],
      env: { CODEX_HOME: '/tmp/overlay-codex' },
      hasExplicitOpenAiEnvOverride: false,
      skillOverlayLease: { dispose: disposeOverlay }
    })
    acquireCapabilityLeasesMock.mockResolvedValueOnce({
      leases: [
        {
          name: 'cherry_skills',
          url: 'http://127.0.0.1:4500/skills',
          token: 'tok-codex-skills',
          headers: { authorization: 'Bearer tok-codex-skills' },
          dispose
        }
      ],
      dispose
    })
    let capturedLaunch: Parameters<typeof CodexSession.launch>[0] | undefined
    let capturedOptions: Parameters<typeof CodexSession.launch>[1] | undefined
    vi.spyOn(CodexSession, 'launch').mockImplementation(async (launchArg, optionsArg) => {
      capturedLaunch = launchArg
      capturedOptions = optionsArg
      return {
        id: 'codex-custom-thread',
        info: {
          mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
          models: [],
          commands: [],
          supportsImages: false,
          images: false,
          supportsEffort: false
        },
        send: async () => {},
        interrupt: async () => {},
        close: async () => {}
      } as unknown as CodexSession
    })

    const launch = localLaunch({
      presetId: 'codex',
      enabled: true,
      executableOverride: 'codex',
      args: ['app-server'],
      env: {}
    })
    const skillMount = {
      mode: 'home-overlay' as const,
      envVar: 'CODEX_HOME',
      realHome: '/tmp/real-codex',
      links: [{ relativePath: 'skills/react-review', targetPath: '/tmp/skills/react-review', directory: true }]
    }
    const connection = new CodexSessionHost(
      'session-codex-custom',
      'agent-custom',
      launch.config,
      launch.target,
      false,
      {
        systemPrompt: 'Follow repository conventions.',
        localSkillMount: skillMount
      }
    )
    await connection.start('/repo')
    await connection.close()

    expect(resolveCodexLaunchMock).toHaveBeenLastCalledWith(
      launch.config,
      '/repo',
      expect.any(AbortSignal),
      'chat',
      'session-codex-custom',
      skillMount
    )
    expect(capturedLaunch?.env.CODEX_HOME).toBe('/tmp/overlay-codex')
    expect(capturedLaunch?.env.CHERRY_CAP_MCP_TOKEN_0).toBe('tok-codex-skills')
    expect(capturedOptions?.developerInstructions).toBe('Follow repository conventions.')
    expect(capturedOptions?.mcps).toEqual([
      {
        name: 'cherry_skills',
        url: 'http://127.0.0.1:4500/skills',
        tokenEnv: 'CHERRY_CAP_MCP_TOKEN_0',
        approvedTools: []
      }
    ])
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(disposeOverlay).toHaveBeenCalledTimes(1)
  })
})
