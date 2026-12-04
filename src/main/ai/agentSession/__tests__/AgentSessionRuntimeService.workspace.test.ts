import { mkdtemp, mkdir, readFile, realpath, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { MockMainCacheServiceUtils } from '@test-mocks/main/CacheService'
import { safeStorage } from 'electron'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { agentTable } from '@data/db/schemas/agent'
import { agentProviderAuthorizationTable } from '@data/db/schemas/agentProvider'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { jobScheduleTable } from '@data/db/schemas/job'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { ensureAgentSessionRootTx } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import { prepareClaudeBranch } from '@main/ai/runtime/claudeCode/claudeContext'
import { LocalRuntimeDriver } from '@main/ai/runtime/LocalRuntimeDriver'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import type { AgentRuntimeConnection, AgentRuntimeEvent } from '@main/ai/runtime/types'
import type { StartRuntimeTurnInput } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { protectLocalAgentEnvironment } from '@main/services/localAgentCredentials'
import type * as ShellEnv from '@main/utils/shellEnv'
import { AGENT_SESSION_COMPACTION_CACHE_KEY } from '@shared/ai/agentSessionCompaction'
import { AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY } from '@shared/ai/agentSessionRuntimeControls'
import { AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY } from '@shared/ai/agentSessionSlashCommands'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'

import { AgentSessionRuntimeService } from '../AgentSessionRuntimeService'
import { bindLocalContext, localContext, resolveLocalContext, resolveLocalLaunch } from '../localContext'

vi.mock('@main/utils/shellEnv', async (importOriginal) => ({
  ...(await importOriginal<typeof ShellEnv>()),
  getRawShellEnv: async () => ({ ...process.env })
}))

const dbh = setupTestDatabase()
const fixture = fileURLToPath(new URL('../../runtime/__tests__/fixtures/localAgent.mjs', import.meta.url))
let directory: string
let service: AgentSessionRuntimeService
let connections: AgentRuntimeConnection[]
let events: AgentRuntimeEvent[]
let release: (() => void) | undefined

beforeEach(async () => {
  BaseService.resetInstances()
  runtimeDriverRegistry.clearForTest()
  directory = await realpath(await mkdtemp(path.join(tmpdir(), 'local-workspace-')))
  await Promise.all(['A', 'B'].map((name) => mkdir(path.join(directory, name))))
  connections = []
  events = []
  service = new AgentSessionRuntimeService()
})

afterEach(async () => {
  vi.useRealTimers()
  release?.()
  release = undefined
  await service.closeSession('session')
  if (service.isReady) await service._doDestroy()
  await Promise.all(connections.map(async (connection) => connection.close()))
  runtimeDriverRegistry.clearForTest()
  MockApplicationUtils.resetServices()
  vi.restoreAllMocks()
  await rm(directory, { recursive: true, force: true })
})

function setup(protocol: 'acp' | 'codex', pauseFirst = false, scenario = 'workspace', presetId?: string) {
  dbh.db
    .insert(agentTable)
    .values({
      id: 'agent',
      type: 'local',
      name: 'Local',
      instructions: '',
      orderKey: 'a0'
    })
    .run()
  agentProviderService.setBindingTx(dbh.db, 'agent', {
    enabled: true,
    presetId: presetId ?? (protocol === 'codex' ? 'codex' : undefined),
    executableOverride: process.execPath,
    args: [fixture, protocol, scenario],
    env: { FIXTURE_LOG: path.join(directory, 'wire.jsonl') }
  })
  dbh.db
    .insert(agentWorkspaceTable)
    .values(
      ['A', 'B'].map((name) => ({
        id: name,
        name,
        path: path.join(directory, name),
        type: 'user' as const,
        orderKey: `a${name === 'A' ? 0 : 1}`
      }))
    )
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({
      id: 'session',
      agentId: 'agent',
      workspaceId: 'A',
      name: 'Session',
      orderKey: 'a0'
    })
    .run()
  const driver = new LocalRuntimeDriver()
  const gate = Promise.withResolvers<void>()
  release = gate.resolve
  const connect = driver.connect.bind(driver)
  vi.spyOn(driver, 'connect').mockImplementation(async (input) => {
    const connection = await connect(input)
    connections.push(connection)
    const push = connection.events as unknown as { push: (event: AgentRuntimeEvent) => void }
    const original = push.push.bind(push)
    push.push = (event) => {
      events.push(event)
      original(event)
    }
    if (pauseFirst && connections.length === 1) await gate.promise
    return connection
  })
  runtimeDriverRegistry.register(driver)
  return driver
}

async function assertFirstInputUsesB(protocol: 'acp' | 'codex') {
  await connections.at(-1)!.send({
    message: agentSessionMessageService.saveMessage({
      sessionId: 'session',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'cwd' }] } }
    })
  })
  await vi.waitFor(() =>
    expect(
      events.flatMap((event) =>
        event.type === 'message.parts'
          ? event.changes.flatMap((edit) => (edit.type === 'append' ? [edit.text] : []))
          : []
      )
    ).toContain(path.join(directory, 'B'))
  )
  const wire = (await readFile(path.join(directory, 'wire.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const starts = wire.filter((message) => message.method === (protocol === 'acp' ? 'session/new' : 'thread/start'))
  expect(starts.map((message) => message.params.cwd)).toEqual([path.join(directory, 'A'), path.join(directory, 'B')])
  expect(
    wire.filter((message) => ['session/load', 'session/resume', 'thread/resume'].includes(message.method))
  ).toEqual([])
  expect(connections).toHaveLength(2)
  await service.refreshSessionCommands('session')
  expect(connections).toHaveLength(2)
}

async function readAcpRequests(file = 'wire.jsonl'): Promise<
  {
    method: string
    params: { cwd?: string; sessionId?: string; prompt?: { text?: string }[]; input?: { text?: string }[] }
  }[]
> {
  return (await readFile(path.join(directory, file), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

async function sendLocalFixtureTurn(text: string) {
  const userMessage = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
  })
  const assistant = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const turn = service.beginTurn({
    sessionId: 'session',
    topicId: buildAgentSessionTopicId('session'),
    agentId: 'agent',
    agentType: 'local',
    modelId: 'runtime:agent',
    assistantMessageId: assistant.id,
    userMessage
  })
  const { stream } = service.openTurnStream({
    sessionId: 'session',
    turnId: turn.turnId,
    signal: turn.abortController.signal
  })
  for await (const event of stream) {
    if (event.type === 'error') throw event.error
  }
  service.markTurnTerminal('session', 'success', turn.turnId)
}

it('opens ACP only when the conversation becomes interactive and shares the connection with the first prompt', async () => {
  await service._doInit()
  setup('acp', true)
  const backgroundSession = agentSessionService.create(
    { agentId: 'agent', name: 'Ad hoc task', workspace: { type: 'user', workspaceId: 'A' } },
    'background'
  )
  await expect(service.setLocalSessionInteractive('window', backgroundSession.id, true)).rejects.toThrow()
  const session = agentSessionService.create({
    agentId: 'agent',
    name: 'New conversation',
    workspace: { type: 'user', workspaceId: 'B' }
  })
  expect(service.getLocalSessionView(session.id)).toMatchObject({ info: null, permissionUnavailable: true })
  await expect(stat(path.join(directory, 'wire.jsonl'))).rejects.toHaveProperty('code', 'ENOENT')

  const activated = service.setLocalSessionInteractive('window', session.id, true)
  await vi.waitFor(
    async () => {
      const starts = (await readAcpRequests()).filter(
        ({ method }) => method === 'session/new' || method === 'session/prompt'
      )
      expect(starts).toEqual([
        expect.objectContaining({
          method: 'session/new',
          params: expect.objectContaining({ cwd: session.workspace.path })
        })
      ])
    },
    { timeout: 5000 }
  )
  expect(service.getLocalSessionView(session.id)).toMatchObject({
    info: null,
    permissionUnavailable: true,
    connecting: true
  })

  const userMessage = agentSessionMessageService.saveMessage({
    sessionId: session.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'cwd' }] } }
  })
  const assistant = agentSessionMessageService.saveMessage({
    sessionId: session.id,
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const turn = service.beginTurn({
    sessionId: session.id,
    topicId: buildAgentSessionTopicId(session.id),
    agentId: 'agent',
    agentType: 'local',
    modelId: 'runtime:agent',
    assistantMessageId: assistant.id,
    userMessage
  })
  service.openTurnStream({ sessionId: session.id, turnId: turn.turnId, signal: turn.abortController.signal })
  release!()
  await activated

  await vi.waitFor(async () => {
    const requests = await readAcpRequests()
    expect(requests.filter(({ method }) => method === 'session/new')).toHaveLength(1)
    expect(requests.filter(({ method }) => method === 'session/prompt')).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ sessionId: 'native-session' }) })
    ])
  })
})

