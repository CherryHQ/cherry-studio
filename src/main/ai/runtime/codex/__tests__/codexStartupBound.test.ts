import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'

import { setupTestDatabase } from '@test-helpers/db'
import { MockApplicationUtils } from '@test-mocks/main/application'
import type { UIMessageChunk } from 'ai'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import * as z from 'zod'

import { CodexSession } from '@cherrystudio/agent-runtime-codex'
import { connectCodexAppServer, type CodexClientHandlers } from '@cherrystudio/agent-runtime-codex/app-server-client'
import { agentTable } from '@data/db/schemas/agent'
import { agentSessionTable } from '@data/db/schemas/agentSession'
import { agentWorkspaceTable } from '@data/db/schemas/agentWorkspace'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentSessionMessageService as messages } from '@data/services/AgentSessionMessageService'
import { AgentSessionRuntimeService } from '@main/ai/agentSession/AgentSessionRuntimeService'
import type { AiService } from '@main/ai/AiService'
import { localLaunch } from '@main/ai/runtime/__tests__/fixtures/localLaunch'
import { runtimeDriverRegistry } from '@main/ai/runtime/registry'
import { AiStreamManager } from '@main/ai/streamManager/AiStreamManager'
import { BaseService } from '@main/core/lifecycle/BaseService'

import { CodexSessionHost } from '../CodexSessionHost'

vi.mock('../codexLaunch', () => ({
  resolveCodexLaunch: async () => ({
    executable: 'codex',
    args: ['app-server'],
    env: {},
    hasExplicitOpenAiEnvOverride: false
  })
}))

vi.mock('../../../mcp/localAgentBrowserBridge', () => ({
  LOCAL_AGENT_AUTOMATION_SERVER_NAME: 'cherry-automation',
  acquireLocalAgentBrowserLease: async () => undefined
}))

const frame = z.looseObject({ id: z.union([z.string(), z.number()]).optional(), method: z.string().optional() })

function createPeer() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const lines = createInterface({ input: stdin })[Symbol.asyncIterator]()
  let wire: ReturnType<typeof connectCodexAppServer> | undefined
  async function read() {
    const { value, done } = await lines.next()
    if (done) throw new Error('Client closed before writing the expected frame')
    return frame.parse(JSON.parse(value))
  }
  function send(message: object) {
    stdout.write(JSON.stringify(message) + '\n')
  }
  function connect(handlers?: CodexClientHandlers) {
    wire = connectCodexAppServer(stdin, stdout, { name: 'test', title: null, version: '1' }, handlers)
    return { ready: wire.ready, close: async () => close() }
  }
  async function handshake() {
    const init = await read()
    expect(init.method).toBe('initialize')
    send({ id: init.id, result: { userAgent: 'test-server' } })
    expect(await read()).toEqual({ method: 'initialized' })
    const models = await read()
    expect(models.method).toBe('model/list')
    send({ id: models.id, result: { data: [{ id: 'model', displayName: 'Model' }] } })
    const thread = await read()
    expect(thread.method).toBe('thread/start')
    send({ id: thread.id, result: { thread: { id: 'thread' }, model: 'model' } })
  }
  function close() {
    wire?.close()
    stdin.end()
    stdout.end()
  }
  return { connect, handshake, read, send, close }
}

const dbh = setupTestDatabase()

beforeEach(() => {
  BaseService.resetInstances()
  runtimeDriverRegistry.clearForTest()
  MockApplicationUtils.resetServices()
})

