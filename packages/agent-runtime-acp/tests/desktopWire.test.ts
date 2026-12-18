import { PassThrough, Readable, Writable } from 'node:stream'

import { ndJsonStream } from '@agentclientprotocol/sdk'
import { expect, it, vi } from 'vitest'
import * as z from 'zod'

import { runtimeId } from '@cherrystudio/agent-runtime'

import { connectAcpClient } from '../src/client'
import { AcpSessionControls } from '../src/configuration'
import { bindDesktopUpdates } from '../src/desktopUpdates'
import {
  acpAuthMethods,
  type AcpDesktopEvents,
  connectAcpManagementStdio,
  connectAcpStdio,
  mapAcpPermissionOptions,
  readNegotiatedAcpUsage
} from '../src/v1'

const turn = z.discriminatedUnion('state', [
  z.object({ state: z.literal('started'), sessionId: z.string(), id: z.string() }),
  z.object({ state: z.literal('finished'), sessionId: z.string(), id: z.string() })
])

it('preserves private native turn boundaries when the preceding prompt and its continuation share a wire batch', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (...frames: object[]) =>
    stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')
  const request = z.object({ id: z.union([z.string(), z.number()]), method: z.string(), params: z.unknown() })
  const prompt = Promise.withResolvers<z.infer<typeof request>>()
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const frame = request.parse(JSON.parse(line))
      const { id, method } = frame
      if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
      if (method === 'session/new') emit({ id, result: { sessionId: 'session' } })
      if (method === 'session/prompt') prompt.resolve(frame)
    }
  })

  const observed: string[] = []
  const events: AcpDesktopEvents = {
    opened() {},
    nativeTurn(event) {
      observed.push(event.state)
      return true
    },
    content(_kind, part) {
      if (part.type === 'text') observed.push(part.text)
    },
    tool() {},
    plan() {},
    title() {},
    notice() {},
    usage() {},
    commands() {},
    options() {},
    compaction() {}
  }
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: () => {},
    callbacks: {},
    events,
    harness: {
      registerProtocol(host) {
        host.onNotification('_fixture/turn', turn, host.nativeTurn)
        return () => ({ metadata: {}, read: () => undefined, release() {} })
      }
    }
  })
  const content = (text: string) => ({
    method: 'session/update',
    params: { sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } }
  })
  const native = (state: 'started' | 'finished') => ({
    method: '_fixture/turn',
    params: { sessionId: 'session', id: 'native-turn', state }
  })

  try {
    const agent = await client.initialize()
    const session = await agent.create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    const original = session.acp.executeCommand({
      inputId: runtimeId<'input'>('revision'),
      name: 'review',
      args: 'changes'
    })
    const { id, params } = await prompt.promise
    expect(params).toMatchObject({ sessionId: 'session', prompt: [{ type: 'text', text: '/review changes' }] })
    emit(content('original reply'), native('started'), content('native reply'), native('finished'), {
      id,
      result: { stopReason: 'end_turn' }
    })
    await original
    expect(observed).toEqual(['original reply'])

    session.acp.drainNativeTurn()
    expect(observed).toEqual(['original reply', 'started', 'native reply', 'finished'])
  } finally {
    client.close()
  }
})

it('keeps metadata-only ACP updates out of the desktop tool timeline', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const update = (update: object) => emit({ method: 'session/update', params: { sessionId: 'session', update } })
  const observed: Parameters<AcpDesktopEvents['tool']>[] = []
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method } = JSON.parse(line) as { id: number; method: string }
      if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
      if (method === 'session/new') emit({ id, result: { sessionId: 'session' } })
      if (method === 'session/prompt') {
        update({ sessionUpdate: 'tool_call', toolCallId: 'command', title: 'Run check', status: 'pending' })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'metadata', _meta: { progress: 1 } })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'command', _meta: { progress: 2 } })
        update({ sessionUpdate: 'tool_call_update', toolCallId: 'command', status: 'completed' })
        emit({ id, result: { stopReason: 'end_turn' } })
      }
    }
  })
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: () => {},
    callbacks: {},
    events: {
      opened() {},
      content() {},
      tool(...args) {
        observed.push(args)
      },
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    }
  })
  try {
    const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    await session.acp.runPrompt({
      inputId: runtimeId<'input'>('revision'),
      content: [{ type: 'text', text: 'prompt' }]
    })
    expect(observed).toEqual([
      ['command', { title: 'Run check', status: 'pending' }],
      ['command', { status: 'completed' }]
    ])
  } finally {
    client.close()
  }
})

it('keeps the native option IDs and recognizes Kimi’s session-scoped approval wording', () => {
  const options = mapAcpPermissionOptions([
    { optionId: 'approve_once', name: 'Approve once', kind: 'allow_once' },
    { optionId: 'approve_always', name: 'Approve for this session', kind: 'allow_always' },
    { optionId: 'reject_always', name: 'Reject all matching operations', kind: 'reject_always' }
  ])
  expect(options).toMatchObject([
    { optionId: 'approve_once', decision: 'accept', label: 'allow_once' },
    { optionId: 'approve_always', decision: 'acceptForSession', label: 'allow_session' },
    { optionId: 'reject_always', decision: 'decline', persistent: true }
  ])
})

it.each([false, true])(
  'reads account windows only after ACP advertises the query (advertised: %s)',
  async (advertised) => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const request = z.object({ id: z.union([z.string(), z.number()]), method: z.string() })
    const methods: string[] = []
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const { id, method } = request.parse(JSON.parse(line))
        methods.push(method)
        const result =
          method === 'initialize'
            ? {
                protocolVersion: 1,
                agentCapabilities: advertised ? { _meta: { lody: { rateLimits: { version: 1, query: true } } } } : {}
              }
            : {
                rateLimits: [
                  {
                    limitId: 'weekly',
                    planName: 'Test plan',
                    windows: [{ usedPercent: 0, windowDurationSeconds: 604800, resetsAtEpochSeconds: 1800000000 }]
                  }
                ],
                fetchedAtEpochSeconds: 1799990000
              }
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
      }
    })

    const client = connectAcpManagementStdio(stdin, stdout, { name: 'fixture', version: '0.0.0' })
    try {
      const agent = await client.initialize()
      const result = await agent.readSubscriptionUsage(readNegotiatedAcpUsage, { env: {} })
      if (advertised) {
        expect(result).toMatchObject({
          status: 'available',
          readAt: 1799990000000,
          windows: [{ usedRatio: 0, durationMinutes: 10080, resetsAt: 1800000000000 }]
        })
        expect(methods).toEqual(['initialize', '_lody/rate_limits/get'])
      } else {
        expect(result).toEqual({ status: 'unsupported' })
        expect(methods).toEqual(['initialize'])
      }
    } finally {
      client.close()
    }
  }
)

