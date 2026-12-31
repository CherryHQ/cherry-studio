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
  const stderr = stderrTail.trim()
  const status = code !== null ? `exited with code ${formatExitCode(code)}` : `terminated by signal ${String(signal)}`
  diagnostics.terminalReason = `Claude Code process ${status}${stderr ? `. stderr: ${stderr}` : ''}`
  diagnostics.category = classifyClaudeCodeTerminalReason(stderr)
  if (code !== null) diagnostics.exitCode = code
  if (signal !== null) diagnostics.exitSignal = signal
  if (code !== 0) notifyProcessFailure(diagnostics)
}

export function recordClaudeCodeSpawnError(diagnostics: ClaudeCodeProcessDiagnostics, error: Error): void {
  diagnostics.terminalReason = `Failed to spawn Claude Code process: ${error.message}`
  diagnostics.category = classifyClaudeCodeTerminalReason(diagnostics.terminalReason)
  diagnostics.spawnFailed = true
  const code = (error as NodeJS.ErrnoException).code
  // UNKNOWN is a valid symbolic code here: libuv produces UV_UNKNOWN for system
  // errors it has no mapping for (e.g. unmapped Windows process-creation
  // failures), and Node exposes it as code 'UNKNOWN', which does not start with E.
  if (typeof code === 'string' && /^(?:E[A-Z0-9_]{1,63}|UNKNOWN)$/.test(code)) diagnostics.spawnErrorCode = code
  notifyProcessFailure(diagnostics)
}

const failureListeners = new WeakMap<ClaudeCodeProcessDiagnostics, Set<() => void>>()

export function hasClaudeCodeProcessFailure(diagnostics?: ClaudeCodeProcessDiagnostics): boolean {
  return (
    diagnostics?.spawnFailed === true ||
    diagnostics?.exitSignal !== undefined ||
    (diagnostics?.exitCode !== undefined && diagnostics.exitCode !== 0)
  )
}

function notifyProcessFailure(diagnostics: ClaudeCodeProcessDiagnostics): void {
  for (const listener of failureListeners.get(diagnostics) ?? []) listener()
}

/** Separate from the SDK transport stream, including failures recorded during prewarm. */
export function subscribeClaudeCodeProcessFailure(
  diagnostics: ClaudeCodeProcessDiagnostics,
  listener: () => void
): () => void {
  const listeners = failureListeners.get(diagnostics) ?? new Set()
  failureListeners.set(diagnostics, listeners)
  listeners.add(listener)
  if (hasClaudeCodeProcessFailure(diagnostics)) listener()
  return () => listeners.delete(listener)
}

export function isClaudeCodeProcessFailure(error: unknown, diagnostics?: ClaudeCodeProcessDiagnostics): error is Error {
  return (
    error instanceof Error &&
    (error.name === 'ClaudeCodeProcessExitError' ||
      hasClaudeCodeProcessFailure(diagnostics) ||
      /Claude Code process (?:exited with code|terminated by signal|failed to spawn)|Failed to spawn Claude Code process/i.test(
        error.message
      ))
  )
}

export function createClaudeCodeProcessExitError(
  originalError: Error,
  diagnostics: ClaudeCodeProcessDiagnostics
): Error {
  const status =
    diagnostics.exitCode !== undefined
      ? `exited with code ${formatExitCode(diagnostics.exitCode)}`
      : diagnostics.exitSignal
        ? `terminated by signal ${diagnostics.exitSignal}`
        : 'failed to start'
  return Object.assign(new Error(`Claude Code process ${status}`), {
    name: 'ClaudeCodeProcessExitError',
    claudeCodeExitCategory:
      diagnostics.category ?? classifyClaudeCodeTerminalReason(diagnostics.terminalReason ?? originalError.message),
    diagnosticReference: diagnostics.reference,
    ...(diagnostics.spawnFailed && diagnostics.spawnErrorCode ? { code: diagnostics.spawnErrorCode } : {}),
    ...(diagnostics.exitCode !== undefined ? { processExitCode: diagnostics.exitCode } : {}),
    ...(diagnostics.exitSignal ? { processExitSignal: diagnostics.exitSignal } : {})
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