async function setupCodexTurn() {
  dbh.db
    .insert(agentTable)
    .values({ id: 'agent', type: 'local', name: 'Codex', instructions: '', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentWorkspaceTable)
    .values({ id: 'workspace', name: 'Workspace', path: '/workspace', type: 'user', orderKey: 'a0' })
    .run()
  dbh.db
    .insert(agentSessionTable)
    .values({ id: 'root', agentId: 'agent', workspaceId: 'workspace', name: 'Root', orderKey: 'a0' })
    .run()
  const config = agentProviderService.setBindingTx(dbh.db, 'agent', { enabled: true, presetId: 'codex' })
  const launch = localLaunch(config, config.providerId)
  const peer = createPeer()
  const launchSpy = vi.spyOn(CodexSession, 'launchPool').mockImplementation((_launch, options) =>
    CodexSession.createPool({
      ...options,
      cwd: '/workspace',
      connect: (_args, handlers) => peer.connect(handlers)
    })
  )
  runtimeDriverRegistry.register({
    type: 'local',
    validateSession: () => {},
    connect: async (input) => {
      const host = new CodexSessionHost(input.sessionId, input.agentId, launch.config, launch.target, input.headless)
      return host.start('/workspace')
    }
  })

  const service = new AgentSessionRuntimeService()
  const manager = new AiStreamManager()
  MockApplicationUtils.setService('AiStreamManager', manager)
  MockApplicationUtils.setService('AgentSessionRuntimeService', service)

  const user = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'user', status: 'success', data: { parts: [{ type: 'text', text: 'Analyze this repo' }] } }
  })
  const reply = messages.saveMessage({
    sessionId: 'root',
    message: { role: 'assistant', status: 'pending', data: { parts: [] } }
  })
  const handle = service.beginTurn({
    sessionId: 'root',
    topicId: 'agent-session:root',
    agentId: 'agent',
    agentType: 'local',
    modelId: 'runtime:agent',
    assistantMessageId: reply.id,
    userMessage: user
  })
  const streamText = vi.fn<AiService['streamText']>(async (request) =>
    service.openTurnStream({
      sessionId: 'root',
      turnId: handle.turnId,
      signal: request.requestOptions!.signal!,
      preparationSink: request.preparationSink
    })
  )
  MockApplicationUtils.setService('AiService', { streamText })

  // Complete RPC handshake on real timers so connectCodexAppServer's 30 s rpc timeout stays idle.
  const connecting = service['ensureSessionConnection']('root')
  await peer.handshake()
  await connecting

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  onTestFinished(async () => {
    vi.useRealTimers()
    peer.send({
      method: 'turn/completed',
      params: { threadId: 'thread', turnId: 'turn-1', turn: { id: 'turn-1', status: 'interrupted' } }
    })
    await new Promise((resolve) => setImmediate(resolve))
    await service.closeSession('root')
    peer.close()
    launchSpy.mockRestore()
    runtimeDriverRegistry.clearForTest()
    MockApplicationUtils.resetServices()
  })

  const chunks: UIMessageChunk[] = []
  const done: unknown[] = []
  const errors: unknown[] = []
  const paused: unknown[] = []
  let turnStartCount = 0

  async function startTurn() {
    manager.send({
      topicId: 'agent-session:root',
      models: [
        {
          modelId: 'runtime:agent',
          abortController: handle.abortController,
          request: {
            conversation: { id: 'root', topicId: 'agent-session:root' },
            trigger: 'submit-message',
            messageId: reply.id,
            runtime: { kind: 'agent-session', sessionId: 'root', turnId: handle.turnId }
          }
        }
      ],
      listeners: [
        ...handle.listeners,
        {
          id: 'observer',
          onChunk: (chunk) => {
            chunks.push(chunk)
          },
          isAlive: () => true,
          onDone: (result) => {
            done.push(result)
          },
          onError: (result) => {
            errors.push(result)
          },
          onPaused: (result) => {
            paused.push(result)
          }
        }
      ]
    })
    const turnStart = await peer.read()
    expect(turnStart.method).toBe('turn/start')
    turnStartCount++
    peer.send({ id: turnStart.id, result: { turn: { id: 'turn-1' } } })
  }

  async function flushWire() {
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  }

  return {
    peer,
    reply,
    chunks,
    done,
    errors,
    paused,
    getTurnStartCount: () => turnStartCount,
    startTurn,
    flushWire
  }
}

it('keeps a direct-login Codex turn alive across >90 s of main-thread reasoning deltas', async () => {
  const f = await setupCodexTurn()
  await f.startTurn()

  for (let elapsed = 0; elapsed < 95_000; elapsed += 15_000) {
    f.peer.send({
      method: elapsed % 30_000 === 0 ? 'item/reasoning/summaryTextDelta' : 'item/reasoning/textDelta',
      params: { threadId: 'thread', turnId: 'turn-1', itemId: 'r-1', delta: `step ${elapsed}` }
    })
    await f.flushWire()
    await vi.advanceTimersByTimeAsync(15_000)
  }

  expect(f.errors).toHaveLength(0)
  expect(f.paused).toHaveLength(0)

  f.peer.send({
    method: 'item/started',
    params: { threadId: 'thread', turnId: 'turn-1', item: { id: 'msg-1', type: 'agentMessage' } }
  })
  f.peer.send({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread', turnId: 'turn-1', itemId: 'msg-1', delta: 'Final answer' }
  })
  f.peer.send({
    method: 'item/completed',
    params: { threadId: 'thread', turnId: 'turn-1', item: { id: 'msg-1', type: 'agentMessage', text: 'Final answer' } }
  })
  f.peer.send({
    method: 'turn/completed',
    params: { threadId: 'thread', turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } }
  })

  await vi.waitFor(() => expect(f.done).toHaveLength(1))
  expect(f.errors).toHaveLength(0)
  expect(f.paused).toHaveLength(0)
  expect(f.getTurnStartCount()).toBe(1)
  const saved = messages.getSessionMessage('root', f.reply.id)
  expect(saved.status).toBe('success')
  expect(saved.data.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'Final answer' }))
})