it('publishes the model and its effort only after native confirmation', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const changes: { modelId?: string; effort?: string }[] = []
  const request = z.object({
    id: z.union([z.string(), z.number()]),
    method: z.string(),
    params: z.object({ configId: z.string().optional(), value: z.string().optional() }).optional()
  })
  const choices = [
    { value: 'first', name: 'First' },
    { value: 'second', name: 'Second' }
  ]
  const options = (model: string, effort: string) => [
    { id: 'native-model', name: 'Model', type: 'select', category: 'model', currentValue: model, options: choices },
    {
      id: 'effort',
      name: 'Effort',
      type: 'select',
      category: 'thought_level',
      currentValue: effort,
      options: [{ value: effort, name: effort }]
    }
  ]
  let confirm = false
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method, params } = request.parse(JSON.parse(line))
      const result =
        method === 'initialize'
          ? { protocolVersion: 1, agentCapabilities: {} }
          : method === 'session/new'
            ? { sessionId: 'session', configOptions: options('first', 'low') }
            : {
                configOptions:
                  confirm && params?.configId === 'native-model' && params.value === 'second'
                    ? options('second', 'high')
                    : options('first', 'low')
              }
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    }
  })

  let readModel: () => string | undefined = () => undefined
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: () => {},
    callbacks: {},
    events: {
      opened(session) {
        readModel = () => session.acp.model.activeModel?.id
      },
      options(options) {
        const effort = options?.find(({ id }) => id === 'effort')
        changes.push({ modelId: readModel(), effort: effort?.type === 'select' ? effort.currentValue : undefined })
      },
      content() {},
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      compaction() {}
    }
  })
  try {
    const agent = await client.initialize()
    const session = await agent.create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    expect(await session.acp.selectModel('outside-catalog')).toMatchObject({
      status: 'rejected',
      error: { code: 'invalid-model' }
    })
    expect(await session.acp.selectModel('second')).toMatchObject({
      status: 'rejected',
      error: { code: 'model-unconfirmed' }
    })
    expect(session.acp.model.activeModel?.id).toBe('first')
    expect(changes).toEqual([])
    confirm = true
    expect(await session.acp.selectModel('second')).toMatchObject({ status: 'confirmed' })
    expect(changes.at(-1)).toEqual({ modelId: 'second', effort: 'high' })
  } finally {
    client.close()
  }
})

it('routes a native turn received during restore and keeps replay out of the desktop timeline', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const request = z.object({ id: z.union([z.string(), z.number()]), method: z.string() })
  const emit = (...frames: object[]) =>
    stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')
  const content = (text: string) => ({
    method: 'session/update',
    params: {
      sessionId: 'existing',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
    }
  })
  const native = (state: 'started' | 'finished') => ({
    method: '_fixture/turn',
    params: { sessionId: 'existing', id: 'first-native-turn', state }
  })
  const configOptions = (currentValue: string) => [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      category: 'model',
      currentValue,
      options: [
        { value: 'first', name: 'First' },
        { value: 'second', name: 'Second' }
      ]
    }
  ]
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method } = request.parse(JSON.parse(line))
      if (method === 'initialize')
        emit({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } })
      if (method === 'session/resume')
        emit(content('replayed history'), { id, result: { configOptions: configOptions('first') } })
      if (method === 'session/set_config_option')
        emit(native('started'), content('new native reply'), native('finished'), {
          id,
          result: { configOptions: configOptions('second') }
        })
    }
  })
  const observed: string[] = []
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: () => {},
    callbacks: {},
    harness: {
      registerProtocol(host) {
        host.onNotification('_fixture/turn', turn, host.nativeTurn)
        return () => ({ metadata: {}, read: () => undefined, release() {} })
      }
    },
    events: {
      opened() {},
      nativeTurn(event) {
        observed.push(event.state)
        return true
      },
      content(_kind, part) {
        if (part.type === 'text') observed.push(part.text)
      },
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    }
  })
  try {
    const agent = await client.initialize()
    if (!agent.restore) throw new Error('Fixture did not advertise restore')
    const session = await agent.restore({ cwd: '/fixture', sessionId: 'existing', mcpServers: [] }, async (handle) => {
      expect(await handle.acp.selectInitialModel({ model: 'second' })).toMatchObject({ status: 'confirmed' })
      expect(observed).toEqual([])
    })
    expect(session.thread.id).toBe('existing')
    expect(observed).toEqual(['started', 'new native reply', 'finished'])
  } finally {
    await client.shutdown()
  }
})

it('omits _meta when registerProtocol omits metadata, always calls read(response), and closes bound harness', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const promptParams: unknown[] = []
  let readCalls = 0
  let closeCalls = 0

  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method, params } = JSON.parse(line) as { id: number; method: string; params: unknown }
      if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
      if (method === 'session/new') emit({ id, result: { sessionId: 'session' } })
      if (method === 'session/prompt') {
        promptParams.push(params)
        emit({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } })
      }
    }
  })

  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: () => {},
    callbacks: {},
    harness: {
      registerProtocol() {
        return () => ({
          read() {
            readCalls++
            return undefined
          },
          release() {}
        })
      },
      bind() {
        return {
          close() {
            closeCalls++
          }
        }
      }
    },
    events: {
      opened() {},
      content() {},
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    }
  })

  try {
    const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    const outcome = await session.acp.runPrompt({
      inputId: runtimeId<'input'>('turn-1'),
      content: [{ type: 'text', text: 'hello' }]
    })
    expect(outcome.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15
    })
    expect(promptParams).toEqual([{ sessionId: 'session', prompt: [{ type: 'text', text: 'hello' }] }])
    expect(readCalls).toBe(1)
    expect(closeCalls).toBe(0)
  } finally {
    await client.shutdown()
  }
  expect(closeCalls).toBe(1)
})

it('emits $/cancel_request on the wire when request AbortSignals abort', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const wire: Array<{ id?: string | number; method?: string; params?: unknown }> = []
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const pending = new Map<string, string | number>()

  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const msg = JSON.parse(line) as { id?: string | number; method?: string; params?: unknown }
      wire.push(msg)
      if (msg.method === 'initialize' && msg.id !== undefined) {
        emit({
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } }
          }
        })
      } else if (msg.method === 'session/new' && msg.id !== undefined) {
        emit({
          id: msg.id,
          result: {
            sessionId: 's1',
            models: { currentModelId: 'm1', availableModels: [{ modelId: 'm1', name: 'M1' }] }
          }
        })
      } else if (msg.method && msg.id !== undefined) {
        pending.set(msg.method, msg.id)
      } else if (msg.method === '$/cancel_request') {
        const requestId = (msg.params as { requestId: string | number }).requestId
        emit({ id: requestId, error: { code: -32800, message: 'Cancelled' } })
      }
    }
  })

  const client = connectAcpClient(
    ndJsonStream(Writable.toWeb(stdin), Readable.toWeb(stdout) as ReadableStream<Uint8Array>),
    {
      clientInfo: { name: 'fixture', version: '0.0.0' },
      callbacks: {},
      update: () => {}
    }
  )

  try {
    const agent = await client.initialize()
    const { session } = await agent.create({ cwd: '/fixture', mcpServers: [] })

    const calls: Array<{ method: string; run: (signal: AbortSignal) => Promise<unknown> }> = [
      { method: 'authenticate', run: (signal) => agent.authenticate('oauth', signal) },
      {
        method: 'session/load',
        run: (signal) => agent.load!({ sessionId: 's1', cwd: '/fixture', mcpServers: [] }, signal)
      },
      {
        method: 'session/resume',
        run: (signal) => agent.resume!({ sessionId: 's1', cwd: '/fixture', mcpServers: [] }, signal)
      },
      { method: 'session/prompt', run: (signal) => session.prompt([{ type: 'text', text: 'hi' }], undefined, signal) },
      { method: 'session/set_mode', run: (signal) => session.setMode('plan', signal) },
      { method: 'session/set_config_option', run: (signal) => session.setConfigOption('opt', 'val', signal) },
      { method: 'session/set_model', run: (signal) => session.legacyModels!.select('m1', signal) },
      { method: 'session/close', run: (signal) => session.close!(signal) }
    ]

    for (const { method, run } of calls) {
      const controller = new AbortController()
      const promise = run(controller.signal)
      await expect.poll(() => pending.has(method)).toBe(true)
      const requestId = pending.get(method)!
      controller.abort()
      await expect(promise).rejects.toThrow()
      expect(wire).toContainEqual({ jsonrpc: '2.0', method: '$/cancel_request', params: { requestId } })
    }
  } finally {
    client.close()
  }
})

