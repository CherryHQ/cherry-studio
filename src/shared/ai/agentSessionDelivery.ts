import * as z from 'zod'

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

/** Main-authored immutable routing plus current single-row lifecycle details. */
export const AgentSessionDeliveryEnvelopeSchema = z.strictObject({
  version: z.literal(1),
  delegation: z.literal(true).optional(),
  sender: AgentSessionDeliveryIdentitySchema,
  receiver: AgentSessionDeliveryIdentitySchema,
  senderSnapshot: AgentSessionDeliverySnapshotSchema.optional(),
  receiverSnapshot: AgentSessionDeliverySnapshotSchema.optional(),
  replyPolicy: AgentSessionDeliveryReplyPolicySchema,
  sourceMessageId: z.string().nullable(),
  outcome: AgentSessionDeliveryOutcomeSchema.nullable(),
  error: AgentSessionDeliveryErrorSchema.nullable(),
  /**
   * Set when this failed attempt was superseded by a retry: the follow-up request
   * row that carries the redelivery. A retry mints a new request instead of
   * flipping this row back so the single frozen result per request (and the unique
   * `delivery_in_reply_to` index) stays intact.
   */
  retriedAsRequestId: z.string().nullable().optional(),
  /**
   * Set when the failure was recorded after the request had already been
   * admitted by the runtime. Retrying such a row would run the input twice,
   * so the service refuses it. Explicit `false` marks a proven pre-admission
   * failure, which stays eligible for retry. Rows persisted before this flag
   * existed carry no provenance: see `hasPreAdmissionFailureProof`.
   */
  admittedBeforeFailure: z.boolean().optional(),
  statusAt: z.iso.datetime()
})
export type AgentSessionDeliveryEnvelope = z.infer<typeof AgentSessionDeliveryEnvelopeSchema>

/** Entity projection: indexed columns are folded back into the trusted envelope for consumers. */
export const AgentSessionDeliverySchema = AgentSessionDeliveryEnvelopeSchema.extend({
  status: AgentSessionDeliveryStatusSchema,
  inReplyTo: z.string().nullable(),
  turnRef: z.string().nullable()
})
export type AgentSessionDelivery = z.infer<typeof AgentSessionDeliverySchema>

export interface AgentDelegationSnapshot {
  requestId: string
  originSessionId: string
  targetSessionId: string
  agentName: string
  workspacePath: string
  delivery: AgentSessionDelivery
  terminal: boolean
  approvals: Array<{ approvalId: string; toolCallId: string; toolName: string; input: Record<string, unknown> }>
}

/** Live read model for a `session_send` (or any non-delegation) delivery, polled by the sender card. */
export interface AgentSessionDeliveryReadSnapshot {
  requestId: string
  originSessionId: string
  sessionId: string
  delivery: AgentSessionDelivery
  terminal: boolean
}

export const SESSION_LIST_TOOL_NAME = 'session_list'
export const SESSION_SEARCH_TOOL_NAME = 'session_search'
export const SESSION_READ_TOOL_NAME = 'session_read'
export const SESSION_RENAME_TOOL_NAME = 'session_rename'
export const SESSION_CREATE_TOOL_NAME = 'session_create'
export const AGENT_DELEGATE_TOOL_NAME = 'agent_delegate'
export const DELEGATION_CANCEL_TOOL_NAME = 'delegation_cancel'
export const SESSION_DELIVERIES_TOOL_NAME = 'session_deliveries'
export const SESSION_SEND_TOOL_NAME = 'session_send'

/**
 * Delivery failures that prove the turn already ran past admission (or the
 * caller is gone) must never requeue: retrying them would run the input twice
 * or queue work for a deleted session.
 */
export const NON_RETRYABLE_DELIVERY_ERROR_CODES = [
  'CALLER_SESSION_DELETED',
  'DELIVERY_TURN_DELETED',
  'TARGET_EXECUTION_FAILED'
] as const

export function isDeliveryErrorRetryable(code: string | null | undefined): boolean {
  if (!code) return true
  return !(NON_RETRYABLE_DELIVERY_ERROR_CODES as readonly string[]).includes(code)
}

/**
 * Interruption codes the service can record on either side of admission:
 * deleting a target Session/Agent (while retaining the row) interrupts both
 * queued and already-running requests. Rows persisted before
 * `admittedBeforeFailure` existed therefore carry no proof either way.
 */
export const DELIVERY_ERROR_CODES_REQUIRING_PRE_ADMISSION_PROOF = [
  'TARGET_SESSION_DELETED',
  'TARGET_AGENT_DELETED'
] as const

/**
 * Whether a failed delivery carries proof it never ran past admission, so a
 * retry cannot execute the input twice. New rows record `admittedBeforeFailure`
 * explicitly; legacy rows without provenance only carry implicit proof when
 * their error code can solely occur before admission.
 */
export function hasPreAdmissionFailureProof(
  delivery?: {
    error?: { code?: string | null } | null
    admittedBeforeFailure?: boolean | null
  } | null
): boolean {
  if (!delivery) return false
  if (delivery.admittedBeforeFailure) return false
  if (delivery.admittedBeforeFailure === false) return true
  const code = delivery.error?.code ?? null
  if (!code) return true
  return !(DELIVERY_ERROR_CODES_REQUIRING_PRE_ADMISSION_PROOF as readonly string[]).includes(code)
}

export const AGENT_SESSION_DELIVERY_RECOVERABLE_STATUSES = ['accepted', 'delivering'] as const
