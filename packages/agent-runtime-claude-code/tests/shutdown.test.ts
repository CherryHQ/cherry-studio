import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, it, vi } from 'vitest'

import { runtimeId } from '@cherrystudio/agent-runtime'

import { createClaudeCodeRuntime } from '../src'
import { confirmed, inputId } from './nativeFixture'
import { wireProcess } from './wireFixture'

it.each([true, false])('confirms shutdown only after SDK escalation actually exits the process: %s', async (exits) => {
  const directory = await mkdtemp(join(tmpdir(), 'cherry-claude-shutdown-'))
  const wire = wireProcess()
  wire.process.stdin.removeAllListeners('finish')
  wire.process.kill = (signal) => {
    if (exits && signal === 'SIGKILL') setTimeout(wire.exit, 200)
    return true
  }
  const runtime = createClaudeCodeRuntime({ backendId: runtimeId<'backend'>('shutdown'), configDir: directory })
  try {
    const root = confirmed(
      await runtime.create({ cwd: directory, env: {}, spawnClaudeCodeProcess: () => wire.process })
    )
    confirmed(await root.claude.supportedCommands())
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let settled = false
    const closing = runtime.shutdown().then((result) => {
      settled = true
      return result
    })
    await vi.advanceTimersByTimeAsync(5000)
    expect(settled).toBe(false)
    expect(wire.process.exitCode).toBeNull()
    await vi.advanceTimersByTimeAsync(5000)
    const result = await closing
    if (exits) {
      expect(wire.process.exitCode).toBe(0)
      expect(result.status).toBe('confirmed')
    } else {
      expect(result).toMatchObject({ status: 'unknown', error: { code: 'process-exit-unconfirmed' } })
      expect(await root.input!.steer!.submit({ inputId: inputId(), text: 'After stop' })).toMatchObject({
        status: 'rejected',
        error: { code: 'closed' }
      })
      wire.exit()
      confirmed(await runtime.shutdown())
    }
  } finally {
    vi.useRealTimers()
    wire.exit()
    await runtime.shutdown()
    await rm(directory, { recursive: true, force: true })
  }
})

it('confirms shutdown without waiting 10s when cold-start spawn emits error with no pid', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cherry-claude-shutdown-spawn-error-'))
  const wire = wireProcess()
  wire.process.stdin.removeAllListeners('finish')
  Object.defineProperty(wire.process, 'pid', { value: undefined, configurable: true })
  wire.process.kill = () => true
  const runtime = createClaudeCodeRuntime({
    backendId: runtimeId<'backend'>('shutdown-spawn-error'),
    configDir: directory
  })
  try {
    const root = confirmed(
      await runtime.create({
        cwd: directory,
        env: {},
        spawnClaudeCodeProcess: () => {
          queueMicrotask(() => {
            wire.process.emit(
              'error',
              Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT', syscall: 'spawn' })
            )
          })
          return wire.process
        }
      })
    )
    await root.claude.supportedCommands()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    expect(await runtime.shutdown()).toMatchObject({ status: 'confirmed' })
    await runtime.settled()
  } finally {
    vi.useRealTimers()
    wire.exit()
    await runtime.shutdown()
    await rm(directory, { recursive: true, force: true })
  }
})

it('confirms shutdown when the synthetic Windows shell ENOENT arrives with a shell pid', async () => {
  // cross-spawn replaces the `cmd.exe` shell's exit with this synthetic ENOENT:
  // the shell pid exists even though the runtime executable never launched, so
  // no `exit` event will ever arrive to settle the exit barrier.
  const directory = await mkdtemp(join(tmpdir(), 'cherry-claude-shutdown-shell-enoent-'))
  const wire = wireProcess()
  wire.process.stdin.removeAllListeners('finish')
  Object.defineProperty(wire.process, 'pid', { value: 42_424, configurable: true })
  wire.process.kill = () => true
  const runtime = createClaudeCodeRuntime({
    backendId: runtimeId<'backend'>('shutdown-shell-enoent'),
    configDir: directory
  })
  try {
    const root = confirmed(
      await runtime.create({
        cwd: directory,
        env: {},
        spawnClaudeCodeProcess: () => {
          queueMicrotask(() => {
            wire.process.emit(
              'error',
              Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT', syscall: 'spawn claude' })
            )
          })
          return wire.process
        }
      })
    )
    await root.claude.supportedCommands()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    expect(await runtime.shutdown()).toMatchObject({ status: 'confirmed' })
    await runtime.settled()
  } finally {
    vi.useRealTimers()
    wire.exit()
    await runtime.shutdown()
    await rm(directory, { recursive: true, force: true })
  }
})

it('confirms shutdown when spawnClaudeCodeProcess throws synchronously before a child exists', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cherry-claude-shutdown-spawn-throw-'))
  const runtime = createClaudeCodeRuntime({
    backendId: runtimeId<'backend'>('shutdown-spawn-throw'),
    configDir: directory
  })
  try {
    const root = confirmed(
      await runtime.create({
        cwd: directory,
        env: {},
        spawnClaudeCodeProcess: () => {
          throw new Error('spawn EBADF')
        }
      })
    )
    await root.claude.supportedCommands()
    const result = await runtime.shutdown()
    expect(result).toMatchObject({ status: 'confirmed' })
  } finally {
    await runtime.shutdown()
    await rm(directory, { recursive: true, force: true })
  }
})

it('still requires exit confirmation when an error fires on a live process with a pid', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cherry-claude-shutdown-live-error-'))
  const wire = wireProcess()
  wire.process.stdin.removeAllListeners('finish')
  Object.defineProperty(wire.process, 'pid', { value: 42_424, configurable: true })
  wire.process.kill = () => true
  const runtime = createClaudeCodeRuntime({
    backendId: runtimeId<'backend'>('shutdown-live-error'),
    configDir: directory
  })
  try {
    const root = confirmed(
      await runtime.create({ cwd: directory, env: {}, spawnClaudeCodeProcess: () => wire.process })
    )
    confirmed(await root.claude.supportedCommands())
    wire.process.emit('error', new Error('non-fatal process error'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const closing = runtime.shutdown()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await closing).toMatchObject({ status: 'unknown', error: { code: 'process-exit-unconfirmed' } })
    wire.exit()
    confirmed(await runtime.shutdown())
  } finally {
    vi.useRealTimers()
    wire.exit()
    await runtime.shutdown()
    await rm(directory, { recursive: true, force: true })
  }
})
