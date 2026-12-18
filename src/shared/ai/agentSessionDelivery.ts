import type { FileUIPart, TextUIPart } from 'ai'
import * as z from 'zod'

import { AGENT_PERMISSION_MODES } from '@cherrystudio/agent-runtime/cli'
import type { LocalAgentModelSelection } from '@shared/ai/localAgent'
import type { ScheduledRunReportPart } from '@shared/data/types/uiParts'
import { ReasoningEffortOptionSchema } from '@shared/types/aiSdk'

export const AgentSessionDeliveryStatusSchema = z.enum(['accepted', 'delivering', 'consumed', 'failed'])
export type AgentSessionDeliveryStatus = z.infer<typeof AgentSessionDeliveryStatusSchema>

export const AgentSessionDeliveryIdentitySchema = z.strictObject({
  agentId: z.string().min(1),
  sessionId: z.string().min(1)
})
export type AgentSessionDeliveryIdentity = z.infer<typeof AgentSessionDeliveryIdentitySchema>

export const AgentSessionDeliverySnapshotSchema = z.strictObject({
  agentName: z.string(),
  sessionName: z.string()
})
export type AgentSessionDeliverySnapshot = z.infer<typeof AgentSessionDeliverySnapshotSchema>

export const AgentSessionDeliveryErrorSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1)
})
export type AgentSessionDeliveryError = z.infer<typeof AgentSessionDeliveryErrorSchema>

export const AgentSessionDeliveryReplyPolicySchema = z.enum(['none', 'completion'])
export type AgentSessionDeliveryReplyPolicy = z.infer<typeof AgentSessionDeliveryReplyPolicySchema>

export const AgentSessionDeliveryOutcomeSchema = z.enum(['success', 'failed', 'interrupted'])
export type AgentSessionDeliveryOutcome = z.infer<typeof AgentSessionDeliveryOutcomeSchema>

/** The scheduled task run whose report a delivery carries. */
export const AgentSessionScheduledRunSchema = z.strictObject({
  taskId: z.string().min(1),
  /** The task's name when the run fired; the run session's own name can change during the run. */
  taskName: z.string().min(1).optional(),
  runId: z.string().min(1),
  firedAt: z.iso.datetime()
})
export type AgentSessionScheduledRun = z.infer<typeof AgentSessionScheduledRunSchema>

export const AgentSessionDeliveryApprovalReviewSchema = z.strictObject({
  requestId: z.string().min(1),
  approvalId: z.string().min(1),
  subagentName: z.string().optional(),
  toolName: z.string().min(1)
})
export type AgentSessionDeliveryApprovalReview = z.infer<typeof AgentSessionDeliveryApprovalReviewSchema>

/** Main-authored immutable routing plus current single-row lifecycle details. */
export const AgentSessionDeliveryEnvelopeSchema = z.strictObject({
  version: z.literal(1),
  delegation: z.literal(true).optional(),
  scheduledRun: AgentSessionScheduledRunSchema.optional(),
  approvalReview: AgentSessionDeliveryApprovalReviewSchema.optional(),
  reasoningEffort: ReasoningEffortOptionSchema.optional(),
  sender: AgentSessionDeliveryIdentitySchema,
  receiver: AgentSessionDeliveryIdentitySchema,
  senderSnapshot: AgentSessionDeliverySnapshotSchema.optional(),
  receiverSnapshot: AgentSessionDeliverySnapshotSchema.optional(),
  replyPolicy: AgentSessionDeliveryReplyPolicySchema,
  sourceMessageId: z.string().nullable(),
  outcome: AgentSessionDeliveryOutcomeSchema.nullable(),
  error: AgentSessionDeliveryErrorSchema.nullable(),
  statusAt: z.iso.datetime(),
  wakeupKind: z.enum(['mcp-task', 'mcp-events']).optional(),
  autoApproveHeadlessTools: z.boolean().optional(),
  readonlyEventTurn: z.boolean().optional(),
  permissionModeOverride: z.enum(AGENT_PERMISSION_MODES).optional()
})
export type AgentSessionDeliveryEnvelope = z.infer<typeof AgentSessionDeliveryEnvelopeSchema>

