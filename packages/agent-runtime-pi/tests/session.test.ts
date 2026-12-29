import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'

import type { RpcCommand } from '@earendil-works/pi-coding-agent'
import { expect, expectTypeOf, it } from 'vitest'

import { runtimeId, type ObservationPayload } from '@cherrystudio/agent-runtime'
import { spawnLocalAgentStdio } from '@cherrystudio/agent-runtime/stdio'

import { createPiRuntime, startPiRpc, type PiSessionOptions } from '../src'

const expected = [
  'prompt',
  'steer',
  'follow_up',
  'abort',
  'clear_queue',
  'new_session',
  'get_state',
  'set_model',
  'cycle_model',
  'get_available_models',
  'set_thinking_level',
  'cycle_thinking_level',
  'get_available_thinking_levels',
  'set_steering_mode',
  'set_follow_up_mode',
  'compact',
  'set_auto_compaction',
  'set_auto_retry',
  'abort_retry',
  'bash',
  'abort_bash',
  'get_session_stats',
  'export_html',
  'switch_session',
  'fork',
  'clone',
  'get_fork_messages',
  'get_entries',
  'get_tree',
  'get_last_assistant_text',
  'set_session_name',
  'get_messages',
  'get_commands'
] as const
expectTypeOf<(typeof expected)[number]>().toEqualTypeOf<RpcCommand['type']>()

