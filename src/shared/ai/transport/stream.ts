import type { UIMessageChunk } from 'ai'

import type { AssistantTurnOptions, CherryMessagePart, CherryUIMessage } from '../../data/types/message'
import type { ServiceTierSelection, UniqueModelId } from '../../data/types/model'
import type { ReasoningEffortOption } from '../../types/aiSdk'
import type { SerializedError } from '../../types/error'
import type { AbsoluteFilePath, FileType } from '../../types/file'
import type { ExecutionId } from '../executionIdentity'

export const aiStreamAdmissionReasons = {
  AGENT_MODEL_DISABLED: 'AGENT_MODEL_DISABLED',
  AGENT_PROVIDER_DISABLED: 'AGENT_PROVIDER_DISABLED',
  SINGLE_MODEL_REQUIRED: 'SINGLE_MODEL_REQUIRED',
  TARGET_NOT_IN_LIVE_GROUP: 'TARGET_NOT_IN_LIVE_GROUP',
  MODEL_ALREADY_IN_LIVE_GROUP: 'MODEL_ALREADY_IN_LIVE_GROUP',
  EXECUTION_NOT_READY: 'EXECUTION_NOT_READY',
  EXECUTION_CHANGED: 'EXECUTION_CHANGED',
  TOPIC_BUSY: 'TOPIC_BUSY',
  PROVIDER_DISABLED: 'PROVIDER_DISABLED'
} as const

export type AiStreamAdmissionReason = (typeof aiStreamAdmissionReasons)[keyof typeof aiStreamAdmissionReasons]

export function isAiStreamAdmissionReason(value: unknown): value is AiStreamAdmissionReason {
  return Object.values(aiStreamAdmissionReasons).some((reason) => reason === value)
}

export interface AiChatRequestBody extends AssistantTurnOptions {
  /** Topic ID for message routing and persistence. */
  topicId: string
  /** Explicit chat target — active branch tip, or the blank user row for a reserved-branch submit. */
  parentAnchorId?: string
  /** Composer-selected request models; one id overrides the fallback, while supported flows may fan out several. */
  mentionedModels?: UniqueModelId[]
  /** User message parts to persist/display for submit-message turns. */
  userMessageParts?: CherryMessagePart[]
  /** Uploaded file metadata. */
  files?: Array<{ id: string; name: string; type: string; size: number; url: string }>
  /** Agent sessions: a busy session answers this input after its current work instead of steering it. */
  followUp?: boolean
  /** Temporary chats: the window shows this reply but cannot send another message, so inline UI is not offered. */
  oneShot?: boolean
}

// ── Push payloads (Main → Renderer) ─────────────────────────────────

/** A single chunk of a running stream. */
export interface StreamChunkPayload {
  topicId: string
  /** Multi-model: source model that produced this chunk. Frontend demuxes by this plus anchorMessageId. */
  executionId?: ExecutionId
  /** Unique runtime attempt. Distinguishes repeated runs of the same model against the same row. */
  attemptId?: number
  /** Last source chunk covered by this payload, monotonic within a managed execution attempt. */
  sequence?: number
  /** First source chunk in a coalesced live or replay payload, including a partially retained split delta. */
  firstSequence?: number
  /** Assistant row this execution writes to. Disambiguates same-model chained turns. */
  anchorMessageId?: string
  chunk: UIMessageChunk
}

/**
 * Topic-level lifecycle state, broadcast to all windows so observers
 * (sidebars, backup gate, etc.) can track whether a topic is currently
 * producing content without having to attach a chunk listener.
 *
 * Distinct from per-message `AssistantMessageStatus` (persisted in SQLite
 * per assistant reply) — this describes the ActiveStream, which is
 * ephemeral and lives only while AiStreamManager has an entry for the topic.
 */
export type TopicStreamStatus =
  | 'pending' // ActiveStream created; no chunk has arrived yet from any execution
  | 'streaming' // at least one chunk has arrived; content is flowing
  | 'done' // all executions completed successfully
  | 'aborted' // user stopped; partial content may exist
  | 'awaiting-approval' // paused waiting for the user to approve/deny a tool call (cross-window via shared cache)
  | 'error' // at least one execution errored with isTopicDone

