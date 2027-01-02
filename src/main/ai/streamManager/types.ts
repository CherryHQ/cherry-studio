import type { Span } from '@opentelemetry/api'
import type { UIMessageChunk } from 'ai'

import type { ExecutionFailure } from '@cherrystudio/remote-protocol/failure'
import type { AcceptedToolResults } from '@main/ai/messages/AcceptedToolResults'
import type { ProviderExchangeAttempt } from '@main/ai/observability'
import type { AgentControlChunk } from '@main/ai/runtime/types'
import type { Event } from '@main/core/lifecycle'
import type { CompactionAnchorData } from '@shared/ai/compaction'
import type { ExecutionId } from '@shared/ai/executionIdentity'
import type { LivePartPatch, TimelinePlacement } from '@shared/ai/messageProjection'
import type { StreamChunkPayload, TopicStreamStatus } from '@shared/ai/transport'
import type { CherryMessagePart, CherryUIMessage, MessageRuntimeTiming } from '@shared/data/types/message'
import type { SerializedError } from '@shared/types/error'

import type { StreamLifecycle } from './lifecycle/StreamLifecycle'
import type { MessageRuntimeTimingCollector } from './MessageRuntimeTimingCollector'
import type { PersistedAssistant } from './persistence/PersistenceBackend'

// ── Re-export shared types for consumers ────────────────────────────

export type { CherryUIMessage }
export type {
  AiStreamAbortRequest,
  AiStreamAttachRequest,
  AiStreamAttachResponse,
  AiStreamDetachRequest,
  AiStreamOpenRequest,
  AiStreamOpenResponse,
  StreamChunkPayload,
  StreamDonePayload,
  StreamErrorPayload,
  TopicStreamStatus
} from '@shared/ai/transport'
export type { CherryUIMessageChunk } from '@shared/data/types/message'

// ── Timings ─────────────────────────────────────────────────────────
//
// `TransportTimings` is owned by the manager's execution loop (loop
// entry/exit). All fields are `performance.now()` values.

export interface TransportTimings {
  readonly startedAt: number
  completedAt?: number
}

// ── Stream terminal results ─────────────────────────────────────────

interface TerminalOutcome {
  userMessageId?: string
  persistence?: { status: 'saved'; message: PersistedAssistant } | { status: 'failed'; failure: ExecutionFailure }
}

export interface StreamDoneResult extends TerminalOutcome {
  finalMessage?: CherryUIMessage
  status: 'success'
  modelId?: ExecutionId
  attemptId?: number
  topicAttemptWatermark?: number
  anchorMessageId?: string
  /** True when all executions in the topic are done. */
  isTopicDone?: boolean
  timings?: TransportTimings
  runtimeTiming?: MessageRuntimeTiming
  /** Populated by PersistenceListener when a seemingly successful turn had no renderable output. */
  downgradedError?: { error: SerializedError; failure: ExecutionFailure }
}

export interface StreamPausedResult extends TerminalOutcome {
  /** Main-process abort provenance; absent reasons are interruptions, not confirmed user cancellation. */
  reason?: string
  finalMessage?: CherryUIMessage
  status: 'paused'
  modelId?: ExecutionId
  attemptId?: number
  topicAttemptWatermark?: number
  anchorMessageId?: string
  isTopicDone?: boolean
  timings?: TransportTimings
  runtimeTiming?: MessageRuntimeTiming
}

export interface StreamErrorResult extends TerminalOutcome {
  failure?: ExecutionFailure
  error: SerializedError
  /** Whatever accumulated before the error — same shape as the success case. */
  finalMessage?: CherryUIMessage
  status: 'error'
  modelId?: ExecutionId
  attemptId?: number
  topicAttemptWatermark?: number
  anchorMessageId?: string
  isTopicDone?: boolean
  timings?: TransportTimings
  runtimeTiming?: MessageRuntimeTiming
}

// ── StreamListener ──────────────────────────────────────────────────

export type ExecutionPart = {
  readonly partId: string
  readonly pos: number | null
  readonly payload: CherryMessagePart
}

export type MessageStreamEvent = { type: 'error'; error: unknown } | { type: 'control'; chunk: AgentControlChunk }

