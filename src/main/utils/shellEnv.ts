import { spawn } from 'child_process'
import { StringDecoder } from 'node:string_decoder'

import { application } from '@application'
import { loggerService } from '@logger'
import { isMac, isWin } from '@main/core/platform'

import {
  dedupePathSegments,
  getBinaryExecutionEnv,
  getBinarySearchDirs,
  getBinaryShimsDir,
  mergeTieredPath
} from './binaryEnv'
import { getBundledGitDir } from './bundledGit'
import { sanitizeSpawnEnvWithReport } from './env'
import { getManagedPowerShellDirs } from './windowsPowerShell'

const logger = loggerService.withContext('ShellEnv')

// Give shells enough time to source profile files, but fail fast when they hang.
const SHELL_ENV_TIMEOUT_MS = 15_000

/** Read PATH using Windows-compatible, case-insensitive environment-key semantics. */
export function getPathFromEnvironment(env: Record<string, string | undefined>): string | undefined {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path')
  return pathKey ? env[pathKey] : undefined
}

const applyManagedShellEnv = (env: Record<string, string>) => {
  const shimsDir = getBinaryShimsDir()
  const standaloneToolDirs = getBinarySearchDirs().filter((dir) => dir !== shimsDir)
  const bundledGitDir = getBundledGitDir()
  const binaryEnv = getBinaryExecutionEnv()
  const merged = mergeTieredPath(env, {
    override: [shimsDir],
    beforeWindowsApps: getManagedPowerShellDirs(),
    fallback: [...standaloneToolDirs, ...(bundledGitDir ? [bundledGitDir] : [])]
  })
  Object.keys(env).forEach((key) => delete env[key])
  Object.assign(env, merged, binaryEnv)
}

/**
 * Replace `%VAR%` references with values from `env` (case-insensitive lookup).
 */
function expandWindowsEnvVars(value: string, env: Record<string, string>): string {
  return value.replace(/%([^%]+)%/g, (original, varName: string) => {
    const key = Object.keys(env).find((k) => k.toLowerCase() === varName.toLowerCase())
    return key ? env[key] : original
  })
}

/**
 * Read the **current** system + user PATH from the Windows registry and expand
 * embedded `%VAR%` references so callers get a ready-to-use PATH string.
 * Returns null when both registry reads fail.
 */
async function readWindowsRegistryPath(env: Record<string, string>): Promise<string | null> {
  try {
    const { HKEY, RegistryValueType, enumerateValuesSafe } = await import('registry-js')
    const readPathValue = (hive: (typeof HKEY)[keyof typeof HKEY], subkey: string): string | null => {
      const pathValue = enumerateValuesSafe(hive, subkey).find(
        (value) =>
          value.name.toLowerCase() === 'path' &&
          (value.type === RegistryValueType.REG_SZ || value.type === RegistryValueType.REG_EXPAND_SZ)
      )
      return typeof pathValue?.data === 'string' ? pathValue.data : null
    }

    const systemPath = readPathValue(
      HKEY.HKEY_LOCAL_MACHINE,
      'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
    )
    const userPath = readPathValue(HKEY.HKEY_CURRENT_USER, 'Environment')

    if (!systemPath && !userPath) {
      return null
    }

    const combined = [systemPath, userPath].filter(Boolean).join(';')
    return expandWindowsEnvVars(combined, env)
  } catch {
    return null
  }
}

/**
 * Build a fresh environment on Windows by copying `process.env` and replacing
 * PATH with the current registry value. This avoids the stale PATH problem
 * where `cmd.exe /c set` only inherits the Electron parent process's env.
 */
async function getWindowsEnvironment(): Promise<Record<string, string>> {
  const env: Record<string, string> = {}
  for (const key in process.env) {
    env[key] = process.env[key] || ''
  }

  const registryPath = await readWindowsRegistryPath(env)
  if (registryPath) {
    const pathKeys = Object.keys(env).filter((k) => k.toLowerCase() === 'path')
    for (const key of pathKeys) {
      env[key] = registryPath
    }
    if (pathKeys.length === 0) {
      env.Path = registryPath
    }
    logger.debug('Replaced PATH with fresh registry value')
  } else {
    logger.warn('Could not read PATH from Windows registry, keeping process.env PATH')
  }

  return env
}

