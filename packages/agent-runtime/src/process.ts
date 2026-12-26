import { execFile, type ChildProcess, type SpawnOptionsWithoutStdio } from 'node:child_process'
import { promisify } from 'node:util'

import crossSpawn from 'cross-spawn'

import type { SpawnStdio, StdioProcess } from './stdio'

const execFileAsync = promisify(execFile)

/** SDKs that track their own exit events need the raw child with piped stdio. */
export function spawnAgentChild(
  command: string,
  args: readonly string[],
  options: Omit<SpawnOptionsWithoutStdio, 'stdio' | 'shell'>
) {
  return crossSpawn.spawn(command, args, { ...options, windowsHide: true, stdio: 'pipe' })
}

export function spawnLocalAgentStdio(
  { executable, args, cwd, env }: Parameters<SpawnStdio>[0],
  drainStdinOnClose = false
): StdioProcess {
  const child = spawnAgentChild(executable, args, {
    cwd,
    env,
    detached: process.platform !== 'win32'
  })
  const closed: StdioProcess['closed'] = new Promise((resolve) => {
    child.once('error', (error) => resolve({ kind: 'spawn-failed', error }))
    child.once('close', (code, signal) => resolve({ kind: 'exited', code, signal }))
  })
  const { stdin, stdout, stderr } = child
  let closing: Promise<void> | undefined
  return {
    stdin,
    stdout,
    stderr,
    closed,
    closeAndJoin: () =>
      (closing ??= stopLocalAgentProcess(child, drainStdinOnClose).catch((error: unknown) => {
        closing = undefined
        throw error
      }))
  }
}

export async function stopLocalAgentProcess(child?: ChildProcess, drainStdin = false) {
  if (!child?.pid) return
  /**
   * @quirk posix-stdio-close-drain-150ms: Close stdin and wait up to 150ms before signaling POSIX process groups
   * @why Immediate POSIX process-group termination can discard buffered ACP approval cancellation replies still unread on stdin
   * @revisit When ACP peers acknowledge stdin EOF before exiting or protocol adds explicit close handshake
   */
  if (process.platform === 'win32' || drainStdin) {
    // Give the peer a bounded chance to read protocol responses before termination.
    try {
      child.stdin?.end()
    } catch {
      /* ignore closed stdio */
    }
    const exited = await waitForProcessExit(child, 150)
    if (exited && process.platform === 'win32') return
  }
  if (process.platform === 'win32') {
    await terminateProcessTree(child, true)
    if (!(await waitForProcessExit(child, 1000))) throw new Error('Local agent process did not exit')
    return
  }
  await terminateProcessTree(child, false)
  if (await waitForProcessExit(child, 1000)) return
  await terminateProcessTree(child, true)
  if (!(await waitForProcessExit(child, 1000))) throw new Error('Local agent process did not exit')
}

export async function terminateProcessTree(
  child: ChildProcess,
  force: boolean,
  timeoutMs?: number,
  report?: (error: unknown) => void
): Promise<void> {
  if (!child.pid) return
  if (process.platform === 'win32') {
    const args = ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])]
    await execFileAsync('taskkill', args, {
      windowsHide: true,
      ...(timeoutMs !== undefined && { timeout: Math.max(1, timeoutMs), killSignal: 'SIGKILL' as const })
    }).catch((error) => {
      if (child.exitCode !== null || child.signalCode !== null) return
      if (force) throw error
      report?.(error)
    })
    return
  }

  try {
    process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return
    if (code === 'EPERM' && (await waitForProcessExit(child, 1000))) return
    throw error
  }
}

/** Resolve true once the child exits within `timeoutMs` (or has already exited); false on timeout. */
export function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      child.off('exit', onClose)
      child.off('close', onClose)
      resolve(false)
    }, timeoutMs)
    const onClose = () => {
      clearTimeout(timeout)
      child.off('exit', onClose)
      child.off('close', onClose)
      resolve(true)
    }
    child.once('exit', onClose)
    child.once('close', onClose)
  })
}
