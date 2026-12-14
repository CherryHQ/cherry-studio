import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

import {
  createSdkMcpServer,
  startup,
  tool,
  type SDKUserMessage,
  type SpawnOptions
} from '@anthropic-ai/claude-agent-sdk'
import { childTimeline } from '@test-helpers/childTimeline'
import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { isToolUIPart } from 'ai'
import { eq, sql } from 'drizzle-orm'
import sharp from 'sharp'
import { afterEach, expect, it, vi } from 'vitest'

import { application } from '@application'
import { runtimeId, type InputState } from '@cherrystudio/agent-runtime'
import type { ClaudeThreadHandle } from '@cherrystudio/agent-runtime-claude-code'
import { agentTable } from '@data/db/schemas/agent'
import { agentGlobalSkillTable } from '@data/db/schemas/agentGlobalSkill'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentSessionContextTable } from '@data/db/schemas/agentSessionContext'
import {
  agentSessionMessagePartTable,
  agentSessionMessageTable as sessionMessagesTable,
  agentSessionToolOutputTable
} from '@data/db/schemas/agentSessionMessage'
import { agentSkillTable } from '@data/db/schemas/agentSkill'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentMcpServerTable } from '@data/db/schemas/assistantRelations'
import { mcpServerTable } from '@data/db/schemas/mcpServer'
import { userModelTable } from '@data/db/schemas/userModel'
import { userProviderTable } from '@data/db/schemas/userProvider'
import { agentService } from '@data/services/AgentService'
import { savedChildView } from '@data/services/agentSessionChildArchive'
import { agentSessionContextService as contexts } from '@data/services/AgentSessionContextService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { readStoredAgentSessionPath } from '@data/services/agentSessionMessageTree'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import { ChildThreadProjection } from '@main/ai/agentSession/ChildThreadProjection'
import { bindNativeInput } from '@main/ai/agentSession/nativeSubmission'
import { RootMessageProjection } from '@main/ai/agentSession/RootMessageProjection'
import { readSessionHistory } from '@main/ai/agentSession/sessionHistory'
import { ThreadMessageProjection } from '@main/ai/agentSession/ThreadMessageProjection'
import { createAssistantFileAttachmentHandle } from '@main/ai/messages/assistantFileAttachments'
import { prepareClaudeBranch, reserveClaudeBranchTx } from '@main/ai/runtime/claudeCode/claudeContext'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AiStreamManager, type StartRuntimeTurnInput } from '@main/ai/streamManager/AiStreamManager'
import { pipeMessageStream } from '@main/ai/streamManager/pipeMessageStream'
import { toolApprovalRegistry } from '@main/ai/toolApproval/ToolApprovalRegistry'
import { createClaudeAgentToolPolicySnapshot } from '@main/ai/tools/adapters/claudeCode/agentTools'
import { serializeError } from '@main/ai/utils/serializeError'
import { BaseService } from '@main/core/lifecycle/BaseService'
import { isMac } from '@main/core/platform'
import { aiHandlers } from '@main/ipc/handlers/ai'
import { getSentryLogContext } from '@shared/utils/sentry'

import { ClaudeFeed } from '../../../../../../packages/agent-runtime-claude-code/src/observation'
import { ClaudeOwner } from '../../../../../../packages/agent-runtime-claude-code/src/owner'
import { fixture, spawnChild } from '../../../../../../packages/agent-runtime-claude-code/tests/nativeFixture'
import { assistantMessage, wireProcess } from '../../../../../../packages/agent-runtime-claude-code/tests/wireFixture'
import type { AgentRuntimeConnection, AgentRuntimeEvent, AgentRuntimeConnectInput } from '../../types'
import type * as AgentSessionWarmup from '../agentSessionWarmup'
import { ClaudeCodeProcessManager } from '../ClaudeCodeProcessManager'
import { ClaudeCodeRuntimeDriver } from '../ClaudeCodeRuntimeDriver'
import { buildMcpToolMetadata } from '../mcpCatalog'
import type { ClaudeCodeProcessDiagnostics } from '../processExitDiagnostics'
import { createClaudeCodeQueryOptions } from '../queryOptions'
import type * as SettingsBuilder from '../settingsBuilder'
import type { ToolApprovalEmitterHolder } from '../types'

// Live tests start the CLI with its sandbox on; Linux CI jobs that install its dependencies set this flag.
const hostCanSandbox = isMac || process.env.AGENT_SANDBOX_LINUX_TESTS === '1'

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
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
  MockApplicationUtils.resetServices()
  vi.clearAllMocks()
})

async function desktop(options: Parameters<typeof fixture>[0] = {}) {
  MockApplicationUtils.setService('ClaudeCodeWarmQueryManager', { consume: ports.consume })
  MockApplicationUtils.setService('ClaudeCodeProcessManager', { spawn: ports.spawn })
  MockApplicationUtils.setService('ClaudeCodeSessionStateService', { disposeToolPolicySnapshot: vi.fn() })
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
    connectionConfig: {
      rebuildSignature: 'native-test',
      live: { toolPolicy: { permissionMode: null, disabledTools: [], mcps: [] } }
    },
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
  return { ...test, sessionId, input, connect, events, wait, nativeInputs }
}

function setupBackgroundReply(test: Awaited<ReturnType<typeof desktop>>, reconcile = false) {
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
      if (!reconcile) vi.spyOn(connection, 'reconcile').mockResolvedValue('current')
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
    abort: () => {},
    pauseRuntimeTurn: () => false
  })
  cleanups.push(async () => {
    await service.closeSession(test.sessionId)
    runtimeDriverRegistry.clearForTest()
    BaseService.resetInstances()
  })
  return { agentId, modelId, service, unexpected } as const
}