export type AgentPartChange =
  | Exclude<LivePartPatch<TimelinePlacement>, { type: 'part-put' | 'part-add' | 'part-tool-terminal' }>
  | (Extract<LivePartPatch<TimelinePlacement>, { type: 'part-add' }> & { readonly archiveMessageId: string })
  | (Extract<LivePartPatch<TimelinePlacement>, { type: 'part-put' }> & {
      readonly terminalPatch?: Extract<LivePartPatch<TimelinePlacement>, { type: 'part-tool-terminal' }>
      readonly archiveMessageId: string
    })

export interface AgentMessageStreamSource {
  kind: 'messages'
  stream: ReadableStream<MessageStreamEvent>
  onPart: Event<AgentPartChange>
  onMessageReconciled: Event<readonly ExecutionPart[]>
  readParts(): readonly ExecutionPart[]
}

/** One content producer per execution: either SDK chunks or an Agent owner. */
export type AiStreamSource = { kind: 'chunks'; stream: ReadableStream<UIMessageChunk> } | AgentMessageStreamSource

export interface StreamListener {
  /** A durable caller (scheduled job) publishes its own final result. */
  readonly ownsTaskResult?: boolean
  readonly windowId?: string
  /** Stable id used for dedup, detach-by-match, and logging. */
  readonly id: string
  /** Orders terminal persistence before notifications and cleanup work after them. */
  readonly terminalPhase?: 'persistence' | 'cleanup'

  onChunk(
    chunk: UIMessageChunk,
    sourceModelId?: ExecutionId,
    anchorMessageId?: string,
    attemptId?: number,
    sequence?: number
  ): void
  readonly content?: {
    readonly snapshot: (message: CherryUIMessage, source: AiStreamSource['kind']) => void
    readonly part: (change: AgentPartChange) => void
  }
  onApprovalResolved?(approvalId: string, toolCallId: string, approved: boolean): void
  onDone(result: StreamDoneResult): void | Promise<void>
  onPaused(result: StreamPausedResult): void | Promise<void>
  /** The original exception is available only to in-process prompt listeners. */
  onError(result: StreamErrorResult, originalError?: unknown): void | Promise<void>
  /** Returning `false` removes the listener immediately. */
  isAlive(): boolean
}

// ── StreamExecution ─────────────────────────────────────────────────

export interface CompactionAnchor {
  id: string
  data: CompactionAnchorData
}

/**
 * One model's execution within an ActiveStream. Single-model topics have
 * one entry; multi-model selections have N entries
 * running independently against the same listeners and siblingsGroupId.
 */
export interface StreamExecution {
  readMessage?: () => CherryUIMessage
  providerExchangeAttempt?: ProviderExchangeAttempt
  nativeTurnId?: string
  /** Stable user-task identity across retries and tool-approval continuations. */
  taskIds?: readonly string[]
  /** Agent input identity survives a queued turn receiving a new execution attempt. */
  userMessageId?: string
  /** Format: "providerId::modelId". */
  modelId: ExecutionId
  /** Unique identity for this run, even when modelId and anchorMessageId are reused by retry. Monotonic within the Main-process lifetime; newer attempts have larger values. */
  attemptId: number
  /** Placeholder id for fresh/regenerate, anchor id for tool-approval continue. Undefined for temporary topics. */
  anchorMessageId?: string
  /** Renderer readers must start from an empty anchor instead of cached persisted parts. */
  seedFromEmpty?: boolean
  /** The anchor message a tool-approval continue resumes; the terminal message until a chunk arrives. */
  resumedMessage?: CherryUIMessage
  /** Independent abort — multi-model executions don't share. */
  abortController: AbortController
  status: 'streaming' | 'done' | 'error' | 'aborted'
  /** Per-execution history ring; delta entries are capped by `maxDeltaBytes`. Ordinary overflow drops oldest and bumps `droppedChunks`; eviction pauses while an approval is pending. */
  buffer: StreamChunkPayload[]
  sequence: number
  droppedChunks: number
  /** Latest authoritative message view. Undefined until the first snapshot lands. */
  sourceKind?: AiStreamSource['kind']
  finalMessage?: CherryUIMessage
  persistence?: TerminalOutcome['persistence']
  /**
   * Compaction anchors emitted during this turn, newest last.
   *
   * They cannot ride the accumulator: `pipeStreamLoop` TEES the provider stream
   * (one branch broadcasts, one accumulates), and the sink injects into the
   * broadcast branch only — so an anchor reaches the renderer live but never
   * reaches `finalMessage`, and the marker vanishes on reload. Collected here
   * and merged into the accumulated snapshot before persistence.
   */
  compactionAnchors?: Array<CompactionAnchor & { insertIndex: number }>
  /** Tool outputs too large to send, by toolCallId. Serves `ai.tool.get_result` until persisted. */
  deferredOutputs?: Map<string, unknown>
  acceptedToolResults?: AcceptedToolResults
  /** Tool-call ids still awaiting human approval, keyed so a sibling tool's output clears only its
   *  own. Non-empty ⇒ the topic surfaces `awaiting-approval`; drives the `topic.stream.statuses` cache. */
  pendingApprovalToolCallIds?: Set<string>
  /** Rearms the finite stream idle timeout when the last pending approval clears. */
  rearmIdle?: () => void
  resolvedToolApprovals?: Map<string, boolean>
  approvalTiming?: MessageRuntimeTiming
  /** Approval ids already published during this execution. */
  publishedApprovalIds?: Set<string>
  error?: SerializedError
  siblingsGroupId?: number
  /** Resolves when the execution loop terminates. Awaited by `onStop` for graceful shutdown. */
  loopPromise: Promise<void>
  timings: TransportTimings
  runtimeTiming: MessageRuntimeTimingCollector
  /** OTel root span set as active context around `runExecutionLoop`. */
  rootSpan?: Span
}