it('exercises every native Pi command and keeps HTTP knowledge tools across session switches', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-rpc-'))
  const exercised = new Set<string>()
  const image = {
    type: 'image' as const,
    mimeType: 'image/png',
    data: 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC'
  }
  let imageSeen = false
  let toolAvailable = false
  const calls: string[] = []
  const sessions = new Set<string>()
  let nextSession = 0
  let mode: 'tools' | 'hold' | 'fail' | 'retry' = 'tools'
  const held = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/mcp') {
      if (req.headers['x-knowledge'] !== 'local-only') {
        res.writeHead(403).end()
        return
      }
      if (req.method === 'DELETE') {
        sessions.delete(String(req.headers['mcp-session-id']))
        res.writeHead(204).end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      const { id, method, params } = JSON.parse(body)
      if (method === 'initialize') {
        const sessionId = String(++nextSession)
        sessions.add(sessionId)
        res.setHeader('mcp-session-id', sessionId)
      }
      calls.push(method)
      if (id === undefined) {
        res.writeHead(202).end()
        return
      }
      const result =
        method === 'initialize'
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'local', version: '1' }
            }
          : method === 'tools/list'
            ? {
                tools: [
                  {
                    name: 'search',
                    description: 'Look up a fact',
                    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
                  }
                ]
              }
            : { content: [{ type: 'text', text: 'answer for ' + params.arguments.query }] }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
      return
    }
    if (mode === 'hold') {
      held.resolve()
      return
    }
    if (mode === 'fail' || mode === 'retry') {
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          error: { message: mode === 'retry' ? 'overloaded' : 'fixture model error', type: 'invalid_request_error' }
        })
      )
      return
    }
    imageSeen ||= body.includes('data:image/png;base64,')
    const request = JSON.parse(body)
    const name = 'mcp__kb__search'
    const answered = body.includes('answer for cherries')
    const available = request.tools?.some((t: { function: { name: string } }) => t.function.name === name)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    toolAvailable = Boolean(available)
    const tool = available && !answered && !calls.includes('tools/call')
    const delta = tool
      ? {
          tool_calls: [
            { index: 0, id: 'call_1', type: 'function', function: { name, arguments: '{"query":"cherries"}' } }
          ]
        }
      : { content: answered ? 'found' : 'missing' }
    for (const choice of [
      { delta: { role: 'assistant', ...delta }, finish_reason: null },
      { delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }
    ]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'local',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fixture',
            choices: [{ index: 0, ...choice }]
          }) +
          '\n\n'
      )
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No test port')
  const baseUrl = 'http://127.0.0.1:' + address.port
  await writeFile(
    join(cwd, 'models.json'),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl,
          api: 'openai-completions',
          apiKey: 'fixture',
          models: [{ id: 'fixture', input: ['text', 'image'], reasoning: true }, { id: 'other' }]
        }
      }
    })
  )
  await writeFile(join(cwd, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 1 } }))
  const options = (header: string): PiSessionOptions => ({
    backendId: runtimeId('pi'),
    report: console.error,
    launch: {
      executable: process.execPath,
      args: [
        process.env.PI_RPC_TEST_CLI ?? resolve('node_modules/@earendil-works/pi-coding-agent/dist/cli.js'),
        '--session-dir',
        join(cwd, 'sessions'),
        '--provider',
        'fixture',
        '--model',
        'fixture'
      ],
      cwd,
      env: { HOME: cwd, PATH: process.env.PATH ?? '', PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' }
    },
    mcpServers: [{ name: 'kb', url: baseUrl + '/mcp', headers: { 'x-knowledge': header } }],
    spawn(spec) {
      expect(spec.args.join(' ')).not.toContain('local-only')
      const child = spawnLocalAgentStdio(spec, true)
      const stdin = new PassThrough()
      stdin.pipe(child.stdin)
      stdin.on('data', (chunk) => {
        const command: RpcCommand = JSON.parse(String(chunk))
        exercised.add(command.type)
      })
      return { ...child, stdin }
    }
  })
  const start = async (header: string) => {
    const { mcpServers, ...base } = options(header)
    return createPiRuntime(base).create({ mcpServers })
  }
  try {
    const direct = await startPiRpc({ ...options('local-only'), spawn: undefined })
    try {
      expect((await direct.request({ type: 'get_state' })).model?.id).toBe('fixture')
    } finally {
      await direct.close()
    }
    expect(await direct.closed).toMatchObject({ kind: 'exited' })
    const created = await start('local-only')
    if (created.status !== 'confirmed') throw new Error(created.error.message)
    const session = created.value
    try {
      const events: ObservationPayload[] = []
      await session.observe((e) => {
        events.push(e)
      })
      expect(
        await session.input.submit({ inputId: runtimeId('first'), text: 'Find cherries', images: [image] })
      ).toMatchObject({
        status: 'acknowledged'
      })
      await expect
        .poll(() => events.filter((e) => e.type === 'input.changed').at(-1)?.input.outcome, { timeout: 10000 })
        .toBe('completed')
      expect(imageSeen).toBe(true)
      imageSeen = false
      expect(
        events.some(
          (e) =>
            e.type === 'message.reconcile' &&
            e.message.parts.some((p) => p.type === 'file' && p.mediaType === 'image/png')
        )
      ).toBe(true)
      expect(calls).toContain('tools/call')
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'message.tool-output',
          tool: expect.objectContaining({ state: 'output-available', toolName: 'mcp__kb__search' })
        })
      )
      expect(events).toContainEqual(expect.objectContaining({ type: 'message.text-append', text: 'found' }))
      expect(await session.contextUsage()).toMatchObject({
        status: 'confirmed',
        value: { model: 'fixture/fixture', basis: 'current-context', contextWindow: expect.any(Number) }
      })
      const outcome = (id: string) =>
        events.filter((e) => e.type === 'input.changed').find((e) => e.input.inputId === id && e.input.outcome)?.input
          .outcome
      mode = 'hold'
      expect(await session.input.submit({ inputId: runtimeId('second'), text: 'Wait here' })).toMatchObject({
        status: 'acknowledged'
      })
      await held.promise
      expect(await session.interrupt!()).toMatchObject({ status: 'confirmed' })
      await expect.poll(() => outcome('second'), { timeout: 5000 }).toBe('aborted')
      mode = 'fail'
      expect(await session.input.submit({ inputId: runtimeId('third'), text: 'Fail now' })).toMatchObject({
        status: 'acknowledged'
      })
      await expect.poll(() => outcome('third'), { timeout: 5000 }).toBe('failed')
    } finally {
      await session.release()
    }
    expect([...exercised].sort()).toEqual(['abort', 'get_session_stats', 'get_state', 'prompt'])
    mode = 'tools'
    let settled = 0
    const retries: unknown[] = []
    const native = await startPiRpc({
      ...options('local-only'),
      onEvent(e) {
        if (e.type === 'agent_settled') settled++
        if (e.type === 'auto_retry_start' || e.type === 'auto_retry_end') retries.push(e)
      }
    })
    const { request } = native
    try {
      expect((await request({ type: 'get_available_models' })).models.some((m) => m.id === 'fixture')).toBe(true)
      await request({ type: 'cycle_model' })
      expect(await request({ type: 'set_model', provider: 'fixture', modelId: 'fixture' })).toMatchObject({
        id: 'fixture'
      })
      expect((await request({ type: 'get_available_thinking_levels' })).levels).toContain('low')
      await request({ type: 'cycle_thinking_level' })
      await request({ type: 'set_thinking_level', level: 'low' })
      await request({ type: 'set_steering_mode', mode: 'all' })
      await request({ type: 'set_follow_up_mode', mode: 'one-at-a-time' })
      await request({ type: 'set_auto_compaction', enabled: false })
      await request({ type: 'set_auto_retry', enabled: false })
      expect(await request({ type: 'get_state' })).toMatchObject({
        thinkingLevel: 'low',
        steeringMode: 'all',
        followUpMode: 'one-at-a-time',
        autoCompactionEnabled: false
      })
      expect((await request({ type: 'get_commands' })).commands).toBeInstanceOf(Array)
      expect(await request({ type: 'prompt', message: 'Describe this', images: [image] })).toEqual({
        disposition: 'started'
      })
      await expect.poll(() => settled, { timeout: 5000 }).toBe(1)
      expect(imageSeen).toBe(true)
      expect(await request({ type: 'get_last_assistant_text' })).toEqual({ text: 'missing' })
      await request({ type: 'set_session_name', name: 'original' })
      const original = await request({ type: 'get_state' })
      expect(original.sessionName).toBe('original')
      expect(original.sessionFile).toBeTruthy()
      expect((await request({ type: 'get_messages' })).messages.map((m) => m.role).slice(-2)).toEqual([
        'user',
        'assistant'
      ])
      const { entries, leafId } = await request({ type: 'get_entries' })
      expect(entries.length).toBeGreaterThan(1)
      expect((await request({ type: 'get_entries', since: leafId! })).entries).toHaveLength(0)
      expect((await request({ type: 'get_tree' })).leafId).toBe(leafId)
      const { messages } = await request({ type: 'get_fork_messages' })
      expect(messages[0].text).toContain('Describe this')
      mode = 'hold'
      await request({ type: 'prompt', message: 'waiting' })
      await expect.poll(async () => (await request({ type: 'get_state' })).isStreaming).toBe(true)
      expect(await request({ type: 'steer', message: 'adjust' })).toEqual({ disposition: 'queued' })
      expect(await request({ type: 'follow_up', message: 'later' })).toEqual({ disposition: 'queued' })
      expect(await request({ type: 'clear_queue' })).toEqual({ steering: ['adjust'], followUp: ['later'] })
      await request({ type: 'abort' })
      await expect.poll(() => settled, { timeout: 5000 }).toBe(2)
      mode = 'tools'
      expect(await request({ type: 'bash', command: 'printf cherry', excludeFromContext: true })).toMatchObject({
        exitCode: 0,
        output: 'cherry'
      })
      const running = request({ type: 'bash', command: 'printf ready > started && sleep 10', excludeFromContext: true })
      await expect.poll(() => readFile(join(cwd, 'started'), 'utf8').catch(() => ''), { timeout: 3000 }).toBe('ready')
      await request({ type: 'abort_bash' })
      expect(await running).toMatchObject({ cancelled: true })
      const path = join(cwd, 'session.html')
      expect(await request({ type: 'export_html', outputPath: path })).toEqual({ path })
      const data = (await readFile(path, 'utf8')).match(/id="session-data"[^>]*>([^<]+)/)?.[1]
      expect(Buffer.from(data ?? '', 'base64').toString()).toContain('Describe this')
      expect(await request({ type: 'clone' })).toEqual({ cancelled: false })
      expect((await request({ type: 'get_state' })).sessionId).not.toBe(original.sessionId)
      expect(await request({ type: 'fork', entryId: messages[0].entryId })).toMatchObject({
        cancelled: false,
        text: 'Describe this'
      })
      expect(await request({ type: 'new_session' })).toMatchObject({ cancelled: false })
      expect((await request({ type: 'get_messages' })).messages.some((m) => m.role === 'user')).toBe(false)
      expect(await request({ type: 'switch_session', sessionPath: original.sessionFile! })).toMatchObject({
        cancelled: false
      })
      expect((await request({ type: 'get_state' })).sessionId).toBe(original.sessionId)
      calls.length = 0
      toolAvailable = false
      await request({ type: 'prompt', message: 'after switch' })
      await expect.poll(() => settled, { timeout: 5000 }).toBe(3)
      expect(toolAvailable).toBe(true)
      expect(calls).toContain('tools/call')
      expect(await request({ type: 'get_last_assistant_text' })).toEqual({ text: 'found' })
      expect(await request({ type: 'compact', customInstructions: 'Summarize' })).toMatchObject({
        summary: expect.any(String)
      })
      mode = 'retry'
      await request({ type: 'set_auto_retry', enabled: true })
      await request({ type: 'prompt', message: 'retry please' })
      await expect.poll(() => retries.length, { timeout: 5000 }).toBe(1)
      await request({ type: 'abort_retry' })
      await expect
        .poll(() => retries.at(-1))
        .toMatchObject({ type: 'auto_retry_end', success: false, finalError: 'Retry cancelled' })
      expect([...exercised].sort()).toEqual([...expected].sort())
    } finally {
      await native.close()
    }
    expect(sessions.size).toBe(0)
    expect(await start('wrong')).toMatchObject({
      status: 'unknown',
      error: { operation: 'create', message: 'Pi HTTP MCP extension failed to initialize' }
    })
  } finally {
    server.close()
    server.closeAllConnections()
    await rm(cwd, { recursive: true, force: true })
  }
}, 45000)

