import { EventEmitter } from 'events'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('child_process', () => ({ spawn: vi.fn() }))
vi.mock('@main/utils/processRunner', () => ({
  crossPlatformSpawn: vi.fn(),
  terminateProcessTree: vi.fn(async () => {}),
  waitForProcessExit: vi.fn(
    (child: EventEmitter, timeoutMs: number) =>
      new Promise<boolean>((resolve) => {
        const onExit = () => {
          clearTimeout(timeout)
          child.off('exit', onExit)
          child.off('close', onExit)
          resolve(true)
        }
        const timeout = setTimeout(() => {
          child.off('exit', onExit)
          child.off('close', onExit)
          resolve(false)
        }, timeoutMs)
        child.once('exit', onExit)
        child.once('close', onExit)
      })
  )
}))
vi.mock('@main/utils/shellEnv', () => ({
  getShellEnv: vi.fn().mockResolvedValue({ PATH: '/usr/bin' })
}))

import { mockMainLoggerService } from '@test-mocks/MainLoggerService'

import { crossPlatformSpawn, terminateProcessTree } from '@main/utils/processRunner'
import { getShellEnv } from '@main/utils/shellEnv'

import { ChildProcessHandle } from '../ChildProcessHandle'

const mockSpawn = crossPlatformSpawn as unknown as ReturnType<typeof vi.fn>
const mockTerminateProcessTree = terminateProcessTree as unknown as ReturnType<typeof vi.fn>
const mockGetShellEnv = getShellEnv as unknown as ReturnType<typeof vi.fn>