/**
 * One live execution on a topic. `anchorMessageId` is the assistant row
 * the execution writes to (placeholder for fresh/regenerate, anchor for
 * tool-approval continue). Undefined for transports that don't pre-allocate
 * a row (temporary topic).
 */
export interface ActiveExecution {
  executionId: ExecutionId
  /** Unique runtime attempt, monotonic within the Main-process lifetime; newer attempts have larger values. */
  attemptId: number
  anchorMessageId?: string
  /** This attempt reset its persisted anchor row and must start from empty parts in every window. */
  seedFromEmpty?: boolean
}

/** Chat-tree target captured when a queued draft is created. */
export interface ComposerChatTarget {
  parentAnchorId: string | null
  /** Reserved branches wait for topic idle and must not be injected into the running turn. */
  mode: 'active-path' | 'reserved-branch'
}

/** Clone-safe composer attachment retained by the main-process follow-up queue. */
export interface ComposerQueuedAttachment {
  fileTokenSourceId: string
  path?: AbsoluteFilePath
  /** In-memory attachment bytes captured before the owning renderer can close. */
  data?: Uint8Array
  previewUrl?: string
  name: string
  origin_name: string
  ext: string
  size: number
  type: FileType
  composerFileKind?: 'pasted-text'
  /** Pre-published internal file part (e.g. from remote upload intake); reused verbatim at dispatch. */
  prePublishedPart?: Extract<CherryMessagePart, { type: 'file' }>
}

export interface ComposerQueuedMessagePayload {
  text: string
  userMessageParts: CherryMessagePart[]
  /** Attachments held for this queued draft; main turns them into file parts at dispatch time. */
  attachments?: ComposerQueuedAttachment[]
  /** Models selected by the composer model selector for this queued draft. */
  mentionedModels?: UniqueModelId[]
  /** Effective reasoning effort captured for this queued request. */
  reasoningEffort?: ReasoningEffortOption
  /** Original composer choice, retained separately so edit-restore does not persist a resolved default. */
  reasoningEffortSelection?: ReasoningEffortOption
  /** Canonical provider request tier captured with this queued draft. */
  serviceTier?: ServiceTierSelection
  /** Whether this queued draft requests Fast processing. */
  fastMode?: boolean
  /** Chat-only target snapshot. Agent-session queues leave this unset. */
  chatTarget?: ComposerChatTarget
}

/**
 * Per-topic stream state entry — stored under the shared
 * `topic.stream.statuses.${topicId}` template cache key.
 *
 * `activeExecutions` names every execution still in its non-terminal phase
 * (`exec.status === 'streaming'` — set at launch, cleared only by `done` /
 * `error` / `aborted`). Empty when every execution has hit a terminal state.
 *
 * `awaitingApprovalAnchors` names every execution with a still-pending
 * `tool-approval-request` (`exec.pendingApprovalToolCallIds` non-empty), even after
 * the execution itself has terminated (MCP `needsApproval` ends the stream
 * cleanly via `done`). The renderer's per-message "is this the active turn
 * target?" predicate reads this — Main is the single authority for the
 * approval anchor's identity; no message-parts scanning, no SWR-lagged DB
 * status proxy.
 */
export interface TopicStatusSnapshotEntry {
  status: TopicStreamStatus
  /**
   * Unique per stream lifecycle; lets per-window seen state distinguish repeated turns on the same
   * topic. Main writes it today; the renderer consumer is not yet wired — it lands in the renderer
   * split (do not remove: the consumer is real, just unsplit).
   */
  turnId?: string
  activeExecutions: ActiveExecution[]
  awaitingApprovalAnchors: ActiveExecution[]
  lastCompletedAt?: number
  /**
   * True when `abort()` / `pauseRuntimeTurn()` explicitly cancelled this turn
   * while it was live. Kept separate from `status`: the aggregate recomputation
   * folds a mixed error/aborted sibling set into `error` (and mixed
   * done/aborted into `done`), so the aggregate alone cannot tell a genuine
   * provider failure from "one model failed, then the user pressed Stop".
   * Consumers that must never act after explicit Stop (composer follow-up
   * auto-drain) gate on this signal instead of the aggregate status.
   */
  abortRequested?: boolean
}