it('preserves _meta on non-metadata-only tool patches, forwards sessionInfo title null/updatedAt, and accepts late tracked tool completion', () => {
  const toolCalls: Array<Parameters<AcpDesktopEvents['tool']>> = []
  const titles: string[] = []
  const sessionInfos: Array<{ title?: string | null; updatedAt?: string | null }> = []
  let activePrompt = true

  const stubSession = {
    id: 's1',
    prompt: async () => {
      throw new Error('unused')
    },
    cancel: async () => {},
    cancelSession: async () => {},
    close: undefined,
    setMode: async () => ({}),
    setConfigOption: async () => ({ configOptions: [] }),
    legacyModels: undefined,
    bindHarness: () => undefined
  }
  const controls = new AcpSessionControls()
  controls.initialize({}, undefined)

  const updates = bindDesktopUpdates(
    stubSession,
    controls,
    {
      opened() {},
      content() {},
      tool(id, patch) {
        toolCalls.push([id, patch])
      },
      plan() {},
      title(title) {
        titles.push(title)
      },
      sessionInfo(info) {
        sessionInfos.push(info)
      },
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    },
    () => activePrompt
  )

  updates.receive({
    sessionUpdate: 'tool_call',
    toolCallId: 'tracked',
    title: 'Run',
    status: 'in_progress',
    _meta: { traceId: 'abc' }
  })
  // Metadata-only update still stays out of desktop tool timeline.
  updates.receive({ sessionUpdate: 'tool_call_update', toolCallId: 'tracked', _meta: { heartbeat: 1 } })

  // Prompt completes before late terminal tool_call_update arrives.
  activePrompt = false
  updates.finish()

  updates.receive({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'tracked',
    status: 'completed',
    rawOutput: 'done',
    _meta: { durationMs: 42 }
  })
  // Stray update for an untracked tool outside a turn is still ignored.
  updates.receive({
    sessionUpdate: 'tool_call_update',
    toolCallId: 'stray',
    status: 'completed',
    rawOutput: 'ignored'
  })

  expect(toolCalls).toEqual([
    ['tracked', { title: 'Run', status: 'in_progress', _meta: { traceId: 'abc' } }],
    ['tracked', { status: 'completed', rawOutput: 'done', _meta: { durationMs: 42 } }]
  ])

  updates.receive({ sessionUpdate: 'session_info_update', title: 'Initial' })
  updates.receive({ sessionUpdate: 'session_info_update', title: null })
  updates.receive({ sessionUpdate: 'session_info_update', updatedAt: '2026-12-05T00:00:00Z' })

  expect(titles).toEqual(['Initial'])
  expect(sessionInfos).toEqual([{ title: 'Initial' }, { title: null }, { updatedAt: '2026-12-05T00:00:00Z' }])
})

it('does not advertise auth.terminal by default, preserves AuthMethodTerminal metadata, and gates logout on agentCapabilities.auth.logout', async () => {
  for (const advertiseLogout of [false, true]) {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const request = z.object({ id: z.union([z.string(), z.number()]), method: z.string(), params: z.unknown() })
    const sent: Array<{ method: string; params: unknown }> = []
    stdin.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().trim().split('\n')) {
        const { id, method, params } = request.parse(JSON.parse(line))
        sent.push({ method, params })
        const result =
          method === 'initialize'
            ? {
                protocolVersion: 1,
                agentCapabilities: advertiseLogout ? { auth: { logout: {} } } : {},
                authMethods: [
                  {
                    id: 'terminal-auth',
                    name: 'Terminal Login',
                    type: 'terminal',
                    description: 'Sign in via terminal',
                    args: ['auth', '--browser'],
                    env: { ACP_AUTH_MODE: 'interactive' }
                  },
                  {
                    id: 'legacy-terminal',
                    name: 'Legacy Terminal',
                    _meta: { 'terminal-auth': { command: 'fixture' } }
                  },
                  {
                    id: 'agent-auth',
                    name: 'Agent Auth',
                    description: null
                  },
                  {
                    id: 'env-auth',
                    name: 'Env Var Auth',
                    type: 'env_var'
                  }
                ]
              }
            : {}
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
      }
    })

    const client = connectAcpManagementStdio(stdin, stdout, { name: 'fixture', version: '0.0.0' })
    try {
      const agent = await client.initialize()
      expect(
        (sent[0]?.params as { clientCapabilities?: { auth?: { terminal?: boolean } } })?.clientCapabilities?.auth
          ?.terminal
      ).toBeUndefined()
      expect(acpAuthMethods(agent.response)).toEqual([
        {
          id: 'terminal-auth',
          name: 'Terminal Login',
          type: 'terminal',
          description: 'Sign in via terminal',
          args: ['auth', '--browser'],
          env: { ACP_AUTH_MODE: 'interactive' }
        },
        {
          id: 'legacy-terminal',
          name: 'Legacy Terminal',
          type: 'terminal',
          legacy: true
        },
        {
          id: 'agent-auth',
          name: 'Agent Auth',
          type: 'agent'
        }
      ])
      const result = await agent.logout()
      if (advertiseLogout) {
        expect(result).toMatchObject({ status: 'confirmed' })
        expect(sent.map((entry) => entry.method)).toEqual(['initialize', 'logout'])
      } else {
        expect(result).toMatchObject({ status: 'unsupported' })
        expect(sent.map((entry) => entry.method)).toEqual(['initialize'])
      }
    } finally {
      client.close()
    }
  }
})

it('forwards authCapabilities.terminal when connectAcpManagementStdio enables it', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const request = z.object({
    id: z.union([z.string(), z.number()]),
    method: z.string(),
    params: z.unknown().optional()
  })
  const sent: Array<{ method: string; params: unknown }> = []
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method, params } = request.parse(JSON.parse(line))
      sent.push({ method, params })
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1, authMethods: [] } }) + '\n')
    }
  })
  const client = connectAcpManagementStdio(stdin, stdout, { name: 'fixture', version: '0.0.0' }, undefined, {
    authCapabilities: { terminal: true }
  })
  try {
    await client.initialize()
    expect(
      (sent[0]?.params as { clientCapabilities?: { auth?: { terminal?: boolean } } })?.clientCapabilities?.auth
        ?.terminal
    ).toBe(true)
  } finally {
    client.close()
  }
})