it.each(['A idle Stop', 'B MCP rebuild'])(
  '%s with large Claude history',
  async (scenario) => {
    const reportScale = process.env.CHERRY_27170_SCALE === 'report'
    const serverId = 'catalog'
    const toolName = `mcp__${serverId}__lookup`
    const toolCallId = 'toolu_historical'
    const toolOutput = 'Historical tool output '.repeat(5000)
    let toolOutputBytes = Buffer.byteLength(toolOutput)
    const test = await desktop({
      mcpServers: {
        [serverId]: createSdkMcpServer({
          name: serverId,
          tools: [tool('lookup', 'Look up an entry', {}, async () => ({ content: [{ type: 'text', text: 'Found' }] }))]
        })
      }
    })
    const { agentId, modelId, service } = setupBackgroundReply(test, true)
    MockApplicationUtils.setService('AiStreamManager', new AiStreamManager())
    MockApplicationUtils.setService('McpCatalogService', {
      listTools: () => [{ id: toolName, name: 'lookup', description: 'Look up an entry' }]
    })
    MockApplicationUtils.setService('McpRuntimeService', { getConnectedServerInstructions: () => undefined })
    MockApplicationUtils.setService('ApiGatewayService', {
      getInternalGatewayOrigin: () => test.options.env?.ANTHROPIC_BASE_URL
    })
    MockApplicationUtils.setService('ClaudeCodeTraceBridgeService', { prepareTrace: async () => undefined })
    dbh.db.insert(mcpServerTable).values({ id: serverId, name: 'Original catalog', type: 'inMemory' }).run()
    dbh.db.insert(agentMcpServerTable).values({ agentId, mcpServerId: serverId }).run()
    dbh.db
      .update(userProviderTable)
      .set({
        defaultChatEndpoint: 'anthropic-messages',
        endpointConfigs: { 'anthropic-messages': { baseUrl: test.options.env?.ANTHROPIC_BASE_URL } }
      })
      .where(eq(userProviderTable.providerId, 'native-test'))
      .run()
    const request = await ports.build()
    ports.build.mockImplementation(
      async (
        sessionId,
        _resume,
        model,
        reasoningEffort,
        fastMode,
        knowledgeBaseIds,
        serviceTier,
        headless,
        permissionMode
      ) => {
        const config = await ports.derive(
          sessionId,
          model,
          reasoningEffort,
          fastMode,
          knowledgeBaseIds,
          serviceTier,
          headless,
          permissionMode
        )
        if (!config.ok)
          throw mockMainLoggerService.warn.mock.calls.at(-1)?.[1]?.error ?? new Error('Unroutable fixture')
        return {
          ...request,
          connectionConfig: config.config,
          settings: {
            ...request.settings,
            mcpToolMetadata: await buildMcpToolMetadata(agentService.getAgent(agentId)!)
          }
        }
      }
    )

    const sessionId = test.sessionId
    const topicId = `agent-session:${sessionId}`
    const context = prepareClaudeBranch(sessionId, test.configDir)
    const nativeId = context.nativeThreadId!
    contexts.activateContext(context.id, nativeId, { supersedeSession: false })
    const history: Array<{ id: string; sources: string[] }> = []
    const native: Array<
      | ReturnType<typeof assistantMessage>
      | {
          type: 'user'
          uuid: string
          message: SDKUserMessage['message']
        }
    > = []
    for (let turn = 0; turn < 160; turn++) {
      const user = test.input(`Historical prompt ${turn}`).message
      bindNativeInput(sessionId, context.id, user)
      native.push({
        type: 'user',
        uuid: user.id,
        message: { role: 'user', content: `Historical prompt ${turn}` }
      })
      const reply = messages.saveMessage({
        sessionId,
        message: { role: 'assistant', status: 'success', data: { parts: [] } }
      })
      dbh.db.transaction((tx) => messages.stampMessageContextTx(tx, sessionId, [reply.id], context.id))
      const answer = assistantMessage(
        nativeId,
        Array.from({ length: 50 }, (_, part) => ({
          type: 'text' as const,
          text: `Historical answer ${turn}.${part}`.padEnd(reportScale ? 1480 : 0, ' File content from the archive.'),
          citations: null
        }))
      )
      answer.message.id = `msg_history_${turn}`
      const sources = [answer.uuid]
      if (turn < 3 || reportScale) {
        const callId = turn === 0 ? toolCallId : `toolu_history_${turn}`
        const result = `Read result for turn ${turn}\n`
        const output =
          turn === 0
            ? toolOutput
            : reportScale
              ? result.padEnd(turn % 4 === 0 ? 36000 : 2400, ' Archived file line.\n')
              : result
        if (turn !== 0) toolOutputBytes += Buffer.byteLength(output)
        const first = assistantMessage(nativeId, [
          ...(turn === 0
            ? [{ type: 'thinking' as const, thinking: 'Historical reasoning', signature: 'fixture' }]
            : []),
          {
            type: 'tool_use',
            id: callId,
            name: turn === 0 ? toolName : turn === 2 && !reportScale ? 'mcp__removed__legacy' : 'Read',
            input: turn === 0 ? { lookup: 'history' } : { file_path: `/workspace/history-${turn}.txt` }
          }
        ])
        first.message.id = turn === 0 ? 'msg_historical_tool' : `msg_history_tool_${turn}`
        first.message.stop_reason = 'tool_use'
        native.push(first, {
          type: 'user',
          uuid: randomUUID(),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: callId, content: output }] }
        })
        sources.unshift(first.uuid)
      }
      native.push(answer)
      history.push({ id: user.id, sources: [] }, { id: reply.id, sources })
    }
    const archiveDir = path.join(
      test.configDir,
      'projects',
      (await realpath(test.options.cwd)).replace(/[^a-zA-Z0-9]/g, '-')
    )
    await mkdir(archiveDir, { recursive: true })
    await writeFile(
      path.join(archiveDir, `${nativeId}.jsonl`),
      native
        .map((entry, index) =>
          JSON.stringify({
            ...entry,
            isSidechain: false,
            sessionId: nativeId,
            cwd: test.options.cwd,
            parentUuid: native[index - 1]?.uuid ?? null,
            timestamp: new Date(1700000000000 + index).toISOString()
          })
        )
        .join('\n') + '\n'
    )

    const seed = await test.connect(nativeId, undefined, true, { sessionId, agentId, modelId })
    const initial = await test.wait('message-projection', (event) => event.projection.messages.length >= 320)
    const sources = new Map(initial.projection.messages.map((message) => [message.id, message]))
    const projection = new RootMessageProjection(context.id, { lastPos: messages.lastTimelinePosition(sessionId) })
    for (const reply of history.filter(({ sources }) => sources.length)) {
      const parts = reply.sources.map((id) => sources.get(id)!)
      expect(parts.every(Boolean)).toBe(true)
      projection.accept(
        { contextId: context.id, messages: parts, live: reply.sources, removed: [], replaces: {} },
        reply.id
      )
      messages.replaceMessageParts(sessionId, reply.id, projection.partBody(reply.id), projection.checkpoint())
    }
    await seed.close()
    const entryConnection = () => service['ensureSessionConnection'](sessionId)
    const connection = (await entryConnection())!
    await connection.drainChildWrites!()
    await new Promise<void>((resolve) => setImmediate(resolve))

    const reasoning = { startedAt: 1700000000000, thinkingMs: 270 }
    const firstReply = history[1].id
    const stored = () =>
      readStoredAgentSessionPath(dbh.db, sessionId).map(
        ({ id }) => [id, messages.getStoredMessageParts(sessionId, id)] as const
      )
    const ledger = new RootMessageProjection(context.id, { lastPos: messages.lastTimelinePosition(sessionId) })
    const first = sources.get(history[1].sources[0])!
    ledger.accept({
      contextId: context.id,
      live: [],
      removed: [],
      replaces: {},
      refresh: [first.id],
      messages: [
        {
          ...first,
          parts: first.parts.map((part) =>
            part.type === 'reasoning'
              ? { ...part, providerMetadata: { ...part.providerMetadata, cherry: reasoning } }
              : part
          )
        }
      ]
    })
    messages.replaceMessageParts(sessionId, firstReply, ledger.partBody(firstReply), ledger.checkpoint())
    const before = stored()
    const storedToolOutputs = () =>
      dbh.db
        .select({
          toolCallId: agentSessionToolOutputTable.toolCallId,
          partId: agentSessionToolOutputTable.partId,
          output: agentSessionToolOutputTable.output
        })
        .from(agentSessionToolOutputTable)
        .where(eq(agentSessionToolOutputTable.sessionId, sessionId))
        .orderBy(agentSessionToolOutputTable.toolCallId, agentSessionToolOutputTable.partId)
        .all()
        .filter((output) => output.toolCallId !== toolCallId)
    const beforeToolOutputs = reportScale ? storedToolOutputs() : undefined
    const partCount = before.reduce((sum, [, parts]) => sum + parts.length, 0)
    const partPayloadBytes = reportScale
      ? dbh.db
          .select({ bytes: sql<number>`sum(length(cast(${agentSessionMessagePartTable.payload} as blob)))` })
          .from(agentSessionMessagePartTable)
          .where(eq(agentSessionMessagePartTable.sessionId, sessionId))
          .get()!.bytes
      : undefined
    expect(before.map(([id]) => id)).toEqual(history.map(({ id }) => id))
    expect(history.length).toBeGreaterThanOrEqual(300)
    expect(partCount).toBeGreaterThanOrEqual(8000)
    expect(JSON.stringify(before[1])).toContain('$deferredToolResult')
    expect(JSON.stringify(before[1])).toContain('"thinkingMs":270')
    const entry = service['entries'].get(sessionId)!
    const prediction = new AbortController()
    entry.prediction = { replyId: firstReply, modelId, controller: prediction, result: new Promise(() => {}) }

    const runtimeEvents = service as unknown as {
      handleRuntimeEvent(entry: unknown, event: AgentRuntimeEvent): void | Promise<void>
    }
    using observed = vi.spyOn(runtimeEvents, 'handleRuntimeEvent')
    using interrupt = vi.spyOn(connection, 'interrupt')
    using close = vi.spyOn(connection, 'close')
    using closeForEdit = vi.spyOn(connection, 'closeForEdit')
    using refresh = vi.spyOn(ClaudeOwner.prototype, 'refresh')
    using replace = vi.spyOn(messages, 'replaceMessageParts')
    using saveProjection = reportScale ? vi.spyOn(contexts, 'saveRootProjectionTx') : undefined
    const lag = monitorEventLoopDelay({ resolution: 1 })
    async function measure(label: string, action: () => Promise<void>) {
      for (const spy of [observed, interrupt, close, closeForEdit, refresh, replace]) spy.mockClear()
      saveProjection?.mockClear()
      lag.enable()
      await new Promise((resolve) => setTimeout(resolve, 5))
      lag.reset()
      const started = performance.now()
      let elapsedMs: number
      try {
        await action()
        elapsedMs = Math.round(performance.now() - started)
        await new Promise((resolve) => setTimeout(resolve, 5))
      } finally {
        lag.disable()
      }
      const stats = {
        elapsedMs,
        maxEventLoopDelayMs: Math.round(lag.max / 1e6),
        interrupt: interrupt.mock.calls.length,
        close: close.mock.calls.length,
        closeForEdit: closeForEdit.mock.calls.length,
        refresh: refresh.mock.calls.length,
        replaceMessageParts: replace.mock.calls.length,
        fullRootProjections: observed.mock.calls.filter(
          ([, event]) =>
            event.type === 'message-projection' && !event.toolOwner && event.projection.messages.length >= 320
        ).length
      }
      const rootCheckpointBytes = saveProjection?.mock.calls.map(([, , checkpoint]) =>
        Buffer.byteLength(JSON.stringify(checkpoint.root))
      )
      console.info(
        label,
        JSON.stringify({
          messages: history.length,
          parts: partCount,
          ...stats,
          ...(reportScale && {
            partPayloadBytes,
            toolOutputBytes,
            deferredNonMcpOutputs: beforeToolOutputs?.length,
            saveRootProjectionTx: rootCheckpointBytes?.length,
            rootCheckpointBytes
          })
        })
      )
      return stats
    }
    async function continueOn(current: AgentRuntimeConnection) {
      observed.mockClear()
      const input = test.input('Continue the session')
      await current.send(input)
      const continuation = await test.request()
      expect(JSON.stringify(continuation.body.messages).match(/Historical prompt 159/g)).toHaveLength(1)
      continuation.reply.block({ type: 'text', text: 'Continuation received' })
      continuation.reply.finish()
      await expect.poll(() => observed.mock.calls.some(([, event]) => event.type === 'turn-complete')).toBe(true)
      expect(observed.mock.calls.filter(([, event]) => event.type === 'error')).toEqual([])
    }
    if (scenario === 'A idle Stop') {
      const stats = await measure(scenario, async () => {
        await aiHandlers['ai.stream.abort']({ topicId }, { senderId: null })
      })
      expect(prediction.signal.aborted).toBe(true)
      if (reportScale) expect.soft(stats.elapsedMs).toBeLessThan(1000)
      // Interactive Stop interrupts the foreground and keeps the process, so it replays nothing.
      expect.soft(stats).toMatchObject({
        interrupt: 1,
        close: 0,
        closeForEdit: 0,
        refresh: 0,
        replaceMessageParts: 0,
        fullRootProjections: 0
      })
      expect.soft(stored()).toEqual(before)
      const next = (await entryConnection())!
      expect.soft(next).toBe(connection)
      await continueOn(next)
      return
    }

    using reconcile = vi.spyOn(connection, 'reconcile')
    let rebuilt: AgentRuntimeConnection | undefined
    const stats = await measure(scenario, async () => {
      dbh.db.update(mcpServerTable).set({ name: 'Renamed catalog' }).where(eq(mcpServerTable.id, serverId)).run()
      rebuilt = await entryConnection()
      await rebuilt!.drainChildWrites!()
      await new Promise<void>((resolve) => setImmediate(resolve))
    })
    if (reportScale) expect(stats.maxEventLoopDelayMs).toBeLessThan(5000)
    await expect(reconcile.mock.results[0].value).resolves.toBe('rebuild')
    expect(rebuilt).not.toBe(connection)
    const after = stored()
    const ids = (snapshot: ReturnType<typeof stored>) =>
      snapshot.map(([id, parts]) => [id, parts.map(({ partId }) => partId)])
    expect(ids(after)).toEqual(ids(before))
    expect(after.slice(2)).toEqual(before.slice(2))
    expect(after[1][1].filter(({ payload }) => payload.type !== 'dynamic-tool')).toEqual(
      before[1][1].filter(({ payload }) => payload.type !== 'dynamic-tool')
    )
    if (reportScale) expect(storedToolOutputs()).toEqual(beforeToolOutputs)
    const rebuiltParts = messages.getSessionMessage(sessionId, firstReply).data.parts
    expect(rebuiltParts?.find((part) => part.type === 'dynamic-tool')).toMatchObject({
      title: 'Renamed catalog: lookup',
      output: { content: toolOutput, metadata: { serverId, serverName: 'Renamed catalog' } }
    })
    expect
      .soft(rebuiltParts?.find((part) => part.type === 'reasoning'))
      .toMatchObject({ providerMetadata: { cherry: reasoning } })
    if (!reportScale) {
      const legacyParts = messages.getSessionMessage(sessionId, history[5].id).data.parts
      expect(
        legacyParts?.find((part) => part.type === 'dynamic-tool' && part.toolCallId === 'toolu_history_2')
      ).toMatchObject({
        title: 'removed: legacy',
        output: { metadata: { type: 'mcp', name: 'legacy', serverName: 'removed', serverId: 'removed' } }
      })
      expect(stats).toMatchObject({
        interrupt: 0,
        close: 1,
        closeForEdit: 1,
        refresh: 2,
        replaceMessageParts: 1,
        fullRootProjections: 1
      })
    }

    await continueOn(rebuilt!)
  },
  120000
)