it('saves permission for a scheduled ACP conversation before starting its runtime', async () => {
  setup('acp')
  dbh.db
    .insert(jobScheduleTable)
    .values({
      id: 'schedule',
      type: 'agent.task',
      trigger: { kind: 'interval', ms: 60_000 },
      jobInputTemplate: { agentId: 'agent' },
      catchUpPolicy: { kind: 'skip-missed' }
    })
    .run()
  const session = agentSessionService.create(
    { agentId: 'agent', name: 'Scheduled conversation', workspace: { type: 'user', workspaceId: 'A' } },
    'conversation',
    'schedule'
  )
  agentService.updateAgent('agent', { configuration: { permission_mode: 'acceptEdits' } })
  expect(agentService.getAgent(session.agentId!)?.configuration?.permission_mode).toBe('acceptEdits')
  await expect(stat(path.join(directory, 'wire.jsonl'))).rejects.toHaveProperty('code', 'ENOENT')
})

it('applies the Agent permission change to open ACP sessions and uses it again after reconnect', async () => {
  await service._doInit()
  setup('acp')
  const second = agentSessionService.create({
    agentId: 'agent',
    name: 'Second conversation',
    workspace: { type: 'user', workspaceId: 'B' }
  })

  await Promise.all([
    service.setLocalSessionInteractive('window-1', 'session', true),
    service.setLocalSessionInteractive('window-2', second.id, true)
  ])
  for (const id of ['session', second.id]) {
    expect(service.getLocalSessionView(id).info?.hostPermission?.currentValue).toBe('default')
  }
  agentService.updateAgent('agent', { configuration: { permission_mode: 'acceptEdits' } })
  await vi.waitFor(() => {
    for (const id of ['session', second.id]) {
      expect(service.getLocalSessionView(id).info?.hostPermission?.currentValue).toBe('acceptEdits')
    }
  })
  expect(connections).toHaveLength(2)

  await service.closeSession(second.id)
  await service.refreshSessionCommands(second.id)
  expect(service.getLocalSessionView(second.id).info?.hostPermission?.currentValue).toBe('acceptEdits')
})

it('keeps ordinary ACP permission choices unavailable after a failed connection', async () => {
  setup('acp')
  const driver = runtimeDriverRegistry.getAgentSessionDriver('local')!
  vi.mocked(driver.connect).mockRejectedValueOnce(new Error('ACP startup failed'))

  await expect(service.setLocalSessionInteractive('window', 'session', true)).rejects.toThrow('ACP startup failed')
  expect(service.getLocalSessionView('session')).toMatchObject({ info: null, permissionUnavailable: true })
})

it('reclaims an idle ACP connection after the last interactive view leaves and restores it on return', async () => {
  await service._doInit()
  setup('acp')
  const anchor = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Existing history' }] } }
  })
  const launch = resolveLocalLaunch('session', 'agent')!
  const context = localContext('session', 'agent', anchor.id, launch.target, undefined)!
  bindLocalContext(context.id, 'native-session')
  agentSessionContextService.confirmNativeAdmission(context.id)
  await Promise.all([
    service.setLocalSessionInteractive('first-window', 'session', true),
    service.setLocalSessionInteractive('second-window', 'session', true)
  ])
  expect(service.getLocalSessionView('session').info?.resume).toBe(true)

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await service.setLocalSessionInteractive('first-window', 'session', false)
  await vi.advanceTimersByTimeAsync(5 * 60_000)
  expect(service.getLocalSessionView('session').info?.resume).toBe(true)
  await service.setLocalSessionInteractive('second-window', 'session', false)
  await vi.advanceTimersByTimeAsync(5 * 60_000)
  vi.useRealTimers()

  await vi.waitFor(() => expect(service.getLocalSessionView('session').info).toBeNull())
  expect((await readAcpRequests()).filter(({ method }) => method === 'session/load')).toHaveLength(1)
  await service.setLocalSessionInteractive('first-window', 'session', true)
  expect(
    (await readAcpRequests()).filter(({ method }) => method === 'session/load').map(({ params }) => params.sessionId)
  ).toEqual(['native-session', 'native-session'])
  expect((await readAcpRequests()).some(({ method }) => method === 'session/new' || method === 'session/prompt')).toBe(
    false
  )
})