it('handles session-scoped URL elicitation during active chat and forwards elicitation/complete notifications', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const request = z.object({
    id: z.union([z.string(), z.number()]).optional(),
    method: z.string().optional(),
    params: z.unknown().optional(),
    result: z.unknown().optional(),
    error: z.unknown().optional()
  })
  const initCapabilities: unknown[] = []
  const promptDeferred = Promise.withResolvers<number | string>()
  const elicitationReplies: unknown[] = []
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const frame = request.parse(JSON.parse(line))
      if (frame.method === 'initialize' && frame.id !== undefined) {
        initCapabilities.push((frame.params as { clientCapabilities?: unknown })?.clientCapabilities)
        emit({ id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (frame.method === 'session/new' && frame.id !== undefined) {
        emit({ id: frame.id, result: { sessionId: 'chat-session' } })
      } else if (frame.method === 'session/prompt' && frame.id !== undefined) {
        promptDeferred.resolve(frame.id)
      } else if (frame.id === 'elicit-url') {
        elicitationReplies.push(frame.result ?? frame.error)
      }
    }
  })

  const completedIds: string[] = []
  const activeControllers = new Map<string, AbortController>()
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: () => {},
    callbacks: {
      urlElicitation: async (params, { signal }) => {
        const controller = new AbortController()
        activeControllers.set(params.elicitationId, controller)
        const combined = AbortSignal.any([signal, controller.signal])
        return new Promise((resolve) => {
          combined.addEventListener('abort', () => resolve({ action: 'cancel' }), { once: true })
        })
      },
      elicitationComplete: ({ elicitationId }) => {
        completedIds.push(elicitationId)
        activeControllers.get(elicitationId)?.abort()
      }
    },
    events: {
      opened() {},
      content() {},
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    }
  })

  try {
    const agent = await client.initialize()
    expect(initCapabilities[0]).toMatchObject({ elicitation: { url: {} } })
    expect((initCapabilities[0] as { auth?: { terminal?: boolean } })?.auth?.terminal).toBeUndefined()
    const session = await agent.create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    const runningPrompt = session.acp.runPrompt({
      inputId: runtimeId<'input'>('turn-1'),
      content: [{ type: 'text', text: 'auth' }]
    })
    const promptId = await promptDeferred.promise
    emit({
      id: 'elicit-url',
      method: 'elicitation/create',
      params: {
        mode: 'url',
        sessionId: 'chat-session',
        elicitationId: 'elicit-1',
        url: 'https://example.com/oauth',
        message: 'Sign in to continue'
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    emit({ method: 'notifications/elicitation/complete', params: { elicitationId: 'elicit-1' } })
    emit({ method: 'elicitation/complete', params: { elicitationId: 'elicit-1' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    emit({ id: promptId, result: { stopReason: 'end_turn' } })
    await runningPrompt
    expect(completedIds).toContain('elicit-1')
    expect(elicitationReplies).toEqual([{ action: 'cancel' }])
  } finally {
    await client.shutdown()
  }
})

it('accumulates compaction_summary_chunk across agent-initiated and compact() flows', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const update = (payload: object) =>
    emit({ method: 'session/update', params: { sessionId: 'session', update: payload } })
  const request = z.object({ id: z.union([z.string(), z.number()]), method: z.string() })
  let compactCall = 0
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method } = request.parse(JSON.parse(line))
      if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
      else if (method === 'session/new') emit({ id, result: { sessionId: 'session' } })
      else if (method === '_fixture/compact') {
        compactCall++
        update({ sessionUpdate: 'compaction_update', compactionId: 'c-manual', status: 'in_progress' })
        update({
          sessionUpdate: 'compaction_summary_chunk',
          compactionId: 'c-manual',
          content: { type: 'text', text: 'Manual ' }
        })
        update({
          sessionUpdate: 'compaction_summary_chunk',
          compactionId: 'c-manual',
          content: { type: 'text', text: 'summary' }
        })
        update({ sessionUpdate: 'compaction_update', compactionId: 'c-manual', status: 'completed' })
        emit({ id, result: { ok: true } })
      }
    }
  })

  const compactionEvents: Parameters<AcpDesktopEvents['compaction']>[0][] = []
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: () => {},
    callbacks: {},
    harness: {
      bind({ agent }) {
        return {
          async compact() {
            await agent.request('_fixture/compact', {})
            return { status: 'confirmed', value: undefined }
          }
        }
      }
    },
    events: {
      opened() {},
      content() {},
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction(event) {
        compactionEvents.push(event)
      }
    }
  })

  try {
    const agent = await client.initialize()
    const session = await agent.create({ cwd: '/fixture', mcpServers: [] }, async () => {})

    // Agent-initiated compaction starting with a chunk before compaction_update
    update({
      sessionUpdate: 'compaction_summary_chunk',
      compactionId: 'c-auto',
      content: { type: 'text', text: 'Part 1 + ' }
    })
    update({ sessionUpdate: 'compaction_update', compactionId: 'c-auto', status: 'in_progress' })
    update({
      sessionUpdate: 'compaction_summary_chunk',
      compactionId: 'c-auto',
      content: { type: 'text', text: 'Part 2' }
    })
    update({ sessionUpdate: 'compaction_update', compactionId: 'c-auto', status: 'completed' })
    await expect.poll(() => compactionEvents.length).toBe(2)
    expect(compactionEvents).toEqual([
      { type: 'compaction-start' },
      { type: 'compaction-complete', compacted: true, summary: 'Part 1 + Part 2' }
    ])

    compactionEvents.length = 0
    expect(await session.compact?.()).toMatchObject({ status: 'confirmed', value: { summary: 'Manual summary' } })
    expect(compactCall).toBe(1)
    expect(compactionEvents).toEqual([])
  } finally {
    await client.shutdown()
  }
})

it('preserves speed and model_config categories across desktop config updates', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const request = z.object({
    id: z.union([z.string(), z.number()]),
    method: z.string(),
    params: z
      .object({ configId: z.string().optional(), value: z.union([z.string(), z.boolean()]).optional() })
      .optional()
  })
  const makeOptions = (speed: string, fast: boolean, contextSize: string) => [
    {
      id: 'speed',
      name: 'Speed',
      category: 'speed',
      type: 'select',
      currentValue: speed,
      options: [
        { value: 'standard', name: 'Standard' },
        { value: 'fast', name: 'Fast' }
      ]
    },
    { id: 'fast-toggle', name: 'Fast toggle', category: 'speed', type: 'boolean', currentValue: fast },
    {
      id: 'context-size',
      name: 'Context size',
      category: 'model_config',
      type: 'select',
      currentValue: contextSize,
      options: [
        { value: 'small', name: 'Small' },
        { value: 'large', name: 'Large' }
      ]
    }
  ]
  let speed = 'standard'
  let fast = false
  let contextSize = 'small'
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method, params } = request.parse(JSON.parse(line))
      if (method === 'session/set_config_option') {
        if (params?.configId === 'speed' && typeof params.value === 'string') speed = params.value
        if (params?.configId === 'fast-toggle' && typeof params.value === 'boolean') fast = params.value
        if (params?.configId === 'context-size' && typeof params.value === 'string') contextSize = params.value
      }
      const result =
        method === 'initialize'
          ? { protocolVersion: 1, agentCapabilities: {} }
          : method === 'session/new'
            ? { sessionId: 'session', configOptions: makeOptions(speed, fast, contextSize) }
            : { configOptions: makeOptions(speed, fast, contextSize) }
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    }
  })

  const delivered: unknown[] = []
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: () => {},
    callbacks: {},
    events: {
      opened(_session, configuration) {
        delivered.push(configuration.configOptions)
      },
      options(options) {
        delivered.push(options)
      },
      content() {},
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      compaction() {}
    }
  })
  try {
    const agent = await client.initialize()
    const session = await agent.create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    expect(delivered[0]).toEqual(makeOptions('standard', false, 'small'))
    expect(await session.acp.setConfigOption('speed', 'fast')).toEqual({ status: 'confirmed', value: undefined })
    expect(await session.acp.setConfigOption('fast-toggle', true)).toEqual({ status: 'confirmed', value: undefined })
    expect(await session.acp.setConfigOption('context-size', 'large')).toEqual({
      status: 'confirmed',
      value: undefined
    })
    expect(delivered.at(-1)).toEqual(makeOptions('fast', true, 'large'))
  } finally {
    await client.shutdown()
  }
})

it('attaches session effort options to the active model without leaking onto unselected models', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const request = z.object({ id: z.union([z.string(), z.number()]), method: z.string() })
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method } = request.parse(JSON.parse(line))
      const result =
        method === 'initialize'
          ? { protocolVersion: 1, agentCapabilities: {} }
          : method === 'session/new'
            ? {
                sessionId: 'discover',
                configOptions: [
                  {
                    id: 'model',
                    name: 'Model',
                    category: 'model',
                    type: 'select',
                    currentValue: 'm1',
                    options: [
                      { value: 'm1', name: 'Model 1' },
                      { value: 'm2', name: 'Model 2' }
                    ]
                  },
                  {
                    id: 'thought',
                    name: 'Effort',
                    category: 'thought_level',
                    type: 'select',
                    currentValue: 'medium',
                    options: [
                      {
                        group: 'standard',
                        name: 'Standard',
                        options: [
                          { value: 'low', name: 'Low' },
                          { value: 'medium', name: 'Medium', description: 'Balanced' }
                        ]
                      }
                    ]
                  }
                ]
              }
            : {}
      stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
    }
  })

  const client = connectAcpManagementStdio(stdin, stdout, { name: 'fixture', version: '0.0.0' })
  try {
    const agent = await client.initialize()
    const catalog = await agent.readModels('/fixture')
    expect(catalog.activeModel).toEqual({ id: 'm1' })
    expect(catalog.models).toEqual([
      {
        id: 'm1',
        name: 'Model 1',
        effort: {
          options: [
            { value: 'low', name: 'Low', description: undefined },
            { value: 'medium', name: 'Medium', description: 'Balanced' }
          ]
        }
      },
      { id: 'm2', name: 'Model 2' }
    ])
  } finally {
    client.close()
    stdin.destroy()
    stdout.destroy()
  }
})