it.each(['current Stop', 'baseline Stop'] as const)(
  '%s retires a disconnected idle Claude owner before the next send',
  async (scenario) => {
    const test = await desktop()
    const { service } = setupBackgroundReply(test, true)
    const processManager = new ClaudeCodeProcessManager()
    MockApplicationUtils.setService('ClaudeCodeProcessManager', processManager)
    MockApplicationUtils.setService('AiStreamManager', new AiStreamManager())
    MockApplicationUtils.setService('ClaudeCodeTraceBridgeService', { prepareTrace: async () => undefined })
    using spawn = vi.spyOn(processManager, 'spawn')
    let sourceLost = false
    const deliverClose = Promise.withResolvers<void>()
    const observe = ClaudeFeed.prototype.observe
    // Hold the terminal batch so Stop runs after native loss and before Main retires the connection.
    using feed = vi
      .spyOn(ClaudeFeed.prototype, 'observe')
      .mockImplementation(function (this: ClaudeFeed, sink, recover) {
        return observe.call(
          this,
          async (batch) => {
            if (batch.events.some((event) => event.type === 'closed' && event.reason === 'source-lost')) {
              sourceLost = true
              await deliverClose.promise
            }
            return sink(batch)
          },
          recover
        )
      })
    const runtimeEvents = service as unknown as {
      handleRuntimeEvent(entry: unknown, event: AgentRuntimeEvent): void | Promise<void>
    }
    using observed = vi.spyOn(runtimeEvents, 'handleRuntimeEvent')
    const sessionId = test.sessionId
    const first = test.input('First prompt')
    const connection = (await service['ensureSessionConnection'](sessionId))!
    await connection.send(first)
    const request = await test.request()
    request.reply.block({ type: 'text', text: 'First answer' })
    request.reply.finish()
    await connection.drainChildWrites!()
    expect(connection.isIdleForStop?.()).toBe(true)
    expect(service.isSessionBusy(sessionId)).toBe(false)
    expect(spawn).toHaveBeenCalledOnce()
    expect(feed).toHaveBeenCalled()

    const interrupt = connection.interrupt!.bind(connection)
    using retire = vi.spyOn(connection, 'interrupt').mockImplementation(() => {
      deliverClose.resolve()
      return interrupt()
    })
    using close = vi.spyOn(connection, 'closeForEdit')
    using reconcile = vi.spyOn(connection, 'reconcile')
    const { connectionConfig } = await ports.build()
    try {
      const child = spawn.mock.results[0].value
      expect(child.kill('SIGTERM')).toBe(true)
      await expect.poll(() => sourceLost).toBe(true)
      expect(spawn.mock.calls[0][1]?.terminalReason).toBeDefined()
      const idleAfterExit = connection.isIdleForStop?.()
      if (scenario === 'baseline Stop') Object.defineProperty(connection, 'isIdleForStop', { value: undefined })
      await aiHandlers['ai.stream.abort']({ topicId: `agent-session:${sessionId}` }, { senderId: null })
      const retired = close.mock.calls.length

      await ports.derive.withImplementation(
        async () => ({ ok: true, config: connectionConfig }),
        async () => {
          const next = (await service['ensureSessionConnection'](sessionId))!
          const outcome = await Promise.resolve(next.send(test.input('Next prompt'))).then(
            () => 'acknowledged',
            (error: Error) => error.message
          )
          console.info(scenario, {
            idleAfterExit,
            retired,
            reusedConnection: next === connection,
            reconcile: await reconcile.mock.results[0]?.value,
            send: outcome
          })
          expect(outcome).toBe('acknowledged')
          expect(retire).toHaveBeenCalledOnce()
          expect(retired).toBe(1)
          expect(next).not.toBe(connection)
        }
      )
    } finally {
      deliverClose.resolve()
    }
    const nextRequest = await test.request()
    expect(JSON.stringify(nextRequest.body.messages)).toContain('Next prompt')
    nextRequest.reply.block({ type: 'text', text: 'Next answer' })
    nextRequest.reply.finish()
    await expect.poll(() => observed.mock.calls.filter(([, event]) => event.type === 'turn-complete').length).toBe(2)
    expect(spawn).toHaveBeenCalledTimes(2)
  },
  30000
)