type AiStreamRegenerateTarget =
  /** Reset and retry one failed assistant row in place. */
  | { retryMessageId: string; appendToLiveGroupMessageId?: never }
  /** Append one model response to the selected live reply group. */
  | { retryMessageId?: never; appendToLiveGroupMessageId: string }
  /** Ordinary regeneration creates a sibling response. */
  | { retryMessageId?: never; appendToLiveGroupMessageId?: never }

/** Stream ended. */
export interface StreamDonePayload {
  topicId: string
  /** Submitted Agent user row that owns this execution, including queued follow-ups. */
  userMessageId?: string
  executionId?: ExecutionId
  attemptId?: number
  /** Highest attempt owned by this topic lifecycle; attempts through it are terminal when isTopicDone is true. */
  topicAttemptWatermark?: number
  anchorMessageId?: string
  status: 'success' | 'paused'
  isTopicDone?: boolean
}

/** Stream error. */
export interface StreamErrorPayload {
  topicId: string
  /** Submitted Agent user row that owns this execution, including queued follow-ups. */
  userMessageId?: string
  /** Multi-model: which model's execution errored. */
  executionId?: ExecutionId
  attemptId?: number
  /** Highest attempt owned by this topic lifecycle; attempts through it are terminal when isTopicDone is true. */
  topicAttemptWatermark?: number
  anchorMessageId?: string
  /** True when the topic has no remaining streaming executions. */
  isTopicDone?: boolean
  error: SerializedError
}

// ── Request payloads (Renderer → Main) ──────────────────────────────

/**
 * Open a new stream or steer an existing one.
 *
 * Discriminated by `trigger`. Variant-specific fields are made `never` on
 * the irrelevant branches so TypeScript surfaces protocol mistakes at the
 * call site (passing `userMessageParts` to a regenerate, omitting
 * `parentAnchorId` from a continue, etc).
 */
export type AiStreamOpenRequest = {
  topicId: string
  /** Composer-selected request models; one id overrides the fallback, while persistent non-live sends may fan out. */
  mentionedModelIds?: UniqueModelId[]
} & (
  | {
      /** Brand-new user turn: create the user msg + N assistant placeholders. */
      trigger: 'submit-message'
      /**
       * Active-path mode: parent of the new user message. Reserved-branch mode: the existing
       * blank user row to fill. Omit only for the first message of an empty topic — main does
       * not auto-resolve to the active tip.
       */
      parentAnchorId?: string
      /** Content of the new user msg. */
      userMessageParts: CherryMessagePart[]
      /** Target intent captured by the chat composer; reserved intent must never degrade into a live steer. */
      targetMode?: ComposerChatTarget['mode']
      retryMessageId?: never
      appendToLiveGroupMessageId?: never
      /** Canonical reasoning selection captured when the composer submitted. */
      reasoningEffort?: ReasoningEffortOption
      /** Canonical provider request tier captured when the composer submitted. */
      serviceTier?: ServiceTierSelection
      /** Whether to request Fast processing for this turn. */
      fastMode?: boolean
      /** Agent sessions: a busy session answers this input after its current work instead of steering it. */
      followUp?: boolean
      /** Temporary chats: the window shows this reply but cannot send another message, so inline UI is not offered. */
      oneShot?: boolean
      /** Agent sessions: replace this paused user input when the new attempt is saved. */
      resendUnsentMessageId?: string
    }
  | ({
      /** Re-run the assistant under an existing user msg. */
      trigger: 'regenerate-message'
      /** Id of the existing user msg whose assistant child(ren) we're regenerating. */
      parentAnchorId: string
      userMessageParts?: never
      targetMode?: never
      /** Canonical reasoning selection captured for this regenerated turn. */
      reasoningEffort?: ReasoningEffortOption
      /** Canonical provider request tier captured for this regenerated turn. */
      serviceTier?: ServiceTierSelection
      /** Whether to request Fast processing for this regenerated turn. */
      fastMode?: boolean
    } & AiStreamRegenerateTarget)
)