it('forwards plan_update and plan_removed and isolates child-session updates from the parent desktop turn', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const notify = (sessionId: string, update: object) =>
    emit({ method: 'session/update', params: { sessionId, update } })

  const planUpdates: unknown[] = []
  const removedPlans: string[] = []
  const subagentEvents: unknown[] = []
  const childTraffic: unknown[] = []
  const sessionMessages: unknown[] = []
  const parentText: string[] = []
  const parentTitles: string[] = []

  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method, params } = JSON.parse(line) as {
        id: number
        method: string
        params?: { clientCapabilities?: Record<string, unknown> }
      }
      if (method === 'initialize') {
        expect(params?.clientCapabilities).toMatchObject({ plan: {}, subagents: {} })
        emit({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
      }
      if (method === 'session/new') emit({ id, result: { sessionId: 'parent' } })
      if (method === 'session/prompt') {
        notify('parent', {
          sessionUpdate: 'plan_update',
          plan: { type: 'markdown', planId: 'p1', content: '- Draft', path: '/tmp/p1.md' }
        })
        notify('parent', { sessionUpdate: 'plan_removed', planId: 'p1' })
        notify('parent', {
          sessionUpdate: 'subagent_update',
          sessionId: 'child-1',
          title: 'Child',
          state: { state: 'running' }
        })
        notify('child-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child noise' } })
        notify('child-1', { sessionUpdate: 'session_info_update', title: 'Child title' })
        notify('parent', {
          sessionUpdate: 'session_message',
          messageId: 'm1',
          senderSessionId: 'parent',
          recipientSessionId: 'child-1'
        })
        notify('parent', {
          sessionUpdate: 'session_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: 'handoff' }
        })
        notify('parent', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'parent reply' } })
        emit({ id, result: { stopReason: 'end_turn' } })
      }
    }
  })

  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: (error) => {
      throw error
    },
    callbacks: {},
    events: {
      opened() {},
      content(_kind, part) {
        if (part.type === 'text') parentText.push(part.text)
      },
      tool() {},
      plan() {},
      planUpdate(plan) {
        planUpdates.push(plan)
      },
      planRemoved(planId) {
        removedPlans.push(planId)
      },
      subagent(update, parentId) {
        subagentEvents.push({ update, parentId })
      },
      subagentUpdate(sessionId, update) {
        childTraffic.push({ sessionId, update })
      },
      sessionMessage(update, sessionId) {
        sessionMessages.push({ sessionId, update })
      },
      title(title) {
        parentTitles.push(title)
      },
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    }
  })

  try {
    const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    await session.acp.runPrompt({
      inputId: runtimeId<'input'>('turn-1'),
      content: [{ type: 'text', text: 'go' }]
    })
    expect(planUpdates).toEqual([{ type: 'markdown', planId: 'p1', content: '- Draft', path: '/tmp/p1.md' }])
    expect(removedPlans).toEqual(['p1'])
    expect(parentText).toEqual(['parent reply'])
    expect(parentTitles).toEqual([])
    expect(subagentEvents).toMatchObject([{ parentId: 'parent', update: { sessionId: 'child-1', title: 'Child' } }])
    expect(childTraffic).toHaveLength(2)
    expect(sessionMessages).toHaveLength(2)

    childTraffic.length = 0
    notify('child-1', { sessionUpdate: 'tool_call', toolCallId: 'bg-tool-1', title: 'Background scan' })
    notify('child-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background reply' } })
    await vi.waitFor(() => expect(childTraffic).toHaveLength(2))
    expect(childTraffic).toMatchObject([
      {
        sessionId: 'child-1',
        update: { sessionUpdate: 'tool_call', toolCallId: 'bg-tool-1', title: 'Background scan' }
      },
      {
        sessionId: 'child-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background reply' } }
      }
    ])
  } finally {
    await client.shutdown()
  }
})

it('preserves live child updates across session/resume setup and configure before ready()', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const notify = (sessionId: string, update: object) =>
    emit({ method: 'session/update', params: { sessionId, update } })

  const configureGate = Promise.withResolvers<void>()
  const configureStarted = Promise.withResolvers<void>()
  const cancelled: string[] = []
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method, params } = JSON.parse(line) as {
        id?: number
        method: string
        params?: { sessionId?: string }
      }
      if (method === 'initialize') {
        emit({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } })
      }
      if (method === 'session/resume') {
        notify('resumed-root', {
          sessionUpdate: 'subagent_update',
          sessionId: 'child-1',
          title: 'Resumed Child',
          state: { state: 'running' }
        })
        notify('child-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'during-setup' } })
        notify('child-1', { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Child Tool', status: 'in_progress' })
        emit({ id, result: {} })
      }
      if (method === 'session/cancel' && params?.sessionId) {
        cancelled.push(params.sessionId)
      }
    }
  })

  const subagentEvents: unknown[] = []
  const childTraffic: Array<{ sessionId: string; update: object }> = []
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: (error) => {
      throw error
    },
    callbacks: {},
    events: {
      opened() {},
      content() {},
      tool() {},
      plan() {},
      subagent(update, parentId) {
        subagentEvents.push({ parentId, update })
      },
      subagentUpdate(sessionId, update) {
        childTraffic.push({ sessionId, update })
      },
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    }
  })

  try {
    const agent = await client.initialize()
    const restoring = agent.restore!({ sessionId: 'resumed-root', cwd: '/fixture', mcpServers: [] }, async () => {
      configureStarted.resolve()
      await configureGate.promise
    })
    await configureStarted.promise
    notify('child-1', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'during-configure' } })
    await vi.waitFor(() => expect(childTraffic).toHaveLength(3))
    configureGate.resolve()
    const handle = await restoring

    expect(subagentEvents).toMatchObject([
      { parentId: 'resumed-root', update: { sessionId: 'child-1', state: { state: 'running' } } }
    ])
    expect(childTraffic).toMatchObject([
      {
        sessionId: 'child-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'during-setup' } }
      },
      { sessionId: 'child-1', update: { sessionUpdate: 'tool_call', toolCallId: 'c1' } },
      {
        sessionId: 'child-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'during-configure' } }
      }
    ])
    expect(await handle.acp.cancelSubagent('child-1')).toBe(true)
    expect(await handle.acp.cancelSubagent('unknown-child')).toBe(false)
    await vi.waitFor(() => expect(cancelled).toEqual(['child-1']))
  } finally {
    configureGate.resolve()
    await client.shutdown()
  }
})

