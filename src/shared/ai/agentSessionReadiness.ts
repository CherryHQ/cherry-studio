export const AGENT_SESSION_BUSY_SCOPES = ['foreground', 'runtime', 'archive', 'idle', 'teardown'] as const

export type AgentSessionBusyScope = (typeof AGENT_SESSION_BUSY_SCOPES)[number]

export const AGENT_SESSION_BUSY_REASONS = [
  'close_failed',
  'edit_in_progress',
  'workspace_change',
  'shutting_down',
  'write_quiesced',
  'closing',
  'stopping',
  'connecting',
  'fork_pending',
  'pending_approval',
  'slash_command_pending',
  'foreground_busy',
  'queued_followups',
  'background_work'
] as const

export type AgentSessionBusyReason = (typeof AGENT_SESSION_BUSY_REASONS)[number]

const AGENT_SESSION_BUSY_REASON_SET: ReadonlySet<string> = new Set(AGENT_SESSION_BUSY_REASONS)

export type AgentSessionBusyState =
  | { readonly busy: false }
  | { readonly busy: true; readonly reason: AgentSessionBusyReason }

export type AgentSessionReadinessSnapshot = AgentSessionBusyState

/** Main-owned level snapshot of `scope: 'idle'` readiness for renderer controls. */
export const AGENT_SESSION_READINESS_CACHE_KEY = (sessionId: string) => `agent.session.readiness.${sessionId}` as const

export function isAgentSessionReadinessSnapshot(value: unknown): value is AgentSessionReadinessSnapshot {
  if (typeof value !== 'object' || value === null || !('busy' in value)) return false
  const candidate = value as { busy: unknown; reason?: unknown }
  if (candidate.busy === false) return true
  if (candidate.busy === true) {
    return typeof candidate.reason === 'string' && AGENT_SESSION_BUSY_REASON_SET.has(candidate.reason)
  }
  return false
}
