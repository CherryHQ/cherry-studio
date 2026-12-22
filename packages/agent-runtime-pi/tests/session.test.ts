import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PassThrough } from 'node:stream'

import type { RpcCommand } from '@earendil-works/pi-coding-agent'
import { expect, expectTypeOf, it } from 'vitest'

import { runtimeId, type ObservationPayload } from '@cherrystudio/agent-runtime'

import { startPiSession } from '../src'
import type { PiRequest } from '../src/rpc'

// A Pi upgrade must classify each new command. Only the tested subset is accepted on the wire.
type Unsupported =
  | 'steer'
  | 'follow_up'
  | 'clear_queue'
  | 'set_steering_mode'
  | 'set_follow_up_mode'
  | 'set_model'
  | 'cycle_model'
  | 'get_available_models'
  | 'set_thinking_level'
  | 'cycle_thinking_level'
  | 'get_available_thinking_levels'
  | 'compact'
  | 'set_auto_compaction'
  | 'set_auto_retry'
  | 'abort_retry'
  | 'new_session'
  | 'switch_session'
  | 'fork'
  | 'clone'
  | 'get_fork_messages'
  | 'get_entries'
  | 'get_tree'
  | 'get_last_assistant_text'
  | 'set_session_name'
  | 'get_messages'
  | 'get_commands'
  | 'bash'
  | 'abort_bash'
  | 'export_html'

expectTypeOf<Exclude<RpcCommand['type'], PiRequest['type']>>().toEqualTypeOf<Unsupported>()

it('runs a native Pi turn against an HTTP knowledge tool and rejects failed discovery', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'pi-rpc-'))
  const exercised: Record<PiRequest['type'], boolean> = {
    prompt: false,
    get_state: false,
    get_session_stats: false,
    abort: false
  }
  const calls: string[] = []
  let mode: 'tools' | 'hold' | 'fail' = 'tools'
  const held = Promise.withResolvers<void>()
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.url === '/mcp') {
      if (req.headers['x-knowledge'] !== 'local-only') {
        res.writeHead(403).end()
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405).end()
        return
      }
      const { id, method, params } = JSON.parse(body)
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
    if (mode === 'fail') {
      res
        .writeHead(400, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ error: { message: 'fixture model error', type: 'invalid_request_error' } }))
      return
    }
    const request = JSON.parse(body)
    const name = 'mcp__kb__search'
    const answered = body.includes('answer for cherries')
    const available = request.tools?.some((t: { function: { name: string } }) => t.function.name === name)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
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
      providers: { fixture: { baseUrl, api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'fixture' }] } }
    })
  )
  const start = (header: string) =>
    startPiSession({
      backendId: runtimeId('pi'),
      report: console.error,
      launch: {
        executable: process.execPath,
        args: [
          process.env.PI_RPC_TEST_CLI ?? resolve('node_modules/@earendil-works/pi-coding-agent/dist/cli.js'),
          '--no-session',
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
        const child = spawn(spec.executable, spec.args, { cwd, env: spec.env, stdio: 'pipe' })
        const stdin = new PassThrough()
        stdin.pipe(child.stdin)
        stdin.on('data', (chunk) => {
          const command: PiRequest = JSON.parse(String(chunk))
          exercised[command.type] = true
        })
        const closed = new Promise<{ kind: 'exited'; code: number | null; signal: string | null }>((resolve) =>
          child.on('close', (code, signal) => resolve({ kind: 'exited', code, signal }))
        )
        return {
          stdin,
          stdout: child.stdout,
          stderr: child.stderr,
          closed,
          async closeAndJoin() {
            stdin.end()
            const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
            await closed
            clearTimeout(timer)
          }
        }
      }
    })
  try {
    const session = await start('local-only')
    try {
      const events: ObservationPayload[] = []
      await session.observe((e) => {
        events.push(e)
      })
      expect(await session.input!.submit!({ inputId: runtimeId('first'), text: 'Find cherries' })).toMatchObject({
        status: 'acknowledged'
      })
      await expect
        .poll(() => events.filter((e) => e.type === 'input.changed').at(-1)?.input.outcome, { timeout: 10000 })
        .toBe('completed')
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
      expect(await session.input!.submit!({ inputId: runtimeId('second'), text: 'Wait here' })).toMatchObject({
        status: 'acknowledged'
      })
      await held.promise
      expect(await session.interrupt!()).toMatchObject({ status: 'confirmed' })
      await expect.poll(() => outcome('second'), { timeout: 5000 }).toBe('aborted')
      mode = 'fail'
      expect(await session.input!.submit!({ inputId: runtimeId('third'), text: 'Fail now' })).toMatchObject({
        status: 'acknowledged'
      })
      await expect.poll(() => outcome('third'), { timeout: 5000 }).toBe('failed')
    } finally {
      await session.release()
    }
    expect(Object.values(exercised).every(Boolean)).toBe(true)
    await expect(start('wrong')).rejects.toThrow('Pi HTTP MCP extension failed to initialize')
  } finally {
    server.close()
    server.closeAllConnections()
    await rm(cwd, { recursive: true, force: true })
  }
}, 45000)