it.each(['native active', 'run active', 'pending submission', 'exited before stderr drain'] as const)(
  'interrupts and closes a host-idle headless Claude connection with %s',
  async (condition) => {
    const test = await desktop()
    const { service } = setupBackgroundReply(test)
    MockApplicationUtils.setService('ClaudeCodeTraceBridgeService', { prepareTrace: async () => undefined })
    const connection = (await service['ensureSessionConnection'](test.sessionId))!
    // Headless Stop retires the process; an interactive one keeps it, covered by the Stop-scope tests.
    vi.spyOn(connection, 'retainOnStop', 'get').mockReturnValue(false)
    const state = connection as unknown as {
      handle: ClaudeThreadHandle
      runActive: boolean
      pendingSubmissions: number
      processDiagnostics: ClaudeCodeProcessDiagnostics
    }
    await connection.drainChildWrites!()
    expect(connection.isIdleForStop?.()).toBe(true)
    using nativeState = vi.spyOn(state.handle.claude, 'state')
    if (condition === 'native active') {
      const idle = state.handle.claude.state()
      nativeState.mockReturnValue({ ...idle, active: true })
    }
    if (condition === 'run active') state.runActive = true
    if (condition === 'pending submission') state.pendingSubmissions = 1
    if (condition === 'exited before stderr drain') {
      state.processDiagnostics.exitCode = 0
      expect(state.processDiagnostics.terminalReason).toBeUndefined()
      expect(connection.isIdleForStop?.()).toBe(false)
    }
    expect(service.isSessionBusy(test.sessionId)).toBe(false)
    using interrupt = vi.spyOn(connection, 'interrupt')
    using close = vi.spyOn(connection, 'closeForEdit')

    await service.stopSession(test.sessionId, 'user-requested')

    expect(interrupt).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  }
)

/** Opens every reply Main starts on its own, as the renderer would; resolves with each reply id. */
function openWakeRows(service: AgentSessionRuntimeService, sessionId: string): Array<Promise<string>> {
  const wakes: Array<Promise<string>> = []
  MockApplicationUtils.setService('AiStreamManager', {
    getInteractionWindow: () => undefined,
    retireToolApproval: () => false,
    drainRuntimeReply: async () => {},
    abort: () => {},
    pauseRuntimeTurn: () => false,
    startRuntimeTurn: (input: StartRuntimeTurnInput) => {
      const runtime = input.request.runtime
      if (runtime?.kind !== 'agent-session' || !input.abortController) throw new Error('Expected agent reply')
      const wake = service.openTurnStream({ sessionId, turnId: runtime.turnId, signal: input.abortController.signal })
      if (wake.kind !== 'messages') throw new Error('Expected message stream')
      const id = input.request.messageId!
      wakes.push(
        pipeMessageStream(
          wake,
          input.abortController.signal,
          { id, role: 'assistant' },
          () => {},
          () => {},
          () => {}
        )
          .then(async (result) => {
            for (const listener of input.listeners)
              await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
          })
          .then(() => id)
      )
    }
  })
  return wakes
}

function assistantRows(sessionId: string) {
  return dbh.db
    .select()
    .from(sessionMessagesTable)
    .where(eq(sessionMessagesTable.sessionId, sessionId))
    .all()
    .filter((row) => row.role === 'assistant')
}

