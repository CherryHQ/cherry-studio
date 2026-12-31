import type { AgentTaskEventPartData } from '../data/types/uiParts'

/**
 * Runtime-neutral background work that outlives the turn which spawned it. Drivers normalize their
 * native task payloads into this app-owned shape before crossing the runtime boundary.
 */
export type AgentSessionBackgroundTask = {
  id: string
  type: string
  description: string
  requiresAction?: boolean
  /** Driver-provided root tool call when its native protocol explicitly correlates a launch receipt. */
  toolCallId?: string
}

/**
 * REPLACE semantics: drivers publish the full set on every membership change, so consumers swap
 * their list wholesale instead of pairing task lifecycle edges. A missed bookend therefore cannot
 * wedge a stale "running" indicator.
 *
 * The level is per runtime connection, so the host resets it whenever a connection is established
 * or torn down.
 */
export type AgentSessionBackgroundTasks = AgentSessionBackgroundTask[]

export type AgentBackgroundActivity = 'attention' | 'working' | 'monitoring'

export type AgentTaskFlowKind = 'subagent' | 'shell' | 'workflow'

/** Authoritative mapping from runtime task type strings to the inspector's closed kind union. */
export function resolveAgentTaskFlowKind(taskType: string | undefined): AgentTaskFlowKind | undefined {
  if (!taskType) return undefined
  if (taskType === 'local_workflow') return 'workflow'
  if (taskType.includes('bash') || taskType.includes('shell')) return 'shell'
  if (taskType === 'subagent' || taskType === 'local_agent') return 'subagent'
  return undefined
}

export function getAgentBackgroundActivity(
  tasks?: readonly AgentSessionBackgroundTask[]
): AgentBackgroundActivity | undefined {
  if (!tasks?.length) return undefined
  if (tasks.some((task) => task.requiresAction)) return 'attention'
  if (tasks.some(({ type }) => type === 'subagent' || type === 'local_agent' || type === 'local_workflow'))
    return 'working'
  return 'monitoring'
}

export const AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY = (sessionId: string) =>
  `agent.session.background_tasks.${sessionId}` as const

/**
 * Latest task lifecycle edge for the current runtime connection. Inside a turn the same events also
 * land as hidden message parts for transcript history; this cache remains the authoritative live
 * surface for per-task background state after that turn closes.
 *
 * Keyed by task id. Drivers must not infer identity by correlating an aggregate task snapshot with
 * this edge stream unless their native protocol explicitly guarantees that relationship.
 */
export type AgentSessionTaskEvents = Record<string, AgentTaskEventPartData>

export const AGENT_SESSION_TASK_EVENTS_CACHE_KEY = (sessionId: string) =>
  `agent.session.task_events.${sessionId}` as const
