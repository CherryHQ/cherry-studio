import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { beforeAll, describe, expect, it, vi } from 'vitest'

import { terminalResourceId, type TerminalCleanup, type TerminalLaunch } from '../../contracts'
import { ManagedProcess } from '../ManagedProcess'

const root = process.cwd()
const helperFile = path.join(
  root,
  'resources/binaries',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'terminal-scope.exe' : 'terminal-scope'
)
const launch = (script: string): Extract<TerminalLaunch, { kind: 'pipe' }> => ({
  kind: 'pipe',
  shell: 'bash',
  file: '/bin/bash',
  args: ['--noprofile', '--norc', '-c', script],
  cwd: root,
  env: { PATH: '/usr/bin:/bin' },
  stdin: ''
})

function resource(spec: TerminalLaunch, helper = helperFile, stopOnExit = false) {
  const output: Buffer[] = []
  const exited = Promise.withResolvers<{ exitCode: number | null; signal: number | null }>()
  const closed = Promise.withResolvers<TerminalCleanup>()
  const faults: Error[] = []
  const process = new ManagedProcess({
    id: terminalResourceId.parse(randomUUID()),
    helperFile: helper,
    launch: spec,
    onOutput: (data) => output.push(Buffer.from(data)),
    onExit: (exitCode, signal) => {
      exited.resolve({ exitCode, signal })
      // TerminalHost requests stop as soon as it observes the root exit.
      if (stopOnExit) void process.close()
    },
    onClosed: closed.resolve,
    onFault: (error) => faults.push(error)
  })
  return {
    process,
    exited: exited.promise,
    closed: closed.promise,
    output: () => Buffer.concat(output).toString(),
    faults
  }
}

describe.skipIf(process.platform === 'win32')('ManagedProcess real POSIX scopes', { tags: ['native/macos'] }, () => {
  beforeAll(() => execFileSync('node', ['native/terminal-scope/build.cjs'], { cwd: root }))

  it('releases the scope when the helper cannot connect before fork', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'terminal-connect-'))
    try {
      const helper = path.join(dir, 'terminal-scope')
      const source = await readFile(path.join(root, 'native/terminal-scope/terminalScope.c'), 'utf8')
      execFileSync('cc', ['-x', 'c', '-', '-o', helper], { input: source.replace('connect(control,', 'connect(-1,') })
      const item = resource(launch('echo SHOULD_NOT_RUN'), helper)
      await expect(item.process.start()).rejects.toThrow('Terminal scope')
      expect(await item.closed).toBe('confirmed')
      expect(item.output()).toBe('')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 15000)

  it('stops background jobs in an interactive PTY on explicit close', async () => {
    const item = resource({
      ...launch(''),
      kind: 'pty',
      args: ['--noprofile', '--norc', '-i', '-c', 'sleep 14 & sleep 0.2; exit 17'],
      cols: 80,
      rows: 24
    })
    try {
      await item.process.start()
      expect(await item.exited).toEqual({ exitCode: 17, signal: null })
      expect(await item.process.close(true)).toBe('confirmed')
    } finally {
      await item.process.close(true)
    }
  }, 18000)

  it('distinguishes exec failure from a command exiting 127', async () => {
    const missing = resource({ ...launch(''), file: path.join(root, randomUUID()) })
    await expect(missing.process.start()).rejects.toThrow()
    expect(await missing.closed).toBe('confirmed')
    const command = resource(launch('exit 127'))
    await command.process.start()
    expect(await command.exited).toEqual({ exitCode: 127, signal: null })
    expect(await command.closed).toBe('confirmed')
  })

  it('captures both pipes, supplies EOF, and preserves a nonzero root status', async () => {
    const item = resource({
      ...launch('read value; printf "out:%s" "$value"; printf err >&2; exit 17'),
      stdin: 'input\n'
    })
    await item.process.start()
    expect(await item.exited).toEqual({ exitCode: 17, signal: null })
    expect(await item.closed).toBe('confirmed')
    expect(item.output()).toContain('out:input')
    expect(item.output()).toContain('err')
    expect(item.faults).toEqual([])
  })

  it.skipIf(process.platform !== 'linux')(
    'waits for a detached process group with a newline in its task name',
    async () => {
      const item = resource(
        launch(`python3 -c '
import os, time
if os.fork() == 0:
    os.setpgid(0, 0)
    with open("/proc/self/comm", "w") as comm:
        comm.write("worker\\nmember")
    os.close(1)
    os.close(2)
    time.sleep(0.6)
else:
    time.sleep(0.1)
'`)
      )
      const started = Date.now()
      await item.process.start()
      expect(await item.exited).toEqual({ exitCode: 0, signal: null })
      expect(await item.closed).toBe('confirmed')
      expect(Date.now() - started).toBeGreaterThanOrEqual(550)
    }
  )

  it('terminates descendants in one scope while a sibling remains usable', async () => {
    const first = resource(launch('sleep 60 & wait'))
    const sibling = resource(launch('sleep 0.3; printf SIBLING_ALIVE'))
    await first.process.start()
    await sibling.process.start()
    expect(await first.process.close()).toBe('confirmed')
    expect(await sibling.closed).toBe('confirmed')
    expect(sibling.output()).toBe('SIBLING_ALIVE')
    expect((await first.exited).signal).toBe(15)
  })

  it('supports a persistent PTY and acknowledges input writes', async () => {
    const item = resource({
      kind: 'pty',
      shell: 'bash',
      file: '/bin/bash',
      args: ['--noprofile', '--norc', '-i'],
      cwd: root,
      env: { PATH: '/usr/bin:/bin', PS1: '' },
      cols: 80,
      rows: 24
    })
    try {
      await item.process.start()
      await item.process.write('printf "PTY_%s\\n" "READY"\n')
      await expect.poll(item.output).toContain('PTY_READY')
      await item.process.write('cd /; TOKEN=persistent; fn(){ printf "STATE_%s\\n" "$TOKEN"; }\n')
      await item.process.write('fn; pwd\n')
      await expect.poll(item.output).toContain('STATE_persistent')
      await item.process.write('exit 9\n')
      expect(await item.exited).toEqual({ exitCode: 9, signal: null })
      expect(await item.closed).toBe('confirmed')
      await expect(item.process.write('late')).rejects.toThrow('not writable')
    } finally {
      await item.process.close()
    }
  })

  it('cancels before startup without launching the command', async () => {
    const item = resource(launch('printf SHOULD_NOT_RUN'))
    const starting = item.process.start()
    const closing = item.process.close()
    await expect(starting).rejects.toThrow('closing')
    expect(await closing).toBe('confirmed')
    expect(item.output()).toBe('')
  })
})