function replyTexts(sessionId: string, id: string) {
  return messages
    .getSessionMessage(sessionId, id)
    .data.parts?.filter((part) => part.type === 'text')
    .map((part) => part.text)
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

it('settles an interactive Main reply and opens one bottom row per SDK background notification', async () => {
  const test = await desktop()
  const { agentId, modelId, service } = setupBackgroundReply(test)
  const wakes = openWakeRows(service, test.sessionId)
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
    userMessage: user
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
  request.reply.block(spawnChild('toolu_review_a', true))
  request.reply.block(spawnChild('toolu_review_b', true))
  request.reply.finish('tool_use')
  const requests = [await test.request(), await test.request(), await test.request()]
  const parent = requests.find((value) => JSON.stringify(value.body.messages).includes('tool_result'))!
  const children = requests.filter((value) => value !== parent)
  parent.reply.block({ type: 'text', text: 'Delegated reviews' })
  parent.reply.finish()
  const launched = await reading
  expect(launched.threw).toBeUndefined()
  for (const listener of handle.listeners)
    await listener.onDone({ status: 'success', finalMessage: launched.finalMessage })
  expect(service.isSessionBusy(test.sessionId)).toBe(false)

  for (const [index, child] of children.entries()) {
    child.reply.block({ type: 'text', text: `Child ${index} finding` })
    child.reply.finish()
    const notification = await test.request()
    notification.reply.block({ type: 'text', text: index === 0 ? 'First review received' : 'Final combined summary' })
    notification.reply.finish()
    await expect.poll(() => wakes.length, { timeout: 15000 }).toBe(index + 1)
    await wakes[index]
  }
  const ids = await Promise.all(wakes)
  expect(assistantRows(test.sessionId).map((row) => [row.id, row.parentId])).toEqual([
    [reply.id, user.id],
    [ids[0], reply.id],
    [ids[1], ids[0]]
  ])
  expect([reply.id, ...ids].map((id) => replyTexts(test.sessionId, id))).toEqual([
    ['Delegated reviews'],
    ['First review received'],
    ['Final combined summary']
  ])
  await expect.poll(() => service.isSessionBusy(test.sessionId)).toBe(false)
}, 30000)

it('settles an interactive Main reply and opens a bottom row when its background shell finishes', async () => {
  const test = await desktop({
    permissionMode: 'bypassPermissions',
    allowDangerouslySkipPermissions: true,
    tools: ['Bash']
  })
  const { agentId, modelId, service } = setupBackgroundReply(test)
  const wakes = openWakeRows(service, test.sessionId)
  const user = test.input('Start the build in the background').message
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
    userMessage: user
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
  request.reply.block({
    type: 'tool_use',
    id: 'toolu_build',
    name: 'Bash',
    input: {
      command: `node -e "setTimeout(() => console.log('build done'), 500)"`,
      description: 'Build',
      run_in_background: true
    }
  })
  request.reply.finish('tool_use')
  const launched = await test.request()
  launched.reply.block({ type: 'text', text: 'Build started' })
  launched.reply.finish()
  const settled = await reading
  expect(settled.threw).toBeUndefined()
  for (const listener of handle.listeners)
    await listener.onDone({ status: 'success', finalMessage: settled.finalMessage })
  expect(service.isSessionBusy(test.sessionId)).toBe(false)

  const notification = await test.request()
  expect(JSON.stringify(notification.body.messages)).toContain('build done')
  notification.reply.block({ type: 'text', text: 'Build finished' })
  notification.reply.finish()
  await expect.poll(() => wakes.length, { timeout: 15000 }).toBe(1)
  const wake = await wakes[0]
  expect(assistantRows(test.sessionId).map((row) => [row.id, row.parentId])).toEqual([
    [reply.id, user.id],
    [wake, reply.id]
  ])
  expect(replyTexts(test.sessionId, reply.id)).toEqual(['Build started'])
  expect(replyTexts(test.sessionId, wake)).toEqual(['Build finished'])
}, 30000)

it('asks for a background child approval after its reply settled, naming the child as a background task', async () => {
  const holder: ToolApprovalEmitterHolder = {}
  let sessionId = ''
  const test = await desktop({
    tools: ['Agent', 'Bash'],
    allowedTools: ['Agent'],
    agents: { probe: { description: 'Adapter child', prompt: 'Run the command.', tools: ['Bash'], model: 'inherit' } },
    canUseTool: (toolName, input, opts) =>
      new Promise((resolve) => {
        const approvalId = randomUUID()
        toolApprovalRegistry.register({
          approvalId,
          sessionId,
          toolCallId: opts.toolUseID,
          toolName,
          originalInput: input,
          presentation: 'message',
          signal: opts.signal,
          resolve: (decision) =>
            resolve(
              decision.approved ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Denied' }
            )
        })
        const parentToolCallId = opts.agentID ? holder.launchingCallOf?.(opts.agentID) : undefined
        holder.emit?.({
          approvalId,
          toolCallId: opts.toolUseID,
          toolName,
          input,
          presentation: 'message',
          ...(parentToolCallId && { providerMetadata: { cherry: { parentToolCallId } } })
        })
      })
  })
  sessionId = test.sessionId
  const built = await ports.build()
  ports.build.mockResolvedValue({ ...built, settings: { ...built.settings, approvalEmitter: holder } })
  const { agentId, modelId, service } = setupBackgroundReply(test)
  const wakes = openWakeRows(service, test.sessionId)
  const user = test.input('Write the marker in the background').message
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
    userMessage: user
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
  request.reply.block(spawnChild('toolu_bg', true))
  request.reply.finish('tool_use')
  const launched = [await test.request(), await test.request()]
  const parent = launched.find((value) => JSON.stringify(value.body.messages).includes('tool_result'))!
  const child = launched.find((value) => value !== parent)!
  parent.reply.block({ type: 'text', text: 'Started the marker task' })
  parent.reply.finish()
  const settled = await reading
  for (const listener of handle.listeners)
    await listener.onDone({ status: 'success', finalMessage: settled.finalMessage })
  expect(service.isSessionBusy(test.sessionId)).toBe(false)

  child.reply.block({
    type: 'tool_use',
    id: 'toolu_marker',
    name: 'Bash',
    input: { command: 'touch marker.txt', description: 'Write the marker' }
  })
  child.reply.finish('tool_use')
  const approvalPart = () =>
    assistantRows(test.sessionId).flatMap((row) =>
      (messages.getSessionMessage(test.sessionId, row.id).data.parts ?? []).flatMap((part) =>
        isToolUIPart(part) && part.toolCallId === 'toolu_marker' && part.approval ? [{ row: row.id, part }] : []
      )
    )[0]
  await expect.poll(approvalPart, { timeout: 15000 }).toBeDefined()
  const { row, part } = approvalPart()
  expect(row).not.toBe(reply.id)
  expect(part.callProviderMetadata?.cherry?.parentToolCallId).toBe('toolu_bg')
  expect(
    messages
      .getSessionMessage(test.sessionId, reply.id)
      .data.parts?.some(
        (launcherPart) =>
          launcherPart.type === 'data-agent-task-event' &&
          launcherPart.data.toolUseId === 'toolu_bg' &&
          launcherPart.data.isBackgrounded === true
      )
  ).toBe(true)

  expect(service.respondToolApproval(part.approval!.id, { approved: true }, row)).toEqual({ ok: true })
  const ran = await test.request()
  expect(JSON.stringify(ran.body.messages)).toContain('toolu_marker')
  expect(existsSync(path.join(test.options.cwd, 'marker.txt'))).toBe(true)
  ran.reply.block({ type: 'text', text: 'Marker written' })
  ran.reply.finish()
  const wake = await test.request()
  wake.reply.block({ type: 'text', text: 'The marker task finished' })
  wake.reply.finish()
  await expect.poll(() => wakes.length, { timeout: 15000 }).toBe(1)
  expect(replyTexts(test.sessionId, await wakes[0])).toEqual(['The marker task finished'])
}, 30000)

it('keeps a background subagent running when Stop ends a later Main turn and its foreground child', async () => {
  const test = await desktop({ perTaskStopAffordance: true })
  const { agentId, modelId, service } = setupBackgroundReply(test)
  const wakes = openWakeRows(service, test.sessionId)
  const turn = (text: string) => {
    const user = test.input(text).message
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
      userMessage: user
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
    return { reply, handle, reading }
  }

  const first = turn('Run a background review')
  const root = await test.request()
  root.reply.block(spawnChild('toolu_background', true))
  root.reply.finish('tool_use')
  const launched = [await test.request(), await test.request()]
  const parent = launched.find((value) => JSON.stringify(value.body.messages).includes('tool_result'))!
  const background = launched.find((value) => value !== parent)!
  parent.reply.block({ type: 'text', text: 'Review started' })
  parent.reply.finish()
  const settled = await first.reading
  for (const listener of first.handle.listeners)
    await listener.onDone({ status: 'success', finalMessage: settled.finalMessage })

  const second = turn('Check the details in the foreground')
  const request = await test.request()
  request.reply.block(spawnChild('toolu_foreground', false))
  request.reply.finish('tool_use')
  const foreground = await test.request()
  second.handle.abortController.abort('user-requested')
  // The interrupted native result lands before the renderer stream reports its pause.
  await service.stopSession(test.sessionId, 'user-requested')
  await foreground.reply.closed
  const stopped = await second.reading
  for (const listener of second.handle.listeners)
    await listener.onPaused({ status: 'paused', finalMessage: stopped.finalMessage })
  expect(messages.getSessionMessage(test.sessionId, second.reply.id).status).toBe('paused')
  expect(service.isSessionBusy(test.sessionId)).toBe(false)
  expect(test.children.every((child) => child.exitCode === null && child.signalCode === null)).toBe(true)

  background.reply.block({ type: 'text', text: 'Background finding' })
  background.reply.finish()
  const notification = await test.request()
  expect(JSON.stringify(notification.body.messages)).toContain('Background finding')
  notification.reply.block({ type: 'text', text: 'Review received' })
  notification.reply.finish()
  await expect.poll(() => wakes.length, { timeout: 15000 }).toBe(1)
  const wake = await wakes[0]
  expect(assistantRows(test.sessionId).find((row) => row.id === wake)?.parentId).toBe(second.reply.id)
  expect(replyTexts(test.sessionId, wake)).toEqual(['Review received'])
}, 30000)

it('runs a turn on the process a background subagent holds after a rebuild-requiring change, then rebuilds', async () => {
  const test = await desktop()
  const { agentId, modelId, service } = setupBackgroundReply(test)
  const wakes = openWakeRows(service, test.sessionId)
  const turn = (text: string) => {
    const user = test.input(text).message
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
      userMessage: user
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
    ).then(async (result) => {
      for (const listener of handle.listeners)
        await listener.onDone({ status: 'success', finalMessage: result.finalMessage })
      return result
    })
    return { reply, reading }
  }

  const first = turn('Run a background review')
  const root = await test.request()
  root.reply.block(spawnChild('toolu_background', true))
  root.reply.finish('tool_use')
  const launched = [await test.request(), await test.request()]
  const parent = launched.find((value) => JSON.stringify(value.body.messages).includes('tool_result'))!
  const background = launched.find((value) => value !== parent)!
  parent.reply.block({ type: 'text', text: 'Review started' })
  parent.reply.finish()
  await first.reading
  expect(ports.spawn).toHaveBeenCalledOnce()

  // A setting such as the workspace changed: this process no longer matches the session's configuration.
  const connection = service['currentConnection'](service['entries'].get(test.sessionId)!)!
  vi.mocked(connection.reconcile).mockResolvedValue('rebuild')
  const second = turn('Answer while the review runs')
  const answer = await test.request()
  expect(JSON.stringify(answer.body.messages)).toContain('Answer while the review runs')
  answer.reply.block({ type: 'text', text: 'Answered on the running process' })
  answer.reply.finish()
  await second.reading
  expect(replyTexts(test.sessionId, second.reply.id)).toEqual(['Answered on the running process'])
  expect(ports.spawn).toHaveBeenCalledOnce()
  expect(test.children.every((child) => child.exitCode === null && child.signalCode === null)).toBe(true)

  background.reply.block({ type: 'text', text: 'Background finding' })
  background.reply.finish()
  const notification = await test.request()
  expect(JSON.stringify(notification.body.messages)).toContain('Background finding')
  notification.reply.block({ type: 'text', text: 'Review received' })
  notification.reply.finish()
  await expect.poll(() => wakes.length, { timeout: 15000 }).toBe(1)
  expect(replyTexts(test.sessionId, await wakes[0])).toEqual(['Review received'])

  // The work has ended, so the next message rebuilds on a new process.
  await expect.poll(() => service.heldConnectionModel(test.sessionId)).toBeUndefined()
  const third = turn('Continue with the new settings')
  const rebuilt = await test.request()
  expect(JSON.stringify(rebuilt.body.messages)).toContain('Continue with the new settings')
  rebuilt.reply.block({ type: 'text', text: 'Rebuilt' })
  rebuilt.reply.finish()
  await third.reading
  expect(ports.spawn).toHaveBeenCalledTimes(2)
}, 30000)