// ── ActiveStream ────────────────────────────────────────────────────

export interface ConversationUnsuccessfulEvent {
  topicId: string
  resultId: string
  messageId?: string
  status: 'failed' | 'interrupted' | 'cancelled'
  finishedAt: number
  durationMs: number
  errorSummary?: string
}

export interface ConversationCompletedEvent {
  completedTaskCount?: number
  responseText?: string
  topicId: string
  turnId: string
  completedAt: number
}

/**
 * Topic-level stream state, keyed by `topicId` in AiStreamManager. A topic
 * has at most one ActiveStream. Status transitions:
 *
 *   `send()` → 'pending' → first chunk → 'streaming'
 *   → all done → 'done' | any error (none streaming) → 'error' | all aborted → 'aborted'
 */
export interface ActiveAgentExecution {
  readonly sessionId: string
  readonly executionId: string
  readonly awaitingApproval: boolean
}

export interface ActiveStream {
  hasTaskResultOwner?: boolean
  completedTaskCount?: number
  completionFailed?: boolean
  terminalLifecyclePending?: boolean
  topicId: string
  /** Unique per stream lifecycle for renderer-side unread/seen tracking. */
  turnId: string
  /** Attempt-unique UUID across attempts and restarts, shared with remote execution identity. */
  readonly runId: string
  /** Key = `ExecutionId`. */
  executions: Map<ExecutionId, StreamExecution>
  /** Shared across all executions. Key = `listener.id`. */
  listeners: Map<string, StreamListener>
  status: TopicStreamStatus
  /**
   * Set synchronously by `abort()` / `pauseRuntimeTurn()` — the explicit
   * cancellation signal that survives `computeTopicStatus` folding a mixed
   * error/aborted (or done/aborted) sibling set back into `error` / `done`.
   * Broadcast as `abortRequested` on the topic status snapshot.
   */
  abortRequested?: boolean
  isMultiModel: boolean
  lifecycle: StreamLifecycle
  /** Snapshotted at admission so temporary/internal streams never emit a conversation completion. */
  isPersistentConversation: boolean

  /** Grace-period expiry (ms epoch); written by `lifecycle.cleanup` if it defers eviction. */
  expiresAt?: number
  /** Timer handle set by chat `lifecycle.cleanup` so `evictStream` can cancel. */
  cleanupTimer?: ReturnType<typeof setTimeout>
}

// ── Config ──────────────────────────────────────────────────────────

export interface AiStreamManagerConfig {
  /** How long a finished stream stays in memory for late reconnects. */
  readonly gracePeriodMs: number
  /** What to do when all subscribers disconnect mid-stream. */
  readonly backgroundMode: 'continue' | 'abort'
  /** Per-execution buffer cap; exceeding stops buffering, not streaming. */
  readonly maxBufferChunks: number
  /**
   * Maximum UTF-8 bytes in one buffered or replayed delta entry. Oversized
   * incoming deltas are split before ingestion, and attach-time compaction
   * observes the same ceiling.
   */
  readonly maxDeltaBytes: number
  /**
   * Fallback / test-override idle bound (ms) while a tool is awaiting human approval when
   * `chat.stream.approval_idle_timeout_minutes` is unavailable or explicitly overridden via constructor.
   */
  readonly approvalIdleTimeoutMs: number
}
