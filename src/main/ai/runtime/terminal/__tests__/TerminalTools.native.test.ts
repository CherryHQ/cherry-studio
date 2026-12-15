import { mkdtempSync, mkdirSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { createTestTerminalService } from '@test-helpers/terminal'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'

import { TerminalTools } from '../TerminalTools'

describe.skipIf(process.platform === 'win32')('native terminal tool adapters', { tags: ['native/macos'] }, () => {
  let root: string
  let service: Awaited<ReturnType<typeof createTestTerminalService>>
  let tools: TerminalTools
  beforeEach(async () => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cherry-terminal-tools-')))
    vi.mocked(application.getPath).mockImplementation((key, file) => {
      const dir = path.join(root, key)
      mkdirSync(dir, { recursive: true })
      return file ? path.join(dir, file) : dir
    })
    service = await createTestTerminalService()
    tools = new TerminalTools('product-conversation', root, { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root })
  })
  afterEach(async () => {
    await tools.close()
    await service._doStop()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })
  it('keeps argv literal and decodes split stdout separately from intervening stderr', async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const literal = 'literal ; $(echo WRONG) "quoted"\nnext'
    const result = await tools.durableExec(
      [
        process.execPath,
        '-e',
        'const b=Buffer.from("中文");process.stdout.write(b.subarray(0,1));setTimeout(()=>{process.stderr.write("ERROR");setTimeout(()=>{process.stdout.write(b.subarray(1));process.stdout.write(process.argv[1])},20)},20)',
        literal
      ],
      {
        cwd: root,
        inheritEnv: false,
        env: { PATH: '/usr/bin:/bin' },
        onOutput: (text, _ctx, info) => (info.stream === 'stdout' ? stdout : stderr).push(text)
      },
      BACKGROUND_CONTEXT,
      { thread: 'durable-root', id: 'literal-argv' }
    )
    expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } })
    expect(stdout.join('')).toBe('中文' + literal)
    expect(stderr.join('')).toBe('ERROR')
  })
  it('preserves full output diagnostics when the native Durable tool requests spilling', async () => {
    const output: string[] = []
    const result = await tools.durableExec(
      [process.execPath, '-e', 'process.stdout.write("FULL-OUTPUT-TAIL")'],
      { cwd: root, spill: { afterBytes: 4, afterLines: 2 }, onOutput: (text) => output.push(text) },
      BACKGROUND_CONTEXT,
      { thread: 'durable-root', id: 'spill' }
    )
    expect(result.ok).toBe(true)
    if (!result.ok || !('spillPath' in result.value) || !result.value.spillPath)
      throw new Error('Missing full-output diagnostic')
    expect(output.join('')).toBe('FULL-OUTPUT-TAIL')
    expect(readFileSync(result.value.spillPath, 'utf8')).toBe('FULL-OUTPUT-TAIL')
  })
  it('allows only the replacement of the owning thread to read and stop a background task', async () => {
    const call = { thread: 'durable-root', id: 'run' }
    const result = await tools.durableExec('printf ready; sleep 30', { cwd: root }, BACKGROUND_CONTEXT, call, true)
    if (!result.ok || !('executionId' in result.value)) throw new Error('No background task')
    const execution_id = result.value.executionId
    const previous = tools
    await previous.close()
    tools = new TerminalTools('product-conversation', root, previous.env)
    const sibling = { thread: 'sibling', id: 'list' }
    expect(await tools.execute('shell_task_list', {}, sibling)).toMatchObject({ tasks: [] })
    await expect(tools.execute('shell_task_read', { execution_id }, sibling)).rejects.toThrow('unavailable')
    const listed = await tools.execute('shell_task_list', {}, call)
    if (!('tasks' in listed) || !listed.tasks?.length) throw new Error('Lost task on reconnect')
    const task = listed.tasks[0]
    expect(task.id).toBe(execution_id)
    await vi.waitFor(async () =>
      expect(await tools.execute('shell_task_read', { execution_id }, call)).toMatchObject({
        output: expect.stringContaining('ready')
      })
    )
    expect(
      await tools.execute('shell_task_stop', { execution_id, control_revision: task.controlRevision }, call)
    ).toMatchObject({ kind: 'resource' })
  })

  it('keeps a yielded persistent program alive and interrupts it without closing its shell', async () => {
    const call = { thread: 'native-root', id: 'open' }
    const opened = await tools.execute('terminal_open', {}, call)
    if (!('kind' in opened) || opened.kind !== 'resource') throw new Error('Terminal did not open')
    const terminal = opened.resource
    if (terminal.shellFacts?.kind !== 'prompt') throw new Error('No verified prompt')
    const sent = await tools.execute(
      'terminal_send',
      {
        terminal_id: terminal.id,
        control_revision: terminal.controlRevision,
        prompt_revision: terminal.shellFacts.revision,
        kind: 'command',
        data: 'printf from-%s server; read -r first; read -r second; printf "pair:%s:%s" "$first" "$second"; sleep 30',
        yield_ms: 100
      },
      { thread: 'native-root', id: 'server' }
    )
    expect(sent).toMatchObject({ status: 'running', resource: { process: { kind: 'running' } } })
    expect(sent).toMatchObject({ output: expect.stringContaining('from-server'), truncated: false })
    if (!('output' in sent) || typeof sent.output !== 'string' || typeof sent.start !== 'number')
      throw new Error('No command output')
    expect(sent.next).toBe(sent.start + Buffer.byteLength(sent.output))
    const sibling = { thread: 'other', id: 'list' }
    expect(await tools.execute('terminal_list', {}, sibling)).toMatchObject({ terminals: [] })
    await expect(tools.execute('terminal_read', { terminal_id: terminal.id }, sibling)).rejects.toThrow('unavailable')
    await service.stopTurn({ conversationId: tools.conversationId, context: terminal.context }, 'server')
    await vi.waitFor(() => expect(service.list(tools.conversationId)[0]?.shellFacts?.kind).toBe('program'))
    const state = service.list(tools.conversationId)[0]
    const facts = state.shellFacts
    if (facts?.kind !== 'program') throw new Error('No foreground program')
    const input = {
      kind: 'input',
      terminal_id: state.id,
      control_revision: state.controlRevision,
      command_id: facts.commandId,
      program_revision: facts.programRevision
    }
    const send = (data: string, id: string) =>
      tools.execute('terminal_send', { ...input, data }, { thread: call.thread, id })
    expect(await send('a', 'partial')).toMatchObject({ kind: 'resource' })
    expect(await send('a', 'partial')).toMatchObject({ kind: 'resource' })
    expect(await send('b\n', 'first')).toMatchObject({ kind: 'resource' })
    expect(await send('c\n', 'second')).toMatchObject({ kind: 'resource' })
    await vi.waitFor(async () => {
      const read = await tools.execute('terminal_read', { terminal_id: state.id }, { ...call, id: 'verify' })
      expect(read).toMatchObject({ output: expect.stringContaining('pair:ab:c') })
    })
    await tools.execute(
      'terminal_signal',
      {
        terminal_id: state.id,
        control_revision: state.controlRevision,
        command_id: facts.commandId,
        program_revision: facts.programRevision
      },
      { thread: 'native-root', id: 'interrupt' }
    )
    await vi.waitFor(() => expect(service.list(tools.conversationId)[0]?.shellFacts?.kind).toBe('prompt'))
    expect(await send('exit\n', 'late')).toMatchObject({ kind: 'rejected' })
    expect(service.list(tools.conversationId)[0]?.process.kind).toBe('running')
  })
})
