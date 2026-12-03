export type GitRepoKind = 'main' | 'worktree'

export type GitRepoProbe =
  | { isRepo: false }
  | {
      isRepo: true
      kind: GitRepoKind
      rootDir: string
      dotGitPath: string
      gitDir: string
    }

export type GitUnavailableReason = 'not_found' | 'macos_clt_missing'

export type GitExecutableSource = 'shell' | 'windows_common' | 'bundled'

export type GitExecutableResolution =
  | {
      available: true
      executablePath: string
      source: GitExecutableSource
    }
  | {
      available: false
      reason: GitUnavailableReason
    }

export interface GitExecOptions {
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
  env?: Record<string, string | undefined>
  optionalLocksDisabled?: boolean
  maxBuffer?: number
}

export interface GitExecWithStdinOptions extends GitExecOptions {
  stdin: string
  /** Optional exit codes treated as valid non-throwing results (e.g., `1` for `git check-ignore`). */
  allowedExitCodes?: readonly number[]
}

export interface GitExecResult {
  stdout: string
  stderr: string
  exitCode: number
}

export type GitCommandErrorCode = 'unavailable' | 'timeout' | 'aborted' | 'non_zero_exit' | 'spawn_error'

export interface GitCommandErrorDetails {
  code: GitCommandErrorCode
  message: string
  commandArgs: readonly string[]
  cwd: string
  exitCode?: number
  stdout?: string
  stderr?: string
  unavailableReason?: GitUnavailableReason
  cause?: unknown
}

/**
 * Structured error thrown by `gitCli` for unavailable binaries, timeouts,
 * cancellations, spawn failures, and non-zero Git exits.
 */
export class GitCommandError extends Error {
  readonly code: GitCommandErrorCode
  readonly commandArgs: readonly string[]
  readonly cwd: string
  readonly exitCode?: number
  readonly stdout: string
  readonly stderr: string
  readonly unavailableReason?: GitUnavailableReason

  constructor(details: GitCommandErrorDetails) {
    super(details.message, details.cause !== undefined ? { cause: details.cause } : undefined)
    this.name = 'GitCommandError'
    this.code = details.code
    this.commandArgs = [...details.commandArgs]
    this.cwd = details.cwd
    this.exitCode = details.exitCode
    this.stdout = details.stdout ?? ''
    this.stderr = details.stderr ?? ''
    this.unavailableReason = details.unavailableReason
  }
}