it('stops a background subagent and closes the process without opening a result row', async () => {
  const test = await desktop()
  const { agentId, modelId, service } = setupBackgroundReply(test)
  const wakes = openWakeRows(service, test.sessionId)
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
    userMessage: user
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
  const root = await test.request()
  root.reply.block(spawnChild('toolu_background', true))
  root.reply.finish('tool_use')
  const launched = [await test.request(), await test.request()]
  const parent = launched.find((value) => JSON.stringify(value.body.messages).includes('tool_result'))!
  const background = launched.find((value) => value !== parent)!
  parent.reply.block({ type: 'text', text: 'Review started' })
  parent.reply.finish()
  const settled = await reading
  for (const listener of handle.listeners)
    await listener.onDone({ status: 'success', finalMessage: settled.finalMessage })
  await expect.poll(() => service.heldConnectionModel(test.sessionId)).toBeDefined()
  MockApplicationUtils.setService('ClaudeCodeWarmQueryManager', { consume: ports.consume, close: async () => {} })

  await service.stopBackgroundWork(test.sessionId)

  await background.reply.closed
  expect(service.inspect(test.sessionId)).toBeUndefined()
  expect(test.children.every((child) => child.exitCode !== null || child.signalCode !== null)).toBe(true)
  expect(wakes).toHaveLength(0)
  expect(assistantRows(test.sessionId).map((row) => row.id)).toEqual([reply.id])
  const cards = messages
    .getSessionMessage(test.sessionId, reply.id)
    .data.parts?.filter((part) => part.type === 'data-agent-task-event')
  expect(cards?.map((card) => card.data.status)).toEqual(['stopped'])
}, 30000)