/** Entity projection: indexed columns are folded back into the trusted envelope for consumers. */
export const AgentSessionDeliverySchema = AgentSessionDeliveryEnvelopeSchema.extend({
  status: AgentSessionDeliveryStatusSchema,
  inReplyTo: z.string().nullable(),
  turnRef: z.string().nullable()
})
export type AgentSessionDelivery = z.infer<typeof AgentSessionDeliverySchema>

export interface AgentDelegationActivity {
  kind: 'starting' | 'thinking' | 'tool' | 'writing' | 'awaiting_approval' | 'reviewing_approval' | 'completed'
  detail?: string
  toolCount?: number
}

export interface AgentDelegationSnapshot {
  requestId: string
  originSessionId: string
  targetSessionId: string
  agentName: string
  taskTitle?: string
  workspacePath: string
  delivery: AgentSessionDelivery
  terminal: boolean
  model?: string | null
  localModel?: LocalAgentModelSelection | null
  activeModelName?: string
  activity?: AgentDelegationActivity
  startedAt?: string
  approvals: Array<{ approvalId: string; toolCallId: string; toolName: string; input: Record<string, unknown> }>
  reviewingApprovals?: Array<{ approvalId: string; toolName: string }>
}

export interface AgentDelegationListItem extends AgentDelegationSnapshot {
  agentId: string
  sessionName: string
  model?: string | null
  localModel?: LocalAgentModelSelection | null
  createdAt: string
}

export const SESSION_LIST_TOOL_NAME = 'session_list'
export const SESSION_SEARCH_TOOL_NAME = 'session_search'
export const SESSION_READ_TOOL_NAME = 'session_read'
export const SESSION_RENAME_TOOL_NAME = 'session_rename'
export const SESSION_CREATE_TOOL_NAME = 'session_create'
export const AGENT_DELEGATE_TOOL_NAME = 'agent_delegate'
export const DELEGATION_CANCEL_TOOL_NAME = 'delegation_cancel'
export const DELEGATION_RESPOND_APPROVAL_TOOL_NAME = 'delegation_respond_approval'
export const SESSION_DELIVERIES_TOOL_NAME = 'session_deliveries'
export const SESSION_SEND_TOOL_NAME = 'session_send'

export const AGENT_SESSION_DELIVERY_RECOVERABLE_STATUSES = ['accepted', 'delivering'] as const

export type AgentSessionDeliveryTurnKind =
  | 'forward-delegation'
  | 'delegation-reply'
  | 'delegation-approval-review'
  | 'delivery'

/** Forward delegation tasks carry `delegation: true` without reverse `inReplyTo` or `approvalReview` metadata. */
export function isForwardDelegationRequest(
  delivery?: (AgentSessionDeliveryEnvelope & { inReplyTo?: string | null }) | null,
  inReplyTo?: string | null
): boolean {
  if (!delivery?.delegation) return false
  return !(inReplyTo ?? delivery.inReplyTo) && !delivery.approvalReview
}

/** Classify a persisted cross-session delivery envelope by its runtime authorization scope. */
export function resolveAgentSessionDeliveryTurnKind(
  delivery?: (AgentSessionDeliveryEnvelope & { inReplyTo?: string | null }) | null,
  inReplyTo?: string | null
): AgentSessionDeliveryTurnKind | undefined {
  if (!delivery) return undefined
  if (!delivery.delegation) return 'delivery'
  if (delivery.approvalReview) return 'delegation-approval-review'
  if (inReplyTo ?? delivery.inReplyTo) return 'delegation-reply'
  return 'forward-delegation'
}

/** Constrained part types that may enter a durable cross-session delivery. */
export type DeliveryMessagePart = TextUIPart | FileUIPart | ScheduledRunReportPart

/** Either plain text or explicit constrained parts; envelope, role, and lifecycle remain main-owned. */
export type DeliveryPayload =
  | { content: string; parts?: never }
  | { parts: readonly DeliveryMessagePart[]; content?: never }
