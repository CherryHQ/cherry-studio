import { setupTestDatabase } from '@test-helpers/db'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
  localContext: vi.fn((..._args: unknown[]) => ({
    id: 'local-context',
    runtimeKind: 'local',
    localProviderId: 'local-backend'
  })),
  localBindingMatches: () => true,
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
})

describe('CodexSessionHost identity delivery across commands and /clear', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('passes identity via prefixContent separate from command text and re-delivers after /clear', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { MockApplicationUtils } = await import('@test-mocks/main/application')
    const { agentDataDirectoryPath } = await import('@main/ai/agents/agentDataDirectory')
    const builtinAgentPlugins = await import('@main/services/plugins/builtinAgentPlugins')
    const { agentSessionMessageService } = await import('@data/services/AgentSessionMessageService')

    const agentsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-identity-'))
    MockApplicationUtils.setService('PreferenceService', { get: () => true })
    vi.spyOn(builtinAgentPlugins, 'isPluginToolEnabled').mockReturnValue(true)
    const { application } = await import('@application')
    vi.mocked(application.getPath).mockImplementation((key) => (key === 'feature.agents.data' ? agentsRoot : '/repo'))
    vi.spyOn(agentSessionMessageService, 'persistContextBoundary').mockImplementation(
      (_sessionId, parentId, makeRow) => {
        const row = makeRow({} as never, parentId)
        return { anchor: parentId, context: row }
      }
    )

    const agentDir = agentDataDirectoryPath(agentsRoot, 'agent-1')
    await fs.mkdir(path.join(agentDir, 'memory'), { recursive: true })
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Persistent fact v1')

    const sendCalls: Array<{
      content: readonly unknown[]
      options?: { prefixContent?: readonly unknown[]; onPrefixPlaced?: (turnId: string) => void }
    }> = []
    let capturedHost: CodexLaunchHost | undefined
    let turnCounter = 0
    vi.spyOn(CodexSession, 'launch').mockImplementation(async (_launch, _options, host) => {
      capturedHost = host
      return {
        id: 'thread-1',
        info: {
          mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
          models: [],
          commands: [],
          supportsImages: false,
          images: false,
          supportsEffort: false
        },
        send: async (
          content: readonly unknown[],
          _inputId?: string,
          options?: { prefixContent?: readonly unknown[]; onPrefixPlaced?: (turnId: string) => void }
        ) => {
          sendCalls.push({ content, options })
          options?.onPrefixPlaced?.(`turn-${++turnCounter}`)
        },
        executeCommand: async ({ name }: { name: string }) => {
          if (name === 'clear') {
            capturedHost?.emit({ type: 'thread-changed', threadId: 'thread-2' })
            return 'Started a new conversation with empty context.'
          }
          return undefined
        },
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
    const connection = new CodexSessionHost('session-id', 'agent-1', launch.config, launch.target, false)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start('/repo')

      // 1. First send keeps /design command intact as single text block and passes identity in prefixContent.
      await connection.send({
        message: { id: 'm1', data: { parts: [{ type: 'text', text: '/design review this' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'stop' })
      expect(sendCalls[0].content).toEqual([{ type: 'text', text: '/design review this' }])
      expect(sendCalls[0].options?.prefixContent).toEqual([
        { type: 'text', text: expect.stringContaining('Persistent fact v1') }
      ])

      // 2. Unchanged second send omits prefixContent.
      await connection.send({
        message: { id: 'm2', data: { parts: [{ type: 'text', text: 'follow up' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'stop' })
      expect(sendCalls[1].options?.prefixContent).toBeUndefined()

      // 3. Updating FACT.md before /init still sends /init unprefixed with identity in prefixContent.
      await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Persistent fact v2')
      await connection.send({
        message: { id: 'm3', data: { parts: [{ type: 'text', text: '/init' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'stop' })
      expect(sendCalls[2].content).toEqual([{ type: 'text', text: '/init' }])
      expect(sendCalls[2].options?.prefixContent).toEqual([
        { type: 'text', text: expect.stringContaining('Persistent fact v2') }
      ])

      // 4. Plain /clear switches thread; next send must re-deliver unchanged FACT.md into the new thread.
      await connection.runSlashCommand('clear', '', 'req-clear', 'm3')
      await connection.send({
        message: { id: 'm4', data: { parts: [{ type: 'text', text: 'after clear' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'stop' })
      expect(sendCalls[3].content).toEqual([{ type: 'text', text: 'after clear' }])
      expect(sendCalls[3].options?.prefixContent).toEqual([
        { type: 'text', text: expect.stringContaining('Persistent fact v2') }
      ])
    } finally {
      await connection.close()
      await drained
      await fs.rm(agentsRoot, { recursive: true, force: true })
    }
  })

  it.each([
    ['slash command /fork (switchLocalContext)', 'command'] as const,
    ['plain message /fork (publishResumeToken)', 'message'] as const
  ])('preserves and persists identity state across %s so deleting FACT.md emits a withdrawal', async (_label, mode) => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { MockApplicationUtils } = await import('@test-mocks/main/application')
    const { agentDataDirectoryPath } = await import('@main/ai/agents/agentDataDirectory')
    const builtinAgentPlugins = await import('@main/services/plugins/builtinAgentPlugins')
    const { agentSessionContextService } = await import('@data/services/AgentSessionContextService')
    const { agentSessionMessageService } = await import('@data/services/AgentSessionMessageService')
    const localContextModule = await import('../../../agentSession/localContext')

    const agentsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-fork-identity-'))
    MockApplicationUtils.setService('PreferenceService', { get: () => true })
    vi.spyOn(builtinAgentPlugins, 'isPluginToolEnabled').mockReturnValue(true)
    const { application } = await import('@application')
    vi.mocked(application.getPath).mockImplementation((key) => (key === 'feature.agents.data' ? agentsRoot : '/repo'))

    const rowsById = new Map<string, Record<string, unknown>>()
    vi.mocked(localContextModule.localContext).mockImplementation((...args: unknown[]) => {
      const nativeThreadId = (args[5] as string | undefined) ?? 'thread-1'
      const rowId = `row-${nativeThreadId}`
      const row = rowsById.get(rowId) ?? {
        id: rowId,
        runtimeKind: 'local',
        localProviderId: 'local-backend',
        nativeThreadId
      }
      rowsById.set(rowId, row)
      return row as ReturnType<typeof localContextModule.localContext>
    })
    const setHashSpy = vi
      .spyOn(agentSessionContextService, 'setInjectedIdentityHash')
      .mockImplementation((rowId: string, hash: string) => {
        const existing = rowsById.get(rowId) ?? {
          id: rowId,
          runtimeKind: 'local',
          localProviderId: 'local-backend'
        }
        const updated = { ...existing, runtimeMeta: { injectedIdentityHash: hash } }
        rowsById.set(rowId, updated)
        return updated as ReturnType<typeof agentSessionContextService.setInjectedIdentityHash>
      })
    vi.spyOn(agentSessionMessageService, 'persistContextBoundary').mockImplementation(
      (_sessionId, parentId, makeRow) => {
        const row = makeRow({} as never, parentId)
        return { anchor: parentId, context: row }
      }
    )

    const agentDir = agentDataDirectoryPath(agentsRoot, 'agent-fork')
    await fs.mkdir(path.join(agentDir, 'memory'), { recursive: true })
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Forked persistent fact')

    const sendCalls: Array<{
      content: readonly unknown[]
      options?: { prefixContent?: readonly unknown[]; onPrefixPlaced?: (turnId: string) => void }
    }> = []
    let capturedHost: CodexLaunchHost | undefined
    let forkTurnCounter = 0
    vi.spyOn(CodexSession, 'launch').mockImplementation(async (_launch, _options, host) => {
      capturedHost = host
      return {
        id: 'thread-1',
        info: {
          mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
          models: [],
          commands: [],
          supportsImages: false,
          images: false,
          supportsEffort: false
        },
        send: async (
          content: readonly unknown[],
          _inputId?: string,
          options?: { prefixContent?: readonly unknown[]; onPrefixPlaced?: (turnId: string) => void }
        ) => {
          sendCalls.push({ content, options })
          options?.onPrefixPlaced?.(`fork-turn-${++forkTurnCounter}`)
          const first = content[0] as { text?: string } | undefined
          if (first?.text === '/fork') {
            capturedHost?.emit({ type: 'thread-changed', threadId: 'thread-fork', preservesHistory: true })
          }
        },
        executeCommand: async ({ name }: { name: string }) => {
          if (name === 'fork') {
            capturedHost?.emit({ type: 'thread-changed', threadId: 'thread-fork', preservesHistory: true })
            return 'Forked into thread thread-fork.'
          }
          return undefined
        },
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
    const connection = new CodexSessionHost('session-fork', 'agent-fork', launch.config, launch.target, false)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start('/repo')

      await connection.send({
        message: { id: 'm1', data: { parts: [{ type: 'text', text: 'remember fact' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'stop' })
      expect(sendCalls[0].options?.prefixContent).toEqual([
        { type: 'text', text: expect.stringContaining('Forked persistent fact') }
      ])
      const originalHash = (rowsById.get('row-thread-1')?.runtimeMeta as { injectedIdentityHash?: string } | undefined)
        ?.injectedIdentityHash
      expect(originalHash).toBeTruthy()

      if (mode === 'command') {
        await connection.runSlashCommand('fork', '', 'req-fork', 'm1')
      } else {
        await connection.send({
          message: { id: 'm-fork', data: { parts: [{ type: 'text', text: '/fork' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })
      }

      // Delete the only identity resource before the first post-fork message.
      await fs.rm(path.join(agentDir, 'memory', 'FACT.md'))

      await connection.send({
        message: { id: 'm2', data: { parts: [{ type: 'text', text: 'after fork' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'stop' })

      expect(setHashSpy).toHaveBeenCalledWith('row-thread-fork', originalHash)
      const postForkCall = sendCalls.at(-1)
      expect(postForkCall?.content).toEqual([{ type: 'text', text: 'after fork' }])
      const prefixText = (postForkCall?.options?.prefixContent?.[0] as { text?: string } | undefined)?.text ?? ''
      expect(prefixText).toContain('Empty sections withdraw previous file contents')
      expect(prefixText).toContain('<facts>\n\n</facts>')
    } finally {
      await connection.close()
      await drained
      await fs.rm(agentsRoot, { recursive: true, force: true })
    }
  })

  it('commits identity on userMessage echo even when cancelled and discards it when never echoed', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { MockApplicationUtils } = await import('@test-mocks/main/application')
    const { agentDataDirectoryPath } = await import('@main/ai/agents/agentDataDirectory')
    const builtinAgentPlugins = await import('@main/services/plugins/builtinAgentPlugins')

    const agentsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-cancel-identity-'))
    MockApplicationUtils.setService('PreferenceService', { get: () => true })
    vi.spyOn(builtinAgentPlugins, 'isPluginToolEnabled').mockReturnValue(true)
    const { application } = await import('@application')
    vi.mocked(application.getPath).mockImplementation((key) => (key === 'feature.agents.data' ? agentsRoot : '/repo'))

    const agentDir = agentDataDirectoryPath(agentsRoot, 'agent-cancel')
    await fs.mkdir(path.join(agentDir, 'memory'), { recursive: true })
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Cancelled turn fact')

    let shouldEcho = false
    const sendCalls: Array<{
      content: readonly unknown[]
      options?: { prefixContent?: readonly unknown[]; onPrefixPlaced?: (turnId: string) => void }
    }> = []
    let capturedHost: CodexLaunchHost | undefined
    vi.spyOn(CodexSession, 'launch').mockImplementation(async (_launch, _options, host) => {
      capturedHost = host
      return {
        id: 'thread-cancel',
        info: {
          mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
          models: [],
          commands: [],
          supportsImages: false,
          images: false,
          supportsEffort: false
        },
        send: async (
          content: readonly unknown[],
          _inputId?: string,
          options?: { prefixContent?: readonly unknown[]; onPrefixPlaced?: (turnId: string) => void }
        ) => {
          sendCalls.push({ content, options })
          if (shouldEcho) options?.onPrefixPlaced?.('turn-placed')
        },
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
    const connection = new CodexSessionHost('session-cancel', 'agent-cancel', launch.config, launch.target, false)
    const events: AgentRuntimeEvent[] = []
    const drained = (async () => {
      for await (const event of connection.events) events.push(event)
    })()

    try {
      await connection.start('/repo')

      // 1. Turn cancelled WITHOUT userMessage echo: identity is not committed; next turn retries delivery.
      shouldEcho = false
      await connection.send({
        message: { id: 'm1', data: { parts: [{ type: 'text', text: 'first' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'cancelled' })

      await connection.send({
        message: { id: 'm2', data: { parts: [{ type: 'text', text: 'retry' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'cancelled' })
      expect(sendCalls[1].options?.prefixContent).toEqual([
        { type: 'text', text: expect.stringContaining('Cancelled turn fact') }
      ])

      // Deleting FACT.md after never-echoed turns stays silent.
      await fs.rm(path.join(agentDir, 'memory', 'FACT.md'))
      await connection.send({
        message: { id: 'm3', data: { parts: [{ type: 'text', text: 'silent after delete' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'stop' })
      expect(sendCalls[2].options?.prefixContent).toBeUndefined()

      // 2. Restore FACT.md, turn echoes userMessage then is cancelled -> deleting FACT.md must emit withdrawal.
      await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Placed before cancel')
      shouldEcho = true
      await connection.send({
        message: { id: 'm4', data: { parts: [{ type: 'text', text: 'placed then cancelled' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'cancelled' })

      await fs.rm(path.join(agentDir, 'memory', 'FACT.md'))
      await connection.send({
        message: { id: 'm5', data: { parts: [{ type: 'text', text: 'after delete' }] } }
      } as AgentRuntimeUserInput)
      capturedHost?.emit({ type: 'finished', reason: 'stop' })
      const withdrawalText = (sendCalls[4].options?.prefixContent?.[0] as { text?: string } | undefined)?.text ?? ''
      expect(withdrawalText).toContain('Empty sections withdraw previous file contents')
      expect(withdrawalText).toContain('<facts>\n\n</facts>')
    } finally {
      await connection.close()
      await drained
      await fs.rm(agentsRoot, { recursive: true, force: true })
    }
  })

  it('rolls back and persists identity state on /undo across single-turn, multi-turn, and restart resumes', async () => {
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { MockApplicationUtils } = await import('@test-mocks/main/application')
    const { agentDataDirectoryPath } = await import('@main/ai/agents/agentDataDirectory')
    const builtinAgentPlugins = await import('@main/services/plugins/builtinAgentPlugins')
    const { agentSessionContextService } = await import('@data/services/AgentSessionContextService')
    const localContextModule = await import('../../../agentSession/localContext')
    const { IDENTITY_RESYNC_SENTINEL } = await import('../../LocalSessionCapabilityHost')

    const agentsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-undo-identity-'))
    MockApplicationUtils.setService('PreferenceService', { get: () => true })
    vi.spyOn(builtinAgentPlugins, 'isPluginToolEnabled').mockReturnValue(true)
    const { application } = await import('@application')
    vi.mocked(application.getPath).mockImplementation((key) => (key === 'feature.agents.data' ? agentsRoot : '/repo'))

    const rowId = 'row-undo-1'
    let storedRow: Record<string, unknown> = {
      id: rowId,
      runtimeKind: 'local',
      localProviderId: 'local-backend',
      nativeThreadId: 'thread-undo'
    }
    vi.mocked(localContextModule.localContext).mockImplementation(
      () => storedRow as ReturnType<typeof localContextModule.localContext>
    )
    const setHashSpy = vi
      .spyOn(agentSessionContextService, 'setInjectedIdentityHash')
      .mockImplementation((id: string, hash: string) => {
        if (id === rowId) {
          storedRow = {
            ...storedRow,
            runtimeMeta: hash ? { injectedIdentityHash: hash } : null
          }
        }
        return storedRow as ReturnType<typeof agentSessionContextService.setInjectedIdentityHash>
      })

    const agentDir = agentDataDirectoryPath(agentsRoot, 'agent-undo')
    await fs.mkdir(path.join(agentDir, 'memory'), { recursive: true })
    await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Undo fact v1')

    const sendCalls: Array<{
      content: readonly unknown[]
      options?: { prefixContent?: readonly unknown[]; onPrefixPlaced?: (turnId: string) => void }
    }> = []
    let nextTurnId = 't1'
    let capturedHost: CodexLaunchHost | undefined
    vi.spyOn(CodexSession, 'launch').mockImplementation(async (_launch, _options, host) => {
      capturedHost = host
      return {
        id: 'thread-undo',
        info: {
          mode: { id: 'codex-mode', name: 'Mode', currentValue: 'workspace', options: [] },
          models: [],
          commands: [],
          supportsImages: false,
          images: false,
          supportsEffort: false
        },
        send: async (
          content: readonly unknown[],
          _inputId?: string,
          options?: { prefixContent?: readonly unknown[]; onPrefixPlaced?: (turnId: string) => void }
        ) => {
          sendCalls.push({ content, options })
          options?.onPrefixPlaced?.(nextTurnId)
        },
        executeCommand: async ({ name }: { name: string }) => {
          if (name === 'undo') {
            capturedHost?.emit({ type: 'thread-reverted', threadId: 'thread-undo', beforeTurnId: nextTurnId })
            return 'Reverted the last turn.'
          }
          return undefined
        },
        interrupt: async () => {},
        close: async () => {}
      } as unknown as CodexSession
    })

    const openHost = async (resumeRow?: Record<string, unknown>) => {
      const base = localLaunch({
        presetId: 'codex',
        enabled: true,
        executableOverride: 'codex',
        args: ['app-server'],
        env: {}
      })
      const target: ConstructorParameters<typeof CodexSessionHost>[3] = resumeRow
        ? {
            ...base.target,
            kind: 'resume',
            context: resumeRow as unknown as Extract<
              ConstructorParameters<typeof CodexSessionHost>[3],
              { kind: 'resume' }
            >['context']
          }
        : base.target
      const host = new CodexSessionHost('session-undo', 'agent-undo', base.config, target, false)
      const events: AgentRuntimeEvent[] = []
      const drained = (async () => {
        for await (const event of host.events) events.push(event)
      })()
      await host.start('/repo')
      return { host, drained, events }
    }

    try {
      // 1. Single-turn undo clears persisted hash so both current connection and restarted host re-deliver v1.
      const firstSession = await openHost()
      try {
        nextTurnId = 't1'
        await firstSession.host.send({
          message: { id: 'm1', data: { parts: [{ type: 'text', text: 'first' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })
        expect(sendCalls[0].options?.prefixContent).toEqual([
          { type: 'text', text: expect.stringContaining('Undo fact v1') }
        ])

        await firstSession.host.runSlashCommand('undo', '', 'req-u1', 'm1')
        expect(setHashSpy).toHaveBeenCalledWith(rowId, '')
        expect(storedRow.runtimeMeta).toBeNull()

        // Same connection unchanged send re-delivers v1.
        nextTurnId = 't1-retry'
        await firstSession.host.send({
          message: { id: 'm2', data: { parts: [{ type: 'text', text: 'after undo' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })
        expect(sendCalls[1].options?.prefixContent).toEqual([
          { type: 'text', text: expect.stringContaining('Undo fact v1') }
        ])

        // Undo again, then restart: resumed host must still re-deliver v1.
        await firstSession.host.runSlashCommand('undo', '', 'req-u2', 'm2')
        expect(storedRow.runtimeMeta).toBeNull()
      } finally {
        await firstSession.host.close()
        await firstSession.drained
      }

      const secondSession = await openHost(storedRow)
      try {
        nextTurnId = 't1-resumed'
        await secondSession.host.send({
          message: { id: 'm3', data: { parts: [{ type: 'text', text: 'after restart' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })
        expect(sendCalls[2].options?.prefixContent).toEqual([
          { type: 'text', text: expect.stringContaining('Undo fact v1') }
        ])
        const hashV1 = (storedRow.runtimeMeta as { injectedIdentityHash?: string } | undefined)?.injectedIdentityHash
        expect(hashV1).toBeTruthy()

        // 2. Multi-turn undo restores surviving carrier hash H1, so deleting FACT.md emits withdrawal.
        await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Undo fact v2')
        nextTurnId = 't2'
        await secondSession.host.send({
          message: { id: 'm4', data: { parts: [{ type: 'text', text: 'v2' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })
        expect(sendCalls[3].options?.prefixContent).toEqual([
          { type: 'text', text: expect.stringContaining('Undo fact v2') }
        ])

        await secondSession.host.runSlashCommand('undo', '', 'req-u3', 'm4')
        expect((storedRow.runtimeMeta as { injectedIdentityHash?: string } | undefined)?.injectedIdentityHash).toBe(
          hashV1
        )

        await fs.rm(path.join(agentDir, 'memory', 'FACT.md'))
        nextTurnId = 't3'
        await secondSession.host.send({
          message: { id: 'm5', data: { parts: [{ type: 'text', text: 'delete after undo v2' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })
        const withdrawalV2 = (sendCalls[4].options?.prefixContent?.[0] as { text?: string } | undefined)?.text ?? ''
        expect(withdrawalV2).toContain('Empty sections withdraw previous file contents')
        expect(withdrawalV2).toContain('<facts>\n\n</facts>')
      } finally {
        await secondSession.host.close()
        await secondSession.drained
      }

      // 3. Post-restart undo with unknown turn stack persists IDENTITY_RESYNC_SENTINEL so restart #2 forces re-sync.
      await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Undo fact v1')
      const thirdSession = await openHost(storedRow)
      try {
        nextTurnId = 'unknown-turn'
        await thirdSession.host.runSlashCommand('undo', '', 'req-u4', 'm5')
        expect((storedRow.runtimeMeta as { injectedIdentityHash?: string } | undefined)?.injectedIdentityHash).toBe(
          IDENTITY_RESYNC_SENTINEL
        )
      } finally {
        await thirdSession.host.close()
        await thirdSession.drained
      }

      const fourthSession = await openHost(storedRow)
      try {
        nextTurnId = 't4'
        await fourthSession.host.send({
          message: { id: 'm6', data: { parts: [{ type: 'text', text: 'resync after restart' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })
        expect(sendCalls[5].options?.prefixContent).toEqual([
          { type: 'text', text: expect.stringContaining('Undo fact v1') }
        ])

        await fs.rm(path.join(agentDir, 'memory', 'FACT.md'))
        nextTurnId = 't5'
        await fourthSession.host.send({
          message: { id: 'm7', data: { parts: [{ type: 'text', text: 'withdraw after resync' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })
        const withdrawalResync = (sendCalls[6].options?.prefixContent?.[0] as { text?: string } | undefined)?.text ?? ''
        expect(withdrawalResync).toContain('Empty sections withdraw previous file contents')
        expect(withdrawalResync).toContain('<facts>\n\n</facts>')
      } finally {
        await fourthSession.host.close()
        await fourthSession.drained
      }

      // 4. Bare external revert clears startedFreshThread so a later /undo persists IDENTITY_RESYNC_SENTINEL.
      storedRow = {
        id: rowId,
        runtimeKind: 'local',
        localProviderId: 'local-backend',
        nativeThreadId: 'thread-undo'
      }
      await fs.writeFile(path.join(agentDir, 'memory', 'FACT.md'), 'Fresh then bare revert v1')
      const fifthSession = await openHost()
      try {
        nextTurnId = 'f1'
        await fifthSession.host.send({
          message: { id: 'm8', data: { parts: [{ type: 'text', text: 'f1' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })

        // Bare external revert (no beforeTurnId) marks history unknown on the fresh thread.
        capturedHost?.emit({ type: 'thread-reverted', threadId: 'thread-undo' })
        expect((storedRow.runtimeMeta as { injectedIdentityHash?: string } | undefined)?.injectedIdentityHash).toBe(
          IDENTITY_RESYNC_SENTINEL
        )

        // Next turn re-injects v1 as f2; undoing f2 must persist IDENTITY_RESYNC_SENTINEL (not clear to null).
        nextTurnId = 'f2'
        await fifthSession.host.send({
          message: { id: 'm9', data: { parts: [{ type: 'text', text: 'f2' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })

        await fifthSession.host.runSlashCommand('undo', '', 'req-u5', 'm9')
        expect((storedRow.runtimeMeta as { injectedIdentityHash?: string } | undefined)?.injectedIdentityHash).toBe(
          IDENTITY_RESYNC_SENTINEL
        )

        await fs.rm(path.join(agentDir, 'memory', 'FACT.md'))
        nextTurnId = 'f3'
        await fifthSession.host.send({
          message: { id: 'm10', data: { parts: [{ type: 'text', text: 'delete after bare revert undo' }] } }
        } as AgentRuntimeUserInput)
        capturedHost?.emit({ type: 'finished', reason: 'stop' })
        const bareRevertWithdrawal =
          (sendCalls.at(-1)?.options?.prefixContent?.[0] as { text?: string } | undefined)?.text ?? ''
        expect(bareRevertWithdrawal).toContain('Empty sections withdraw previous file contents')
        expect(bareRevertWithdrawal).toContain('<facts>\n\n</facts>')
      } finally {
        await fifthSession.host.close()
        await fifthSession.drained
      }
    } finally {
      await fs.rm(agentsRoot, { recursive: true, force: true })
    }
  })
})

describe('CodexSessionHost loopback proxy protection', () => {
  const proxyKeys = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'http_proxy',
    'https_proxy',
    'ALL_PROXY',
    'all_proxy',
    'SOCKS_PROXY',
    'socks_proxy',
    'NO_PROXY',
    'no_proxy',
    'grpc_proxy'
  ]
  const savedProxyEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const key of proxyKeys) {
      savedProxyEnv[key] = process.env[key]
      delete process.env[key]
    }
  })

  afterEach(() => {
    for (const key of proxyKeys) {
      if (savedProxyEnv[key] === undefined) delete process.env[key]
      else process.env[key] = savedProxyEnv[key]
    }
    vi.restoreAllMocks()
  })

  it('keeps HTTP transport for HTTP_PROXY + HTTP ALL_PROXY, honors explicit clear, and uses script-file stdio shim without argv token for SOCKS', async () => {
    const { MockApplicationUtils } = await import('@test-mocks/main/application')
    const mockLease = {
      serverName: 'cherry_studio' as const,
      leaseId: 'lease-proxy',
      url: 'http://127.0.0.1:43123/v1/internal/mcp/lease-proxy',
      token: 'tok-proxy',
      headers: { Authorization: 'Bearer tok-proxy' },
      listApprovedToolNames: async () => ['knowledge__kb_search'],
      resolveToolDisplayInfo: () => undefined,
      hasActiveSseSubscriber: () => false,
      notifyToolsChanged: async () => {},
      dispose: async () => {}
    }
    MockApplicationUtils.setService('ApiGatewayService', {
      issueSessionMcpGateway: vi.fn(async () => mockLease)
    })

    // 1. Cherry's buildNodeProxyEnvironment sets both HTTP_PROXY and HTTP ALL_PROXY -> stays HTTP with NO_PROXY merged.
    process.env.NO_PROXY = 'proc.internal'
    resolveCodexLaunchMock.mockResolvedValue({
      executable: 'codex',
      args: ['app-server'],
      env: { HTTP_PROXY: 'http://127.0.0.1:7890', ALL_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'corp.internal' },
      hasExplicitOpenAiEnvOverride: false
    })
    let capturedLaunch: Parameters<typeof CodexSession.launch>[0] | undefined
    let capturedOptions: Parameters<typeof CodexSession.launch>[1] | undefined
    const launchSpy = vi.spyOn(CodexSession, 'launch').mockImplementation(async (launch, options) => {
      capturedLaunch = launch
      capturedOptions = options
      return {
        id: 'thread-proxy-http',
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
    const hostHttp = new CodexSessionHost('s-proxy-http', 'a1', launch.config, launch.target, false)
    await hostHttp.start('/repo')
    expect(capturedLaunch?.env.NO_PROXY).toBe('corp.internal,localhost,127.0.0.1,::1')
    expect(capturedLaunch?.env.no_proxy).toBe('corp.internal,localhost,127.0.0.1,::1')
    expect(capturedOptions?.mcp).toMatchObject({
      name: 'cherry_studio',
      url: mockLease.url,
      approvedTools: ['knowledge__kb_search']
    })
    await hostHttp.close()

    // 2. Explicit ALL_PROXY: '' in launch env overrides inherited process ALL_PROXY and keeps HTTP transport.
    process.env.ALL_PROXY = 'socks5://127.0.0.1:7891'
    launchSpy.mockClear()
    resolveCodexLaunchMock.mockResolvedValue({
      executable: 'codex',
      args: ['app-server'],
      env: { ALL_PROXY: '' },
      hasExplicitOpenAiEnvOverride: false
    })
    const hostCleared = new CodexSessionHost('s-proxy-cleared', 'a1', launch.config, launch.target, false)
    await hostCleared.start('/repo')
    expect(capturedOptions?.mcp).toMatchObject({
      name: 'cherry_studio',
      url: mockLease.url
    })
    await hostCleared.close()
    delete process.env.ALL_PROXY

    // 3. SOCKS ALL_PROXY in isolated launch uses script-file stdio shim with token in launch.env + envVars (never argv).
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { application } = await import('@application')
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-shim-test-'))
    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      if (key === 'feature.mcp.stdio_shim.temp') return filename ? path.join(tmpDir, filename) : tmpDir
      return tmpDir
    })
    launchSpy.mockClear()
    resolveCodexLaunchMock.mockResolvedValue({
      executable: 'codex',
      args: ['app-server'],
      env: { ALL_PROXY: 'socks5://127.0.0.1:7891' },
      hasExplicitOpenAiEnvOverride: false
    })
    const hostSocks = new CodexSessionHost('s-proxy-socks', 'a1', launch.config, launch.target, false)
    try {
      await hostSocks.start('/repo')
      expect(capturedLaunch?.env.CHERRY_MCP_TOKEN).toBe(mockLease.token)
      const isolatedMcp = capturedOptions?.mcp
      expect(isolatedMcp).toMatchObject({
        name: 'cherry_studio',
        command: process.execPath,
        envVars: ['CHERRY_MCP_TOKEN'],
        approvedTools: ['knowledge__kb_search'],
        env: expect.objectContaining({
          CHERRY_MCP_URL: mockLease.url,
          NODE_USE_ENV_PROXY: '0',
          ALL_PROXY: '',
          all_proxy: '',
          HTTP_PROXY: '',
          SOCKS_PROXY: '',
          NO_PROXY: '127.0.0.1,localhost,::1'
        })
      })
      if (isolatedMcp && 'command' in isolatedMcp) {
        expect(isolatedMcp.args).toHaveLength(1)
        expect(isolatedMcp.args[0]).toMatch(/stdio-http-mcp-shim-.*\.cjs$/)
        expect(isolatedMcp.env).not.toHaveProperty('CHERRY_MCP_TOKEN')
      }
      await hostSocks.close()
    } finally {
      getPathSpy.mockRestore()
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('handles POSIX empty uppercase + lowercase proxy precedence, win32 case-insensitive overrides, and shared-pool SOCKS fallback', async () => {
    const { prepareCodexGatewayProxy } = await import('../CodexSessionHost')
    const savedAllProxy = process.env.ALL_PROXY
    const savedLowerAllProxy = process.env.all_proxy
    const savedSocksProxy = process.env.SOCKS_PROXY
    const savedLowerSocksProxy = process.env.socks_proxy
    delete process.env.ALL_PROXY
    delete process.env.all_proxy
    delete process.env.SOCKS_PROXY
    delete process.env.socks_proxy

    try {
      // POSIX: empty uppercase ALL_PROXY must not mask active lowercase all_proxy=socks5://...
      const posixLowerAll = prepareCodexGatewayProxy({ ALL_PROXY: '', all_proxy: 'socks5://127.0.0.1:7891' }, 'linux')
      expect(posixLowerAll.useStdioFallback).toBe(true)

      // POSIX: HTTP ALL_PROXY must not mask lowercase all_proxy=socks5://...
      const posixMixedAll = prepareCodexGatewayProxy(
        {
          ALL_PROXY: 'http://127.0.0.1:7890',
          all_proxy: 'socks5://127.0.0.1:7891',
          HTTP_PROXY: 'http://127.0.0.1:7890'
        },
        'linux'
      )
      expect(posixMixedAll.useStdioFallback).toBe(true)

      // POSIX: empty SOCKS_PROXY must not mask active lowercase socks_proxy.
      const posixLowerSocks = prepareCodexGatewayProxy(
        { SOCKS_PROXY: '', socks_proxy: 'socks5://127.0.0.1:7891' },
        'linux'
      )
      expect(posixLowerSocks.useStdioFallback).toBe(true)

      // win32: case-insensitive empty override disables inherited process proxy.
      process.env.ALL_PROXY = 'socks5://127.0.0.1:7891'
      const winCleared = prepareCodexGatewayProxy({ all_proxy: '' }, 'win32')
      expect(winCleared.useStdioFallback).toBe(false)
      delete process.env.ALL_PROXY
    } finally {
      if (savedAllProxy !== undefined) process.env.ALL_PROXY = savedAllProxy
      if (savedLowerAllProxy !== undefined) process.env.all_proxy = savedLowerAllProxy
      if (savedSocksProxy !== undefined) process.env.SOCKS_PROXY = savedSocksProxy
      if (savedLowerSocksProxy !== undefined) process.env.socks_proxy = savedLowerSocksProxy
    }

    // Shared-pool (isolated: false, no executableOverride) SOCKS launch passes stdio shim via threadMcp.
    const fs = await import('node:fs/promises')
    const os = await import('node:os')
    const path = await import('node:path')
    const { application } = await import('@application')
    const { MockApplicationUtils } = await import('@test-mocks/main/application')
    const { agentService } = await import('@data/services/AgentService')
    const { agentProviderService } = await import('@data/services/AgentProviderService')
    const { agentSessionService } = await import('@data/services/AgentSessionService')

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-shared-shim-'))
    const getPathSpy = vi.spyOn(application, 'getPath').mockImplementation((key, filename) => {
      if (key === 'feature.mcp.stdio_shim.temp') return filename ? path.join(tmpDir, filename) : tmpDir
      return tmpDir
    })
    const mockLease = {
      serverName: 'cherry_studio' as const,
      leaseId: 'lease-shared',
      url: 'http://127.0.0.1:43124/v1/internal/mcp/lease-shared',
      token: 'tok-shared',
      headers: { Authorization: 'Bearer tok-shared' },
      listApprovedToolNames: async () => ['knowledge__kb_search'],
      resolveToolDisplayInfo: () => undefined,
      hasActiveSseSubscriber: () => false,
      notifyToolsChanged: async () => {},
      dispose: async () => {}
    }
    MockApplicationUtils.setService('ApiGatewayService', {
      issueSessionMcpGateway: vi.fn(async () => mockLease)
    })
    const getAgentSpy = vi.spyOn(agentService, 'getAgent').mockReturnValue({
      id: 'a1',
      type: 'local',
      mcps: [],
      knowledgeBaseIds: ['kb-1'],
      disabledTools: [],
      configuration: {}
    } as unknown as ReturnType<typeof agentService.getAgent>)
    const getBindingSpy = vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({
      enabled: true,
      providerId: 'local-backend',
      browserControl: 'disabled',
      env: {},
      encryptedEnv: null
    } as ReturnType<typeof agentProviderService.getBinding>)
    const getLocalModelSpy = vi.spyOn(agentSessionService, 'getLocalModel').mockReturnValue(undefined)
    let capturedThreadMcp: Record<string, unknown> | undefined
    const poolOpenSpy = vi.fn(async (options: { threadMcp?: Record<string, unknown> }) => {
      capturedThreadMcp = options.threadMcp
      return {
        id: 'thread-shared',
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
    const launchPoolSpy = vi.spyOn(CodexSession, 'launchPool').mockReturnValue({
      open: poolOpenSpy,
      close: async () => {}
    } as unknown as ReturnType<typeof CodexSession.launchPool>)
    resolveCodexLaunchMock.mockResolvedValue({
      executable: 'codex',
      args: ['app-server'],
      env: { SOCKS_PROXY: 'socks5://127.0.0.1:7891' },
      hasExplicitOpenAiEnvOverride: false
    })
    const launch = localLaunch({
      presetId: 'codex',
      enabled: true,
      args: ['app-server'],
      env: {}
    })
    const sharedHost = new CodexSessionHost('s-shared-socks', 'a1', launch.config, launch.target, false)
    try {
      await sharedHost.start('/repo')
      expect(capturedThreadMcp).toMatchObject({
        name: 'cherry_studio',
        command: process.execPath,
        approvedTools: ['knowledge__kb_search'],
        env: expect.objectContaining({
          CHERRY_MCP_TOKEN: 'tok-shared',
          CHERRY_MCP_URL: mockLease.url,
          NODE_USE_ENV_PROXY: '0',
          SOCKS_PROXY: ''
        })
      })
      expect(capturedThreadMcp).not.toHaveProperty('envVars')
    } finally {
      await sharedHost.close()
      launchPoolSpy.mockRestore()
      getAgentSpy.mockRestore()
      getBindingSpy.mockRestore()
      getLocalModelSpy.mockRestore()
      getPathSpy.mockRestore()
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  it('rebuilds in flat mode only when SSE hot-reload introduces a tool outside approvedTools', async () => {
    const { MockApplicationUtils } = await import('@test-mocks/main/application')
    const { agentService } = await import('@data/services/AgentService')
    const { agentProviderService } = await import('@data/services/AgentProviderService')
    const { agentSessionService } = await import('@data/services/AgentSessionService')

    let liveApproved = ['knowledge__kb_search']
    const mockLease = {
      serverName: 'cherry_studio' as const,
      leaseId: 'lease-drift',
      url: 'http://127.0.0.1:43123/v1/internal/mcp/lease-drift',
      token: 'tok-drift',
      headers: { Authorization: 'Bearer tok-drift' },
      listApprovedToolNames: async () => liveApproved,
      resolveToolDisplayInfo: () => undefined,
      hasActiveSseSubscriber: () => true,
      notifyToolsChanged: async () => {},
      updateSelectedKnowledgeBaseIds: async () => {},
      dispose: async () => {}
    }
    const issueGatewayMock = vi.fn(async () => mockLease)
    MockApplicationUtils.setService('ApiGatewayService', {
      issueSessionMcpGateway: issueGatewayMock
    })
    const getAgentSpy = vi.spyOn(agentService, 'getAgent').mockReturnValue({
      id: 'a1',
      type: 'local',
      mcps: [],
      knowledgeBaseIds: ['kb-1'],
      disabledTools: [],
      configuration: {}
    } as unknown as ReturnType<typeof agentService.getAgent>)
    const getBindingSpy = vi.spyOn(agentProviderService, 'getBinding').mockReturnValue({
      enabled: true,
      providerId: 'local-backend',
      browserControl: 'disabled',
      env: {},
      encryptedEnv: null
    } as ReturnType<typeof agentProviderService.getBinding>)
    const getLocalModelSpy = vi.spyOn(agentSessionService, 'getLocalModel').mockReturnValue(undefined)

    resolveCodexLaunchMock.mockResolvedValue({
      executable: 'codex',
      args: ['app-server'],
      env: {},
      hasExplicitOpenAiEnvOverride: false
    })
    vi.spyOn(CodexSession, 'launch').mockResolvedValue({
      id: 'thread-drift',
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
    } as unknown as CodexSession)

    const launch = localLaunch({
      presetId: 'codex',
      enabled: true,
      executableOverride: 'codex',
      args: ['app-server'],
      env: {}
    })
    const host = new CodexSessionHost('s-drift', 'a1', launch.config, launch.target, false, {
      knowledgeBaseIds: ['kb-1']
    })
    try {
      await host.start('/repo')
      expect(issueGatewayMock).toHaveBeenCalledWith(expect.objectContaining({ capabilityTier: 'on-demand' }))

      // Removing a tool keeps the session current (no rebuild).
      liveApproved = []
      expect(await host.reconcile({ headless: false, knowledgeBaseIds: [] })).toBe('current')

      // Introducing a tool not present in the startup approvedTools snapshot forces rebuild in flat mode.
      liveApproved = ['knowledge__kb_search', 'ext_github__list_issues']
      expect(await host.reconcile({ headless: false, knowledgeBaseIds: ['kb-2'] })).toBe('rebuild')
    } finally {
      await host.close()
      getAgentSpy.mockRestore()
      getBindingSpy.mockRestore()
      getLocalModelSpy.mockRestore()
    }
  })

  it('resets startedFreshThread and injectedSkillsHash when thread reverts with an unknown turnId and no identity hash', async () => {
    const launch = localLaunch({
      presetId: 'codex',
      enabled: true,
      executableOverride: 'codex',
      args: ['app-server'],
      env: {}
    })
    const host = new CodexSessionHost('s-skills-revert', 'a1', launch.config, launch.target, false)
    const internal = host as unknown as {
      startedFreshThread: boolean
      context?: { id: string; runtimeMeta?: { injectedIdentityHash?: string; injectedSkillsHash?: string } }
      capabilityHost: {
        syncSkillsState(hash: string | undefined): void
        readonly currentDeliveredSkillsHash: string | undefined
      }
      skillsTurns: Array<{ turnId: string; hash: string }>
      handleThreadReverted(beforeTurnId?: string): void
    }
    try {
      internal.startedFreshThread = true
      internal.context = { id: 'ctx-1', runtimeMeta: { injectedSkillsHash: 'hash-2' } }
      internal.capabilityHost.syncSkillsState('hash-2')
      internal.skillsTurns.push({ turnId: 't1', hash: 'hash-1' }, { turnId: 't2', hash: 'hash-2' })

      // Known turnId reverts back to the surviving turn's hash and preserves startedFreshThread.
      internal.handleThreadReverted('t2')
      expect(internal.capabilityHost.currentDeliveredSkillsHash).toBe('hash-1')
      expect(internal.startedFreshThread).toBe(true)

      // Unknown turnId clears history, sets resync sentinel, and clears startedFreshThread.
      internal.handleThreadReverted('missing-turn')
      expect(internal.skillsTurns).toEqual([])
      expect(internal.startedFreshThread).toBe(false)
      expect(internal.capabilityHost.currentDeliveredSkillsHash).toBe('__resync__')
    } finally {
      await host.close()
    }
  })
})