it('keeps replayed session/load subagent history out of live state while delivering post-load live updates', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const notify = (sessionId: string, update: object) =>
    emit({ method: 'session/update', params: { sessionId, update } })

  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      const { id, method } = JSON.parse(line) as { id?: number; method: string }
      if (method === 'initialize')
        emit({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
      if (method === 'session/load') {
        notify('loaded-root', {
          sessionUpdate: 'subagent_update',
          sessionId: 'child-hist',
          title: 'Historical Child',
          capabilities: { cancel: {} },
          state: { state: 'running' }
        })
        notify('child-hist', {
          sessionUpdate: 'subagent_update',
          sessionId: 'grandchild-hist',
          title: 'Historical Grandchild',
          capabilities: { cancel: {} },
          state: { state: 'running' }
        })
        notify('child-hist', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'replayed-only' } })
        emit({ id, result: {} })
      }
    }
  })

  const subagentEvents: Array<{
    parentId: string
    update: Parameters<NonNullable<AcpDesktopEvents['subagent']>>[0]
  }> = []
  const childTraffic: Array<{ sessionId: string; update: object }> = []
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: (error) => {
      throw error
    },
    callbacks: {},
    events: {
      opened() {},
      content() {},
      tool() {},
      plan() {},
      subagent(update, parentId) {
        subagentEvents.push({ parentId, update })
      },
      subagentUpdate(sessionId, update) {
        childTraffic.push({ sessionId, update })
      },
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    }
  })

  try {
    const agent = await client.initialize()
    await agent.restore!({ sessionId: 'loaded-root', cwd: '/fixture', mcpServers: [] }, async () => {})
    expect(subagentEvents).toHaveLength(2)
    expect(subagentEvents[0].update.title).toBe('Historical Child')
    expect(subagentEvents[0].update.state).toBeUndefined()
    expect(subagentEvents[0].update.capabilities).toBeUndefined()
    expect(subagentEvents[1].update.title).toBe('Historical Grandchild')
    expect(subagentEvents[1].update.state).toBeUndefined()
    expect(subagentEvents[1].update.capabilities).toBeUndefined()
    expect(childTraffic).toEqual([])

    notify('loaded-root', {
      sessionUpdate: 'subagent_update',
      sessionId: 'child-hist',
      state: { state: 'running' }
    })
    notify('child-hist', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live-after-load' } })
    await vi.waitFor(() => expect(childTraffic).toHaveLength(1))
    expect(subagentEvents[2].update.state).toEqual({ state: 'running' })
    expect(subagentEvents[2].update.capabilities).toBeUndefined()
    expect(childTraffic[0]).toMatchObject({
      sessionId: 'child-hist',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'live-after-load' } }
    })
  } finally {
    await client.shutdown()
  }
})

it('routes root updates only to observeUpdate and child updates only to opt-in observeChildUpdate', () => {
  const rootObserved: unknown[] = []
  const childObserved: Array<{ sessionId: string; update: unknown }> = []
  const stubSession = {
    id: 'root-session',
    prompt: async () => {
      throw new Error('unused')
    },
    cancel: async () => {},
    cancelSession: async () => {},
    close: undefined,
    setMode: async () => ({}),
    setConfigOption: async () => ({ configOptions: [] }),
    legacyModels: undefined,
    bindHarness: () => ({
      observeUpdate: (update: unknown) => {
        rootObserved.push(update)
      },
      observeChildUpdate: (update: unknown, sessionId: string) => {
        childObserved.push({ sessionId, update })
      }
    })
  }
  const controls = new AcpSessionControls()
  controls.initialize({}, undefined)

  const updates = bindDesktopUpdates(
    stubSession,
    controls,
    {
      opened() {},
      content() {},
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    },
    () => true
  )

  updates.receive({ sessionUpdate: 'tool_call', toolCallId: 'child-tool', title: 'Child' }, 'child-session')
  expect(rootObserved).toEqual([])
  expect(childObserved).toEqual([
    {
      sessionId: 'child-session',
      update: { sessionUpdate: 'tool_call', toolCallId: 'child-tool', title: 'Child' }
    }
  ])

  updates.receive({ sessionUpdate: 'tool_call', toolCallId: 'root-tool', title: 'Root' }, 'root-session')
  expect(rootObserved).toEqual([{ sessionUpdate: 'tool_call', toolCallId: 'root-tool', title: 'Root' }])
  expect(childObserved).toHaveLength(1)
})

it('opens synthetic post-settle continuation on new output, pauses during open tools/permissions, and settles cleanly', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const notify = (update: object) => emit({ method: 'session/update', params: { sessionId: 'session', update } })
  const prompts: Array<number | string> = []
  const cancelled: string[] = []
  let nextPromptDeferred = Promise.withResolvers<void>()

  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      if (!line) continue
      const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: { sessionId?: string } }
      if (msg.method === 'initialize' && msg.id != null) {
        emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (msg.method === 'session/new' && msg.id != null) {
        emit({ id: msg.id, result: { sessionId: 'session' } })
      } else if (msg.method === 'session/prompt' && msg.id != null) {
        prompts.push(msg.id)
        if (prompts.length > 1) {
          emit({ id: msg.id, result: { stopReason: 'end_turn' } })
          nextPromptDeferred.resolve()
        }
      } else if (msg.method === 'session/cancel' && msg.params?.sessionId) {
        cancelled.push(msg.params.sessionId)
      }
    }
  })

  const permissionGate = Promise.withResolvers<{ outcome: { outcome: 'selected'; optionId: string } }>()
  const nativeTurns: Array<{ state: string; cancelled?: true }> = []
  const chunks: string[] = []
  const tools: Array<{ id: string; status?: string }> = []

  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: (error) => {
      throw error
    },
    callbacks: {
      permission: async () => permissionGate.promise
    },
    events: {
      opened() {},
      nativeTurn(event) {
        nativeTurns.push({
          state: event.state,
          ...(event.state === 'finished' && event.cancelled ? { cancelled: true } : {})
        })
        return true
      },
      content(_kind, part) {
        if (part.type === 'text') chunks.push(part.text)
      },
      tool(id, patch) {
        tools.push({ id, status: patch.status ?? undefined })
      },
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    },
    harness: {
      bind: () => ({
        postSettleContinuation: { usageQuietMs: 40, idleQuietMs: 120 }
      })
    }
  })

  try {
    const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    const firstTurn = session.acp.runPrompt({
      inputId: runtimeId<'input'>('t1'),
      content: [{ type: 'text', text: 'start daemon' }]
    })
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'orig-cmd',
      kind: 'execute',
      title: 'daemon',
      status: 'in_progress'
    })
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Started' } })
    emit({ id: prompts[0], result: { stopReason: 'end_turn' } })
    await firstTurn
    expect(nativeTurns).toEqual([])

    // Tracked tool update after prompt ends must update in place without opening an empty continuation turn.
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 'orig-cmd', status: 'completed', rawOutput: 'done' })
    await vi.waitFor(() => expect(tools).toContainEqual({ id: 'orig-cmd', status: 'completed' }))
    expect(nativeTurns).toEqual([])

    // Post-settle continuation starts on new output and holds open while a continuation tool + permission are pending.
    notify({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Followup thought' } })
    notify({
      sessionUpdate: 'tool_call',
      toolCallId: 'follow-tool',
      kind: 'other',
      title: 'Check',
      status: 'in_progress'
    })
    emit({
      id: 'perm-1',
      method: 'session/request_permission',
      params: {
        sessionId: 'session',
        toolCall: { toolCallId: 'follow-tool', title: 'Check' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }]
      }
    })
    await vi.waitFor(() => expect(nativeTurns).toEqual([{ state: 'started' }]))

    await new Promise((resolve) => setTimeout(resolve, 180))
    expect(nativeTurns).toEqual([{ state: 'started' }])

    permissionGate.resolve({ outcome: { outcome: 'selected', optionId: 'allow' } })
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 'follow-tool', status: 'completed' })
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Followup done' } })
    notify({ sessionUpdate: 'usage_update', used: 100, size: 1000 })

    await vi.waitFor(() => expect(nativeTurns).toEqual([{ state: 'started' }, { state: 'finished' }]))
    expect(chunks).toEqual(['Started', 'Followup thought', 'Followup done'])

    // Yield quiet window immediately when a new user prompt arrives.
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Idle reminder' } })
    await vi.waitFor(() => expect(nativeTurns).toHaveLength(3))
    nextPromptDeferred = Promise.withResolvers<void>()
    await session.acp.runPrompt({
      inputId: runtimeId<'input'>('t2'),
      content: [{ type: 'text', text: 'next prompt' }]
    })
    await nextPromptDeferred.promise
    expect(nativeTurns).toHaveLength(4)

    // Cancel active synthetic turn cleanly on interrupt().
    notify({ sessionUpdate: 'tool_call', toolCallId: 'cancel-tool', title: 'Wait', status: 'in_progress' })
    await vi.waitFor(() => expect(nativeTurns).toHaveLength(5))
    const interrupted = await session.interrupt!()
    expect(interrupted.status).toBe('confirmed')
    expect(cancelled).toContain('session')
    expect(nativeTurns.at(-1)).toEqual({ state: 'finished', cancelled: true })
  } finally {
    await client.shutdown()
  }
})

