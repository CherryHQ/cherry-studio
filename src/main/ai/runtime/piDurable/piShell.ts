import { type ChildProcess, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { constants as osConstants } from 'node:os'
import path from 'node:path'

import type { PowerShellOperations } from '@earendil-works/pi-coding-agent'
import type { BashToolOptions } from '@earendil-works/pi-durable/tools'
import type { Parser, Tree } from '@vscode/tree-sitter-wasm'

import { createCommandParser, initializeCommandParser } from '@main/ai/utils/shellGrammar'
import { isWin } from '@main/core/platform'
import {
  getBinaryExecutionEnv,
  getBinarySearchDirs,
  getBinaryShimsDir,
  mergeBinaryExecutionEnv,
  mergeTieredPath
} from '@main/utils/binaryEnv'
import { getManagedPowerShellDirs, resolveWindowsPowerShellExecutable } from '@main/utils/windowsPowerShell'

const MAX_TIMEOUT_MS = 2_147_483_647
const EXIT_STDIO_GRACE_MS = 100
const BASH_OUTPUT_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>'])
const MAX_BASH_REDIRECT_INPUT = 65_536
const BASH_REDIRECT_BUDGET_MS = 200
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'] as const
const UTF8_OUTPUT_PREFIX = 'try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n'
// Keep Windows PowerShell 5.1 stderr semantics compatible with Pi's powershell tool (#8842 upstream).
const WINDOWS_POWERSHELL_EXIT_SUFFIX =
  '\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1'

export interface PiPowerShellOperationsDeps {
  resolveExecutable?: (env: Record<string, string | undefined>) => string | null
  spawn?: typeof spawn
  access?: typeof access
}

function resolveShellTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error('Invalid timeout: must be a finite number of seconds')
  }
  const timeoutMs = timeout * 1000
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`)
  }
  return timeoutMs
}

function terminateChildTree(pid: number, env: Record<string, string | undefined>): void {
  if (process.platform === 'win32') {
    const taskkill = path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe')
    const killer = spawn(taskkill, ['/F', '/T', '/PID', String(pid)], {
      stdio: 'ignore',
      detached: true,
      windowsHide: true
    })
    killer.once('error', () => {})
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Child process already exited.
    }
  }
}

function waitForShellExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false
    let exited = false
    let exitCode: number | null = null
    let postExitTimer: NodeJS.Timeout | undefined
    let stdoutEnded = child.stdout === null
    let stderrEnded = child.stderr === null

    const cleanup = () => {
      if (postExitTimer) clearTimeout(postExitTimer)
      child.removeListener('error', onError)
      child.removeListener('exit', onExit)
      child.removeListener('close', onClose)
      child.stdout?.removeListener('end', onStdoutEnd)
      child.stderr?.removeListener('end', onStderrEnd)
      child.stdout?.removeListener('data', onData)
      child.stderr?.removeListener('data', onData)
    }
    const finalize = (code: number | null) => {
      if (settled) return
      settled = true
      cleanup()
      child.stdout?.destroy()
      child.stderr?.destroy()
      resolve(code)
    }
    const armIdleTimer = () => {
      if (postExitTimer) clearTimeout(postExitTimer)
      postExitTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS)
    }
    const maybeFinalize = () => {
      if (exited && !settled && stdoutEnded && stderrEnded) finalize(exitCode)
    }
    const onData = () => {
      if (exited && !settled) armIdleTimer()
    }
    const onStdoutEnd = () => {
      stdoutEnded = true
      maybeFinalize()
    }
    const onStderrEnd = () => {
      stderrEnded = true
      maybeFinalize()
    }
    const onError = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onExit = (code: number | null) => {
      exited = true
      exitCode = code
      maybeFinalize()
      if (!settled) armIdleTimer()
    }
    const onClose = (code: number | null) => finalize(code)

    child.stdout?.once('end', onStdoutEnd)
    child.stderr?.once('end', onStderrEnd)
    child.stdout?.on('data', onData)
    child.stderr?.on('data', onData)
    child.once('error', onError)
    child.once('exit', onExit)
    child.once('close', onClose)
  })
}

/**
 * Execute Pi's `powershell` tool using the effective child environment `PATH`
 * rather than Pi SDK's host-process `where pwsh.exe` lookup.
 */
export function createPiPowerShellOperations(deps: PiPowerShellOperationsDeps = {}): PowerShellOperations {
  const resolveExecutable =
    deps.resolveExecutable ??
    ((childEnv) => resolveWindowsPowerShellExecutable({ env: childEnv, platform: isWin ? 'win32' : process.platform }))
  const spawnFn = deps.spawn ?? spawn
  const accessFn = deps.access ?? access

  return {
    exec: async (command, cwd, { onData, signal, timeout, env }) => {
      const timeoutMs = resolveShellTimeoutMs(timeout)
      if (signal?.aborted) throw new Error('aborted')

      const childEnv = env ?? process.env
      const shell = resolveExecutable(childEnv)
      if (!shell) {
        throw new Error('No PowerShell executable found. Install PowerShell or add powershell.exe/pwsh.exe to PATH.')
      }

      try {
        await accessFn(cwd, constants.F_OK)
      } catch {
        throw new Error(`Working directory does not exist: ${cwd}\nCannot execute PowerShell commands.`)
      }

      const suffix =
        path.win32.basename(shell).toLowerCase() === 'powershell.exe' && !command.endsWith('`')
          ? WINDOWS_POWERSHELL_EXIT_SUFFIX
          : ''
      const script = `${UTF8_OUTPUT_PREFIX}${command}${suffix}`
      const child = spawnFn(shell, [...POWERSHELL_ARGS, script], {
        cwd,
        detached: process.platform !== 'win32',
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })

      let timedOut = false
      let timeoutHandle: NodeJS.Timeout | undefined
      const onAbort = () => {
        if (child.pid) terminateChildTree(child.pid, childEnv)
      }

      try {
        if (timeoutMs !== undefined) {
          timeoutHandle = setTimeout(() => {
            timedOut = true
            onAbort()
          }, timeoutMs)
        }
        child.stdout?.on('data', onData)
        child.stderr?.on('data', onData)
        if (signal) {
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        }

        const exitCode = await waitForShellExit(child)
        if (signal?.aborted) throw new Error('aborted')
        if (timedOut) throw new Error(`timeout:${timeout}`)

        const signalCode = child.signalCode
        const resolvedExitCode = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1)
        return { exitCode: resolvedExitCode }
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
    }
  }
}