it('does not open a cold ACP session to peek at the command catalog', async () => {
  setup('acp')
  await expect(service.listSessionCommands('session')).resolves.toEqual([])
  expect(connections).toHaveLength(0)
})

it('rejects a missing command without submitting a prompt to ACP', async () => {
  setup('acp', false, 'initial-updates')
  await service.refreshSessionCommands('session')

  await expect(
    service.runSlashCommand('session', '/removed-command', undefined, undefined, 'removed-command')
  ).resolves.toEqual({ accepted: false })
  await expect(service.runSlashCommand('session', '/plain-text')).resolves.toEqual({
    accepted: false,
    unrecognized: true
  })
  expect((await readAcpRequests()).some(({ method }) => method === 'session/prompt')).toBe(false)
})

it('leaves Skill input to the ordinary message path without opening a command connection', async () => {
  setup('acp')
  await expect(
    service.runSlashCommand('session', '/skill:review changes', undefined, undefined, 'skill:review')
  ).resolves.toEqual({ accepted: false, unrecognized: true })
  expect(connections).toHaveLength(0)
})

it('routes Antigravity Skills and planning tasks to chat and compacts only after a message', async () => {
  setup('acp', false, 'antigravity-skill', 'antigravity-acp')
  const commands = await service.refreshSessionCommands('session')
  expect(commands).toHaveLength(15)
  expect(commands.filter(({ skill }) => skill).map(({ name }) => name)).toEqual(['poteto-mode'])
  const controls = MockMainCacheServiceUtils.getSharedCacheValue(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY('session'))
  const text = '/poteto-mode  review changes'

  await expect(service.runSlashCommand('session', text)).resolves.toEqual({
    accepted: false,
    submitAsMessage: true
  })
  await expect(
    service.runSlashCommand('session', text, controls?.generation, undefined, 'poteto-mode')
  ).resolves.toEqual({ accepted: false, submitAsMessage: true })
  await expect(service.runSlashCommand('session', text, 'old-generation', undefined, 'poteto-mode')).resolves.toEqual({
    accepted: false
  })
  await expect(service.runSlashCommand('session', '/plan Review the workspace')).resolves.toEqual({
    accepted: false,
    submitAsMessage: true
  })
  await expect(service.runSlashCommand('session', '/compact')).resolves.toMatchObject({
    accepted: false,
    notice: { severity: 'info' }
  })
  expect((await readAcpRequests()).some(({ method }) => method === 'session/prompt')).toBe(false)
  agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Workspace history' }] } }
  })
  await expect(service.runSlashCommand('session', '/compact Continue the task')).resolves.toEqual({
    accepted: false,
    submitAsMessage: true
  })
  await expect(service.runSlashCommand('session', '/compact')).resolves.toMatchObject({ accepted: true })
  expect(
    (await readAcpRequests()).filter(({ method }) => method === 'session/prompt').map(({ params }) => params.prompt)
  ).toEqual([[{ type: 'text', text: '/compact' }]])
  expect(agentSessionMessageService.listSessionMessages('session').items[0]).toMatchObject({
    role: 'system',
    data: { parts: [{ type: 'data-compaction-anchor', data: { status: 'done' } }] }
  })
})

it.each(['antigravity-missing-receipt', 'antigravity-cancelled'])(
  'does not persist a completed marker for %s',
  async (scenario) => {
    setup('acp', false, scenario, 'antigravity-acp')
    agentSessionMessageService.saveMessage({
      sessionId: 'session',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Existing conversation' }] } }
    })
    await service.refreshSessionCommands('session')
    await expect(service.runSlashCommand('session', '/compact')).resolves.toMatchObject({ accepted: false })
    expect(agentSessionMessageService.listSessionMessages('session').items.map(({ role }) => role)).toEqual(['user'])
    expect((await readAcpRequests()).filter(({ method }) => method === 'session/prompt')).toHaveLength(1)
  }
)

it.each([
  ['compaction-command', undefined, 'if-reported', 'ACP retained the workspace state.'],
  ['opencode-compaction-completed-only', 'opencode', 'available', 'OpenCode retained the run state.'],
  ['grok-compaction-summary', 'grok-build', 'if-reported', 'Grok retained the latest state.']
] as const)(
  'publishes the capability and saves a reported compaction summary from %s',
  async (scenario, preset, capability, summary) => {
    setup('acp', false, scenario, preset)
    agentSessionMessageService.saveMessage({
      sessionId: 'session',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Earlier conversation' }] } }
    })
    await service.refreshSessionCommands('session')
    expect(
      MockMainCacheServiceUtils.getSharedCacheValue(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY('session'))
        ?.compactionSummary
    ).toBe(capability)
    await expect(service.runSlashCommand('session', '/compact')).resolves.toMatchObject({ accepted: true })
    await vi.waitFor(() => {
      const messages = agentSessionMessageService.listSessionMessages('session').items
      expect(messages.filter(({ role }) => role === 'user')).toHaveLength(1)
      expect(
        messages.flatMap(({ data }) => data.parts ?? []).filter(({ type }) => type === 'data-compaction-anchor')
      ).toEqual([expect.objectContaining({ data: expect.objectContaining({ status: 'done', summary }) })])
    })
    const commandMethod = preset === 'grok-build' ? '_x.ai/compact_conversation' : 'session/prompt'
    expect((await readAcpRequests()).filter(({ method }) => method === commandMethod)).toHaveLength(1)
  }
)