it('intercepts non-standard sessionUpdate kinds via onSessionUpdate and routes backgroundTasks + wildcard finish', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const notify = (update: object) => emit({ method: 'session/update', params: { sessionId: 'session', update } })
  const prompts: Array<number | string> = []
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      if (!line) continue
      const msg = JSON.parse(line) as { id?: number | string; method?: string }
      if (msg.method === 'initialize' && msg.id != null) {
        emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (msg.method === 'session/new' && msg.id != null) {
        emit({ id: msg.id, result: { sessionId: 'session' } })
      } else if (msg.method === 'session/prompt' && msg.id != null) {
        prompts.push(msg.id)
      }
    }
  })

  const order: string[] = []
  const bgSnapshots: Array<readonly { id: string; type: string; description: string }[]> = []
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: (error) => {
      throw error
    },
    callbacks: {},
    events: {
      opened() {},
      nativeTurn(event) {
        order.push(`turn:${event.state}`)
        return true
      },
      backgroundTasks(tasks) {
        order.push(`bg:${tasks.map((t) => t.id).join(',')}`)
        bgSnapshots.push(tasks)
      },
      content(_kind, part) {
        if (part.type === 'text') order.push(`text:${part.text}`)
      },
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    },
    harness: {
      registerProtocol(host) {
        host.onSessionUpdate(
          'custom_terminal',
          z.object({
            sessionId: z.string(),
            update: z.object({ terminalId: z.string(), done: z.boolean().optional() })
          }),
          ({ sessionId, update }) => {
            host.backgroundTasks(
              sessionId,
              update.done ? [] : [{ id: update.terminalId, type: 'local_bash', description: 'bg worker' }]
            )
          }
        )
        host.onSessionUpdate('custom_end', z.object({ sessionId: z.string() }), ({ sessionId }) => {
          host.nativeTurn({ state: 'finished', sessionId, id: '*' })
        })
        return () => ({ read: () => undefined, release() {} })
      },
      bind: () => ({
        postSettleContinuation: { usageQuietMs: 5000, idleQuietMs: 5000 }
      })
    }
  })

  try {
    const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    const p1 = session.acp.runPrompt({
      inputId: runtimeId<'input'>('t1'),
      content: [{ type: 'text', text: 'run' }]
    })
    await vi.waitFor(() => expect(prompts).toHaveLength(1))
    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p1' } })
    notify({ sessionUpdate: 'custom_terminal', terminalId: 'term-1' })
    emit({ id: prompts[0], result: { stopReason: 'end_turn' } })
    await p1

    notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wake' } })
    notify({ sessionUpdate: 'custom_terminal', terminalId: 'term-1', done: true })
    notify({ sessionUpdate: 'custom_end' })
    await vi.waitFor(() => expect(order).toContain('turn:finished'))
    expect(order).toEqual(['text:p1', 'bg:term-1', 'turn:started', 'text:wake', 'bg:', 'turn:finished'])
    expect(bgSnapshots).toEqual([[{ id: 'term-1', type: 'local_bash', description: 'bg worker' }], []])
  } finally {
    await client.shutdown()
  }
})

it('does not stall or kill the connection when an unrecognized or malformed session/update precedes ordered interceptors', async () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (...frames: object[]) =>
    stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')
  const prompt = Promise.withResolvers<number | string>()
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      if (!line) continue
      const msg = JSON.parse(line) as { id?: number | string; method?: string }
      if (msg.method === 'initialize' && msg.id != null) {
        emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (msg.method === 'session/new' && msg.id != null) {
        emit({ id: msg.id, result: { sessionId: 'session' } })
      } else if (msg.method === 'session/prompt' && msg.id != null) {
        prompt.resolve(msg.id)
      }
    }
  })

  const order: string[] = []
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: (error) => {
      throw error
    },
    callbacks: {},
    events: {
      opened() {},
      nativeTurn(event) {
        order.push(`turn:${event.state}`)
        return true
      },
      backgroundTasks(tasks) {
        order.push(`bg:${tasks.map((task) => task.id).join(',')}`)
      },
      content(_kind, part) {
        if (part.type === 'text') order.push(`text:${part.text}`)
      },
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    },
    harness: {
      registerProtocol(host) {
        host.onSessionUpdate(
          'custom_terminal',
          z.object({ sessionId: z.string(), update: z.object({ terminalId: z.string() }) }),
          ({ sessionId, update }) => {
            host.backgroundTasks(sessionId, [{ id: update.terminalId, type: 'local_bash', description: 'bg' }])
          }
        )
        host.onNotification('_fixture/turn', turn, host.nativeTurn)
        return () => ({ read: () => undefined, release() {} })
      }
    }
  })

  try {
    const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    const run = session.acp.runPrompt({
      inputId: runtimeId<'input'>('t1'),
      content: [{ type: 'text', text: 'run' }]
    })
    const promptId = await prompt.promise
    emit(
      {
        method: 'session/update',
        params: {
          sessionId: 'session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before' } }
        }
      },
      {
        method: 'session/update',
        params: { sessionId: 'session', update: { sessionUpdate: 'future_unregistered_update', extra: true } }
      },
      {
        method: 'session/update',
        params: { sessionId: 'session', update: { sessionUpdate: 'custom_terminal', terminalId: 'term-1' } }
      },
      {
        method: 'session/update',
        params: { sessionId: 'session', update: { sessionUpdate: 'agent_message_chunk' } }
      },
      {
        method: '_fixture/turn',
        params: { sessionId: 'session', id: 'native-1', state: 'started' }
      },
      {
        method: 'session/update',
        params: {
          sessionId: 'session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after' } }
        }
      },
      {
        method: '_fixture/turn',
        params: { sessionId: 'session', id: 'native-1', state: 'finished' }
      },
      { id: promptId, result: { stopReason: 'end_turn' } }
    )

    await vi.waitFor(() => expect(order).toEqual(['text:before', 'bg:term-1']), { timeout: 1500 })
    await Promise.race([
      run,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('prompt stalled')), 1500))
    ])
    session.acp.drainNativeTurn()
    expect(order).toEqual(['text:before', 'bg:term-1', 'turn:started', 'text:after', 'turn:finished'])
  } finally {
    await client.shutdown()
    errorSpy.mockRestore()
  }
})

