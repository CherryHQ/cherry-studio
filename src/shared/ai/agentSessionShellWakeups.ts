/**
 * A finished background shell task whose wake turn is still waiting for the next idle slot.
 * Shown as a read-only row in the composer queue dock ("等待执行") until the wake turn starts,
 * at which point it is replaced by the background-work divider in the transcript.
 */
export interface AgentSessionPendingShellWakeup {
  /** Execution id of the finished task. */
  id: string
  /** Raw command line, if the launch recorded one. */
  command?: string
}

export type AgentSessionPendingShellWakeups = AgentSessionPendingShellWakeup[]

/**
 * Main-owned level mirror of the conversation's pending shell wakeups (replace semantics).
 * Main publishes `[]`-equivalent by deleting the key when nothing is pending.
 */
export const AGENT_SESSION_SHELL_WAKEUPS_CACHE_KEY = (sessionId: string) =>
  `agent.session.shell_wakeups.${sessionId}` as const