it.each([
  ['grok-build', 'review'],
  ['qwen', 'review'],
  ['codebuddy-code', 'review'],
  ['kiro', 'review'],
  ['kimi', 'skill:review'],
  ['pi-acp', 'skill:review'],
  ['command-code', 'skill:review'],
  ['omp', 'skill:review'],
  ['mistral-vibe', 'review'],
  ['minimax', 'review'],
  ['zcode', '$review'],
  ['devin', 'review'],
  ['cortex-code', 'review']
] as const)('distinguishes %s Skills from native controls', async (preset, name) => {
  setup('acp', false, `skill-catalog:${preset}`, preset)
  const commands = await service.refreshSessionCommands('session')

  expect(commands.filter(({ skill }) => skill)).toEqual([
    expect.objectContaining({
      name,
      description: 'Review changes',
      ...(preset === 'qwen' ? { aliases: ['review-now', 'compact'] } : {}),
      ...(preset === 'zcode' ? { aliases: ['review'] } : {})
    })
  ])
  if (preset === 'qwen') {
    await expect(service.runSlashCommand('session', '/review-now changes')).resolves.toEqual({
      accepted: false,
      submitAsMessage: true
    })
  } else if (!name.startsWith('skill:')) {
    await expect(service.runSlashCommand('session', `/${name} changes`)).resolves.toEqual({
      accepted: false,
      submitAsMessage: true
    })
  }
  await expect(service.runSlashCommand('session', '/plan Review the workspace')).resolves.toEqual({
    accepted: false,
    submitAsMessage: true
  })
  await expect(service.runSlashCommand('session', '/compact')).resolves.toMatchObject({
    accepted: false,
    notice: { severity: 'info' }
  })
  const before = await readAcpRequests()
  expect(before.filter(({ method }) => method === 'session/prompt' || method === '_x.ai/compact_conversation')).toEqual(
    []
  )
  agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Workspace history' }] } }
  })
  await expect(service.runSlashCommand('session', '/compact')).resolves.toMatchObject({ accepted: true })
  const requests = await readAcpRequests()
  const prompts = requests.filter(({ method }) => method === 'session/prompt').map(({ params }) => params.prompt)
  if (preset === 'grok-build') {
    expect(requests.filter(({ method }) => method === '_x.ai/compact_conversation')).toHaveLength(1)
    expect(prompts).toEqual([])
  } else {
    expect(prompts).toEqual([[{ type: 'text', text: '/compact' }]])
  }
})

it.each([
  { status: 'completed', appendFollowup: false, expectedRoles: ['system', 'assistant'] },
  { status: 'completed', appendFollowup: true, expectedRoles: ['system', 'user', 'assistant'] },
  { status: 'failed', appendFollowup: false, expectedRoles: ['assistant'] }
])(
  'settles standalone OpenCode compaction from its matching $status update with queued follow-up $appendFollowup',
  async ({ status, appendFollowup, expectedRoles }) => {
    setup('acp', false, `opencode-compaction-${status}`, 'opencode')
    const reply = agentSessionMessageService.saveMessage({
      sessionId: 'session',
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Previous reply' }] } }
    })
    await service.refreshSessionCommands('session')
    const key = AGENT_SESSION_COMPACTION_CACHE_KEY('session')
    const operation = service.runSlashCommand('session', '/compact')
    await vi.waitFor(() =>
      expect(MockMainCacheServiceUtils.getSharedCacheValue(key)).toMatchObject({
        status: 'compacting',
        part: { type: 'data-compaction-anchor', data: { status: 'compacting' } }
      })
    )
    const started = MockMainCacheServiceUtils.getSharedCacheValue(key)?.part
    if (appendFollowup) {
      agentSessionMessageService.saveMessage({
        sessionId: 'session',
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Queued input' }] } }
      })
    }
    await expect(operation).resolves.toMatchObject({ accepted: status === 'completed' })
    expect(MockMainCacheServiceUtils.getSharedCacheValue(key)).toMatchObject(
      status === 'completed'
        ? { status: 'idle', part: { id: started?.id, data: { status: 'done', trigger: 'manual' } } }
        : { status: 'failed', error: 'Summary rejected' }
    )
    expect(agentSessionMessageService.getSessionMessage('session', reply.id)).toMatchObject({
      status: 'success',
      data: { parts: [{ type: 'text', text: 'Previous reply' }] }
    })

    await service.closeSession('session')
    const timeline = agentSessionMessageService.listSessionMessages('session', { deferToolOutputs: true }).items
    expect(timeline.map(({ role }) => role)).toEqual(expectedRoles)
    if (status === 'completed') {
      expect(timeline[0]).toMatchObject({
        id: started?.id,
        partIds: [started?.id],
        data: { parts: [{ type: 'data-compaction-anchor', data: { status: 'done', trigger: 'manual' } }] }
      })
      expect(agentSessionMessageService.captureHead('session')).toBe(timeline[0].id)
    }
  }
)

it('rejects a command selected on a sibling branch without prompting either ACP connection', async () => {
  setup('acp', false, 'initial-updates')
  const root = agentSessionMessageService.captureHead('session')
  const saveBranch = (text: string) =>
    agentSessionMessageService.saveMessage({
      sessionId: 'session',
      parentId: root,
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
    })
  const left = saveBranch('left branch')
  agentSessionMessageService.selectBranch('session', left.id)
  await expect(service.refreshSessionCommands('session')).resolves.toEqual([
    { name: 'review', description: 'Review code', argumentHint: '' }
  ])
  const controls = MockMainCacheServiceUtils.getSharedCacheValue(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY('session'))
  expect(controls?.generation).toBeTruthy()

  const right = saveBranch('right branch')
  agentSessionMessageService.selectBranch('session', right.id)
  await expect(
    service.runSlashCommand('session', '/review', controls?.generation, undefined, 'review')
  ).resolves.toEqual({ accepted: false })
  expect((await readAcpRequests()).some(({ method }) => method === 'session/prompt')).toBe(false)
})

it('refreshes the ACP command catalog when its conversation becomes interactive', async () => {
  setup('acp')
  await service.refreshSessionCommands('session')

  const key = AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session')
  const review = { name: 'review', description: 'Review changes in this workspace', argumentHint: '' }
  vi.spyOn(connections[0], 'getSupportedCommands').mockResolvedValue([review])
  MockMainCacheServiceUtils.setSharedCacheValue(key, [{ ...review, description: 'Previous review description' }])

  await service.setLocalSessionInteractive('window', 'session', true)

  expect(MockMainCacheServiceUtils.getSharedCacheValue(key)).toEqual([review])
  expect((await readAcpRequests()).filter(({ method }) => method === 'session/new')).toHaveLength(1)
})

it('keeps retired ACP command results out of the replacement connection catalog', async () => {
  setup('acp', false, 'initial-updates')
  await service.setLocalSessionInteractive('window', 'session', true)
  const key = AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY('session')
  const review = { name: 'review', description: 'Review code', argumentHint: '' }
  await vi.waitFor(() => expect(MockMainCacheServiceUtils.getSharedCacheValue(key)).toEqual([review]))

  const lookupStarted = Promise.withResolvers<void>()
  const oldCatalog = Promise.withResolvers<(typeof review)[]>()
  vi.spyOn(connections[0], 'getSupportedCommands').mockImplementation(async () => {
    lookupStarted.resolve()
    return oldCatalog.promise
  })
  const lookup = service.refreshSessionCommands('session')
  await lookupStarted.promise

  try {
    await connections[0].close()
    await vi.waitFor(() => expect(MockMainCacheServiceUtils.getSharedCacheValue(key)).toBeUndefined())
    await service.setLocalSessionInteractive('window', 'session', true)
    await vi.waitFor(() => expect(MockMainCacheServiceUtils.getSharedCacheValue(key)).toEqual([review]))
  } finally {
    oldCatalog.resolve([{ ...review, description: 'Retired connection description' }])
  }

  await expect(lookup).resolves.toEqual([])
  expect(MockMainCacheServiceUtils.getSharedCacheValue(key)).toEqual([review])
})

