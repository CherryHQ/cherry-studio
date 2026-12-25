import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'

import { context as otelContext, type Span, SpanStatusCode, trace } from '@opentelemetry/api'
import { isToolUIPart, type UIMessageChunk } from 'ai'
import { omit } from 'es-toolkit'

import { application } from '@application'
import { cloneObservationValue } from '@cherrystudio/agent-runtime'
import type { TokenUsageSource } from '@cherrystudio/analytics-client'
import { loggerService } from '@logger'
import { CHAT_STREAM_IDLE_TIMEOUT_MS } from '@main/ai/constants'
import { logAiFailure } from '@main/ai/errorReporting'
import { AcceptedToolResults } from '@main/ai/messages/AcceptedToolResults'
import { ProjectionSubscriptions } from '@main/ai/messages/ProjectionSubscriptions'
import { classifyAiSdkFailure } from '@main/ai/runtime/aiSdk'
import { chatErrorContext } from '@main/ai/utils/chatErrorContext'
import { serializeError } from '@main/ai/utils/serializeError'
import {
  BaseService,
  DependsOn,
  type Disposable,
  Emitter,
  type Event,
  Injectable,
  Phase,
  ServicePhase
} from '@main/core/lifecycle'
import { agentSessionMessageService } from '@main/data/services/AgentSessionMessageService'
import type { SourceSnapshot } from '@main/data/services/AiUsageRecordService'
import { messageService } from '@main/data/services/MessageService'
import { topicNamingService } from '@main/services/TopicNamingService'
import { isAbortError } from '@main/utils/error'
import { projectAgentNonTextPart } from '@main/utils/messageOutputProjection'
import { StreamIdleTimeoutError, withIdleTimeout } from '@main/utils/withIdleTimeout'
import {
  buildAgentSessionTopicId,
  extractAgentContextId,
  extractAgentSessionId,
  isAgentSessionTopic
} from '@shared/ai/agentSessionTopic'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import type { ExecutionId } from '@shared/ai/executionIdentity'
import type { MessageProjectionUpdate, MessageProjectionView } from '@shared/ai/messageProjection'
import { getSafeProviderErrorMessage } from '@shared/ai/providerError'
import type {
  ActiveExecution,
  AiStreamAttachRequest,
  AiStreamAttachResponse,
  AiStreamDetachRequest,
  AiStreamOpenResponse
} from '@shared/ai/transport'
import { aiStreamAdmissionReasons, isDeferredToolOutput, toolResultValue } from '@shared/ai/transport'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { CherryMessagePart } from '@shared/data/types/message'
import type { MessageRuntimeSpan, MessageRuntimeTiming } from '@shared/data/types/message'
import type { ServiceTierSelection, UniqueModelId } from '@shared/data/types/model'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'
import type { SerializedError } from '@shared/types/error'
import { KeyedMutex } from '@shared/utils/async'
import { extractProviderRequestStatus } from '@shared/utils/errorCategory'

import type { AiRequestOptions, AsInProcess } from '../AiService'
import {
  applyTurnOutputAttributes,
  beginProviderExchangeAttempt,
  findProviderExchangeAttempt,
  finishProviderExchangeAttempt,
  parkProviderExchangeAttempt,
  withProviderExchangeAttempt
} from '../observability'
import type {
  AiStreamRequest,
  ApprovalRequestedEvent,
  CallOverrides,
  ContextOwner,
  InProcessUsageContext
} from '../types'
import { AiStreamAdmissionError, type LiveExecutionChangeAdmission, type LiveExecutionChangeIntent } from './admission'
import { buildCompactReplay, mergeDeltaPayload, splitDeltaPayload } from './buildCompactReplay'
import { dispatchStreamRequest, type MainDispatchRequest } from './context/dispatch'
import { createChatStreamLifecycle } from './lifecycle/ChatStreamLifecycle'
import { promptStreamLifecycle } from './lifecycle/PromptStreamLifecycle'
import type { StreamLifecycle } from './lifecycle/StreamLifecycle'
import { TerminalPersistenceError } from './listeners/PersistenceListener'
import { isRendererListener, WebContentsListener } from './listeners/WebContentsListener'
import { MessageRuntimeTimingCollector } from './MessageRuntimeTimingCollector'
import { finalizeInterruptedParts } from './persistence/PersistenceBackend'
import { materializeAgentMessage, pipeMessageStream } from './pipeMessageStream'
import { pipeStreamLoop } from './pipeStreamLoop'
import { projectStreamChunkPayloadForRenderer, projectStreamMessageForRenderer } from './rendererPayload'
import { TopicMessageProjection } from './TopicMessageProjection'
import type { AiStreamSource } from './types'
import type {
  ActiveStream,
  AiStreamManagerConfig,
  CherryUIMessage,
  ConversationCompletedEvent,
  ConversationUnsuccessfulEvent,
  StreamChunkPayload,
  StreamDoneResult,
  StreamErrorResult,
  CompactionAnchor,
  StreamExecution,
  StreamListener,
  StreamPausedResult,
  TransportTimings
} from './types'
import { withReasoningTimingMetadata } from './withReasoningTimingMetadata'

function hasToolOutcome(part: CherryUIMessage['parts'][number]) {
  return (
    isToolUIPart(part) &&
    (part.state === 'output-denied' || part.state === 'output-error' || part.state === 'output-available')
  )
}

function withResolvedApprovals(message: CherryUIMessage, exec: StreamExecution): CherryUIMessage {
  if (!exec.resolvedToolApprovals?.size) return message
  return {
    ...message,
    ...(exec.approvalTiming &&
      message.metadata?.stats?.runtimeTiming?.completedAt === undefined && {
        metadata: {
          ...message.metadata,
          stats: { ...message.metadata?.stats, runtimeTiming: exec.approvalTiming }
        }
      }),
    parts: message.parts.map((part) => {
      if (!isToolUIPart(part) || !part.approval) return part
      const approved = exec.resolvedToolApprovals?.get(part.approval.id)
      if (approved === false) {
        return {
          ...part,
          state: 'output-denied',
          output: undefined,
          errorText: undefined,
          approval: { ...part.approval, approved: false as const }
        }
      }
      if (!approved) return part
      if (part.state === 'output-available' || part.state === 'output-error') {
        return { ...part, approval: { ...part.approval, approved } }
      }
      // The SDK can retain the approval ID when a tool repeats its input.
      if (part.state === 'approval-requested' || part.state.startsWith('input-')) {
        return {
          ...part,
          state: 'approval-responded',
          output: undefined,
          errorText: undefined,
          approval: { ...part.approval, approved }
        }
      }
      return part
    })
  }
}

const logger = loggerService.withContext('AiStreamManager')
type ManagedAiStreamRequest = AiStreamRequest & {
  requestOptions?: AsInProcess<AiStreamRequest>['requestOptions']
  taskIds?: readonly string[]
  usageContext?: InProcessUsageContext
  tokenUsageSource?: TokenUsageSource
  resolvedModel?: AsInProcess<AiStreamRequest>['resolvedModel']
}

// Renderer→main stream requests (open/attach/detach/abort) are validated by the IpcApi
// router against `aiRequestSchemas` (src/shared/ipc/schemas/ai.ts) before reaching the
// handlers in `src/main/ipc/handlers/ai.ts`, which delegate to the public methods below.

/**
 * Finalize the turn's `ai.turn` span: write the turn-boundary output (final answer + tool
 * count, translation delegated to the obs module), set status, end. Idempotent — subsequent
 * calls no-op because `exec.rootSpan` is cleared.
 */
function endRootSpan(exec: StreamExecution, outcome: 'ok' | 'aborted' | 'error', error?: SerializedError): void {
  const span = exec.rootSpan
  if (!span) return
  exec.rootSpan = undefined
  try {
    if (exec.finalMessage) applyTurnOutputAttributes(span, exec.finalMessage)
    if (outcome === 'ok') {
      span.setStatus({ code: SpanStatusCode.OK })
    } else if (outcome === 'aborted') {
      span.setStatus({ code: SpanStatusCode.ERROR, message: 'aborted' })
    } else {
      const message = error?.message ?? 'stream execution errored'
      span.setStatus({ code: SpanStatusCode.ERROR, message })
      if (error) span.recordException({ name: error.name ?? 'StreamError', message })
    }
    span.end()
  } catch (err) {
    logger.warn('Failed to end root span', err as Error)
  }
}

/** A single model's request inside a `send()` call. */
export interface SendModelSpec {
  compactionAnchors?: readonly CompactionAnchor[]
  modelId: ExecutionId
  request: ManagedAiStreamRequest
  runtimeTimingSeed?: MessageRuntimeTiming
  seedFromEmpty?: boolean
  rootSpan?: Span
  abortController?: AbortController
}

type LiveExecutionChange =
  | { mode: 'replace'; parentAnchorId: string; siblingsGroupId?: number }
  | { mode: 'append'; groupAnchorMessageId: string; parentAnchorId: string; siblingsGroupId: number }

export interface SendInput {
  topicId: string
  resumeApproval?: boolean
  /** `models.length > 1` → multi-model topic. */
  models: ReadonlyArray<SendModelSpec>
  /** Upserted by id. */
  listeners: StreamListener[]
  siblingsGroupId?: number
  /** Replace or append one execution in the current live reply group. */
  liveExecutionChange?: LiveExecutionChange
  /** Defaults to chat lifecycle. `streamPrompt` passes `promptStreamLifecycle`. */
  lifecycle?: StreamLifecycle
  /** Admission-time snapshot; temporary/internal streams omit it. */
  isPersistentConversation?: boolean
}

export interface SendResult {
  /** `started` = freshly launched executions; `injected` = listeners attached to a running stream. */
  mode: 'started' | 'injected'
  /** Runtime identities launched by this call or currently streaming when it attached. */
  activeExecutions: ActiveExecution[]
}

export interface StartRuntimeTurnInput {
  taskIds?: readonly string[]
  topicId: string
  modelId: ExecutionId
  request: ManagedAiStreamRequest
  runtimeTimingSeed?: MessageRuntimeTiming
  listeners: StreamListener[]
  rootSpan?: Span
  abortController?: AbortController
}

// ── Inspection snapshots ────────────────────────────────────────────
// Read-only snapshots so diagnostics/tests can query state without
// poking `activeStreams`.

export interface ExecutionSnapshot {
  readonly modelId: ExecutionId
  readonly attemptId: number
  readonly anchorMessageId?: string
  readonly seedFromEmpty?: boolean
  readonly status: StreamExecution['status']
  /** Observer-only — execution's own `AbortController.signal`. */
  readonly abortSignal: AbortSignal
  readonly bufferedChunkCount: number
  readonly droppedChunks: number
  readonly siblingsGroupId?: number
  readonly finalMessage?: CherryUIMessage
  readonly timings: TransportTimings
}

export interface TopicSnapshot {
  readonly topicId: string
  readonly status: ActiveStream['status']
  readonly isMultiModel: boolean
  readonly listenerIds: readonly string[]
  readonly executions: readonly ExecutionSnapshot[]
}

const DEFAULT_CONFIG: AiStreamManagerConfig = {
  gracePeriodMs: 30_000,
  backgroundMode: 'continue',
  maxBufferChunks: 10_000,
  maxDeltaBytes: 16_384,
  // Generous (2 h) but bounded: a human can deliberate, yet a renderer that never responds (window
  // closed/crashed) can't leave the stream + subprocess hanging until app quit.
  approvalIdleTimeoutMs: 2 * 60 * 60 * 1000
}

/** `pending` covers the pre-first-chunk window — don't compare against `'streaming'` alone. */
function isLiveStatus(status: ActiveStream['status']): boolean {
  return status === 'pending' || status === 'streaming'
}

function isPersistedReplyGroupAnchor(
  messageId: string,
  topicId: string,
  parentAnchorId: string,
  siblingsGroupId?: number
): boolean {
  try {
    const message = messageService.getById(messageId)
    return (
      message.role === 'assistant' &&
      message.topicId === topicId &&
      message.parentId === parentAnchorId &&
      (siblingsGroupId === undefined || message.siblingsGroupId === siblingsGroupId)
    )
  } catch (error) {
    if (isDataApiNotFoundError(error)) return false
    throw error
  }
}

function toActiveExecution(exec: StreamExecution): ActiveExecution {
  return {
    executionId: exec.modelId,
    attemptId: exec.attemptId,
    anchorMessageId: exec.anchorMessageId,
    ...(exec.seedFromEmpty ? { seedFromEmpty: true } : {})
  }
}

function errorFromStreamChunk(errorText: string): SerializedError {
  // The AI SDK `error` chunk carries only `error.message`; recover an explicit HTTP status marker
  // from that text so a provider's 400 is not relabeled as a stream interruption (#25617).
  const statusCode = extractProviderRequestStatus(errorText)
  return {
    name: 'StreamError',
    message: getSafeProviderErrorMessage({ message: errorText }),
    stack: null,
    streamStage: 'response-stream',
    ...(statusCode !== undefined ? { statusCode } : {})
  }
}

function findBufferedToolInput(exec: StreamExecution, toolCallId: string): UIMessageChunk | undefined {
  for (let index = exec.buffer.length - 1; index >= 0; index--) {
    const chunk = exec.buffer[index].chunk
    if (chunk.type === 'tool-input-available' && chunk.toolCallId === toolCallId) return chunk
  }
  return undefined
}

/** The AI SDK `error` chunk carries only `error.message`, so rebuilding from it drops the
 *  `statusCode`/`responseBody` that classification and the error block need. Prefer the
 *  thrown error whenever it still carries them. */
function hasHttpMetadata(error: SerializedError): boolean {
  return error.statusCode != null || error.responseBody != null
}

/**
 * Merge this turn's compaction anchors at their original positions.
 *
 * The accumulator only sees provider chunks, and anchors are injected into the
 * broadcast branch of the tee — so without this they render live and then
 * disappear on reload. Matched by id so repeated snapshots (and a fold's
 * `compacting` → `done` transition) update in place instead of duplicating.
 * `data-*` parts never reach the model, so adding them cannot perturb the
 * prompt bytes the provider caches.
 *
 * A fold that settled as `skipped` changed nothing, so it leaves no timeline
 * marker: its anchor is dropped here (along with any `compacting` snapshot
 * already recorded under the same id) instead of persisting a part the UI
 * renders as nothing.
 */
function withCompactionAnchors(message: CherryUIMessage, exec: StreamExecution): CherryUIMessage {
  const anchors = exec.compactionAnchors
  if (!anchors?.length) return message
  const parts = [...message.parts]
  const partIds = message.partIds?.slice()
  for (const anchor of anchors) {
    // Narrow on `type` before reading `id` — only data parts carry one.
    const at = parts.findIndex((p) => p.type === 'data-compaction-anchor' && p.id === anchor.id)
    if (anchor.data.status === 'skipped') {
      if (at >= 0) {
        parts.splice(at, 1)
        partIds?.splice(at, 1)
      }
      continue
    }
    const part: CherryMessagePart = { type: 'data-compaction-anchor', id: anchor.id, data: anchor.data }
    if (at >= 0) parts[at] = part
    else {
      // Positions count provider parts only. Earlier anchors at the same boundary stay first.
      let remaining = anchor.insertIndex
      const next = parts.findIndex((p) => p.type !== 'data-compaction-anchor' && remaining-- === 0)
      const index = next < 0 ? parts.length : next
      parts.splice(index, 0, part)
      partIds?.splice(index, 0, '')
    }
  }
  return { ...message, parts, partIds }
}

function ensureTerminalFinalMessage(exec: StreamExecution): CherryUIMessage {
  const finalMessage: CherryUIMessage = exec.finalMessage ?? {
    id: exec.anchorMessageId ?? randomUUID(),
    role: 'assistant',
    parts: []
  }
  exec.finalMessage = withCompactionAnchors(finalMessage, exec)
  return exec.finalMessage
}

function projectInitialAnchors(projection: TopicMessageProjection, exec: StreamExecution) {
  if (exec.compactionAnchors?.length)
    projection.accumulate(exec.modelId, exec.attemptId, ensureTerminalFinalMessage(exec))
}

function toolNameFromApprovalChunk(chunk: UIMessageChunk): string | undefined {
  const metadata = (chunk as { providerMetadata?: { cherry?: { toolName?: unknown } } }).providerMetadata
  return typeof metadata?.cherry?.toolName === 'string' ? metadata.cherry.toolName : undefined
}

/**
 * Sentinel subscriber for a main-initiated turn with no live renderer (e.g. a steer continuation
 * whose window closed mid-stream). `isAlive: false` so it's scrubbed on the first dispatch; the
 * turn still runs in the background and a window re-attaches via the status cache.
 */
const nullStreamListener: StreamListener = {
  id: 'null',
  onChunk: () => {},
  onDone: () => {},
  onPaused: () => {},
  onError: () => {},
  isAlive: () => false
}

/**
 * Active-stream registry. See `docs/dev/references/ai/stream-manager.md`.
 *
 * DO NOT add `@DependsOn(['AiService'])` here — `runExecutionLoop` does
 * `application.get('AiService')` as a runtime back-edge, which is safe
 * because every `send()` caller routes through AiService first. Closing
 * the cycle at init time is unresolvable.
 */