/**
 * Spawns a login shell in the user's home directory to capture its environment variables.
 *
 * The default non-interactive capture loads login profiles without prompt plugins. A missing-tool
 * lookup can explicitly request interactive startup files such as `~/.zshrc`, using the same timeout.
 * Interactive output is delimited to exclude startup banners from the captured environment.
 *
 * Timeout handling is important because profile scripts might block forever (e.g. misconfigured
 * `read` or prompts). We proactively kill the shell and surface an error in that case so that
 * the app does not hang.
 * @returns {Promise<Object>} A promise that resolves with an object containing
 * the environment variables, or rejects with an error.
 */
function getLoginShellEnvironment(signal?: AbortSignal, interactive = false): Promise<Record<string, string>> {
  signal?.throwIfAborted()
  // On Windows, skip the shell spawn entirely — `cmd.exe /c set` just inherits
  // the (potentially stale) parent process env. Instead, read the current PATH
  // straight from the Windows registry.
  if (isWin) {
    return getWindowsEnvironment()
  }

  return new Promise((resolve, reject) => {
    const homeDirectory =
      process.env.HOME ||
      process.env.Home ||
      process.env.USERPROFILE ||
      process.env.UserProfile ||
      application.getPath('sys.home')
    if (!homeDirectory) {
      return reject(new Error("Could not determine user's home directory."))
    }

    let shellPath = process.env.SHELL

    if (!shellPath) {
      if (isMac) {
        logger.warn(
          "process.env.SHELL is not set. Defaulting to /bin/zsh for macOS. This might not be the user's login shell."
        )
        shellPath = '/bin/zsh'
      } else {
        logger.warn("process.env.SHELL is not set. Defaulting to /bin/bash. This might not be the user's login shell.")
        shellPath = '/bin/bash'
      }
    }

    const commandArgs = interactive ? ['-lic', "printf '\\0'; env; printf '\\0'"] : ['-lc', 'env']

    logger.debug(`Spawning shell: ${shellPath} with args: ${commandArgs.join(' ')} in ${homeDirectory}`)

    let settled = false
    let timeoutId: NodeJS.Timeout | undefined

    const cleanup = () => {
      if (timeoutId) {
        clearTimeout(timeoutId)
        timeoutId = undefined
      }
    }

    const resolveOnce = (value: Record<string, string>) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      resolve(value)
    }

    const rejectOnce = (error: Error) => {
      if (settled) {
        return
      }
      settled = true
      cleanup()
      reject(error)
    }

    const child = spawn(shellPath, commandArgs, {
      signal,
      killSignal: 'SIGKILL',
      cwd: homeDirectory, // Run the command in the user's home directory
      detached: false, // Stay attached so we can clean up reliably
      stdio: ['ignore', 'pipe', 'pipe'], // stdin, stdout, stderr
      shell: false // We are specifying the shell command directly
    })

    let output = ''
    let errorOutput = ''
    const stdoutDecoder = new StringDecoder('utf8')
    const stderrDecoder = new StringDecoder('utf8')

    // Protects against shells that wait for user input or hang during profile sourcing.
    timeoutId = setTimeout(() => {
      const errorMessage = `Timed out after ${SHELL_ENV_TIMEOUT_MS}ms while retrieving shell environment. Shell: ${shellPath}. Args: ${commandArgs.join(
        ' '
      )}. CWD: ${homeDirectory}`
      logger.error(errorMessage)
      child.kill('SIGKILL')
      rejectOnce(new Error(errorMessage))
    }, SHELL_ENV_TIMEOUT_MS)

    child.stdout.on('data', (data: Buffer | string) => {
      output += typeof data === 'string' ? data : stdoutDecoder.write(data)
    })

    child.stderr.on('data', (data: Buffer | string) => {
      errorOutput += typeof data === 'string' ? data : stderrDecoder.write(data)
    })

    child.on('error', (error) => {
      logger.error(`Failed to start shell process: ${shellPath}`, error)
      rejectOnce(new Error(`Failed to start shell: ${error.message}`))
    })

    child.on('close', (code) => {
      if (settled) {
        return
      }
      output += stdoutDecoder.end()
      errorOutput += stderrDecoder.end()

      if (code !== 0) {
        const errorMessage = `Shell process exited with code ${code}. Shell: ${shellPath}. Args: ${commandArgs.join(' ')}. CWD: ${homeDirectory}. Stderr: ${errorOutput.trim()}`
        logger.error(errorMessage)
        return rejectOnce(new Error(errorMessage))
      }

      if (errorOutput.trim()) {
        // Some shells might output warnings or non-fatal errors to stderr
        // during profile loading. Log it, but proceed if exit code is 0.
        logger.warn(`Shell process stderr output (even with exit code 0):\n${errorOutput.trim()}`)
      }

      // Convert each VAR=VALUE line into our env map.
      const env: Record<string, string> = {}
      const capturedOutput = interactive ? output.split('\0')[1] : output
      if (capturedOutput === undefined) {
        return rejectOnce(new Error('Interactive shell did not return an environment'))
      }
      const lines = capturedOutput.split(/\r?\n/)

      lines.forEach((line) => {
        const trimmedLine = line.trim()
        if (trimmedLine) {
          const separatorIndex = trimmedLine.indexOf('=')
          if (separatorIndex > 0) {
            // Ensure '=' is present and it's not the first character
            const key = trimmedLine.substring(0, separatorIndex)
            const value = trimmedLine.substring(separatorIndex + 1)
            env[key] = value
          }
        }
      })

      if (Object.keys(env).length === 0 && output.length < 100) {
        // Arbitrary small length check
        // This might indicate an issue if no env vars were parsed or output was minimal
        logger.warn(
          'Parsed environment is empty or output was very short. This might indicate an issue with shell execution or environment variable retrieval.'
        )
        logger.warn(`Raw output from shell:\n${output}`)
      }

      resolveOnce(env)
    })
  })
}