it('refreshes the Codex Skill catalog over the existing session connection', async () => {
  setup('codex')
  await service.refreshSessionCommands('session')
  const commands = await service.refreshSessionCommands('session')

  expect(commands).toContainEqual(
    expect.objectContaining({ name: 'repo-skill', description: 'Repository skill from Codex', skill: true })
  )
  const controls = MockMainCacheServiceUtils.getSharedCacheValue(AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY('session'))
  expect(controls).toMatchObject({ compact: true, compactionSummary: 'unavailable' })
  await expect(
    service.runSlashCommand('session', '/repo-skill review changes', controls?.generation, undefined, 'repo-skill')
  ).resolves.toEqual({ accepted: false, submitAsMessage: true })
  const requests = await readAcpRequests()
  expect(requests.filter(({ method }) => method === 'skills/list').map(({ params }) => params)).toEqual([
    { cwds: [path.join(directory, 'A')] },
    { cwds: [path.join(directory, 'A')], forceReload: true }
  ])
  expect(requests.filter(({ method }) => method === 'thread/start')).toHaveLength(1)
  expect(requests.some(({ method }) => method === 'turn/start')).toBe(false)
})

it('rechecks the directory if it changes while reconciliation is awaiting', async () => {
  setup('acp')
  await service.refreshSessionCommands('session')
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  release = gate.resolve
  const current = connections[0].reconcile.bind(connections[0])
  vi.spyOn(connections[0], 'reconcile').mockImplementationOnce(async (input) => {
    entered.resolve()
    await gate.promise
    return current(input)
  })
  const primed = service.refreshSessionCommands('session')
  await entered.promise
  agentSessionService.setWorkspace('session', { type: 'user', workspaceId: 'B' })
  gate.resolve()
  await primed
  await assertFirstInputUsesB('acp')
})

it('opens the first native session after failed dispatches have already written transcript rows', async () => {
  setup('acp')
  for (const role of ['user', 'assistant', 'user'] as const) {
    agentSessionMessageService.saveMessage({
      sessionId: 'session',
      message: { role, status: role === 'assistant' ? 'error' : 'success', data: { parts: [] } }
    })
  }
  await service.refreshSessionCommands('session')
  const wire = (await readFile(path.join(directory, 'wire.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  expect(wire.filter((message) => message.method === 'session/new')).toHaveLength(1)
  expect(wire.some((message) => message.method === 'session/load')).toBe(false)
})

it('keeps a started conversation bound to its existing workspace', async () => {
  setup('acp')
  agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'hello' }] } }
  })
  expect(() => agentSessionService.setWorkspace('session', { type: 'user', workspaceId: 'B' })).toThrow(
    'workspace cannot be changed after messages are sent'
  )
  expect(agentSessionService.getById('session').workspace.path).toBe(path.join(directory, 'A'))
})

it.each(['acp', 'codex'] as const)('rebuilds a warmed %s session in B without resuming A', async (protocol) => {
  setup(protocol)
  await service.refreshSessionCommands('session')
  agentSessionService.setWorkspace('session', { type: 'user', workspaceId: 'B' })
  await service.refreshSessionCommands('session')
  await assertFirstInputUsesB(protocol)
})

it.each(['acp', 'codex'] as const)(
  'discards an in-flight %s connection to A after switching to B',
  async (protocol) => {
    setup(protocol, true)
    const primed = service.refreshSessionCommands('session')
    await vi.waitFor(() => expect(connections).toHaveLength(1))
    agentSessionService.setWorkspace('session', { type: 'user', workspaceId: 'B' })
    release!()
    await primed
    await assertFirstInputUsesB(protocol)
  }
)

it('switches a claimed ACP session to the new provider via fresh handoff after its Agent switches providers', async () => {
  setup('acp')
  await service.refreshSessionCommands('session')
  expect(resolveLocalContext('session')).toBeUndefined()
  const message = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first' }] } }
  })
  await connections[0].send({ message })
  const original = resolveLocalContext('session')!
  expect(original.context.nativeThreadId).toBe('native-session')
  await service.closeSession('session')

  const next = agentProviderService.setBindingTx(dbh.db, 'agent', {
    env: { FIXTURE_LOG: path.join(directory, 'new-provider.jsonl') }
  })
  await service.refreshSessionCommands('session')
  expect(service.getLocalSessionView('session').providerId).toBe(next.providerId)
  expect((await readAcpRequests()).filter(({ method }) => method === 'session/load')).toHaveLength(0)
  expect((await readAcpRequests('new-provider.jsonl')).filter(({ method }) => method === 'session/new')).toHaveLength(1)

  const followup = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'second' }] } }
  })
  await connections.at(-1)!.send({ message: followup })
  const switched = resolveLocalContext('session')!
  expect(switched.providerId).toBe(next.providerId)
  expect(switched.context.id).not.toBe(original.context.id)

  const fresh = agentSessionService.create({
    agentId: 'agent',
    name: 'New',
    workspace: { type: 'user', workspaceId: 'A' }
  })
  await service.refreshSessionCommands(fresh.id)
  expect(service.getLocalSessionView(fresh.id).providerId).toBe(next.providerId)
  expect((await readAcpRequests('new-provider.jsonl')).filter(({ method }) => method === 'session/new')).toHaveLength(2)
  await service.closeSession(fresh.id)
})

