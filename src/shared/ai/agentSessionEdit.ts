import type { CherryMessagePart } from '../data/types/message'

// Stop aborts the stream before async session teardown ends, so stream status alone misses the closing edit gate.
export const AGENT_SESSION_CLOSING_CACHE_KEY = (sessionId: string) => `agent.session.closing.${sessionId}` as const

export interface AgentSessionEditTarget {
  messageId: string
  version: string
}

export interface AgentSessionEditDraft extends AgentSessionEditTarget {
  parts: CherryMessagePart[]
}

export const agentSessionEditFailureReasons = [
  'runtime_unsupported',
  'busy',
  'history_changed',
  'invalid_target',
  'input_unsupported',
  'attachment_unavailable',
  'close_failed',
  'checkpoint_unsupported'
] as const

export type AgentSessionEditFailureReason = (typeof agentSessionEditFailureReasons)[number]

export function isAgentSessionEditFailureReason(value: unknown): value is AgentSessionEditFailureReason {
  return typeof value === 'string' && (agentSessionEditFailureReasons as readonly string[]).includes(value)
}

export const agentSessionBusyDetails = ['closing', 'edit_in_progress', 'workspace_change', 'active_turn'] as const

export type AgentSessionBusyDetail = (typeof agentSessionBusyDetails)[number]

export function isAgentSessionBusyDetail(value: unknown): value is AgentSessionBusyDetail {
  return typeof value === 'string' && (agentSessionBusyDetails as readonly string[]).includes(value)
}
