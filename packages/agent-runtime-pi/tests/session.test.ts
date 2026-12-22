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

import { startPiSession, startPiRpc, type PiCommands, type PiSessionOptions } from '../src'

expectTypeOf<keyof PiCommands>().toEqualTypeOf<RpcCommand['type']>()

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
  const start = (header: string) => startPiSession(options(header))
  try {
    const direct = await startPiRpc({ ...options('local-only'), spawn: undefined })
    try {
      expect((await direct.commands.get_state()).model?.id).toBe('fixture')
    } finally {
      await direct.close()
    }
    expect(await direct.closed).toMatchObject({ kind: 'exited' })
    const session = await start('local-only')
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
    const api = native.commands
    try {
      expect((await api.get_available_models()).models.some((m) => m.id === 'fixture')).toBe(true)
      await api.cycle_model()
      expect(await api.set_model('fixture', 'fixture')).toMatchObject({ id: 'fixture' })
      expect((await api.get_available_thinking_levels()).levels).toContain('low')
      await api.cycle_thinking_level()
      await api.set_thinking_level('low')
      await api.set_steering_mode('all')
      await api.set_follow_up_mode('one-at-a-time')
      await api.set_auto_compaction(false)
      await api.set_auto_retry(false)
      expect(await api.get_state()).toMatchObject({
        thinkingLevel: 'low',
        steeringMode: 'all',
        followUpMode: 'one-at-a-time',
        autoCompactionEnabled: false
      })
      expect((await api.get_commands()).commands).toBeInstanceOf(Array)
      expect(await api.prompt('Describe this', [image])).toEqual({ disposition: 'started' })
      await expect.poll(() => settled, { timeout: 5000 }).toBe(1)
      expect(imageSeen).toBe(true)
      expect(await api.get_last_assistant_text()).toEqual({ text: 'missing' })
      await api.set_session_name('original')
      const original = await api.get_state()
      expect(original.sessionName).toBe('original')
      expect(original.sessionFile).toBeTruthy()
      expect((await api.get_messages()).messages.map((m) => m.role).slice(-2)).toEqual(['user', 'assistant'])
      const { entries, leafId } = await api.get_entries()
      expect(entries.length).toBeGreaterThan(1)
      expect((await api.get_entries(leafId!)).entries).toHaveLength(0)
      expect((await api.get_tree()).leafId).toBe(leafId)
      const { messages } = await api.get_fork_messages()
      expect(messages[0].text).toContain('Describe this')
      mode = 'hold'
      await api.prompt('waiting')
      await expect.poll(async () => (await api.get_state()).isStreaming).toBe(true)
      expect(await api.steer('adjust')).toEqual({ disposition: 'queued' })
      expect(await api.follow_up('later')).toEqual({ disposition: 'queued' })
      expect(await api.clear_queue()).toEqual({ steering: ['adjust'], followUp: ['later'] })
      await api.abort()
      await expect.poll(() => settled, { timeout: 5000 }).toBe(2)
      mode = 'tools'
      expect(await api.bash('printf cherry', true)).toMatchObject({ exitCode: 0, output: 'cherry' })
      const running = api.bash('printf ready > started && sleep 10', true)
      await expect.poll(() => readFile(join(cwd, 'started'), 'utf8').catch(() => ''), { timeout: 3000 }).toBe('ready')
      await api.abort_bash()
      expect(await running).toMatchObject({ cancelled: true })
      const path = join(cwd, 'session.html')
      expect(await api.export_html(path)).toEqual({ path })
      const data = (await readFile(path, 'utf8')).match(/id="session-data"[^>]*>([^<]+)/)?.[1]
      expect(Buffer.from(data ?? '', 'base64').toString()).toContain('Describe this')
      expect(await api.clone()).toEqual({ cancelled: false })
      expect((await api.get_state()).sessionId).not.toBe(original.sessionId)
      expect(await api.fork(messages[0].entryId)).toMatchObject({ cancelled: false, text: 'Describe this' })
      expect(await api.new_session()).toMatchObject({ cancelled: false })
      expect((await api.get_messages()).messages.some((m) => m.role === 'user')).toBe(false)
      expect(await api.switch_session(original.sessionFile!)).toMatchObject({ cancelled: false })
      expect((await api.get_state()).sessionId).toBe(original.sessionId)
      calls.length = 0
      toolAvailable = false
      await api.prompt('after switch')
      await expect.poll(() => settled, { timeout: 5000 }).toBe(3)
      expect(toolAvailable).toBe(true)
      expect(calls).toContain('tools/call')
      expect(await api.get_last_assistant_text()).toEqual({ text: 'found' })
      expect(await api.compact('Summarize')).toMatchObject({ summary: expect.any(String) })
      mode = 'retry'
      await api.set_auto_retry(true)
      await api.prompt('retry please')
      await expect.poll(() => retries.length, { timeout: 5000 }).toBe(1)
      await api.abort_retry()
      await expect
        .poll(() => retries.at(-1))
        .toMatchObject({ type: 'auto_retry_end', success: false, finalError: 'Retry cancelled' })
      expect([...exercised].sort()).toEqual(Object.keys(api).sort())
    } finally {
      await native.close()
    }
    expect(sessions.size).toBe(0)
    await expect(start('wrong')).rejects.toThrow('Pi HTTP MCP extension failed to initialize')
  } finally {
    server.close()
    server.closeAllConnections()
    await rm(cwd, { recursive: true, force: true })
  }
}, 45000)