it.each([
  { accountId: 'work', profileRef: 'default-profile' },
  { accountId: 'personal', profileRef: 'another-profile' }
])('hands off existing history once after switching to $accountId / $profileRef', async (identity) => {
  setup('acp')
  const account = { methodId: 'oauth', accountId: 'personal', profileRef: 'default-profile' }
  agentProviderService.setBindingTx(dbh.db, 'agent', { account })
  await service.refreshSessionCommands('session')
  expect(resolveLocalContext('session')).toBeUndefined()
  const message = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first' }] } }
  })
  await connections[0].send({ message })
  const original = resolveLocalContext('session')!
  expect(original.context.nativeThreadId).toBe('native-session')
  await service.closeSession('session')

  const next = agentProviderService.setBindingTx(
    dbh.db,
    'agent',
    { account: { ...account, ...identity } },
    agentProviderService.getBinding('agent')
  )
  expect(next.providerId).not.toBe(original.providerId)
  await service.refreshSessionCommands('session')
  expect(service.getLocalSessionView('session').providerId).toBe(next.providerId)
  expect((await readAcpRequests()).filter(({ method }) => method === 'session/load')).toHaveLength(0)
  expect((await readAcpRequests()).filter(({ method }) => method === 'session/new')).toHaveLength(2)

  await sendLocalFixtureTurn('second')
  const switched = resolveLocalContext('session')!
  expect(switched.providerId).toBe(next.providerId)
  expect(switched.context.id).not.toBe(original.context.id)

  await sendLocalFixtureTurn('third')
  const prompts = (await readAcpRequests()).filter(({ method }) => method === 'session/prompt')
  expect(prompts[1].params.prompt?.map(({ text }) => text).join(' ')).toContain('first')
  expect(prompts[2].params.prompt?.map(({ text }) => text)).toEqual(['third'])
})

it('replaces an unclaimed ACP warmup when the Agent provider changes during startup', async () => {
  setup('acp', true)
  const opening = service.refreshSessionCommands('session')
  await vi.waitFor(() => expect(connections).toHaveLength(1))
  const next = agentProviderService.setBindingTx(dbh.db, 'agent', {
    env: { FIXTURE_LOG: path.join(directory, 'new-provider.jsonl') }
  })
  release!()
  await opening
  expect(resolveLocalContext('session')).toBeUndefined()
  expect(service.getLocalSessionView('session').providerId).toBe(next.providerId)
  const message = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first' }] } }
  })
  await connections.at(-1)!.send({ message })
  expect((await readAcpRequests()).some(({ method }) => method === 'session/prompt')).toBe(false)
  expect(
    (await readAcpRequests('new-provider.jsonl')).filter(({ method }) => method === 'session/prompt')
  ).toHaveLength(1)
  expect(resolveLocalContext('session')?.providerId).toBe(next.providerId)
})

it('reopens the same native thread after shared credential rotation, clearing and re-login', async () => {
  vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(true)
  vi.spyOn(safeStorage, 'getSelectedStorageBackend').mockReturnValue('gnome_libsecret')
  vi.spyOn(safeStorage, 'encryptString').mockImplementation((value) => Buffer.from(value).reverse())
  vi.spyOn(safeStorage, 'decryptString').mockImplementation((value) => Buffer.from(value).reverse().toString())
  setup('acp')
  const account = { methodId: 'oauth', accountId: 'same-account' }
  function saveCredential(secret?: string) {
    const env = agentProviderService.getBinding('agent')!.env
    const { encryptedEnv } = protectLocalAgentEnvironment(
      secret ? { env: { ...env, TEST_API_KEY: secret } } : { clearEnvironment: ['TEST_API_KEY'] },
      'agent'
    )
    return agentService.updateAgent('agent', {}, { encryptedLocalEnv: encryptedEnv })
  }
  const { providerId } = agentProviderService.setBindingTx(dbh.db, 'agent', { account })
  saveCredential('old-fixture-key')
  const shared = agentService.createAgentWithId('shared-agent', {
    type: 'local',
    name: 'Shared',
    model: null,
    localRuntime: { providerId, enabled: true }
  })
  const cold = agentSessionService.create({
    agentId: shared.id,
    name: 'Cold',
    workspace: { type: 'user', workspaceId: 'B' }
  })
  const remembered = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'existing history' }] } }
  })
  const launch = resolveLocalLaunch('session', 'agent')!
  const seeded = localContext('session', 'agent', remembered.id, launch.target, undefined, 'native-session')!
  agentSessionContextService.confirmNativeAdmission(seeded.id)
  await service.refreshSessionCommands('session')
  expect(connections[0].localRuntime?.env.TEST_API_KEY).toBe('old-fixture-key')

  expect(saveCredential('rotated-fixture-key')?.localRuntime).toMatchObject({ providerId, account })
  expect(connections[0].claimLocalContext?.(remembered.id)).toBe(false)
  await service.refreshSessionCommands('session')
  expect(connections[1].localRuntime?.env.TEST_API_KEY).toBe('rotated-fixture-key')
  await sendLocalFixtureTurn('after rotation')
  const afterRotation = await readAcpRequests()
  expect(
    afterRotation
      .filter(({ method }) => method === 'session/prompt')
      .map(({ params }) => params.prompt?.map(({ text }) => text))
  ).toEqual([['after rotation']])

  saveCredential()
  expect(agentProviderService.getBinding(shared.id)?.encryptedEnv).toBeNull()
  for (const id of ['session', cold.id]) {
    await expect(service.refreshSessionCommands(id)).rejects.toMatchObject({
      name: 'AuthenticationError',
      message: expect.stringMatching(/^Authentication required\b/),
      code: 'authentication-required'
    })
    expect(service.getLocalSessionView(id)).toMatchObject({ info: null, providerId })
  }
  await service.closeSession('session')
  await expect(service.refreshSessionCommands('session')).rejects.toHaveProperty('code', 'authentication-required')
  expect(await readAcpRequests()).toEqual(afterRotation)
  expect(agentSessionMessageService.getSessionMessage('session', remembered.id).data.parts).toEqual([
    { type: 'text', text: 'existing history' }
  ])
  expect(resolveLocalContext('session')?.context.id).toBe(seeded.id)

  expect(saveCredential('renewed-fixture-key')?.localRuntime?.providerId).toBe(providerId)
  await service.refreshSessionCommands('session')
  expect(connections[2].localRuntime?.env.TEST_API_KEY).toBe('renewed-fixture-key')
  const requests = await readAcpRequests()
  expect(requests.filter(({ method }) => method === 'session/new')).toHaveLength(0)
  expect(requests.filter(({ method }) => method === 'session/load').map(({ params }) => params.sessionId)).toEqual([
    'native-session',
    'native-session',
    'native-session'
  ])
  expect(resolveLocalContext('session')?.context.id).toBe(seeded.id)
  await service.closeSession(cold.id)
})