@Injectable('AiStreamManager')
@ServicePhase(Phase.WhenReady)
@DependsOn(['RuntimeActivityService'])
export class AiStreamManager extends BaseService {
  private readonly _onApprovalRequested = new Emitter<ApprovalRequestedEvent>()
  public readonly onApprovalRequested: Event<ApprovalRequestedEvent> = this._onApprovalRequested.event
  private readonly _onConversationCompleted = new Emitter<ConversationCompletedEvent>()
  public readonly onConversationCompleted: Event<ConversationCompletedEvent> = this._onConversationCompleted.event
  private readonly _onConversationUnsuccessful = new Emitter<ConversationUnsuccessfulEvent>()
  public readonly onConversationUnsuccessful = this._onConversationUnsuccessful.event
  private readonly activeStreams = new Map<string, ActiveStream>()
  private readonly completedBatchTasks = new Map<string, Set<string>>()
  private readonly failedCompletionAttempts = new Map<string, Set<number>>()
  private readonly projections = new Map<string, TopicMessageProjection>()
  private readonly projectionSubscriptions = new ProjectionSubscriptions()

  private topicProjection(topicId: string): TopicMessageProjection {
    let projection = this.projections.get(topicId)
    if (!projection) {
      projection = new TopicMessageProjection(topicId, (message) => {
        const stream = this.activeStreams.get(topicId)
        const exec =
          stream &&
          [...stream.executions.values()].find(
            (item) => item.anchorMessageId === message.id || item.finalMessage?.id === message.id
          )
        if (!exec) return cloneObservationValue(projectStreamMessageForRenderer(topicId, message))
        const accepted = (exec.acceptedToolResults ??= new AcceptedToolResults(topicId))
        const parts = message.parts.map((part, index) => {
          if (isToolUIPart(part) && part.state === 'output-available') {
            const partId = message.partIds?.[index]
            return accepted.project(
              message.id,
              part,
              () => {
                this.projections
                  .get(topicId)
                  ?.invalidateToolResults([
                    { topicId, messageId: message.id, toolCallId: part.toolCallId, ...(partId && { partId }) }
                  ])
              },
              partId
            )
          }
          return cloneObservationValue(part)
        })
        return { ...cloneObservationValue({ ...message, parts: [] }), parts }
      })
      this.projections.set(topicId, projection)
    }
    return projection
  }

  async dispatchCommand(request: MainDispatchRequest): Promise<AiStreamOpenResponse> {
    try {
      return await this.dispatch(this.topicProjection(request.topicId), request)
    } finally {
      this.releaseProjection(request.topicId)
    }
  }

  attachProjection(
    sender: Electron.WebContents,
    topicId: string,
    subscriptionId: string,
    send: (update: MessageProjectionUpdate) => void
  ): Promise<MessageProjectionView | null> {
    return this.projectionSubscriptions.attach(
      sender,
      subscriptionId,
      () => {
        const projection = this.topicProjection(topicId)
        return {
          snapshot: () => projection.snapshot(),
          subscribe: (listener) => {
            const stop = projection.subscribe(listener)
            return () => {
              stop()
              this.releaseProjection(topicId)
            }
          }
        }
      },
      send
    )
  }

  detachProjection(sender: Electron.WebContents, subscriptionId: string): void {
    this.projectionSubscriptions.detach(sender, subscriptionId)
  }

  private releaseProjection(topicId: string): void {
    const projection = this.projections.get(topicId)
    if (this.activeStreams.has(topicId) || projection?.observed) return
    projection?.dispose()
    this.projections.delete(topicId)
  }
  /** Serialises `prepareDispatch → send` per topic so concurrent `ai.stream.open` requests can't race
   *  the `hasLiveStream` snapshot and orphan a PENDING placeholder row. */
  private readonly dispatchLock = new KeyedMutex()
  private readonly pendingStops = new Map<string, { count: number; stoppedTurnIds: Set<string> }>()
  private readonly config: AiStreamManagerConfig
  private nextStreamTurnSequence = 0
  private nextExecutionAttemptSequence = 0
  /** Per-topic FIFO of steer user-message ids persisted while a turn was live. Chat's analogue of
   *  the agent runtime's `pendingTurns`; drained one continuation turn at a time. */
  private readonly pendingSteers = new Map<
    string,
    Array<{
      userMessageId: string
      reasoningEffort?: ReasoningEffortOption
      serviceTier?: ServiceTierSelection
      fastMode: boolean
    }>
  >()
  /** Topics whose steer continuation is mid-launch — dedups `scheduleNextChatTurn`, mirroring the
   *  agent runtime's explicit launch state. */
  private readonly startingNextChatTopicIds = new Set<string>()
  /** Write-quiesce holds (backup restore). Quiesced ⇔ non-empty. Distinct from the BaseService
   *  lifecycle pause — this never touches service state. See `pause()`. */
  private readonly pauseHolds = new Set<symbol>()
  /** Gate-admitted dispatches still inside `prepareDispatch → send`. Registered before the
   *  first async admission gap can yield to pause/drain, then removed after stream handoff. */
  private readonly inFlightDispatches = new Map<Promise<AiStreamOpenResponse>, string>()
  private readonly heldPublications = new Map<
    string,
    {
      streamTurnId: string
      stream: ActiveStream
      result?: StreamDoneResult | StreamPausedResult | StreamErrorResult
      settlement?: Promise<void>
    }
  >()

  private readonly heldDispatchContext = new AsyncLocalStorage<{ topicId: string; active: boolean }>()
  private readonly persistenceDispatchContext = new AsyncLocalStorage<{
    stream: ActiveStream
    result: StreamDoneResult | StreamPausedResult | StreamErrorResult
    holdTopicNotification: boolean
  }>()

  private readonly topicTerminalListeners = new WeakMap<ActiveStream, WeakSet<StreamListener>>()
  private readonly executionTerminalListeners = new WeakMap<ActiveStream, WeakMap<StreamListener, Set<number>>>()

  /** Terminal persistence listeners currently writing by topic. Unlike `hasLiveStream`, this remains
   *  true after terminal status is published and clears before runtime/renderer terminal listeners run. */
  private readonly terminalPersistenceCounts = new Map<string, number>()
  /** Terminal dispatches still running by topic (counted, so multi-model siblings settle together).
   *  Admission waits on it so a follow-up cannot evict a stream before its terminal lifecycle ran. */
  private readonly terminalDispatchInFlight = new Map<
    string,
    { pending: number; settled: Promise<void>; release: () => void }
  >()
  /** Steer continuations suppressed by the write-quiesce gate; the last hold's disposal re-kicks
   *  them (mirrors JobManager's suppressed-fires sets). */
  private readonly suppressedChatContinuationTopicIds = new Set<string>()
  /** In-flight steer-continuation launches (registered synchronously in `scheduleNextChatTurn`),
   *  part of `drainInFlight`'s wait-set — a launch admitted before a pause must be awaited. */
  private readonly inFlightChatContinuations = new Map<string, Promise<void>>()
  /** Shutdown wins over pause-release compensation (same posture as JobManager). */
  private isShuttingDown = false
  /** Constructed once and reused — `dispatchStreamRequest` passes it through `send()`. */
  readonly chatLifecycle: StreamLifecycle

  /**
   * Resolves once `reconcileStalePendingMessages` has run. `dispatch` awaits it before
   * writing any fresh PENDING placeholder, so a stream that opens during boot can't have
   * its placeholder wrongly marked errored by the still-pending crash-orphan reconcile.
   * The old `Ai_Stream_Open` handler enforced this by registering *after* reconcile in
   * `onInit`; the IpcApi handler registers earlier (IpcApiService, BeforeReady), so the
   * ordering guarantee moves onto this gate.
   */
  private markReconciled!: () => void
  private readonly reconciled = new Promise<void>((resolve) => {
    this.markReconciled = resolve
  })

  constructor(config: Partial<AiStreamManagerConfig> = {}) {
    super()
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.chatLifecycle = createChatStreamLifecycle(this.config.gracePeriodMs, (event) =>
      this._onConversationCompleted.fire(event)
    )
  }

  protected async onInit(): Promise<void> {
    // Resolve crash-orphaned PENDING rows before any new stream can be opened — at boot the
    // in-memory registry is empty, so every still-`pending` assistant row is stale.
    this.reconcileStalePendingMessages()
    this.markReconciled()
    logger.info('AiStreamManager initialized')
  }

  /**
   * Single locked dispatch entry point for chat streams. Both `ai.stream.open`
   * and the tool-approval continue path (`AiService.respondToolApproval`)
   * route through here so the per-topic `dispatchLock` serialises every dispatch
   * on a topic — not just opens. `prepareDispatch` is async and writes a PENDING
   * placeholder off a `hasLiveStream` snapshot; without one lock covering both
   * entry points, a concurrent open and approval-continue on the same topic could
   * both see "no live stream" and orphan a row.
   */
  async dispatch(subscriber: StreamListener, req: MainDispatchRequest): Promise<AiStreamOpenResponse> {
    // Gate on the boot reconcile so a placeholder written here is never clobbered by it.
    // No-op after boot (resolved promise); the only caller it can actually block is a
    // stream opened in the boot window before reconcile finished.
    await this.reconciled
    return this.withDispatchLock(req.topicId, async () => {
      // A renderer submit can land while the previous turn's terminal dispatch is still running;
      // admitting now would evict that stream before its terminal lifecycle ran (see startAgentSessionRun).
      await this.whenTerminalDispatchSettled(req.topicId)

      // Write-quiesce admission gate, re-checked under the lock so a pause landing while this
      // dispatch waited on the mutex still rejects it — the gate must sit before `prepareDispatch`
      // writes the user/pending-assistant rows. `steer-continuation` is exempt: it only originates
      // from `startNextChatTurn`, which is itself gated; the exemption covers the microtask race
      // where a pause lands between that gate and this one, and the grandfathered launch is
      // awaited by `drainInFlight` via `inFlightChatContinuations`.
      if (this.isWriteQuiesced && req.trigger !== 'steer-continuation') {
        return {
          mode: 'blocked' as const,
          reason: 'paused' as const
        }
      }
      const admission = dispatchStreamRequest(this, subscriber, req)
      this.inFlightDispatches.set(admission, req.topicId)
      try {
        return await admission
      } finally {
        this.inFlightDispatches.delete(admission)
      }
    })
  }

  /**
   * Run `fn` under the per-topic dispatch lock. The sole accessor of `dispatchLock`,
   * so every dispatch entry point serialises through one place: `dispatch()` (the chat
   * `ai.stream.open` + approval-continue paths) and `startAgentSessionRun` (scheduler /
   * channel-inbound agent-session runs), which can't use `dispatch()` because it carries
   * extra listeners. Holding the same per-topic lock around their `hasLiveStream →
   * prepareDispatch → send` window stops two runs on one topic from both seeing "no live
   * stream" and orphaning a PENDING placeholder.
   */
  withDispatchLock<T>(topicId: string, fn: () => Promise<T>): Promise<T> {
    return this.dispatchLock.runExclusive(topicId, fn)
  }

  // ── Write quiesce (backup restore) ───────────────────────────────
  // Contract shared with JobManager / AgentSessionRuntimeService / ChannelManager
  // (issues #16849/#16850): pause() gates new-turn ADMISSION (before prepareDispatch
  // writes rows) so a restore snapshot sees no new `agent_session_message`/`message`
  // writes; drainInFlight() awaits everything already writing. Prompt streams
  // (translate / API gateway / topic naming) carry no persistence listener and are
  // neither gated nor drained. `AiService.embedMany` never routes through this
  // manager, so embeddings stay available while quiesced.

  /** True while any write-quiesce hold is live. Public because `startAgentSessionRun` gates on it. */
  get isWriteQuiesced(): boolean {
    return this.pauseHolds.size > 0
  }

  /**
   * Pause new-turn admission: `dispatch()` returns `{mode:'blocked', reason:'paused'}` and
   * `startAgentSessionRun` throws while any hold is live; queued steer continuations are
   * suppressed (not consumed). In-flight streams keep running until drained. There is
   * deliberately NO resume(): dispose your own hold; the last disposal re-kicks suppressed
   * continuations. A dropped hold fails closed (paused until relaunch).
   */
  pause(reason?: string): Disposable {
    const token = Symbol(reason ?? 'ai-stream-manager-pause')
    this.pauseHolds.add(token)
    logger.info('AiStreamManager paused', { reason: reason ?? null, holds: this.pauseHolds.size })
    return {
      dispose: () => {
        if (!this.pauseHolds.delete(token)) return
        logger.info('AiStreamManager pause hold released', { reason: reason ?? null, holds: this.pauseHolds.size })
        if (this.pauseHolds.size > 0) return
        // Shutdown wins: onStop owns the teardown; a compensation kick would only race it.
        if (this.isShuttingDown) return
        this.runReleaseCompensation()
      }
    }
  }