describe.runIf(process.platform === 'win32')('ManagedProcess Windows scopes', { tags: ['native/windows'] }, () => {
  beforeAll(() => execFileSync('node', ['native/terminal-scope/build.cjs'], { cwd: root }), 60000)
  const env = Object.fromEntries(Object.entries(process.env).filter((p): p is [string, string] => p[1] !== undefined))
  const command = { file: process.execPath, args: ['-e', 'process.exit(31)'], cwd: root, env, shell: 'other' as const }
  const pipe = { ...command, kind: 'pipe' as const, stdin: '' }

  it('does not send a redundant graceful stop after root exit but keeps force escalation', async () => {
    vi.useFakeTimers()
    const item = resource(pipe)
    const managed = item.process as unknown as {
      rootExited: boolean
      empty: boolean
      startPromise?: Promise<void>
      socket?: { write: (data: string) => boolean }
    }
    const write = vi.fn(() => true)
    managed.rootExited = true
    managed.empty = false
    managed.startPromise = Promise.resolve()
    managed.socket = { write }
    try {
      const closing = item.process.close()
      expect(write).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(2_999)
      expect(write).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(write).toHaveBeenCalledExactlyOnceWith('K')
      await vi.advanceTimersByTimeAsync(2_000)
      await expect(closing).resolves.toBe('unconfirmed')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['pipe', 'pty'] as const)(
    'keeps exit and empty when stop races a short %s',
    async (kind) => {
      const spec: TerminalLaunch = kind === 'pipe' ? pipe : { ...command, kind: 'pty', cols: 80, rows: 24 }
      for (let n = 0; n < (kind === 'pipe' ? 32 : 4); n++) {
        const item = resource(spec, helperFile, true)
        try {
          await item.process.start()
          expect(await item.exited).toEqual({ exitCode: 31, signal: null })
          expect(await item.closed).toBe('confirmed')
          expect(item.faults).toEqual([])
        } finally {
          await item.process.close()
        }
      }
    },
    90000
  )

  it('keeps a failed launch distinct from a running command', async () => {
    const item = resource({ ...pipe, file: path.join(root, randomUUID()) })
    await expect(item.process.start()).rejects.toThrow('Terminal scope launch failed')
    expect(await item.closed).toBe('confirmed')
  })

  it.each([
    ['connect', 'connect(control,', 'connect(INVALID_SOCKET,'],
    ['assignment', 'AssignProcessToJobObject(job,', 'AssignProcessToJobObject(NULL,']
  ])(
    'releases the scope after a verified %s failure',
    async (_, from, to) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'terminal-failure-'))
      try {
        const native = path.join(root, 'native/terminal-scope')
        const source = await readFile(path.join(native, 'terminalScopeWindows.c'), 'utf8')
        expect(source.split(from)).toHaveLength(2)
        await writeFile(path.join(dir, 'terminalScopeWindows.c'), source.replace(from, to))
        await copyFile(path.join(native, 'build.cmd'), path.join(dir, 'build.cmd'))
        execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'build.cmd', process.arch, '.'], { cwd: dir })
        const item = resource(pipe, path.join(dir, 'terminal-scope.exe'))
        await expect(item.process.start()).rejects.toThrow('Terminal scope')
        expect(await item.closed).toBe('confirmed')
        expect(await item.process.close()).toBe('confirmed')
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
    60000
  )
})