function quoteShellWord(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}

/** Preserve pi's own PATH prefix while appending directories resolved by the user's login shell. */
export function buildPiLoginPathPrefix(
  loginPath: string | undefined,
  platform: NodeJS.Platform = process.platform
): string | undefined {
  return platform !== 'win32' && loginPath ? `export PATH="$PATH":${quoteShellWord(loginPath)}` : undefined
}

// Git Bash creates a literal file for cmd.exe's NUL device. Only change bare output destinations.
async function redirectWindowsBashNul(command: string): Promise<string> {
  if (command.length > MAX_BASH_REDIRECT_INPUT || !/>\|?[ \t]*nul(?=$|[\s;&|<>()])/i.test(command)) return command

  let parser: Parser | undefined
  let tree: Tree | null = null
  try {
    await initializeCommandParser()
    parser = createCommandParser('bash')
    const deadline = performance.now() + BASH_REDIRECT_BUDGET_MS
    tree = parser.parse(command, undefined, { progressCallback: () => performance.now() > deadline })
    if (!tree || tree.rootNode.hasError) return command
    const parts: string[] = []
    let cursor = 0
    for (const redirect of tree.rootNode.descendantsOfType('file_redirect')) {
      if (performance.now() > deadline) return command
      const target = redirect?.childForFieldName('destination')
      if (target?.text.toLowerCase() !== 'nul') continue
      const operator = redirect?.children.find((child) => child && !child.isNamed)?.text
      if (!operator || !BASH_OUTPUT_REDIRECTS.has(operator)) continue
      parts.push(command.slice(cursor, target.startIndex), '/dev/null')
      cursor = target.endIndex
    }
    return parts.length ? parts.join('') + command.slice(cursor) : command
  } catch {
    // A failed compatibility pass must not interrupt an otherwise valid command.
    return command
  } finally {
    tree?.delete()
    parser?.delete()
  }
}

export function buildPiBashOptions(
  loginPath: string | undefined,
  platform: NodeJS.Platform = process.platform
): BashToolOptions {
  if (platform !== 'win32') return { commandPrefix: buildPiLoginPathPrefix(loginPath, platform) }

  return {
    async prepare(execution) {
      execution.command = await redirectWindowsBashNul(execution.command)
    }
  }
}

export function mergePiShellExecutionEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const definedEnv = Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)
  )
  const binarySearchDirs = getBinarySearchDirs()
  const managedShimsDir = getBinaryShimsDir()
  const standaloneBinaryDirs = binarySearchDirs.filter((directory) => directory !== managedShimsDir)
  const managedPwshDirs = getManagedPowerShellDirs()
  const callerOwnsMiseEnvironment = Object.keys(definedEnv).some((key) => key.toUpperCase().startsWith('MISE_'))

  if (callerOwnsMiseEnvironment && definedEnv.MISE_DATA_DIR === getBinaryExecutionEnv().MISE_DATA_DIR) {
    // `getShellEnv()` already injected Cherry's own MISE_* env: keep its shims first and,
    // like `getShellEnv()`, standalone binaries behind the caller's PATH (#28513).
    return mergeTieredPath(definedEnv, {
      override: [managedShimsDir],
      beforeWindowsApps: managedPwshDirs,
      fallback: standaloneBinaryDirs
    })
  }

  if (callerOwnsMiseEnvironment) {
    // Respect the caller's mise installation; Cherry shims require a different MISE_* environment.
    // Standalone binaries stay behind the caller's PATH to preserve their selected versions.
    return mergeTieredPath(definedEnv, {
      beforeWindowsApps: managedPwshDirs,
      fallback: standaloneBinaryDirs,
      exclude: [managedShimsDir]
    })
  }

  return mergeBinaryExecutionEnv(definedEnv, standaloneBinaryDirs, {
    beforeWindowsApps: managedPwshDirs
  })
}