it('keeps follow-up input off the streaming connection after its authorization is cleared', async () => {
  setup('acp', false, 'rich-cancel')
  const { providerId } = agentProviderService.getBinding('agent')!
  vi.spyOn(safeStorage, 'decryptString').mockReturnValue(JSON.stringify({ TEST_API_KEY: 'old-fixture-key' }))
  dbh.db.insert(agentProviderAuthorizationTable).values({ providerId, encryptedEnv: 'fixture-envelope' }).run()
  const nextTurn = Promise.withResolvers<StartRuntimeTurnInput>()
  MockApplicationUtils.setService('AiStreamManager', { startRuntimeTurn: nextTurn.resolve })

  const userMessage = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first prompt' }] } }
  })
  const assistant = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const turn = service.beginTurn({
    sessionId: 'session',
    topicId: buildAgentSessionTopicId('session'),
    agentId: 'agent',
    agentType: 'local',
    modelId: 'runtime:agent',
    assistantMessageId: assistant.id,
    userMessage
  })
  const { stream } = service.openTurnStream({
    sessionId: 'session',
    turnId: turn.turnId,
    signal: turn.abortController.signal
  })
  await vi.waitFor(() => expect(events.some(({ type }) => type === 'message.parts')).toBe(true))
  const connection = connections[0]
  const submit = vi.fn()
  vi.spyOn(connection, 'threadInput', 'get').mockReturnValue({ followUp: { persistence: 'volatile', submit } })
  expect(agentProviderService.clearAuthorization(providerId)?.cleared).toBe(true)
  const followup = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'after clearing' }] } }
  })
  service.enqueueUserMessage('session', followup, { followUp: true })
  expect(submit).not.toHaveBeenCalled()

  const nativeEvents = connection.events as unknown as { push: (event: AgentRuntimeEvent) => void }
  nativeEvents.push({ type: 'turn-complete' })
  for await (const event of stream) {
    if (event.type === 'error') throw event.error
  }
  service.markTurnTerminal('session', 'success', turn.turnId)

  const next = await nextTurn.promise
  expect(next.taskIds).toEqual([followup.id])
  const runtime = next.request.runtime
  if (runtime?.kind !== 'agent-session') throw new Error('Expected a runtime turn')
  const queued = service.openTurnStream({
    sessionId: 'session',
    turnId: runtime.turnId,
    signal: next.abortController!.signal
  })
  const errors: unknown[] = []
  for await (const event of queued.stream) {
    if (event.type === 'error') errors.push(event.error)
  }
  expect(errors).toEqual([expect.objectContaining({ code: 'authentication-required' })])
  expect((await readAcpRequests()).filter(({ method }) => method === 'session/prompt')).toHaveLength(1)
})

it.each([
  ['acp', 'resume-lost', 'session/prompt', undefined],
  ['acp', 'resume-resource-not-found', 'session/prompt', undefined],
  ['acp', 'resume-missing-id', 'session/prompt', undefined],
  ['acp', 'resume-expired-alias-en', 'session/prompt', 'zcode'],
  ['acp', 'resume-expired-alias-zh', 'session/prompt', 'zcode'],
  ['codex', 'lost-rollout', 'turn/start', undefined]
] as const)(
  'rebuilds a missing %s thread (%s) with reference history on the first new prompt only',
  async (protocol, scenario, promptMethod, presetId) => {
    setup(protocol, false, scenario, presetId)
    const remembered = agentSessionMessageService.saveMessage({
      sessionId: 'session',
      message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Keep the blue notebook' }] } }
    })
    const launch = resolveLocalLaunch('session', 'agent')!
    const original = localContext('session', 'agent', remembered.id, launch.target, undefined, 'lost-thread')!
    agentSessionContextService.confirmNativeAdmission(original.id)
    agentSessionMessageService.saveMessage({
      sessionId: 'session',
      contextId: original.id,
      message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'Notebook saved' }] } }
    })
    await service.refreshSessionCommands('session')
    expect(resolveLocalContext('session')?.context.id).toBe(original.id)
    expect((await readAcpRequests()).some(({ method }) => method === promptMethod)).toBe(false)

    async function send(text: string) {
      const userMessage = agentSessionMessageService.saveMessage({
        sessionId: 'session',
        message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text }] } }
      })
      const assistant = agentSessionMessageService.saveMessage({
        sessionId: 'session',
        message: { role: 'assistant', status: 'pending', data: { parts: [] } }
      })
      const turn = service.beginTurn({
        sessionId: 'session',
        topicId: buildAgentSessionTopicId('session'),
        agentId: 'agent',
        agentType: 'local',
        modelId: 'runtime:agent',
        assistantMessageId: assistant.id,
        userMessage
      })
      const { stream } = service.openTurnStream({
        sessionId: 'session',
        turnId: turn.turnId,
        signal: turn.abortController.signal
      })
      for await (const event of stream) {
        if (event.type === 'error') throw event.error
      }
      service.markTurnTerminal('session', 'success', turn.turnId)
      await service.closeSession('session')
    }

    await send('What did we save?')
    expect(resolveLocalContext('session')?.context).toMatchObject({ nativeThreadId: 'native-session' })

    await send('Next question')
    const prompts = (await readAcpRequests())
      .filter(({ method }) => method === promptMethod)
      .map(({ params }) => (params.prompt ?? params.input)?.map(({ text }) => text))
    expect(prompts).toHaveLength(2)
    expect(prompts[0]?.[0]).toContain('Keep the blue notebook')
    expect(prompts[0]?.[0]).toContain('Notebook saved')
    expect(prompts[0]?.at(-1)).toBe('What did we save?')
    expect(prompts[1]).toEqual(['Next question'])
    expect(agentSessionMessageService.getSessionMessage('session', remembered.id).data.parts).toEqual([
      { type: 'text', text: 'Keep the blue notebook' }
    ])
  }
)

it('keeps an unchanged ACP warmup and rejects changed model or credentials at first input', async () => {
  setup('acp', true)
  const account = { methodId: 'native', accountId: 'test-account' }
  agentProviderService.setBindingTx(dbh.db, 'agent', { account })
  const opening = service.refreshSessionCommands('session')
  await vi.waitFor(() => expect(connections).toHaveLength(1))
  const unchanged = agentProviderService.setBindingTx(dbh.db, 'agent', { enabled: true })
  release!()
  await opening
  expect((await readAcpRequests()).filter(({ method }) => method === 'session/new')).toHaveLength(1)

  const message = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first' }] } }
  })

  const rotated = agentProviderService.setBindingTx(dbh.db, 'agent', {
    account,
    encryptedEnv: 'different-sealed-credentials'
  })
  expect(rotated.providerId).toBe(unchanged.providerId)
  expect(connections[0].claimLocalContext?.(message.id)).toBe(false)

  const edited = agentProviderService.setBindingTx(dbh.db, 'agent', {
    account,
    encryptedEnv: null,
    nativeModel: 'new-model'
  })
  expect(edited.providerId).toBe(unchanged.providerId)
  expect(connections[0].claimLocalContext?.(message.id)).toBe(false)
  expect(resolveLocalContext('session')).toBeUndefined()
})