function createMockChildProcess(pid = 1234, autoSpawn = true) {
  const cp = new EventEmitter() as any
  cp.pid = pid
  cp.stdout = new EventEmitter()
  cp.stderr = new EventEmitter()
  cp.kill = vi.fn().mockReturnValue(true)
  cp.unref = vi.fn()
  const once = cp.once.bind(cp)
  cp.once = (event: string, listener: (...args: unknown[]) => void) => {
    const result = once(event, listener)
    if (event === 'spawn' && autoSpawn) queueMicrotask(() => cp.emit('spawn'))
    return result
  }
  return cp
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('ChildProcessHandle', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  describe('start()', () => {
    it('transitions to Running and stores pid', async () => {
      const mockCp = createMockChildProcess(5678)
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'proc1', command: 'node', args: ['--version'] })
      await handle.start()

      expect(handle.state).toBe('running')
      expect(handle.pid).toBe(5678)
    })

    it('rejects start() if already running', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'proc2', command: 'sleep' })
      await handle.start()

      await expect(handle.start()).rejects.toThrow(/already running/)
    })

    it('joins concurrent starts while shell environment resolution is in flight', async () => {
      let resolveEnv!: (env: Record<string, string>) => void
      mockGetShellEnv.mockReturnValueOnce(
        new Promise<Record<string, string>>((resolve) => {
          resolveEnv = resolve
        })
      )
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'concurrent-start', command: 'node' })

      const firstStart = handle.start()
      const secondStart = handle.start()

      expect(handle.state).toBe('starting')
      expect(mockSpawn).not.toHaveBeenCalled()

      resolveEnv({ PATH: '/usr/bin' })
      await expect(Promise.all([firstStart, secondStart])).resolves.toEqual([undefined, undefined])
      expect(mockSpawn).toHaveBeenCalledOnce()
    })

    it('rejects startup when the child emits error before spawn', async () => {
      const mockCp = createMockChildProcess(1234, false)
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'async-spawn-error', command: 'missing' })
      const onExited = vi.fn()
      handle.onExited = onExited

      const startPromise = handle.start()
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledOnce())
      mockCp.emit('error', new Error('ENOENT'))

      await expect(startPromise).rejects.toThrow('ENOENT')
      expect(handle.state).toBe('crashed')
      expect(onExited).toHaveBeenCalledOnce()
    })

    it('isolates errors thrown by onStarted', async () => {
      const mockCp = createMockChildProcess(1234, false)
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'throwing-started-callback', command: 'node' })
      handle.onStarted = () => {
        throw new Error('onStarted failed')
      }

      const startPromise = handle.start()
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledOnce())

      expect(() => mockCp.emit('spawn')).not.toThrow()
      await expect(startPromise).resolves.toBeUndefined()
      expect(handle.state).toBe('running')
    })

    it('cancels startup before spawning when stop arrives during shell environment resolution', async () => {
      let resolveEnv!: (env: Record<string, string>) => void
      mockGetShellEnv.mockReturnValueOnce(
        new Promise<Record<string, string>>((resolve) => {
          resolveEnv = resolve
        })
      )
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn should not happen')
      })
      const handle = new ChildProcessHandle({ id: 'cancel-before-spawn', command: 'node' })

      const startPromise = handle.start()
      const startResult = expect(startPromise).rejects.toThrow('Process cancel-before-spawn start was cancelled')
      const stopPromise = handle.stop()
      resolveEnv({ PATH: '/usr/bin' })

      await startResult
      await expect(stopPromise).resolves.toBeUndefined()
      expect(mockSpawn).not.toHaveBeenCalled()
      expect(handle.state).toBe('stopped')
    })

    it('cancels startup before spawning when stop arrives after shell environment resolution already settled', async () => {
      mockGetShellEnv.mockResolvedValueOnce({ PATH: '/usr/bin' })
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn should not happen')
      })
      const handle = new ChildProcessHandle({ id: 'cancel-settled-env', command: 'node' })
      const onStarted = vi.fn()
      const onError = vi.fn()
      const onExited = vi.fn()
      handle.onStarted = onStarted
      handle.onError = onError
      handle.onExited = onExited

      const startPromise = handle.start()
      const startResult = expect(startPromise).rejects.toThrow('Process cancel-settled-env start was cancelled')
      const stopPromise = handle.stop()

      await startResult
      await expect(stopPromise).resolves.toBeUndefined()
      expect(mockSpawn).not.toHaveBeenCalled()
      expect(onStarted).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(onExited).not.toHaveBeenCalled()
      expect(handle.state).toBe('stopped')
      expect(handle.pid).toBeUndefined()
    })

    it('transitions to Stopped without error callbacks when stop arrives after shell environment lookup already rejected', async () => {
      mockGetShellEnv.mockRejectedValueOnce(new Error('shell env failed'))
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn should not happen')
      })
      const handle = new ChildProcessHandle({ id: 'cancel-rejected-env', command: 'node' })
      const onError = vi.fn()
      const onExited = vi.fn()
      handle.onError = onError
      handle.onExited = onExited

      const startPromise = handle.start()
      const startResult = expect(startPromise).rejects.toThrow('Process cancel-rejected-env start was cancelled')
      const stopPromise = handle.stop()

      await startResult
      await expect(stopPromise).resolves.toBeUndefined()
      expect(mockSpawn).not.toHaveBeenCalled()
      expect(onError).not.toHaveBeenCalled()
      expect(onExited).not.toHaveBeenCalled()
      expect(handle.state).toBe('stopped')
    })

    it('re-checks admission after shell environment resolution and does not leave the handle stuck in starting', async () => {
      let resolveEnv!: (env: Record<string, string>) => void
      mockGetShellEnv.mockReturnValueOnce(
        new Promise<Record<string, string>>((resolve) => {
          resolveEnv = resolve
        })
      )
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn should not happen')
      })
      let allowStart = true
      const handle = new ChildProcessHandle({ id: 'sealed-during-env', command: 'node' }, () => {
        if (!allowStart) throw new Error('Process sealed-during-env cannot start during shutdown')
      })

      const startPromise = handle.start()
      allowStart = false
      resolveEnv({ PATH: '/usr/bin' })

      await expect(startPromise).rejects.toThrow('Process sealed-during-env cannot start during shutdown')
      expect(mockSpawn).not.toHaveBeenCalled()
      expect(handle.state).toBe('stopped')
    })

    it('removes shell environment variables explicitly unset by the caller', async () => {
      mockGetShellEnv.mockResolvedValueOnce({ PATH: '/usr/bin', MANAGED_SECRET: 'stale-secret' })
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({
        id: 'unset-env',
        command: 'node',
        env: { MANAGED_SECRET: undefined }
      })

      await handle.start()

      expect(mockSpawn.mock.calls[0][2].env).not.toHaveProperty('MANAGED_SECRET')
    })
  })

  describe('process exit', () => {
    it('reaches a terminal state when the child exits before its stdio closes', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'exit-before-close', command: 'node' })
      const onExited = vi.fn()
      const onLog = vi.fn()
      handle.onExited = onExited
      handle.onLog = onLog

      await handle.start()
      mockCp.emit('exit', 0, null)

      expect(handle.state).toBe('stopped')
      expect(handle.pid).toBeUndefined()
      expect(onExited).toHaveBeenCalledOnce()

      mockCp.stdout.emit('data', Buffer.from('trailing output\n'))
      expect(onLog).toHaveBeenCalledWith(expect.objectContaining({ data: 'trailing output\n' }))

      mockCp.emit('close', 0, null)
      expect(onExited).toHaveBeenCalledOnce()
    })

    it('transitions to Stopped on clean exit (code 0)', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'exit-proc', command: 'true' })
      await handle.start()

      mockCp.emit('close', 0, null)

      expect(handle.state).toBe('stopped')
      expect(handle.pid).toBeUndefined()
    })

    it('transitions to Crashed on non-zero exit code', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'crash-proc', command: 'false' })
      await handle.start()

      mockCp.emit('close', 1, null)

      expect(handle.state).toBe('crashed')
      expect(handle.pid).toBeUndefined()
    })

    it('keeps ownership after a running or stopping error until the actual exit', async () => {
      const child = createMockChildProcess()
      mockSpawn.mockReturnValue(child)
      const handle = new ChildProcessHandle({ id: 'send-error', command: 'node' })
      handle.onExited = vi.fn()
      handle.onError = vi.fn()
      await handle.start()
      child.emit('error', new Error('send failed'))
      expect(handle.state).toBe('running')
      expect(handle.pid).toBe(child.pid)
      const stopped = handle.stop()
      child.emit('error', new Error('kill failed'))
      expect(handle.state).toBe('stopping')
      expect(handle.onExited).not.toHaveBeenCalled()
      expect(handle.onError).toHaveBeenCalledTimes(2)
      child.emit('exit', null, 'SIGTERM')
      await stopped
      expect(handle.onExited).toHaveBeenCalledExactlyOnceWith(null, 'SIGTERM')
    })

    it('drains buffered output until restart and ignores late events from the previous child', async () => {
      const old = createMockChildProcess(101)
      const next = createMockChildProcess(102)
      mockSpawn.mockReturnValueOnce(old).mockReturnValueOnce(next)
      const handle = new ChildProcessHandle({ id: 'reuse', command: 'node' })
      handle.onExited = vi.fn()
      handle.onLog = vi.fn()
      handle.onError = vi.fn()
      await handle.start()
      old.emit('exit', 0, null)
      old.stdout.emit('data', Buffer.from('tail'))
      await handle.start()
      old.stderr.emit('data', Buffer.from('stale'))
      old.emit('error', new Error('late'))
      old.emit('close', 0, null)
      expect(handle.state).toBe('running')
      expect(handle.pid).toBe(102)
      expect(handle.onExited).toHaveBeenCalledOnce()
      expect(handle.onError).not.toHaveBeenCalled()
      expect(handle.onLog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ data: 'tail' }))
    })

    it('delegates sensitive process errors to the consumer without logging them centrally', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)
      const secret = 'https://127.0.0.1/?token=secret'
      const handle = new ChildProcessHandle({ id: 'sensitive-error-proc', command: 'node' })
      const onError = vi.fn()
      handle.onError = onError

      await handle.start()
      mockCp.emit('error', new Error(secret))

      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: secret }))
      expect(JSON.stringify(mockMainLoggerService.error.mock.calls)).not.toContain(secret)
    })

    it('isolates errors thrown by onExited', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'throwing-exited-callback', command: 'node' })
      handle.onExited = () => {
        throw new Error('onExited failed')
      }

      await handle.start()

      expect(() => mockCp.emit('close', 0, null)).not.toThrow()
      expect(handle.state).toBe('stopped')
    })
  })

  describe('stop()', () => {
    it('sends SIGTERM and transitions to Stopped on process close', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'stop-proc', command: 'sleep' })
      await handle.start()

      const stopPromise = handle.stop()

      expect(mockCp.kill).toHaveBeenCalledWith('SIGTERM')
      expect(handle.state).toBe('stopping')

      mockCp.emit('close', 0, null)
      await stopPromise

      expect(handle.state).toBe('stopped')
    })

    it('does nothing if process is not running', async () => {
      const handle = new ChildProcessHandle({ id: 'idle-stop', command: 'node' })

      await expect(handle.stop()).resolves.toBeUndefined()
      expect(handle.state).toBe('idle')
    })

    it('joins an in-flight start before stopping the spawned process', async () => {
      const mockCp = createMockChildProcess(1234, false)
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'starting-stop', command: 'node' })

      const startPromise = handle.start()
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalledOnce())
      const stopPromise = handle.stop()

      expect(handle.state).toBe('starting')
      expect(mockCp.kill).not.toHaveBeenCalled()

      mockCp.emit('spawn')
      await startPromise
      await vi.waitFor(() => expect(mockCp.kill).toHaveBeenCalledWith('SIGTERM'))
      mockCp.emit('close', 0, null)

      await expect(stopPromise).resolves.toBeUndefined()
      expect(handle.state).toBe('stopped')
    })

    it('terminates the process tree for detached children', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'tree-proc', command: 'sleep', detached: true })
      await handle.start()

      const stopPromise = handle.stop()
      expect(mockTerminateProcessTree).toHaveBeenCalledWith(mockCp, false, 'tree-proc', 3000)

      mockCp.emit('close', 0, null)
      await stopPromise
    })

    it('bounds a stuck tree signal and leaves the child available for retry', async () => {
      vi.useFakeTimers()
      const child = createMockChildProcess()
      mockSpawn.mockReturnValueOnce(child)
      const handle = new ChildProcessHandle({ id: 'stuck', command: 'node', detached: true, killTimeoutMs: 1000 })
      await handle.start()
      mockTerminateProcessTree.mockImplementation(() => new Promise(() => {}))
      try {
        const failed = vi.fn()
        const stopped = handle.stop().catch(failed)
        await vi.advanceTimersByTimeAsync(1000)
        expect(failed).toHaveBeenCalledOnce()
        await stopped
        expect(handle.pid).toBe(child.pid)
        expect(handle.state).toBe('stopping')
      } finally {
        mockTerminateProcessTree.mockReset()
      }
      const retry = handle.stop()
      child.emit('exit', 0, null)
      await retry
      expect(handle.state).toBe('stopped')
    })

    it('sends SIGKILL after killTimeoutMs', async () => {
      vi.useFakeTimers()

      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({
        id: 'kill-proc',
        command: 'sleep',
        killTimeoutMs: 1000
      })
      await handle.start()

      const stopPromise = handle.stop()

      expect(mockCp.kill).toHaveBeenCalledWith('SIGTERM')
      expect(mockCp.kill).toHaveBeenCalledTimes(1)

      // The graceful phase receives part of the total timeout budget.
      await vi.advanceTimersByTimeAsync(750)

      expect(mockCp.kill).toHaveBeenCalledWith('SIGKILL')
      expect(mockCp.kill).toHaveBeenCalledTimes(2)

      // Simulate process close after SIGKILL
      mockCp.emit('close', null, 'SIGKILL')
      await stopPromise
    })

    it('uses killTimeoutMs as the total graceful and forced termination budget', async () => {
      vi.useFakeTimers()

      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'deadline-proc', command: 'sleep', killTimeoutMs: 1000 })
      await handle.start()

      const stopped = expect(handle.stop()).rejects.toThrow('did not exit after forced termination')
      await vi.advanceTimersByTimeAsync(1000)

      await stopped
      expect(mockCp.kill).toHaveBeenNthCalledWith(1, 'SIGTERM')
      expect(mockCp.kill).toHaveBeenNthCalledWith(2, 'SIGKILL')
    })

    it('does not send SIGKILL if process exits before timeout', async () => {
      vi.useFakeTimers()

      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({
        id: 'graceful-proc',
        command: 'sleep',
        killTimeoutMs: 5000
      })
      await handle.start()

      const stopPromise = handle.stop()

      // Process exits gracefully before timeout
      mockCp.emit('close', 0, null)
      await stopPromise

      vi.advanceTimersByTime(10000)

      // SIGKILL should NOT have been sent
      expect(mockCp.kill).toHaveBeenCalledTimes(1)
      expect(mockCp.kill).toHaveBeenCalledWith('SIGTERM')
    })

    it('transitions to Stopped (not Crashed) when stopping and process exits with non-zero', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'stopping-proc', command: 'sleep' })
      await handle.start()

      const stopPromise = handle.stop()
      mockCp.emit('close', null, 'SIGTERM')
      await stopPromise

      expect(handle.state).toBe('stopped')
    })

    it('resolves when the child exits even if its stdio remains open', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'exit-before-close', command: 'sleep' })
      await handle.start()

      const stopPromise = handle.stop()
      mockCp.emit('exit', 0, null)

      await expect(stopPromise).resolves.toBeUndefined()
      expect(handle.state).toBe('stopped')
    })
  })

  describe('log events', () => {
    it('emits output chunks via onLog callback', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'log-proc', command: 'node' })
      const onLog = vi.fn()
      handle.onLog = onLog

      await handle.start()

      mockCp.stdout.emit('data', Buffer.from('hello stdout\n'))
      mockCp.stderr.emit('data', Buffer.from('error output\n'))

      expect(onLog).toHaveBeenCalledTimes(2)
      expect(onLog).toHaveBeenCalledWith(
        expect.objectContaining({ processId: 'log-proc', stream: 'stdout', data: 'hello stdout\n' })
      )
      expect(onLog).toHaveBeenCalledWith(
        expect.objectContaining({ processId: 'log-proc', stream: 'stderr', data: 'error output\n' })
      )
    })

    it('does not write child output to the central logger', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'secret-output', command: 'node' })
      const secret = 'sk-sensitive-value'

      await handle.start()
      mockCp.stdout.emit('data', Buffer.from(`Authorization: Bearer ${secret}\n`))
      mockCp.stderr.emit('data', Buffer.from(`api_key=${secret}\n`))

      expect(mockMainLoggerService.debug).not.toHaveBeenCalledWith(expect.stringContaining(secret))
      expect(mockMainLoggerService.warn).not.toHaveBeenCalledWith(expect.stringContaining(secret))
    })

    it('isolates errors thrown by onLog', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)
      const handle = new ChildProcessHandle({ id: 'throwing-log-callback', command: 'node' })
      handle.onLog = () => {
        throw new Error('onLog failed')
      }

      await handle.start()

      expect(() => mockCp.stdout.emit('data', Buffer.from('hello\n'))).not.toThrow()
      expect(handle.state).toBe('running')
    })
  })

  describe('detached option', () => {
    it('calls child.unref() when detached is true', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'unref-proc', command: 'node', detached: true })
      await handle.start()

      expect(mockCp.unref).toHaveBeenCalled()
    })

    it('does not call unref when detached is false or undefined', async () => {
      const mockCp = createMockChildProcess()
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'no-unref', command: 'node' })
      await handle.start()

      expect(mockCp.unref).not.toHaveBeenCalled()
    })
  })

  describe('spawn error (synchronous throw)', () => {
    it('transitions to Crashed when crossPlatformSpawn throws', async () => {
      mockSpawn.mockImplementation(() => {
        throw new Error('ENOENT: command not found')
      })

      const handle = new ChildProcessHandle({ id: 'throw-proc', command: 'nonexistent' })

      await expect(handle.start()).rejects.toThrow('ENOENT: command not found')
      expect(handle.state).toBe('crashed')
      expect(handle.pid).toBeUndefined()
    })

    it('calls onExited with (null, null) when spawn throws', async () => {
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn failed')
      })

      const handle = new ChildProcessHandle({ id: 'throw-exited', command: 'bad' })
      const onExited = vi.fn()
      handle.onExited = onExited

      await expect(handle.start()).rejects.toThrow('spawn failed')
      expect(onExited).toHaveBeenCalledOnce()
      expect(onExited).toHaveBeenCalledWith(null, null)
    })
  })

  describe('pid undefined on spawn', () => {
    it('does not call onStarted when pid is undefined', async () => {
      const mockCp = createMockChildProcess()
      mockCp.pid = undefined
      mockSpawn.mockReturnValue(mockCp)

      const handle = new ChildProcessHandle({ id: 'no-pid', command: 'node' })
      const onStarted = vi.fn()
      handle.onStarted = onStarted

      await handle.start()

      expect(handle.state).toBe('running')
      expect(handle.pid).toBeUndefined()
      expect(onStarted).not.toHaveBeenCalled()
    })
  })

  describe('restart()', () => {
    it('stops then starts the process, getting a new pid', async () => {
      const mockCp1 = createMockChildProcess(1111)
      const mockCp2 = createMockChildProcess(2222)
      mockSpawn.mockReturnValueOnce(mockCp1).mockReturnValueOnce(mockCp2)

      const handle = new ChildProcessHandle({ id: 'restart-proc', command: 'node' })
      await handle.start()

      expect(handle.pid).toBe(1111)

      const restartPromise = handle.restart()

      mockCp1.emit('close', 0, null)

      await restartPromise

      expect(handle.state).toBe('running')
      expect(handle.pid).toBe(2222)
    })
  })
})