/**
 * One user decision against an outstanding tool-approval-request. Lives
 * in the transport package because Main's approval IPC (which is part of
 * the renderer↔main contract) carries decisions in this shape, and
 * `applyApprovalDecisions` (Main-only helper) consumes them.
 */
export interface ApprovalDecision {
  approvalId: string
  approved: boolean
  reason?: string
  updatedInput?: Record<string, unknown>
}

export interface AiToolApprovalRespondRequest extends ApprovalDecision {
  topicId?: string
  anchorId?: string
}

export type AiToolApprovalRespondResponse =
  | { ok: true; approved?: false }
  | { ok: false; reason: 'undelivered' | 'rejected' }

/** Subscribe to a topic's stream state. */
export interface AiStreamAttachRequest {
  topicId: string
}

/** Unsubscribe from a topic. */
export interface AiStreamDetachRequest {
  topicId: string
}

/** Abort the active generation on a topic. */
export interface AiStreamAbortRequest {
  topicId: string
}

/** Read the latest accepted tool result for an explicit consumer. */
export type AiToolResultReadOptions =
  | { purpose: 'preview' }
  | { purpose: 'text-range'; cursor?: number }
  | { purpose: 'full'; allowExcerpt?: boolean }

export type AiToolResultRequest = {
  topicId: string
  messageId: string
  toolCallId: string
  partId?: string
} & AiToolResultReadOptions

export type AiToolResultResponse =
  | { status: 'ready'; purpose: 'preview'; output: unknown; truncated: boolean }
  | { status: 'ready'; purpose: 'text-range'; text: string; nextCursor?: number }
  | { status: 'ready'; purpose: 'full'; output: unknown }
  | { status: 'pending' }
  | { status: 'unavailable' }

/** Result of an attach attempt.
 *
 * Terminal-state variants (`done` / `paused` / `error`) carry per-execution
 * `finalMessages` so multi-model topics can rebuild every sibling — not just
 * the first one. `finalMessage` (without `s`) is kept as a backwards-compatible
 * convenience pointing at whichever execution iterated first; `undefined`
 * when the stream errored before any execution accumulated content.
 */
export interface AiStreamAttachTerminal {
  finalMessage?: CherryUIMessage
  finalMessages: Partial<Record<UniqueModelId, CherryUIMessage>>
}
export type AiStreamAttachResponse =
  | { status: 'not-found' }
  | {
      status: 'attached'
      bufferedChunks: StreamChunkPayload[]
      replayThrough: Record<number, number>
      replayFrom?: Record<number, number>
    }
  | ({ status: 'done' } & AiStreamAttachTerminal)
  | ({ status: 'paused' } & AiStreamAttachTerminal)
  | { status: 'error'; error?: SerializedError }

/** Result of an open attempt. */
export type AiStreamOpenResponse =
  | {
      /**
       * `'started'`  — a brand new stream was created on this topic.
       * `'injected'` — a stream was already live, or an enqueue-only turn
       *                 intentionally launched no models. The subscriber was
       *                 attached to the running stream instead of starting a
       *                 turn; chat steers may still include `reservedMessages`
       *                 for the queued user row.
       */
      mode: 'started' | 'injected'
      /** Runtime identities, including per-attempt ids, for optimistic stream attachment. */
      activeExecutions?: ActiveExecution[]
      /** The reservation deliberately left the topic's persisted active node unchanged. */
      preserveActiveNode?: boolean
      /**
       * Authoritative persisted message skeletons reserved before the stream starts. Contract
       * intent: a consumer may seed these into its view immediately for an optimistic render, then
       * reconcile final content/status from a DB refresh.
       */
      reservedMessages?: CherryUIMessage[]
    }
  | {
      mode: 'blocked'
      reason: 'agent-session-workspace'
      message: string
    }
  | {
      mode: 'blocked'
      /** Main-side write quiesce (backup restore in progress). Renderer maps this reason to i18n. */
      reason: 'paused'
    }
