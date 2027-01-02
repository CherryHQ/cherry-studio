import { mkdtempSync, mkdirSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { ToolExecutionApi } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { createBashTool } from '@earendil-works/pi-durable/tools'
import { createTestTerminalService } from '@test-helpers/terminal'
import { MockApplicationUtils } from '@test-mocks/main/application'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { application } from '@application'
import { AgentTaskNotificationService } from '@main/ai/agentSession/AgentTaskNotificationService'
import { TerminalHost } from '@main/services/terminal/utilityEntries/TerminalHost'

import { withDurableShellTimeout } from '../../piDurable/durableShellTimeout'
import * as piSdk from '../../piDurable/piSdk'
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
    const tasks = new AgentTaskNotificationService()
    MockApplicationUtils.setService('AgentTaskNotificationService', tasks)
    await tasks._doInit()
    tools = new TerminalTools('product-conversation', root, { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: root })
  })
  afterEach(async () => {
    await tools.close()
    await application.get('AgentTaskNotificationService')._doStop()
    await service._doStop()
    await application.get('AgentWorkspaceStorageService')._doStop()
    vi.restoreAllMocks()
    rmSync(root, { recursive: true, force: true })
  })
  const managedBash = (wait: number, command: string, args: { timeout?: number; run_in_background?: boolean } = {}) => {
    const bashTool = tools.bindDurable(
      withDurableShellTimeout(createBashTool({ background: tools.durableBackground(() => wait) }), () => true)
    )
    let output = ''
    const api = {
      env: new NodeExecutionEnv({ cwd: root }),
      conversationId: 'native-root',
      taskId: 'managed-task',
      callId: 'managed-call',
      output: (text: string) => {
        output += text
      },
      retainedOutput: () => ({ text: output, truncated: false }),
      diagnostic: vi.fn()
    } as unknown as ToolExecutionApi
    return bashTool.execute({ command, ...args }, api, BACKGROUND_CONTEXT)
  }

  // A tool wrapped without the background option cannot return a running receipt, so a promoted call has to settle
  // before the tool row does. This is the shape the PowerShell tool is installed with on Windows.
  const unmanagedBash = (command: string) => {
    const bashTool = tools.bindDurable(createBashTool())
    const api = {
      env: new NodeExecutionEnv({ cwd: root }),
      conversationId: 'native-root',
      taskId: 'unmanaged-task',
      callId: 'unmanaged-call',
      output: vi.fn(),
      retainedOutput: () => ({ text: '', truncated: false }),
      diagnostic: vi.fn()
    } as unknown as ToolExecutionApi
    return bashTool.execute({ command }, api, BACKGROUND_CONTEXT)
  }

  it('promotes one live command and reports its actual nonzero exit once to its owner', async () => {
    const result = await managedBash(
      0.15,
      'echo start >> markers; printf START; sleep 0.6; echo done >> markers; printf DONE; exit 7'
    )
    const state = service.list(tools.conversationId)[0]
    expect(result.structuredOutput).toMatchObject({ status: 'running', executionId: state.id })
    expect(state.retention.kind).toBe('session')
    expect(tools.pendingCompletions('native-root')).toEqual([])
    await vi.waitFor(() => expect(service.list(tools.conversationId)[0].cleanup).toBe('confirmed'), { timeout: 5000 })
    expect(readFileSync(path.join(root, 'markers'), 'utf8')).toBe('start\ndone\n')
    const receipt = result.structuredOutput as { executionId: string; outputCursor: number; output: string }
    expect(receipt.outputCursor).toBe(Buffer.byteLength(receipt.output))
    const tail = (await tools.execute(
      'shell_task_read',
      { execution_id: receipt.executionId, cursor: receipt.outputCursor },
      { thread: 'native-root', id: 'read' }
    )) as { output: string }
    expect(receipt.output + tail.output).toBe('STARTDONE')
    expect(tools.pendingCompletions('sibling')).toEqual([])
    const pending = tools.pendingCompletions('native-root')
    expect(pending).toMatchObject([{ executionId: state.id, process: { exitCode: 7 } }])
    expect(tools.pendingCompletions('native-root')).toEqual(pending)
    tools.acknowledgeCompletions('native-root', pending)
    expect(tools.pendingCompletions('native-root')).toEqual([])
  })
  it('does not install a deadline for an explicit background start', async () => {
    const start = vi.spyOn(service, 'start')
    const result = await managedBash(120, 'sleep 0.4; printf DONE', { run_in_background: true })
    expect(result.structuredOutput).toMatchObject({ status: 'running' })
    expect(start.mock.calls[0][0].launch).not.toHaveProperty('deadlineAt')
    await vi.waitFor(() => expect(service.list(tools.conversationId)[0].cleanup).toBe('confirmed'), { timeout: 5000 })
    expect(tools.pendingCompletions('native-root')).toMatchObject([{ process: { exitCode: 0 } }])
  })
  it('preserves an explicit deadline after automatic promotion', async () => {
    const result = await managedBash(0.1, 'sleep 30', { timeout: 0.6 })
    expect(result.structuredOutput).toMatchObject({ status: 'running' })
    await vi.waitFor(() => expect(service.list(tools.conversationId)[0].cleanup).toBe('confirmed'), { timeout: 5000 })
    expect(tools.pendingCompletions('native-root')).toMatchObject([{ stopReason: 'deadline' }])
  })
  it('stops at an equal execution deadline without a running receipt', async () => {
    await expect(managedBash(0.3, 'sleep 30', { timeout: 0.3 })).rejects.toThrow(/timeout|timed out/i)
    expect(service.list(tools.conversationId)[0].retention.kind).toBe('turn')
  })
  it('discards pending completions when an archived conversation is restored', async () => {
    await managedBash(120, 'sleep 0.3', { run_in_background: true })
    await vi.waitFor(() => expect(service.list(tools.conversationId)[0].cleanup).toBe('confirmed'))
    await service.closeConversation(tools.conversationId)
    await service.reopenConversation(tools.conversationId)
    expect(tools.pendingCompletions('native-root')).toEqual([])
  })
  it('reports the actual stop when Host is closing ahead of Main observation', async () => {
    const observe = TerminalHost.prototype.observe
    const release = Promise.withResolvers<void>()
    let delay = false
    vi.spyOn(TerminalHost.prototype, 'observe').mockImplementation(function (this: TerminalHost, host, ctx) {
      return observe.call(this, host, {
        ...ctx,
        write: async (frame) => {
          if (delay) await release.promise
          return ctx.write(frame)
        }
      })
    })
    const mutate = service.mutate.bind(service)
    vi.spyOn(service, 'mutate').mockImplementation(async (ref, command, key) => {
      if (command.kind !== 'promote') return mutate(ref, command, key)
      delay = true
      const stop = mutate(ref, {
        kind: 'stop',
        id: ref.id,
        actor: { kind: 'agent', context: command.context },
        cancelRevision: command.cancelRevision,
        controlRevision: 0,
        reason: 'agent_stop'
      })
      const result = await mutate(ref, command, key)
      void stop.finally(() => release.resolve())
      return result
    })
    try {
      const result = await managedBash(0.2, 'sleep 30')
      expect(result.structuredOutput).toMatchObject({ exitCode: 143 })
      expect(service.list(tools.conversationId)[0].stopReason).toBe('agent_stop')
    } finally {
      release.resolve()
    }
  })
  it('cleans up turn-owned work when promotion is rejected', async () => {
    const mutate = service.mutate.bind(service)
    vi.spyOn(service, 'mutate').mockImplementation((ref, command, key) =>
      command.kind === 'promote'
        ? Promise.resolve({ kind: 'rejected', reason: 'capacity_exceeded' })
        : mutate(ref, command, key)
    )
    await expect(managedBash(0.1, 'sleep 30')).rejects.toThrow(/promotion rejected/)
    await vi.waitFor(() => expect(service.list(tools.conversationId)[0].cleanup).toBe('confirmed'), { timeout: 5000 })
  })
  const bash = (id: string, command: string, signal?: AbortSignal, background = false) => {
    let output = ''
    const context = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
    return tools
      .durableExec(
        command,
        {
          cwd: root,
          onOutput: (text) => {
            output += text
          }
        },
        context,
        { thread: 'native-root', id },
        background
      )
      .then((result) => ({ result, output }))
  }
  it('keeps native Bash output, exit codes and fresh cwd/environment across calls', async () => {
    const first = await bash('first', 'export CHERRY_TERMINAL_FRESH_TEST=leaked; cd /; echo FIRST:中文; exit 17')
    expect(first).toMatchObject({ result: { ok: true, value: { exitCode: 17 } }, output: 'FIRST:中文\n' })
    const second = await bash('second', 'echo "STATE:${CHERRY_TERMINAL_FRESH_TEST:-absent}"; pwd')
    expect(second).toMatchObject({ result: { ok: true, value: { exitCode: 0 } }, output: `STATE:absent\n${root}\n` })
  })
  it('exposes a pending native Bash call for promotion before its result settles', async () => {
    const abort = new AbortController()
    let settled = false
    const bashTool = tools.bindDurable(createBashTool({ background: tools.durableBackground() }))
    const api = {
      env: new NodeExecutionEnv({ cwd: root }),
      conversationId: 'native-root',
      taskId: 'native-task',
      callId: 'live-bash',
      output: vi.fn(),
      retainedOutput: () => ({ text: '', truncated: false }),
      diagnostic: vi.fn()
    } as unknown as ToolExecutionApi
    const result = bashTool.execute(
      { command: 'printf LIVE; sleep 60' },
      api,
      withAbortSignal(abort.signal, BACKGROUND_CONTEXT)
    )
    void result.finally(() => {
      settled = true
    })
    await vi.waitFor(() =>
      expect(
        service.listForView(tools.conversationId).resources.find((item) => item.toolCallId === 'live-bash')?.process
          .kind
      ).toBe('running')
    )
    expect(settled).toBe(false)
    const resource = service.list(tools.conversationId)[0]
    await service.mutate(
      { host: resource.host, id: resource.id },
      { kind: 'promote', id: resource.id, context: resource.context, cancelRevision: resource.cancelRevision }
    )
    expect(await result).toMatchObject({ structuredOutput: { status: 'running', executionId: resource.id } })
    abort.abort()
    expect(service.listForView(tools.conversationId).resources[0]).toMatchObject({
      toolCallId: 'live-bash',
      process: { kind: 'running' },
      retention: { kind: 'session' }
    })
  })
  it('keeps a promoted call on a tool without background support running until it settles', async () => {
    const pending = unmanagedBash('printf START; sleep 0.4; printf DONE; exit 5')
    await vi.waitFor(() =>
      expect(
        service.listForView(tools.conversationId).resources.find((item) => item.toolCallId === 'unmanaged-call')
          ?.process.kind
      ).toBe('running')
    )
    const resource = service.list(tools.conversationId)[0]
    await service.mutate(
      { host: resource.host, id: resource.id },
      { kind: 'promote', id: resource.id, context: resource.context, cancelRevision: resource.cancelRevision }
    )
    expect(await pending).toMatchObject({ structuredOutput: { exitCode: 5 } })
  })
  it('returns a typed running receipt and survives cancellation of its former foreground signal', async () => {
    const abort = new AbortController()
    const { result } = await bash('background', 'printf BACKGROUND; sleep 1; printf FINISHED', abort.signal, true)
    expect(result).toMatchObject({ ok: true, value: { status: 'running', executionId: expect.any(String) } })
    abort.abort()
    await vi.waitFor(() => expect(service.list(tools.conversationId)[0]?.process.kind).toBe('exited'), {
      timeout: 5000
    })
    const state = service.list(tools.conversationId)[0]
    expect(state.retention).toEqual({ kind: 'session' })
    expect(service.readText({ host: state.host, id: state.id }).output).toBe('BACKGROUNDFINISHED')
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
    expect(tools.pendingCompletions('durable-root')).toMatchObject([
      { executionId: execution_id, stopReason: 'task_stop' }
    ])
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
        draft_revision: terminal.editor!.revision,
        kind: 'command',
        // Announce readiness from the foreground process so Ctrl-C cannot race the shell's job launch.
        data: `printf from-%s server; read -r first; read -r second; sh -c 'printf "pair:%s:%s" "$1" "$2"; exec sleep 30' sh "$first" "$second"`,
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
    await service.stopTurn(
      {
        conversationId: tools.conversationId,
        context: terminal.context,
        workspaceRevision: service.workspaceRevision(tools.conversationId)
      },
      'server'
    )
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

  it('passes commands via SHELL_COMMAND_ENV_VAR when getShellConfig uses env transport', async () => {
    const realSdk = await piSdk.loadPiSdk()
    // Omit `--` because dash (/bin/sh on Ubuntu) treats it as a command name; `unset` never starts with `-`.
    const runner = `: "\${${realSdk.SHELL_COMMAND_ENV_VAR}?missing}"; eval "unset ${realSdk.SHELL_COMMAND_ENV_VAR}; \$${realSdk.SHELL_COMMAND_ENV_VAR}"`
    const start = vi.spyOn(service, 'start')
    vi.spyOn(piSdk, 'loadPiSdk').mockResolvedValue({
      ...realSdk,
      getShellConfig: () => ({ shell: '/bin/sh', args: ['-c', runner], commandTransport: 'env' })
    })

    const result = await managedBash(10, 'printf env-transport-ok')
    expect(result.structuredOutput).toMatchObject({ exitCode: 0, output: 'env-transport-ok' })
    expect(start.mock.calls[0][0].launch).toMatchObject({
      kind: 'pipe',
      file: '/bin/sh',
      args: ['-c', runner],
      env: expect.objectContaining({ [realSdk.SHELL_COMMAND_ENV_VAR]: 'printf env-transport-ok' })
    })
  })
})
