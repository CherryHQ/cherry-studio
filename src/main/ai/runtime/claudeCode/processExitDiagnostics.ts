import { randomUUID } from 'node:crypto'

import { getExitStatusName } from '@shared/ai/claudeCodeExitStatus'
import { classifyErrorCategory, type ErrorCategory, extractHttpStatus } from '@shared/utils/errorCategory'

export { getExitStatusName } from '@shared/ai/claudeCodeExitStatus'

export interface ClaudeCodeProcessDiagnostics {
  readonly reference: string
  exited?: Promise<void>
  terminalReason?: string
  category?: ErrorCategory
  exitCode?: number
  exitSignal?: NodeJS.Signals
  spawnFailed?: true
  /** Resolved runtime executable the spawn was attempted against (main-process log only). */
  executable?: string
  /** Raw `code` of a synchronous spawn failure (e.g. ENOENT, EACCES). */
  spawnErrorCode?: string
}

export function createClaudeCodeProcessDiagnostics(reference: string = randomUUID()): ClaudeCodeProcessDiagnostics {
  return { reference }
}

export function resetClaudeCodeProcessDiagnostics(diagnostics: ClaudeCodeProcessDiagnostics): void {
  delete diagnostics.terminalReason
  delete diagnostics.category
  delete diagnostics.exitCode
  delete diagnostics.exitSignal
  delete diagnostics.spawnFailed
  delete diagnostics.executable
  delete diagnostics.spawnErrorCode
}

/** Windows reports NTSTATUS exits as unsigned (3221225501) or signed (-1073741795); `>>> 0` normalizes both. */
export function formatExitCode(code: number): string {
  const name = getExitStatusName(code)
  return name ? `${code} (${name})` : String(code)
}

/** CLI stderr carries no structured status, so the status is recovered from the text itself. */
export function classifyClaudeCodeTerminalReason(reason: string): ErrorCategory {
  return classifyErrorCategory({ text: reason, status: extractHttpStatus(reason) })
}

export function recordClaudeCodeProcessExit(
  diagnostics: ClaudeCodeProcessDiagnostics,
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrTail: string
): void {
  // A pre-launch spawn failure already recorded the terminal cause: a shell/transport
  // exit that follows it (e.g. the `cmd.exe` behind a synthetic Windows ENOENT) must not
  // overwrite the spawn diagnosis with an exit classification.
  if (diagnostics.spawnFailed !== true) {
    const stderr = stderrTail.trim()
    const status = code !== null ? `exited with code ${formatExitCode(code)}` : `terminated by signal ${String(signal)}`
    diagnostics.terminalReason = `Claude Code process ${status}${stderr ? `. stderr: ${stderr}` : ''}`
    diagnostics.category = classifyClaudeCodeTerminalReason(stderr)
  }
  if (code !== null) diagnostics.exitCode = code
  if (signal !== null) diagnostics.exitSignal = signal
}

export function recordClaudeCodeSpawnError(diagnostics: ClaudeCodeProcessDiagnostics, error: Error): void {
  const code = (error as NodeJS.ErrnoException).code
  // UNKNOWN is a valid symbolic code here: libuv produces UV_UNKNOWN for system
  // errors it has no mapping for (e.g. unmapped Windows process-creation
  // failures), and Node exposes it as code 'UNKNOWN', which does not start with E.
  if (typeof code === 'string' && /^(?:E[A-Z0-9_]{1,63}|UNKNOWN)$/.test(code)) diagnostics.spawnErrorCode = code
  const executable = diagnostics.executable ? ` executable: ${diagnostics.executable}` : ''
  const suffix = typeof code === 'string' && code ? ` (code: ${code})` : ''
  diagnostics.terminalReason = `Failed to spawn Claude Code process${executable}${suffix}: ${error.message}`
  diagnostics.category = classifyClaudeCodeTerminalReason(diagnostics.terminalReason)
  diagnostics.spawnFailed = true
}

export function isClaudeCodeProcessFailure(error: unknown, diagnostics?: ClaudeCodeProcessDiagnostics): error is Error {
  return (
    error instanceof Error &&
    (diagnostics?.spawnFailed === true ||
      /Claude Code process (?:exited with code|terminated by signal|failed to spawn)|Failed to spawn Claude Code process/i.test(
        error.message
      ))
  )
}

export function createClaudeCodeProcessExitError(
  originalError: Error,
  diagnostics: ClaudeCodeProcessDiagnostics
): Error {
  // A spawn failure means the executable was resolved but the OS refused to launch it
  // (missing file deleted after validation, EACCES, antivirus quarantine, broken install).
  // The renderer headline prefers an app-owned i18nKey over the `unknown` category, so surface
  // actionable recovery copy here while the description keeps the diagnostic reference.
  // The resolved path and raw spawn cause stay in the main-process log only (`terminalReason`).
  // Any exit recorded alongside is a shell/transport artifact (the runtime never launched),
  // so it stays off the renderer payload: forwarding it would make the exit look unattributed
  // and suppress the recovery detail in `ErrorBlock`.
  const spawnFailed = diagnostics.spawnFailed === true
  const status = spawnFailed
    ? 'failed to start'
    : diagnostics.exitCode !== undefined
      ? `exited with code ${formatExitCode(diagnostics.exitCode)}`
      : diagnostics.exitSignal
        ? `terminated by signal ${diagnostics.exitSignal}`
        : 'failed to start'
  const spawnRecovery = spawnFailed
    ? {
        i18nKey: 'claude_code_spawn_failed',
        detailI18nKey: 'claude_code_spawn_failed_detail'
      }
    : {}
  return Object.assign(new Error(`Claude Code process ${status}`), {
    name: 'ClaudeCodeProcessExitError',
    claudeCodeExitCategory:
      diagnostics.category ?? classifyClaudeCodeTerminalReason(diagnostics.terminalReason ?? originalError.message),
    diagnosticReference: diagnostics.reference,
    ...spawnRecovery,
    ...(spawnFailed && diagnostics.spawnErrorCode ? { code: diagnostics.spawnErrorCode } : {}),
    ...(!spawnFailed && diagnostics.exitCode !== undefined ? { processExitCode: diagnostics.exitCode } : {}),
    ...(!spawnFailed && diagnostics.exitSignal ? { processExitSignal: diagnostics.exitSignal } : {})
  })
}

/** Preserve interrupted output only when native abortion or a truncated JSON frame proves the boundary. */
export function canSalvageClaudeOutput(error: unknown, bufferedChars: number, aborted: boolean): boolean {
  if (aborted) return true
  const value = error as { name?: string; message?: string } | null
  return (
    bufferedChars >= 512 &&
    value?.name?.toLowerCase() === 'syntaxerror' &&
    /unexpected end of (?:json input|input|string)|unexpected eof|end of file|unterminated string/i.test(
      value.message ?? ''
    )
  )
}