it('keeps a direct-login Codex turn alive when turn/plan/updated arrives before 90 s', async () => {
  const f = await setupCodexTurn()
  await f.startTurn()

  await vi.advanceTimersByTimeAsync(20_000)
  f.peer.send({
    method: 'turn/plan/updated',
    params: {
      threadId: 'thread',
      turnId: 'turn-1',
      plan: [{ step: 'Inspect files', status: 'inProgress' }]
    }
  })
  await f.flushWire()
  await vi.advanceTimersByTimeAsync(75_000)

  expect(f.errors).toHaveLength(0)
  expect(f.paused).toHaveLength(0)

  f.peer.send({
    method: 'item/agentMessage/delta',
    params: { threadId: 'thread', turnId: 'turn-1', itemId: 'msg-1', delta: 'Planned answer' }
  })
  f.peer.send({
    method: 'item/completed',
    params: {
      threadId: 'thread',
      turnId: 'turn-1',
      item: { id: 'msg-1', type: 'agentMessage', text: 'Planned answer' }
    }
  })
  f.peer.send({
    method: 'turn/completed',
    params: { threadId: 'thread', turnId: 'turn-1', turn: { id: 'turn-1', status: 'completed' } }
  })

  await vi.waitFor(() => expect(f.done).toHaveLength(1))
  expect(f.errors).toHaveLength(0)
  expect(f.getTurnStartCount()).toBe(1)
  const saved = messages.getSessionMessage('root', f.reply.id)
  expect(saved.status).toBe('success')
  expect(saved.data.parts).toContainEqual(expect.objectContaining({ type: 'text', text: 'Planned answer' }))
})

it('does not disarm startup on Codex auto-compaction and ignores reasoning progress during compaction', async () => {
  const f = await setupCodexTurn()
  await f.startTurn()

  await vi.advanceTimersByTimeAsync(20_000)
  f.peer.send({
    method: 'item/started',
    params: {
      threadId: 'thread',
      turnId: 'turn-1',
      item: { id: 'c-1', type: 'contextCompaction' }
    }
  })
  await f.flushWire()
  await vi.advanceTimersByTimeAsync(20_000)

  // Reasoning emitted while compaction suspends the deadline must not disarm startup.
  f.peer.send({
    method: 'item/reasoning/summaryTextDelta',
    params: { threadId: 'thread', turnId: 'turn-1', itemId: 'r-compact', delta: 'summarizing' }
  })
  await f.flushWire()
  await vi.advanceTimersByTimeAsync(20_000)

  f.peer.send({
    method: 'item/completed',
    params: {
      threadId: 'thread',
      turnId: 'turn-1',
      item: { id: 'c-1', type: 'contextCompaction' }
    }
  })
  await f.flushWire()

  // 20 s spent before compaction + 40 s suspended during compaction -> 70 s remaining.
  await vi.advanceTimersByTimeAsync(69_999)
  expect(f.errors).toHaveLength(0)
  expect(f.paused).toHaveLength(0)

  await vi.advanceTimersByTimeAsync(1)
  await vi.waitFor(() => expect(f.errors).toHaveLength(1))
  expect(f.errors[0]).toMatchObject({
    status: 'error',
    error: { name: 'TimeoutError', i18nKey: 'request_timeout' }
  })
  expect(f.paused).toHaveLength(0)
  expect(f.done).toHaveLength(0)
  expect(f.getTurnStartCount()).toBe(1)

  expect(f.chunks).toContainEqual(
    expect.objectContaining({
      type: 'data-compaction-anchor',
      data: expect.objectContaining({ phase: 'agent-session', status: 'done' })
    })
  )
  const saved = messages.getSessionMessage('root', f.reply.id)
  expect(saved.status).toBe('error')
  expect(
    saved.data.parts?.some((part) => part.type === 'text' && part.text.includes('Conversation context compacted.'))
  ).toBe(false)
})