let cachedEnv: Record<string, string> | null = null
let inflight: Promise<Record<string, string>> | null = null
let rawCapture: {
  controller: AbortController
  promise: Promise<Record<string, string>>
  waiters: number
} | null = null
let interactiveEnv: Promise<Record<string, string>> | null = null

/** Supplement only PATH after a tool lookup misses; share successes and failures until refresh. */
export async function getInteractiveShellEnv(): Promise<Record<string, string>> {
  const env = await getRawShellEnv()
  if (isWin) return env
  if (!interactiveEnv) {
    const pending = getLoginShellEnvironment(undefined, true).then((captured) => {
      const merged = {
        ...env,
        PATH: dedupePathSegments([...(env.PATH || '').split(':'), ...(captured.PATH || '').split(':')]).join(':')
      }
      // A refresh may have invalidated this capture while the shell was starting.
      if (interactiveEnv === pending) cachedEnv = merged
      return merged
    })
    interactiveEnv = pending
  }
  return { ...(await interactiveEnv) }
}

function captureSharedRawShellEnv(signal?: AbortSignal): Promise<Record<string, string>> {
  signal?.throwIfAborted()
  if (!rawCapture || rawCapture.controller.signal.aborted) {
    const controller = new AbortController()
    const current = {
      controller,
      waiters: 0,
      promise: getLoginShellEnvironment(controller.signal)
        .then((env) => {
          const sanitized = stripNullBytes(env)
          if (rawCapture === current) cachedEnv = sanitized
          return sanitized
        })
        .finally(() => {
          if (rawCapture === current) rawCapture = null
        })
    }
    rawCapture = current
  }
  const active = rawCapture
  active.waiters += 1
  if (!signal) {
    return active.promise.finally(() => {
      active.waiters = Math.max(0, active.waiters - 1)
    })
  }
  return new Promise<Record<string, string>>((resolve, reject) => {
    let settled = false
    const releaseWaiter = () => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      active.waiters = Math.max(0, active.waiters - 1)
    }
    const onAbort = () => {
      releaseWaiter()
      if (active.waiters === 0) {
        if (rawCapture === active) rawCapture = null
        active.controller.abort(signal.reason)
      }
      reject(signal.reason)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    active.promise.then(
      (value) => {
        releaseWaiter()
        resolve(value)
      },
      (error) => {
        releaseWaiter()
        reject(error)
      }
    )
  })
}

