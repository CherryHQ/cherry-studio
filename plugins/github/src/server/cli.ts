import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'

import { type GitHubPluginSettings } from '../settings'
import { normalizeGitHubHost } from './settings'

export const DEFAULT_CLI_TIMEOUT_MS = 20_000
const MAX_BUFFER_BYTES = 16 * 1024 * 1024

export class CliBinaryUnavailableError extends Error {
  readonly code: string

  constructor(
    readonly binary: string,
    message: string,
    code?: string
  ) {
    super(message)
    this.name = 'CliBinaryUnavailableError'
    this.code = code ?? `${binary.toUpperCase()}_UNAVAILABLE`
  }
}

export class CliCommandError extends Error {
  constructor(
    readonly binary: string,
    readonly args: readonly string[],
    readonly exitCode: number | null,
    readonly stdout: string,
    readonly stderr: string
  ) {
    super(stderr.trim() || stdout.trim() || `${binary} exited with code ${exitCode ?? 'unknown'}`)
    this.name = 'CliCommandError'
  }
}

export interface CliRunOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly host?: string
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
  /** Written to the child's stdin, e.g. a JSON body for `gh api --input -`. */
  readonly input?: string
}

export interface CliRunResult {
  readonly stdout: string
  readonly stderr: string
}

export interface GhCliRunner {
  findGh(signal?: AbortSignal): Promise<string | null>
  runGh(args: readonly string[], opts?: CliRunOptions): Promise<CliRunResult>
}

export interface GhCliHostDeps {
  readonly findExecutable: (name: string, signal?: AbortSignal) => Promise<string | null>
  readonly shellEnv: (signal?: AbortSignal) => Promise<Readonly<Record<string, string>>>
  readonly getSettings?: () => Promise<GitHubPluginSettings>
}

function runExecFile(
  filePath: string,
  args: readonly string[],
  opts: CliRunOptions & { readonly baseEnv: Readonly<Record<string, string>> }
): Promise<CliRunResult> {
  return new Promise<CliRunResult>((resolve, reject) => {
    const env: Record<string, string> = {
      ...opts.baseEnv,
      ...opts.env,
      GH_PROMPT_DISABLED: '1',
      NO_COLOR: '1'
    }
    const normalizedHost = opts.host?.trim() ? normalizeGitHubHost(opts.host) : ''
    if (normalizedHost) {
      // Always bind GH_HOST explicitly (including github.com) so hosts.yml enterprise defaults + GH_TOKEN cannot hijack github.com calls.
      env.GH_HOST = normalizedHost
    } else {
      delete env.GH_HOST
    }

    const child = execFile(
      filePath,
      [...args],
      {
        cwd: opts.cwd,
        env,
        signal: opts.signal,
        timeout: opts.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
          return
        }
        const err = error as Error & { code?: string | number; status?: number }
        if (err.name === 'AbortError') {
          reject(err)
          return
        }
        if (err.code === 'ENOENT') {
          reject(new CliBinaryUnavailableError(filePath, `Executable not found: ${filePath}`))
          return
        }
        const exitCode = typeof err.code === 'number' ? err.code : typeof err.status === 'number' ? err.status : null
        reject(new CliCommandError(filePath, args, exitCode, stdout ?? '', stderr ?? ''))
      }
    )
    if (opts.input !== undefined) child.stdin?.end(opts.input)
  })
}

async function resolveGhExecutable(
  configuredPath: string | undefined,
  findExecutable: (name: string, signal?: AbortSignal) => Promise<string | null>,
  signal?: AbortSignal
): Promise<string | null> {
  const custom = configuredPath?.trim()
  if (custom) {
    try {
      await fs.access(custom)
      return custom
    } catch {
      return null
    }
  }
  return findExecutable('gh', signal)
}

export function createGhCliRunner(deps: GhCliHostDeps): GhCliRunner {
  return {
    async findGh(signal) {
      const settings = await deps.getSettings?.()
      return resolveGhExecutable(settings?.ghExecutablePath, deps.findExecutable, signal)
    },

    async runGh(args, opts) {
      const settings = await deps.getSettings?.()
      const ghPath = await resolveGhExecutable(settings?.ghExecutablePath, deps.findExecutable, opts?.signal)
      if (!ghPath) {
        throw new CliBinaryUnavailableError(
          'gh',
          'GitHub CLI (gh) is not installed or not found on PATH',
          'GH_NOT_INSTALLED'
        )
      }
      const baseEnv = await deps.shellEnv(opts?.signal)
      return runExecFile(ghPath, args, {
        ...opts,
        host: opts?.host ?? settings?.githubHost,
        baseEnv
      })
    }
  }
}