it('isolates schema validation failures in ordered interceptors without tearing down the ACP connection', async () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (...frames: object[]) =>
    stdout.write(frames.map((frame) => JSON.stringify({ jsonrpc: '2.0', ...frame })).join('\n') + '\n')
  const prompt = Promise.withResolvers<number | string>()
  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      if (!line) continue
      const msg = JSON.parse(line) as { id?: number | string; method?: string }
      if (msg.method === 'initialize' && msg.id != null) {
        emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (msg.method === 'session/new' && msg.id != null) {
        emit({ id: msg.id, result: { sessionId: 'session' } })
      } else if (msg.method === 'session/prompt' && msg.id != null) {
        prompt.resolve(msg.id)
      }
    }
  })

  const order: string[] = []
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: (error) => {
      throw error
    },
    callbacks: {},
    events: {
      opened() {},
      nativeTurn(event) {
        order.push(`turn:${event.state}`)
        return true
      },
      backgroundTasks(tasks) {
        order.push(`bg:${tasks.map((task) => task.id).join(',')}`)
      },
      content(_kind, part) {
        if (part.type === 'text') order.push(`text:${part.text}`)
      },
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    },
    harness: {
      registerProtocol(host) {
        host.onSessionUpdate(
          'custom_terminal',
          z.object({ sessionId: z.string(), update: z.object({ terminalId: z.string() }) }),
          ({ sessionId, update }) => {
            host.backgroundTasks(sessionId, [{ id: update.terminalId, type: 'local_bash', description: 'bg' }])
          }
        )
        host.onNotification('_fixture/turn', turn, host.nativeTurn)
        return () => ({ read: () => undefined, release() {} })
      }
    }
  })

  try {
    const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
    const run = session.acp.runPrompt({
      inputId: runtimeId<'input'>('t1'),
      content: [{ type: 'text', text: 'run' }]
    })
    const promptId = await prompt.promise
    emit(
      // Malformed custom_terminal (missing terminalId) and malformed _fixture/turn (unknown state)
      { method: 'session/update', params: { sessionId: 'session', update: { sessionUpdate: 'custom_terminal' } } },
      { method: '_fixture/turn', params: { sessionId: 'session', id: 'bad', state: 'invalid' } },
      // Subsequent valid frames must still arrive in order and complete the prompt
      {
        method: 'session/update',
        params: {
          sessionId: 'session',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } }
        }
      },
      {
        method: 'session/update',
        params: { sessionId: 'session', update: { sessionUpdate: 'custom_terminal', terminalId: 'term-2' } }
      },
      { id: promptId, result: { stopReason: 'end_turn' } }
    )

    await Promise.race([
      run,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('prompt stalled')), 1500))
    ])
    expect(order).toEqual(['text:ok', 'bg:term-2'])
  } finally {
    await client.shutdown()
    errorSpy.mockRestore()
  }
})

it('settles an active synthetic post-settle turn on releaseObserver, ignores later post-settle output, and preserves real native turns', async () => {
  const nativeTurns: Array<{ state: string; id: string }> = []
  const makeUpdates = () => {
    const stubSession = {
      id: 'synth-session',
      prompt: async () => {
        throw new Error('unused')
      },
      cancel: async () => {},
      cancelSession: async () => {},
      close: undefined,
      setMode: async () => ({}),
      setConfigOption: async () => ({ configOptions: [] }),
      legacyModels: undefined,
      bindHarness: () => ({
        postSettleContinuation: { usageQuietMs: 40, idleQuietMs: 120 }
      })
    }
    const controls = new AcpSessionControls()
    controls.initialize({}, undefined)
    const updates = bindDesktopUpdates(
      stubSession,
      controls,
      {
        opened() {},
        nativeTurn(event) {
          nativeTurns.push({ state: event.state, id: event.id })
          return true
        },
        content() {},
        tool() {},
        plan() {},
        title() {},
        notice() {},
        usage() {},
        commands() {},
        options() {},
        compaction() {}
      },
      () => false
    )
    updates.ready()
    return updates
  }

  // Synthetic post-settle turn must resolve its work promise and clear busy when the observer is released.
  const synthetic = makeUpdates()
  synthetic.receive({ sessionUpdate: 'tool_call', toolCallId: 'bg-1', title: 'Watch', status: 'in_progress' })
  expect(synthetic.busy).toBe(true)
  expect(synthetic.isSyntheticNativeTurn).toBe(true)
  const syntheticWork = synthetic.work
  expect(syntheticWork).toBeDefined()

  synthetic.releaseObserver()
  expect(synthetic.busy).toBe(false)
  expect(synthetic.isSyntheticNativeTurn).toBe(false)
  expect(synthetic.work).toBeUndefined()
  await expect(
    Promise.race([
      syntheticWork!.then(() => 'resolved'),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 100))
    ])
  ).resolves.toBe('resolved')
  // No finished callback should fire on the released observer.
  expect(nativeTurns).toEqual([{ state: 'started', id: 'post-settle:synth-session:1' }])

  // Late post-settle updates arriving after releaseObserver must not open an observer-less synthetic turn.
  synthetic.receive({ sessionUpdate: 'tool_call', toolCallId: 'bg-2', title: 'Late', status: 'in_progress' })
  expect(synthetic.busy).toBe(false)
  expect(synthetic.isSyntheticNativeTurn).toBe(false)
  expect(synthetic.work).toBeUndefined()

  // Real agent-owned native turns must still remain tracked until the remote finished event arrives.
  const remote = makeUpdates()
  remote.acceptNativeTurn({ state: 'started', sessionId: 'synth-session', id: 'remote-1' })
  expect(remote.busy).toBe(true)
  expect(remote.isSyntheticNativeTurn).toBe(false)
  const remoteWork = remote.work
  expect(remoteWork).toBeDefined()

  remote.releaseObserver()
  expect(remote.busy).toBe(true)
  expect(remote.work).toBe(remoteWork)
  remote.acceptNativeTurn({ state: 'finished', sessionId: 'synth-session', id: 'remote-1' })
  expect(remote.busy).toBe(false)
  expect(remote.work).toBeUndefined()
  await expect(remoteWork).resolves.toBeUndefined()
})

it('does not stall client.shutdown() after session.release() during an active synthetic post-settle continuation', async () => {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  const notify = (update: object) => emit({ method: 'session/update', params: { sessionId: 'session', update } })
  const reported: unknown[] = []

  stdin.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().trim().split('\n')) {
      if (!line) continue
      const msg = JSON.parse(line) as { id?: number | string; method?: string }
      if (msg.method === 'initialize' && msg.id != null) {
        emit({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
      } else if (msg.method === 'session/new' && msg.id != null) {
        emit({ id: msg.id, result: { sessionId: 'session' } })
      }
    }
  })

  const nativeTurns: Array<{ state: string }> = []
  const client = connectAcpStdio(stdin, stdout, {
    clientInfo: { name: 'fixture', version: '0.0.0' },
    backendId: runtimeId<'backend'>('fixture'),
    closeAndJoin: async () => {
      stdin.destroy()
      stdout.destroy()
    },
    report: (error) => {
      reported.push(error)
    },
    callbacks: {},
    events: {
      opened() {},
      nativeTurn(event) {
        nativeTurns.push({ state: event.state })
        return true
      },
      content() {},
      tool() {},
      plan() {},
      title() {},
      notice() {},
      usage() {},
      commands() {},
      options() {},
      compaction() {}
    },
    harness: {
      bind: () => ({
        postSettleContinuation: { usageQuietMs: 40, idleQuietMs: 120 }
      })
    }
  })

  const session = await (await client.initialize()).create({ cwd: '/fixture', mcpServers: [] }, async () => {})
  notify({ sessionUpdate: 'tool_call', toolCallId: 'bg-open', title: 'Background work', status: 'in_progress' })
  await vi.waitFor(() => expect(nativeTurns).toEqual([{ state: 'started' }]))

  await session.release()
  expect(nativeTurns).toEqual([{ state: 'started' }])

  const shutdownResult = await Promise.race([
    client.shutdown(),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('shutdown stalled on orphaned synthetic native turn')), 1500)
    )
  ])
  expect(shutdownResult).toBeUndefined()
  expect(reported).toEqual([])
})