it('times out a stalled standalone HTTP MCP tools/call instead of hanging indefinitely', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'cherry-pi-mcp-timeout-'))
  let toolErrorText = ''
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/mcp') {
      if (req.method === 'DELETE') {
        res.writeHead(204).end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      const { id, method, params } = JSON.parse(body)
      if (method === 'initialize') res.setHeader('mcp-session-id', 'stall-1')
      if (id === undefined) {
        res.writeHead(202).end()
        return
      }
      if (method === 'tools/call') {
        // Keep the response open past the configured timeoutMs deadline.
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        return
      }
      const result =
        method === 'initialize'
          ? {
              protocolVersion: params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: 'stall', version: '1' }
            }
          : {
              tools: [
                {
                  name: 'hang',
                  description: 'Never responds',
                  inputSchema: { type: 'object', properties: {} }
                }
              ]
            }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
      return
    }
    const request = JSON.parse(body)
    const toolMsg = request.messages?.find((m: { role?: string }) => m.role === 'tool')
    if (toolMsg) {
      toolErrorText = typeof toolMsg.content === 'string' ? toolMsg.content : JSON.stringify(toolMsg.content)
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const delta = toolMsg
      ? { content: 'recovered after timeout' }
      : {
          tool_calls: [
            { index: 0, id: 'call_hang', type: 'function', function: { name: 'mcp__stall__hang', arguments: '{}' } }
          ]
        }
    for (const choice of [
      { delta: { role: 'assistant', ...delta }, finish_reason: null },
      { delta: {}, finish_reason: toolMsg ? 'stop' : 'tool_calls' }
    ]) {
      res.write(
        'data: ' +
          JSON.stringify({
            id: 'local',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fixture',
            choices: [{ index: 0, ...choice }]
          }) +
          '\n\n'
      )
    }
    res.end('data: [DONE]\n\n')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No test port')
  const baseUrl = 'http://127.0.0.1:' + address.port
  await writeFile(
    join(cwd, 'models.json'),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl,
          api: 'openai-completions',
          apiKey: 'fixture',
          models: [{ id: 'fixture', name: 'Fixture' }]
        }
      }
    })
  )
  const runtime = createPiRuntime({
    backendId: runtimeId('pi-timeout'),
    report: console.error,
    launch: {
      executable: process.execPath,
      args: [
        process.env.PI_RPC_TEST_CLI ?? resolve('node_modules/@earendil-works/pi-coding-agent/dist/cli.js'),
        '--session-dir',
        join(cwd, 'sessions'),
        '--provider',
        'fixture',
        '--model',
        'fixture'
      ],
      cwd,
      env: { HOME: cwd, PATH: process.env.PATH ?? '', PI_CODING_AGENT_DIR: cwd, PI_OFFLINE: '1' }
    }
  })
  try {
    const opened = await runtime.create({
      mcpServers: [{ name: 'stall', url: baseUrl + '/mcp', timeoutMs: 250 }]
    })
    expect(opened.status).toBe('confirmed')
    if (opened.status !== 'confirmed') throw new Error(opened.error.message)
    const handle = opened.value
    try {
      const started = Date.now()
      const submitted = await handle.input.submit({ inputId: runtimeId('hang-1'), text: 'call hang' })
      expect(submitted.status).toBe('acknowledged')
      await expect.poll(() => toolErrorText, { timeout: 10_000 }).toMatch(/timed out/i)
      expect(Date.now() - started).toBeLessThan(8_000)
    } finally {
      await handle.release()
    }
  } finally {
    await runtime.shutdown()
    server.close()
    server.closeAllConnections()
    await rm(cwd, { recursive: true, force: true })
  }
}, 20000)