async function fetchShellEnv(): Promise<Record<string, string>> {
  try {
    return await captureSharedRawShellEnv()
  } catch (error) {
    logger.error('Failed to get shell environment, falling back to process.env', { error })
    const fallbackEnv: Record<string, string> = {}
    for (const key in process.env) {
      fallbackEnv[key] = process.env[key] || ''
    }
    return stripNullBytes(fallbackEnv)
  }
}

/**
 * Fetch the shell env, collapsing concurrent callers onto a single spawn.
 *
 * Resolving the login shell can be slow or hang (misconfigured profiles), so
 * letting overlapping callers each spawn their own shell multiplies a 15s
 * timeout into several. Sharing the in-flight promise keeps it to one spawn.
 */
function loadShellEnv(): Promise<Record<string, string>> {
  if (inflight) {
    return inflight
  }
  // fetchShellEnv never rejects (it falls back to process.env), so the cache
  // is always populated and `inflight` always cleared.
  inflight = fetchShellEnv()
    .then((env) => {
      cachedEnv = env
      return cachedEnv
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

/**
 * Node's child_process validates spawn env values and rejects embedded NUL bytes;
 * a Windows registry PATH (REG_EXPAND_SZ) or a corrupted profile can carry them,
 * which otherwise fails every spawn with `must be a string without null bytes`.
 */
function stripNullBytes(env: Record<string, string>): Record<string, string> {
  const { env: sanitized, affectedKeys } = sanitizeSpawnEnvWithReport(env)
  if (affectedKeys.length > 0) {
    // Log affected variable names only so local paths and secrets are never exposed.
    logger.warn('Captured shell environment contained NUL bytes; stripped them from the cached env', { affectedKeys })
  }
  return sanitized
}

/**
 * Get the cached shell environment. If no cache exists yet, fetches it once.
 * This is a pure query -- it never invalidates the cache.
 *
 * Returns a shallow copy: callers routinely mutate the env they get back (e.g.
 * `removeEnvProxy`, merging per-spawn overrides), and handing out the cached
 * object itself would let one such mutation silently poison every later reader.
 */
export async function getRawShellEnv(signal?: AbortSignal): Promise<Record<string, string>> {
  signal?.throwIfAborted()
  // Share one login-shell capture across concurrent callers while preserving rejection and cancellation semantics.
  const env = cachedEnv ?? (await (signal ? captureSharedRawShellEnv(signal) : loadShellEnv()))
  signal?.throwIfAborted()
  return { ...env }
}

export async function getShellEnv(signal?: AbortSignal): Promise<Record<string, string>> {
  const env = await getRawShellEnv(signal)
  applyManagedShellEnv(env)
  return env
}

/**
 * Invalidate the shell env cache and immediately re-fetch a fresh environment.
 * This is an explicit command -- callers use this when they need to pick up
 * newly installed tools (nvm, mise, fnm, etc.) that change PATH.
 *
 * Returns a fresh shallow copy (see getShellEnv) so callers can use it directly
 * without a separate getShellEnv() call, avoiding stale-read race conditions.
 *
 * If a fetch is already in flight, that one is reused instead of spawning a
 * second shell -- it is already fresh enough, and a duplicate spawn just
 * multiplies the cost when the user's profile is slow.
 */
export async function refreshShellEnv(): Promise<Record<string, string>> {
  if (inflight) {
    // Reusing a capture that started before the event prompting this refresh
    // (e.g. a tool install completing mid-flight). Acceptable because downstream
    // lookups hit the filesystem live; logged so the reuse is observable.
    logger.debug('refreshShellEnv reusing in-flight shell capture instead of re-spawning')
    const env = { ...(await inflight) }
    applyManagedShellEnv(env)
    return env
  }
  interactiveEnv = null
  cachedEnv = null
  rawCapture = null
  return getShellEnv()
}
