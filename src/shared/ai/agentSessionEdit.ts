import type { CherryMessagePart } from '../data/types/message'

export interface AgentSessionEditTarget {
  messageId: string
  version: string
}

export type AgentSessionEditReplacementScope =
  | { kind: 'none' }
  | { kind: 'failed_reply'; messageId: string }
  | { kind: 'other' }

export interface AgentSessionEditDraft extends AgentSessionEditTarget {
  parts: CherryMessagePart[]
  replacementScope?: AgentSessionEditReplacementScope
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
