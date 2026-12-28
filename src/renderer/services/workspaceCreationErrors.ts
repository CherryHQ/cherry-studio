// oxlint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g
const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi
const TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g

export type WorkspaceCreationErrorCategory =
  | 'auth'
  | 'branch_not_found'
  | 'conflict'
  | 'unavailable'
  | 'timeout'
  | 'network'
  | 'disk'
  | 'unknown'

export const WORKSPACE_CREATION_ERROR_KEYS: Record<WorkspaceCreationErrorCategory, string> = {
  auth: 'agent.workspace.create.task.error.auth',
  branch_not_found: 'agent.workspace.create.task.error.branch_not_found',
  conflict: 'agent.workspace.create.task.error.conflict',
  unavailable: 'agent.workspace.create.task.error.unavailable',
  timeout: 'agent.workspace.create.task.error.timeout',
  network: 'agent.workspace.create.task.error.network',
  disk: 'agent.workspace.create.task.error.disk',
  unknown: 'agent.workspace.create.task.error.unknown'
}

export interface ClassifiedWorkspaceCreationError {
  readonly category: WorkspaceCreationErrorCategory
  readonly messageKey: string
  readonly rawMessage: string
}

export function sanitizeWorkspaceCreationLogText(raw: string): string {
  return raw.replace(ANSI_ESCAPE_RE, '').replace(URL_CREDENTIALS_RE, '$1***@').replace(TOKEN_RE, '***').trim()
}

function readErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const candidate = (error as { readonly code?: unknown }).code
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined
}

function readRawErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  if (error && typeof error === 'object' && 'message' in error) {
    const candidate = (error as { readonly message?: unknown }).message
    if (typeof candidate === 'string') return candidate
  }
  return ''
}

function extractConciseErrorLine(sanitizedText: string): string {
  const lines = sanitizedText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return 'Unknown error'
  const highlighted = lines.find((line) => /^(?:fatal|error):/i.test(line))
  return highlighted ?? lines[0]
}

export function isWorkspaceCreationAbortError(error: unknown): boolean {
  if (readErrorCode(error) === 'CANCELLED') return true
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'CanceledError')
}

export function classifyWorkspaceCreationError(
  error: unknown,
  logLines: readonly string[] = []
): ClassifiedWorkspaceCreationError {
  const code = readErrorCode(error)
  const sanitizedError = sanitizeWorkspaceCreationLogText(readRawErrorMessage(error))
  const recentLogs = sanitizeWorkspaceCreationLogText(logLines.slice(-20).join('\n'))
  const haystack = `${sanitizedError}\n${recentLogs}`

  let category: WorkspaceCreationErrorCategory = 'unknown'

  if (
    code === 'GH_UNAUTHENTICATED' ||
    /authentication failed|permission denied \(publickey\)|could not read username|invalid username or token|repository not found|bad credentials|gh auth login|not logged into any github|access denied/i.test(
      haystack
    )
  ) {
    category = 'auth'
  } else if (/remote branch .+ not found|couldn't find remote ref|pathspec .+ did not match/i.test(haystack)) {
    category = 'branch_not_found'
  } else if (code === 'CONFLICT' || /already exists|already being cloned/i.test(haystack)) {
    category = 'conflict'
  } else if (
    code === 'UNAVAILABLE' ||
    code === 'GH_NOT_INSTALLED' ||
    /not installed|executable was not found|command line tools are not installed/i.test(haystack)
  ) {
    category = 'unavailable'
  } else if (code === 'TIMEOUT' || /timed out|stall/i.test(haystack)) {
    category = 'timeout'
  } else if (/no space left on device|\benospc\b/i.test(haystack)) {
    category = 'disk'
  } else if (
    /could not resolve host|failed to connect|connection refused|network is unreachable|early eof|rpc failed|unable to access|ssl|tls/i.test(
      haystack
    )
  ) {
    category = 'network'
  }

  return {
    category,
    messageKey: WORKSPACE_CREATION_ERROR_KEYS[category],
    rawMessage: extractConciseErrorLine(sanitizedError || recentLogs)
  }
}