it('shows a steer the model never read as not sent after Stop', async () => {
  const test = await desktop()
  const { agentId, modelId, service, unexpected } = setupBackgroundReply(test)
  const user = test.input('Start a long answer').message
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
    userMessage: user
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
  request.reply.block({ type: 'text', text: 'Streaming' })
  await expect.poll(() => test.nativeInputs.findLast((input) => input.inputId === user.id)?.facts).toContain('placed')
  const steer = test.input('Steered follow-up').message
  service.enqueueUserMessage(test.sessionId, steer)
  await expect.poll(() => test.nativeInputs.findLast((input) => input.inputId === steer.id)?.facts).toContain('queued')

  handle.abortController.abort('user-requested')
  await service.stopSession(test.sessionId, 'user-requested')
  const stopped = await reading
  for (const listener of handle.listeners)
    await listener.onPaused({ status: 'paused', finalMessage: stopped.finalMessage })
  await expect.poll(() => messages.getSessionMessage(test.sessionId, steer.id).status).toBe('paused')
  expect(messages.getSessionMessage(test.sessionId, reply.id).status).toBe('paused')
  expect(assistantRows(test.sessionId).map((row) => row.id)).toEqual([reply.id])
  expect(unexpected).toEqual([])
  expect(service.isSessionBusy(test.sessionId)).toBe(false)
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

it('expands explicit skill chips through Claude send and steer while model invocation stays restricted', async () => {
  const target = 'ask-matt'
  const ordinary = 'ordinary'
  const promptText = 'Use the ask-matt skill.'
  const prompt = `${promptText} Help with this type.`

  async function skillDesktop(userOnly: boolean) {
    const test = await desktop({
      settingSources: ['project'],
      tools: ['Skill'],
      allowedTools: ['Skill'],
      skills: [target, ordinary]
    })
    const workspace = test.options.cwd
    for (const name of [target, ordinary]) {
      const directory = path.join(workspace, '.claude', 'skills', name)
      await mkdir(directory, { recursive: true })
      await writeFile(
        path.join(directory, 'SKILL.md'),
        `---
name: ${name}
description: A native test skill.
disable-model-invocation: ${name === target && userOnly}
---
Instructions for ${name}.
`
      )
    }
    const agentId = randomUUID()
    dbh.db
      .insert(agentTable)
      .values({ id: agentId, type: 'claude-code', name: 'Agent', instructions: '', orderKey: 'a0' })
      .run()
    dbh.db.update(agentSessionTable).set({ agentId }).where(eq(agentSessionTable.id, test.sessionId)).run()
    const connection = await test.connect(undefined, undefined, true, {
      sessionId: test.sessionId,
      agentId,
      modelId: 'native-test::claude-sonnet-4-6'
    })
    const skillPath = path.join(workspace, '.claude', 'skills', target, 'SKILL.md')
    return { ...test, connection, skillPath }
  }

  type Desktop = Awaited<ReturnType<typeof desktop>>
  type Request = Awaited<ReturnType<Desktop['request']>>

  function currentText(request: Request) {
    const content = request.body.messages.findLast((message) => message.role === 'user')?.content
    return typeof content === 'string'
      ? content
      : content?.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
  }

  async function invokeSkill(test: Desktop, request: Request, name: string) {
    const id = `toolu_skill_${name}`
    request.reply.block({ type: 'tool_use', name: 'Skill', id, input: { skill: name } })
    request.reply.finish('tool_use')
    const response = await test.request()
    const result = response.body.messages
      .flatMap(({ content }) => (typeof content === 'string' ? [] : content))
      .find((block) => block.type === 'tool_result' && block.tool_use_id === id)
    expect(result).toBeDefined()
    return { response, result }
  }

  const test = await skillDesktop(true)
  const selected = () =>
    messages.saveMessage({
      sessionId: test.sessionId,
      message: {
        role: 'user',
        status: 'success',
        data: {
          parts: [
            {
              type: 'text',
              text: prompt,
              providerMetadata: {
                cherry: {
                  composer: {
                    version: 1,
                    tokens: [
                      { kind: 'skill', id: 'skill:ask-matt', label: 'ask-matt', promptText, index: 0, textOffset: 0 }
                    ]
                  }
                }
              }
            }
          ]
        }
      }
    })

  const first = selected()
  await test.connection.send({ message: first, context: [{ type: 'text', text: 'Historical requirement' }] })
  const sent = await test.request()
  expect(currentText(sent)).toContain('Historical requirement')
  expect(currentText(sent)).toContain(JSON.stringify(test.skillPath))
  expect(currentText(sent)).toContain('Help with this type.')
  sent.reply.block({ type: 'text', text: 'Initial response' })
  sent.reply.finish()
  await test.wait('turn-complete')

  const second = selected()
  bindNativeInput(test.sessionId, test.connection.contextId!, second)
  await expect(
    test.connection.threadInput!.steer!.submit({
      inputId: runtimeId(second.id),
      message: second,
      systemReminder: true
    })
  ).resolves.toMatchObject({ status: 'acknowledged' })
  const steered = await test.request()
  expect(currentText(steered)).toContain('The user sent the following message:')
  expect(currentText(steered)).toContain(JSON.stringify(test.skillPath))
  expect(currentText(steered)).toContain('Help with this type.')
  steered.reply.block({ type: 'text', text: 'Steer response' })
  steered.reply.finish()
  await expect
    .poll(() => test.events.filter((event) => event.type === 'turn-complete').length, { timeout: 15000 })
    .toBe(2)
  for (const { id, data } of [first, second]) {
    expect(messages.getSessionMessage(test.sessionId, id).data.parts).toEqual(data.parts)
  }

  await test.connection.send(test.input(prompt))
  const plain = await test.request()
  expect(currentText(plain)).toContain(prompt)
  expect(currentText(plain)).not.toContain(JSON.stringify(test.skillPath))
  const rejected = await invokeSkill(test, plain, target)
  expect(rejected.result).toMatchObject({ is_error: true })
  const control = await invokeSkill(test, rejected.response, ordinary)
  expect(control.result).not.toHaveProperty('is_error', true)
  control.response.reply.block({ type: 'text', text: 'Tool checks complete' })
  control.response.reply.finish()

  if (!/disable-model-invocation|user.invocable|only.*(?:user|manual)/i.test(JSON.stringify(rejected.result))) {
    const sameName = await skillDesktop(false)
    await sameName.connection.send(sameName.input(prompt))
    const enabled = await invokeSkill(sameName, await sameName.request(), target)
    expect(enabled.result).not.toHaveProperty('is_error', true)
    enabled.response.reply.block({ type: 'text', text: 'Same-name tool check complete' })
    enabled.response.reply.finish()
    await sameName.wait('turn-complete')
  }
  await expect
    .poll(() => test.events.filter((event) => event.type === 'turn-complete').length, { timeout: 15000 })
    .toBe(3)
  expect(test.events.filter((event) => event.type === 'error')).toEqual([])
}, 90000)

it('expands an installed managed skill chip outside cwd while model invocation stays restricted', async () => {
  const target = 'managed-ask-matt'
  const managedRoot = await realpath(await mkdtemp(path.join(tmpdir(), 'cherry-managed-skills-')))
  cleanups.push(() => rm(managedRoot, { recursive: true, force: true }))
  const getPathSpy = vi.spyOn(application, 'getPath')
  const defaultGetPath = getPathSpy.getMockImplementation()
  getPathSpy.mockImplementation((key, file) => {
    if (key === 'feature.agents.skills') return file ? path.join(managedRoot, file) : managedRoot
    return defaultGetPath ? defaultGetPath(key, file) : path.resolve('/mock', key, file ?? '')
  })
  cleanups.push(async () => {
    if (defaultGetPath) getPathSpy.mockImplementation(defaultGetPath)
    else getPathSpy.mockRestore()
  })

  const test = await desktop({
    settingSources: ['user'],
    tools: ['Skill'],
    allowedTools: ['Skill'],
    skills: [target]
  })
  const skillContent = `---
name: ${target}
description: A managed user-only skill.
disable-model-invocation: true
---
Managed instructions.
`
  const managedSkillDir = path.join(managedRoot, target)
  const managedSkillPath = path.join(managedSkillDir, 'SKILL.md')
  await mkdir(managedSkillDir, { recursive: true })
  await writeFile(managedSkillPath, skillContent)
  // Mirror into CLAUDE_CONFIG_DIR/skills so the real Claude SDK enforces disable-model-invocation from user settings.
  const mirrorDir = path.join(test.configDir, 'skills', target)
  await mkdir(mirrorDir, { recursive: true })
  await writeFile(path.join(mirrorDir, 'SKILL.md'), skillContent)

  const agentId = randomUUID()
  dbh.db
    .insert(agentTable)
    .values({ id: agentId, type: 'claude-code', name: 'Agent', instructions: '', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentGlobalSkillTable)
    .values({ id: target, folderName: target, name: target, source: 'local', isEnabled: true, contentHash: 'test' })
    .run()
  dbh.db.insert(agentSkillTable).values({ agentId, skillId: target, isEnabled: true }).run()
  dbh.db.update(agentSessionTable).set({ agentId }).where(eq(agentSessionTable.id, test.sessionId)).run()

  const connection = await test.connect(undefined, undefined, true, {
    sessionId: test.sessionId,
    agentId,
    modelId: 'native-test::claude-sonnet-4-6'
  })
  const promptText = `Use the ${target} skill.`
  const prompt = `${promptText} Help with this type.`
  const selected = messages.saveMessage({
    sessionId: test.sessionId,
    message: {
      role: 'user',
      status: 'success',
      data: {
        parts: [
          {
            type: 'text',
            text: prompt,
            providerMetadata: {
              cherry: {
                composer: {
                  version: 1,
                  tokens: [{ kind: 'skill', id: `skill:${target}`, label: target, promptText, index: 0, textOffset: 0 }]
                }
              }
            }
          }
        ]
      }
    }
  })

  await connection.send({ message: selected })
  const sent = await test.request()
  const sentContent = sent.body.messages.findLast((message) => message.role === 'user')?.content
  const sentText =
    typeof sentContent === 'string'
      ? sentContent
      : sentContent?.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
  expect(sentText).toContain(JSON.stringify(managedSkillPath))
  expect(sentText).toContain('Help with this type.')
  sent.reply.block({ type: 'text', text: 'Managed skill response' })
  sent.reply.finish()
  await test.wait('turn-complete')

  await connection.send(test.input(prompt))
  const plain = await test.request()
  const toolCallId = `toolu_skill_${target}`
  plain.reply.block({ type: 'tool_use', name: 'Skill', id: toolCallId, input: { skill: target } })
  plain.reply.finish('tool_use')
  const toolResponse = await test.request()
  const toolResult = toolResponse.body.messages
    .flatMap(({ content }) => (typeof content === 'string' ? [] : content))
    .find((block) => block.type === 'tool_result' && block.tool_use_id === toolCallId)
  expect(toolResult).toMatchObject({ is_error: true })
  toolResponse.reply.block({ type: 'text', text: 'Tool rejected' })
  toolResponse.reply.finish()
  await expect
    .poll(() => test.events.filter((event) => event.type === 'turn-complete').length, { timeout: 15000 })
    .toBe(2)
  expect(test.events.filter((event) => event.type === 'error')).toEqual([])
}, 60000)

it.runIf(hostCanSandbox)('re-checks sandbox settings before each turn on a live connection', async () => {
  const test = await desktop()
  const request = await ports.build()
  ports.build.mockResolvedValue({
    ...request,
    options: { ...request.options, sandbox: { enabled: true }, settingSources: ['project'] }
  })
  const connection = await test.connect()
  const settingsFile = path.join(test.options.cwd, '.claude', 'settings.json')
  await mkdir(path.dirname(settingsFile), { recursive: true })

  await writeFile(settingsFile, JSON.stringify({ sandbox: { excludedCommands: ['gh *'] } }))
  await expect(connection.send(test.input('Check the GitHub login'))).rejects.toThrow('projectSettings: sandbox')

  await writeFile(settingsFile, JSON.stringify({}))
  await expect(connection.send(test.input('List the workspace'))).resolves.toBeUndefined()
})

it.runIf(hostCanSandbox)(
  're-checks sandbox settings before a steer on a live turn and rejects a refused steer before dispatch',
  async () => {
    const test = await desktop()
    const request = await ports.build()
    ports.build.mockResolvedValue({ ...request, options: { ...request.options, sandbox: { enabled: true } } })
    const connection = await test.connect()
    await connection.send(test.input('Start the diagnosis'))
    const active = await test.request()
    const steer = (text: string) => {
      const input = test.input(text)
      bindNativeInput(test.sessionId, connection.contextId!, input.message)
      return {
        id: input.message.id,
        result: connection.threadInput!.steer!.submit({
          inputId: runtimeId(input.message.id),
          ...input,
          systemReminder: true
        })
      }
    }

    const accepted = steer('Use the revised requirement')
    await expect(accepted.result).resolves.toMatchObject({ status: 'acknowledged' })
    await expect
      .poll(() =>
        test.nativeInputs.some((state) => state.inputId === accepted.id && state.facts.includes('dispatch-started'))
      )
      .toBe(true)

    const control = ClaudeOwner.prototype.control
    using settings = vi.spyOn(ClaudeOwner.prototype, 'control')
    const refusals = [
      {
        text: 'Steer under a changed policy tier',
        reported: {
          status: 'confirmed',
          value: { effective: {}, sources: [{ source: 'policySettings', settings: { sandbox: { enabled: false } } }] }
        },
        evidence: 'policySettings: sandbox'
      },
      {
        text: 'Steer with unreadable settings',
        reported: {
          status: 'unknown',
          error: { operation: 'settings', code: 'native-error', message: 'Claude Code settings: native-error' }
        },
        evidence: 'did not report the settings it loaded'
      }
    ]
    for (const { text, reported, evidence } of refusals) {
      settings.mockImplementation(function (this: ClaudeOwner, ...args: Parameters<ClaudeOwner['control']>) {
        return args[1] === 'settings' ? Promise.resolve(reported as never) : control.apply(this, args)
      })
      const refused = steer(text)

      await expect(refused.result).resolves.toMatchObject({
        status: 'rejected',
        error: { code: 'not-dispatched', message: expect.stringContaining(evidence) }
      })
      expect(test.nativeInputs.some((state) => state.inputId === refused.id)).toBe(false)
    }

    active.reply.finish()
  }
)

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

    if (kind === 'external') {
      const followUp = 'What color was the image?'
      await connection.send(test.input(followUp))
      const replay = await test.request()
      const users = replay.body.messages.filter((message) => message.role === 'user')
      const imagePrompt = users.findIndex(
        ({ content }) =>
          Array.isArray(content) && content.some((part) => part.type === 'text' && part.text === 'Describe this image')
      )
      expect(users[imagePrompt]?.content).toContainEqual({ type: 'image', source: image.source })
      const followUpPrompt = users.findIndex(
        ({ content }) =>
          content === followUp ||
          (Array.isArray(content) && content.some((part) => part.type === 'text' && part.text === followUp))
      )
      expect(followUpPrompt).toBeGreaterThan(imagePrompt)
      replay.reply.block({ type: 'text', text: 'The image is blue' })
      replay.reply.finish()
      await expect.poll(() => test.events.filter((event) => event.type === 'turn-complete').length).toBe(2)
    }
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
  const imageBuffer = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#123456' } })
    .png()
    .toBuffer()
  const image = imageBuffer.toString('base64')
  const imageAttachment = `${test.options.cwd}/diagram.png`
  await writeFile(imageAttachment, imageBuffer)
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
            { type: 'file', mediaType: 'image/png', filename: 'diagram.png', url: pathToFileURL(imageAttachment).href },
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
  expect(sentText).toContain(`"diagram.png": ${path.resolve(imageAttachment)}`)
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

it('re-evaluates pending tool approvals during reconcile while keeping AskUserQuestion pending', async () => {
  const modelId = 'native-test::claude-sonnet-4-6'
  const { permissionMode, allowDangerouslySkipPermissions } = createClaudeCodeQueryOptions({
    modelId,
    settings: { permissionMode: 'default' }
  })
  const test = await desktop({ permissionMode, allowDangerouslySkipPermissions, tools: ['Write'] })
  const agentId = randomUUID()
  dbh.db
    .insert(agentTable)
    .values({ id: agentId, type: 'claude-code', name: 'Agent', instructions: '', orderKey: 'a0' })
    .run()
  const agent = agentService.getAgent(agentId)!
  const snapshot = await createClaudeAgentToolPolicySnapshot({
    ...agent,
    configuration: { ...agent.configuration, permission_mode: 'default' }
  })
  const built = await ports.build()
  built.settings.toolPolicySnapshot = snapshot
  built.connectionConfig.live.toolPolicy.permissionMode = 'default'
  const connection = await test.connect(undefined, undefined, true, { sessionId: test.sessionId, agentId, modelId })

  const writeResolve = vi.fn()
  const askResolve = vi.fn()
  const { toolApprovalRegistry } = await import('@main/ai/toolApproval/ToolApprovalRegistry')
  toolApprovalRegistry.register({
    approvalId: 'claude-pending-write',
    sessionId: test.sessionId,
    toolCallId: 'tu-write',
    toolName: 'Write',
    originalInput: { file_path: 'a.txt', content: 'x' },
    presentation: 'stream',
    reevaluate: async () =>
      snapshot.getPermissionMode() === 'bypassPermissions' ? { approved: true, reevaluated: true } : undefined,
    resolve: writeResolve
  })
  toolApprovalRegistry.register({
    approvalId: 'claude-pending-ask',
    sessionId: test.sessionId,
    toolCallId: 'tu-ask',
    toolName: 'AskUserQuestion',
    originalInput: { questions: [] },
    presentation: 'stream',
    resolve: askResolve
  })

  await connection.send(test.input('Wait for reconcile'))
  await test.request()

  const { live } = built.connectionConfig
  ports.derive.mockResolvedValueOnce({
    ok: true,
    config: {
      ...built.connectionConfig,
      live: { ...live, toolPolicy: { ...live.toolPolicy, permissionMode: 'bypassPermissions' } }
    }
  })
  expect(await connection.reconcile({ modelId })).toBe('patched')
  expect(writeResolve).toHaveBeenCalledWith({ approved: true, reevaluated: true })
  expect(askResolve).not.toHaveBeenCalled()
  expect(toolApprovalRegistry.peek('claude-pending-write')).toBeUndefined()
  expect(toolApprovalRegistry.peek('claude-pending-ask')).toBeDefined()
  toolApprovalRegistry.abort(test.sessionId, 'test-cleanup')
}, 30000)

it('interrupts an active headless request before retiring its owner and permits a new connection', async () => {
  const test = await desktop()
  const connection = await test.connect(undefined, undefined, true, { headless: true } as AgentRuntimeConnectInput)
  expect(connection.retainOnStop).toBe(false)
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

it('ends an interactive Stop as a paused turn, confirms it after that terminal, and keeps the process', async () => {
  const test = await desktop()
  const connection = await test.connect()
  expect(connection.retainOnStop).toBe(true)
  await connection.send(test.input('Start a response that will be stopped'))
  const request = await test.request()
  request.reply.block({ type: 'text', text: 'Content before stop' })
  await expect.poll(() => JSON.stringify(test.events)).toContain('Content before stop')

  await connection.interrupt!()
  await test.wait('stop-confirmed')
  const endings = () => test.events.filter((event) => ['turn-complete', 'stop-confirmed', 'error'].includes(event.type))
  expect(endings()).toEqual([{ type: 'turn-complete', status: 'paused' }, { type: 'stop-confirmed' }])
  expect(test.children.every((child) => child.exitCode === null && child.signalCode === null)).toBe(true)

  await connection.send(test.input('Continue after stopping'))
  const resumed = await test.request()
  resumed.reply.block({ type: 'text', text: 'New response after stop' })
  resumed.reply.finish()
  await expect.poll(() => endings().length).toBe(3)
  // A Stop with no open turn has no terminal to wait for.
  await connection.interrupt!()
  await expect
    .poll(() => endings().slice(2))
    .toEqual([expect.objectContaining({ type: 'turn-complete' }), { type: 'stop-confirmed' }])
  expect(test.events.filter((event) => event.type === 'error')).toEqual([])
}, 30000)

it('withdraws an unread steer on Stop and still wakes the main agent for a queued background result', async () => {
  const test = await desktop({ perTaskStopAffordance: true })
  const connection = await test.connect()
  await connection.send(test.input('Launch background work'))
  const root = await test.request()
  root.reply.block(spawnChild('toolu_background', true))
  root.reply.finish('tool_use')
  const launched = [await test.request(), await test.request()]
  const parent = launched.find((value) => JSON.stringify(value.body.messages).includes('tool_result'))!
  const background = launched.find((value) => value !== parent)!
  parent.reply.block({ type: 'text', text: 'Launched' })
  parent.reply.finish()
  await test.wait('turn-complete')

  await connection.send(test.input('Start a long answer'))
  const request = await test.request()
  request.reply.block({ type: 'text', text: 'Streaming' })
  await expect.poll(() => JSON.stringify(test.events)).toContain('Streaming')
  // The result arrives mid-turn, so its notification waits in the CLI queue beside the steer.
  background.reply.block({ type: 'text', text: 'Background finding' })
  background.reply.finish()
  await test.wait('background-task-event', (event) => event.data.event === 'notification')
  const steer = test.input('Steered follow-up').message
  const submitted = await connection.threadInput!.steer!.submit({ inputId: runtimeId(steer.id), message: steer })
  expect(submitted.status).toBe('acknowledged')
  const steerState = () => test.nativeInputs.findLast((input) => input.inputId === steer.id)
  await expect.poll(() => steerState()?.facts).toContain('queued')

  await connection.interrupt!()
  await test.wait('stop-confirmed')
  expect(steerState()).toMatchObject({ outcome: 'aborted' })
  expect(steerState()?.facts).not.toContain('placed')
  const wake = await test.request()
  expect(JSON.stringify(wake.body.messages)).toContain('Background finding')
  expect(JSON.stringify(wake.body.messages)).not.toContain('Steered follow-up')
  wake.reply.block({ type: 'text', text: 'Background received' })
  wake.reply.finish()
  await expect.poll(() => JSON.stringify(test.events)).toContain('Background received')
  expect(test.events.filter((event) => event.type === 'run-started').flatMap((event) => event.inputIds)).toEqual([])
}, 30000)

it('lets the reconciled turn decide whether Stop keeps the process', async () => {
  const test = await desktop()
  const { connectionConfig } = await ports.build()
  ports.derive.mockResolvedValueOnce({ ok: true, config: connectionConfig })
  ports.derive.mockResolvedValueOnce({ ok: true, config: connectionConfig })
  const connection = await test.connect()
  const modelId = 'native-test::claude-sonnet-4-6'
  expect(await connection.reconcile({ modelId, headless: true })).toBe('current')
  expect(connection.retainOnStop).toBe(false)
  expect(await connection.reconcile({ modelId })).toBe('current')
  expect(connection.retainOnStop).toBe(true)
})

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