  /**
   * Await in-flight persistence-bearing work, bounded by timeoutMs. Never rejects; stragglers
   * are NOT aborted (the restore orchestrator decides — aborting would settle terminal rows
   * into the snapshot). Wait-set: gate-admitted dispatches until they hand off to the stream
   * registry, live executions of streams that carry a `persistence:*` listener, in-flight
   * steer-continuation launches, and the detached topic/session naming writes
   * (`TopicNamingService.inFlightWrites()` — spawned `void` from PersistenceListener, so a
   * stream's loopPromise settles before they land). The set can GROW one step while draining
   * (an admitted dispatch opens a stream, a settling loop spawns a naming write, or a
   * grandfathered continuation opens a stream), so the drain is a fixed point over promise
   * identities rather than one snapshot.
   *
   * PRECONDITION: hold a live pause() hold — without one the verdict is a point-in-time
   * snapshot (warned, not thrown).
   */
  async drainInFlight(opts: { timeoutMs: number }): Promise<{ stragglerIds: string[] }> {
    if (!this.isWriteQuiesced) {
      logger.warn('drainInFlight called without an active pause hold — the verdict is a point-in-time snapshot')
    }

    const seen = new WeakSet<Promise<unknown>>()
    const pending = new Map<Promise<unknown>, string>()
    const collect = (): void => {
      for (const [promise, id] of this.drainWaitSet()) {
        if (seen.has(promise)) continue
        seen.add(promise)
        pending.set(promise, id)
        // Single-hop removal: registered before allSettled attaches its handlers, so by the
        // time an allSettled round resolves every settled promise has left `pending`.
        const remove = () => pending.delete(promise)
        promise.then(remove, remove)
      }
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), opts.timeoutMs)
    })
    try {
      for (;;) {
        collect()
        if (pending.size === 0) return { stragglerIds: [] }
        const winner = await Promise.race([
          Promise.allSettled([...pending.keys()]).then(() => 'done' as const),
          timeout
        ])
        if (winner === 'timeout') {
          const stragglerIds = [...new Set(pending.values())]
          logger.warn('drainInFlight timed out with unsettled work', { timeoutMs: opts.timeoutMs, stragglerIds })
          return { stragglerIds }
        }
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
    }
  }

  /** Advisory pre-flight enumeration for the restore orchestrator. Read-only, in-memory. */
  listActiveWork(): Array<{ id: string; summary: string }> {
    const work: Array<{ id: string; summary: string }> = []
    for (const [topicId, stream] of this.activeStreams) {
      if (!isLiveStatus(stream.status)) continue
      work.push({ id: topicId, summary: `stream:${stream.status} execs=${stream.executions.size}` })
    }
    for (const topicId of new Set(this.inFlightDispatches.values())) {
      work.push({ id: `dispatch:${topicId}`, summary: 'stream dispatch admitting' })
    }
    for (const topicId of this.inFlightChatContinuations.keys()) {
      work.push({ id: `chat-continuation:${topicId}`, summary: 'steer continuation launching' })
    }
    return work
  }

  private drainWaitSet(): Array<[Promise<unknown>, string]> {
    const entries: Array<[Promise<unknown>, string]> = []
    for (const [topicId, stream] of this.activeStreams) {
      // Only streams that persist are waited on. That's listener-derived, not lifecycle-derived:
      // a chunks-only prompt stream (API gateway, orphan translate) is excluded, while a
      const persistent = [...stream.listeners.keys()].some((id) => id.startsWith('persistence:'))
      if (!persistent) continue
      for (const exec of stream.executions.values()) entries.push([exec.loopPromise, topicId])
    }
    for (const [admission, topicId] of this.inFlightDispatches) {
      entries.push([admission, `dispatch:${topicId}`])
    }
    for (const [topicId, launch] of this.inFlightChatContinuations) {
      entries.push([launch, `chat-continuation:${topicId}`])
    }
    for (const [key, write] of topicNamingService.inFlightWrites()) {
      entries.push([write, `naming:${key}`])
    }
    return entries
  }

  /** Last-hold release: re-kick suppressed steer continuations. The re-check guard skips
   *  WITHOUT draining the set, so a newer hold (or shutdown) inherits the debt. */
  private runReleaseCompensation(): void {
    if (this.isShuttingDown || this.isWriteQuiesced) return
    const suppressed = [...this.suppressedChatContinuationTopicIds]
    this.suppressedChatContinuationTopicIds.clear()
    for (const topicId of suppressed) this.scheduleNextChatTurn(topicId)
  }

  /**
   * Resolve assistant rows a prior main-process crash left stuck in `pending`. The streaming
   * loop persists a terminal status only when it settles; if the process died mid-stream the
   * row stays `pending` forever and the UI shows a frozen "thinking" bubble. Runs once at boot,
   * before the open handler is registered, so it can never race a freshly created placeholder.
   */
  private reconcileStalePendingMessages(): void {
    try {
      const staleIds = messageService.findPendingAssistantMessageIds()
      if (staleIds.length === 0) return
      logger.info('Reconciling crash-orphaned pending assistant messages', { count: staleIds.length })
      messageService.markMessagesError(staleIds)
    } catch (error) {
      logger.error('Failed to reconcile stale pending messages', { error })
    }
  }

  /**
   * Abort every active stream and await the execution-loop promises so
   * persistence completes before exit. Re-broadcasting `onPaused` from
   * here would double-dispatch against the loop's own terminal event and
   * cause append-only backends to write the assistant turn twice.
   */
  protected async onStop(): Promise<void> {
    this.isShuttingDown = true
    const activeTopics = [...this.activeStreams.entries()]
      .filter(([, s]) => isLiveStatus(s.status))
      .map(([topicId]) => topicId)

    if (activeTopics.length === 0) return
    logger.info('Stopping active streams on shutdown', { count: activeTopics.length })

    const loopPromises: Promise<void>[] = []
    for (const topicId of activeTopics) {
      const stream = this.activeStreams.get(topicId)
      if (!stream) continue
      for (const exec of stream.executions.values()) {
        loopPromises.push(exec.loopPromise)
      }
      this.abort(topicId, 'app-shutdown')
    }

    await Promise.allSettled(loopPromises)
  }

  protected onDestroy(): void {
    this.completedBatchTasks.clear()
    this.failedCompletionAttempts.clear()
    this.projectionSubscriptions.dispose()
    for (const projection of this.projections.values()) projection.dispose()
    this.projections.clear()
    this._onApprovalRequested.dispose()
    this._onConversationCompleted.dispose()
    this._onConversationUnsuccessful.dispose()
  }

  // ── Public: unified send ──────────────────────────────────────────

  admitLiveExecutionChange(topicId: string, intent: LiveExecutionChangeIntent): LiveExecutionChangeAdmission {
    const stream = this.activeStreams.get(topicId)
    const isLive = Boolean(stream && isLiveStatus(stream.status))

    if (intent.mode === 'start') {
      if (isLive && intent.modelCount > 0) {
        throw new AiStreamAdmissionError(aiStreamAdmissionReasons.TOPIC_BUSY)
      }
      return { mode: 'start-new' }
    }

    const targetMessageId = intent.mode === 'append' ? intent.targetMessageId : intent.anchorMessageId
    if (!isPersistedReplyGroupAnchor(targetMessageId, topicId, intent.parentAnchorId, intent.siblingsGroupId)) {
      throw new AiStreamAdmissionError(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)
    }
    if (!stream || !isLive) return { mode: 'start-new' }

    if (intent.mode === 'append') {
      if (stream.executions.has(intent.modelId)) {
        throw new AiStreamAdmissionError(aiStreamAdmissionReasons.MODEL_ALREADY_IN_LIVE_GROUP)
      }
      const groupExecution = [...stream.executions.values()].find((candidate) => {
        if (!candidate.anchorMessageId) return false
        if (intent.expectedGroupAnchorMessageId) {
          if (candidate.anchorMessageId !== intent.expectedGroupAnchorMessageId) return false
        } else if (intent.siblingsGroupId === undefined) {
          if (candidate.anchorMessageId !== intent.targetMessageId) return false
        } else if (candidate.siblingsGroupId !== intent.siblingsGroupId) {
          return false
        }
        return isPersistedReplyGroupAnchor(
          candidate.anchorMessageId,
          topicId,
          intent.parentAnchorId,
          intent.siblingsGroupId
        )
      })
      if (!groupExecution?.anchorMessageId) {
        throw new AiStreamAdmissionError(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)
      }
      return { mode: 'append-live', groupAnchorMessageId: groupExecution.anchorMessageId }
    }

    const execution = stream.executions.get(intent.modelId)
    if (!execution || execution.anchorMessageId !== intent.anchorMessageId) {
      const compatibleExecution = [...stream.executions.values()].find(
        (candidate) =>
          candidate.anchorMessageId !== intent.anchorMessageId &&
          candidate.anchorMessageId !== undefined &&
          intent.siblingsGroupId !== undefined &&
          candidate.siblingsGroupId === intent.siblingsGroupId &&
          isPersistedReplyGroupAnchor(candidate.anchorMessageId, topicId, intent.parentAnchorId, intent.siblingsGroupId)
      )
      if (!stream.executions.has(intent.modelId) && compatibleExecution?.anchorMessageId) {
        return { mode: 'append-live', groupAnchorMessageId: compatibleExecution.anchorMessageId }
      }
      throw new AiStreamAdmissionError(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)
    }
    if (execution.status === 'streaming') {
      throw new AiStreamAdmissionError(aiStreamAdmissionReasons.EXECUTION_NOT_READY)
    }
    return { mode: 'replace-live' }
  }

  /**
   * Single entry point. Live topic + an explicit execution change → update
   * that reply group; live topic + no models → inject listeners. Otherwise
   * start a new stream (evicting any grace-period stream first).
   * Multi-model is detected from `models.length > 1`.
   */
  send(input: SendInput): SendResult {
    const acceptReservations = (streamTurnId: string) => {
      for (const { request } of input.models) {
        if (request.runtime?.kind === 'agent-session') {
          application
            .get('AgentSessionRuntimeService')
            .acceptTurnReservation(request.runtime.sessionId, request.runtime.turnId, streamTurnId)
        }
      }
    }
    const inputModelIds = new Set<ExecutionId>()
    for (const { modelId } of input.models) {
      if (inputModelIds.has(modelId)) {
        throw new Error(`send() got duplicate modelId ${modelId} for topic ${input.topicId}`)
      }
      inputModelIds.add(modelId)
    }

    const existing = this.activeStreams.get(input.topicId)
    const liveExecutionChange = input.liveExecutionChange

    if (existing && isLiveStatus(existing.status) && liveExecutionChange) {
      if (input.models.length !== 1) {
        throw new AiStreamAdmissionError(aiStreamAdmissionReasons.SINGLE_MODEL_REQUIRED)
      }
      const [model] = input.models
      const previous = existing.executions.get(model.modelId)
      let admissionIntent: LiveExecutionChangeIntent
      if (liveExecutionChange.mode === 'append') {
        admissionIntent = {
          mode: 'append',
          modelId: model.modelId,
          targetMessageId: liveExecutionChange.groupAnchorMessageId,
          parentAnchorId: liveExecutionChange.parentAnchorId,
          siblingsGroupId: liveExecutionChange.siblingsGroupId,
          expectedGroupAnchorMessageId: liveExecutionChange.groupAnchorMessageId
        }
      } else {
        if (!model.request.messageId) {
          throw new AiStreamAdmissionError(aiStreamAdmissionReasons.TARGET_NOT_IN_LIVE_GROUP)
        }
        admissionIntent = {
          mode: 'replace',
          modelId: model.modelId,
          anchorMessageId: model.request.messageId,
          parentAnchorId: liveExecutionChange.parentAnchorId,
          siblingsGroupId: liveExecutionChange.siblingsGroupId
        }
      }
      this.admitLiveExecutionChange(input.topicId, admissionIntent)
      const hasLiveSibling = [...existing.executions.entries()].some(
        ([modelId, execution]) => modelId !== model.modelId && execution.status === 'streaming'
      )

      if (existing.cleanupTimer) clearTimeout(existing.cleanupTimer)
      existing.cleanupTimer = undefined
      existing.expiresAt = undefined
      for (const listener of input.listeners) existing.listeners.set(listener.id, listener)
      const nextExecution = this.createAndLaunchExecution(
        input.topicId,
        model.modelId,
        model.request,
        input.siblingsGroupId ?? previous?.siblingsGroupId,
        model.runtimeTimingSeed,
        model.seedFromEmpty,
        model.rootSpan,
        model.abortController,
        model.compactionAnchors
      )
      // Replacing an existing key preserves its insertion position; appending a new key places the
      // new model last. Both cases keep the visual multi-model order stable.
      existing.executions.set(model.modelId, nextExecution)
      acceptReservations(existing.turnId)
      const failures = this.failedCompletionAttempts.get(input.topicId)
      if (previous && failures?.delete(previous.attemptId) && failures.size === 0) {
        this.failedCompletionAttempts.delete(input.topicId)
      }
      const projection = this.projections.get(input.topicId)
      if (projection) {
        projection.begin([toActiveExecution(nextExecution)], false)
        projectInitialAnchors(projection, nextExecution)
      }
      existing.isMultiModel = existing.executions.size > 1
      existing.status = hasLiveSibling ? 'streaming' : 'pending'
      existing.lifecycle.onActiveExecutionsChanged(existing)
      return {
        mode: 'started',
        activeExecutions: [toActiveExecution(nextExecution)]
      }
    }

    if (existing && isLiveStatus(existing.status)) {
      // Live topic → inject: a chat steer (busy submit) or an agent-session follow-up was already
      // persisted/enqueued by its provider; just attach the new subscriber to the running stream
      // (those legitimate producers reach here with `models.length === 0`).
      //
      // A NON-EMPTY `models` here means a PREPARED turn (e.g. an approval `continue-conversation`)
      // reached a live topic because a concurrent submit started a turn between the caller's liveness
      // check and here. Injecting would silently discard the prepared models — the approved tool never
      // runs — behind a success shape. Refuse instead: send() runs under the per-topic dispatch lock,
      // so this throw is atomic w.r.t. the racing submit, and the caller (the approval handler) resolves
      // through its result shape, leaving the card actionable for a retry once the live turn settles.
      if (input.models.length > 0) {
        this.admitLiveExecutionChange(input.topicId, { mode: 'start', modelCount: input.models.length })
      }
      for (const listener of input.listeners) this.addListener(input.topicId, listener)
      return {
        mode: 'injected',
        activeExecutions: [...existing.executions.values()]
          .filter((exec) => exec.status === 'streaming')
          .map(toActiveExecution)
      }
    }

    // Enqueue-only dispatch with no live stream to attach to. Two legitimate producers reach here,
    // both with the user row already persisted/enqueued, so there's nothing to START — no-op instead
    // of throwing (and keep any grace-period stream available for late renderer reads):
    //   1. an agent-session follow-up landing in the inter-turn drain window (`isSessionBusy` true
    //      while the settled stream is terminal-in-grace, so `hasLiveStream` is false); the runtime's
    //      `pendingTurns` opens the next turn.
    //   2. a chat steer whose live stream went terminal between `prepareDispatch` and here (the race
    //      `enqueuePendingSteer` handles); the steer continuation is chained separately.
    // Do NOT re-add a throw for chat — case 2 is reachable and correct.
    if (input.models.length === 0) {
      for (const listener of input.listeners) this.addListener(input.topicId, listener)
      logger.debug('send(): empty models with no live stream — enqueue-only, nothing to start', {
        topicId: input.topicId
      })
      return { mode: 'injected', activeExecutions: [] }
    }

    // Evict any grace-period stream so two streams never coexist on one topic.
    if (existing) this.evictStream(input.topicId)

    const isMultiModel = input.models.length > 1
    const executions = new Map<ExecutionId, StreamExecution>()

    for (const {
      modelId,
      request,
      runtimeTimingSeed,
      seedFromEmpty,
      rootSpan,
      abortController,
      compactionAnchors
    } of input.models) {
      const exec = this.createAndLaunchExecution(
        input.topicId,
        modelId,
        request,
        input.siblingsGroupId,
        runtimeTimingSeed,
        seedFromEmpty,
        rootSpan,
        abortController,
        compactionAnchors,
        input.resumeApproval
      )
      executions.set(modelId, exec)
    }

    const stream: ActiveStream = {
      topicId: input.topicId,
      // Surfaced into the topic status snapshot and the main-only completion event as this turn's
      // stable identity.
      turnId: `${Date.now()}:${++this.nextStreamTurnSequence}`,
      executions,
      listeners: new Map(input.listeners.map((l) => [l.id, l])),
      // `pending` → `streaming` on first chunk.
      status: 'pending',
      isMultiModel,
      lifecycle: input.lifecycle ?? this.chatLifecycle,
      isPersistentConversation: input.isPersistentConversation === true,
      hasTaskResultOwner: input.listeners.some((listener) => listener.ownsTaskResult)
    }
    this.activeStreams.set(input.topicId, stream)
    this.heldPublications.delete(input.topicId)
    acceptReservations(stream.turnId)
    if (stream.lifecycle !== promptStreamLifecycle) {
      const projection = this.topicProjection(input.topicId)
      projection.begin([...executions.values()].map(toActiveExecution), true)
      for (const exec of executions.values()) projectInitialAnchors(projection, exec)
      stream.listeners.set(projection.id, projection)
    }
    // Chat broadcasts to SharedCache so `useChatWithHistory.resumeActiveStream` can attach; prompt is silent.
    stream.lifecycle.onCreated(stream)

    if ([...executions.values()].every((exec) => exec.abortController.signal.aborted)) {
      stream.status = 'aborted'
    }

    return {
      mode: 'started',
      activeExecutions: [...executions.values()].map(toActiveExecution)
    }
  }

  /**
   * One-shot prompt stream for main-internal callers (translate, topic-
   * naming, summarisation, model probes). `streamId` doubles as the
   * synthetic topicId for renderer chunk filtering. Uses
   * `promptStreamLifecycle` — no status broadcast, no grace period, no
   * attach — so the stream evicts immediately at terminal.
   */
  streamPrompt(input: {
    streamId: string
    /** Stable across gateway calls even outside an active agent turn. */
    conversationId?: string
    uniqueModelId: UniqueModelId
    /** Trusted caller's admitted model snapshot, including its selected wire endpoint. */
    resolvedModel?: AsInProcess<AiStreamRequest>['resolvedModel']
    prompt?: string
    messages?: CherryUIMessage[]
    listener: StreamListener | StreamListener[]
    /** Per-request overrides (sampling/tools/providerOptions) for assistant-less callers (API gateway). */
    callOverrides?: CallOverrides
    /** Which layer owns history shaping; omitted means Cherry-managed. */
    contextOwner?: ContextOwner
    replayProviderState?: boolean
    repairRejectedRequest?: boolean
    allowCallerFallbacks?: boolean
    /** Explicit reasoning selection; 'none' disables thinking when the model's wire profile supports off. */
    reasoningEffort?: ReasoningEffortOption
    serviceTier?: ServiceTierSelection
    fastMode?: boolean
    /** Idle-chunk timeout (ms); resets per chunk. Inherits `CHAT_STREAM_IDLE_TIMEOUT_MS` (120 min) when omitted. */
    idleTimeoutMs?: number
    /** In-process agent correlation for gateway-owned provider-request records. */
    usageContext?: InProcessUsageContext
    /** Trusted in-process classification for remote token analytics. */
    tokenUsageSource?: TokenUsageSource
    source?: SourceSnapshot | null
    /** Per-request retry limit; `0` also disables model fallback. */
    maxRetries?: number
    utilityTask?: boolean
    onModelTransportFailure?: AiRequestOptions['onModelTransportFailure']
  }): SendResult {
    const messages: CherryUIMessage[] =
      input.messages && input.messages.length > 0
        ? input.messages
        : [{ id: 'prompt-user', role: 'user', parts: [{ type: 'text', text: input.prompt ?? '' }] }]

    const request: ManagedAiStreamRequest = {
      // A trusted Agent SDK call belongs to its agent session; anything else is its own conversation.
      conversation: {
        id: input.conversationId ?? input.usageContext?.agentSessionId ?? input.streamId,
        topicId: input.streamId
      },
      trigger: 'submit-message',
      uniqueModelId: input.uniqueModelId,
      ...(input.resolvedModel ? { resolvedModel: input.resolvedModel } : {}),
      ...(input.utilityTask ? { utilityTask: true } : {}),
      messages,
      callOverrides: input.callOverrides,
      contextOwner: input.contextOwner,
      replayProviderState: input.replayProviderState,
      repairRejectedRequest: input.repairRejectedRequest,
      ...(input.allowCallerFallbacks ? { allowCallerFallbacks: true } : {}),
      reasoningEffort: input.reasoningEffort,
      serviceTier: input.serviceTier,
      fastMode: input.fastMode,
      ...(input.usageContext ? { usageContext: input.usageContext } : {}),
      ...(input.tokenUsageSource ? { tokenUsageSource: input.tokenUsageSource } : {}),
      source: input.source,
      ...(input.idleTimeoutMs !== undefined || input.maxRetries !== undefined || input.onModelTransportFailure
        ? {
            requestOptions: {
              ...(input.idleTimeoutMs !== undefined ? { timeout: input.idleTimeoutMs } : {}),
              ...(input.maxRetries !== undefined ? { maxRetries: input.maxRetries } : {}),
              onModelTransportFailure: input.onModelTransportFailure
            }
          }
        : {})
    }
    return this.send({
      topicId: input.streamId,
      models: [{ modelId: input.uniqueModelId, request }],
      listeners: Array.isArray(input.listener) ? input.listener : [input.listener],
      lifecycle: promptStreamLifecycle
    })
  }

  async startRuntimeTurn(
    input: StartRuntimeTurnInput
  ): Promise<SendResult | { mode: 'deferred' | 'cancelled'; activeExecutions: [] }> {
    const heldSettlement = this.heldPublications.get(input.topicId)?.settlement
    if (heldSettlement) {
      const runtime = input.request.runtime
      const canAdmit =
        runtime?.kind === 'agent-session'
          ? application.get('AgentSessionRuntimeService').createTurnAdmissionGuard(runtime.sessionId, runtime.turnId)
          : () => true
      const admit = async () => {
        await this.whenTerminalDispatchSettled(input.topicId)
        if (input.abortController?.signal.aborted || !canAdmit()) {
          input.rootSpan?.end()
          return { mode: 'cancelled' as const, activeExecutions: [] as [] }
        }
        return this.startRuntimeTurn(input)
      }
      const context = this.heldDispatchContext.getStore()
      if (context?.active && context.topicId === input.topicId) {
        void admit().catch((error) =>
          logger.error('Deferred runtime admission failed', { topicId: input.topicId, error })
        )
        return { mode: 'deferred', activeExecutions: [] }
      }
      return admit()
    }
    if (input.abortController?.signal.aborted) {
      input.rootSpan?.end()
      return { mode: 'cancelled', activeExecutions: [] }
    }
    const existing = this.activeStreams.get(input.topicId)
    const carriedListeners = existing
      ? [...existing.listeners.values()].filter(
          (listener) => !listener.id.startsWith('persistence:') && !listener.id.startsWith('agent-runtime:')
        )
      : []

    if (existing && isLiveStatus(existing.status)) this.evictStream(input.topicId)

    return this.send({
      topicId: input.topicId,
      models: [
        {
          modelId: input.modelId,
          request: input.taskIds ? { ...input.request, taskIds: input.taskIds } : input.request,
          runtimeTimingSeed: input.runtimeTimingSeed,
          rootSpan: input.rootSpan,
          abortController: input.abortController
        }
      ],
      listeners: [...carriedListeners, ...input.listeners],
      isPersistentConversation: true
    })
  }

  /**
   * Detach one runtime execution that has produced nothing yet (prompt not admitted, or admitted but
   * queued behind a runtime-started turn) without terminalizing its reserved assistant row. The
   * runtime closes the upstream stream immediately after this call, then waits for the returned
   * promise before opening the receive-only generation that preempted it.
   */
  async suspendUnadmittedRuntimeTurn(topicId: string): Promise<void> {
    const stream = this.activeStreams.get(topicId)
    if (!stream || !isLiveStatus(stream.status)) return

    for (const id of stream.listeners.keys()) {
      if (id.startsWith('persistence:') || id.startsWith('agent-runtime:')) {
        stream.listeners.delete(id)
      }
    }

    await Promise.allSettled([...stream.executions.values()].map((execution) => execution.loopPromise))
  }

  /** Captures the existing reply's loop; a replacement execution is outside this barrier. */
  async drainRuntimeReply(topicId: string, messageId: string): Promise<void> {
    const execution = [...(this.activeStreams.get(topicId)?.executions.values() ?? [])].find(
      (candidate) => candidate.anchorMessageId === messageId
    )
    await execution?.loopPromise
  }

  /**
   * True iff this topic has a pending or streaming turn. Providers use this
   * initial admission snapshot to choose inject, append, or ordinary start
   * preparation.
   */
  hasLiveStream(topicId: string): boolean {
    const stream = this.activeStreams.get(topicId)
    return Boolean(stream && isLiveStatus(stream.status))
  }

  /** True while a terminal listener is writing durable state for this topic. */
  hasTerminalPersistenceInFlight(topicId: string): boolean {
    return (this.terminalPersistenceCounts.get(topicId) ?? 0) > 0
  }

  /** True while archiving this topic could strand an admitted or queued chat turn. */
  hasUnsettledTopicWork(topicId: string): boolean {
    const status = this.activeStreams.get(topicId)?.status
    if (status === 'pending' || status === 'streaming' || status === 'awaiting-approval') return true
    if (this.hasTerminalPersistenceInFlight(topicId)) return true
    if (this.terminalDispatchInFlight.has(topicId)) return true
    if (this.hasHeldPublication(topicId)) return true
    if (this.pendingSteers.has(topicId) || this.startingNextChatTopicIds.has(topicId)) return true
    if (this.inFlightChatContinuations.has(topicId)) return true
    return [...this.inFlightDispatches.values()].includes(topicId)
  }

  /** Resolves once this topic's in-flight terminal dispatch (listeners + lifecycle) has settled. */
  async whenTerminalDispatchSettled(topicId: string): Promise<void> {
    for (;;) {
      const dispatch = this.terminalDispatchInFlight.get(topicId)?.settled
      const heldSettlement = this.heldPublications.get(topicId)?.settlement
      if (!dispatch && !heldSettlement) return
      await Promise.all([dispatch, heldSettlement])
    }
  }

  /**
   * Wait until a failed execution has finished notifying/persisting its terminal event, then decide
   * whether a retry can replace that exact slot or should start a fresh one-model stream because the
   * sibling turn finished in the meantime. Called under the topic dispatch lock.
   */
  async awaitExecutionRetry(
    topicId: string,
    modelId: ExecutionId,
    anchorMessageId: string,
    parentAnchorId: string,
    compatibleSiblingsGroupId?: number
  ): Promise<LiveExecutionChangeAdmission> {
    const intent = {
      mode: 'replace' as const,
      modelId,
      anchorMessageId,
      parentAnchorId,
      siblingsGroupId: compatibleSiblingsGroupId
    }
    const admission = this.admitLiveExecutionChange(topicId, intent)
    if (admission.mode !== 'replace-live') return admission

    const execution = this.activeStreams.get(topicId)?.executions.get(modelId)
    if (!execution) throw new AiStreamAdmissionError(aiStreamAdmissionReasons.EXECUTION_CHANGED)

    // Do not reset the row or replace the listener id until the old loop has completed every
    // terminal listener.
    await execution.loopPromise

    const current = this.activeStreams.get(topicId)
    if (!current) return { mode: 'start-new' }
    const currentExecution = current.executions.get(modelId)
    if (!currentExecution || currentExecution !== execution || currentExecution.anchorMessageId !== anchorMessageId) {
      if (isLiveStatus(current.status)) {
        throw new AiStreamAdmissionError(aiStreamAdmissionReasons.EXECUTION_CHANGED)
      }
      return { mode: 'start-new' }
    }
    return this.admitLiveExecutionChange(topicId, intent)
  }

  /** Whether any chat or agent turn is still able to write persisted stream state. */
  hasLiveStreams(): boolean {
    for (const stream of this.activeStreams.values()) {
      if (isLiveStatus(stream.status)) return true
    }
    return false
  }

  pauseRuntimeTurn(topicId: string, reason: string): boolean {
    const stream = this.activeStreams.get(topicId)
    if (!stream || !isLiveStatus(stream.status)) return false

    logger.info('Pausing runtime stream turn', { topicId, reason })
    for (const exec of stream.executions.values()) {
      if (exec.status === 'streaming') {
        exec.status = 'aborted'
        exec.abortController.abort(reason)
      }
    }
    stream.status = 'aborted'
    return true
  }

  // ── Public: steer (mid-flight follow-up on chat topics) ───────────
  // Chat mirrors the agent runtime's enqueue + chain-next-turn: a busy submit
  // persists the user message and enqueues it here; the running turn yields at
  // the next step boundary (see `hasPendingSteer`) and `onExecutionDone` chains
  // a `steer-continuation` to answer it.

  /** True iff this chat topic has a queued steer. Read by the steer-yield stop condition so the
   *  running turn stops at the next safe step boundary. */
  hasPendingSteer(topicId: string): boolean {
    return (this.pendingSteers.get(topicId)?.length ?? 0) > 0
  }

  /** Enqueue a steer user message (already persisted by the provider). If the topic settled before
   *  this landed, start the continuation immediately. Mirrors `AgentSessionRuntimeService.enqueueUserMessage`. */
  enqueuePendingSteer(
    topicId: string,
    userMessageId: string,
    reasoningEffort?: ReasoningEffortOption,
    serviceTier?: ServiceTierSelection,
    fastMode?: boolean
  ): void {
    // The turn may have settled between `prepareDispatch` and here (the loop's terminal hooks don't
    // hold the dispatch lock), so no hook would fire to chain this steer. Decide from the single
    // authority — the resolved `status` on the still-in-grace stream — not a separate shadow flag:
    //   • live              → queue; it yields at a step boundary and `onExecutionDone` chains it.
    //   • done / no stream  → queue + start the continuation now (the inter-turn drain race; an idle
    //                         topic with no stream is just a fresh turn).
    //   • awaiting-approval → queue but DON'T start; the continuation the user's Approve dispatches
    //                         drains it once that turn completes.
    //   • aborted / error   → drop; the persisted user row stays for the user to resend.
    const status = this.activeStreams.get(topicId)?.status
    if (status && isLiveStatus(status)) {
      this.appendPendingSteer(topicId, userMessageId, reasoningEffort, serviceTier, fastMode)
      return
    }
    if (status === 'aborted' || status === 'error') {
      logger.warn('Steer landed after a non-clean terminal — dropping (row stays resendable)', {
        topicId,
        userMessageId,
        terminal: status
      })
      return
    }
    this.appendPendingSteer(topicId, userMessageId, reasoningEffort, serviceTier, fastMode)
    if (status !== 'awaiting-approval') this.scheduleNextChatTurn(topicId)
  }

  private appendPendingSteer(
    topicId: string,
    userMessageId: string,
    reasoningEffort?: ReasoningEffortOption,
    serviceTier?: ServiceTierSelection,
    fastMode?: boolean
  ): void {
    const queue = this.pendingSteers.get(topicId)
    const item = { userMessageId, reasoningEffort, serviceTier, fastMode: fastMode === true }
    if (queue) queue.push(item)
    else this.pendingSteers.set(topicId, [item])
  }

  // ── Public: listener management ───────────────────────────────────

  getInteractionWindow(topicId: string): string | undefined {
    const listeners = this.activeStreams.get(topicId)?.listeners.values()
    if (!listeners) return undefined
    for (const listener of listeners) {
      if (listener.isAlive() && listener.windowId) return listener.windowId
    }
    return undefined
  }

  addListener(topicId: string, listener: StreamListener): boolean {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return false
    stream.listeners.set(listener.id, listener)
    // Replay buffered chunks from every execution's ring buffer so late
    // listeners catch up. Ordering within a single execution is preserved;
    // across executions chunks are interleaved in the order we see each
    // execution's buffer (acceptable: the Renderer demuxes by executionId + anchor).
    for (const exec of stream.executions.values()) {
      for (const chunk of exec.buffer) {
        listener.onChunk(chunk.chunk, chunk.executionId, chunk.anchorMessageId, chunk.attemptId, chunk.sequence)
      }
      if (listener.content && exec.sourceKind) {
        const message = exec.readMessage?.() ?? exec.finalMessage
        if (message) listener.content.snapshot(message, exec.sourceKind)
      }
    }
    return true
  }

  removeListener(topicId: string, listenerId: string): void {
    const stream = this.activeStreams.get(topicId)
    stream?.listeners.delete(listenerId)
  }

  /**
   * Clear a live runtime tool approval as soon as the user responds, before the
   * tool's eventual output chunk arrives. Returns whether a tracked approval changed.
   */
  resolveToolApproval(topicId: string, toolCallId: string, approvalId: string, approved: boolean): boolean {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return false

    let changed = false
    let pendingApprovalFlipped = false
    for (const exec of stream.executions.values()) {
      const pendingApprovals = exec.pendingApprovalToolCallIds
      if (!pendingApprovals?.delete(toolCallId)) continue
      exec.runtimeTiming.finishApproval({ toolCallId })
      // Publish closed waits before completion so the live timer excludes approval time too.
      exec.approvalTiming = exec.runtimeTiming.snapshot()
      ;(exec.resolvedToolApprovals ??= new Map()).set(approvalId, approved)
      changed = true
      if (approved) {
        // AI SDK has no UI-stream approval-response chunk. Replaying the input advances the part
        // and lets a parallel batch surface its next approval before the tools execute.
        const inputChunk = findBufferedToolInput(exec, toolCallId)
        if (inputChunk) this.onChunk(topicId, exec.modelId, inputChunk, exec)
      } else {
        this.onChunk(topicId, exec.modelId, { type: 'tool-output-denied', toolCallId }, exec)
      }
      if (exec.sourceKind === 'messages') {
        this.projections.get(topicId)?.refreshAgentMessage(exec.modelId, exec.attemptId)
      } else if (exec.finalMessage) {
        exec.finalMessage = withResolvedApprovals(exec.finalMessage, exec)
        this.projections.get(topicId)?.accumulate(exec.modelId, exec.attemptId, exec.finalMessage)
      }
      for (const [id, listener] of stream.listeners) {
        if (!listener.isAlive()) continue
        try {
          listener.onApprovalResolved?.(approvalId, toolCallId, approved)
        } catch (err) {
          logger.warn('Listener threw', { topicId, listenerId: id, event: 'onApprovalResolved', err })
        }
      }
      if (pendingApprovals.size === 0) pendingApprovalFlipped = true
    }
    if (pendingApprovalFlipped && isLiveStatus(stream.status)) stream.lifecycle.onApprovalPendingChanged(stream)
    return changed
  }

  retireToolApproval(
    topicId: string,
    toolCallId: string,
    owner?: { anchorMessageId?: string; attemptId?: number }
  ): boolean {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return false
    let changed = false
    let pendingApprovalFlipped = false
    for (const exec of stream.executions.values()) {
      if (owner?.anchorMessageId !== undefined && exec.anchorMessageId !== owner.anchorMessageId) continue
      if (owner?.attemptId !== undefined && exec.attemptId !== owner.attemptId) continue
      if (!exec.pendingApprovalToolCallIds?.delete(toolCallId)) continue
      while (exec.runtimeTiming.finishApproval({ toolCallId })) {}
      changed = true
      if (exec.pendingApprovalToolCallIds.size === 0) pendingApprovalFlipped = true
    }
    if (changed && pendingApprovalFlipped) {
      stream.lifecycle.onApprovalPendingChanged(stream)
    }
    return changed
  }

  recordComputerOperation(
    topicId: string,
    assistantMessageId: string,
    attributes: Record<string, string | number>
  ): void {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return
    const execution = [...stream.executions.values()].find(
      (candidate) => candidate.anchorMessageId === assistantMessageId
    )
    execution?.rootSpan?.addEvent('computer.operation', attributes)
  }

  addCompletedRuntimeSpan(topicId: string, assistantMessageId: string, span: MessageRuntimeSpan): boolean {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return false
    const execution = [...stream.executions.values()].find(
      (candidate) => candidate.anchorMessageId === assistantMessageId
    )
    if (!execution) return false
    execution.runtimeTiming.addCompletedSpan(span)
    return true
  }

  // ── Public: abort ─────────────────────────────────────────────────

  /** Abort all executions in a topic. */
  abort(topicId: string, reason: string): void {
    const stream = this.activeStreams.get(topicId)
    if (!stream || !isLiveStatus(stream.status)) {
      if (isAgentSessionTopic(topicId)) {
        application
          .get('AgentSessionRuntimeService')
          .abortPendingTurn(extractAgentSessionId(topicId), reason, extractAgentContextId(topicId))
      }
      return
    }
    logger.info('Aborting stream', { topicId, reason })
    for (const exec of stream.executions.values()) {
      if (exec.status === 'streaming') {
        exec.status = 'aborted'
        exec.abortController.abort(reason)
      }
    }
    // Flip status to 'aborted' synchronously here, where Stop's fate is decided — `onExecutionPaused`
    // only runs after the loop settles asynchronously. A steer enqueue landing in that window reads
    // this 'aborted' off the in-grace stream and drops, instead of draining after Stop.
    stream.status = 'aborted'
  }

  /** Abort a user-visible topic and hold same-topic admission until its durable teardown settles. */
  async abortAndDrain(topicId: string, reason: string, beforeAbort?: () => void): Promise<void> {
    const cache = application.get('CacheService')
    const before = cache.getShared(`topic.stream.statuses.${topicId}`)
    const stops = this.pendingStops.get(topicId) ?? { count: 0, stoppedTurnIds: new Set<string>() }
    this.pendingStops.set(topicId, stops)
    stops.count++
    const stopping = this.withDispatchLock(topicId, async () => {
      beforeAbort?.()
      const stream = this.activeStreams.get(topicId)
      const targetTurnId = stream?.turnId ?? cache.getShared(`topic.stream.statuses.${topicId}`)?.turnId
      // Follow a continuation through dispatch, but don't repeat a previous Stop on an independent turn.
      if (before?.turnId && isLiveStatus(before.status)) {
        if (stops.stoppedTurnIds.has(before.turnId) && targetTurnId !== before.turnId) return
        stops.stoppedTurnIds.add(before.turnId)
      }
      if (targetTurnId) stops.stoppedTurnIds.add(targetTurnId)
      const loopPromises = stream ? [...stream.executions.values()].map((execution) => execution.loopPromise) : []
      const drainedLoops = new Set(loopPromises)

      this.abort(topicId, reason)
      await Promise.allSettled(loopPromises)

      if (isAgentSessionTopic(topicId)) {
        const runtimeClosing = application
          .get('AgentSessionRuntimeService')
          .stopSession(extractAgentSessionId(topicId), reason, extractAgentContextId(topicId))
        const drainReplacementLoops = async (): Promise<void> => {
          for (;;) {
            const replacement = this.activeStreams.get(topicId)
            const replacementLoops = replacement
              ? [...replacement.executions.values()]
                  .map((execution) => execution.loopPromise)
                  .filter((loopPromise) => !drainedLoops.has(loopPromise))
              : []
            if (replacementLoops.length === 0) return

            replacementLoops.forEach((loopPromise) => drainedLoops.add(loopPromise))
            this.abort(topicId, reason)
            await Promise.allSettled(replacementLoops)
          }
        }

        await drainReplacementLoops()
        await runtimeClosing
        await drainReplacementLoops()
        await this.whenTerminalDispatchSettled(topicId)
        if (application.get('AgentSessionRuntimeService').hasUnhandedTurnReservation(extractAgentSessionId(topicId))) {
          logger.warn('Stop left unresolved agent turn reservations', { topicId })
          throw new Error('Agent turn reservation settlement failed')
        }
        this.reconcileStoppedSession(topicId, targetTurnId)
      }
    })
    try {
      await stopping
    } finally {
      if (--stops.count === 0) this.pendingStops.delete(topicId)
    }
  }

  private reconcileStoppedSession(topicId: string, expectedTurnId: string | undefined): void {
    const sessionId = extractAgentSessionId(topicId)
    const runtime = application.get('AgentSessionRuntimeService')
    if (
      runtime.getSessionBusyState(sessionId).busy ||
      runtime.getSessionBusyState(sessionId, { scope: 'archive' }).busy ||
      runtime.hasUnhandedTurnReservation(sessionId) ||
      this.hasLiveStream(topicId) ||
      this.terminalPersistenceCounts.has(topicId) ||
      this.terminalDispatchInFlight.has(topicId) ||
      [...this.inFlightDispatches.values()].includes(topicId) ||
      this.hasPendingSteer(topicId) ||
      this.hasHeldPublication(topicId)
    )
      return
    const cache = application.get('CacheService')
    const published = cache.getShared(`topic.stream.statuses.${topicId}`)
    if (published?.turnId !== expectedTurnId || published?.status === 'awaiting-approval') return
    const registered = this.activeStreams.get(topicId)
    if (registered && registered.turnId !== expectedTurnId) return
    if (agentSessionMessageService.hasPendingApproval(sessionId)) return
    const orphaned = agentSessionMessageService.findOwnerlessPendingMessages(sessionId)
    for (const row of orphaned) {
      agentSessionMessageService.settlePendingAssistant(sessionId, row.id, 'error', (parts) =>
        finalizeInterruptedParts(parts, 'error')
      )
    }
    if (!published?.turnId || !isLiveStatus(published.status)) return
    const stream: ActiveStream = registered ?? {
      topicId,
      turnId: published.turnId,
      status: 'aborted',
      executions: new Map(),
      listeners: new Map(),
      isMultiModel: false,
      isPersistentConversation: true,
      hasTaskResultOwner: false,
      lifecycle: this.chatLifecycle
    }
    stream.status = 'aborted'
    this.runTerminalLifecycle(stream)
  }

  /**
   * Abort any live executions and drop queued steers for a chat topic, wait for all
   * in-flight execution loops (including terminal persistence) to settle while holding
   * the per-topic dispatch lock, run `clearMessages`, and evict any grace-period stream
   * state so cleared messages cannot be replayed on re-attach.
   */
  async abortAndClearTopic<T>(topicId: string, clearMessages: () => T | Promise<T>): Promise<T> {
    return this.withDispatchLock(topicId, async () => {
      this.dropPendingSteers(topicId, 'aborted')
      this.suppressedChatContinuationTopicIds.delete(topicId)

      const stream = this.activeStreams.get(topicId)
      const loopPromises = stream ? [...stream.executions.values()].map((execution) => execution.loopPromise) : []

      this.abort(topicId, 'topic-cleared')
      await Promise.allSettled(loopPromises)

      // Drop any steer queued while the aborted stream was settling.
      this.dropPendingSteers(topicId, 'aborted')
      this.suppressedChatContinuationTopicIds.delete(topicId)

      const result = await clearMessages()
      this.evictStream(topicId)
      return result
    })
  }

  // ── Execution loop callbacks ──────────────────────────────────────
  // Driven internally by `createAndLaunchExecution`. Public because
  // tests invoke them directly to simulate chunk/done/error.

  /** Multi-model: chunks carry `sourceModelId` for renderer demux. */
  onChunk(topicId: string, modelId: ExecutionId, chunk: UIMessageChunk, expectedExecution?: StreamExecution): void {
    const stream = this.activeStreams.get(topicId)
    if (!stream || !isLiveStatus(stream.status)) return

    const exec = stream.executions.get(modelId)
    if (!exec || (expectedExecution && exec !== expectedExecution)) return

    const sourceModelId = modelId
    const anchorMessageId = exec.anchorMessageId
    const payload: StreamChunkPayload = {
      topicId,
      executionId: sourceModelId,
      attemptId: exec.attemptId,
      anchorMessageId,
      sequence: ++exec.sequence,
      chunk
    }

    // Authoritative approval-lifecycle capture, keyed by toolCallId so a sibling tool's output never
    // clears another tool's still-pending approval; `resolveTerminalStatus` reads the set's size.
    const hadPendingApprovals = (exec.pendingApprovalToolCallIds?.size ?? 0) > 0
    if (chunk.type === 'tool-approval-request') {
      const pendingApprovals = (exec.pendingApprovalToolCallIds ??= new Set())
      pendingApprovals.add(chunk.toolCallId)
      exec.runtimeTiming.startApproval(chunk.approvalId, chunk.toolCallId, toolNameFromApprovalChunk(chunk))
      const publishedApprovals = (exec.publishedApprovalIds ??= new Set())
      if (!publishedApprovals.has(chunk.approvalId) && stream.isPersistentConversation) {
        publishedApprovals.add(chunk.approvalId)
        this._onApprovalRequested.fire({
          topicId,
          approvalId: chunk.approvalId,
          requestedAt: Date.now()
        })
      }
    } else if (
      chunk.type === 'tool-output-available' ||
      chunk.type === 'tool-output-error' ||
      chunk.type === 'tool-output-denied'
    ) {
      exec.pendingApprovalToolCallIds?.delete(chunk.toolCallId)
      exec.runtimeTiming.finishApproval({ toolCallId: chunk.toolCallId })
    }
    // Broadcast payloads and consumers only care about "any pending?", so only
    // the empty↔non-empty flip warrants a rebroadcast — size changes within
    // parallel approvals would produce byte-identical payloads.
    const hasPendingApprovals = (exec.pendingApprovalToolCallIds?.size ?? 0) > 0
    const pendingApprovalFlipped = hadPendingApprovals !== hasPendingApprovals

    // First chunk promotes `pending` → `streaming`; that broadcast already
    // carries the anchors captured above, so only a mid-stream flip needs its
    // own rebroadcast.
    if (stream.status === 'pending') {
      stream.status = 'streaming'
      stream.lifecycle.onPromotedToStreaming(stream)
    } else if (pendingApprovalFlipped) {
      stream.lifecycle.onApprovalPendingChanged(stream)
    }

    // Per-execution ring buffer — a chatty model can't push a slower one's
    // replay out. Eviction pauses while an approval is pending because the
    // approval's tool-input chunks are still-operable state a reconnect must
    // replay for the user to decide.
    //
    // Contiguous deltas of one part collapse into the buffer tail on ingest,
    // so the cap counts protocol units (parts, tool events) rather than raw
    // deltas — a delta flood can no longer evict its own part's opening chunk
    // and leave the replay unparseable for `readUIMessageStream`. Oversized
    // incoming deltas split first; ingest and attach share `maxDeltaBytes`.
    const bufferLimit = Math.max(1, this.config.maxBufferChunks)
    for (const segment of splitDeltaPayload(payload, this.config.maxDeltaBytes)) {
      const tail = exec.buffer.at(-1)
      const merged = tail ? mergeDeltaPayload(tail, segment, this.config.maxDeltaBytes) : undefined
      if (merged) {
        exec.buffer[exec.buffer.length - 1] = merged
      } else {
        if (exec.buffer.length >= bufferLimit && !exec.pendingApprovalToolCallIds?.size) {
          exec.buffer.shift()
          exec.droppedChunks += 1
        }
        exec.buffer.push(segment)
      }
    }
    if (chunk.type === 'tool-output-available') {
      const accepted = (exec.acceptedToolResults ??= new AcceptedToolResults(topicId))
      const messageId = exec.anchorMessageId ?? exec.finalMessage?.id
      if (messageId) {
        accepted.accept(messageId, {
          type: 'dynamic-tool',
          toolName: '',
          toolCallId: chunk.toolCallId,
          state: 'output-available',
          input: undefined,
          output: chunk.output
        })
        this.projections.get(topicId)?.invalidateToolResults([{ topicId, messageId, toolCallId: chunk.toolCallId }])
      }
      const deferredOutputs = (exec.deferredOutputs ??= new Map())
      deferredOutputs.set(chunk.toolCallId, chunk.output)
    }
    if (
      chunk.type === 'tool-output-error' ||
      chunk.type === 'tool-input-error' ||
      chunk.type === 'tool-output-denied'
    ) {
      const messageId = exec.anchorMessageId ?? exec.finalMessage?.id
      exec.deferredOutputs?.delete(chunk.toolCallId)
      if (messageId) {
        exec.acceptedToolResults?.remove(messageId, chunk.toolCallId)
        this.projections.get(topicId)?.invalidateToolResults([{ topicId, messageId, toolCallId: chunk.toolCallId }])
      }
    }

    // Synchronous fan-out (listeners must not block the loop). Inline
    // liveness scrub so dead listeners go before the next onChunk runs.
    const dead: string[] = []
    for (const [id, listener] of stream.listeners) {
      if (!listener.isAlive()) {
        dead.push(id)
        continue
      }
      try {
        listener.onChunk(chunk, sourceModelId, anchorMessageId, exec.attemptId, payload.sequence)
      } catch (err) {
        logger.warn('Listener threw', { topicId, listenerId: id, event: 'onChunk', err })
      }
    }
    for (const id of dead) stream.listeners.delete(id)

    // `backgroundMode: 'abort'` policy — drive through aborted → paused so partial output persists as `paused`.
    if (
      this.config.backgroundMode === 'abort' &&
      ![...stream.listeners.values()].some((listener) => listener !== this.projections.get(topicId)) &&
      !this.projections.get(topicId)?.observed
    ) {
      this.abort(topicId, 'no-subscribers')
    }
  }

  /** Called when one execution finishes. Topic-level done only when ALL executions finished. */
  async onExecutionDone(topicId: string, modelId: ExecutionId, expectedExecution?: StreamExecution): Promise<void> {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return

    const exec = stream.executions.get(modelId)
    if (!exec || (expectedExecution && exec !== expectedExecution) || exec.status !== 'streaming') return

    exec.status = 'done'
    if (exec.pendingApprovalToolCallIds?.size) parkProviderExchangeAttempt(exec.providerExchangeAttempt)
    exec.runtimeTiming.closeOpenToolSpans()
    if ((exec.pendingApprovalToolCallIds?.size ?? 0) === 0) {
      exec.runtimeTiming.closeOpenSpans()
      exec.runtimeTiming.complete()
    }
    endRootSpan(exec, 'ok')

    // Compute topic status first so listeners get isTopicDone
    stream.status = this.resolveTerminalStatus(stream)
    const topicDone = !isLiveStatus(stream.status)

    // Chain the next chat turn only on a CLEAN topic-done. Keying off the resolved status (not
    // `topicDone`, which is also true for error/aborted/awaiting-approval) makes the decision
    // independent of which execution settled last: a multi-model turn that resolved to 'error' never
    // chains, in either settle order. An 'awaiting-approval' parked turn also doesn't chain — the
    // steer stays queued for the continuation the user's Approve dispatches. Broadcast this exec's
    // done with isTopicDone=false when chaining (the bubble finalises, the topic stays busy), skip the
    // terminal lifecycle, and start the continuation with the carried renderer listeners.
    // Agent sessions chain their own follow-ups (terminal listener -> markTurnTerminal -> startNextTurn):
    // when the runtime will continue this topic, keep the stream alive so the next turn reaches the
    // carried renderer listeners, but let the runtime drive the continuation.
    const chatChaining = stream.status === 'done' && this.hasPendingSteer(topicId)
    const agentChaining =
      topicDone &&
      !chatChaining &&
      stream.status === 'done' &&
      isAgentSessionTopic(topicId) &&
      application.get('AgentSessionRuntimeService').willContinueTopic(topicId)
    if (agentChaining) this.heldPublications.set(topicId, { streamTurnId: stream.turnId, stream })
    const chaining = chatChaining || agentChaining

    if (topicDone && stream.status === 'done' && stream.isPersistentConversation) {
      const tasks = this.completedBatchTasks.get(topicId) ?? new Set<string>()
      for (const execution of stream.executions.values()) {
        for (const taskId of execution.taskIds ?? [stream.turnId]) tasks.add(taskId)
      }
      this.completedBatchTasks.set(topicId, tasks)
      stream.completedTaskCount = tasks.size
      stream.completionFailed = this.failedCompletionAttempts.has(topicId)
    }

    const settleTerminalDispatch = this.beginTerminalDispatch(topicId)
    try {
      const result = await this.broadcastExecutionDone(stream, exec, topicDone && !chaining)
      const held = this.heldPublications.get(topicId)
      if (held?.stream === stream && held.result?.persistence?.status !== 'failed') held.result = result

      // The awaited dispatch can outlive this stream's registry slot — a new stream for
      // the topic may have replaced it while listeners ran. Everything below belongs to
      // the current stream generation only; a stale callback must not touch it.
      if (this.activeStreams.get(topicId) !== stream) return

      const effectiveChatChaining = chatChaining && stream.status === 'done'
      if (effectiveChatChaining) this.scheduleNextChatTurn(topicId)
      else if (
        agentChaining &&
        stream.status === 'done' &&
        !application.get('AgentSessionRuntimeService').willContinueTopic(topicId)
      ) {
        this.settleHeldTopicStream({ topicId, expectedStreamTurnId: stream.turnId, outcome: { status: 'aborted' } })
      } else if (topicDone && !agentChaining) {
        // A sibling errored/aborted (this exec finished clean but the topic didn't): drop the queue,
        // matching onExecutionError/onExecutionPaused. A clean 'done' or an approval-park keeps it.
        if (stream.status === 'error' || stream.status === 'aborted') this.dropPendingSteers(topicId, stream.status)
        this.runTerminalLifecycle(stream)
      }
    } finally {
      settleTerminalDispatch()
    }
  }

  async onExecutionPaused(topicId: string, modelId: ExecutionId, expectedExecution?: StreamExecution): Promise<void> {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return

    const exec = stream.executions.get(modelId)
    if (!exec || (expectedExecution && exec !== expectedExecution) || exec.status !== 'aborted') return

    // Mixed done/aborted topics resolve to done, but cancelled work cannot complete a notification batch.
    this.markCompletionFailed(topicId, exec.attemptId)
    stream.completionFailed = true

    // A turn torn down while a tool is still `approval-requested` (or any
    // in-flight tool) gets no `tool-output-*` to clear it. Clear the set so the
    // status resolves to plain `aborted` (not `awaiting-approval`) and the
    // status-cache anchor drops; the dangling tool part itself is terminalized
    // to `output-error` by `finalizeInterruptedParts` at every projection
    // (persistence already, re-attach below). Must run before
    // `resolveTerminalStatus`.
    const hadPendingApprovals = (exec.pendingApprovalToolCallIds?.size ?? 0) > 0
    exec.pendingApprovalToolCallIds?.clear()
    exec.runtimeTiming.closeOpenSpans()
    exec.runtimeTiming.complete()

    endRootSpan(exec, 'aborted')
    stream.status = this.resolveTerminalStatus(stream)
    const isTopicDone = !isLiveStatus(stream.status)

    // A live sibling keeps the topic out of the terminal broadcast below, so
    // the dropped approval anchor must reach the shared cache on its own.
    if (hadPendingApprovals && !isTopicDone) stream.lifecycle.onApprovalPendingChanged(stream)

    const holdTopicNotification =
      isTopicDone &&
      isAgentSessionTopic(topicId) &&
      application.get('AgentSessionRuntimeService').hasUnhandedTurnReservation(extractAgentSessionId(topicId))
    if (holdTopicNotification) this.heldPublications.set(topicId, { streamTurnId: stream.turnId, stream })
    const settleTerminalDispatch = this.beginTerminalDispatch(topicId)
    try {
      const result = await this.broadcastExecutionPaused(stream, exec, isTopicDone, holdTopicNotification)
      const held = this.heldPublications.get(topicId)
      if (held?.stream === stream && held.result?.persistence?.status !== 'failed') held.result = result

      // See onExecutionDone: awaited terminal dispatch may outlive this stream's registry slot.
      if (this.activeStreams.get(topicId) !== stream) return

      if (holdTopicNotification && !application.get('AgentSessionRuntimeService').willContinueTopic(topicId)) {
        this.settleHeldTopicStream({ topicId, expectedStreamTurnId: stream.turnId, outcome: { status: 'aborted' } })
      } else if (isTopicDone && !holdTopicNotification) {
        // Aborted (stop button / idle timeout), not a clean steer-yield — drop any queued steer
        // instead of chaining. Its persisted user row stays as a dangling message the user can resend.
        this.dropPendingSteers(topicId, 'aborted')
        this.runTerminalLifecycle(stream)
      }
    } finally {
      settleTerminalDispatch()
    }
  }

  /** Called when one execution errors. */
  async onExecutionError(
    topicId: string,
    modelId: ExecutionId,
    error: SerializedError,
    expectedExecution?: StreamExecution,
    originalError?: unknown
  ): Promise<void> {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return

    const exec = stream.executions.get(modelId)
    if (!exec || (expectedExecution && exec !== expectedExecution)) return

    const nativeTraceAttempt =
      exec.nativeTurnId && exec.anchorMessageId && isAgentSessionTopic(topicId)
        ? findProviderExchangeAttempt(buildAgentSessionTopicId(extractAgentSessionId(topicId)), exec.anchorMessageId)
        : undefined
    const traceAttempt =
      exec.providerExchangeAttempt ??
      (nativeTraceAttempt?.executionId === exec.nativeTurnId ? nativeTraceAttempt : undefined)
    if (traceAttempt) error = { ...error, traceAttemptId: traceAttempt.reference }
    exec.status = 'error'
    exec.error = error
    finishProviderExchangeAttempt(exec.providerExchangeAttempt, true)
    endRootSpan(exec, 'error', error)

    // Mirror of onExecutionPaused: clear the set so the status anchor drops;
    // the in-flight tool part is terminalized by `finalizeInterruptedParts`.
    const hadPendingApprovals = (exec.pendingApprovalToolCallIds?.size ?? 0) > 0
    exec.pendingApprovalToolCallIds?.clear()
    exec.runtimeTiming.closeOpenSpans()
    exec.runtimeTiming.complete()

    stream.status = this.computeTopicStatus(stream)
    const isTopicDone = !isLiveStatus(stream.status)

    // A live sibling keeps the topic out of the terminal broadcast below, so
    // the dropped approval anchor must reach the shared cache on its own.
    if (hadPendingApprovals && !isTopicDone) stream.lifecycle.onApprovalPendingChanged(stream)
    const finalMessage = ensureTerminalFinalMessage(exec)

    const result: StreamErrorResult = {
      error,
      finalMessage,
      userMessageId: exec.userMessageId,
      status: 'error',
      modelId: exec.modelId,
      attemptId: exec.attemptId,
      ...(isTopicDone ? { topicAttemptWatermark: this.getTopicAttemptWatermark(stream) } : {}),
      anchorMessageId: exec.anchorMessageId,
      isTopicDone,
      timings: { ...exec.timings },
      runtimeTiming: exec.runtimeTiming.snapshot()
    }

    const holdTopicNotification =
      isTopicDone &&
      isAgentSessionTopic(topicId) &&
      application.get('AgentSessionRuntimeService').hasUnhandedTurnReservation(extractAgentSessionId(topicId))
    if (holdTopicNotification) this.heldPublications.set(topicId, { streamTurnId: stream.turnId, stream })
    const settleTerminalDispatch = this.beginTerminalDispatch(topicId)
    try {
      await this.dispatchToListeners(stream, exec, result, originalError, holdTopicNotification)
      this.emitUnsuccessfulExecution(stream, exec, result)
      const held = this.heldPublications.get(topicId)
      if (held?.stream === stream && held.result?.persistence?.status !== 'failed') held.result = result

      // See onExecutionDone: awaited terminal dispatch may outlive this stream's registry slot.
      if (this.activeStreams.get(topicId) !== stream) return

      if (holdTopicNotification && !application.get('AgentSessionRuntimeService').willContinueTopic(topicId)) {
        this.settleHeldTopicStream({
          topicId,
          expectedStreamTurnId: stream.turnId,
          outcome: { status: 'error', error: result.error }
        })
      } else if (isTopicDone && !holdTopicNotification) {
        // Errored turn — drop any queued steer rather than chaining onto a failed turn.
        this.dropPendingSteers(topicId, 'error')
        this.runTerminalLifecycle(stream)
      }
    } finally {
      settleTerminalDispatch()
    }
  }

  /** Drop a topic's queued steers on a non-clean terminal, surfacing the discard. Their persisted
   *  user rows stay in history as dangling messages the user can resend; surfacing those orphaned
   *  rows in the renderer is the renderer slice's responsibility, not handled here. */
  private dropPendingSteers(topicId: string, reason: 'aborted' | 'error'): void {
    this.completedBatchTasks.delete(topicId)
    this.failedCompletionAttempts.delete(topicId)
    const dropped = this.pendingSteers.get(topicId)
    if (dropped?.length) {
      logger.warn('Dropping queued steers without answering', {
        topicId,
        reason,
        droppedIds: dropped.map((item) => item.userMessageId)
      })
    }
    this.pendingSteers.delete(topicId)
  }

  /**
   * Surface a stream error to a topic's transport subscribers WITHOUT mutating execution
   * state or re-running persistence. Used when terminal persistence fails: the DB row is driven
   * to `error` separately and the original terminal event is suppressed. Persistence listeners
   * are skipped because they just failed and would loop. No-op once the stream has drained.
   */
  broadcastTopicError(topicId: string, modelId: ExecutionId | undefined, error: SerializedError): void {
    const dispatch = this.persistenceDispatchContext.getStore()
    const stream = dispatch?.stream.topicId === topicId ? dispatch.stream : this.activeStreams.get(topicId)
    if (!stream) return
    const original = dispatch?.stream === stream ? dispatch.result : undefined
    const exec = modelId ? stream.executions.get(modelId) : undefined
    const isTopicDone = original?.isTopicDone ?? !isLiveStatus(stream.status)
    const result: StreamErrorResult = {
      ...original,
      error,
      persistence: {
        status: 'failed',
        failure: toExecutionFailure(error, original ? original.modelId : modelId, 'host')
      },
      status: 'error',
      modelId: original ? original.modelId : modelId,
      attemptId: original ? original.attemptId : exec?.attemptId,
      userMessageId: original ? original.userMessageId : exec?.userMessageId,
      ...(isTopicDone
        ? { topicAttemptWatermark: original ? original.topicAttemptWatermark : this.getTopicAttemptWatermark(stream) }
        : {}),
      anchorMessageId: original ? original.anchorMessageId : exec?.anchorMessageId,
      isTopicDone
    }
    const holdTopicNotification =
      dispatch?.holdTopicNotification ||
      Boolean(this.heldPublications.get(topicId)?.settlement) ||
      (isAgentSessionTopic(topicId) &&
        application.get('AgentSessionRuntimeService').hasUnhandedTurnReservation(extractAgentSessionId(topicId)))
    const held = this.heldPublications.get(topicId)
    if (holdTopicNotification && held?.stream === stream) held.result = result
    for (const listener of stream.listeners.values()) {
      if (listener.terminalPhase) continue
      if (holdTopicNotification && !(listener instanceof TopicMessageProjection)) continue
      if (isTopicDone && !(listener instanceof TopicMessageProjection) && !this.claimTopicTerminal(stream, listener))
        continue
      if (!this.claimExecutionTerminal(stream, listener, result.attemptId)) continue
      try {
        void listener.onError(result)
      } catch (err) {
        logger.warn('broadcastTopicError listener threw', { topicId, err })
      }
    }
  }

  hasHeldPublication(topicId: string): boolean {
    return this.heldPublications.has(topicId)
  }

  getHeldPublicationTurnId(topicId: string): string | undefined {
    return this.heldPublications.get(topicId)?.streamTurnId
  }

  settleHeldTopicStream(input: {
    topicId: string
    expectedStreamTurnId: string
    outcome: { status: 'aborted' } | { status: 'error'; error: SerializedError }
  }): boolean {
    const held = this.heldPublications.get(input.topicId)
    const registered = this.activeStreams.get(input.topicId)
    const published = application.get('CacheService').getShared(`topic.stream.statuses.${input.topicId}`)
    if (
      !held ||
      held.streamTurnId !== input.expectedStreamTurnId ||
      (registered
        ? registered !== held.stream
        : published?.turnId !== input.expectedStreamTurnId || !isLiveStatus(published.status)) ||
      !['done', 'aborted', 'error'].includes(held.stream.status)
    )
      return false
    const canSettle = (): boolean =>
      this.heldPublications.get(input.topicId) === held &&
      this.activeStreams.get(input.topicId) === registered &&
      application.get('CacheService').getShared(`topic.stream.statuses.${input.topicId}`)?.turnId ===
        published?.turnId &&
      ['done', 'aborted', 'error'].includes(held.stream.status) &&
      (!isAgentSessionTopic(input.topicId) ||
        !application.get('AgentSessionRuntimeService').hasUnhandedTurnReservation(extractAgentSessionId(input.topicId)))
    if (!canSettle()) return false
    if (held.settlement) return true
    const predecessor = this.terminalDispatchInFlight.get(input.topicId)?.settled
    held.settlement = Promise.resolve()
      .then(async () => {
        await predecessor
        if (!canSettle()) return
        const release = this.beginTerminalDispatch(input.topicId)
        const context = { topicId: input.topicId, active: true }
        try {
          const result = {
            ...held.result,
            isTopicDone: true,
            topicAttemptWatermark: this.getTopicAttemptWatermark(held.stream)
          }
          const listeners = [...held.stream.listeners.values()]
          const orderedListeners = [
            ...listeners.filter(
              (listener) => listener.terminalPhase === undefined && !(listener instanceof TopicMessageProjection)
            ),
            ...listeners.filter((listener) => listener.terminalPhase === 'cleanup')
          ]
          for (const listener of orderedListeners) {
            if (!canSettle()) break
            try {
              if (!listener.isAlive()) continue
              if (!canSettle()) break
              if (!this.claimTopicTerminal(held.stream, listener)) continue
              await this.heldDispatchContext.run(context, async () => {
                if (held.result?.status === 'error')
                  await listener.onError({ ...result, ...held.result, isTopicDone: true })
                else if (input.outcome.status === 'aborted') await listener.onPaused({ ...result, status: 'paused' })
                else await listener.onError({ ...result, status: 'error', error: input.outcome.error })
              })
            } catch (error) {
              logger.warn('Held topic listener failed', { topicId: input.topicId, listenerId: listener.id, error })
            }
          }
        } finally {
          try {
            if (canSettle()) {
              held.stream.status = held.result?.status === 'error' ? 'error' : input.outcome.status
              this.runTerminalLifecycle(held.stream)
            }
          } finally {
            context.active = false
            release()
          }
        }
      })
      .catch((error) => logger.warn('Held topic settlement failed', { topicId: input.topicId, error }))
      .finally(() => {
        held.settlement = undefined
      })
    return true
  }

  /**
   * Settle a topic stream that a chaining turn kept alive (`isTopicDone=false`, terminal lifecycle
   * skipped) when the agent runtime's queued continuation could NOT be launched — e.g. its drain
   * re-check found the agent model deleted. `broadcastTopicError` alone only notifies current
   * subscribers: it leaves the held stream in `activeStreams` with its terminal lifecycle un-run, so
   * the cross-window status cache stays `streaming` and a re-attaching window still sees the stale
   * prior turn as live. Surface the error to transport subscribers (persistence skipped — the
   * continuation turn never opened), write the terminal status, and run the terminal lifecycle so the
   * status cache settles and the stream is evicted. Mirrors the chat path's `failChatContinuation`.
   */
  terminateHeldTopicStream(topicId: string, modelId: ExecutionId | undefined, error: SerializedError): void {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return
    const exec = modelId ? stream.executions.get(modelId) : undefined
    const result: StreamErrorResult = {
      error,
      status: 'error',
      modelId,
      attemptId: exec?.attemptId,
      topicAttemptWatermark: this.getTopicAttemptWatermark(stream),
      anchorMessageId: exec?.anchorMessageId,
      isTopicDone: true
    }
    for (const listener of stream.listeners.values()) {
      if (
        listener.terminalPhase === 'persistence' ||
        listener.terminalPhase === 'runtime' ||
        listener.id.startsWith('persistence:') ||
        listener instanceof TopicMessageProjection ||
        !this.claimTopicTerminal(stream, listener)
      )
        continue
      try {
        void listener.onError(result)
      } catch (err) {
        logger.warn('terminateHeldTopicStream listener threw', { topicId, err })
      }
    }
    if (this.activeStreams.get(topicId) !== stream) return
    stream.status = 'error'
    this.runTerminalLifecycle(stream)
  }

  /** Counts a terminal dispatch in flight for the topic; the returned release settles the topic once every
   *  counted dispatch has released. Synchronous on both ends so the terminal handlers keep their timing. */
  private beginTerminalDispatch(topicId: string): () => void {
    let gate = this.terminalDispatchInFlight.get(topicId)
    if (!gate) {
      let release!: () => void
      const settled = new Promise<void>((resolve) => {
        release = resolve
      })
      gate = { pending: 0, settled, release }
      this.terminalDispatchInFlight.set(topicId, gate)
    }
    const inFlight = gate
    inFlight.pending += 1
    let released = false
    return () => {
      if (released) return
      released = true
      inFlight.pending -= 1
      if (inFlight.pending > 0) return
      if (this.terminalDispatchInFlight.get(topicId) === inFlight) this.terminalDispatchInFlight.delete(topicId)
      inFlight.release()
    }
  }

  /** Chat defers 30 s, prompt evicts immediately. */
  private runTerminalLifecycle(stream: ActiveStream): void {
    if (this.hasTerminalPersistenceInFlight(stream.topicId)) {
      stream.terminalLifecyclePending = true
      return
    }
    stream.terminalLifecyclePending = false
    if (this.heldPublications.get(stream.topicId)?.stream === stream) this.heldPublications.delete(stream.topicId)
    stream.lifecycle.onTerminal(stream)
    if (stream.status !== 'awaiting-approval') {
      this.completedBatchTasks.delete(stream.topicId)
      this.failedCompletionAttempts.delete(stream.topicId)
    }
    stream.lifecycle.cleanup(stream, () => {
      if (this.activeStreams.get(stream.topicId) === stream) {
        this.activeStreams.delete(stream.topicId)
        this.releaseProjection(stream.topicId)
      }
    })
  }

  /** Drain-dedup + microtask defer for the steer continuation. Mirrors `scheduleNextTurn`.
   *  The launch promise is registered into `inFlightChatContinuations` SYNCHRONOUSLY — the
   *  caller runs inside a settling loopPromise, so a drain that just awaited that loop must
   *  see the pending launch on its next collect, not miss it behind the microtask. */
  private scheduleNextChatTurn(topicId: string): void {
    if (this.startingNextChatTopicIds.has(topicId)) return
    this.startingNextChatTopicIds.add(topicId)
    const launch = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        void this.startNextChatTurn(topicId)
          .catch((error) => logger.error('Failed to start chat steer continuation', { topicId, error }))
          .finally(() => {
            this.startingNextChatTopicIds.delete(topicId)
            this.inFlightChatContinuations.delete(topicId)
            resolve()
          })
      })
    })
    this.inFlightChatContinuations.set(topicId, launch)
  }

  /**
   * Open a fresh assistant turn answering the head of the steer queue. Carries the finished turn's
   * renderer listeners forward so the continuation streams to the same windows; persistence/trace
   * listeners are rebuilt by `prepareDispatch`. Mirrors `AgentSessionRuntimeService.startNextTurn`.
   */
  private async startNextChatTurn(topicId: string): Promise<void> {
    // Write-quiesce: suppress the launch before consuming the queue head — the steer stays
    // queued (its user row is already persisted) and the last hold's disposal re-kicks it.
    if (this.isWriteQuiesced) {
      this.suppressedChatContinuationTopicIds.add(topicId)
      return
    }
    const queue = this.pendingSteers.get(topicId)
    const pending = queue?.[0]
    if (!pending) {
      this.pendingSteers.delete(topicId)
      return
    }

    const previous = this.activeStreams.get(topicId)
    // Never evict a still-live/unsettled stream: its terminal hook hasn't run, so evicting would
    // strand the partial-output persistence (`onExecutionPaused` early-returns on a missing stream).
    // Let that hook drive — it chains on a clean done or drops on abort/error.
    if (previous && isLiveStatus(previous.status)) return

    // Commit to consuming the head only now that we're actually going to dispatch it.
    queue.shift()
    if (queue.length === 0) this.pendingSteers.delete(topicId)

    const carried = previous ? [...previous.listeners.values()].filter(isRendererListener) : []
    if (previous) this.evictStream(topicId)

    const { userMessageId, reasoningEffort, serviceTier, fastMode } = pending
    const req: MainDispatchRequest = {
      trigger: 'steer-continuation',
      topicId,
      userMessageId,
      reasoningEffort,
      serviceTier,
      fastMode
    }
    try {
      await this.dispatch(carried[0] ?? nullStreamListener, req)
    } catch (error) {
      // The continuation never opened (steer row deleted, no default model configured, SQLITE_BUSY …).
      // `onExecutionDone`'s chaining path already skipped the terminal lifecycle and we evicted the
      // prior stream, so the topic would otherwise stay `streaming` forever (Stop becomes a no-op,
      // every window spins). Surface the failure and write a terminal status. Don't re-queue — a
      // retry just re-fails, mirroring the agent runtime's `startNextTurn` failure path.
      logger.error('Chat steer continuation failed to launch', { topicId, userMessageId, error })
      if (previous) this.failChatContinuation(previous, carried, serializeError(error))
      return
    }
    // Re-attach any other windows that were on the prior turn (single subscriber goes through
    // `dispatch`; the rest catch up via buffer replay).
    for (const listener of carried.slice(1)) this.addListener(topicId, listener)
  }

  /**
   * A queued steer continuation could not be launched after the prior turn was already evicted.
   * Surface the error to the carried renderer windows and write a terminal status so the topic's
   * status cache drops out of `streaming`; drop the rest of the queue (its rows stay resendable).
   * Persistence listeners are skipped — they belong to a turn that never opened. Mirrors the agent
   * runtime's `broadcastTopicError` + terminal mark.
   */
  private failChatContinuation(previous: ActiveStream, carried: StreamListener[], error: SerializedError): void {
    const result: StreamErrorResult = {
      error,
      status: 'error',
      modelId: undefined,
      topicAttemptWatermark: this.getTopicAttemptWatermark(previous),
      isTopicDone: true
    }
    for (const listener of carried) {
      if (listener.id.startsWith('persistence:')) continue
      try {
        void listener.onError(result)
      } catch (err) {
        logger.warn('failChatContinuation listener threw', { topicId: previous.topicId, err })
      }
    }
    previous.status = 'error'
    previous.lifecycle.onTerminal(previous)
    this.dropPendingSteers(previous.topicId, 'error')
  }

  // ── Public: inspection snapshot ───────────────────────────────────

  /** Returns `undefined` for never-opened or grace-period-expired topics. */
  inspect(topicId: string): TopicSnapshot | undefined {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return undefined

    const executions: ExecutionSnapshot[] = []
    for (const exec of stream.executions.values()) {
      executions.push({
        modelId: exec.modelId,
        attemptId: exec.attemptId,
        status: exec.status,
        anchorMessageId: exec.anchorMessageId,
        seedFromEmpty: exec.seedFromEmpty,
        abortSignal: exec.abortController.signal,
        bufferedChunkCount: exec.buffer.length,
        droppedChunks: exec.droppedChunks,
        siblingsGroupId: exec.siblingsGroupId,
        finalMessage: exec.readMessage?.() ?? exec.finalMessage,
        timings: { ...exec.timings }
      })
    }

    return {
      topicId: stream.topicId,
      status: stream.status,
      isMultiModel: stream.isMultiModel,
      listenerIds: [...stream.listeners.keys()],
      executions
    }
  }

  // ── Public: attach / detach ──────────────────────────────────────
  // Registered as IPC handlers in `onInit`. Public so tests can drive
  // the same code path with a fake `WebContents`-shaped sender.

  attach(sender: Electron.WebContents, req: AiStreamAttachRequest): AiStreamAttachResponse {
    const stream = this.activeStreams.get(req.topicId)
    if (!stream) return { status: 'not-found' }
    // Prompt-stream lifecycle returns false here — re-attach is meaningless
    // for one-shot ad-hoc streams, and the listener was already consumed by
    // the original caller.
    if (!stream.lifecycle.canAttach(stream)) return { status: 'not-found' }

    if (stream.status === 'done' || stream.status === 'aborted') {
      // Map per-execution finalMessages so multi-model topics can rebuild
      // every sibling — not just the first. `finalMessage` (singular) is a
      // backwards-compat convenience pointing at the first iteration; both
      // are undefined-safe when the stream errored before any execution
      // accumulated content.
      const finalMessages: Partial<Record<ExecutionId, CherryUIMessage>> = {}
      let firstFinalMessage: CherryUIMessage | undefined
      for (const exec of stream.executions.values()) {
        const message = exec.readMessage?.() ?? exec.finalMessage
        if (!message) continue
        const finalMessage = projectStreamMessageForRenderer(req.topicId, message)
        finalMessages[exec.modelId] = finalMessage
        if (!firstFinalMessage) firstFinalMessage = finalMessage
      }
      return {
        status: stream.status === 'aborted' ? 'paused' : 'done',
        finalMessage: firstFinalMessage,
        finalMessages
      }
    }
    if (stream.status === 'error') {
      // Pick the first execution that surfaced an error; undefined when no
      // execution recorded one (rare — implies the stream entered the error
      // state via a topic-level path with no per-exec error attached).
      let firstError: SerializedError | undefined
      for (const exec of stream.executions.values()) {
        if (exec.error) {
          firstError = exec.error
          break
        }
      }
      return { status: 'error', error: firstError }
    }

    // Reconnect: compact-replay each execution's buffer in isolation so
    // text-delta / reasoning-delta merging stays per-execution.
    const listener = new WebContentsListener(sender, req.topicId)
    const previous = stream.listeners.get(listener.id)
    // A coalesced delta must not straddle the replay cutoff, including for existing consumers.
    if (previous instanceof WebContentsListener) previous.flushPending()
    stream.listeners.set(listener.id, listener)

    const totalDropped = [...stream.executions.values()].reduce((sum, exec) => sum + exec.droppedChunks, 0)
    if (totalDropped > 0) {
      logger.warn('attach: replay has gaps due to buffer overflow', {
        topicId: req.topicId,
        droppedChunks: totalDropped
      })
    }

    const bufferedChunks: StreamChunkPayload[] = []
    const replayThrough: Record<number, number> = {}
    const replayFrom: Record<number, number> = {}
    for (const exec of stream.executions.values()) {
      replayThrough[exec.attemptId] = exec.sequence
      const first = exec.buffer[0]
      replayFrom[exec.attemptId] = first?.firstSequence ?? first?.sequence ?? exec.sequence + 1
      bufferedChunks.push(
        ...buildCompactReplay(exec.buffer, this.config.maxDeltaBytes).map(projectStreamChunkPayloadForRenderer)
      )
    }
    return { status: 'attached', bufferedChunks, replayThrough, replayFrom }
  }

  detach(sender: Electron.WebContents, req: AiStreamDetachRequest): void {
    this.removeListener(req.topicId, `wc:${sender.id}:${req.topicId}`)
  }

  /** Full output of a deferred tool call, while the stream that produced it is still active. */
  getDeferredToolOutput(
    topicId: string,
    toolCallId: string,
    messageId?: string,
    partId?: string
  ): { found: true; output: unknown } | { found: false } {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return { found: false }

    for (const exec of stream.executions.values()) {
      if (exec.persistence?.status === 'saved') continue
      if (messageId && messageId !== exec.anchorMessageId && messageId !== exec.finalMessage?.id) continue
      const acceptedId = messageId ?? exec.anchorMessageId ?? exec.finalMessage?.id
      if (exec.sourceKind === 'messages') {
        const message = exec.readMessage?.() ?? exec.finalMessage
        const part = partId
          ? message?.parts[message.partIds?.indexOf(partId) ?? -1]
          : message?.parts.find((part) => isToolUIPart(part) && part.toolCallId === toolCallId)
        if (
          !part ||
          !isToolUIPart(part) ||
          part.toolCallId !== toolCallId ||
          (part.state !== 'output-available' && part.state !== 'output-error')
        )
          continue
        const output = toolResultValue(part)
        if (isDeferredToolOutput(output)) continue
        if (part.state === 'output-error') return { found: true, output }
        const accepted = acceptedId && exec.acceptedToolResults?.get(acceptedId, toolCallId)
        return accepted && accepted.found ? accepted : { found: true, output }
      }
      const accepted = acceptedId && exec.acceptedToolResults?.get(acceptedId, toolCallId)
      if (accepted && accepted.found) return accepted
      if (exec.deferredOutputs?.has(toolCallId)) {
        return { found: true, output: exec.deferredOutputs.get(toolCallId) }
      }
    }
    return { found: false }
  }

  // ── Internal helpers ──────────────────────────────────────────────

  /**
   * Loop: pull chunks from `AiService.streamText`, tee into broadcast +
   * `readUIMessageStream` accumulator (writes each snapshot to
   * `exec.finalMessage`), signal terminal status. See pipeStreamLoop.
   */
  private createAndLaunchExecution(
    topicId: string,
    modelId: ExecutionId,
    request: ManagedAiStreamRequest,
    siblingsGroupId?: number,
    runtimeTimingSeed?: MessageRuntimeTiming,
    seedFromEmpty?: boolean,
    rootSpan?: Span,
    abortController?: AbortController,
    compactionAnchors?: readonly CompactionAnchor[],
    resumeApproval = false
  ): StreamExecution {
    // `loopPromise` is overwritten right after launch; initialise to a resolved sentinel
    // so the `exec` object reference is stable inside the arrow function below.
    const userTaskId = request.messages?.findLast((message) => message.role === 'user')?.id
    const exec: StreamExecution = {
      modelId,
      taskIds: request.taskIds ?? (userTaskId ? [userTaskId] : undefined),
      userMessageId:
        request.runtime?.kind === 'agent-session'
          ? request.messages?.findLast((message) => message.role === 'user')?.id
          : undefined,
      attemptId: ++this.nextExecutionAttemptSequence,
      anchorMessageId: request.messageId,
      compactionAnchors: compactionAnchors?.map((anchor) => ({ ...anchor, insertIndex: 0 })),
      nativeTurnId: request.runtime?.kind === 'agent-session' ? request.runtime.turnId : undefined,
      seedFromEmpty,
      abortController: abortController ?? new AbortController(),
      status: 'streaming',
      buffer: [],
      sequence: 0,
      droppedChunks: 0,
      siblingsGroupId,
      timings: { startedAt: performance.now() },
      runtimeTiming: new MessageRuntimeTimingCollector(runtimeTimingSeed),
      loopPromise: Promise.resolve(),
      rootSpan
    }

    const launchLoop = rootSpan
      ? () =>
          otelContext.with(trace.setSpan(otelContext.active(), rootSpan), () =>
            this.runExecutionLoop(topicId, modelId, request, exec)
          )
      : () => this.runExecutionLoop(topicId, modelId, request, exec)

    const activity = application.get('RuntimeActivityService').begin(`ai:stream:${topicId}:${modelId}`)
    if (request.messageId && request.runtime?.kind !== 'agent-session' && !request.utilityTask) {
      exec.providerExchangeAttempt = beginProviderExchangeAttempt(
        topicId,
        request.messageId,
        exec.attemptId,
        resumeApproval
      )
    }
    exec.loopPromise = withProviderExchangeAttempt(exec.providerExchangeAttempt, launchLoop)
      .catch((err) => {
        // Defensive funnel for sync throws (e.g. `streamText` rejects before returning a stream).
        return this.onExecutionError(topicId, modelId, serializeError(err), exec, err)
      })
      .finally(() => {
        finishProviderExchangeAttempt(exec.providerExchangeAttempt, false)
        activity.dispose()
      })

    return exec
  }

  private async runExecutionLoop(
    topicId: string,
    modelId: ExecutionId,
    request: ManagedAiStreamRequest,
    exec: StreamExecution
  ): Promise<void> {
    const aiService = application.get('AiService')
    const signal = exec.abortController.signal
    const notifyContent = (active: ActiveStream, deliver: (sink: NonNullable<StreamListener['content']>) => void) => {
      for (const [id, listener] of active.listeners) {
        if (!listener.isAlive()) {
          active.listeners.delete(id)
          continue
        }
        try {
          if (listener.content) deliver(listener.content)
        } catch (err) {
          logger.warn('Content listener threw', { topicId, listenerId: id, err })
        }
      }
    }
    const finishToolApproval = (toolCallId: string) => {
      exec.pendingApprovalToolCallIds?.delete(toolCallId)
      exec.runtimeTiming.finishApproval({ toolCallId })
    }
    const publishMessage = (message: CherryUIMessage) => {
      const current = withResolvedApprovals(withCompactionAnchors(message, exec), exec)
      if (exec.sourceKind !== 'messages') exec.finalMessage = current
      this.projections.get(topicId)?.accumulate(modelId, exec.attemptId, current)
      const active = this.activeStreams.get(topicId)
      if (!active || active.executions.get(modelId) !== exec) return
      const hadPending = !!exec.pendingApprovalToolCallIds?.size
      for (const part of message.parts) if (hasToolOutcome(part)) finishToolApproval(part.toolCallId)
      if (hadPending && !exec.pendingApprovalToolCallIds?.size) active.lifecycle.onApprovalPendingChanged(active)
      notifyContent(active, (sink) => sink.snapshot(current, source.kind))
    }

    let source: AiStreamSource
    try {
      // Pre-stream rejection (model resolution, param build) routes through
      // the error path with no half-open stream to tear down.
      // `signal` is injected here because it's not IPC-serialisable.
      source = await aiService.streamText({
        ...request,
        requestOptions: { ...request.requestOptions, signal },
        runtimeTimingSink: exec.runtimeTiming.sink,
        // Compaction runs deep inside param-build / the tool loop, where the
        // turn's chunk sink isn't reachable; hand it down as a closure (same
        // shape as runtimeTimingSink) so the UI can show "compacting".
        compactionSink: (anchorId, data) => {
          // Broadcast for the live indicator…
          this.onChunk(topicId, modelId, { type: 'data-compaction-anchor', id: anchorId, data }, exec)
          // …and record it, because the broadcast branch is NOT the accumulator
          // branch (pipeStreamLoop tees the stream), so nothing here would
          // otherwise reach the persisted message.
          const anchors = (exec.compactionAnchors ??= [])
          const existing = anchors.find((a) => a.id === anchorId)
          if (existing) existing.data = data
          else {
            const insertIndex = exec.finalMessage?.parts.filter((p) => p.type !== 'data-compaction-anchor').length ?? 0
            anchors.push({ id: anchorId, data, insertIndex })
          }
          const current = ensureTerminalFinalMessage(exec)
          this.projections.get(topicId)?.accumulate(modelId, exec.attemptId, current)
        }
      })
    } catch (err) {
      if (signal.aborted && (exec.status === 'streaming' || err === signal.reason || isAbortError(err))) {
        if (exec.status === 'streaming') exec.status = 'aborted'
        await this.onExecutionPaused(topicId, modelId, exec)
        return
      }
      if (!signal.aborted) {
        logAiFailure(
          logger,
          'streamText failed before stream start',
          err,
          'chat.stream.start',
          classifyAiSdkFailure(err),
          { topicId, modelId, err: chatErrorContext(err) }
        )
      }
      await this.onExecutionError(topicId, modelId, serializeError(err), exec, err)
      return
    }

    exec.sourceKind = source.kind

    // Idle-chunk timer; on timeout aborts `exec.abortController`, which the
    // upstream AI SDK request is already wired to. Caller override via
    // `requestOptions.timeout`; otherwise `CHAT_STREAM_IDLE_TIMEOUT_MS`.
    const timeoutMs = request.requestOptions?.timeout ?? CHAT_STREAM_IDLE_TIMEOUT_MS
    let result: Awaited<ReturnType<typeof pipeStreamLoop>>
    if (source.kind === 'messages') {
      const { stream, idle } = withIdleTimeout(source.stream, exec.abortController, timeoutMs)
      const initial = omit(ensureTerminalFinalMessage(exec), ['parts', 'partIds'])
      let header = initial
      exec.readMessage = () =>
        withResolvedApprovals(withCompactionAnchors(materializeAgentMessage(header, source.readParts()), exec), exec)
      this.projections
        .get(topicId)
        ?.readAgentFrom(modelId, exec.attemptId, () => exec.readMessage?.() ?? exec.finalMessage)
      const resetIdle = () =>
        idle.reset(exec.pendingApprovalToolCallIds?.size ? this.config.approvalIdleTimeoutMs : timeoutMs)
      result = await pipeMessageStream(
        { ...source, stream },
        signal,
        initial,
        (message) => {
          publishMessage(message)
          resetIdle()
        },
        (chunk, metadata) => {
          this.onChunk(topicId, modelId, chunk, exec)
          if (metadata) {
            header = { ...header, metadata }
            this.projections.get(topicId)?.refreshAgentMessage(modelId, exec.attemptId)
          }
          resetIdle()
        },
        (change) => {
          resetIdle()
          const active = this.activeStreams.get(topicId)
          const projection = this.projections.get(topicId)
          if (change.type === 'part-put' && change.terminalPatch) {
            projection?.relayAgentPart(modelId, exec.attemptId, change.terminalPatch)
          } else if (change.type === 'part-put' || change.type === 'part-add') {
            const { patch, ref } = projectAgentNonTextPart(topicId, change)
            projection?.relayAgentPart(modelId, exec.attemptId, patch)
            if (ref) projection?.invalidateToolResults([ref])
            const hadPending = !!exec.pendingApprovalToolCallIds?.size
            const { part } = change
            if (hasToolOutcome(part)) finishToolApproval(part.toolCallId)
            if (active && hadPending && !exec.pendingApprovalToolCallIds?.size)
              active.lifecycle.onApprovalPendingChanged(active)
          } else projection?.relayAgentPart(modelId, exec.attemptId, change)
          if (active?.executions.get(modelId) === exec) notifyContent(active, (sink) => sink.part(change))
        }
      )
      if (result.finalMessage)
        exec.finalMessage = withResolvedApprovals(withCompactionAnchors(result.finalMessage, exec), exec)
      exec.readMessage = undefined
    } else {
      const { stream: idleStream, idle } = withIdleTimeout(source.stream, exec.abortController, timeoutMs)
      const lastIncoming = request.messages?.at(-1)
      result = await pipeStreamLoop(withReasoningTimingMetadata(idleStream), signal, {
        onChunk: (chunk) => {
          this.onChunk(topicId, modelId, chunk, exec)
          if (exec.pendingApprovalToolCallIds?.size) idle.reset(this.config.approvalIdleTimeoutMs)
        },
        accumulatorSeed: lastIncoming?.role === 'assistant' ? (lastIncoming as CherryUIMessage) : undefined,
        onAccumulatedSnapshot: publishMessage
      })
    }

    exec.timings.completedAt = result.broadcastCompletedAt

    if (signal.reason instanceof StreamIdleTimeoutError) {
      request.requestOptions?.onModelTransportFailure?.('interrupted')
    }

    if (result.accumulationError !== undefined) {
      logAiFailure(
        logger,
        'Message accumulation failed',
        result.accumulationError.error,
        'chat.stream.accumulate',
        { source: 'application', kind: 'defect', reason: 'message_accumulation_failed', outcome: 'failed' },
        { topicId, modelId, err: chatErrorContext(result.accumulationError.error) }
      )
    }

    if (result.threw !== undefined) {
      const abortShaped = signal.aborted && (result.threw.error === signal.reason || isAbortError(result.threw.error))
      if (abortShaped) {
        logger.debug('Execution aborted', { topicId, modelId, reason: signal.reason })
      } else {
        logAiFailure(
          logger,
          'AI stream error',
          result.threw.error,
          'chat.stream.consume',
          classifyAiSdkFailure(result.threw.error),
          {
            topicId,
            modelId,
            attemptId: exec.attemptId,
            stage: 'response-stream',
            origin: 'throw',
            cause: chatErrorContext(result.threw.error),
            ...(result.streamErrorText !== undefined
              ? { chunk: chatErrorContext({ message: result.streamErrorText }) }
              : {})
          }
        )
      }
      const fromThrow = serializeError(result.threw.error)
      const serialized =
        result.streamErrorText !== undefined &&
        !signal.aborted &&
        !hasHttpMetadata(fromThrow) &&
        !fromThrow.providerErrorCategory &&
        !fromThrow.i18nKey &&
        fromThrow.errorSource !== 'local'
          ? errorFromStreamChunk(result.streamErrorText)
          : fromThrow
      if (fromThrow.reportingHandled === true) serialized.reportingHandled = true
      if (typeof fromThrow.providerId === 'string' && !serialized.providerId)
        serialized.providerId = fromThrow.providerId
      if (typeof fromThrow.modelId === 'string' && !serialized.modelId) serialized.modelId = fromThrow.modelId
      if (!abortShaped) serialized.streamStage = 'response-stream'
      await this.onExecutionError(topicId, modelId, serialized, exec, result.threw.error)
      return
    }

    if (signal.aborted) {
      // The idle-timeout path aborts `exec.abortController` directly (via `withIdleTimeout`)
      // without going through `abort()`, so `exec.status` is still 'streaming' on this clean
      // exit. Promote it so the truncated reply is persisted as `paused`, not `success`
      // (onExecutionPaused is a no-op unless status is 'aborted').
      if (exec.status === 'streaming') exec.status = 'aborted'
      await this.onExecutionPaused(topicId, modelId, exec)
    } else if (result.streamErrorText !== undefined) {
      logger.error('AI stream error', {
        topicId,
        modelId,
        attemptId: exec.attemptId,
        stage: 'response-stream',
        origin: 'error-chunk',
        cause: chatErrorContext({ name: 'StreamError', message: result.streamErrorText })
      })
      await this.onExecutionError(topicId, modelId, errorFromStreamChunk(result.streamErrorText), exec)
    } else if (result.accumulationError !== undefined) {
      const error = serializeError(result.accumulationError.error)
      error.executionFailure = toExecutionFailure(error, modelId, 'host')
      await this.onExecutionError(topicId, modelId, error, exec)
    } else {
      await this.onExecutionDone(topicId, modelId, exec)
    }
  }

  /** Broadcast done for a single execution to all topic listeners. */
  private async broadcastExecutionDone(
    stream: ActiveStream,
    exec: StreamExecution,
    isTopicDone = true
  ): Promise<StreamDoneResult | StreamPausedResult | StreamErrorResult> {
    const result: StreamDoneResult = {
      finalMessage: exec.finalMessage,
      userMessageId: exec.userMessageId,
      status: 'success',
      modelId: exec.modelId,
      attemptId: exec.attemptId,
      ...(isTopicDone ? { topicAttemptWatermark: this.getTopicAttemptWatermark(stream) } : {}),
      anchorMessageId: exec.anchorMessageId,
      isTopicDone,
      // Snapshot timings so listeners see a stable copy even if the
      // execution object is mutated after dispatch.
      timings: { ...exec.timings },
      runtimeTiming: exec.runtimeTiming.snapshot()
    }
    const effectiveResult = await this.dispatchToListeners(stream, exec, result)
    this.emitUnsuccessfulExecution(stream, exec, effectiveResult)
    return effectiveResult
  }

  private async broadcastExecutionPaused(
    stream: ActiveStream,
    exec: StreamExecution,
    isTopicDone = true,
    holdTopicNotification = false
  ): Promise<StreamPausedResult> {
    const result: StreamPausedResult = {
      finalMessage: exec.finalMessage,
      status: 'paused',
      reason: typeof exec.abortController.signal.reason === 'string' ? exec.abortController.signal.reason : undefined,
      userMessageId: exec.userMessageId,
      modelId: exec.modelId,
      attemptId: exec.attemptId,
      ...(isTopicDone ? { topicAttemptWatermark: this.getTopicAttemptWatermark(stream) } : {}),
      anchorMessageId: exec.anchorMessageId,
      isTopicDone,
      timings: { ...exec.timings },
      runtimeTiming: exec.runtimeTiming.snapshot()
    }
    await this.dispatchToListeners(stream, exec, result, undefined, holdTopicNotification)
    this.emitUnsuccessfulExecution(stream, exec, result)
    return result
  }

  private emitUnsuccessfulExecution(
    stream: ActiveStream,
    exec: StreamExecution,
    result: StreamDoneResult | StreamPausedResult | StreamErrorResult
  ): void {
    if (!stream.isPersistentConversation || stream.hasTaskResultOwner) return
    const failure = result.persistence?.status === 'failed' ? result.persistence.failure : undefined
    if (!failure && result.status !== 'error' && result.status !== 'paused') return
    const reason: unknown = exec.abortController.signal.reason
    const status =
      failure || result.status === 'error'
        ? 'failed'
        : reason === 'user-requested' || reason === 'remote-cancel' || reason === 'topic-cleared'
          ? 'cancelled'
          : 'interrupted'
    const timing = exec.runtimeTiming.snapshot()
    const finishedAt = timing.completedAt ?? Date.now()
    this._onConversationUnsuccessful.fire({
      topicId: stream.topicId,
      resultId: JSON.stringify([stream.topicId, stream.turnId, exec.modelId, exec.attemptId]),
      messageId: exec.anchorMessageId,
      status,
      finishedAt,
      durationMs: Math.max(0, finishedAt - timing.startedAt),
      errorSummary:
        failure?.message ??
        (result.status === 'error' ? toExecutionFailure(result.error, exec.modelId).message : undefined)
    })
  }

  private getTopicAttemptWatermark(stream: ActiveStream): number {
    // Valid because attempt ids come from the process-global monotonic sequence;
    // replacing a model entry therefore always fences every older attempt it displaced.
    let watermark = 0
    for (const execution of stream.executions.values()) watermark = Math.max(watermark, execution.attemptId)
    return watermark
  }

  private markCompletionFailed(topicId: string, attemptId: number): void {
    const failures = this.failedCompletionAttempts.get(topicId) ?? new Set<number>()
    failures.add(attemptId)
    this.failedCompletionAttempts.set(topicId, failures)
  }

  private claimExecutionTerminal(stream: ActiveStream, listener: StreamListener, attemptId?: number): boolean {
    if (attemptId === undefined) return true
    let listeners = this.executionTerminalListeners.get(stream)
    if (!listeners) {
      listeners = new WeakMap()
      this.executionTerminalListeners.set(stream, listeners)
    }
    let attempts = listeners.get(listener)
    if (!attempts) {
      attempts = new Set()
      listeners.set(listener, attempts)
    }
    if (attempts.has(attemptId)) return false
    attempts.add(attemptId)
    return true
  }

  private claimTopicTerminal(stream: ActiveStream, listener: StreamListener): boolean {
    let notified = this.topicTerminalListeners.get(stream)
    if (!notified) {
      notified = new WeakSet()
      this.topicTerminalListeners.set(stream, notified)
    }
    if (notified.has(listener)) return false
    notified.add(listener)
    return true
  }

  /**
   * Skips dead listeners and isolates throws. Persistence finishes before renderer/runtime
   * notification, while cleanup work remains last.
   */
  private async dispatchToListeners(
    stream: ActiveStream,
    exec: StreamExecution,
    result: StreamDoneResult | StreamPausedResult | StreamErrorResult,
    originalError?: unknown,
    holdTopicNotification = false
  ): Promise<StreamDoneResult | StreamPausedResult | StreamErrorResult> {
    const dead: string[] = []
    const listeners = [...stream.listeners]
    const orderedListeners = [
      ...listeners.filter(([, listener]) => listener.terminalPhase === 'persistence'),
      ...listeners.filter(([, listener]) => listener.terminalPhase === 'runtime'),
      ...listeners.filter(([, listener]) => listener.terminalPhase === undefined),
      ...listeners.filter(([, listener]) => listener.terminalPhase === 'cleanup')
    ]
    let suppressNotification = false
    let activeResult: StreamDoneResult | StreamPausedResult | StreamErrorResult = result

    for (const [id, listener] of orderedListeners) {
      const phase = listener.terminalPhase
      if (!listener.isAlive()) {
        dead.push(id)
        continue
      }
      if (suppressNotification && (phase === undefined || phase === 'runtime')) continue
      const deferredNotification =
        holdTopicNotification &&
        phase !== 'persistence' &&
        phase !== 'runtime' &&
        !(listener instanceof TopicMessageProjection)
      if (deferredNotification) continue
      if (
        result.isTopicDone &&
        phase !== 'persistence' &&
        !(listener instanceof TopicMessageProjection) &&
        !this.claimTopicTerminal(stream, listener)
      )
        continue
      if (!this.claimExecutionTerminal(stream, listener, result.attemptId)) continue
      const tracksPersistence = phase === 'persistence'
      if (tracksPersistence) {
        this.terminalPersistenceCounts.set(
          stream.topicId,
          (this.terminalPersistenceCounts.get(stream.topicId) ?? 0) + 1
        )
      }
      try {
        const invoke = () =>
          activeResult.status === 'success'
            ? listener.onDone(activeResult)
            : activeResult.status === 'paused'
              ? listener.onPaused(activeResult)
              : listener.onError(activeResult, stream.lifecycle === promptStreamLifecycle ? originalError : undefined)
        const dispatch = tracksPersistence
          ? this.persistenceDispatchContext.run({ stream, result, holdTopicNotification }, invoke)
          : invoke()
        exec.finalMessage = activeResult.finalMessage
        await dispatch
        if (tracksPersistence && activeResult.status === 'success' && activeResult.downgradedError) {
          const { error, failure } = activeResult.downgradedError
          exec.status = 'error'
          exec.error = error
          this.markCompletionFailed(stream.topicId, exec.attemptId)
          stream.completionFailed = true
          stream.status = this.computeTopicStatus(stream)
          const downgradedIsTopicDone = isAgentSessionTopic(stream.topicId)
            ? activeResult.isTopicDone
            : !isLiveStatus(stream.status)
          activeResult = {
            status: 'error',
            error,
            failure,
            finalMessage: activeResult.finalMessage,
            persistence: activeResult.persistence,
            userMessageId: activeResult.userMessageId,
            modelId: activeResult.modelId,
            attemptId: activeResult.attemptId,
            ...(downgradedIsTopicDone ? { topicAttemptWatermark: this.getTopicAttemptWatermark(stream) } : {}),
            anchorMessageId: activeResult.anchorMessageId,
            isTopicDone: downgradedIsTopicDone,
            timings: activeResult.timings,
            runtimeTiming: activeResult.runtimeTiming
          }
        }
      } catch (err) {
        if (phase === 'persistence' && err instanceof TerminalPersistenceError) {
          this.markCompletionFailed(stream.topicId, exec.attemptId)
          stream.completionFailed = true
          suppressNotification = true
          continue
        }
        logger.warn('Listener threw', { topicId: stream.topicId, listenerId: id, status: activeResult.status, err })
      } finally {
        exec.finalMessage = activeResult.finalMessage
        exec.persistence = activeResult.persistence
        if (tracksPersistence) {
          const remaining = (this.terminalPersistenceCounts.get(stream.topicId) ?? 1) - 1
          if (remaining === 0) this.terminalPersistenceCounts.delete(stream.topicId)
          else this.terminalPersistenceCounts.set(stream.topicId, remaining)
          if (remaining === 0 && stream.terminalLifecyclePending && this.activeStreams.get(stream.topicId) === stream) {
            this.runTerminalLifecycle(stream)
          }
        }
      }
    }
    if (exec.persistence?.status === 'saved') {
      exec.acceptedToolResults?.clear()
      exec.deferredOutputs?.clear()
      if (exec.sourceKind === 'messages' && isAgentSessionTopic(stream.topicId) && exec.finalMessage) {
        const header = omit(exec.finalMessage, ['parts', 'partIds'])
        const sessionId = extractAgentSessionId(stream.topicId)
        const messageId = exec.persistence.message.messageId
        exec.finalMessage = undefined
        exec.readMessage = () => {
          try {
            return materializeAgentMessage(
              header,
              agentSessionMessageService.getStoredMessageParts(sessionId, messageId)
            )
          } catch (error) {
            if (!isDataApiNotFoundError(error)) throw error
            return materializeAgentMessage(header, [])
          }
        }
      }
    }
    for (const id of dead) stream.listeners.delete(id)
    return activeResult
  }

  /**
   * Terminal topic status with tool-approval surface applied. The
   * `awaiting-approval` status is the cross-window pause indicator; the
   * continue stream's `onCreated → pending` broadcast clears it.
   * Guarded to terminal statuses so a still-streaming multi-model topic
   * isn't mis-flagged.
   */
  private resolveTerminalStatus(stream: ActiveStream): ActiveStream['status'] {
    const status = this.computeTopicStatus(stream)
    if (status === 'done' || status === 'aborted') {
      for (const exec of stream.executions.values()) {
        if (exec.pendingApprovalToolCallIds?.size) return 'awaiting-approval'
      }
    }
    return status
  }

  private computeTopicStatus(stream: ActiveStream): ActiveStream['status'] {
    let hasStreaming = false
    let hasError = false
    let allAborted = true

    for (const exec of stream.executions.values()) {
      if (exec.status === 'streaming') hasStreaming = true
      if (exec.status === 'error') hasError = true
      if (exec.status !== 'aborted') allAborted = false
    }

    if (hasStreaming) return stream.status === 'pending' ? 'pending' : 'streaming'
    if (allAborted) return 'aborted'
    if (hasError) return 'error'
    return 'done'
  }

  /** Immediate eviction (cancels grace-period timer if any). Used by `send` over previous-grace-period streams. */
  private evictStream(topicId: string): void {
    const stream = this.activeStreams.get(topicId)
    if (!stream) return
    if (stream.cleanupTimer) clearTimeout(stream.cleanupTimer)
    // Leak guard for executions whose terminal handler never fired; `endRootSpan` is idempotent.
    for (const exec of stream.executions.values()) {
      endRootSpan(exec, 'aborted')
    }
    this.activeStreams.delete(topicId)
    this.releaseProjection(topicId)
  }
}