it('supersedes a prior Claude root only after a real post-/clear local prompt is admitted', async () => {
  await service._doInit()
  setup('acp')
  const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
  const hClaude = agentSessionContextService.activateContext(
    prepareClaudeBranch('session', directory, 'cc-before-local', rootId).id,
    'cc-before-local',
    { supersedeSession: false }
  ).activated
  const u1 = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: rootId,
    contextId: hClaude.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'before clear' }] } }
  })
  const a1 = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: u1.id,
    contextId: hClaude.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'claude reply' }] } }
  })
  const clearMsg = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: a1.id,
    message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
  })
  agentSessionMessageService.selectBranch('session', clearMsg.id)

  await service.refreshSessionCommands('session')
  expect(agentSessionContextService.context(hClaude.id).status).toBe('active')
  expect(resolveLocalContext('session')).toBeUndefined()

  const userMessage = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: clearMsg.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first local prompt' }] } }
  })
  const assistant = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: userMessage.id,
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const turn = service.beginTurn({
    sessionId: 'session',
    topicId: buildAgentSessionTopicId('session'),
    agentId: 'agent',
    agentType: 'local',
    modelId: 'runtime:agent',
    assistantMessageId: assistant.id,
    userMessage
  })
  const { stream } = service.openTurnStream({
    sessionId: 'session',
    turnId: turn.turnId,
    signal: turn.abortController.signal
  })
  for await (const event of stream) {
    if (event.type === 'error') throw event.error
  }
  for (const listener of turn.listeners) {
    await listener.onDone?.({
      status: 'success',
      isTopicDone: true,
      finalMessage: { id: assistant.id, role: 'assistant', parts: [{ type: 'text', text: 'local reply' }] }
    })
  }

  expect(agentSessionContextService.context(hClaude.id).status).toBe('reclaimable')
  expect(resolveLocalContext('session')?.context).toMatchObject({ status: 'active', handoffStatus: 'none' })
})

it('keeps a prior Claude transcript claimed through post-/clear Codex /review until a prompt is admitted', async () => {
  await service._doInit()
  setup('codex')
  const rootId = application.get('DbService').withWriteTx((tx) => ensureAgentSessionRootTx(tx, 'session'))
  const hClaude = agentSessionContextService.activateContext(
    prepareClaudeBranch('session', '', 'cc-before-review', rootId).id,
    'cc-before-review',
    { supersedeSession: false }
  ).activated
  const u1 = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: rootId,
    contextId: hClaude.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'before clear' }] } }
  })
  const a1 = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: u1.id,
    contextId: hClaude.id,
    message: { role: 'assistant', status: 'success', data: { parts: [{ type: 'text', text: 'claude reply' }] } }
  })
  const clearMsg = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: a1.id,
    message: { role: 'system', status: 'success', data: { parts: [{ type: 'data-clear', data: {} }] } }
  })
  agentSessionMessageService.selectBranch('session', clearMsg.id)

  MockApplicationUtils.setService('AiStreamManager', {
    startRuntimeTurn: (turnInput: {
      topicId: string
      request: { messageId?: string; runtime?: { kind: string; sessionId: string; turnId: string } }
      abortController?: AbortController
      listeners: Array<{
        onDone?: (result: {
          status: 'success'
          isTopicDone: true
          finalMessage: { id: string; role: 'assistant'; parts: Array<{ type: 'text'; text: string }> }
        }) => Promise<void> | void
      }>
    }) => {
      void (async () => {
        const runtime = turnInput.request.runtime
        if (!runtime || runtime.kind !== 'agent-session') return
        const { stream } = service.openTurnStream({
          sessionId: runtime.sessionId,
          turnId: runtime.turnId,
          signal: turnInput.abortController?.signal ?? new AbortController().signal
        })
        for await (const event of stream) {
          if (event.type === 'error') throw event.error
        }
        for (const listener of turnInput.listeners) {
          await listener.onDone?.({
            status: 'success',
            isTopicDone: true,
            finalMessage: {
              id: turnInput.request.messageId!,
              role: 'assistant',
              parts: [{ type: 'text', text: 'review output' }]
            }
          })
        }
      })()
      return { topicId: turnInput.topicId }
    }
  })

  await service.refreshSessionCommands('session')
  await expect(service.runSlashCommand('session', '/review', undefined, undefined, 'review')).resolves.toMatchObject({
    accepted: true
  })
  await vi.waitFor(() => expect(events).toContainEqual({ type: 'autonomous-turn-state', state: 'finished' }))
  await vi.waitFor(() => expect(service.isSessionBusy('session')).toBe(false))
  expect((await readAcpRequests()).some(({ method }) => method === 'review/start')).toBe(true)
  expect(agentSessionContextService.context(hClaude.id).status).toBe('active')
  expect(agentSessionContextService.isNativeThreadClaimed('claude-code', 'cc-before-review')).toBe(true)

  const userMessage = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: clearMsg.id,
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'first codex prompt' }] } }
  })
  const assistant = agentSessionMessageService.saveMessage({
    sessionId: 'session',
    parentId: userMessage.id,
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const turn = service.beginTurn({
    sessionId: 'session',
    topicId: buildAgentSessionTopicId('session'),
    agentId: 'agent',
    agentType: 'local',
    modelId: 'runtime:agent',
    assistantMessageId: assistant.id,
    userMessage
  })
  const { stream } = service.openTurnStream({
    sessionId: 'session',
    turnId: turn.turnId,
    signal: turn.abortController.signal
  })
  for await (const event of stream) {
    if (event.type === 'error') throw event.error
  }
  for (const listener of turn.listeners) {
    await listener.onDone?.({
      status: 'success',
      isTopicDone: true,
      finalMessage: { id: assistant.id, role: 'assistant', parts: [{ type: 'text', text: 'codex reply' }] }
    })
  }

  expect(agentSessionContextService.context(hClaude.id).status).toBe('reclaimable')
  expect(agentSessionContextService.isNativeThreadClaimed('claude-code', 'cc-before-review')).toBe(false)
  expect(resolveLocalContext('session')?.context).toMatchObject({ status: 'active', handoffStatus: 'none' })
})
