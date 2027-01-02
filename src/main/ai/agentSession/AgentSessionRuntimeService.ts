import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { type Span, SpanStatusCode } from '@opentelemetry/api'
import { isToolUIPart } from 'ai'
import { v7 as uuidv7 } from 'uuid'

import { application } from '@application'
import { hasProductInputId, runtimeId, type SubmitResult, type ThreadContextUsage } from '@cherrystudio/agent-runtime'
import { isAgentFullAccessMode, requiresPermissionConfirmation } from '@cherrystudio/agent-runtime/cli'
import type { AgentSessionContextRow } from '@data/db/schemas/agentSessionContext'
import type { DbOrTx } from '@data/db/types'
import { agentGlobalSkillService } from '@data/services/AgentGlobalSkillService'
import { agentProviderService } from '@data/services/AgentProviderService'
import { agentService } from '@data/services/AgentService'
import { agentSessionContextService as childContexts } from '@data/services/AgentSessionContextService'
import { AgentSessionEditError } from '@data/services/AgentSessionEditError'
import { agentSessionMessageService } from '@data/services/AgentSessionMessageService'
import { getAgentSessionHead, readAgentSessionAncestry } from '@data/services/agentSessionMessageTree'
import { agentSessionService } from '@data/services/AgentSessionService'
import type { SourceSnapshot } from '@data/services/AiUsageRecordService'
import { modelService } from '@data/services/ModelService'
import { providerService } from '@data/services/ProviderService'
import { attachErrorPartIfMissing } from '@data/services/utils/terminalSentinel'
import { loggerService } from '@logger'
import { AgentSessionForkOperations, readHistoryActions, type SessionForkArgs } from '@main/ai/agentSession/fork'
import {
  replaceMessagePartsWithDeferredToolMedia,
  saveCompletedMessagePartsWithDeferredToolMedia,
  saveMessageWithDeferredToolMedia
} from '@main/ai/agentSession/persistence/AgentSessionMessageWriter'
import { type IdleShellWakeupClaim, type ShellWakeupOwner } from '@main/ai/agentSession/shellCompletion'
import {
  createToolMediaBackfillJobHandler,
  enqueueToolMediaBackfill,
  TOOL_MEDIA_BACKFILL_JOB
} from '@main/ai/agentSession/tasks/toolMediaBackfillJobHandler'
import { resolveAgentContextWindow } from '@main/ai/runtime/agentContextWindow'
import type { NotifyChannel } from '@main/ai/runtime/agentMcpServers'
import type { RuntimeForkAnchor } from '@main/ai/runtime/fork'
import {
  extractStaleConversationId,
  isMissingNativeStorageError,
  isStaleResumeError
} from '@main/ai/runtime/staleResume'
import { resolveKnowledgeBaseScope } from '@main/ai/utils/knowledgeScope'
import { serializeError } from '@main/ai/utils/serializeError'
import { createAiUsageCaptureContext } from '@main/ai/utils/usageCapture'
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
import { t } from '@main/i18n'
import { terminalConversationId } from '@main/services/terminal/contracts'
import { topicNamingService } from '@main/services/TopicNamingService'
import { getFullChromeWindowInfos } from '@main/utils/fullChromeWindows'
import { MessagePartBody, asMessagePartId } from '@main/utils/MessagePartBody'
import { AGENT_RUNTIME_BUILTIN_COMMANDS } from '@shared/ai/agentRuntimeCapabilities'
import { AGENT_SESSION_API_RETRY_CACHE_KEY, type AgentSessionApiRetryInfo } from '@shared/ai/agentSessionApiRetry'
import {
  AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY,
  AGENT_SESSION_TASK_EVENTS_CACHE_KEY,
  type AgentSessionBackgroundTasks
} from '@shared/ai/agentSessionBackgroundTasks'
import {
  AGENT_SESSION_COMPACTION_CACHE_KEY,
  type AgentSessionCompactionAnchorData,
  type AgentSessionCompactionPart,
  type AgentSessionCompactionTrigger
} from '@shared/ai/agentSessionCompaction'
import {
  AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY,
  type AgentSessionContextUsage
} from '@shared/ai/agentSessionContextUsage'
import { AGENT_SESSION_COST_CACHE_KEY, type AgentSessionCostSnapshot } from '@shared/ai/agentSessionCost'
import { type AgentSessionEditDraft, type AgentSessionEditTarget } from '@shared/ai/agentSessionEdit'
import { AGENT_SESSION_FOLLOWUPS_CACHE_KEY, type AgentSessionFollowupChange } from '@shared/ai/agentSessionFollowups'
import { AGENT_SESSION_GOAL_CACHE_KEY, type AgentSessionGoal } from '@shared/ai/agentSessionGoal'
import {
  AGENT_SESSION_READINESS_CACHE_KEY,
  type AgentSessionBusyReason,
  type AgentSessionBusyScope,
  type AgentSessionBusyState
} from '@shared/ai/agentSessionReadiness'
import {
  AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY,
  BUILTIN_AGENT_COMPACTION_SUMMARIES,
  resolveAgentPromptSuggestionCapability
} from '@shared/ai/agentSessionRuntimeControls'
import {
  AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY,
  type AgentSessionSlashCommand,
  findAgentSlashCommand,
  isAgentSkillName,
  parseAgentSlashCommand
} from '@shared/ai/agentSessionSlashCommands'
import { AGENT_SESSION_STREAM_TOPIC_CACHE_KEY } from '@shared/ai/agentSessionStreamTopic'
import {
  buildAgentSessionTopicId,
  extractAgentContextId,
  extractAgentSessionId,
  isAgentSessionTopic
} from '@shared/ai/agentSessionTopic'
import { AGENT_SESSION_TURN_ORIGIN_CACHE_KEY, type AutonomousTurnOrigin } from '@shared/ai/agentSessionTurnOrigin'
import { toExecutionFailure } from '@shared/ai/executionFailure'
import { getProviderModelId, type ExecutionId } from '@shared/ai/executionIdentity'
import {
  getLocalAgentPreset,
  getLocalAgentProtocol,
  getLocalPermissionChoice,
  getLocalSessionPermission,
  localAgentModelConfig,
  supportsPresetSubscriptionUsage,
  type LocalAgentConfigOption,
  type LocalAgentModelSelection,
  type LocalAgentRuntime,
  type LocalAgentNotice,
  type LocalAgentSessionInfo,
  type LocalAgentSessionOverrides,
  type LocalAgentSessionView
} from '@shared/ai/localAgent'
import type { LocalAgentTurnUsage } from '@shared/ai/localAgentUsage'
import { supportsPromptSuggestion, type PromptSuggestionCapability } from '@shared/ai/promptSuggestion'
import { isCompactionContentFilterError } from '@shared/ai/providerError'
import type { AiToolApprovalRespondResponse } from '@shared/ai/transport'
import { DataApiErrorFactory, isDataApiResourceNotFoundError } from '@shared/data/api/errors'
import {
  AgentTypeSchema,
  type AgentEntity,
  type AgentPermissionMode,
  type UpdateAgentDto
} from '@shared/data/api/schemas/agents'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE } from '@shared/data/api/schemas/agentWorkspaces'
import { LOCAL_LLM_PROVIDER_ID } from '@shared/data/presets/localLlm'
import type { AgentSessionMessageEntity } from '@shared/data/types/agent'
import type { CherryMessagePart, CherryUIMessage, MessageSnapshot } from '@shared/data/types/message'
import {
  createUniqueModelId,
  ENDPOINT_TYPE,
  isUniqueModelId,
  parseUniqueModelId,
  UniqueModelIdSchema,
  type ServiceTierSelection,
  type UniqueModelId
} from '@shared/data/types/model'
import {
  type AgentTaskEventPartData,
  getKnowledgeBaseIdsFromParts,
  type RuntimeStatusPartData,
  stripContextHandoffPart
} from '@shared/data/types/uiParts'
import { stripEditDraftMetadata } from '@shared/data/types/uiParts'
import type { AgentSessionTransitionPreview } from '@shared/ipc/schemas/ai'
import type { InputFor, WindowId } from '@shared/ipc/types'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

import { prepareAgentConfigApproval } from '../agents/agentConfigTool'
import {
  type AgentTurnBeforeResult,
  notifyAgentTurnAfter,
  notifyAgentTurnBefore
} from '../agents/prompt/pluginTurnHooks'
import { applyTurnInputAttributes, deriveRootSpanId, startAiChildTurnSpan } from '../observability'
import {
  beginProviderExchangeAttempt,
  findProviderExchangeAttempt,
  finishProviderExchangeAttempt
} from '../observability'
import { isAgentSessionWorkspaceError } from '../runtime/agentSessionWorkspace'
import { localFilePath } from '../runtime/agentUserContent'
import { LocalAgentSessionRestoreError } from '../runtime/LocalAgentSessionRestoreError'
import {
  buildLocalIdleSessionView,
  closeLocalRuntimeWarmPools,
  closeLocalRuntimeWarmSession,
  invalidateLocalPresetCapabilities,
  invalidateLocalWarmAgent,
  prewarmLocalRuntimeSession,
  supportsLocalInteractivePrewarm
} from '../runtime/LocalRuntimeDriver'
import { resolvePiModelEndpoint } from '../runtime/piDurable/gatewayModelBinding'
import { recoverDurableReplies } from '../runtime/piDurable/recoverDurableReplies'
import { normalizePromptSuggestion } from '../runtime/promptSuggestion'
import { registerRuntimeDrivers } from '../runtime/registerDrivers'
import { runtimeDriverRegistry } from '../runtime/registry'
import type {
  AgentRuntimeConnectInput,
  RuntimeCatalogCommand,
  AgentControlChunk,
  AgentRuntimeConnection,
  AgentRuntimeEvent,
  AgentRuntimeReconcileResult,
  AgentRuntimeToolApprovalRequest,
  AgentRuntimeTraceContext,
  AgentRuntimeUserInput,
  AgentSessionUsageCapture,
  FollowupEditOwner
} from '../runtime/types'
import { NativeContextUnavailableError } from '../runtime/types'
import type { AgentMessageStreamSource, AgentPartChange, ExecutionPart, MessageStreamEvent } from '../streamManager'
import {
  finalizeInterruptedParts,
  hasRenderableTurnContent,
  PersistenceListener,
  type StreamListener,
  type StreamPausedResult,
  TraceFlushListener
} from '../streamManager'
import {
  type AbortedApproval,
  type DispatchDecision,
  type ResolvedApproval,
  toolApprovalRegistry
} from '../toolApproval/ToolApprovalRegistry'
import type { ToolGuardInteractionState } from '../toolApproval/toolGuards'
import type { ApprovalRequestedEvent, InProcessUsageContext } from '../types'
import {
  type AgentSessionRuntimeConnectionTarget,
  type AgentSessionRuntimeLaunchTarget,
  type AgentSessionRuntimeState,
  type AgentSessionRuntimeStateEffect,
  type AgentSessionRuntimeStateEvent,
  type AgentSessionTerminalOutcome,
  type AgentSessionTerminalStatus,
  createAgentSessionRuntimeState,
  getAgentSessionRuntimeConnection,
  getAgentSessionRuntimeCurrentTurn,
  getAgentSessionRuntimeLiveTurn,
  getAgentSessionRuntimeNativeTurn,
  getAgentSessionRuntimeReply,
  getAgentSessionRuntimeTurns,
  getAgentSessionRuntimeOccupancy,
  hasAgentSessionRuntimeBackgroundWork,
  hasAgentSessionRuntimeOpenStream,
  isAgentSessionRuntimeAutonomous,
  isAgentSessionRuntimeAwaitingBackground,
  isAgentSessionRuntimeBusy,
  isAgentSessionRuntimeCompacting,
  isAgentSessionRuntimeTransitioning,
  isAgentSessionRuntimeTurnAdmitted,
  isAgentSessionRuntimeTurnLive,
  transitionAgentSessionRuntime,
  willAgentSessionRuntimeContinue
} from './agentSessionRuntimeState'
import { AgentSessionUsageAttribution } from './AgentSessionUsageAttribution'
import { childTimelines } from './childTimelines'
import { validateEditedInput } from './editInput'
import {
  DEFAULT_HANDOFF_MAX_TOKENS,
  estimateCurrentTurnInputTokensBpe,
  evaluateHandoffBudget,
  type HandoffBudgetDecision
} from './handoffBudget'
import { applyInlineHandoffGuard } from './inlineHandoffGuard'
import { resolveLocalContext, resolveLocalLaunch, resolveLocalSessionBinding } from './localContext'
import {
  bindNativeInput,
  markLocalInput,
  nativeOutcomeTerminal,
  normalizeWorkOutputTruncationError
} from './nativeSubmission'
import { AgentSessionMessageBackend } from './persistence/AgentSessionMessageBackend'
import { relocateSystemWorkspaces } from './relocateSystemWorkspaces'
import { RootMessageProjection } from './RootMessageProjection'
import {
  readHistoryForDirectiveWithManifest,
  readSessionHistoryWithManifest,
  type ReadSessionHistoryOptions,
  type ReadSessionHistoryTargetModel
} from './sessionHistory'
import { previewSessionTransition, resolveTargetAgentRuntime, resolveTurnHandover } from './sessionTransition'
import { isLiveRuntimeKind } from './threadOwnership'

const logger = loggerService.withContext('AgentSessionRuntimeService')
const MAX_SAME_TARGET_CONNECT_ATTEMPTS = 3
const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000
const CONTEXT_USAGE_REFRESH_THROTTLE_MS = 3_000
/** Stream abort reasons that mean the user stopped the work, as opposed to teardown. */
const USER_STOP_REASONS: ReadonlySet<unknown> = new Set(['user-requested', 'remote-cancel'])
type NativeInputState = Extract<AgentRuntimeEvent, { type: 'input-state' }>['input']
type RuntimeTurnCompletion = Extract<AgentRuntimeEvent, { type: 'turn-complete' }>
type StandaloneCompactionFailureReason = 'stale' | 'busy' | 'background-work' | 'unavailable' | 'failed'
type StandaloneCompactionResult =
  | { accepted: true; compacted?: boolean }
  | { accepted: false; reason: StandaloneCompactionFailureReason; error?: string }
/** Shown on a card whose requesting runtime went away before the user could answer it. */
const ABANDONED_APPROVAL_ERROR = 'The runtime connection closed before this request was answered'

export type { AgentSessionBusyReason, AgentSessionBusyScope, AgentSessionBusyState }

export class ConfirmationRequiredError extends Error {
  readonly code = 'CONFIRMATION_REQUIRED' as const
  constructor(message: string) {
    super(message)
    this.name = 'ConfirmationRequiredError'
  }
}

export type SessionModelSelectionInput =
  | { kind: 'builtin'; modelId: UniqueModelId | null }
  | { kind: 'local'; selection: LocalAgentModelSelection | null }

function knowledgeScopeEquals(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  const rightIds = new Set(right)
  return left.every((id) => rightIds.has(id))
}

function sameConnectionTarget(
  current: AgentSessionConnectionTarget,
  target: AgentSessionConnectionTarget,
  configuredKnowledgeBaseIds: AgentEntity['knowledgeBaseIds']
): boolean {
  return (
    current.localWorkingDirectory === target.localWorkingDirectory &&
    current.localPermissionMode === target.localPermissionMode &&
    current.modelId === target.modelId &&
    current.reasoningEffort === target.reasoningEffort &&
    current.serviceTier === target.serviceTier &&
    current.fastMode === target.fastMode &&
    (current.headless === true) === (target.headless === true) &&
    (current.useAgentDefaultModel === true) === (target.useAgentDefaultModel === true) &&
    current.permissionModeOverride === target.permissionModeOverride &&
    knowledgeScopeEquals(
      resolveKnowledgeBaseScope(configuredKnowledgeBaseIds, current.knowledgeBaseIds),
      resolveKnowledgeBaseScope(configuredKnowledgeBaseIds, target.knowledgeBaseIds)
    ) &&
    notifyChannelsEqual(current.trustedNotifyChannels, target.trustedNotifyChannels)
  )
}

function notifyChannelsEqual(
  left: readonly NotifyChannel[] | undefined,
  right: readonly NotifyChannel[] | undefined
): boolean {
  if (left === undefined || right === undefined) return left === right
  if (left.length !== right.length) return false
  const rightChannels = new Map(right.map((channel) => [channel.id, channel.type]))
  return left.every((channel) => rightChannels.get(channel.id) === channel.type)
}

export type AgentSessionRuntimeStatus = 'active' | 'idle'
export type AgentSessionRuntimeTerminalStatus = AgentSessionTerminalStatus
export type AgentSessionTurnTerminalEvent = {
  sessionId: string
  assistantMessageId: string
  status: AgentSessionRuntimeTerminalStatus
  boundary: 'turn' | 'row-roll'
  userCancelled?: boolean
}

export interface BeginAgentSessionTurnInput {
  sessionId: string
  topicId: string
  agentId: string
  agentType: string
  modelId: ExecutionId
  reasoningEffort?: ReasoningEffortOption
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
  assistantMessageId: string
  userMessage?: AgentSessionMessageEntity
  headless?: boolean
  autoApproveHeadlessTools?: boolean
  readonlyEventTurn?: boolean
  permissionModeOverride?: AgentPermissionMode
  /** Undefined resolves the linked source channel; [] intentionally grants no notification recipients. */
  trustedNotifyChannels?: readonly NotifyChannel[]
  /** Container-level OTel trace id (one trace per session); cached on the entry. */
  traceId?: string
  /** Author snapshot (agent + nested model) stamped onto every assistant row this turn produces. */
  messageSnapshot?: MessageSnapshot
  /** Only an untouched session's initial turn may run the two-stage automatic naming flow. */
  shouldAutoName?: boolean
}

export interface AgentSessionRuntimeHandle {
  listeners: StreamListener[]
  turnId: string
  abortController: AbortController
}

export interface OpenAgentSessionTurnStreamInput {
  sessionId: string
  turnId: string
  interactionWindowId?: string
  signal: AbortSignal
}

export interface AgentSessionRuntimeSnapshot {
  sessionId: string
  topicId?: string
  assistantMessageId?: string
  status: AgentSessionRuntimeStatus
  pendingMessageCount: number
  lastTerminalStatus?: AgentSessionRuntimeTerminalStatus
  resumeToken?: string
  activeToolCount: number
}

export type AgentSessionInteractionState = ToolGuardInteractionState & {
  /** Current user-turn attachments that read-only tools may access. */
  readonly attachmentPaths?: readonly string[]
}

type AgentSessionRun = {
  localToolRefusal?: AgentSessionInteractionState['localToolRefusal']
  localTurnUsage?: LocalAgentTurnUsage
  taskIds: readonly string[]
  inputOutcomes?: Map<string, NativeInputState>
  forkAnchor?: RuntimeForkAnchor
  /** Stream attachment correlation, independent of durable execution ownership. */
  turnId: string
  /** True when the user message arrived as a steer — admission wraps it in a system-reminder. */
  systemReminder?: boolean
  /** The existing assistant record ID; steer never changes this owner. */
  runId: string
  userMessage: AgentSessionMessageEntity
  modelId: ExecutionId
  /** Immutable author snapshot captured when this exact turn was submitted. */
  messageSnapshot?: MessageSnapshot
  /** Whether this initial turn owns the session's one automatic AI naming attempt. */
  shouldAutoName?: boolean
  reasoningEffort: ReasoningEffortOption
  serviceTier: ServiceTierSelection
  knowledgeBaseIds: readonly string[]
  fastMode: boolean
  abortController: AbortController
  controller?: Pick<ReadableStreamDefaultController<AgentControlChunk>, 'enqueue' | 'error' | 'close'> & {
    message: (entries: readonly ExecutionPart[]) => void
    part: (change: AgentPartChange) => void
  }
  activeToolIds: Set<string>
  projection?: RootMessageProjection
  parentId?: string
  origin?: AutonomousTurnOrigin
  headless?: boolean
  autoApproveHeadlessTools?: boolean
  readonlyEventTurn?: boolean
  permissionModeOverride?: AgentPermissionMode
  trustedNotifyChannels?: readonly NotifyChannel[]
  /** A background run continued this reply after its input ended; Stop then ends that run, not the input. */
  continuedInBackground?: boolean
}

type QueuedAgentSessionInput = {
  message: AgentSessionMessageEntity
  reasoningEffort: ReasoningEffortOption
  serviceTier: ServiceTierSelection
  knowledgeBaseIds: readonly string[]
  fastMode: boolean
  /** The message arrived mid-turn (steer) — the drained turn wraps it in a system-reminder. */
  steer?: boolean
  /** The follow-up must open a responder-less/headless turn. */
  headless?: boolean
  autoApproveHeadlessTools?: boolean
  readonlyEventTurn?: boolean
  permissionModeOverride?: AgentPermissionMode
  /** Undefined resolves the linked source channel; [] intentionally grants no notification recipients. */
  trustedNotifyChannels?: readonly NotifyChannel[]
  /** Submit-time author snapshot so a mid-session agent/model change can't restamp the reply. */
  messageSnapshot?: MessageSnapshot
}

type AgentSessionConnectionTarget = AgentSessionRuntimeConnectionTarget & {
  localWorkingDirectory?: string
  localPermissionMode?: AgentPermissionMode
  modelId: ExecutionId
  reasoningEffort: ReasoningEffortOption
  serviceTier: ServiceTierSelection
  fastMode: boolean
  headless?: boolean
  useAgentDefaultModel?: boolean
  permissionModeOverride?: AgentPermissionMode
}

type RuntimeState = AgentSessionRuntimeState<AgentSessionRun, QueuedAgentSessionInput>
type RuntimeStateEvent = AgentSessionRuntimeStateEvent<AgentSessionRun, QueuedAgentSessionInput>

type AgentSessionRuntimeEntry = {
  prediction?: {
    requestId?: string
    replyId: string
    modelId: ExecutionId
    localModelId?: string
    controller: AbortController
    result: Promise<string>
  }
  closing?: true
  /**
   * User Stop on a retained connection; `confirmed` runs on native confirmation, disconnect or close.
   * `input` retains all admitted input outcomes so one completed input cannot settle a stopped Run.
   */
  stopping?: {
    connection: AgentRuntimeConnection
    confirmed: () => void
    settled: Promise<void>
    input?: {
      ids: readonly string[]
      replyId: string
      outcomes: Map<string, NativeInputState>
      terminal?: AgentSessionTurnTerminalEvent
    }
  }
  /** Follow-up placements waiting for the current reply to open; each starts its own reply, in order. */
  deferredPlacements?: (readonly string[])[]
  recoveryHeadless?: boolean
  compactionAnchorId?: string
  /** One-shot rollover exclusion passed to the next driver connect without detaching the old context. */
  pendingRolloverExcludeContextId?: string
  /** Native answers can arrive while their queued placement still awaits a reply. */
  pendingRunCheckpoints?: Map<string, RuntimeForkAnchor>
  /** Pending input outcomes share one aggregate per Run provisionally settled by a queued placement. */
  followedReplies?: Map<string, { runId: string; pending: Set<string>; outcomes: NativeInputState[] }>
  interactionWindowId?: string
  sessionId: string
  topicId: string
  /** Container-level OTel trace id (one trace tree per session); the warm connection's traceparent. */
  sessionTraceId?: string
  agentId: string
  agentType: string
  modelId: ExecutionId
  /** Author snapshot (agent + nested model) for assistant rows the runtime opens this session. */
  messageSnapshot?: MessageSnapshot
  runtimeState: RuntimeState
  /** Capture owner/receipt of the installed connection; retained through terminal persistence. */
  usageCapture?: AgentSessionUsageCapture
  connectionLoop?: Promise<void>
  nativeTitleReceived?: boolean
  connectionGeneration?: string
  goal?: AgentSessionGoal | null
  slashCommandRequestId?: string
  /** Pending product handoffs outlive the connection that attempted native admission. */
  pendingInputs?: Map<
    string,
    {
      input: AgentRuntimeUserInput
      nextTurn: QueuedAgentSessionInput
      generation: string
      readonly contextId: string
    }
  >
  lastResumeToken?: string
  localWorkingDirectory?: string
  branchHead?: string
  secondaryContextId?: string
  usageAttribution?: AgentSessionUsageAttribution
  rootProjections?: Map<string, RootMessageProjection>
  timeline?: { lastPos: number }
  idleTimer?: ReturnType<typeof setTimeout>
  /** Throttle stamp for {@link AgentSessionRuntimeService.refreshContextUsageOnDemand}. */
  lastContextUsageRefreshAt?: number
  /** Single-flight marker for context-usage reads on the current connection. */
  contextUsageRefresh?: {
    connection: AgentRuntimeConnection
    pending: boolean
    promise: Promise<AgentSessionContextUsage['result'] | undefined>
  }
  /** Synchronous terminal commits; later native changes update these rows directly. */
  persistedMessageIds?: Set<string>
  contextUsageEpoch?: number
  contextUsageModel?: ExecutionId
  activeLocalModelId?: string
  lastPublishedLocalSessionPayload?: unknown
}

class AgentSessionRuntimeTerminalListener implements StreamListener {
  readonly id: string

  constructor(
    private readonly service: AgentSessionRuntimeService,
    private readonly sessionId: string,
    private readonly turnId: string
  ) {
    this.id = `agent-runtime:${sessionId}`
  }

  onChunk(): void {}

  onDone(): void {
    // Always advance the runtime turn. For a single-model agent turn, `isTopicDone=false` only means
    // the stream manager is CHAINING the next turn (keeping the stream alive so the queued follow-up
    // can carry the renderer listeners) — which still needs markTurnTerminal to open that next turn.
    this.service.markTurnTerminal(this.sessionId, 'success', this.turnId)
  }

  onPaused(result: StreamPausedResult): void {
    if (result.isTopicDone === false) return
    this.service.markTurnTerminal(this.sessionId, 'paused', this.turnId)
  }

  onError(): void {
    // Always advance the runtime turn, matching onDone: a persistence-downgraded empty turn
    // during an active handoff or follow-up queue still needs markTurnTerminal to release it.
    this.service.markTurnTerminal(this.sessionId, 'error', this.turnId)
  }

  isAlive(): boolean {
    return true
  }
}

@Injectable('AgentSessionRuntimeService')
@ServicePhase(Phase.WhenReady)
// Process and prewarm owners must outlive this runtime's shutdown barriers.
@DependsOn([
  'ClaudeCodeProcessManager',
  'ClaudeCodeWarmQueryManager',
  'AutomationReplService',
  'TerminalService',
  'AgentTaskNotificationService',
  'AgentWorkspaceStorageService',
  'PluginRegistryService',
  'RuntimeActivityService'
])
export class AgentSessionRuntimeService extends BaseService {
  private readonly workspaceChanges = new Set<string>()
  private readonly workspaceUsage = new WeakMap<AgentRuntimeConnection, string>()
  private readonly forks = new AgentSessionForkOperations()
  private readonly interactiveLocalSessions = new Map<WindowId, string>()
  private readonly failedClosures = new Map<string, Set<AgentRuntimeConnection>>()
  private readonly localPermissionUpdates = new WeakMap<AgentRuntimeConnection, Promise<AgentRuntimeReconcileResult>>()
  private readonly failedClosureResumeTokens = new WeakMap<AgentRuntimeConnection, string>()
  private readonly presentedApprovals = new Set<string>()
  private readonly autoSettledBeforePresentation = new Set<string>()

  assertSessionWritable(sessionId: string): void {
    if (this.workspaceChanges.has(sessionId) || this.forks.edits.has(sessionId) || this.entries.get(sessionId)?.closing)
      throw new AgentSessionEditError('busy')
  }

  assertSessionEditable(sessionId: string, ownEdit = false): void {
    const state = ownEdit
      ? this.evaluateSessionBusyState(sessionId, { scope: 'idle', ownEdit: true })
      : this.getSessionBusyState(sessionId, { scope: 'idle' })
    if (state.busy) throw new AgentSessionEditError(state.reason === 'close_failed' ? 'close_failed' : 'busy')
  }

  async getEditTarget(sessionId: string, messageId: string): Promise<AgentSessionEditDraft> {
    this.assertSessionEditable(sessionId)
    const snapshot = application
      .get('DbService')
      .withWriteTx((tx) => agentSessionMessageService.readEditSnapshotTx(tx, sessionId, messageId))
    const actions = readHistoryActions(sessionId, [messageId]).get(messageId)
    if (!actions || actions.edit) throw new AgentSessionEditError(actions?.edit ?? 'checkpoint_unsupported')
    const parts = stripEditDraftMetadata(snapshot.user.data.parts ?? [])
    await validateEditedInput(parts)
    return { messageId, version: snapshot.version, parts, replacementScope: snapshot.replacementScope }
  }

  async changeWorkspace<T>(sessionId: string, commit: () => Promise<T>): Promise<T> {
    if (this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy) {
      throw new AgentSessionEditError('busy')
    }
    this.workspaceChanges.add(sessionId)
    this.publishSessionReadiness(sessionId)
    try {
      return await commit()
    } finally {
      this.workspaceChanges.delete(sessionId)
      this.publishSessionReadiness(sessionId)
    }
  }

  editSession<T>(
    sessionId: string,
    target: AgentSessionEditTarget,
    persist: (
      tx: DbOrTx,
      nativeSessionId: string,
      nativeContextId?: string,
      sourceBackendId?: string,
      nativeEdit?: boolean
    ) => T
  ): Promise<T> {
    this.assertSessionEditable(sessionId)
    const editing = this.forks.edit(
      sessionId,
      target,
      async () => {
        this.assertSessionEditable(sessionId, true)
        const entry = this.entries.get(sessionId)
        if (entry) await this.closeRuntimeConnection(this.closeConnection(entry), entry, true)
        await this.closeSession(sessionId)
      },
      persist
    )
    this.publishSessionReadiness(sessionId)
    this.syncRuntimeActivity()
    return editing
      .then((result) => {
        try {
          const head = agentSessionMessageService.captureHead(sessionId)
          const nextContextId = childContexts.resolveBranchContextTx(
            application.get('DbService').getDb(),
            sessionId,
            head
          ).branchContext?.row.id
          application.get('AgentTaskNotificationService').invalidateShellWakeups({
            conversationId: terminalConversationId.parse(sessionId),
            ...(nextContextId ? { exceptContextId: nextContextId } : {})
          })
        } catch {
          // Best-effort invalidation; dispatch also revalidates branch ownership.
        }
        return result
      })
      .finally(() => {
        this.publishSessionReadiness(sessionId)
        this.syncRuntimeActivity()
      })
  }

  /** Fork a reply into a new conversation, or, for a task run, into the run's background session. */
  forkSession(sourceSessionId: string, messageId: string, ...args: SessionForkArgs): Promise<string> {
    if (this.failedClosures.has(sourceSessionId)) throw new AgentSessionEditError('close_failed')
    this.assertSessionWritable(sourceSessionId)
    if (this.isShuttingDown || this.isWriteQuiesced) return Promise.reject(new Error('Session writes are paused'))
    const forking = this.forks.fork(sourceSessionId, messageId, ...args)
    this.publishSessionReadiness(sourceSessionId)
    this.syncRuntimeActivity()
    return forking.finally(() => {
      this.publishSessionReadiness(sourceSessionId)
      this.syncRuntimeActivity()
    })
  }

  canCompactDurableStore(ownEditOperationId?: string): boolean {
    return (
      !this.isShuttingDown &&
      !this.isWriteQuiesced &&
      !this.recovery &&
      !this.replyRecoveries.size &&
      !this.forks.pending.size &&
      [...this.forks.edits.values()].every((edit) => edit.operationId === ownEditOperationId)
    )
  }

  cancelSessionFork(operationId: string): boolean {
    return this.forks.cancelOperation(operationId)
  }

  cancelSessionForks(sourceSessionId: string): Promise<void> {
    return this.forks.cancel(sourceSessionId)
  }

  recoverSessionForks(): Promise<void> {
    return this.forks.recover()
  }

  private readonly _onApprovalRequested = new Emitter<ApprovalRequestedEvent>()
  public readonly onApprovalRequested: Event<ApprovalRequestedEvent> = this._onApprovalRequested.event
  private readonly _onFollowupsChanged = new Emitter<string>()
  public readonly onFollowupsChanged: Event<string> = this._onFollowupsChanged.event
  private readonly followupQueueRevisions = new Map<string, number>()
  private readonly followupEditLocks = new Map<string, Promise<unknown>>()
  private readonly _onTurnTerminal = new Emitter<AgentSessionTurnTerminalEvent>()
  readonly onTurnTerminal: Event<AgentSessionTurnTerminalEvent> = this._onTurnTerminal.event
  private readonly _onInteractiveTurnStarted = new Emitter<{ sessionId: string }>()
  readonly onInteractiveTurnStarted: Event<{ sessionId: string }> = this._onInteractiveTurnStarted.event
  private readonly _onRuntimeIdle = new Emitter<{ sessionId: string }>()
  readonly onRuntimeIdle: Event<{ sessionId: string }> = this._onRuntimeIdle.event
  private readonly _onLocalSessionUpdated = new Emitter<{ sessionId: string; view: LocalAgentSessionView }>()
  public readonly onLocalSessionUpdated: Event<{ sessionId: string; view: LocalAgentSessionView }> =
    this._onLocalSessionUpdated.event
  private runtimeActivity?: Disposable
  private readonly entries = new Map<string, AgentSessionRuntimeEntry>()
  /** Calibrated runtime static overhead (tokens) keyed by backend + workspace from confirmed ThreadContextUsage breakdowns. */
  private readonly observedRuntimeOverhead = new Map<string, number>()
  private readonly confirmedContextUsageByContext = new Map<
    string,
    { readonly modelId?: string; readonly epoch: number; readonly usage: ThreadContextUsage }
  >()
  private readonly closingSessions = new Map<
    string,
    { promise: Promise<void>; resumeToken?: string; branchHead?: string; entry?: AgentSessionRuntimeEntry }
  >()
  /** Write-quiesce holds (backup restore). Quiesced ⇔ non-empty. Distinct from the BaseService
   *  lifecycle pause — this never touches service state. See `pause()`. */
  private readonly pauseHolds = new Set<symbol>()
  /** In-flight launches registered synchronously by the state-machine schedule effect. */
  private readonly inFlightTurnStarts = new Map<AgentSessionRuntimeEntry, Promise<void>>()
  private readonly inFlightSessionWrites = new Map<Promise<unknown>, string>()
  /** Async connection resources live outside the pure state; attempt ids reject stale completions. */
  private readonly connectionAttempts = new Map<
    AgentSessionRuntimeEntry,
    { id: string; promise: Promise<boolean>; interrupt?: boolean; stage?: NonNullable<RuntimeStatusPartData> }
  >()
  private readonly connectionStageListeners = new Map<
    AgentSessionRuntimeEntry,
    Set<(stage: NonNullable<RuntimeStatusPartData>) => void>
  >()
  /** Promise resources for a rebuild-blocked connection; the state only owns the blocked phase. */
  private readonly backgroundWorkWaiters = new Map<
    AgentSessionRuntimeEntry,
    { connection: AgentRuntimeConnection; promise: Promise<void>; resolve: () => void }
  >()
  /** Shutdown wins over pause-release compensation (same posture as JobManager). */
  private isShuttingDown = false
  /** Removable shutdown subscriptions for closes waiting on a pending connect.
   * A `shutdownStarted.then()` promise cannot be unsubscribed, so completed
   * closes kept their handlers (and their 1.5s timers) until shutdown — 50
   * closes left 50 redundant timers. Listeners are removed when the wait
   * settles, and shutdown notifies the current set so an in-progress wait
   * applies the 1.5s bound instead of holding the unbounded wait across both
   * stop and destroy (#23519 review inv_8fa258e00144e9e7,
   * inv_bf75f32eb09d3192). */
  private readonly shutdownListeners = new Set<() => void>()
  private blockedRecovery = new Set<string>()
  private recovery?: Promise<void>
  private readonly lastPublishedReadiness = new Map<string, string>()
  private readonly secondaryRoots = new Map<string, AgentSessionRuntimeEntry>()

  private recoveryDue = false
  private readonly startupRecovery = Promise.withResolvers<void>()
  private readonly replyRecoveries = new Set<Promise<void>>()
  private readonly turnBeforeNotified = new WeakSet<AgentSessionRun>()

  protected override onAllReady(): Promise<void> {
    this.recoveryDue = true
    enqueueToolMediaBackfill()
    return this.resumeRecovery().finally(() => this.startupRecovery.resolve())
  }

  whenStartupRecoverySettles(): Promise<void> {
    return this.startupRecovery.promise
  }

  private resumeRecovery(): Promise<void> {
    if (this.recovery) return this.recovery
    if (!this.recoveryDue || this.isWriteQuiesced || this.isShuttingDown) return Promise.resolve()
    this.recoveryDue = false
    this.recovery = this.recoverNativeWork().finally(() => {
      this.recovery = undefined
      if (this.recoveryDue) void this.resumeRecovery().catch((error) => logger.warn('Agent recovery failed', { error }))
    })
    return this.recovery
  }

  private async recoverNativeWork(): Promise<void> {
    if (this.isShuttingDown || this.isWriteQuiesced) return
    for (const driver of runtimeDriverRegistry.getAgentSessionDrivers()) await driver.recoverSessions?.()
    await this.recoverPendingReplies()
    for (const driver of runtimeDriverRegistry.getAgentSessionDrivers()) {
      if (this.isShuttingDown) return
      if (this.isWriteQuiesced) {
        this.recoveryDue = true
        return
      }
      await driver.recoverWork?.(this.blockedRecovery, () => !this.isShuttingDown && !this.isWriteQuiesced)
      if (this.isWriteQuiesced) this.recoveryDue = true
    }
  }

  recoverPendingReplies(scope?: { sessionId: string; runId: string; deliveryInputId?: string }): Promise<void> {
    if (this.isShuttingDown || this.isWriteQuiesced) return Promise.resolve()
    const work = recoverDurableReplies(
      (event) => this.emitTurnTerminal(event),
      (sessionId, runId) =>
        !this.isShuttingDown &&
        !this.isWriteQuiesced &&
        !this.blockedRecovery.has(sessionId) &&
        (!scope?.deliveryInputId ||
          (!this.getSessionBusyState(sessionId, { scope: 'archive' }).busy &&
            !application.get('AiStreamManager').hasUnsettledTopicWork(buildAgentSessionTopicId(sessionId)))) &&
        !this.forks.edits.has(sessionId) &&
        !this.entryForTurn(sessionId, (turn) => turn.runId === runId),
      scope,
      (sessionId) => this.liveTimeline(sessionId)
    )
    this.replyRecoveries.add(work)
    return work.finally(() => this.replyRecoveries.delete(work))
  }

  protected async onInit(): Promise<void> {
    // Populate the AI runtime driver registry at a controlled lifecycle point (WhenReady, before
    // any agent session runs) instead of relying on an import-time side effect.
    registerRuntimeDrivers()
    application.get('JobManager').registerHandler(TOOL_MEDIA_BACKFILL_JOB, createToolMediaBackfillJobHandler())
    this.blockedRecovery = await relocateSystemWorkspaces()
    this.registerDisposable(
      application.get('PluginRegistryService').onDidActivate((pluginId) => {
        void this.forks
          .recoverForPlugin(pluginId)
          .catch((error) => logger.warn('Fork recovery after plugin activation failed', { pluginId, error }))
      })
    )
    await this.forks.recover()

    // Pi execution dies with Main; terminalize its product placeholders while retaining native history.
    // Delivery recovery owns rows with a persisted delivery turn, and other native owners recover separately.
    this.reconcileStalePendingMessages(this.blockedRecovery)

    this.registerDisposable(
      application.get('WindowManager').onWindowDestroyed(({ id }) => this.releaseLocalSessionInterest(id))
    )
    this.registerDisposable(
      agentService.onAgentUpdated(({ agentId, updates, agent }) => {
        void this.handleAgentUpdated(agentId, updates, agent).catch((error) => {
          logger.warn('Failed to apply live agent policy update', { agentId, error })
        })
      })
    )
    this.registerDisposable(
      agentGlobalSkillService.onGlobalEnabledChanged(() => {
        const cache = application.get('CacheService')
        for (const entry of this.entries.values()) {
          if (entry.agentType !== 'local') continue
          const agent = agentService.getAgent(entry.agentId)
          if (agent?.type !== 'local') continue
          cache.deleteShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(entry.sessionId))
          void this.refreshSessionCommands(entry.sessionId).catch(() => {})
          void this.reconcileEntryConnection(entry, agent).catch((error) =>
            logger.warn('Global skill toggle reconcile failed', { sessionId: entry.sessionId, error })
          )
        }
      })
    )
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('agent.input.suggestions.enabled', () => {
        for (const entry of this.entries.values()) {
          entry.prediction?.controller.abort()
          void this.reconcileEntryConnection(entry).catch((error) =>
            logger.warn('Prediction preference reconcile failed', { error })
          )
        }
      })
    )
    this.registerDisposable(
      application.get('PreferenceService').subscribeChange('feature.code_cli.configs', () => {
        for (const entry of this.entries.values()) {
          if (entry.agentType !== 'local') continue
          void this.reconcileEntryConnection(entry).catch((error) =>
            logger.warn('Code CLI config preference reconcile failed', { error })
          )
        }
      })
    )
    this.registerDisposable(
      agentSessionMessageService.onBranchSelected(({ sessionId, head }) => {
        const entry = this.entries.get(sessionId)
        if (entry) this.invalidateContextUsage(entry)
        else application.get('CacheService').deleteShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(sessionId))
        this.selectBranchStream(sessionId, head)
        void this.refreshSessionGoal(sessionId, true).catch((error) =>
          logger.warn('Could not load goal for the selected branch', { sessionId, error })
        )
      })
    )
    this.registerDisposable(toolApprovalRegistry.onAborted((aborted) => this.retireAbortedApprovalCard(aborted)))
    this.registerDisposable(
      toolApprovalRegistry.onAutoResolved((resolved) => this.settleAutoResolvedApproval(resolved))
    )
    this.registerDisposable(
      toolApprovalRegistry.onSessionChanged((sessionId) => this.publishSessionReadiness(sessionId))
    )
    const followupQueue = application.get('ComposerFollowupQueueService') as {
      onSessionChanged?: Event<string>
    }
    if (followupQueue.onSessionChanged) {
      this.registerDisposable(followupQueue.onSessionChanged((sessionId) => this.publishSessionReadiness(sessionId)))
    }
  }

  /**
   * Only `message`-presentation cards need this: they are parked in a row of their own that outlives
   * the turn, so nothing else retires them once their request is aborted.
   */
  private retireAbortedApprovalCard(aborted: AbortedApproval): void {
    this.presentedApprovals.delete(aborted.approvalId)
    if (aborted.presentation !== 'message') return
    try {
      agentSessionMessageService.retireAbandonedApproval(
        aborted.sessionId,
        aborted.approvalId,
        ABANDONED_APPROVAL_ERROR
      )
    } catch (error) {
      logger.warn('Failed to retire an aborted tool-approval card', {
        sessionId: aborted.sessionId,
        approvalId: aborted.approvalId,
        error
      })
    }
  }

  private settleAutoResolvedApproval(resolved: ResolvedApproval): void {
    if (!this.presentedApprovals.delete(resolved.approvalId)) {
      this.rememberBoundedId(this.autoSettledBeforePresentation, resolved.approvalId)
    }
    if (resolved.presentation === 'application') return
    if (resolved.presentation === 'message') {
      try {
        agentSessionMessageService.applyPendingToolApprovalDecision(resolved.sessionId, {
          approvalId: resolved.approvalId,
          approved: resolved.decision.approved,
          ...(resolved.decision.reason !== undefined && { reason: resolved.decision.reason }),
          ...(resolved.decision.updatedInput !== undefined && { updatedInput: resolved.decision.updatedInput })
        })
      } catch (error) {
        logger.warn('Failed to settle an auto-resolved tool-approval card', {
          sessionId: resolved.sessionId,
          approvalId: resolved.approvalId,
          error
        })
      }
      return
    }
    this.settleLiveStreamApproval(
      resolved.sessionId,
      resolved.contextId,
      resolved.toolCallId,
      resolved.approvalId,
      resolved.decision.approved
    )
  }

  private settleLiveStreamApproval(
    sessionId: string,
    contextId: string | undefined,
    toolCallId: string,
    approvalId: string,
    approved: boolean,
    reason?: string
  ): void {
    const entry = this.entryForContext(sessionId, contextId)
    if (entry) {
      getAgentSessionRuntimeNativeTurn(entry.runtimeState)?.projection?.resolveToolApproval(
        toolCallId,
        approvalId,
        approved,
        reason
      )
    }
    application
      .get('AiStreamManager')
      .resolveToolApproval(
        entry?.topicId ?? buildAgentSessionTopicId(sessionId, contextId),
        toolCallId,
        approvalId,
        approved
      )
  }

  private rememberBoundedId(set: Set<string>, id: string): void {
    if (set.size >= 512) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(id)
  }

  private reconcileStalePendingMessages(protectedSessions = new Set<string>()): void {
    try {
      const stale = agentSessionMessageService
        .findCrashOrphanedAssistantMessages([])
        .filter((row) => !protectedSessions.has(row.sessionId))
      if (stale.length === 0) return
      const sessionIds = [...new Set(stale.map((message) => message.sessionId))]
      logger.info('Reconciling crash-orphaned pending agent-session messages', {
        count: stale.length,
        sessionCount: sessionIds.length
      })
      // Pending approvals and tool parts lost their in-memory owner; native identities remain valid.
      agentSessionMessageService.resolveCrashOrphanedMessages(
        stale.map(({ id, data }) => ({
          id,
          data: { ...data, parts: finalizeInterruptedParts(data.parts ?? [], 'error') }
        })),
        sessionIds
      )
    } catch (error) {
      logger.error('Failed to reconcile stale pending agent-session messages', { error })
    }
  }

  getLiveAssistantMessageId(sessionId: string): string | undefined {
    const entry = this.entries.get(sessionId)
    return entry ? this.liveTurn(entry)?.runId : undefined
  }

  private currentTurn(entry: AgentSessionRuntimeEntry): AgentSessionRun | undefined {
    return getAgentSessionRuntimeCurrentTurn(entry.runtimeState)
  }

  private liveTurn(entry: AgentSessionRuntimeEntry): AgentSessionRun | undefined {
    return getAgentSessionRuntimeLiveTurn(entry.runtimeState)
  }

  private isTurnLive(entry: AgentSessionRuntimeEntry, turn: AgentSessionRun): boolean {
    return isAgentSessionRuntimeTurnLive(entry.runtimeState, turn)
  }

  private promptSuggestionCapability(
    entry: AgentSessionRuntimeEntry,
    connection?: AgentRuntimeConnection
  ): PromptSuggestionCapability {
    const agentType = AgentTypeSchema.safeParse(entry.agentType).data
    const declared = resolveAgentPromptSuggestionCapability(
      agentType,
      connection?.localRuntime?.presetId ?? agentService.getAgent(entry.agentId)?.localRuntime?.presetId
    )
    if (connection && supportsPromptSuggestion(declared) && !connection.predictPrompt) {
      return { source: 'unavailable', reason: 'Active session connection does not expose native prompt suggestions' }
    }
    return declared
  }

  async predictPrompt(
    input: InputFor<'ai.agent.session.predict_prompt'>
  ): Promise<{ supported: boolean; text: string }> {
    const entry = this.entries.get(input.sessionId)
    const connection = entry && this.currentConnection(entry)
    const supported = entry
      ? supportsPromptSuggestion(this.promptSuggestionCapability(entry, connection)) &&
        (!connection || !!connection.predictPrompt)
      : true
    const empty = { supported, text: '' }
    const prediction = entry?.prediction
    if (!supported || !prediction || prediction.replyId !== input.replyId) return empty
    const matchesModel = () =>
      'localModelId' in input
        ? prediction.localModelId === input.localModelId &&
          connection?.localSessionInfo?.activeModel?.id === input.localModelId
        : prediction.modelId === input.modelId
    if (!matchesModel()) return empty
    prediction.requestId = input.requestId
    const text = await prediction.result
    return prediction.controller.signal.aborted || !matchesModel() ? empty : { supported, text }
  }

  private startPromptPrediction(entry: AgentSessionRuntimeEntry): void {
    const connection = this.currentConnection(entry)
    const turn = getAgentSessionRuntimeCurrentTurn(entry.runtimeState)
    if (
      !turn ||
      turn.localToolRefusal ||
      !connection?.predictPrompt ||
      !supportsPromptSuggestion(this.promptSuggestionCapability(entry, connection)) ||
      entry.prediction?.replyId === turn.runId
    )
      return
    const modelId = entry.modelId
    const localModelId = connection.localSessionInfo?.activeModel?.id
    if (entry.agentType === 'local' && !localModelId) return
    const allowsSuggestions = () => {
      const config = agentService.getAgent(entry.agentId)?.configuration
      return config?.permission_mode !== 'plan' && connection.effectivePermissionMode !== 'plan'
    }
    const eligible = () =>
      entry.modelId === modelId &&
      connection.localSessionInfo?.activeModel?.id === localModelId &&
      this.isCurrentEntry(entry) &&
      !entry.closing &&
      this.runtimeStatus(entry) === 'idle' &&
      !hasAgentSessionRuntimeBackgroundWork(entry.runtimeState) &&
      this.currentConnection(entry) === connection &&
      getAgentSessionRuntimeCurrentTurn(entry.runtimeState) === turn &&
      entry.runtimeState.lastTerminal === 'success' &&
      !turn.headless &&
      !turn.origin &&
      allowsSuggestions() &&
      application.get('PreferenceService').get('agent.input.suggestions.enabled')
    if (
      !eligible() ||
      (entry.interactionWindowId &&
        application.get('WindowManager').getWindow(entry.interactionWindowId)?.isFocused() !== true)
    )
      return
    entry.prediction?.controller.abort()
    const controller = new AbortController()
    const result = Promise.resolve().then(async () => {
      if (!eligible() || controller.signal.aborted) return ''
      try {
        const text = await connection.predictPrompt!(controller.signal)
        return eligible() && !controller.signal.aborted
          ? entry.agentType === 'pi-durable'
            ? normalizePromptSuggestion(text)
            : text
          : ''
      } catch (error) {
        if (!controller.signal.aborted)
          logger.debug('Prompt prediction unavailable', { sessionId: entry.sessionId, error })
        return ''
      }
    })
    entry.prediction = { replyId: turn.runId, modelId, localModelId, controller, result }
  }

  abortPromptPrediction(sessionId: string, requestId: string): void {
    const prediction = this.entries.get(sessionId)?.prediction
    if (prediction?.requestId === requestId) prediction.controller.abort()
  }

  private currentConnection(entry: AgentSessionRuntimeEntry): AgentRuntimeConnection | undefined {
    return getAgentSessionRuntimeConnection(entry.runtimeState)
  }

  private runtimeStatus(entry: AgentSessionRuntimeEntry): AgentSessionRuntimeStatus {
    return isAgentSessionRuntimeBusy(entry.runtimeState) ? 'active' : 'idle'
  }

  private applyRuntimeStateEvent(entry: AgentSessionRuntimeEntry, event: RuntimeStateEvent): void {
    if (!this.isCurrentEntry(entry)) return
    const transition = transitionAgentSessionRuntime(entry.runtimeState, event)
    entry.runtimeState = transition.state
    if (this.runtimeStatus(entry) !== 'idle' || hasAgentSessionRuntimeBackgroundWork(entry.runtimeState))
      entry.prediction?.controller.abort()
    this.publishSessionReadiness(entry.sessionId)
    this.syncRuntimeActivity()
    for (const effect of transition.effects) this.applyRuntimeStateEffect(entry, effect)
    this.flushDeferredPlacements(entry)
  }

  private flushDeferredPlacements(entry: AgentSessionRuntimeEntry): void {
    while (entry.deferredPlacements && !this.placementWaits(entry)) {
      const [next, ...rest] = entry.deferredPlacements
      entry.deferredPlacements = rest.length ? rest : undefined
      this.startPlacedInputs(entry, next, undefined, true)
    }
  }

  /** A follow-up runs on its own, so it must not join a pending reply or roll one that has no stream yet. */
  private placementWaits(entry: AgentSessionRuntimeEntry): boolean {
    const execution = entry.runtimeState.execution
    return (
      execution.kind === 'run-handoff' ||
      (execution.kind === 'autonomous-turn' &&
        !['open', 'awaiting-persistence', 'settled'].includes(execution.reply.delivery.kind)) ||
      (execution.kind === 'turn' && !['open', 'awaiting-persistence'].includes(execution.reply.delivery.kind))
    )
  }

  private syncRuntimeActivity(): void {
    if (
      this.hasBusySessions() ||
      this.forks.pending.size > 0 ||
      [...this.entries.values()].some((entry) => hasAgentSessionRuntimeBackgroundWork(entry.runtimeState))
    ) {
      this.runtimeActivity ??= application.get('RuntimeActivityService').begin('agent:runtime')
    } else {
      this.runtimeActivity?.dispose()
      this.runtimeActivity = undefined
    }
  }

  private applyRuntimeStateEffect(
    entry: AgentSessionRuntimeEntry,
    effect: AgentSessionRuntimeStateEffect<AgentSessionRun>
  ): void {
    switch (effect.type) {
      case 'suspend-turn':
        this.suspendTurn(entry, effect.turn)
        break
      case 'report-delivery-failure': {
        const manager = application.get('AiStreamManager')
        if (getAgentSessionRuntimeReply(entry.runtimeState, effect.turn)) {
          manager.broadcastTopicError(entry.topicId, effect.turn.modelId, effect.error)
        } else {
          try {
            agentSessionMessageService.markAssistantMessageTerminalError(
              entry.sessionId,
              effect.turn.runId,
              effect.error
            )
          } catch (persistenceError) {
            logger.warn('Failed to mark unsubmitted reply as error', {
              sessionId: entry.sessionId,
              error: persistenceError
            })
          }
          manager.terminateHeldTopicStream(entry.topicId, effect.turn.modelId, effect.error)
        }
        break
      }
      case 'schedule-launch':
        this.scheduleRuntimeLaunch(entry, effect.target)
        break
      case 'deliver-buffer':
        for (const chunk of effect.chunks) {
          if (
            chunk.type === 'tool-approval-request' &&
            effect.turn.projection &&
            !effect.turn.projection.isPendingToolApproval(chunk.toolCallId, chunk.approvalId)
          )
            continue
          this.enqueueTurnChunk(effect.turn, chunk)
        }
        break
      case 'settle-turn': {
        // Keep ownership until PersistenceListener completes and dispatches turn-terminal.
        if (effect.outcome.status === 'error') {
          this.errorTurn(effect.turn, effect.outcome.error)
        } else {
          this.closeTurn(effect.turn)
        }
        break
      }
      case 'release-background-waiter':
        this.releaseBackgroundWorkWaiter(entry, effect.connection)
        break
      case 'compaction-interrupted': {
        const cache = application.get('CacheService')
        const key = AGENT_SESSION_COMPACTION_CACHE_KEY(entry.sessionId)
        delete entry.compactionAnchorId
        if (cache.getShared(key)?.status === 'compacting') cache.setShared(key, { status: 'idle' })
        break
      }
      case 'log-invalid-transition':
        logger.warn('Ignoring invalid agent session runtime transition', {
          sessionId: entry.sessionId,
          event: effect.event,
          state: effect.state
        })
        break
    }
  }

  getExecutionHead(sessionId: string): string | undefined {
    return this.entries.get(sessionId)?.branchHead
  }

  private selectBranchStream(sessionId: string, head: string): void {
    const selected = this.entries.get(sessionId)
    if (!this.secondaryRoots.size && !(selected && extractAgentContextId(selected.topicId))) {
      this.setBranchStream(sessionId)
      return
    }
    const context = childContexts.resolveBranchContextTx(application.get('DbService').getDb(), sessionId, head)
      .branchContext?.row
    this.setBranchStream(sessionId, context && this.entryForContext(sessionId, context.id)?.topicId)
  }

  private setBranchStream(sessionId: string, topicId?: string): void {
    const cache = application.get('CacheService')
    const key = AGENT_SESSION_STREAM_TOPIC_CACHE_KEY(sessionId)
    const scoped = topicId && extractAgentContextId(topicId) ? topicId : null
    if ((cache.getShared(key) ?? null) !== scoped) cache.setShared(key, scoped)
  }

  async prepareBranch(sessionId: string, messageId: string): Promise<void> {
    const entry = this.entries.get(sessionId)
    if (entry?.branchHead && !agentSessionMessageService.sharesBranch(sessionId, entry.branchHead, messageId)) {
      this.assertSessionEditable(sessionId)
      const oldContextId = this.currentConnection(entry)?.contextId
      await this.closeSession(sessionId)
      application.get('AgentTaskNotificationService').invalidateShellWakeups({
        conversationId: terminalConversationId.parse(sessionId),
        ...(oldContextId ? { contextId: oldContextId } : {})
      })
    }
    this.selectRecoveredRoot(sessionId, messageId)
  }

  resolveOriginatingReplyId(sessionId: string, contextId: string, toolCallId?: string): string | undefined {
    const entry = this.entryForContext(sessionId, contextId)
    const activeTurn =
      (entry && getAgentSessionRuntimeNativeTurn(entry.runtimeState)) ??
      (entry && getAgentSessionRuntimeCurrentTurn(entry.runtimeState))
    if (activeTurn?.runId) return activeTurn.runId
    if (!toolCallId) return undefined
    const projected = entry?.rootProjections?.get(contextId)?.toolCallMessageId(toolCallId)
    if (projected) return projected
    return agentSessionMessageService.findStoredToolOwners(sessionId, toolCallId)[0]?.messageId
  }

  validateShellTaskOwner(
    owner: ShellWakeupOwner
  ): { readonly valid: true; readonly context: AgentSessionContextRow } | { readonly valid: false } {
    try {
      const session = agentSessionService.getById(owner.sessionId)
      if (!session || session.deletedAt != null) return { valid: false }
      const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
      if (!agent || !runtimeDriverRegistry.getAgentSessionDriver(agent.type)?.supportsShellTaskContinuation)
        return { valid: false }
      const head = agentSessionMessageService.captureHead(owner.sessionId)
      const context = childContexts.resolveBranchContextTx(application.get('DbService').getDb(), owner.sessionId, head)
        .branchContext?.row
      if (
        !context ||
        context.id !== owner.contextId ||
        context.status === 'reclaimable' ||
        context.nativeThreadId !== owner.nativeThreadId
      ) {
        return { valid: false }
      }
      if (
        !agentSessionMessageService.hasSessionMessage(owner.sessionId, owner.replyId) ||
        !agentSessionMessageService.sharesBranch(owner.sessionId, head, owner.replyId)
      ) {
        return { valid: false }
      }
      return { valid: true, context }
    } catch {
      return { valid: false }
    }
  }

  async lookupShellTaskContinuation(
    owner: ShellWakeupOwner,
    submissionId: string
  ): Promise<
    | { readonly status: 'not_found' }
    | { readonly status: 'in_flight'; readonly nativeSubmissionId?: string }
    | { readonly status: 'accepted' }
    | { readonly status: 'cancelled' }
    | { readonly status: 'invalid_owner' }
    | { readonly status: 'failed'; readonly reason: string }
  > {
    const validated = this.validateShellTaskOwner(owner)
    if (!validated.valid) return { status: 'invalid_owner' }
    if (this.isShuttingDown || this.isWriteQuiesced) return { status: 'failed', reason: 'paused' }
    const rawReplyModel = agentSessionMessageService.getSessionMessage(owner.sessionId, owner.replyId)?.modelId
    const savedReplyModel = rawReplyModel && isUniqueModelId(rawReplyModel) ? rawReplyModel : undefined
    const connection = await this.ensureSessionConnection(owner.sessionId, validated.context, savedReplyModel).catch(
      () => undefined
    )
    if (!connection?.lookupShellTaskContinuation) return { status: 'failed', reason: 'runtime_unavailable' }
    if (connection.contextId !== owner.contextId || connection.durableThreadId !== owner.nativeThreadId) {
      return { status: 'invalid_owner' }
    }
    return connection.lookupShellTaskContinuation(submissionId)
  }

  async admitShellTaskContinuation(
    claim: IdleShellWakeupClaim
  ): Promise<
    | { readonly status: 'admitted'; readonly nativeSubmissionId: string }
    | { readonly status: 'in_flight'; readonly nativeSubmissionId: string }
    | { readonly status: 'already_accepted' }
    | { readonly status: 'busy' }
    | { readonly status: 'cancelled' }
    | { readonly status: 'invalid_owner' }
    | { readonly status: 'ambiguous'; readonly message: string }
    | { readonly status: 'rejected'; readonly code: string; readonly message: string }
    | { readonly status: 'failed'; readonly reason: string }
  > {
    const { owner } = claim
    if (this.isShuttingDown || this.isWriteQuiesced) return { status: 'busy' }
    const validated = this.validateShellTaskOwner(owner)
    if (!validated.valid) return { status: 'invalid_owner' }
    const existingEntry = this.entries.get(owner.sessionId)
    if (
      existingEntry?.closing ||
      existingEntry?.stopping ||
      this.getSessionBusyState(owner.sessionId, { scope: 'foreground' }).busy
    ) {
      return { status: 'busy' }
    }
    let connection: AgentRuntimeConnection | undefined
    try {
      const rawReplyModel = agentSessionMessageService.getSessionMessage(owner.sessionId, owner.replyId)?.modelId
      const savedReplyModel = rawReplyModel && isUniqueModelId(rawReplyModel) ? rawReplyModel : undefined
      connection = await this.ensureSessionConnection(owner.sessionId, validated.context, savedReplyModel)
    } catch (error) {
      if (this.getSessionBusyState(owner.sessionId, { scope: 'foreground' }).busy) return { status: 'busy' }
      return { status: 'failed', reason: error instanceof Error ? error.message : String(error) }
    }
    if (!connection?.submitShellTaskContinuation) return { status: 'failed', reason: 'runtime_unavailable' }
    const postConnect = this.validateShellTaskOwner(owner)
    if (
      !postConnect.valid ||
      connection.contextId !== owner.contextId ||
      connection.durableThreadId !== owner.nativeThreadId
    ) {
      return { status: 'invalid_owner' }
    }
    const entry = this.entryForContext(owner.sessionId, owner.contextId)
    if (
      !entry ||
      entry.closing ||
      entry.stopping ||
      this.isShuttingDown ||
      this.isWriteQuiesced ||
      this.getSessionBusyState(owner.sessionId, { scope: 'foreground' }).busy
    ) {
      return { status: 'busy' }
    }

    const toolCallIds = claim.tasks.flatMap((task) => (task.toolCallId ? [task.toolCallId] : []))
    const result = await connection.submitShellTaskContinuation({
      submissionId: claim.submissionId,
      batchId: claim.batchId,
      attempt: claim.attempt,
      replyId: owner.replyId,
      toolCallIds,
      executionIds: claim.tasks.map((task) => task.executionId)
    })
    if (
      (result.status === 'admitted' || result.status === 'in_flight') &&
      this.isCurrentEntry(entry) &&
      this.currentConnection(entry) === connection &&
      !entry.closing &&
      entry.runtimeState.execution.kind === 'idle'
    ) {
      this.startBackgroundContinuationTurn(entry, connection, {
        origin: { kind: 'background-work' },
        targetReplyId: owner.replyId,
        sourceToolCallIds: toolCallIds
      })
    }
    return result
  }

  beginTurn(input: BeginAgentSessionTurnInput): AgentSessionRuntimeHandle {
    this.assertSessionWritable(input.sessionId)
    const userMessage = input.userMessage ?? createSyntheticUserMessage(input.sessionId)
    // oxlint-disable-next-line no-restricted-globals -- Capture per-turn model/settings metadata before asynchronous native dispatch.
    const messageSnapshot = input.messageSnapshot ? structuredClone(input.messageSnapshot) : undefined
    const existing = this.selectRecoveredRoot(input.sessionId, input.assistantMessageId)
    if (existing && this.runtimeStatus(existing) === 'active') throw new AgentSessionEditError('busy')
    if (existing && (existing.agentId !== input.agentId || existing.agentType !== input.agentType)) {
      existing.lastResumeToken = undefined
      existing.usageCapture = undefined
      const closing = this.closingSessions.get(input.sessionId)
      if (closing) closing.resumeToken = undefined
      this.closeConnectionAsync(existing)
    }
    const turn = createSessionRun({
      taskIds: input.userMessage ? [input.userMessage.id] : [],
      runId: input.assistantMessageId,
      userMessage,
      modelId: input.modelId,
      messageSnapshot,
      shouldAutoName: input.shouldAutoName === true,
      reasoningEffort: input.reasoningEffort ?? 'default',
      serviceTier: input.serviceTier ?? 'standard',
      knowledgeBaseIds: getKnowledgeBaseIdsFromParts(userMessage.data.parts ?? []) ?? [],
      fastMode: input.fastMode === true,
      headless: input.headless === true,
      ...(input.headless === true && input.autoApproveHeadlessTools === true ? { autoApproveHeadlessTools: true } : {}),
      ...(input.headless === true && input.readonlyEventTurn === true ? { readonlyEventTurn: true } : {}),
      permissionModeOverride: input.permissionModeOverride,
      trustedNotifyChannels: input.trustedNotifyChannels
    })
    const { turnId } = turn
    agentSessionMessageService.linkReply(input.sessionId, turn.taskIds, input.assistantMessageId)
    if (input.headless !== true) {
      this._onInteractiveTurnStarted.fire({ sessionId: input.sessionId })
    }

    // Prewarming can replace the entry while prepareBranch awaits closure, so recheck before reuse.
    if (
      existing &&
      this.runtimeStatus(existing) === 'idle' &&
      existing.branchHead &&
      agentSessionMessageService.sharesBranch(input.sessionId, existing.branchHead, input.assistantMessageId)
    ) {
      this.clearIdleTimer(existing)
      existing.topicId = input.topicId
      this.setBranchStream(input.sessionId, existing.topicId)
      existing.sessionTraceId = input.traceId ?? existing.sessionTraceId
      existing.agentId = input.agentId
      existing.agentType = input.agentType
      existing.modelId = input.modelId
      existing.interactionWindowId = undefined
      existing.messageSnapshot = messageSnapshot
      existing.branchHead = input.assistantMessageId
      this.applyRuntimeStateEvent(existing, { type: 'begin-turn', turn, clearQueue: true })

      return {
        listeners: [
          this.createPersistenceListener(existing, turn),
          new AgentSessionRuntimeTerminalListener(this, input.sessionId, turnId),
          new TraceFlushListener(input.topicId)
        ],
        turnId,
        abortController: turn.abortController
      }
    }

    if (existing) void this.closeSession(input.sessionId)

    const entry: AgentSessionRuntimeEntry = {
      sessionId: input.sessionId,
      branchHead: input.assistantMessageId,
      topicId: input.topicId,
      sessionTraceId: input.traceId,
      agentId: input.agentId,
      agentType: input.agentType,
      modelId: input.modelId,
      messageSnapshot,
      runtimeState: createAgentSessionRuntimeState(turn),
      pendingInputs: existing?.pendingInputs
    }
    this.entries.set(input.sessionId, entry)
    this.setBranchStream(input.sessionId, entry.topicId)
    this.publishSessionReadiness(input.sessionId)
    this.syncRuntimeActivity()

    return {
      listeners: [
        this.createPersistenceListener(entry, turn),
        new AgentSessionRuntimeTerminalListener(this, input.sessionId, turnId),
        new TraceFlushListener(input.topicId)
      ],
      turnId,
      abortController: turn.abortController
    }
  }

  /**
   * Resolve the trusted gateway correlation into the active Run.
   * The gateway calls this at provider-request ingress, before any later agent edit,
   * message roll, or deletion can affect usage persistence.
   */
  getActiveUsageContext(sessionId: string, responseId?: string): InProcessUsageContext | undefined {
    const entry = this.entries.get(sessionId)
    if (!entry) return undefined
    const turn = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
    const attribution = (entry.usageAttribution ??= new AgentSessionUsageAttribution())
    const correlation = responseId ?? turn?.turnId
    if (turn && correlation && !responseId) this.bindUsage(entry, correlation, turn)
    return {
      agentSessionId: sessionId,
      traceContext: this.sessionTraceContext(entry, turn?.modelId),
      ...(turn
        ? {
            assistantMessageId: turn.runId,
            providerExchangeAttempt: beginProviderExchangeAttempt(
              buildAgentSessionTopicId(sessionId),
              turn.runId,
              turn.turnId
            )
          }
        : {}),
      source:
        sourceSnapshotFromMessageSnapshot(turn?.messageSnapshot ?? entry.messageSnapshot) ??
        (entry.messageSnapshot ? null : this.captureUsageSource(entry.agentId)),
      ...(correlation ? { recordInvocation: attribution.capture(correlation) } : {})
    }
  }

  private bindUsage(entry: AgentSessionRuntimeEntry, responseId: string, turn: AgentSessionRun): void {
    const { runId: assistantMessageId } = turn
    // Owners live as long as the session (Pi never idle-closes); a collected turn is no longer a reply.
    const turnRef = new WeakRef(turn)
    ;(entry.usageAttribution ??= new AgentSessionUsageAttribution()).bind(responseId, assistantMessageId, () => {
      const current = turnRef.deref()
      const reply = current && getAgentSessionRuntimeReply(entry.runtimeState, current)
      return (
        entry.persistedMessageIds?.has(assistantMessageId) === true ||
        (reply !== undefined && reply.delivery.kind !== 'reserved' && reply.delivery.kind !== 'failed')
      )
    })
  }

  private captureUsageSource(agentId: string): SourceSnapshot | null {
    const agent = agentService.getAgent(agentId)
    return agent
      ? { type: 'agent', id: agent.id, name: agent.name ?? null, icon: agent.configuration?.avatar ?? null }
      : null
  }

  /**
   * Moves output to the reply of inputs the runtime just placed. With native admission, an input
   * this process did not submit (queued before a restart) is read back from its bound user message.
   */
  private startPlacedInputs(
    entry: AgentSessionRuntimeEntry,
    ids: readonly string[],
    connection = this.currentConnection(entry),
    followUp = false
  ): boolean {
    const execution = entry.runtimeState.execution
    const deferred = execution.kind === 'autonomous-turn' ? execution.deferred?.turn : undefined
    if (deferred && ids.includes(deferred.userMessage.id)) {
      if (followUp) this.awaitFollowedOutcome(entry)
      this.applyRuntimeStateEvent(entry, { type: 'run-placed', turn: deferred })
      return true
    }
    const owned = new Set(getAgentSessionRuntimeTurns(entry.runtimeState).flatMap((turn) => turn.taskIds))
    const placed = ids.filter((id) => !owned.has(id))
    const inputs = this.pendingInputValues(entry, placed, true)
    if (connection?.threadInput?.followUp?.persistence === 'durable' && connection.contextId)
      for (const id of placed) {
        if (inputs.some((input) => input.message.id === id)) continue
        if (agentSessionMessageService.inputBinding(entry.sessionId, id)?.contextId !== connection.contextId) continue
        inputs.push({
          message: agentSessionMessageService.getSessionMessage(entry.sessionId, id),
          systemReminder: true
        })
      }
    if (!inputs.length) return ids.some((id) => owned.has(id))
    if (!followUp) {
      const run = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
      if (run && this.isTurnLive(entry, run)) {
        this.attachRunInputs(entry, run, inputs)
        return true
      }
      return false
    }
    const turn = this.reservePlacedRun(entry, inputs)
    if (turn && followUp) this.awaitFollowedOutcome(entry)
    if (turn) {
      void this.notifyTurnBefore(entry, turn, 'already-running')
      this.applyRuntimeStateEvent(entry, { type: 'run-placed', turn })
    }
    return turn !== undefined
  }

  /** A follow-up settles the open reply as answered; Durable reports its input's outcome only when the run ends. */
  private awaitFollowedOutcome(entry: AgentSessionRuntimeEntry): void {
    const execution = entry.runtimeState.execution
    if (execution.kind !== 'turn' && execution.kind !== 'autonomous-turn') return
    const { turn, delivery } = execution.reply
    if (delivery.kind !== 'open') return
    const outcomes = turn.taskIds.flatMap((id) => turn.inputOutcomes?.get(id) ?? [])
    const pending = new Set(turn.taskIds.filter((id) => !turn.inputOutcomes?.has(id)))
    const followed = { runId: turn.runId, pending, outcomes }
    for (const id of pending) (entry.followedReplies ??= new Map()).set(id, followed)
    if (!pending.size) this.correctFollowedRun(entry, followed, this.currentConnection(entry)?.contextId)
  }

  private attachRunInputs(
    entry: AgentSessionRuntimeEntry,
    run: AgentSessionRun,
    inputs: AgentRuntimeUserInput[]
  ): void {
    const taskIds = [...new Set([...run.taskIds, ...inputs.map(({ message }) => message.id)])]
    agentSessionMessageService.linkReply(entry.sessionId, taskIds, run.runId)
    run.taskIds = taskIds
    this.attachPendingRunCheckpoints(entry, run)
  }

  private attachPendingRunCheckpoints(entry: AgentSessionRuntimeEntry, run: AgentSessionRun): void {
    for (const id of run.taskIds) {
      const anchor = entry.pendingRunCheckpoints?.get(id)
      if (!anchor) continue
      run.forkAnchor = anchor
      entry.pendingRunCheckpoints!.delete(id)
    }
  }

  private reservePlacedRun(
    entry: AgentSessionRuntimeEntry,
    inputs: AgentRuntimeUserInput[]
  ): AgentSessionRun | undefined {
    if (!this.isCurrentEntry(entry)) return undefined
    const source = this.currentTurn(entry) ?? this.connectionTarget(entry)
    const input = inputs[0]
    if (!input) return undefined
    const turn = createSessionRun({
      runId: agentSessionMessageService.replyTo(entry.sessionId, input.message.id)?.id,
      taskIds: inputs.map(({ message }) => message.id),
      userMessage: input.message,
      parentId: input.message.id,
      modelId: source.modelId,
      messageSnapshot: input.messageSnapshot ?? entry.messageSnapshot,
      reasoningEffort: source.reasoningEffort,
      serviceTier: source.serviceTier,
      knowledgeBaseIds: source.knowledgeBaseIds,
      fastMode: source.fastMode,
      headless: source.headless === true && inputs.every((item) => item.headless === true),
      trustedNotifyChannels: source.trustedNotifyChannels
    })
    return turn
  }

  async getTransitionPreview(sessionId: string, branchHeadId?: string): Promise<AgentSessionTransitionPreview> {
    return previewSessionTransition(sessionId, branchHeadId)
  }

  private getAgentExecutionId(
    agent: AgentEntity | null | undefined,
    sessionModelOverride?: UniqueModelId | null
  ): ExecutionId | undefined {
    if (!agent) return
    const driver = runtimeDriverRegistry.getAgentSessionDriver(agent.type)
    return driver?.getExecutionId ? driver.getExecutionId(agent) : (sessionModelOverride ?? agent.model ?? undefined)
  }

  /**
   * Best-effort read of a session's model override for runtime bookkeeping.
   * Returns null when the session is gone (callers keep prior behavior) and
   * never throws: entry bookkeeping must not fail on a stale entry.
   */
  private readSessionModelOverride(sessionId: string): UniqueModelId | null {
    try {
      const model = agentSessionService.getById(sessionId).model ?? null
      return model && isUniqueModelId(model) ? model : null
    } catch {
      return null
    }
  }

  getFollowupQueueRevision(sessionId: string): number {
    return this.followupQueueRevisions.get(sessionId) ?? 0
  }

  private getSteerableTurnContext(sessionId: string) {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.closing || entry.stopping) return undefined
    const execution = entry.runtimeState.execution
    if (execution.kind !== 'turn' || execution.reply.delivery.kind !== 'open') return undefined
    const turn = execution.reply.turn
    if (!turn.taskIds[0] || turn.headless || !this.isTurnLive(entry, turn)) return undefined
    const connection = this.currentConnection(entry)
    if (!connection?.threadInput?.steer?.submit || !connection.contextId || !entry.connectionGeneration) {
      return undefined
    }
    const agent = agentService.getAgent(entry.agentId)
    const latestEffectiveModel =
      this.getAgentExecutionId(agent, this.readSessionModelOverride(sessionId)) ?? entry.modelId
    if (turn.modelId !== latestEffectiveModel) return undefined
    return { entry, turn, agent }
  }

  getActiveSteerableTurnId(sessionId: string): string | undefined {
    return this.getSteerableTurnContext(sessionId)?.turn.turnId
  }

  getActiveSteerableTurnConfig(sessionId: string):
    | {
        turnId: string
        reasoningEffort: ReasoningEffortOption
        serviceTier: ServiceTierSelection
        fastMode: boolean
      }
    | undefined {
    const ctx = this.getSteerableTurnContext(sessionId)
    if (!ctx) return undefined
    return {
      turnId: ctx.turn.turnId,
      reasoningEffort: ctx.turn.reasoningEffort,
      serviceTier: ctx.turn.serviceTier,
      fastMode: ctx.turn.fastMode
    }
  }

  canSteerFollowups(sessionId: string): boolean {
    return this.getActiveSteerableTurnId(sessionId) !== undefined
  }

  canAcceptNativeSteer(
    sessionId: string,
    candidate: {
      reasoningEffort?: ReasoningEffortOption
      serviceTier?: ServiceTierSelection
      fastMode?: boolean
      knowledgeBaseIds?: readonly string[]
      headless?: boolean
    } = {}
  ): boolean {
    if (candidate.headless === true) return false
    const ctx = this.getSteerableTurnContext(sessionId)
    if (!ctx) return false
    const reasoningEffort = candidate.reasoningEffort ?? 'default'
    const serviceTier = candidate.serviceTier ?? 'standard'
    const fastMode = candidate.fastMode === true
    const configuredKnowledgeBaseIds = ctx.agent?.knowledgeBaseIds
    return (
      ctx.turn.reasoningEffort === reasoningEffort &&
      ctx.turn.serviceTier === serviceTier &&
      ctx.turn.fastMode === fastMode &&
      knowledgeScopeEquals(
        resolveKnowledgeBaseScope(configuredKnowledgeBaseIds, ctx.turn.knowledgeBaseIds),
        resolveKnowledgeBaseScope(configuredKnowledgeBaseIds, candidate.knowledgeBaseIds ?? [])
      )
    )
  }

  private bumpFollowupQueueRevision(sessionId: string): number {
    const next = (this.followupQueueRevisions.get(sessionId) ?? 0) + 1
    this.followupQueueRevisions.set(sessionId, next)
    this._onFollowupsChanged.fire(sessionId)
    return next
  }

  async editFollowupAtomic(
    sessionId: string,
    inputId: string,
    expectedRevision: number,
    parts: CherryMessagePart[]
  ): Promise<{ ok: true } | { ok: false; reason: 'conflict' | 'unavailable' }> {
    if (this.isWriteQuiesced || this.isShuttingDown) return { ok: false, reason: 'unavailable' }
    this.assertSessionWritable(sessionId)
    const previous = this.followupEditLocks.get(sessionId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.followupEditLocks.set(sessionId, tail)
    await previous
    try {
      const entry = this.entries.get(sessionId)
      if (entry?.stopping) await entry.stopping.settled
      const currentEntry = this.entries.get(sessionId)
      const connection = currentEntry ? this.currentConnection(currentEntry) : undefined
      if (!currentEntry || currentEntry.closing || currentEntry.stopping || !connection?.changeFollowups) {
        return { ok: false, reason: 'unavailable' }
      }
      const topicId = currentEntry.topicId
      const token = randomUUID()
      const editor: FollowupEditOwner = {
        id: `headless:${token}`,
        // Never steal an edit hold owned by another live editor (e.g. Desktop composer).
        isLive: () => true
      }
      const begun = await this.changeFollowups(
        topicId,
        { type: 'begin-edit', inputId, revision: expectedRevision, token },
        editor
      )
      if (!begun) return { ok: false, reason: 'conflict' }
      try {
        const edited = await this.changeFollowups(
          topicId,
          { type: 'edit', inputId, revision: expectedRevision, token, parts },
          editor
        )
        if (!edited) {
          await this.changeFollowups(topicId, { type: 'cancel-edit', inputId, token }, editor).catch(() => false)
          return { ok: false, reason: 'conflict' }
        }
        return { ok: true }
      } catch (error) {
        await this.changeFollowups(topicId, { type: 'cancel-edit', inputId, token }, editor).catch(() => false)
        throw error
      }
    } finally {
      release()
      if (this.followupEditLocks.get(sessionId) === tail) {
        this.followupEditLocks.delete(sessionId)
      }
    }
  }

  async changeFollowups(
    topicId: string,
    change: AgentSessionFollowupChange,
    editor?: FollowupEditOwner,
    fence?: { expectedTurnId?: string; verifyExecution?: () => boolean }
  ): Promise<boolean> {
    if (!isAgentSessionTopic(topicId) || this.isWriteQuiesced || this.isShuttingDown) return false
    const sessionId = extractAgentSessionId(topicId)
    this.assertSessionWritable(sessionId)
    const entry = this.entryForContext(sessionId, extractAgentContextId(topicId))
    const writing = (async () => {
      if (change.type === 'resume' || 'token' in change) await entry?.stopping?.settled
      if (!entry || !this.isCurrentEntry(entry) || entry.topicId !== topicId || entry.closing || entry.stopping)
        return false
      const connection = this.currentConnection(entry)
      if (change.type === 'steer') {
        if (fence?.verifyExecution && !fence.verifyExecution()) return false
        const execution = entry.runtimeState.execution
        if (execution.kind !== 'turn' || execution.reply.delivery.kind !== 'open') return false
        const turn = execution.reply.turn
        if (fence?.expectedTurnId !== undefined && turn.turnId !== fence.expectedTurnId) return false
        const inputId = turn.taskIds[0]
        if (!inputId || turn.headless || !this.isTurnLive(entry, turn)) return false
        return (await connection?.changeFollowups?.(change, { inputId, replyId: turn.runId })) ?? false
      }
      return (await connection?.changeFollowups?.(change, undefined, editor)) ?? false
    })()
    return this.trackSessionWrite(sessionId, writing)
  }

  async listSessionCommands(sessionId: string): Promise<AgentSessionSlashCommand[]> {
    const key = AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId)
    const cached = application.get('CacheService').getShared(key)
    if (cached) return cached.filter((command) => command.source !== 'offline' || command.builtin)
    const session = agentSessionService.getById(sessionId)
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    return agent ? this.builtinCommands(agent.type) : []
  }

  private builtinCommands(type: AgentEntity['type']): AgentSessionSlashCommand[] {
    return [...AGENT_RUNTIME_BUILTIN_COMMANDS[type]]
  }

  async refreshSessionGoal(sessionId: string, branchSelected = false): Promise<void> {
    if (this.isShuttingDown || this.isWriteQuiesced) return
    const session = agentSessionService.getById(sessionId)
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    const driver = agent && runtimeDriverRegistry.getAgentSessionDriver(agent.type)
    if (session.deletedAt || !driver) return

    const db = application.get('DbService').getDb()
    const head = getAgentSessionHead(db, sessionId)
    const root = head ? childContexts.resolveBranchContextTx(db, sessionId, head).branchContext?.row : undefined
    const cache = application.get('CacheService')
    const key = AGENT_SESSION_GOAL_CACHE_KEY(sessionId)
    const cached = cache.getShared(key)
    if (cached && cached.contextId !== root?.id) cache.deleteShared(key)
    if (!root?.nativeThreadId) return

    const liveGoal = () => {
      const entry = this.entryForContext(sessionId, root.id)
      if (!entry || !this.currentConnection(entry)) return undefined
      return entry.goal === null || entry.goal?.contextId === root.id ? entry.goal : undefined
    }
    const live = liveGoal()
    if (
      live === undefined &&
      !driver.readGoalStatus &&
      branchSelected &&
      cache.getShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId))?.some((command) => command.goalStatus)
    ) {
      await this.refreshSessionCommands(sessionId)
      return
    }
    const saved = live === undefined ? await driver.readGoalStatus?.(root) : undefined
    const selected = getAgentSessionHead(db, sessionId)
    if (!selected || childContexts.resolveBranchContextTx(db, sessionId, selected).branchContext?.row.id !== root.id)
      return
    const latest = liveGoal()
    if (latest === undefined && saved === undefined) return
    const goal = latest !== undefined ? latest : saved ? { contextId: root.id, status: saved } : null
    if (!isDeepStrictEqual(cache.getShared(key) ?? null, goal)) cache.setShared(key, goal)
  }

  async refreshSessionCommands(sessionId: string): Promise<AgentSessionSlashCommand[]> {
    const session = agentSessionService.getById(sessionId)
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    if (!agent || session.deletedAt || !session.workspace?.path || this.isShuttingDown || this.isWriteQuiesced)
      return []
    const head = agentSessionMessageService.captureHead(sessionId)
    const capabilities = await runtimeDriverRegistry.getAgentSessionDriver(agent.type)?.commands?.({
      agent,
      session,
      branchHead: head
    })
    const offline = await capabilities?.listOffline?.()
    const key = AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId)
    const cache = application.get('CacheService')
    if (agentSessionMessageService.captureHead(sessionId) !== head) return cache.getShared(key) ?? []
    if (offline) {
      const live = (cache.getShared(key) ?? []).filter((command) => command.source !== 'offline')
      const displayCommands = [
        ...this.builtinCommands(agent.type),
        ...offline.map((descriptor) => {
          const command: RuntimeCatalogCommand = { ...descriptor }
          delete command.skillPath
          return command
        })
      ]
      cache.setShared(
        key,
        this.mergeCommandCatalog(
          live,
          displayCommands.map((command) => ({
            ...command,
            source: 'offline'
          }))
        )
      )
    }
    const hasStagedFollowups =
      agent.type === 'pi-durable' && agentSessionMessageService.stagedFollowups(sessionId).length > 0
    if (capabilities?.liveCatalog || hasStagedFollowups) {
      await this.prepareBranch(sessionId, head)
      if (agentSessionMessageService.captureHead(sessionId) !== head) return []
      const previousEntry = this.entries.get(sessionId)
      if (previousEntry && (previousEntry.agentId !== agent.id || previousEntry.agentType !== agent.type)) {
        return cache.getShared(key) ?? this.builtinCommands(agent.type)
      }
      const previousConnection = previousEntry && this.currentConnection(previousEntry)
      const connection = await this.ensureSessionConnection(sessionId)
      const entry = this.entries.get(sessionId)
      if (
        entry &&
        entry.agentId === agent.id &&
        entry.agentType === agent.type &&
        connection &&
        this.currentConnection(entry) === connection &&
        !entry.closing
      ) {
        const forceReload = capabilities?.liveCatalog === 'query' && previousConnection === connection
        const commands = await connection.getSupportedCommands?.(forceReload || undefined)
        if (
          this.currentConnection(entry) !== connection ||
          entry.closing ||
          agentSessionMessageService.captureHead(sessionId) !== head
        )
          return []
        if (commands) return this.publishSupportedCommands(entry, commands) ?? []
      }
    }
    return cache.getShared(key) ?? this.builtinCommands(agent.type)
  }

  private mergeCommandCatalog(live: AgentSessionSlashCommand[], offline: AgentSessionSlashCommand[]) {
    const liveNames = new Set(live.map(({ name }) => name))
    return [...live, ...offline.filter(({ name }) => !liveNames.has(name))]
  }

  async setLocalSessionInteractive(
    windowId: WindowId,
    sessionId: string,
    active: boolean,
    options?: { prewarmOnly?: boolean }
  ): Promise<void> {
    if (!active) {
      if (this.interactiveLocalSessions.get(windowId) === sessionId) this.releaseLocalSessionInterest(windowId)
      return
    }
    if (this.isShuttingDown || this.isWriteQuiesced) return
    const session = agentSessionService.getConversationById(sessionId)
    const config = this.localConfigForSession(sessionId, session.agentId)
    if (!session.workspace?.path || !config?.enabled || !supportsLocalInteractivePrewarm(config.presetId)) return

    if (this.interactiveLocalSessions.get(windowId) !== sessionId) {
      this.releaseLocalSessionInterest(windowId)
      this.interactiveLocalSessions.set(windowId, sessionId)
    }
    const entry = this.entries.get(sessionId)
    if (entry) this.clearIdleTimer(entry)
    await this.closingSessions.get(sessionId)?.promise
    if (this.interactiveLocalSessions.get(windowId) !== sessionId) return
    if (options?.prewarmOnly) {
      const currentEntry = this.entries.get(sessionId)
      if (currentEntry && this.currentConnection(currentEntry)) return
      await this.prewarmLocalSession(sessionId)
      return
    }
    await this.refreshSessionCommands(sessionId)
  }

  private async prewarmLocalSession(sessionId: string): Promise<void> {
    const session = agentSessionService.getById(sessionId)
    if (!session?.agentId || session.deletedAt || !session.workspace?.path) return
    const launch = resolveLocalLaunch(sessionId, session.agentId, this.entries.get(sessionId)?.branchHead)
    if (!launch?.config.enabled || !supportsLocalInteractivePrewarm(launch.config.presetId)) return
    const agent = agentService.getAgent(session.agentId)
    await prewarmLocalRuntimeSession(
      {
        sessionId,
        agentId: session.agentId,
        localTarget: launch.target,
        ...(agent?.configuration?.permission_mode ? { localPermissionMode: agent.configuration.permission_mode } : {})
      },
      launch.config,
      getSessionWorkingDirectory(session)
    )
  }

  /** Window-free preparation for remote control inspection; interactive-prewarm runtimes only, bounded by normal idle TTL. */
  async prepareLocalSessionControls(sessionId: string): Promise<LocalAgentSessionView> {
    const session = agentSessionService.getConversationById(sessionId)
    const config = this.localConfigForSession(sessionId, session.agentId)
    if (!config?.enabled || !supportsLocalInteractivePrewarm(config.presetId)) {
      return this.getLocalSessionView(sessionId)
    }
    if (this.isShuttingDown || this.isWriteQuiesced) throw new Error('Session writes are paused')
    if (!session.workspace?.path) {
      throw DataApiErrorFactory.invalidOperation('prepare local session controls', 'Session has no working directory')
    }
    await this.closingSessions.get(sessionId)?.promise
    await this.ensureSessionConnection(sessionId)
    return this.getLocalSessionView(sessionId)
  }

  assertFullAccessConfirmation(permissionMode: AgentPermissionMode | undefined, confirmedFullAccess?: boolean): void {
    if (isAgentFullAccessMode(permissionMode) && confirmedFullAccess !== true) {
      throw new ConfirmationRequiredError('Full access permission mode requires explicit confirmation')
    }
  }

  /** Unified model setter handling built-in, live ACP, and idle/SDK local sessions with busy guards. */
  async setSessionModel(sessionId: string, input: SessionModelSelectionInput): Promise<void> {
    this.assertSessionWritable(sessionId)
    const streamManager = application.getExisting?.('AiStreamManager') ?? application.get('AiStreamManager')
    if (
      this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy ||
      streamManager?.hasUnsettledTopicWork?.(buildAgentSessionTopicId(sessionId))
    ) {
      throw new AgentSessionEditError('busy')
    }
    const session = agentSessionService.getConversationById(sessionId)
    const agent = session.agentId ? agentService.getAgent(session.agentId) : null
    if (!agent) throw DataApiErrorFactory.notFound('Agent', session.agentId ?? '')

    if (agent.type !== 'local') {
      if (input.kind !== 'builtin') {
        throw DataApiErrorFactory.invalidOperation(
          'set session model',
          'Built-in agent session requires a provider model selection'
        )
      }
      agentSessionService.update(sessionId, { model: input.modelId })
      const entry = this.entries.get(sessionId)
      if (entry) {
        const effectiveModel = this.getAgentExecutionId(agent, input.modelId)
        if (effectiveModel && entry.modelId !== effectiveModel) {
          entry.modelId = effectiveModel
          this.invalidateContextUsage(entry)
        }
        await this.reconcileEntryConnection(entry, agent)
      }
      return
    }

    if (input.kind !== 'local') {
      throw DataApiErrorFactory.invalidOperation(
        'set session model',
        'Local agent session requires a local model selection'
      )
    }
    if (!agent.localRuntime?.enabled) {
      throw DataApiErrorFactory.invalidOperation('set session model', 'Local agent is disabled')
    }
    const connection = this.localOptionConnection(sessionId)
    if (
      connection?.selectModel &&
      input.selection?.kind === 'native' &&
      !connection.localRuntime?.sourceModelViaGateway
    ) {
      await this.selectLocalSessionModel(sessionId, input.selection.modelId)
      agentSessionService.updateLocalModel(sessionId, input.selection)
      connection.syncLocalModelTarget?.(input.selection)
      return
    }

    agentSessionService.updateLocalModel(sessionId, input.selection)
    const entry = this.entries.get(sessionId)
    if (entry) await this.reconcileEntryConnection(entry, agent)
  }

  getLocalSessionEffortOverride(sessionId: string): LocalAgentSessionOverrides['thoughtLevel'] | undefined {
    return this.getLocalSessionOverrides(sessionId)?.thoughtLevel
  }

  setIdleLocalThoughtLevel(
    sessionId: string,
    effort: { configId: string; value: string; modelId?: string }
  ): LocalAgentSessionView {
    const streamManager = application.getExisting?.('AiStreamManager')
    if (
      this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy ||
      streamManager?.hasUnsettledTopicWork?.(buildAgentSessionTopicId(sessionId))
    ) {
      throw new AgentSessionEditError('busy')
    }
    this.saveLocalSessionOverride(sessionId, { thoughtLevel: effort })
    const updatedView = this.getLocalSessionView(sessionId)
    application.getExisting?.('IpcApiService')?.broadcast('ai.local_agents.session_updated', {
      sessionId,
      ...updatedView
    })
    this._onLocalSessionUpdated.fire({ sessionId, view: updatedView })
    return updatedView
  }

  saveLocalSessionEffortOverride(
    sessionId: string,
    effort: { configId: string; value: string; modelId?: string }
  ): void {
    this.saveLocalSessionOverride(sessionId, { thoughtLevel: effort })
  }

  private releaseLocalSessionInterest(windowId: WindowId): void {
    const sessionId = this.interactiveLocalSessions.get(windowId)
    if (!sessionId) return
    this.interactiveLocalSessions.delete(windowId)
    const entry = this.entries.get(sessionId)
    if (entry) this.refreshIdleTimer(entry)
  }

  private async ensureSessionConnection(
    sessionId: string,
    root?: AgentSessionContextRow,
    preferredModelId?: UniqueModelId | null
  ): Promise<AgentRuntimeConnection | undefined> {
    this.assertSessionWritable(sessionId)
    if (this.isWriteQuiesced || this.isShuttingDown) throw new Error('Session writes are paused')
    const selected = this.entries.get(sessionId)
    const head = selected?.branchHead ?? agentSessionMessageService.captureHead(sessionId)
    const offBranch =
      root &&
      head &&
      childContexts.resolveBranchContextTx(application.get('DbService').getDb(), sessionId, head).branchContext?.row
        .id !== root.id
    let entry = offBranch ? this.secondaryRoots.get(root.id) : this.selectRecoveredRoot(sessionId, head)
    if (entry && root && this.currentConnection(entry)?.contextId === root.id) return this.currentConnection(entry)
    if (!entry) {
      const session = agentSessionService.getById(sessionId)
      const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
      const modelId = agent && this.getAgentExecutionId(agent, session.model ?? preferredModelId)
      if (!agent || !modelId) return
      entry = {
        sessionId,
        agentId: agent.id,
        agentType: agent.type,
        modelId,
        runtimeState: createAgentSessionRuntimeState(),
        topicId: buildAgentSessionTopicId(sessionId, offBranch ? root.id : undefined),
        sessionTraceId: agentSessionService.ensureTraceId(sessionId),
        secondaryContextId: offBranch ? root.id : undefined,
        branchHead: offBranch
          ? (childContexts.latestMessageIdForContextTx(application.get('DbService').getDb(), sessionId, root.id) ??
            undefined)
          : head
      }
      if (offBranch) this.secondaryRoots.set(root.id, entry)
      else this.entries.set(sessionId, entry)
    }
    if (!(await this.ensureConnection(entry))) return
    if (this.runtimeStatus(entry) === 'idle') this.refreshIdleTimer(entry)
    return this.currentConnection(entry)
  }

  /**
   * Push side of connection reconcile — a latency optimization over the pull that every fresh turn
   * runs in {@link ensureConnection}: agent edits apply to live/idle connections without waiting for
   * the next message. The connection's `reconcile` re-derives the desired config itself, so no
   * per-field knowledge lives here: safe tool-policy changes, permission mode included, hot-apply
   * even mid-turn, and spawn-frozen changes (model, workspace, skills, sub-models, MCP definitions,
   * …) report 'rebuild'. Inputs that change WITHOUT an agent-updated event
   * (in-session skill toggles, MCP definition edits, workspace switches) have no push at all and are
   * covered by the pull.
   */
  private async handleAgentUpdated(agentId: string, updates: UpdateAgentDto, agent: AgentEntity): Promise<void> {
    const modelEdited = Object.prototype.hasOwnProperty.call(updates, 'model')
    const localProfileChanged =
      agent.type === 'local' &&
      (Object.prototype.hasOwnProperty.call(updates, 'skillUpdates') ||
        Object.prototype.hasOwnProperty.call(updates, 'mcps') ||
        Object.prototype.hasOwnProperty.call(updates, 'instructions') ||
        Object.prototype.hasOwnProperty.call(updates, 'disabledTools') ||
        Object.prototype.hasOwnProperty.call(updates, 'configuration'))
    const cache = localProfileChanged ? application.get('CacheService') : undefined
    const reconciles: Promise<void>[] = []
    for (const entry of this.entries.values()) {
      if (entry.agentId !== agentId) continue
      if (cache) {
        cache.deleteShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(entry.sessionId))
        void this.refreshSessionCommands(entry.sessionId).catch(() => {})
      }

      // A cleared model (`PATCH { model: null }`) is unroutable only when no
      // session override remains — a session with its own model stays routable.
      const effectiveModel = this.getAgentExecutionId(agent, this.readSessionModelOverride(entry.sessionId))
      if (modelEdited && !effectiveModel) {
        this.invalidateModelClearedEntry(entry)
        continue
      }

      // Bookkeeping: fresh turns are stamped with (and steers gated on) the entry's latest model. A
      // live turn keeps its captured `turn.modelId` regardless. A per-session override wins over
      // the agent default so an agent edit can't clobber a session that pinned its own model.
      if (effectiveModel && entry.modelId !== effectiveModel) {
        entry.modelId = effectiveModel
        this.invalidateContextUsage(entry, { clearPersisted: true })
      }
      reconciles.push(this.reconcileEntryConnection(entry, agent))
    }
    await Promise.all(reconciles)
  }

  private async reconcileEntryConnection(entry: AgentSessionRuntimeEntry, agent?: AgentEntity): Promise<void> {
    const connection = this.currentConnection(entry)
    if (!connection) return

    let verdict: AgentRuntimeReconcileResult
    try {
      const target = this.connectionTarget(entry, agent)
      verdict = await connection.reconcile(target)
      if (
        (verdict === 'current' || verdict === 'patched') &&
        target.localPermissionMode &&
        !this.liveTurn(entry) &&
        !isAgentSessionRuntimeTransitioning(entry.runtimeState) &&
        !hasAgentSessionRuntimeBackgroundWork(entry.runtimeState)
      ) {
        verdict = await this.reconcileLocalPermission(entry, connection, target)
      }
    } catch (error) {
      logger.error('Connection reconcile threw; failing closed', { sessionId: entry.sessionId, error })
      this.closeFailedPolicyUpdateConnection(entry, connection)
      return
    }
    // The entry/connection may have been replaced while reconcile awaited — never act on a successor.
    if (!this.isCurrentEntry(entry) || this.currentConnection(entry) !== connection) return

    switch (verdict) {
      case 'current':
      case 'patched':
        return
      case 'rebuild': {
        // Safe live patches are already applied. Rebuild eagerly only when nothing is streaming —
        // a roll or non-terminal turn keeps its connection, and the next fresh turn's pull picks up
        // the rebuild.
        const hasLiveTurn =
          this.liveTurn(entry) !== undefined ||
          isAgentSessionRuntimeTransitioning(entry.runtimeState) ||
          hasAgentSessionRuntimeBackgroundWork(entry.runtimeState)
        if (!hasLiveTurn) {
          this.closeConnectionAsync(entry)
          if (
            (entry.pendingInputs?.size || this.hasInteractiveLocalSession(entry.sessionId)) &&
            !entry.closing &&
            !this.isShuttingDown
          ) {
            void this.ensureConnection(entry).catch((error) =>
              logger.warn('Failed to reconnect after runtime configuration changed', {
                sessionId: entry.sessionId,
                error
              })
            )
          }
        }
        return
      }
      case 'invalid':
        // Desired config no longer derivable (agent/session/model rows gone) — same full
        // invalidation as a cleared model.
        this.invalidateModelClearedEntry(entry)
        return
      case 'failed':
        // Fail closed: a failed live patch may have left the connection enforcing the OLD (looser)
        // policy — the snapshot's `permissionMode` gates `canUseTool`, so a failed tighten must not
        // keep running. Pause the live turn and tear the connection down.
        logger.error('Live connection reconcile failed; closing runtime connection', { sessionId: entry.sessionId })
        this.closeFailedPolicyUpdateConnection(entry, connection)
        return
    }
  }

  /**
   * An agent update cleared the model (`PATCH { model: null }` — `AgentEntitySchema.model` is nullable),
   * so the agent can no longer be routed to any model. Fully invalidate the runtime entry instead of only
   * closing its connection: pause a live turn so the renderer learns it stopped (the abort then tears the
   * session down via the turn stream's abort listener), then `closeSession` to settle the turn, drop queued
   * follow-ups, and close the connection. Removing the entry from the map also self-discards any in-flight
   * old-model connect (its entry is no longer current, so `connect()` closes the connection it opened
   * instead of installing it) — a modelless agent must not be left with a stale entry still targeting the
   * previous model.
   *
   * NOTE: deleting the model's `user_model` row also nulls `agent.model` via the FK (`onDelete: 'set null'`),
   * but that path (`ModelService.delete`/`bulkDelete`) emits no agent update, so it does NOT reach this
   * update-driven handler. The deleted-model runtime is covered elsewhere instead: a live turn finishes on
   * its captured model; a queued follow-up is caught by `startNextTurn`'s model re-check before it can start
   * on the stale model; and a fresh dispatch fails fast in the chat context with "no model configured".
   */
  private invalidateModelClearedEntry(entry: AgentSessionRuntimeEntry): void {
    if (this.liveTurn(entry)) {
      application.get('AiStreamManager').pauseRuntimeTurn(entry.topicId, 'agent-model-cleared')
    }
    void this.closeSession(entry.sessionId)
  }

  openTurnStream(input: OpenAgentSessionTurnStreamInput): AgentMessageStreamSource {
    const entry = this.entryForTurn(input.sessionId, (turn) => turn.turnId === input.turnId)
    const turn = entry ? this.currentTurn(entry) : undefined
    if (!entry || entry.closing || !turn || turn.turnId !== input.turnId) {
      throw new Error(`No active agent runtime turn ${input.turnId} for session ${input.sessionId}`)
    }
    if (input.interactionWindowId) entry.interactionWindowId = input.interactionWindowId

    let latestRuntimeStatusAdd: AgentPartChange | undefined
    const start = async (controller: NonNullable<AgentSessionRun['controller']>) => {
      try {
        this.clearIdleTimer(entry)
        turn.controller = controller
        this.applyRuntimeStateEvent(entry, { type: 'turn-stream-opened', turn })
        if (turn.projection) this.publishTurnMessage(entry, turn, turn.projection.replyEntries(turn.runId) ?? [])

        const onAbort = () => {
          // A native abort already ended the run; a retained connection has nothing to stop.
          if (input.signal.reason === 'agent-runtime-aborted' && this.currentConnection(entry)?.retainOnStop) return
          if (this.isTurnLive(entry, turn))
            void this.stopSession(entry.sessionId, input.signal.reason, extractAgentContextId(entry.topicId))
        }
        if (input.signal.aborted) {
          onAbort()
          return
        } else {
          input.signal.addEventListener('abort', onAbort, { once: true })
        }

        controller.enqueue({ type: 'start' })
        // A queued/autonomous handoff owns any chunks that arrived before this controller. The
        // state transition atomically transfers that buffer to this exact turn before admission.
        this.applyRuntimeStateEvent(entry, { type: 'flush-transition', turn })
        if (!this.isTurnLive(entry, turn)) return
        const runtimeStatusPartId = `${turn.runId}:runtime-status`
        let runtimeStatusAdded = false
        const emitRuntimeStatus = (stage: RuntimeStatusPartData) => {
          if (!this.isTurnLive(entry, turn)) return
          const part = { type: 'data-runtime-status' as const, id: 'runtime-status', data: stage }
          const addPatch: AgentPartChange = {
            type: 'part-add',
            partId: runtimeStatusPartId,
            placement: { messageId: turn.runId, pos: 0 },
            archiveMessageId: turn.runId,
            part
          }
          latestRuntimeStatusAdd = stage ? addPatch : undefined
          if (!runtimeStatusAdded) {
            runtimeStatusAdded = true
            controller.part(addPatch)
          } else {
            controller.part({
              type: 'part-put',
              partId: runtimeStatusPartId,
              archiveMessageId: turn.runId,
              part
            })
          }
          controller.enqueue({ type: 'data-runtime-status', id: 'runtime-status', data: stage })
        }
        const onStage = (stage: NonNullable<RuntimeStatusPartData>) => {
          emitRuntimeStatus(stage)
        }
        let listeners = this.connectionStageListeners.get(entry)
        if (!listeners) {
          listeners = new Set()
          this.connectionStageListeners.set(entry, listeners)
        }
        listeners.add(onStage)
        const existingStage = this.connectionAttempts.get(entry)?.stage
        if (existingStage) onStage(existingStage)
        let connected = false
        try {
          connected = await this.ensureConnection(entry)
        } finally {
          listeners.delete(onStage)
          if (listeners.size === 0) this.connectionStageListeners.delete(entry)
        }
        if (!connected || !this.isCurrentEntry(entry) || !this.isTurnLive(entry, turn)) return
        if (runtimeStatusAdded) emitRuntimeStatus(null)
        await this.admitTurn(entry, turn)
      } catch (error) {
        controller.error(error)
      }
    }
    const cancel = () => {
      // Routed through the machine so the settle is a real transition (`awaiting-persistence`)
      // rather than an out-of-band mutation the busy/live queries cannot see.
      this.applyRuntimeStateEvent(entry, { type: 'runtime-terminal', turn, outcome: { status: 'paused' } })
    }
    const parts = new Emitter<AgentPartChange>()
    const reconciled = new Emitter<readonly ExecutionPart[]>()
    return {
      kind: 'messages',
      onPart: (listener) => {
        const sub = parts.event(listener)
        if (latestRuntimeStatusAdd) {
          const snapshot = latestRuntimeStatusAdd
          queueMicrotask(() => listener(snapshot))
        }
        return sub
      },
      onMessageReconciled: reconciled.event,
      readParts: () => turn.projection?.replyEntries(turn.runId) ?? [],
      stream: new ReadableStream<MessageStreamEvent>({
        start: (controller) =>
          start({
            enqueue: (chunk) => controller.enqueue({ type: 'control', chunk }),
            message: (entries) => reconciled.fire(entries),
            part: (change) => parts.fire(change),
            close: () => controller.close(),
            error: (error) => {
              controller.enqueue({ type: 'error', error })
              controller.close()
            }
          }),
        cancel
      })
    }
  }

  enqueueUserMessage(
    sessionId: string,
    message: AgentSessionMessageEntity,
    opts: {
      headless?: boolean
      autoApproveHeadlessTools?: boolean
      readonlyEventTurn?: boolean
      permissionModeOverride?: AgentPermissionMode
      trustedNotifyChannels?: readonly NotifyChannel[]
      messageSnapshot?: MessageSnapshot
      reasoningEffort?: ReasoningEffortOption
      serviceTier?: ServiceTierSelection
      fastMode?: boolean
      /** Answer after the current work instead of steering it. */
      followUp?: boolean
    } = {}
  ): void {
    this.assertSessionWritable(sessionId)
    const entry = this.entries.get(sessionId)
    if (!entry || entry.pendingInputs?.has(message.id)) return

    this.clearIdleTimer(entry)
    const headless = opts.headless === true
    const trustedNotifyChannels = opts.trustedNotifyChannels
    // oxlint-disable-next-line no-restricted-globals -- Capture queued-input model/settings metadata before native placement.
    const messageSnapshot = opts.messageSnapshot ? structuredClone(opts.messageSnapshot) : undefined
    const reasoningEffort = opts.reasoningEffort ?? 'default'
    const serviceTier = opts.serviceTier ?? 'standard'
    const knowledgeBaseIds = getKnowledgeBaseIdsFromParts(message.data.parts ?? []) ?? []
    const fastMode = opts.fastMode === true

    const turn = this.currentTurn(entry)
    // Refresh before steering so a changed session model queues a new turn.
    // Scheduled headless inputs continue to use the Agent default.
    const latestEffectiveModel =
      this.getAgentExecutionId(
        agentService.getAgent(entry.agentId),
        headless && !message.delivery ? null : this.readSessionModelOverride(sessionId)
      ) ?? entry.modelId
    if (latestEffectiveModel !== entry.modelId) entry.modelId = latestEffectiveModel
    // A changed model/reasoning/service-tier/Fast/knowledge scope must queue as the next turn.
    const configuredKnowledgeBaseIds = agentService.getAgent(entry.agentId)?.knowledgeBaseIds
    const canUseCurrentTurnConfig =
      turn?.modelId === entry.modelId &&
      turn.reasoningEffort === reasoningEffort &&
      turn.serviceTier === serviceTier &&
      turn.fastMode === fastMode &&
      knowledgeScopeEquals(
        resolveKnowledgeBaseScope(configuredKnowledgeBaseIds, turn.knowledgeBaseIds),
        resolveKnowledgeBaseScope(configuredKnowledgeBaseIds, knowledgeBaseIds)
      )
    const interactive =
      turn !== undefined && !entry.stopping && turn.headless !== true && !headless && canUseCurrentTurnConfig
    const connection = this.currentConnection(entry)
    const nextTurn: QueuedAgentSessionInput = {
      message,
      reasoningEffort,
      serviceTier,
      knowledgeBaseIds,
      fastMode,
      steer: !opts.followUp,
      ...(headless ? { headless } : {}),
      ...(headless && opts.autoApproveHeadlessTools === true ? { autoApproveHeadlessTools: true } : {}),
      ...(headless && opts.readonlyEventTurn === true ? { readonlyEventTurn: true } : {}),
      ...(opts.permissionModeOverride ? { permissionModeOverride: opts.permissionModeOverride } : {}),
      ...(trustedNotifyChannels !== undefined ? { trustedNotifyChannels } : {}),
      ...(messageSnapshot ? { messageSnapshot } : {})
    }
    const canSteer =
      interactive &&
      !opts.followUp &&
      entry.runtimeState.execution.kind === 'turn' &&
      entry.runtimeState.execution.reply.delivery.kind === 'open' &&
      this.isTurnLive(entry, turn)
    const native = canSteer
      ? connection?.threadInput?.steer?.submit
      : interactive && opts.followUp
        ? connection?.threadInput?.followUp?.submit
        : undefined
    const generation = entry.connectionGeneration
    const contextId = connection?.contextId
    if (native && contextId && generation) {
      const input: AgentRuntimeUserInput = {
        // oxlint-disable-next-line no-restricted-globals -- Native placement can mutate its submitted message.
        message: structuredClone(message),
        systemReminder: !opts.followUp,
        headless,
        ...(messageSnapshot ? { messageSnapshot } : {})
      }
      bindNativeInput(sessionId, contextId, message)
      const pending = (entry.pendingInputs ??= new Map())
      pending.set(message.id, { input, nextTurn: { ...nextTurn, message: input.message }, generation, contextId })
      const inputId = runtimeId<'input'>(message.id)
      const submit = async () => {
        const result = await native({ inputId, message: input.message, systemReminder: input.systemReminder })
        if (result.inputId !== inputId) throw new Error('Native input receipt names a different input')
        if (result.status === 'rejected' || result.status === 'unsupported') {
          this.fallbackNativeInput(entry, generation, contextId, result)
          return
        }
        if (pending.has(inputId) && this.isCurrentGeneration(entry, generation)) this.publishInputReceipt(entry, result)
        if (result.status === 'acknowledged' && result.facts.includes('locally-handled')) {
          markLocalInput(sessionId, contextId, inputId)
          pending.delete(inputId)
        } else if (!connection.lookupInput && result.status === 'unknown') {
          pending.delete(inputId)
        }
      }
      void submit().catch((error: unknown) => {
        if (pending.has(inputId) && this.isCurrentGeneration(entry, generation))
          this.publishPendingSteer(entry, inputId, false)
        if (!connection.lookupInput) pending.delete(inputId)
        logger.warn('Native input delivery unknown', { sessionId, inputId, error })
      })
      return
    }
    this.applyRuntimeStateEvent(entry, { type: 'queue-turn', turn: nextTurn })
  }

  markTurnTerminal(sessionId: string, status: AgentSessionRuntimeTerminalStatus, expectedTurnId?: string): void {
    const entry = expectedTurnId
      ? this.entryForTurn(sessionId, (turn) => turn.turnId === expectedTurnId)
      : this.entries.get(sessionId)
    if (!entry) {
      this._onRuntimeIdle.fire({ sessionId })
      return
    }
    const completedTurn = expectedTurnId
      ? getAgentSessionRuntimeTurns(entry.runtimeState).find((turn) => turn.turnId === expectedTurnId)
      : this.currentTurn(entry)
    if (!completedTurn || entry.closing) return
    const reply = getAgentSessionRuntimeReply(entry.runtimeState, completedTurn)
    if (!reply || ['suspending', 'settled', 'failed'].includes(reply.delivery.kind)) return
    const isRowRoll =
      entry.runtimeState.execution.kind === 'run-handoff' && entry.runtimeState.execution.source.turn === completedTurn
    this.applyRuntimeStateEvent(entry, { type: 'turn-terminal', turn: completedTurn, status })
    const exchangeAttempt = findProviderExchangeAttempt(buildAgentSessionTopicId(sessionId), completedTurn.runId)
    if (exchangeAttempt?.executionId === completedTurn.turnId) {
      finishProviderExchangeAttempt(exchangeAttempt, status === 'error')
    }
    if (status === 'success' && !isRowRoll) this.startPromptPrediction(entry)
    const terminal: AgentSessionTurnTerminalEvent = {
      sessionId,
      assistantMessageId: completedTurn.runId,
      status,
      boundary: isRowRoll ? 'row-roll' : 'turn'
    }
    const stopped = entry.stopping?.input
    // Stop may still replace this reply's status, and deliveries finalize on the first terminal.
    if (stopped?.replyId === terminal.assistantMessageId) {
      stopped.terminal = { ...terminal, userCancelled: true }
    } else this.emitTurnTerminal(terminal)
    this.refreshIdleTimer(entry)
    if (!this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy) this._onRuntimeIdle.fire({ sessionId })
  }

  /**
   * Ends a session's work after its stream aborts. User Stop on a `retainOnStop` connection only
   * interrupts and keeps the connection; other aborts close the session as before.
   */
  stopSession(sessionId: string, reason: unknown, contextId?: string): Promise<void> {
    const entry = this.entryForContext(sessionId, contextId)
    if (USER_STOP_REASONS.has(reason)) {
      const stopContextId = contextId ?? (entry ? this.currentConnection(entry)?.contextId : undefined)
      application.get('AgentTaskNotificationService').cancelShellWakeups({
        conversationId: terminalConversationId.parse(sessionId),
        ...(stopContextId ? { contextId: stopContextId } : {})
      })
    }
    if (contextId && entry?.topicId !== buildAgentSessionTopicId(sessionId, contextId)) return Promise.resolve()
    const close = (interrupt: boolean) =>
      entry?.secondaryContextId ? this.closeSecondary(entry, interrupt) : this.closeSession(sessionId, interrupt)
    const connection = entry && !entry.closing && !this.isShuttingDown ? this.currentConnection(entry) : undefined
    if (
      reason === 'user-requested' &&
      entry &&
      !entry.stopping &&
      !this.entryCanWrite(entry) &&
      !entry.pendingInputs?.size &&
      !this.connectionAttempts.has(entry) &&
      !this.closingSessions.has(sessionId) &&
      connection &&
      !connection.retainOnStop &&
      connection.isIdleForStop?.() === true
    ) {
      entry.prediction?.controller.abort()
      return Promise.resolve()
    }
    if (!entry || !connection?.retainOnStop || !connection.interrupt || !USER_STOP_REASONS.has(reason))
      // Durable shutdown preserves work; user Stop must record cancellation before closing.
      return close(!this.isShuttingDown && reason !== 'app-shutdown')
    if (entry.stopping) return entry.stopping.settled
    const confirmation = Promise.withResolvers<void>()
    const turn = this.liveTurn(entry)
    const stopping: NonNullable<AgentSessionRuntimeEntry['stopping']> = {
      connection,
      confirmed: () => confirmation.resolve(),
      settled: Promise.resolve(),
      ...(turn &&
        !turn.continuedInBackground && { input: { ids: turn.taskIds, replyId: turn.runId, outcomes: new Map() } })
    }
    entry.stopping = stopping
    this.publishSessionReadiness(sessionId)
    // Inputs still pending Main admission have no durable receipt to pause.
    if (entry.agentType === 'pi-durable')
      for (const { message } of entry.runtimeState.queue)
        if (agentSessionMessageService.isStagedFollowup(entry.sessionId, message.id))
          agentSessionMessageService.markUserMessageUnsent(entry.sessionId, message.id)
    this.applyRuntimeStateEvent(entry, { type: 'clear-queue' })
    this.applyRuntimeStateEvent(entry, { type: 'connection-occupancy', occupancy: 'stopping', active: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    // The bound includes the native interrupt itself, which awaits admission and child stops.
    const unconfirmed = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Agent runtime stop was not confirmed')), 20_000)
    })
    let interruptSettled = false
    const interrupted = connection.interrupt().finally(() => (interruptSettled = true))
    stopping.settled = Promise.race([interrupted.then(() => confirmation.promise), unconfirmed])
      .then(
        () => this.correctStoppedReply(entry, connection, stopping.input),
        (error) => {
          logger.warn('Agent runtime stop failed; closing the session', { sessionId, error })
          // Closing waits for its interrupt, so a still-pending one would block the close as well.
          return close(interruptSettled)
        }
      )
      .finally(() => {
        clearTimeout(timer)
        if (entry.stopping === stopping) {
          delete entry.stopping
          this.publishSessionReadiness(sessionId)
        }
        if (stopping.input?.terminal) this.emitTurnTerminal(stopping.input.terminal)
      })
    return stopping.settled
  }

  /** The native run can finish before the stop lands; its outcome then replaces the paused reply. */
  private async correctStoppedReply(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection,
    stopped: NonNullable<AgentSessionRuntimeEntry['stopping']>['input']
  ): Promise<void> {
    if (!stopped || !connection.contextId) return
    try {
      const outcomes: NativeInputState[] = []
      for (const id of stopped.ids) {
        let outcome = stopped.outcomes.get(id)
        if (!outcome && connection.lookupInput) {
          const recorded = await connection.lookupInput(connection.contextId, id)
          if (recorded.status === 'confirmed' && recorded.value.found) outcome = recorded.value.input
        }
        if (!outcome?.outcome) return
        outcomes.push(outcome)
      }
      const outcome = runInputOutcome(outcomes)
      if (!outcome || outcome.outcome === 'aborted') return
      await application.get('AiStreamManager').drainRuntimeReply(entry.topicId, stopped.replyId)
      if (!this.isCurrentEntry(entry)) return
      // The native settle reports its own terminal in place of the held paused one.
      stopped.terminal = undefined
      this.settleFromNativeOutcome(entry, this.rootProjection(entry, connection.contextId), stopped.replyId, outcome)
    } catch (error) {
      logger.warn('Failed to apply the native outcome to a stopped reply', { sessionId: entry.sessionId, error })
    }
  }

  closeSession(sessionId: string, interrupt = false, reason?: 'idle'): Promise<void> {
    const entry = this.entries.get(sessionId)
    const attempt = entry && this.connectionAttempts.get(entry)
    if (interrupt && attempt) attempt.interrupt = true
    const priorClosing = this.closingSessions.get(sessionId)
    entry?.prediction?.controller.abort()
    if (!entry) return priorClosing?.promise ?? Promise.resolve()
    if (priorClosing?.entry === entry) return priorClosing.promise
    const closing = this.closeEntry(entry, interrupt, reason)
      .then(() => {
        entry.usageAttribution?.close()
        if (this.entries.get(sessionId) === entry && !entry.pendingInputs?.size) {
          this.entries.delete(sessionId)
          this._onRuntimeIdle.fire({ sessionId })
        }
      })
      .catch((error) => {
        logger.warn('Agent session close retained unpersisted reply state', { sessionId, error })
        throw error
      })
    const barrier = this.trackSessionClosing(sessionId, closing, entry.lastResumeToken, entry.branchHead, entry)

    return barrier
  }

  async closeSessionForArchive(sessionId: string): Promise<void> {
    await this.closeSession(sessionId)
    await application.get('ClaudeCodeWarmQueryManager').close(sessionId)
    const session = this.tryGetSession(sessionId)
    const sessionCwd = session?.workspace?.path ? getSessionWorkingDirectory(session) : undefined
    await closeLocalRuntimeWarmSession(sessionId, sessionCwd)
    for (const entry of this.secondaryRoots.values()) {
      if (entry.sessionId === sessionId) await this.closeSecondary(entry)
    }
    while (this.closingSessions.has(sessionId)) {
      await this.closingSessions.get(sessionId)!.promise
    }
    const failed = this.failedClosures.get(sessionId)
    if (this.entries.has(sessionId)) throw new AgentSessionEditError('close_failed')
    for (const connection of failed ?? []) await this.closeRuntimeConnection(connection, sessionId, true)
    if (this.failedClosures.has(sessionId) || this.entries.has(sessionId)) {
      throw new AgentSessionEditError('close_failed')
    }
    const cache = application.get('CacheService')
    cache.deleteShared(AGENT_SESSION_GOAL_CACHE_KEY(sessionId))
    cache.deleteShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId))
    cache.deleteShared(AGENT_SESSION_READINESS_CACHE_KEY(sessionId))
    this.lastPublishedReadiness.delete(sessionId)
  }

  private trackSessionClosing(
    sessionId: string,
    closing: Promise<void>,
    resumeToken?: string,
    branchHead?: string,
    entry?: AgentSessionRuntimeEntry
  ): Promise<void> {
    const priorClosing = this.closingSessions.get(sessionId)
    const barrier = {
      entry: entry ?? priorClosing?.entry,
      promise: Promise.allSettled(priorClosing ? [priorClosing.promise, closing] : [closing]).then(() => {
        if (this.closingSessions.get(sessionId) === barrier) {
          this.closingSessions.delete(sessionId)
          this.publishSessionReadiness(sessionId)
        }
        this.syncRuntimeActivity()
      }),
      branchHead: resumeToken ? branchHead : priorClosing?.branchHead,
      resumeToken: resumeToken ?? priorClosing?.resumeToken
    }
    this.closingSessions.set(sessionId, barrier)
    this.publishSessionReadiness(sessionId)
    this.syncRuntimeActivity()
    return barrier.promise
  }

  /** Close owned primary and secondary entries only after every matching session is free of turns and background work. */
  async closeIdleSessions(sessionIds: readonly string[]): Promise<boolean> {
    const targets = new Set(sessionIds)
    const entries = [...this.allEntries()].filter((entry) => targets.has(entry.sessionId))
    if (entries.some((entry) => this.getSessionBusyState(entry.sessionId, { scope: 'archive' }).busy)) return false
    const secondaryEntries = entries.filter(
      (entry) => !!entry.secondaryContextId && this.secondaryRoots.get(entry.secondaryContextId) === entry
    )
    const primarySessionIds = new Set(
      entries.filter((entry) => !secondaryEntries.includes(entry)).map((entry) => entry.sessionId)
    )
    await Promise.all([...primarySessionIds].map((sessionId) => this.closeSession(sessionId)))
    await Promise.all(secondaryEntries.map((entry) => this.closeSecondary(entry)))
    return true
  }

  private publishSessionReadiness(sessionId: string): void {
    try {
      const state = this.evaluateSessionBusyState(sessionId, { scope: 'idle' })
      if (!state.busy) {
        if (!this.lastPublishedReadiness.has(sessionId)) return
        application.get('CacheService').deleteShared(AGENT_SESSION_READINESS_CACHE_KEY(sessionId))
        this.lastPublishedReadiness.delete(sessionId)
        return
      }
      if (this.lastPublishedReadiness.get(sessionId) === state.reason) return
      application.get('CacheService').setShared(AGENT_SESSION_READINESS_CACHE_KEY(sessionId), state)
      this.lastPublishedReadiness.set(sessionId, state.reason)
    } catch (error) {
      // Readiness projection failures must not interrupt session lifecycle transitions.
      logger.warn('Failed to publish agent session readiness state', error as Error, { sessionId })
    }
  }

  private publishTrackedSessionsReadiness(): void {
    const sessionIds = new Set([...this.listTrackedSessionIds(), ...this.lastPublishedReadiness.keys()])
    for (const sessionId of sessionIds) this.publishSessionReadiness(sessionId)
  }

  /**
   * Read-only readiness query for host and runtime connections. It does not open connections,
   * change runtime state, or update timers.
   *
   * - `foreground` checks the edit lock, workspace change lock, and the primary entry's closing state, commands,
   *   and foreground execution. It excludes background work, secondary entries, approvals, forks, and composer follow-ups.
   * - `runtime` also checks the primary entry's background work.
   * - `archive` checks the edit lock and foreground/background work across primary and secondary entries.
   * - `idle` (default) checks primary-entry readiness for editing or switching context, including background work,
   *   host shutdown/quiesce, failed or pending closures, connection attempts, forks, approvals, and composer follow-ups.
   *   Its runtime checks are limited to the primary entry, and pending native inputs are outside this scope.
   * - `teardown` enforces both `idle` and `archive` (primary host readiness plus all secondary entries).
   *
   * Pass `excludeSlashCommandRequestId` during command execution to ignore its own request ID
   * while still observing every other blocking state.
   */
  getSessionBusyState(
    sessionId: string,
    options?: { scope?: AgentSessionBusyScope; excludeSlashCommandRequestId?: string }
  ): AgentSessionBusyState {
    return this.evaluateSessionBusyState(sessionId, {
      scope: options?.scope ?? 'idle',
      excludeSlashCommandRequestId: options?.excludeSlashCommandRequestId
    })
  }

  private evaluateSessionBusyState(
    sessionId: string,
    {
      scope,
      excludeSlashCommandRequestId,
      ownEdit
    }: {
      scope: AgentSessionBusyScope
      excludeSlashCommandRequestId?: string
      ownEdit?: boolean
    }
  ): AgentSessionBusyState {
    const isIdleLike = scope === 'idle' || scope === 'teardown'
    if (isIdleLike && this.failedClosures.has(sessionId)) return { busy: true, reason: 'close_failed' }
    if (!ownEdit && this.forks.edits.has(sessionId)) return { busy: true, reason: 'edit_in_progress' }

    if (scope === 'archive') {
      for (const candidate of this.allEntries()) {
        if (candidate.sessionId !== sessionId) continue
        const reason = this.getEntryBusyReason(candidate, { includeBackground: true, excludeSlashCommandRequestId })
        if (reason) return { busy: true, reason }
      }
      const topicId = buildAgentSessionTopicId(sessionId)
      const cachedDurableFollowups = application
        .get('CacheService')
        .getShared(AGENT_SESSION_FOLLOWUPS_CACHE_KEY(topicId))
      const hasDurableFollowups = cachedDurableFollowups
        ? cachedDurableFollowups.items.length > 0
        : typeof agentSessionMessageService.stagedFollowups === 'function' &&
          agentSessionMessageService.stagedFollowups(sessionId).length > 0
      if (application.get('ComposerFollowupQueueService').hasQueuedItemsForSession(topicId) || hasDurableFollowups) {
        return { busy: true, reason: 'queued_followups' }
      }
      return { busy: false }
    }

    if (!ownEdit && this.workspaceChanges.has(sessionId)) return { busy: true, reason: 'workspace_change' }

    const entry = this.entries.get(sessionId)
    if (isIdleLike) {
      if (!ownEdit && entry?.closing) return { busy: true, reason: 'closing' }
      if (this.isShuttingDown) return { busy: true, reason: 'shutting_down' }
      if (this.isWriteQuiesced) return { busy: true, reason: 'write_quiesced' }
      if (this.closingSessions.has(sessionId)) return { busy: true, reason: 'closing' }
      if (entry && this.connectionAttempts.has(entry)) return { busy: true, reason: 'connecting' }
      if ([...this.forks.pending.values()].some((operation) => operation.sourceSessionId === sessionId)) {
        return { busy: true, reason: 'fork_pending' }
      }
      if (toolApprovalRegistry.hasSession(sessionId)) return { busy: true, reason: 'pending_approval' }
    }

    const reason =
      entry &&
      this.getEntryBusyReason(entry, {
        includeBackground: scope === 'runtime',
        excludeSlashCommandRequestId,
        ignoreClosing: ownEdit
      })
    if (reason) return { busy: true, reason }
    if (isIdleLike) {
      if (!ownEdit && entry?.stopping) return { busy: true, reason: 'stopping' }
      if (
        application.get('ComposerFollowupQueueService').hasQueuedItemsForSession(buildAgentSessionTopicId(sessionId))
      ) {
        return { busy: true, reason: 'queued_followups' }
      }
      if (entry && hasAgentSessionRuntimeBackgroundWork(entry.runtimeState)) {
        return { busy: true, reason: 'background_work' }
      }
    }
    if (scope === 'teardown') {
      for (const candidate of this.allEntries()) {
        if (candidate.sessionId !== sessionId || candidate === entry) continue
        const secondaryReason = this.getEntryBusyReason(candidate, {
          includeBackground: true,
          excludeSlashCommandRequestId,
          ignoreClosing: ownEdit
        })
        if (secondaryReason) return { busy: true, reason: secondaryReason }
      }
    }
    return { busy: false }
  }

  private getEntryBusyReason(
    entry: AgentSessionRuntimeEntry,
    options: { includeBackground: boolean; excludeSlashCommandRequestId?: string; ignoreClosing?: boolean }
  ): 'closing' | 'slash_command_pending' | 'foreground_busy' | 'background_work' | undefined {
    if (!options.ignoreClosing && entry.closing === true) return 'closing'
    if (entry.slashCommandRequestId && entry.slashCommandRequestId !== options.excludeSlashCommandRequestId) {
      return 'slash_command_pending'
    }
    if (isAgentSessionRuntimeBusy(entry.runtimeState)) return 'foreground_busy'
    if (options.includeBackground && hasAgentSessionRuntimeBackgroundWork(entry.runtimeState)) return 'background_work'
    return undefined
  }

  /**
   * Whether the session has a turn in flight or about to start: a non-terminal current turn,
   * a scheduled/running launch, or queued follow-ups. The dispatcher
   * uses this — NOT `AiStreamManager.hasLiveStream` — to decide enqueue-vs-begin, because
   * `hasLiveStream` is false during the inter-turn drain window while the entry is still
   * mid-transition; a fresh dispatch trusting `hasLiveStream` there would clobber the drain via
   * `beginTurn`.
   */
  /**
   * @deprecated Prefer `getSessionBusyState(sessionId, { scope: 'foreground' }).busy` so the
   * checked readiness scope is explicit at every call site.
   */
  isSessionBusy(sessionId: string): boolean {
    return this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy
  }

  isSlashCommandPending(sessionId: string): boolean {
    return !!this.entries.get(sessionId)?.slashCommandRequestId
  }

  /**
   * @deprecated Prefer `getSessionBusyState(sessionId, { scope: 'archive' }).busy` so the
   * checked readiness scope is explicit at every call site.
   */
  isSessionBusyForArchive(sessionId: string): boolean {
    return this.getSessionBusyState(sessionId, { scope: 'archive' }).busy
  }

  private entryCanWrite(entry: AgentSessionRuntimeEntry): boolean {
    return this.getEntryBusyReason(entry, { includeBackground: true }) !== undefined
  }

  /** Turn-local notification authority. Undefined lets the resolver use the linked source channel. */
  getTurnTrustedNotifyChannels(sessionId: string): readonly NotifyChannel[] | undefined {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.runtimeState.execution.kind === 'idle') return undefined
    return this.connectionTarget(entry).trustedNotifyChannels
  }

  /** Whether any agent session can still mutate its DB row or external runtime files. */
  hasBusySessions(): boolean {
    if (this.forks.edits.size || this.failedClosures.size) return true
    if (this.closingSessions.size > 0) return true
    if (this.inFlightSessionWrites.size > 0) return true
    if (this.recovery || this.replyRecoveries.size) return true
    for (const entry of this.allEntries()) if (this.entryCanWrite(entry)) return true
    return false
  }

  /** Session IDs currently tracked in memory across active entries, forks, edits, approvals, and queues. */
  listTrackedSessionIds(): string[] {
    const sessionIds = new Set<string>()
    for (const entry of this.allEntries()) sessionIds.add(entry.sessionId)
    for (const sessionId of this.closingSessions.keys()) sessionIds.add(sessionId)
    for (const sessionId of this.failedClosures.keys()) sessionIds.add(sessionId)
    for (const sessionId of this.workspaceChanges) sessionIds.add(sessionId)
    for (const sessionId of this.forks.edits.keys()) sessionIds.add(sessionId)
    for (const operation of this.forks.pending.values()) sessionIds.add(operation.sourceSessionId)
    for (const sessionId of this.inFlightSessionWrites.values()) sessionIds.add(sessionId)
    for (const sessionId of toolApprovalRegistry.listSessionIds()) sessionIds.add(sessionId)
    for (const sessionId of application.get('ComposerFollowupQueueService').listQueuedAgentSessionIds()) {
      sessionIds.add(sessionId)
    }
    return [...sessionIds]
  }

  /** Connections without confirmed teardown still own their runtime transcripts. */
  listClaimedResumeTokens(): ReadonlySet<string> {
    const claimedResumeTokens = new Set<string>()
    for (const entry of this.allEntries()) {
      if (entry.lastResumeToken) claimedResumeTokens.add(entry.lastResumeToken)
    }
    for (const closing of this.closingSessions.values()) {
      if (closing.resumeToken) claimedResumeTokens.add(closing.resumeToken)
    }
    for (const connections of this.failedClosures.values()) {
      for (const connection of connections) {
        const resumeToken = this.failedClosureResumeTokens.get(connection)
        if (resumeToken) claimedResumeTokens.add(resumeToken)
      }
    }
    return claimedResumeTokens
  }

  /**
   * Whether the agent runtime will open another turn for this topic once the current one ends — a
   * queued steer/follow-up, or a next-turn drain already in progress. `AiStreamManager.onExecutionDone`
   * uses this to KEEP the topic's stream alive across the inter-turn gap (broadcasting `isTopicDone=false`,
   * skipping the terminal lifecycle) so the follow-up turn can carry the renderer listeners — without it
   * the stream is evicted and the follow-up's response reaches no one.
   */
  willContinueTopic(topicId: string): boolean {
    if (!isAgentSessionTopic(topicId)) return false
    const contextId = extractAgentContextId(topicId)
    const entry = this.entryForContext(extractAgentSessionId(topicId), contextId)
    if (entry?.topicId !== topicId) return false
    // A native run handoff keeps the stream alive until its successor carries the listeners.
    // `compacting`: a compaction is mid-flight between turns; keep the stream alive so its
    // compaction-anchor / completion chunks (and the resumed turn) still reach the renderer.
    return willAgentSessionRuntimeContinue(entry.runtimeState)
  }

  inspect(sessionId: string): AgentSessionRuntimeSnapshot | undefined {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.closing) return undefined
    const turn = this.currentTurn(entry)

    return {
      sessionId: entry.sessionId,
      topicId: entry.topicId,
      assistantMessageId: turn?.runId,
      status: this.runtimeStatus(entry),
      pendingMessageCount: entry.runtimeState.queue.length,
      lastTerminalStatus: entry.runtimeState.lastTerminal,
      resumeToken: entry.lastResumeToken,
      activeToolCount: turn?.activeToolIds.size ?? 0
    }
  }

  // ── Write quiesce (backup restore) ───────────────────────────────
  // Contract shared with JobManager / AiStreamManager / ChannelManager (issues
  // #16849/#16850). Every queued, native Run handoff, receive-only and deferred launch
  // enters through the same state-machine gate before it can consume state or write a
  // placeholder. A pause therefore leaves work represented in memory and DB-consistent;
  // the last hold's disposal re-kicks the exact suppressed target.
  // New-turn admission via `prepareDispatch`/`beginTurn` is gated upstream by
  // AiStreamManager.

  /** True while any write-quiesce hold is live. */
  get isWriteQuiesced(): boolean {
    return this.pauseHolds.size > 0
  }

  /**
   * Pause autonomous launches: queued follow-ups, native Run handoffs, receive-only wakes
   * and deferred turns are suppressed before their launch body while any hold is live.
   * In-flight launches keep running until drained. No resume() — dispose your own hold;
   * the last disposal re-kicks suppressed starts. A dropped hold fails closed.
   */
  pause(reason?: string): Disposable {
    const token = Symbol(reason ?? 'agent-session-runtime-pause')
    this.pauseHolds.add(token)
    this.publishTrackedSessionsReadiness()
    logger.info('AgentSessionRuntimeService paused', { reason: reason ?? null, holds: this.pauseHolds.size })
    return {
      dispose: () => {
        if (!this.pauseHolds.delete(token)) return
        this.publishTrackedSessionsReadiness()
        logger.info('AgentSessionRuntimeService pause hold released', {
          reason: reason ?? null,
          holds: this.pauseHolds.size
        })
        if (this.pauseHolds.size > 0) return
        // Shutdown wins: onStop owns the teardown; a compensation kick would only race it.
        if (this.isShuttingDown) return
        this.runReleaseCompensation()
      }
    }
  }

  /**
   * Await in-flight turn-start launches (placeholder write + `startRuntimeTurn` handoff),
   * child input/native archive writes, detached-flow finalizers, and runtime close barriers.
   * Bounded by timeoutMs; never rejects and does not abort stragglers.
   * The resulting stream writes are AiStreamManager's drain — this only covers the windows this
   * service writes in.
   * The set can grow one step while draining (a settling turn schedules the next start
   * before the pause gate suppresses it), so the drain is a fixed point over promise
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
    const drainedConnections = new Set<AgentRuntimeConnection>()
    const failed = new Set<string>()
    const pending = new Map<Promise<unknown>, string>()
    const collect = (): void => {
      for (const fork of this.forks.pending.values()) {
        if (seen.has(fork.promise)) continue
        seen.add(fork.promise)
        pending.set(fork.promise, fork.sourceSessionId)
        const remove = () => pending.delete(fork.promise)
        fork.promise.then(remove, remove)
      }
      for (const [{ sessionId }, launch] of this.inFlightTurnStarts) {
        if (seen.has(launch)) continue
        seen.add(launch)
        pending.set(launch, sessionId)
        const remove = () => pending.delete(launch)
        launch.then(remove, remove)
      }
      for (const [writing, sessionId] of this.inFlightSessionWrites) {
        if (seen.has(writing)) continue
        seen.add(writing)
        pending.set(writing, sessionId)
        const remove = () => pending.delete(writing)
        writing.then(remove, remove)
      }
      for (const work of [...this.replyRecoveries, ...(this.recovery ? [this.recovery] : [])]) {
        if (seen.has(work)) continue
        seen.add(work)
        pending.set(work, 'durable-recovery')
        work.then(
          () => pending.delete(work),
          () => pending.delete(work)
        )
      }
      for (const entry of this.allEntries()) {
        const { sessionId } = entry
        const connection = this.currentConnection(entry)
        if (!connection?.drainChildWrites || drainedConnections.has(connection)) continue
        drainedConnections.add(connection)
        const inputs = [...this.inFlightSessionWrites].filter(([, owner]) => owner === sessionId).map(([work]) => work)
        const writing = Promise.allSettled(inputs).then(() => connection.drainChildWrites!())
        pending.set(writing, sessionId)
        void writing.then(
          () => pending.delete(writing),
          (error) => {
            failed.add(sessionId)
            pending.delete(writing)
            logger.warn('Failed to drain child writes', { sessionId, error })
          }
        )
      }
      for (const [sessionId, closing] of this.closingSessions) {
        if (seen.has(closing.promise)) continue
        seen.add(closing.promise)
        pending.set(closing.promise, sessionId)
        const remove = () => pending.delete(closing.promise)
        closing.promise.then(remove, remove)
      }
    }

    let timeoutHandle: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), opts.timeoutMs)
    })
    try {
      for (;;) {
        collect()
        if (pending.size === 0) {
          const retained = [...this.entries]
            .filter(
              ([, entry]) =>
                entry.closing ||
                getAgentSessionRuntimeTurns(entry.runtimeState).some(
                  (turn) => getAgentSessionRuntimeReply(entry.runtimeState, turn)?.delivery.kind === 'failed'
                )
            )
            .map(([sessionId]) => sessionId)
          return { stragglerIds: [...new Set([...failed, ...retained, ...this.failedClosures.keys()])] }
        }
        const winner = await Promise.race([
          Promise.allSettled([...pending.keys()]).then(() => 'done' as const),
          timeout
        ])
        if (winner === 'timeout') {
          const stragglerIds = [...new Set([...pending.values(), ...failed])]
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
    const activeSessionIds = new Set<string>()
    for (const entry of this.allEntries()) {
      const { sessionId } = entry
      if (!this.entryCanWrite(entry)) continue
      activeSessionIds.add(sessionId)
      const turn = this.liveTurn(entry) ? 'live' : '-'
      work.push({
        id: sessionId,
        summary: `turn=${turn} pending=${entry.runtimeState.queue.length} execution=${entry.runtimeState.execution.kind} compacting=${isAgentSessionRuntimeCompacting(entry.runtimeState)} launch=${entry.runtimeState.launch.kind}`
      })
    }
    for (const sessionId of this.closingSessions.keys()) {
      if (!activeSessionIds.has(sessionId)) work.push({ id: sessionId, summary: 'closing=true' })
    }
    for (const operation of this.forks.pending.values()) {
      work.push({ id: operation.sourceSessionId, summary: 'forking=true' })
    }
    for (const sessionId of new Set(this.inFlightSessionWrites.values())) {
      if (!activeSessionIds.has(sessionId)) work.push({ id: sessionId, summary: 'session-write=true' })
    }
    return work
  }

  /** Last-hold release: re-kick suppressed turn starts. The re-check guard skips WITHOUT
   *  draining the map, so a newer hold (or shutdown) inherits the debt. */
  private runReleaseCompensation(): void {
    if (this.isShuttingDown || this.isWriteQuiesced) return
    if (this.recoveryDue) void this.resumeRecovery().catch((error) => logger.warn('Agent recovery failed', { error }))
    for (const entry of this.allEntries()) {
      if (entry.runtimeState.launch.kind !== 'suppressed') continue
      this.applyRuntimeStateEvent(entry, { type: 'launch-resumed' })
    }
  }

  /**
   * Resolve a Claude `canUseTool` approval registered against this runtime session. Persisted
   * interaction messages are settled before their SDK promise; live overlays are cleared after it.
   * Only an atomically recorded, undelivered decision may be replayed as a user message.
   */
  respondToolApproval(
    approvalId: string,
    decision: DispatchDecision,
    anchorId?: string,
    topicId?: string
  ): AiToolApprovalRespondResponse {
    const pending = toolApprovalRegistry.peek(approvalId)
    if (!pending) {
      // Only the first decision recorded on an abandoned card may become a new user message.
      // A missing registry entry alone also covers decisions already delivered in another window.
      if (anchorId && topicId && isAgentSessionTopic(topicId)) {
        const applied = agentSessionMessageService.applyToolApprovalDecision(
          extractAgentSessionId(topicId),
          anchorId,
          {
            approvalId,
            approved: decision.approved,
            ...(decision.reason !== undefined && { reason: decision.reason }),
            ...(decision.updatedInput !== undefined && { updatedInput: decision.updatedInput })
          },
          'undelivered'
        )
        return { ok: false, reason: applied ? 'undelivered' : 'rejected' }
      }
      return { ok: false, reason: 'rejected' }
    }

    if (pending.presentation === 'application') return { ok: false, reason: 'rejected' }
    const prepared = prepareAgentConfigApproval(approvalId, decision)
    const guardedDecision = prepared.decision

    if (pending.presentation === 'message') {
      if (!anchorId) {
        logger.warn('Persisted tool approval response is missing its anchor message', { approvalId })
        return { ok: false, reason: 'rejected' }
      }
      const applied = agentSessionMessageService.applyToolApprovalDecision(
        pending.sessionId,
        anchorId,
        {
          approvalId,
          approved: guardedDecision.approved,
          ...(guardedDecision.reason !== undefined && { reason: guardedDecision.reason }),
          ...(guardedDecision.updatedInput !== undefined && { updatedInput: guardedDecision.updatedInput })
        },
        'live'
      )
      if (!applied) {
        logger.warn('Persisted tool approval response did not match a pending card', {
          approvalId,
          anchorId
        })
        return { ok: false, reason: 'rejected' }
      }
    }

    // A refusal that arrived here is the user's own answer, so drivers may attribute it to them.
    // Registry/abort denials reach dispatch() directly and stay unmarked.
    const executionInput = prepared.executionInput?.()
    const dispatched = toolApprovalRegistry.dispatch(approvalId, {
      ...guardedDecision,
      ...(executionInput && { updatedInput: executionInput }),
      ...(!decision.approved && { reasonSource: 'user' as const })
    })
    if (!dispatched) return { ok: false, reason: 'rejected' }
    // A local model may retry a refused action with another tool. Only user feedback needs a reply.
    if (!decision.approved) {
      const entry = this.entryForContext(dispatched.sessionId, dispatched.contextId)
      const turn = entry?.agentType === 'pi-durable' ? this.liveTurn(entry) : undefined
      if (
        turn &&
        isUniqueModelId(turn.modelId) &&
        parseUniqueModelId(turn.modelId).providerId === LOCAL_LLM_PROVIDER_ID
      ) {
        turn.localToolRefusal = decision.reason?.trim() ? 'text-only' : 'stop'
      }
    }
    this.presentedApprovals.delete(approvalId)

    if (dispatched.presentation === 'stream') {
      this.settleLiveStreamApproval(
        dispatched.sessionId,
        dispatched.contextId,
        dispatched.toolCallId,
        approvalId,
        guardedDecision.approved,
        decision.approved ? undefined : decision.reason
      )
    }
    return { ok: true, ...(decision.approved && !guardedDecision.approved && { approved: false }) }
  }

  /**
   * Stop one background task, leaving the turn and the session running. The runtime answers with a
   * `task_notification` carrying status `stopped`, so nothing is updated here. Returns false when
   * the session has no live connection or its runtime cannot stop tasks.
   */
  async stopBackgroundTask(sessionId: string, taskId: string): Promise<boolean> {
    const entry = this.entries.get(sessionId)
    const connection = entry ? this.currentConnection(entry) : undefined
    if (!connection?.stopTask) return false
    return await connection.stopTask(taskId)
  }

  async messageChild(sessionId: string, contextId: string, text: string): Promise<void> {
    if (this.isShuttingDown || this.isWriteQuiesced) throw new Error('Session writes are paused')
    const child = childContexts.context(contextId)
    if (!child.parentContextId || !child.nativeThreadId) throw new Error('Child native owner is unavailable')
    let root = childContexts.context(child.parentContextId)
    while (root.parentContextId) root = childContexts.context(root.parentContextId)
    if (root.sessionId !== sessionId || root.runtimeKind === 'claude-code')
      throw new Error('Child native owner is unavailable')
    const writing = (async () => {
      const connection = await this.ensureSessionConnection(sessionId, root)
      if (!connection?.messageChild || connection.contextId !== root.id)
        throw new Error('Child native owner is unavailable')
      await connection.messageChild(contextId, text)
    })()
    return this.trackSessionWrite(sessionId, writing)
  }

  private async trackSessionWrite<T>(sessionId: string, writing: Promise<T>): Promise<T> {
    this.inFlightSessionWrites.set(writing, sessionId)
    this.syncRuntimeActivity()
    try {
      return await writing
    } finally {
      this.inFlightSessionWrites.delete(writing)
      this.syncRuntimeActivity()
    }
  }

  recordToolExecutionTiming(
    sessionId: string,
    input: { toolCallId: string; toolName: string; durationMs: number }
  ): boolean {
    const entry = this.entries.get(sessionId)
    const turn = entry ? this.liveTurn(entry) : undefined
    if (!entry || !turn || !Number.isFinite(input.durationMs) || input.durationMs < 0) {
      return false
    }
    const completedAt = Date.now()
    return application.get('AiStreamManager').addCompletedRuntimeSpan(entry.topicId, turn.runId, {
      id: `tool:${input.toolCallId}`,
      kind: 'tool-execution',
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      startedAt: completedAt - input.durationMs,
      completedAt
    })
  }

  abortPendingTurn(sessionId: string, reason: string, contextId?: string): boolean {
    if (USER_STOP_REASONS.has(reason)) {
      application.get('AgentTaskNotificationService').cancelShellWakeups({
        conversationId: terminalConversationId.parse(sessionId),
        ...(contextId ? { contextId } : {})
      })
    }
    const entry = this.entryForContext(sessionId, contextId)
    if (!entry || (contextId && entry.topicId !== buildAgentSessionTopicId(sessionId, contextId))) return false
    const turn = this.liveTurn(entry)
    if (!turn || turn.abortController.signal.aborted) return false
    turn.abortController.abort(reason)
    return true
  }

  protected async onStop(): Promise<void> {
    this.isShuttingDown = true
    this.publishTrackedSessionsReadiness()
    for (const listener of [...this.shutdownListeners]) listener()
    this.startupRecovery.resolve()
    // LifecycleManager allows 5s before `stop timed out — proceeding` and
    // orphans _doStop mid-teardown (#23421: closeQuery/query.return +
    // subprocess exit + pending connectionAttempt overruns the budget).
    // Bound the whole teardown (including recovery waits and an edit waiting
    // on native close via `forks.cancel()`) so shutdown settles instead of
    // racing the process exit. Late work keeps its ownership:
    // `closeRuntimeConnection` skips `failedClosures` poisoning while
    // shutting down, and a late connect self-closes against `entry.closing`
    // (#23519 review inv_d7958f4abc8bb073: recovery/cancel/close each run
    // once inside this deadline).
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        (async () => {
          const pendingRecovery = [...this.replyRecoveries]
          if (this.recovery) pendingRecovery.push(this.recovery)
          await Promise.allSettled(pendingRecovery)
          await this.forks.cancel()
          const streamManager = application.get('AiStreamManager')
          for (const entry of this.allEntries()) {
            if (this.liveTurn(entry)) streamManager.abort(entry.topicId, 'agent-session-runtime-stop')
          }
          await this.closeAll()
          try {
            toolApprovalRegistry.clear('agent-session-runtime-stop')
          } catch (error) {
            logger.warn('Failed to clear agent runtime approvals during stop', { error })
          }
        })().finally(() => {
          if (stopTimer) clearTimeout(stopTimer)
        }),
        new Promise<void>((resolve) => {
          stopTimer = setTimeout(() => {
            const seen = new Set([...this.entries.keys(), ...this.closingSessions.keys()])
            logger.warn('AgentSessionRuntimeService closeAll timed out during stop — proceeding', {
              sessions: seen.size
            })
            resolve()
          }, 4000)
        })
      ])
    } finally {
      if (stopTimer) clearTimeout(stopTimer)
    }
    this.presentedApprovals.clear()
    this.autoSettledBeforePresentation.clear()
  }

  protected async onDestroy(): Promise<void> {
    this.isShuttingDown = true
    this.publishTrackedSessionsReadiness()
    for (const listener of [...this.shutdownListeners]) listener()
    this.startupRecovery.resolve()
    // Same 4s bound as onStop: recovery, cancellation, and close waits each
    // run once inside the deadline so an edit already waiting on native close
    // cannot hold destroy past Lifecycle's budget (#23519 review
    // inv_d7958f4abc8bb073).
    let destroyTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        (async () => {
          const pendingRecovery = [...this.replyRecoveries]
          if (this.recovery) pendingRecovery.push(this.recovery)
          await Promise.allSettled(pendingRecovery)
          childTimelines.subscriptions.dispose()
          await this.forks.cancel()
          this._onApprovalRequested.dispose()
          await this.closeAll()
          try {
            toolApprovalRegistry.clear('agent-session-runtime-destroy')
          } catch (error) {
            logger.warn('Failed to clear agent runtime approvals during destroy', { error })
          }
        })().finally(() => {
          if (destroyTimer) clearTimeout(destroyTimer)
        }),
        new Promise<void>((resolve) => {
          destroyTimer = setTimeout(() => {
            const seen = new Set([...this.entries.keys(), ...this.closingSessions.keys()])
            logger.warn('AgentSessionRuntimeService closeAll timed out during destroy — proceeding', {
              sessions: seen.size
            })
            resolve()
          }, 4000)
        })
      ])
    } finally {
      if (destroyTimer) clearTimeout(destroyTimer)
    }
    this.presentedApprovals.clear()
    this.autoSettledBeforePresentation.clear()
    this.lastPublishedReadiness.clear()
    this._onTurnTerminal.dispose()
    this._onInteractiveTurnStarted.dispose()
    this._onRuntimeIdle.dispose()
  }

  private entryForContext(sessionId: string, contextId?: string) {
    const selected = this.entries.get(sessionId)
    if (!contextId || (selected && this.currentConnection(selected)?.contextId === contextId)) return selected
    const owner = this.secondaryRoots.get(contextId)
    return owner?.sessionId === sessionId ? owner : undefined
  }

  private selectRecoveredRoot(sessionId: string, head?: string) {
    const selected = this.entries.get(sessionId)
    if (!head || !this.secondaryRoots.size) return selected
    const context = childContexts.resolveBranchContextTx(application.get('DbService').getDb(), sessionId, head)
      .branchContext?.row
    const owner = context && this.secondaryRoots.get(context.id)
    if (!owner) return selected
    if (owner.closing) throw new AgentSessionEditError('busy')
    if (selected) {
      this.assertSessionEditable(sessionId)
      void this.closeSession(sessionId)
    }
    this.secondaryRoots.delete(context.id)
    owner.secondaryContextId = undefined
    if (this.runtimeStatus(owner) === 'idle') owner.branchHead = head
    this.entries.set(sessionId, owner)
    this.setBranchStream(sessionId, owner.topicId)
    return owner
  }

  private *allEntries(): IterableIterator<AgentSessionRuntimeEntry> {
    yield* this.entries.values()
    yield* this.secondaryRoots.values()
  }

  private entryForTurn(sessionId: string, matches: (turn: AgentSessionRun) => boolean) {
    const owns = (entry: AgentSessionRuntimeEntry) =>
      entry.sessionId === sessionId && getAgentSessionRuntimeTurns(entry.runtimeState).some(matches)
    const selected = this.entries.get(sessionId)
    if (selected && owns(selected)) return selected
    return [...this.secondaryRoots.values()].find(owns)
  }

  adoptDurableConnection(
    input: AgentRuntimeConnectInput,
    context: AgentSessionContextRow,
    connection: AgentRuntimeConnection
  ): void {
    const secondary = this.secondaryRoots.get(context.id)
    const selected = this.entries.get(input.sessionId)
    const head = selected?.branchHead ?? agentSessionMessageService.captureHead(input.sessionId)
    const foreground =
      !secondary &&
      ((selected && this.currentConnection(selected)?.contextId === context.id) ||
        (head &&
          childContexts.resolveBranchContextTx(application.get('DbService').getDb(), input.sessionId, head)
            .branchContext?.row.id === context.id))
    const owner = secondary ?? (foreground ? selected : undefined)
    if (owner && (owner.closing || this.connectionAttempts.has(owner) || this.currentConnection(owner))) return
    const entry: AgentSessionRuntimeEntry = owner ?? {
      sessionId: input.sessionId,
      agentId: input.agentId,
      agentType: 'pi-durable',
      modelId: input.modelId,
      secondaryContextId: foreground ? undefined : context.id,
      branchHead: foreground ? head : input.branchHead,
      topicId: buildAgentSessionTopicId(input.sessionId, foreground ? undefined : context.id),
      runtimeState: createAgentSessionRuntimeState()
    }
    if (foreground) this.entries.set(input.sessionId, entry)
    else this.secondaryRoots.set(context.id, entry)
    entry.recoveryHeadless = input.headless
    const attemptId = uuidv7()
    entry.connectionGeneration = attemptId
    this.applyRuntimeStateEvent(entry, { type: 'connection-started', attemptId })
    this.observeConnection(entry, connection, input.modelId, attemptId)
    if (entry.pendingInputs?.size) {
      void this.reconcilePendingInputs(entry, connection, attemptId).catch((error) =>
        logger.warn('Failed to reconcile pending inputs on adopted connection', {
          sessionId: entry.sessionId,
          error
        })
      )
    }
  }

  private isCurrentEntry(entry: AgentSessionRuntimeEntry): boolean {
    if (this.entries.get(entry.sessionId) === entry) return true
    return !!entry.secondaryContextId && this.secondaryRoots.get(entry.secondaryContextId) === entry
  }

  /** Resolve live work against its captured configuration; idle connections follow the agent's current settings. */
  private connectionTarget(
    entry: AgentSessionRuntimeEntry,
    // `agentService.getAgent` is four queries (the row, its MCPs, its knowledge bases, the model
    // name) and is not cached, so a caller that already holds the agent hands it over rather than
    // paying for it again. The push reconcile is the one that matters: it walks every session of
    // one agent and already has the updated entity.
    agent: AgentEntity | null = agentService.getAgent(entry.agentId)
  ): AgentSessionConnectionTarget {
    const localWorkingDirectory =
      entry.agentType === 'local' ? getSessionWorkingDirectory(agentSessionService.getById(entry.sessionId)) : undefined
    const turn = this.currentTurn(entry)
    const localPermissionMode =
      entry.agentType === 'local' && !entry.secondaryContextId ? agent?.configuration?.permission_mode : undefined
    const live =
      turn &&
      (this.isTurnLive(entry, turn) ||
        isAgentSessionRuntimeTransitioning(entry.runtimeState) ||
        hasAgentSessionRuntimeBackgroundWork(entry.runtimeState))
    return live
      ? {
          localWorkingDirectory,
          ...(localPermissionMode && !turn.headless && !turn.permissionModeOverride ? { localPermissionMode } : {}),
          modelId: turn.modelId,
          reasoningEffort: turn.reasoningEffort,
          serviceTier: turn.serviceTier,
          knowledgeBaseIds: turn.knowledgeBaseIds,
          fastMode: turn.fastMode,
          headless: turn.headless === true,
          useAgentDefaultModel: turn.headless === true && !turn.userMessage.delivery,
          ...(turn.permissionModeOverride ? { permissionModeOverride: turn.permissionModeOverride } : {}),
          trustedNotifyChannels: turn.trustedNotifyChannels
        }
      : {
          localWorkingDirectory,
          ...(localPermissionMode ? { localPermissionMode } : {}),
          modelId: entry.modelId,
          reasoningEffort: agent?.configuration?.reasoning_effort ?? 'default',
          serviceTier: 'standard',
          knowledgeBaseIds: [],
          fastMode: false,
          trustedNotifyChannels: undefined
        }
  }

  private connectionTargetEquals(entry: AgentSessionRuntimeEntry, target: AgentSessionConnectionTarget): boolean {
    const agent = agentService.getAgent(entry.agentId)
    const current = this.connectionTarget(entry, agent)
    return sameConnectionTarget(current, target, agent?.knowledgeBaseIds)
  }

  private async ensureConnection(entry: AgentSessionRuntimeEntry): Promise<boolean> {
    let lastConnectTarget: AgentSessionConnectionTarget | undefined
    let attempts = 0
    entry.branchHead ??= agentSessionMessageService.captureHead(entry.sessionId)
    while (this.isCurrentEntry(entry)) {
      if (entry.closing) return false
      this.assertSessionWritable(entry.sessionId)
      const closing = this.closingSessions.get(entry.sessionId)
      if (closing) {
        await closing.promise
        if (
          this.isCurrentEntry(entry) &&
          !entry.lastResumeToken &&
          closing.resumeToken &&
          closing.branchHead &&
          (entry.agentType !== 'local' ||
            closing.entry?.localWorkingDirectory === this.connectionTarget(entry).localWorkingDirectory) &&
          agentSessionMessageService.sharesBranch(entry.sessionId, entry.branchHead, closing.branchHead)
        ) {
          entry.lastResumeToken = closing.resumeToken
        }
        continue
      }

      const agent = agentService.getAgent(entry.agentId)
      const target = this.connectionTarget(entry, agent)
      const connection = this.currentConnection(entry)
      if (connection) {
        // Reconciliation would close an admitted native execution, including its queued Run handoff.
        // Fresh unadmitted work still reconciles to the current configuration.
        const turn = this.currentTurn(entry)
        if (
          isAgentSessionRuntimeAutonomous(entry.runtimeState) ||
          isAgentSessionRuntimeTransitioning(entry.runtimeState) ||
          (turn && isAgentSessionRuntimeTurnAdmitted(entry.runtimeState, turn) && this.isTurnLive(entry, turn))
        ) {
          return true
        }

        // TOCTOU discipline: reconcile acts on the CAPTURED connection (its live patches land on
        // the right object even if the entry moves on), and every close decision below re-validates
        // that the captured connection is still the entry's current one. A thrown reconcile fails
        // closed like the push path: the suspect connection is replaced by a fresh one.
        let verdict: AgentRuntimeReconcileResult
        try {
          verdict =
            entry.localWorkingDirectory !== target.localWorkingDirectory
              ? 'rebuild'
              : await connection.reconcile(target)
          if ((verdict === 'current' || verdict === 'patched') && target.localPermissionMode) {
            verdict = await this.reconcileLocalPermission(entry, connection, target)
          }
        } catch (error) {
          logger.error('Connection reconcile threw; failing closed', { sessionId: entry.sessionId, error })
          verdict = 'failed'
        }
        if (!this.isCurrentEntry(entry) || entry.closing) return false
        if (this.currentConnection(entry) !== connection) continue
        // A turn may have been admitted while reconcile awaited (e.g. a racing openTurnStream that
        // reused the connection) — its stream now rides this connection, so stop touching it.
        const turnAfter = this.currentTurn(entry)
        if (
          isAgentSessionRuntimeAutonomous(entry.runtimeState) ||
          isAgentSessionRuntimeTransitioning(entry.runtimeState) ||
          (turnAfter &&
            isAgentSessionRuntimeTurnAdmitted(entry.runtimeState, turnAfter) &&
            this.isTurnLive(entry, turnAfter))
        ) {
          return true
        }

        switch (verdict) {
          case 'current':
          case 'patched':
            if (!this.connectionTargetEquals(entry, target)) continue
            return true
          case 'rebuild': {
            // Background work may keep the old connection alive, but it cannot make a spawn-frozen
            // mismatch safe. Hold this fresh turn until the driver releases that work, then loop,
            // close A, connect B, and only then admit the user input.
            if (hasAgentSessionRuntimeBackgroundWork(entry.runtimeState)) {
              logger.info('Deferring connection rebuild until background work releases', {
                sessionId: entry.sessionId
              })
              await this.waitForBackgroundWorkRelease(entry, connection, target)
              if (!this.isCurrentEntry(entry) || this.currentConnection(entry) !== connection) continue
              logger.info('Background work released; retrying connection rebuild', {
                sessionId: entry.sessionId
              })
              continue
            }
            this.closeConnectionAsync(entry)
            continue
          }
          case 'failed':
            // 'failed' pre-turn is recoverable: the suspect connection is torn down (fail closed)
            // and the loop reconnects from the latest config.
            this.closeConnectionAsync(entry)
            continue
          case 'invalid':
            void this.closeSession(entry.sessionId)
            return false
        }
      }

      // Share a single in-flight connect across concurrent callers so two streams opening at once
      // can't each spin up a connection (the second would leak/clobber the first). Whatever that
      // connect produces, loop and re-check it — a stale attempt self-discards in `connect()` and a
      // fresh one passes the reconcile above.
      const existingAttempt = this.connectionAttempts.get(entry)
      if (existingAttempt) {
        await existingAttempt.promise.catch(() => false)
        continue
      }

      if (!lastConnectTarget || !sameConnectionTarget(target, lastConnectTarget, agent?.knowledgeBaseIds)) {
        lastConnectTarget = target
        attempts = 0
      }
      if (attempts >= MAX_SAME_TARGET_CONNECT_ATTEMPTS) {
        logger.error('Agent runtime connection rebuild loop aborted', {
          sessionId: entry.sessionId,
          attempts,
          modelId: target.modelId
        })
        this.closeConnectionAsync(entry)
        throw new Error('Agent runtime connection failed to converge after rebuild')
      }
      attempts++
      const attemptId = crypto.randomUUID()
      entry.connectionGeneration = attemptId
      this.applyRuntimeStateEvent(entry, { type: 'connection-started', attemptId })
      this.publishLocalSessionInfo(entry, null)
      const connecting = this.connect(entry, target, attemptId).finally(() => {
        if (this.connectionAttempts.get(entry)?.id === attemptId) {
          this.connectionAttempts.delete(entry)
          this.publishSessionReadiness(entry.sessionId)
        }
        if (
          this.isCurrentEntry(entry) &&
          entry.runtimeState.connection.kind === 'connecting' &&
          entry.runtimeState.connection.attemptId === attemptId
        ) {
          this.applyRuntimeStateEvent(entry, { type: 'connection-disconnected' })
          this.publishLocalSessionInfo(entry, null)
        }
      })
      this.connectionAttempts.set(entry, { id: attemptId, promise: connecting })
      this.publishSessionReadiness(entry.sessionId)
      const connected = await connecting
      if (connected) return true
    }

    return false
  }

  private async connect(
    entry: AgentSessionRuntimeEntry,
    target: AgentSessionConnectionTarget,
    attemptId: string
  ): Promise<boolean> {
    const driver = runtimeDriverRegistry.getAgentSessionDriver(entry.agentType)
    if (!driver) throw new Error(`Unsupported agent runtime type: ${entry.agentType}`)

    // Retry earlier failed closes here so the close_failed gate observes the result. Pi Durable reconnects
    // to the old owner, so it must not connect while that owner's close still fails.
    for (const failed of [...(this.failedClosures.get(entry.sessionId) ?? [])]) {
      await this.closeRuntimeConnection(failed, entry.sessionId, entry.agentType === 'pi-durable')
    }
    const excludeContextId = entry.pendingRolloverExcludeContextId
    entry.pendingRolloverExcludeContextId = undefined
    if (!excludeContextId) this.hydrateResumeToken(entry)
    if (!this.isCurrentEntry(entry)) return false
    // A prewarmed native session belongs to its original directory, even before the first input.
    if (entry.localWorkingDirectory && entry.localWorkingDirectory !== target.localWorkingDirectory) {
      entry.lastResumeToken = undefined
    }
    entry.localWorkingDirectory = target.localWorkingDirectory

    const localOverrides =
      entry.agentType === 'local' && !target.headless ? this.getLocalSessionOverrides(entry.sessionId) : undefined
    const request: AgentRuntimeConnectInput = {
      sessionId: entry.sessionId,
      agentId: entry.agentId,
      modelId: target.modelId,
      reasoningEffort: target.reasoningEffort,
      serviceTier: target.serviceTier,
      knowledgeBaseIds: target.knowledgeBaseIds,
      fastMode: target.fastMode,
      headless: target.headless,
      useAgentDefaultModel: target.useAgentDefaultModel,
      ...(target.localPermissionMode ? { localPermissionMode: target.localPermissionMode } : {}),
      ...(target.permissionModeOverride ? { permissionModeOverride: target.permissionModeOverride } : {}),
      ...(excludeContextId
        ? { excludeContextId }
        : {
            resumeToken: entry.lastResumeToken,
            nativeSessionId: agentSessionMessageService.getNativeSessionId(entry.sessionId, entry.branchHead)
          }),
      trace: this.sessionTraceContext(entry, target.modelId),
      branchHead: entry.branchHead,
      ...this.inputCallbacks(entry, attemptId),
      ...(entry.agentType === 'local'
        ? {
            onConnectionStage: (stage) => {
              const currentAttempt = this.connectionAttempts.get(entry)
              if (currentAttempt?.id === attemptId) currentAttempt.stage = stage
              const listeners = this.connectionStageListeners.get(entry)
              if (!listeners) return
              for (const listener of listeners) listener(stage)
            }
          }
        : {}),
      retryClose: (connection, sessionId) => this.retryConnectionClose(connection, sessionId)
    }
    const session = agentSessionService.getById(entry.sessionId)
    const workspace = session.workspace
    const cwd = getSessionWorkingDirectory(session)
    const storage = application.get('AgentWorkspaceStorageService')
    const usageId = await storage.acquireUsage({
      sessionId: entry.sessionId,
      cwd,
      owner: { kind: 'runtime', contextId: attemptId }
    })
    let released = false
    request.onStartupReleased = () => {
      released = true
    }
    const connection = await driver.connect(request).catch(async (error: unknown) => {
      if (
        released ||
        error instanceof NativeContextUnavailableError ||
        (driver.type === 'local' && isAgentSessionWorkspaceError(error))
      ) {
        storage.releaseUsage(usageId)
      } else {
        storage.markUsageUnconfirmed(usageId)
      }
      if (error instanceof LocalAgentSessionRestoreError)
        this.publishLocalSessionInfo(entry, null, { restoreUnavailable: true })
      // Cold start with a confirmed-missing archive must not retry the same saved
      // id forever: clear the in-memory barrier and pin a reset boundary so the
      // next send connects fresh while sibling branches keep theirs (#23519).
      // Transient `native-storage-unavailable` still throws to preserve bindings.
      if (this.isCurrentEntry(entry) && isMissingNativeStorageError(error)) {
        this.handleRuntimeError(entry, error)
      }
      throw error
    })
    const attempt = this.connectionAttempts.get(entry)
    const interrupt = attempt?.id === attemptId && attempt.interrupt
    if (this.workspaceUsage.has(connection)) storage.releaseUsage(usageId)
    else this.workspaceUsage.set(connection, usageId)
    const owner = connection.contextId && this.entryForContext(entry.sessionId, connection.contextId)
    if (owner && owner !== entry && this.currentConnection(owner) === connection) {
      if (this.isCurrentEntry(entry)) throw new AgentSessionEditError('busy')
      return false
    }
    const stale = () =>
      !this.isCurrentGeneration(entry, attemptId) || entry.closing || !this.connectionTargetEquals(entry, target)
    try {
      const staleLocal = connection.localRuntime && !stale() && (await connection.reconcile(target)) !== 'current'
      const current = staleLocal || stale() ? undefined : agentSessionService.getById(entry.sessionId)
      if (
        !current ||
        current.workspace.id !== workspace.id ||
        current.workspace.path !== workspace.path ||
        getSessionWorkingDirectory(current) !== cwd
      ) {
        await this.closeRuntimeConnection(connection, entry, false, interrupt)
        return false
      }
      if (localOverrides && !(await this.restoreLocalSessionOverrides(entry, connection, attemptId, localOverrides))) {
        await this.closeRuntimeConnection(connection, entry, false, interrupt)
        return false
      }
      if (
        target.localPermissionMode &&
        (await this.applyLocalPermission(connection, target.localPermissionMode)) === 'rebuild'
      ) {
        throw new Error('The agent did not start with the configured permission mode')
      }
    } catch (error) {
      await this.closeRuntimeConnection(connection, entry, false, interrupt)
      throw error
    }
    if (
      ((localOverrides || target.localPermissionMode) && !this.connectionTargetEquals(entry, target)) ||
      !this.observeConnection(entry, connection, target.modelId, attemptId)
    ) {
      await this.closeRuntimeConnection(connection, entry, false, interrupt)
      return false
    }
    if (connection.localSessionInfo) this.publishLocalSessionInfo(entry, connection.localSessionInfo)
    await this.reconcilePendingInputs(entry, connection, attemptId)
    const connected =
      this.isCurrentGeneration(entry, attemptId) &&
      this.currentConnection(entry) === connection &&
      (connection.preparedFor?.(request) ?? true)
    if (connected && !this.getSessionBusyState(entry.sessionId, { scope: 'foreground' }).busy) {
      this._onRuntimeIdle.fire({ sessionId: entry.sessionId })
    }
    return connected
  }

  private inputCallbacks(
    entry: AgentSessionRuntimeEntry,
    attemptId: string
  ): Pick<AgentRuntimeConnectInput, 'onSteerInjected'> {
    return {
      onSteerInjected: (inputIds) => {
        const run = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
        if (run && this.isTurnLive(entry, run) && this.isCurrentGeneration(entry, attemptId))
          this.attachRunInputs(entry, run, this.pendingInputValues(entry, inputIds))
      }
    }
  }

  private observeConnection(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection,
    modelId: ExecutionId,
    attemptId: string
  ): boolean {
    if (this.currentConnection(entry) === connection) return this.isCurrentGeneration(entry, attemptId)
    this.applyRuntimeStateEvent(entry, { type: 'connection-connected', attemptId, connection })
    if (this.currentConnection(entry) !== connection) return false
    connection.bindInputs?.(this.inputCallbacks(entry, attemptId))
    const previousContextUsageModel = entry.contextUsageModel
    entry.contextUsageModel = modelId
    entry.usageCapture = connection.usageCapture
    const preserveContextUsage = previousContextUsageModel === undefined || previousContextUsageModel === modelId
    this.resetConnectionRuntimeState(entry, connection, {
      preserveContextUsage,
      clearPersistedContextUsage: !preserveContextUsage
    })
    this.publishRuntimeControls(entry, connection)
    if (this.runtimeStatus(entry) === 'active') void this.refreshContextUsage(entry, connection)
    const connectionLoop = this.runConnectionLoop(entry, connection).finally(() => {
      if (this.isCurrentEntry(entry) && this.currentConnection(entry) === connection && !entry.closing) {
        void this.closeRuntimeConnection(connection, entry)
        this.resetConnectionRuntimeState(entry, connection, { preserveContextUsage: true })
        this.applyRuntimeStateEvent(entry, { type: 'connection-disconnected', connection })
        this.publishRuntimeControls(entry)
        entry.connectionGeneration = undefined
        if (entry.secondaryContextId) this.secondaryRoots.delete(entry.secondaryContextId)
      }
      if (entry.stopping?.connection === connection) entry.stopping.confirmed()
      if (entry.connectionLoop === connectionLoop) entry.connectionLoop = undefined
    })
    entry.connectionLoop = connectionLoop
    return true
  }

  private isCurrentGeneration(entry: AgentSessionRuntimeEntry, generation: string): boolean {
    return this.isCurrentEntry(entry) && entry.connectionGeneration === generation
  }

  private fallbackNativeInput(
    entry: AgentSessionRuntimeEntry,
    generation: string,
    contextId: string,
    result: Extract<SubmitResult, { status: 'rejected' | 'unsupported' }>
  ): void {
    const pending = entry.pendingInputs?.get(result.inputId)
    if (!pending || pending.contextId !== contextId || pending.generation !== generation) return
    const released = application
      .get('DbService')
      .withWriteTx((tx) =>
        agentSessionMessageService.releaseInputBindingTx(tx, entry.sessionId, result.inputId, contextId)
      )
    if (!released) return
    entry.pendingInputs?.delete(result.inputId)
    const current =
      this.isCurrentGeneration(entry, generation) && this.currentConnection(entry)?.contextId === contextId
    if (current) this.publishPendingSteer(entry, result.inputId, false)
    if (!current || entry.closing || entry.stopping || result.error.code === 'cancelled-before-dispatch') {
      agentSessionMessageService.markUserMessageUnsent(entry.sessionId, result.inputId)
      return
    }
    this.applyRuntimeStateEvent(entry, { type: 'queue-turn', turn: pending.nextTurn })
  }

  private pendingInputValues(
    entry: AgentSessionRuntimeEntry,
    ids: readonly string[],
    take = false
  ): AgentRuntimeUserInput[] {
    const inputs: AgentRuntimeUserInput[] = []
    for (const id of ids) {
      const pending = entry.pendingInputs?.get(id)
      if (!pending || pending.generation !== entry.connectionGeneration) continue
      inputs.push(pending.input)
      if (take) entry.pendingInputs!.delete(id)
    }
    return inputs
  }

  private resolvePendingInput(entry: AgentSessionRuntimeEntry, contextId: string, input: NativeInputState): void {
    const inputId = input.inputId
    const pending = entry.pendingInputs?.get(inputId)
    if (!pending || pending.contextId !== contextId) return
    if (pending.generation === entry.connectionGeneration && input.facts.includes('placed')) return
    if (input.outcome || input.facts.includes('locally-handled')) {
      entry.pendingInputs!.delete(inputId)
      logger.info('Pending native input resolved', {
        sessionId: entry.sessionId,
        inputId,
        outcome: input.outcome ?? 'locally-handled'
      })
    }
  }

  private async reconcilePendingInputs(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection,
    generation: string
  ): Promise<void> {
    if (!connection.lookupInput) return
    for (const [inputId, pending] of [...(entry.pendingInputs ?? [])]) {
      if (
        !this.isCurrentGeneration(entry, generation) ||
        this.currentConnection(entry) !== connection ||
        entry.closing ||
        this.isShuttingDown
      )
        return
      if (pending.generation === generation) continue
      if (entry.pendingInputs?.get(inputId) !== pending) continue
      let result: Awaited<ReturnType<NonNullable<AgentRuntimeConnection['lookupInput']>>>
      try {
        result = await connection.lookupInput(pending.contextId, inputId)
      } catch (error) {
        logger.warn('Pending native input lookup failed', { sessionId: entry.sessionId, inputId, error })
        if (
          !this.isCurrentGeneration(entry, generation) ||
          this.currentConnection(entry) !== connection ||
          entry.closing ||
          this.isShuttingDown
        )
          return
        continue
      }
      if (
        !this.isCurrentGeneration(entry, generation) ||
        this.currentConnection(entry) !== connection ||
        entry.closing ||
        this.isShuttingDown
      )
        return
      if (entry.pendingInputs?.get(inputId) !== pending) continue
      if (result.status === 'confirmed' && result.value.found) {
        const input = result.value.input
        if (input.outcome || input.facts.includes('locally-handled')) {
          this.resolvePendingInput(entry, pending.contextId, input)
          continue
        }
        if (
          entry.agentType === 'pi-durable' &&
          connection.contextId === pending.contextId &&
          (input.facts.includes('queued') || input.facts.includes('placed'))
        ) {
          pending.generation = generation
          if (pending.nextTurn.steer && !input.facts.includes('placed')) this.publishPendingSteer(entry, inputId, true)
          continue
        }
        if (input.facts.includes('placed')) {
          entry.pendingInputs?.delete(inputId)
          logger.warn('Clearing already-placed pending native input from prior generation', {
            sessionId: entry.sessionId,
            inputId,
            contextId: pending.contextId
          })
          continue
        }
        if (input.facts.includes('queued')) continue
      }
      if (result.status !== 'confirmed') continue
      pending.generation = generation
      this.fallbackNativeInput(entry, generation, pending.contextId, {
        status: 'rejected',
        inputId: runtimeId<'input'>(inputId),
        error: { operation: 'lookupInput', code: 'not-placed', message: 'Native input was not placed' }
      })
    }
  }

  private hydrateResumeToken(entry: AgentSessionRuntimeEntry): void {
    const runtimeResumeToken = agentSessionMessageService.getLastRuntimeResumeToken(
      entry.sessionId,
      entry.branchHead,
      isLiveRuntimeKind(entry.agentType) ? entry.agentType : undefined
    )
    if (runtimeResumeToken && !entry.lastResumeToken) entry.lastResumeToken = runtimeResumeToken
  }

  private async runConnectionLoop(entry: AgentSessionRuntimeEntry, connection: AgentRuntimeConnection): Promise<void> {
    try {
      for await (const event of connection.events) {
        if (!this.isCurrentEntry(entry) || this.currentConnection(entry) !== connection) break
        const settled = this.handleRuntimeEvent(entry, event, connection)
        if (settled) await settled
      }
    } catch (error) {
      if (this.isCurrentEntry(entry) && this.currentConnection(entry) === connection) {
        this.handleRuntimeError(entry, error)
      }
    }
  }

  private handleRuntimeEvent(
    entry: AgentSessionRuntimeEntry,
    event: AgentRuntimeEvent,
    connection = this.currentConnection(entry)
  ): void | Promise<void> {
    switch (event.type) {
      case 'message.text-open':
      case 'message.text-append':
      case 'message.text-finish':
      case 'message.parts':
      case 'local-tool-terminal':
      case 'message.tool-output': {
        const projection = entry.rootProjections?.get(event.contextId)
        if (!projection) break
        for (const { messageId, patch, completed } of event.type === 'local-tool-terminal'
          ? projection.changeTerminal(event)
          : projection.changePart(event)) {
          const turn = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
          if (turn?.runId === messageId && turn.controller && this.isTurnLive(entry, turn)) {
            if (patch.type === 'part-put' || patch.type === 'part-add') this.clearApiRetry(entry)
            if ((patch.type === 'part-put' || patch.type === 'part-add') && isToolUIPart(patch.part) && !completed)
              turn.activeToolIds.add(patch.part.toolCallId)
            turn.controller.part(patch)
            if (completed) {
              if ((patch.type === 'part-put' || patch.type === 'part-add') && isToolUIPart(patch.part))
                turn.activeToolIds.delete(patch.part.toolCallId)
              this.saveCompletedParts(entry, turn, completed)
            }
          } else if (
            completed ||
            (patch.type === 'part-put' && isToolUIPart(patch.part) && patch.part.state === 'input-available')
          ) {
            const entries = projection.replyEntries(messageId)
            if (entries) this.publishRootMessage(entry, projection, messageId, entries)
          }
        }
        break
      }
      case 'message-projection': {
        const turn = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
        const projection = this.rootProjection(entry, event.projection.contextId)
        if (turn) turn.projection = projection
        const owner = event.toolOwner && projection.toolCallMessageId(event.toolOwner.toolCallId)
        if (event.toolOwner?.detached && !owner) break
        const changed = projection.accept(event.projection, owner ?? turn?.runId)
        for (const [id, entries] of changed) this.publishRootMessage(entry, projection, id, entries)
        break
      }
      case 'response-start': {
        const turn = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
        if (turn && (!event.messageId || event.messageId === turn.runId)) this.bindUsage(entry, event.responseId, turn)
        else if (event.messageId)
          (entry.usageAttribution ??= new AgentSessionUsageAttribution()).bind(event.responseId, event.messageId)
        break
      }
      case 'resume-token':
        entry.lastResumeToken = event.token
        if (connection?.sessionCostScope === 'native-session') {
          const cached = application.get('CacheService').getShared(AGENT_SESSION_COST_CACHE_KEY(entry.sessionId))
          if (cached?.nativeSessionId !== event.token) {
            const saved = agentSessionMessageService.getSessionCost(entry.sessionId)
            if (saved || cached)
              this.persistSessionCost(
                entry,
                saved?.nativeSessionId === event.token
                  ? saved
                  : { nativeSessionId: event.token, reportedAt: Date.now(), cost: null }
              )
          }
        }
        if (this.runtimeStatus(entry) === 'active') void this.refreshContextUsage(entry)
        break
      case 'context-boundary': {
        entry.branchHead = event.anchor
        this.invalidateContextUsage(entry, { clearPersisted: true })
        delete entry.goal
        application.get('AgentTaskNotificationService').invalidateShellWakeups({
          conversationId: terminalConversationId.parse(entry.sessionId),
          ...(connection?.contextId ? { exceptContextId: connection.contextId } : {})
        })
        const cache = application.get('CacheService')
        const key = AGENT_SESSION_GOAL_CACHE_KEY(entry.sessionId)
        const goal = cache.getShared(key)
        if (goal && goal.contextId !== connection?.contextId) cache.deleteShared(key)
        break
      }
      case 'message-metadata':
      case 'tool-input-available':
      case 'data-retry':
        this.clearApiRetry(entry)
        this.deliverRuntimeChunk(entry, event)
        break
      case 'tool-approval-request':
        this.handleToolApprovalRequest(entry, event.request)
        break
      case 'tool-approval-withdrawn': {
        const projection = entry.rootProjections?.get(event.contextId)
        if (!projection?.isPendingToolApproval(event.toolCallId, event.approvalId)) break
        const messageId = projection.toolCallMessageId(event.toolCallId)
        if (!messageId || !projection.retireToolApproval(event.toolCallId)) break
        application
          .get('AiStreamManager')
          .retireToolApproval(entry.topicId, event.toolCallId, { anchorMessageId: messageId })
        this.publishRootMessage(entry, projection, messageId, projection.replyEntries(messageId) ?? [])
        break
      }
      case 'usage':
        this.recordRuntimeUsage(entry, event.invocation)
        break
      case 'followup-queue':
        if (event.restored && connection?.contextId)
          agentSessionMessageService.stageRestoredFollowups(
            entry.sessionId,
            connection.contextId,
            event.queue.map(({ id }) => id)
          )
        for (const { id, revision, parts } of event.queue) {
          const pending = revision > 0 ? entry.pendingInputs?.get(id) : undefined
          if (pending && pending.generation === entry.connectionGeneration) {
            pending.input.message.data.parts = parts
            pending.nextTurn.message.data.parts = parts
          }
        }
        application.get('CacheService').setShared(AGENT_SESSION_FOLLOWUPS_CACHE_KEY(entry.topicId), {
          items: event.queue,
          paused: event.paused === true
        })
        if (this.entries.get(entry.sessionId) === entry) {
          this.bumpFollowupQueueRevision(entry.sessionId)
        }
        for (const inputId of event.steerIds ?? []) {
          this.publishPendingSteer(entry, inputId, true, true)
          agentSessionMessageService.publishStagedFollowup(entry.sessionId, inputId)
        }
        break
      case 'input-state':
        if (
          event.input.outcome ||
          event.input.facts.includes('locally-handled') ||
          event.input.facts.includes('placed')
        )
          this.publishPendingSteer(entry, event.input.inputId, false)
        if (event.input.facts.includes('locally-handled')) {
          markLocalInput(entry.sessionId, event.contextId, event.input.inputId)
          if (entry.agentType === 'pi-durable')
            agentSessionMessageService.publishStagedFollowup(entry.sessionId, event.input.inputId)
        }
        if (event.input.facts.includes('placed')) {
          const timeline = this.timelineFor(entry)
          const current = this.currentTurn(entry)
          const pos = agentSessionMessageService.saveInputTimelinePosition(
            entry.sessionId,
            event.input.inputId,
            event.contextId,
            timeline.lastPos,
            entry.agentType === 'pi-durable'
              ? {
                  modelId: current?.modelId ?? entry.modelId,
                  promotion: event.promotion,
                  messageSnapshot:
                    entry.pendingInputs?.get(event.input.inputId)?.input.messageSnapshot ?? entry.messageSnapshot
                }
              : undefined
          )
          if (pos !== undefined) timeline.lastPos = pos
        }
        this.resolvePendingInput(entry, event.contextId, event.input)
        this.noteNativeOutcome(entry, event.contextId, event.input)
        if (event.input.facts.includes('placed') || event.input.outcome)
          connection?.acknowledgeFollowupProjection?.(event.contextId, event.input.inputId)
        break
      case 'steer-boundary':
        for (const inputId of event.inputIds) this.publishPendingSteer(entry, inputId, false)
        this.startPlacedInputs(entry, event.inputIds, connection)
        break
      case 'run-started':
        for (const inputId of event.inputIds) this.publishPendingSteer(entry, inputId, false)
        if (entry.deferredPlacements || this.placementWaits(entry))
          (entry.deferredPlacements ??= []).push(event.inputIds)
        else this.startPlacedInputs(entry, event.inputIds, connection, true)
        break
      case 'compaction-start':
        this.handleCompactionStart(entry, event.trigger)
        break
      case 'compaction-complete':
      case 'compaction-error': {
        const current = application.get('CacheService').getShared(AGENT_SESSION_COMPACTION_CACHE_KEY(entry.sessionId))
        if (current?.status === 'compacting' && current.part) break
        if (event.type === 'compaction-complete') this.handleCompactionComplete(entry, event.anchor)
        else
          this.settleCompactionError(
            entry,
            event.aborted || this.currentTurn(entry)?.abortController.signal.aborted ? undefined : event.error
          )
        break
      }
      case 'api-retry':
        this.handleApiRetry(entry, event.retry)
        break
      case 'local-turn-usage': {
        const turn = this.liveTurn(entry)
        if (turn) {
          turn.localTurnUsage = event.summary
          this.deliverRuntimeChunk(entry, {
            type: 'message-metadata',
            messageMetadata: { localTurnUsage: event.summary }
          })
        }
        break
      }
      case 'session-cost':
        this.persistSessionCost(entry, event.snapshot)
        break
      case 'context-usage':
        this.persistContextUsage(entry, event.result)
        break
      case 'session-title':
        entry.nativeTitleReceived = true
        if (agentSessionService.updateGeneratedName(entry.sessionId, event.title))
          application.get('IpcApiService').broadcast('ai.agent.session.auto_renamed', { sessionId: entry.sessionId })
        break
      case 'session-info': {
        if (event.title === null && agentSessionService.clearGeneratedName(entry.sessionId))
          application.get('IpcApiService').broadcast('ai.agent.session.auto_renamed', { sessionId: entry.sessionId })
        if (typeof event.updatedAt === 'string') {
          const timestampMs = Date.parse(event.updatedAt)
          if (Number.isFinite(timestampMs) && timestampMs > 0)
            agentSessionService.advanceLastActivityAt(entry.sessionId, timestampMs)
        }
        break
      }
      case 'notice': {
        const window = getFullChromeWindowInfos().find((window) => window.isFocused)
        if (window)
          application.get('IpcApiService').send(window.id, 'ai.local_agents.notice', {
            sessionId: entry.sessionId,
            notice: event.notice
          })
        break
      }
      case 'local-session-info':
        this.publishLocalSessionInfo(entry, event.info)
        break
      case 'supported-commands':
        this.publishSupportedCommands(entry, event.commands)
        break
      case 'goal-status': {
        const contextId = connection?.contextId
        if (
          !contextId ||
          (event.contextId && event.contextId !== contextId) ||
          !this.isCurrentEntry(entry) ||
          this.currentConnection(entry) !== connection
        )
          break
        entry.goal = event.status && { contextId, status: event.status }
        const db = application.get('DbService').getDb()
        const head = getAgentSessionHead(db, entry.sessionId)
        if (
          !head ||
          childContexts.resolveBranchContextTx(db, entry.sessionId, head).branchContext?.row.id !== contextId
        )
          break
        const cache = application.get('CacheService')
        const key = AGENT_SESSION_GOAL_CACHE_KEY(entry.sessionId)
        if (!isDeepStrictEqual(cache.getShared(key) ?? null, entry.goal)) cache.setShared(key, entry.goal)
        break
      }
      case 'background-tasks':
        this.publishBackgroundTasks(entry, event.tasks, connection)
        break
      case 'background-work-state':
        if (event.active) this.getMcpInteractionHost(entry.sessionId)
        this.handleBackgroundWorkState(entry, event.active, connection)
        break
      case 'background-results':
        this.handleBackgroundResults(entry, event.result, connection)
        break
      case 'background-task-event':
        this.publishBackgroundTaskEvent(entry, event.data, connection)
        break

      case 'autonomous-turn-state': {
        if (event.state === 'finished') {
          this.handleAutonomousGenerationFinished(entry, connection)
          break
        }
        if (event.interactive) {
          delete entry.slashCommandRequestId
          this.publishSessionReadiness(entry.sessionId)
        }
        this.startBackgroundContinuationTurn(entry, connection, event)
        break
      }
      case 'run-checkpoint': {
        if (event.contextId !== connection?.contextId) break
        const run = getAgentSessionRuntimeTurns(entry.runtimeState).find((run) => run.taskIds.includes(event.inputId))
        const runId = run?.runId ?? agentSessionMessageService.replyTo(entry.sessionId, event.inputId)?.id
        if (!runId) {
          ;(entry.pendingRunCheckpoints ??= new Map()).set(event.inputId, event.forkAnchor)
          break
        }
        if (run) run.forkAnchor = event.forkAnchor
        try {
          agentSessionMessageService.saveRunCheckpoint(entry.sessionId, runId, event.forkAnchor)
        } catch (error) {
          logger.warn('Could not persist Run checkpoint', { sessionId: entry.sessionId, runId, error })
        }
        break
      }
      case 'native-run-complete':
      case 'turn-complete': {
        const nativeRun = event.nativeRun
        if (nativeRun)
          for (const input of nativeRun.inputs)
            if (hasProductInputId(input)) this.noteNativeOutcome(entry, nativeRun.contextId, input)
        if (event.type === 'native-run-complete') break

        const turn = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
        if (turn && nativeRun && !entry.stopping) {
          const missing = turn.taskIds.filter((id) => !turn.inputOutcomes?.has(id))
          if (missing.length)
            return this.completeRuntimeTurnFromStorage(entry, connection, turn, event, nativeRun.contextId, missing)
        }
        this.completeRuntimeTurn(entry, turn, event)
        break
      }
      case 'stop-confirmed': {
        const stopping = entry.stopping
        if (!stopping || stopping.connection !== connection) break
        this.applyRuntimeStateEvent(entry, { type: 'connection-occupancy', occupancy: 'stopping', active: false })
        stopping.confirmed()
        this.refreshIdleTimer(entry)
        if (!this.getSessionBusyState(entry.sessionId, { scope: 'foreground' }).busy)
          this._onRuntimeIdle.fire({ sessionId: entry.sessionId })
        break
      }
      case 'error':
        this.handleRuntimeError(entry, event.error)
        break
      default:
        event satisfies never
    }
  }

  async runSlashCommand(
    sessionId: string,
    text: string,
    expectedConnection?: string,
    senderId?: WindowId,
    commandName?: string,
    expectedContextId?: string
  ): Promise<{
    accepted: boolean
    unrecognized?: true
    submitAsMessage?: true
    commandName?: string
    generation?: string
    notice?: LocalAgentNotice
  }> {
    this.assertSessionWritable(sessionId)
    const invocation = parseAgentSlashCommand(text)
    if (!invocation) return { accepted: false }
    if (isAgentSkillName(invocation.name)) return { accepted: false, unrecognized: true }
    const compact = invocation.name === 'compact' && (!commandName || commandName === 'compact')
    if (compact) logger.info('Manual compaction requested', { sessionId })
    const reject = (reason: StandaloneCompactionFailureReason) => {
      if (!compact) return { accepted: false as const }
      logger.info('Manual compaction rejected', { sessionId, reason })
      return { accepted: false as const, notice: this.compactionRejectionNotice(reason) }
    }
    const session = agentSessionService.getById(sessionId)
    const agent = session.agentId ? agentService.getAgent(session.agentId) : undefined
    if (!agent) return reject('unavailable')
    const branchHead = agentSessionMessageService.captureHead(sessionId)
    if (
      expectedContextId &&
      childContexts.resolveBranchContextTx(application.get('DbService').getDb(), sessionId, branchHead).branchContext
        ?.row.id !== expectedContextId
    )
      return reject('stale')
    const capabilities = await runtimeDriverRegistry.getAgentSessionDriver(agent.type)?.commands?.({
      agent,
      session,
      branchHead
    })
    const builtins = this.builtinCommands(agent.type)
    const commandNameOf = ({ name }: { name: string }) => name
    const builtin = findAgentSlashCommand(builtins, invocation.name, commandNameOf)
    const missing = (): { accepted: false; unrecognized?: true } =>
      commandName ? reject('unavailable') : { accepted: false, unrecognized: true }

    if (!builtin && !compact && !capabilities?.liveCatalog) return missing()

    try {
      await this.prepareBranch(sessionId, branchHead)
    } catch (error) {
      if (error instanceof AgentSessionEditError) {
        const currentEntry = this.entries.get(sessionId)
        const generationMatches = !expectedConnection || currentEntry?.connectionGeneration === expectedConnection
        if (generationMatches && this.isKnownIdleRequiredCommand(sessionId, invocation.name, builtin, commandName)) {
          const rejected = this.rejectIdleRequiredIfBusy(sessionId)
          if (rejected) return rejected
        }
      }
      throw error
    }
    if (agentSessionMessageService.captureHead(sessionId) !== branchHead) return reject('stale')
    const existingEntry = this.entries.get(sessionId)
    if (existingEntry && (existingEntry.agentId !== agent.id || existingEntry.agentType !== agent.type)) {
      if (expectedConnection || this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy) {
        return reject('stale')
      }
      existingEntry.lastResumeToken = undefined
      existingEntry.usageCapture = undefined
      const closing = this.closingSessions.get(sessionId)
      if (closing) closing.resumeToken = undefined
      await this.closeSession(sessionId)
      if (
        agentSessionMessageService.captureHead(sessionId) !== branchHead ||
        agentSessionService.getById(sessionId).agentId !== agent.id
      ) {
        return reject('stale')
      }
    }
    const connection = await this.ensureSessionConnection(sessionId)
    const entry = this.entries.get(sessionId)
    const generation = entry?.connectionGeneration
    if (
      entry?.agentId !== agent.id ||
      !connection ||
      (expectedContextId && connection.contextId !== expectedContextId) ||
      !generation ||
      (expectedConnection && generation !== expectedConnection)
    )
      return reject('stale')

    const live = capabilities?.liveCatalog
      ? await connection.getSupportedCommands?.(!commandName && capabilities.liveCatalog === 'query' ? true : undefined)
      : undefined
    const command = live ? findAgentSlashCommand([...live, ...builtins], invocation.name, commandNameOf) : builtin
    if (!this.isCurrentGeneration(entry, generation) || this.currentConnection(entry) !== connection) {
      return reject('stale')
    }

    if (commandName && command && command.name !== commandName) return missing()
    const discovered = !commandName && command ? { commandName: command.name, generation } : {}
    const isIdleRequired =
      command?.requiresIdle === true &&
      !command.skill &&
      !command.submitAsMessage &&
      !(command.argsAsMessage && invocation.args) &&
      !!connection.executeCommand

    if ((entry.closing || entry.stopping) && !isIdleRequired) {
      return reject(entry.stopping ? 'busy' : 'stale')
    }
    let currentHead: string
    try {
      currentHead = agentSessionMessageService.captureHead(sessionId)
    } catch (error) {
      if ((entry.closing || entry.stopping) && isDataApiResourceNotFoundError(error, 'Session')) {
        return reject('stale')
      }
      throw error
    }
    if (currentHead !== branchHead) {
      return reject('stale')
    }

    if (entry.closing || entry.stopping) {
      return this.rejectIdleRequiredIfBusy(sessionId, discovered) ?? reject('stale')
    }
    if (entry.slashCommandRequestId) {
      if (isIdleRequired) {
        const rejected = this.rejectIdleRequiredIfBusy(sessionId, discovered)
        if (rejected) return rejected
      }
      return { ...reject('busy'), ...discovered }
    }
    if (command?.skill || command?.submitAsMessage) return { accepted: false, submitAsMessage: true }
    if (command?.argsAsMessage && invocation.args) return { accepted: false, submitAsMessage: true }
    if (command?.name === 'plan' && invocation.args && !command.subcommands?.includes(invocation.args)) {
      return { accepted: false, submitAsMessage: true }
    }
    if (compact && command?.builtin !== false && !agentSessionMessageService.hasSessionMessages(sessionId)) {
      return {
        accepted: false,
        ...discovered,
        notice: { severity: 'info', title: t('common.agent_compaction_empty') }
      }
    }
    if (
      compact &&
      connection.compact &&
      (!invocation.args || connection.compactWithInstructions) &&
      command?.builtin !== false
    ) {
      const result = await this.runStandaloneCompaction(sessionId, generation, invocation.args || undefined)
      if (!result.accepted) logger.info('Manual compaction rejected', { sessionId, reason: result.reason })
      const notice = result.accepted
        ? result.compacted === undefined
          ? undefined
          : {
              severity: 'info' as const,
              title: result.compacted ? t('common.channel_session_compacted') : t('common.agent_compaction_unchanged')
            }
        : this.compactionRejectionNotice(result.reason, result.error)
      return { accepted: result.accepted, ...discovered, ...(notice && { notice }) }
    }
    if (!command) {
      if (capabilities?.liveCatalog === 'query' && !live) return reject('unavailable')
      return missing()
    }
    if (!connection.executeCommand) {
      return { ...reject('unavailable'), ...discovered }
    }
    if (command.requiresIdle) {
      const rejected = this.rejectIdleRequiredIfBusy(sessionId, discovered)
      if (rejected) return rejected
    }
    if (senderId) entry.interactionWindowId = senderId
    const requestId = uuidv7()
    entry.slashCommandRequestId = requestId
    this.publishSessionReadiness(sessionId)
    this.clearIdleTimer(entry)
    try {
      if (agent.type === 'claude-code' && command.name === 'context') {
        const epoch = entry.contextUsageEpoch
        const result = await this.refreshContextUsage(entry, connection)
        if (
          !this.isCurrentGeneration(entry, generation) ||
          this.currentConnection(entry) !== connection ||
          epoch !== entry.contextUsageEpoch
        )
          return { accepted: false }
        if (result?.status === 'confirmed' && result.value.contextWindow !== undefined) {
          const usage = result.value
          const used = usage.used?.tokens
          const window = result.value.contextWindow
          const percent =
            window && used !== undefined ? Math.round(Math.min(100, Math.max(0, (used / window) * 100))) + '%' : '—'
          return {
            accepted: true,
            ...discovered,
            notice: {
              severity: 'info',
              title: t('common.agent_context'),
              description: t('common.agent_context_usage', {
                used: used ?? '—',
                window,
                percent,
                output: usage.outputReservation?.tokens ?? '—',
                buffer: usage.reserved?.tokens ?? '—',
                free: usage.free?.tokens ?? '—'
              })
            }
          }
        }
      }
      if (connection.contextId) this.confirmedContextUsageByContext.delete(connection.contextId)
      const notice = await connection.executeCommand({ command, args: invocation.args, requestId, branchHead })
      return { accepted: notice?.severity !== 'error', ...discovered, ...(notice && { notice }) }
    } catch (error) {
      if (commandName) throw error
      return {
        accepted: false,
        ...discovered,
        notice: { severity: 'error', title: error instanceof Error ? error.message : String(error) }
      }
    } finally {
      if (entry.slashCommandRequestId === requestId) {
        delete entry.slashCommandRequestId
        this.publishSessionReadiness(sessionId)
      }
      if (this.isCurrentGeneration(entry, generation)) {
        this.refreshIdleTimer(entry)
        if (!this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy) this._onRuntimeIdle.fire({ sessionId })
      }
    }
  }

  private isKnownIdleRequiredCommand(
    sessionId: string,
    invocationName: string,
    builtin: AgentSessionSlashCommand | undefined,
    commandName?: string
  ): boolean {
    const cached = application.get('CacheService').getShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(sessionId))
    const command = (cached && findAgentSlashCommand(cached, invocationName, ({ name }) => name)) ?? builtin
    if (!command || command.requiresIdle !== true || command.skill || command.submitAsMessage) return false
    return !commandName || command.name === commandName
  }

  private rejectIdleRequiredIfBusy(
    sessionId: string,
    discovered: { commandName?: string; generation?: string } = {}
  ): { accepted: false; commandName?: string; generation?: string; notice: LocalAgentNotice } | undefined {
    const busy = this.getSessionBusyState(sessionId, { scope: 'idle' })
    return busy.busy ? this.rejectBusySlashCommand(busy.reason, discovered) : undefined
  }

  private rejectBusySlashCommand(
    reason: AgentSessionBusyReason,
    discovered: { commandName?: string; generation?: string } = {}
  ): { accepted: false; commandName?: string; generation?: string; notice: LocalAgentNotice } {
    return {
      accepted: false,
      ...discovered,
      notice: { severity: 'error', title: this.formatSessionBusyNotice(reason) }
    }
  }

  private formatSessionBusyNotice(reason: AgentSessionBusyReason): string {
    switch (reason) {
      case 'foreground_busy':
        return t('common.agent_command_busy_foreground')
      case 'background_work':
        return t('common.agent_command_busy_background')
      case 'pending_approval':
        return t('common.agent_command_busy_approval')
      case 'fork_pending':
        return t('common.agent_command_busy_fork')
      case 'queued_followups':
        return t('common.agent_command_busy_followups')
      case 'slash_command_pending':
        return t('common.agent_command_busy_command')
      default:
        return t('agent.session.run_status.busy')
    }
  }

  private async completeRuntimeTurnFromStorage(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection | undefined,
    turn: AgentSessionRun,
    event: RuntimeTurnCompletion,
    contextId: string,
    missing: readonly string[]
  ): Promise<void> {
    const outcomes = await Promise.all(
      missing.map(async (inputId) => {
        try {
          const result = await connection?.lookupInput?.(contextId, inputId)
          if (result?.status !== 'confirmed' || !result.value.found) return
          const input = result.value.input
          if (input.outcome) return input
          if (input.facts.includes('locally-handled')) return { ...input, outcome: 'completed' as const }
        } catch (error) {
          logger.warn('Could not read Durable input outcome at completion', { inputId, error })
        }
        return undefined
      })
    )
    if (
      !this.isCurrentEntry(entry) ||
      this.currentConnection(entry) !== connection ||
      entry.closing ||
      getAgentSessionRuntimeNativeTurn(entry.runtimeState) !== turn
    )
      return
    for (const input of outcomes) if (input) this.noteNativeOutcome(entry, contextId, input)
    this.completeRuntimeTurn(entry, turn, event)
  }

  private completeRuntimeTurn(
    entry: AgentSessionRuntimeEntry,
    turn: AgentSessionRun | undefined,
    event: RuntimeTurnCompletion
  ): void {
    if (turn) {
      const inputs = turn.taskIds.flatMap((id) => turn.inputOutcomes?.get(id) ?? [])
      const input = runInputOutcome(inputs)
      const terminal = input && nativeOutcomeTerminal(input)
      const nativeInputs = event.nativeRun?.inputs
      const nativeFailure = nativeInputs?.every((input) => !hasProductInputId(input))
        ? nativeInputs.map(nativeOutcomeTerminal).find((outcome) => outcome?.status === 'error')
        : undefined
      let outcome: AgentSessionTerminalOutcome =
        terminal?.status === 'error'
          ? terminal
          : (nativeFailure ?? { status: event.status ?? terminal?.status ?? 'success' })
      if (outcome.status === 'success' && event.nativeRun && inputs.length < turn.taskIds.length)
        outcome = entry.stopping
          ? { status: 'paused' }
          : { status: 'error', error: new Error('Pi Durable completed without a recorded input outcome') }
      if (outcome.status === 'success' && event.forkAnchor)
        turn.forkAnchor ??= {
          ...event.forkAnchor,
          excludedMessageIds: entry.runtimeState.queue.map((item) => item.message.id)
        }
      // A native abort that Cherry did not start must still end the renderer stream as paused.
      if (outcome.status === 'paused' && !entry.closing)
        application.get('AiStreamManager').pauseRuntimeTurn(entry.topicId, 'agent-runtime-aborted')
      this.applyRuntimeStateEvent(entry, { type: 'runtime-terminal', turn, outcome })
    }
    this.clearApiRetry(entry)
    if (entry.agentType !== 'pi-durable') this.clearPendingSteers(entry)
    void this.refreshContextUsage(entry)
  }

  async compactSession(sessionId: string, expectedConnection: string, instructions?: string): Promise<boolean> {
    return (await this.runStandaloneCompaction(sessionId, expectedConnection, instructions)).accepted
  }

  private compactionRejectionNotice(reason: StandaloneCompactionFailureReason, error?: string): LocalAgentNotice {
    switch (reason) {
      case 'busy':
        return { severity: 'warning', title: t('common.agent_compaction_busy') }
      case 'background-work':
        return { severity: 'warning', title: t('common.agent_compaction_background') }
      case 'stale':
        return { severity: 'warning', title: t('common.agent_compaction_reconnected') }
      case 'unavailable':
        return { severity: 'warning', title: t('common.agent_compaction_unavailable') }
      case 'failed':
        return {
          severity: 'error',
          title: isCompactionContentFilterError(error, true)
            ? t('common.agent_compaction_content_filtered')
            : t('common.agent_compaction_failed'),
          ...(error ? { description: error } : {})
        }
    }
  }

  private async runStandaloneCompaction(
    sessionId: string,
    expectedConnection: string,
    instructions?: string
  ): Promise<StandaloneCompactionResult> {
    this.assertSessionWritable(sessionId)
    const entry = this.entries.get(sessionId)
    const connection = entry && this.currentConnection(entry)
    const compact = connection?.compact
    if (!entry || !connection || !compact || (instructions && !connection.compactWithInstructions))
      return { accepted: false, reason: 'unavailable' }
    if (entry.connectionGeneration !== expectedConnection) return { accepted: false, reason: 'stale' }
    const busy = this.getSessionBusyState(sessionId, { scope: 'runtime' })
    if (busy.busy) return { accepted: false, reason: busy.reason === 'background_work' ? 'background-work' : 'busy' }
    if ([...(entry.pendingInputs?.values() ?? [])].some((pending) => pending.generation === expectedConnection))
      return { accepted: false, reason: 'background-work' }

    this.handleCompactionStart(entry, 'manual', agentSessionMessageService.captureHead(sessionId))
    const result = await compact(instructions).catch((error: unknown) => ({
      status: 'unknown' as const,
      error: { code: 'missing-receipt', message: error instanceof Error ? error.message : String(error) }
    }))
    if (!this.isCurrentGeneration(entry, expectedConnection) || this.currentConnection(entry) !== connection)
      return { accepted: false, reason: 'stale' }
    if (result.status === 'confirmed') {
      this.handleCompactionComplete(entry, {
        phase: 'agent-session',
        status: result.value?.compacted === false ? 'skipped' : 'done',
        ...(result.value?.summary && { summary: result.value.summary }),
        ...(result.value?.firstKeptMessageId && { firstKeptMessageId: result.value.firstKeptMessageId })
      })
    } else if (result.status === 'unknown') {
      delete entry.compactionAnchorId
      application.get('CacheService').setShared(AGENT_SESSION_COMPACTION_CACHE_KEY(sessionId), {
        status: 'unknown',
        error: result.error.message
      })
      await this.closeRuntimeConnection(connection, entry, true)
      if (this.isCurrentGeneration(entry, expectedConnection) && this.currentConnection(entry) === connection)
        this.closeConnection(entry)
    } else {
      this.settleCompactionError(
        entry,
        result.error.code === 'cancelled' || result.error.code === 'compact_cancelled'
          ? undefined
          : result.error.message
      )
    }
    if (!this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy) this._onRuntimeIdle.fire({ sessionId })
    return result.status === 'confirmed'
      ? { accepted: true, compacted: result.value?.compacted }
      : { accepted: false, reason: 'failed', error: result.error.message }
  }

  private publishRuntimeControls(entry: AgentSessionRuntimeEntry, connection?: AgentRuntimeConnection): void {
    if (entry.secondaryContextId || !this.isCurrentEntry(entry)) return
    const generation = entry.connectionGeneration
    const compact = connection?.compact
    const agentType = AgentTypeSchema.safeParse(entry.agentType).data
    const compactionSummary =
      agentType === 'local'
        ? (getLocalAgentPreset(connection?.localRuntime?.presetId)?.compactionSummary ?? 'if-reported')
        : agentType
          ? BUILTIN_AGENT_COMPACTION_SUMMARIES[agentType]
          : 'unavailable'
    const promptSuggestion = this.promptSuggestionCapability(entry, connection)
    application.get('CacheService').setShared(
      AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(entry.sessionId),
      connection && generation
        ? {
            generation,
            compact: !!compact,
            compactionSummary,
            promptSuggestion,
            ...(compact && connection.compactWithInstructions && { compactWithInstructions: true }),
            durableFollowUp: connection.threadInput?.followUp?.persistence === 'durable'
          }
        : null
    )
  }

  private publishInputReceipt(
    entry: AgentSessionRuntimeEntry,
    result: Extract<SubmitResult, { status: 'unknown' | 'acknowledged' }>
  ): void {
    const { inputId } = result
    if (result.status === 'unknown') {
      this.publishPendingSteer(entry, inputId, false)
    } else if (result.facts.includes('placed') || result.facts.includes('locally-handled')) {
      this.publishPendingSteer(entry, inputId, false)
    } else if (result.facts.includes('queued') || result.facts.includes('accepted')) {
      this.publishPendingSteer(entry, inputId, true)
    }
  }

  private publishPendingSteer(
    entry: AgentSessionRuntimeEntry,
    inputId: string,
    pending: boolean,
    promoted = false
  ): void {
    if (entry.secondaryContextId) return
    const key = AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(entry.sessionId)
    const cache = application.get('CacheService')
    const view = cache.getShared(key)
    if (!view || view.generation !== entry.connectionGeneration) return
    const pendingSteerIds = view.pendingSteerIds ?? []
    if (pending) {
      if (!promoted && !pendingSteerIds.includes(inputId) && !entry.pendingInputs?.get(inputId)?.nextTurn.steer) return
      if (!pendingSteerIds.includes(inputId))
        cache.setShared(key, { ...view, pendingSteerIds: [...pendingSteerIds, inputId] })
      return
    }
    if (!pendingSteerIds.includes(inputId)) return
    cache.setShared(key, { ...view, pendingSteerIds: pendingSteerIds.filter((id) => id !== inputId) })
  }

  private clearPendingSteers(entry: AgentSessionRuntimeEntry): void {
    if (entry.secondaryContextId) return
    const key = AGENT_SESSION_RUNTIME_CONTROLS_CACHE_KEY(entry.sessionId)
    const cache = application.get('CacheService')
    const view = cache.getShared(key)
    if (!view || view.generation !== entry.connectionGeneration || !view.pendingSteerIds?.length) return
    cache.setShared(key, { ...view, pendingSteerIds: [] })
  }

  private handleCompactionStart(
    entry: AgentSessionRuntimeEntry,
    trigger: AgentSessionCompactionTrigger | undefined,
    parentId?: string
  ): void {
    if (entry.compactionAnchorId) return
    // Fence transient live readings while compacting; clear persisted SQLite only once compaction commits.
    if (!parentId) this.invalidateContextUsage(entry)
    const startedAt = new Date().toISOString()
    entry.compactionAnchorId = crypto.randomUUID()
    const part: AgentSessionCompactionPart = {
      type: 'data-compaction-anchor',
      id: entry.compactionAnchorId,
      data: { status: 'compacting', phase: 'agent-session', trigger, startedAt }
    }
    if (!parentId) this.deliverRuntimeChunk(entry, part)
    this.applyRuntimeStateEvent(entry, { type: 'connection-occupancy', occupancy: 'compaction', active: true })
    application.get('CacheService').setShared(AGENT_SESSION_COMPACTION_CACHE_KEY(entry.sessionId), {
      status: 'compacting',
      startedAt,
      ...(parentId ? { part: { ...part, parentId } } : {}),
      ...(trigger ? { trigger } : {})
    })
  }

  private recordRuntimeUsage(
    entry: AgentSessionRuntimeEntry,
    invocation: Extract<AgentRuntimeEvent, { type: 'usage' }>['invocation']
  ): void {
    const capture = entry.usageCapture
    if (capture?.owner !== 'agent-sdk') return

    const turn =
      invocation.messageAssociation === 'current-turn'
        ? getAgentSessionRuntimeNativeTurn(entry.runtimeState)
        : undefined
    const normalizedModel = normalizeAgentSdkModelAlias(invocation.model)
    const frozenModel = capture.frozenModels.find((candidate) =>
      candidate.aliases.some((alias) => normalizeAgentSdkModelAlias(alias) === normalizedModel)
    )
    const modelId = frozenModel?.modelId ?? normalizedModel
    const apiModelId = frozenModel?.apiModelId ?? normalizedModel
    const record = (entry.usageAttribution ??= new AgentSessionUsageAttribution()).capture(invocation.responseId)
    record({
      requestId: invocation.requestId,
      context: createAiUsageCaptureContext({
        providerId: capture.providerId,
        providerName: capture.providerName,
        modelId,
        modelName: frozenModel?.modelName ?? invocation.model,
        pricingSnapshot: frozenModel?.pricingSnapshot ?? null,
        credentialReceipt: capture.credentialReceipt,
        source: sourceSnapshotFromMessageSnapshot(turn?.messageSnapshot) ?? capture.source
      }),
      modality: 'language',
      usage: invocation.usage,
      metrics: invocation.metrics,
      completedAt: Date.now()
    })

    if (!invocation.usage) return
    try {
      application.get('AnalyticsService').trackTokenUsage({
        provider: capture.providerId,
        model: apiModelId,
        input_tokens: invocation.usage.inputTokens,
        output_tokens: invocation.usage.outputTokens,
        source: 'agent'
      })
    } catch {
      // Telemetry must never affect Agent runtime delivery.
    }
  }

  private handleCompactionComplete(entry: AgentSessionRuntimeEntry, anchor?: AgentSessionCompactionAnchorData): void {
    const cache = application.get('CacheService')
    const key = AGENT_SESSION_COMPACTION_CACHE_KEY(entry.sessionId)
    const previous = cache.getShared(key)
    const standalone = previous?.status === 'compacting' ? previous.part : undefined
    let part: typeof standalone
    const compactingContextId = this.currentConnection(entry)?.contextId
    if (standalone && anchor?.status === 'done') {
      const { parentId, ...pending } = standalone
      let markerParentId = parentId
      const completed = {
        ...pending,
        data: {
          ...pending.data,
          ...anchor,
          ...(compactingContextId && !anchor.contextId ? { contextId: compactingContextId } : {}),
          completedAt: anchor.completedAt ?? new Date().toISOString()
        }
      }
      try {
        const db = application.get('DbService').getDb()
        const head = getAgentSessionHead(db, entry.sessionId)
        if (
          head &&
          head !== parentId &&
          readAgentSessionAncestry(db, entry.sessionId, head).some(({ id }) => id === parentId)
        )
          markerParentId = head
        saveMessageWithDeferredToolMedia(
          {
            sessionId: entry.sessionId,
            parentId: markerParentId,
            partIds: [completed.id],
            message: { id: completed.id, role: 'system', status: 'success', data: { parts: [completed] } }
          },
          { publishDataChange: true }
        )
      } catch (error) {
        logger.warn('Could not save the compaction marker', { sessionId: entry.sessionId, error })
      }
      part = { ...completed, parentId: markerParentId }
    }
    if (!standalone && (anchor || entry.compactionAnchorId))
      this.deliverRuntimeChunk(entry, {
        type: 'data-compaction-anchor',
        id: entry.compactionAnchorId ?? crypto.randomUUID(),
        data: anchor ?? { status: 'skipped', phase: 'agent-session' }
      })
    delete entry.compactionAnchorId
    this.applyRuntimeStateEvent(entry, { type: 'connection-occupancy', occupancy: 'compaction', active: false })

    cache.setShared(key, part ? { status: 'idle', part } : { status: 'idle' })
    if (anchor?.status === 'done') this.invalidateContextUsage(entry, { clearPersisted: true })
    void this.refreshContextUsage(entry)
  }

  private handleApiRetry(entry: AgentSessionRuntimeEntry, retry: AgentSessionApiRetryInfo): void {
    if (!this.isCurrentEntry(entry)) return
    application.get('CacheService').setShared(AGENT_SESSION_API_RETRY_CACHE_KEY(entry.sessionId), {
      status: 'retrying',
      startedAt: new Date().toISOString(),
      ...retry
    })
  }

  /** The ephemeral retry status IS the shared-cache entry — read it back instead of shadowing it. */
  private clearApiRetry(entry: AgentSessionRuntimeEntry): void {
    const cache = application.get('CacheService')
    if (cache.getShared(AGENT_SESSION_API_RETRY_CACHE_KEY(entry.sessionId))?.status !== 'retrying') return
    cache.setShared(AGENT_SESSION_API_RETRY_CACHE_KEY(entry.sessionId), { status: 'idle' })
  }

  private settleCompactionError(entry: AgentSessionRuntimeEntry, error?: string): void {
    const cache = application.get('CacheService')
    const key = AGENT_SESSION_COMPACTION_CACHE_KEY(entry.sessionId)
    if (entry.compactionAnchorId && !cache.getShared(key)?.part)
      this.deliverRuntimeChunk(entry, {
        type: 'data-compaction-anchor',
        id: entry.compactionAnchorId,
        data: { status: 'skipped', phase: 'agent-session' }
      })
    delete entry.compactionAnchorId
    this.applyRuntimeStateEvent(entry, { type: 'connection-occupancy', occupancy: 'compaction', active: false })
    if (error) logger.warn('Agent session compaction failed', { sessionId: entry.sessionId, error })
    cache.setShared(key, error ? { status: 'failed', error } : { status: 'idle' })
  }

  private refreshContextUsage(
    entry: AgentSessionRuntimeEntry,
    connection = this.currentConnection(entry),
    read = connection?.getContextUsage
  ): Promise<AgentSessionContextUsage['result'] | undefined> | undefined {
    if (!connection || !read) return
    if (entry.contextUsageRefresh?.connection === connection) {
      entry.contextUsageRefresh.pending = true
      return entry.contextUsageRefresh.promise
    }

    const refresh: NonNullable<AgentSessionRuntimeEntry['contextUsageRefresh']> = {
      connection,
      pending: false,
      promise: Promise.resolve(undefined)
    }
    entry.contextUsageRefresh = refresh
    refresh.promise = (async () => {
      try {
        while (true) {
          refresh.pending = false
          const epoch = entry.contextUsageEpoch
          const result = await read.call(connection)
          if (!this.isCurrentEntry(entry) || this.currentConnection(entry) !== connection) return undefined
          if (epoch !== entry.contextUsageEpoch || refresh.pending) continue
          if (result.status === 'unknown' && result.error.code === 'context-changed') {
            if (connection.contextId) this.confirmedContextUsageByContext.delete(connection.contextId)
            return undefined
          }
          this.persistContextUsage(entry, result)
          return result
        }
      } catch (error) {
        logger.warn('Failed to refresh agent session context usage', { sessionId: entry.sessionId, error })
        return undefined
      } finally {
        if (entry.contextUsageRefresh === refresh) entry.contextUsageRefresh = undefined
      }
    })()
    return refresh.promise
  }

  private invalidateContextUsage(entry: AgentSessionRuntimeEntry, options?: { clearPersisted?: boolean }): void {
    entry.prediction?.controller.abort()
    entry.contextUsageEpoch = (entry.contextUsageEpoch ?? 0) + 1
    const contextId = this.currentConnection(entry)?.contextId
    if (contextId) this.confirmedContextUsageByContext.delete(contextId)
    if (this.entries.get(entry.sessionId) !== entry) return
    application.get('CacheService').deleteShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(entry.sessionId))
    if (options?.clearPersisted) {
      try {
        agentSessionService.saveContextUsage(entry.sessionId, null)
      } catch (error) {
        logger.warn('Failed to clear persisted agent session context usage', { sessionId: entry.sessionId, error })
      }
    }
  }

  private persistSessionCost(entry: AgentSessionRuntimeEntry, snapshot: AgentSessionCostSnapshot): void {
    if (!this.isCurrentEntry(entry)) return
    application.get('CacheService').setShared(AGENT_SESSION_COST_CACHE_KEY(entry.sessionId), snapshot)
    try {
      agentSessionMessageService.saveSessionCost(entry.sessionId, snapshot)
    } catch (error) {
      logger.warn('Failed to persist native session cost', { sessionId: entry.sessionId, error })
    }
  }

  private persistContextUsage(entry: AgentSessionRuntimeEntry, result: AgentSessionContextUsage['result']): void {
    if (!this.isCurrentEntry(entry)) return
    const connection = this.currentConnection(entry)
    const contextId = connection?.contextId
    if (result.status !== 'confirmed' || entry.contextUsageModel !== entry.modelId) {
      if (contextId) this.confirmedContextUsageByContext.delete(contextId)
    }
    if (entry.contextUsageModel !== entry.modelId) return
    if (result.status === 'confirmed') {
      this.recordObservedRuntimeOverhead(entry, result.value)
      // Pull-capable runtimes read fresh revisions via `getContextUsage()`; cache only push-only connections.
      if (contextId && !connection?.getContextUsage) {
        this.confirmedContextUsageByContext.set(contextId, {
          modelId: entry.modelId,
          epoch: entry.contextUsageEpoch ?? 0,
          usage: result.value
        })
      }
    }
    if (this.entries.get(entry.sessionId) !== entry) return
    const snapshot = {
      modelId: entry.modelId,
      sessionId: entry.sessionId,
      result
    }
    application.get('CacheService').setShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(entry.sessionId), snapshot)
    if (result.status === 'confirmed') {
      try {
        agentSessionService.saveContextUsage(entry.sessionId, {
          ...(entry.modelId ? { modelId: entry.modelId } : {}),
          sessionId: entry.sessionId,
          result
        })
      } catch (error) {
        logger.warn('Failed to persist agent session context usage', { sessionId: entry.sessionId, error })
      }
    }
  }

  private runtimeOverheadKey(entry: AgentSessionRuntimeEntry): string {
    let workspaceKey = entry.localWorkingDirectory ?? ''
    if (!workspaceKey) {
      try {
        const session = agentSessionService.getById(entry.sessionId)
        workspaceKey = session.workspaceId ?? session.workspace?.path ?? ''
      } catch {
        workspaceKey = ''
      }
    }
    return `${entry.agentType}:${workspaceKey}`
  }

  private supportedSlashCommandNames(entry: AgentSessionRuntimeEntry): Set<string> {
    const names = new Set<string>()
    const addCommand = (command: { name: string; aliases?: readonly string[] }) => {
      names.add(command.name.toLowerCase())
      for (const alias of command.aliases ?? []) names.add(alias.toLowerCase())
    }
    const cached = application.get('CacheService').getShared(AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(entry.sessionId))
    for (const command of cached ?? []) {
      if (command.source === 'offline' && !command.builtin) continue
      addCommand(command)
    }
    const parsedType = AgentTypeSchema.safeParse(entry.agentType)
    if (parsedType.success) {
      for (const command of this.builtinCommands(parsedType.data)) addCommand(command)
    }
    return names
  }

  private recordObservedRuntimeOverhead(entry: AgentSessionRuntimeEntry, usage: ThreadContextUsage): void {
    const categories = usage.breakdown?.categories
    if (!categories?.length) return
    let nonMessageIncluded = 0
    let sawNonMessage = false
    for (const category of categories) {
      if (category.occupancy !== 'included' || category.key === 'messages') continue
      sawNonMessage = true
      if (Number.isFinite(category.tokens) && category.tokens >= 0) nonMessageIncluded += category.tokens
    }
    if (sawNonMessage && nonMessageIncluded > 0) {
      this.observedRuntimeOverhead.set(this.runtimeOverheadKey(entry), nonMessageIncluded)
    }
  }

  private async readConfirmedContextUsage(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection,
    effectiveModelId?: string
  ): Promise<ThreadContextUsage | undefined> {
    if (connection.getContextUsage) {
      const epochBeforeRead = entry.contextUsageEpoch ?? 0
      const liveUsage = await connection.getContextUsage().catch(() => undefined)
      if (
        !this.isCurrentEntry(entry) ||
        this.currentConnection(entry) !== connection ||
        (entry.contextUsageEpoch ?? 0) !== epochBeforeRead
      ) {
        return undefined
      }
      if (liveUsage?.status === 'confirmed') {
        this.recordObservedRuntimeOverhead(entry, liveUsage.value)
        return liveUsage.value
      }
      // Fail closed when a pull-capable runtime cannot confirm the current native context revision.
      if (connection.contextId) this.confirmedContextUsageByContext.delete(connection.contextId)
      return undefined
    }
    if (!connection.contextId) return undefined
    const cached = this.confirmedContextUsageByContext.get(connection.contextId)
    if (cached && cached.modelId === effectiveModelId && cached.epoch === (entry.contextUsageEpoch ?? 0)) {
      return cached.usage
    }
    return undefined
  }

  /**
   * On-demand reading for a UI that is about to show the gauge (composer hover). Only a live
   * connection can answer, so a session that has idled out keeps its last published value rather
   * than paying for a subprocess spawn; the throttle keeps a hovering pointer from flooding the CLI
   * with control requests.
   */
  refreshContextUsageOnDemand(sessionId: string): void {
    const entry = this.entries.get(sessionId)
    const connection = entry && this.currentConnection(entry)
    if (!entry || !connection) return
    const now = Date.now()
    if (entry.lastContextUsageRefreshAt && now - entry.lastContextUsageRefreshAt < CONTEXT_USAGE_REFRESH_THROTTLE_MS) {
      return
    }
    entry.lastContextUsageRefreshAt = now
    void this.refreshContextUsage(entry, connection, connection.inspectContextUsage ?? connection.getContextUsage)
  }

  private publishSupportedCommands(entry: AgentSessionRuntimeEntry, commands: AgentSessionSlashCommand[]) {
    if (this.entries.get(entry.sessionId) !== entry || entry.closing) return
    const cache = application.get('CacheService')
    const key = AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(entry.sessionId)
    const offline = (cache.getShared(key) ?? []).filter((command) => command.source === 'offline')
    const catalog = this.mergeCommandCatalog(commands, offline)
    cache.setShared(key, catalog)
    return catalog
  }

  /**
   * REPLACE the cached set with the driver's normalized snapshot. This is presentation state only:
   * generation ownership is reported separately through `autonomous-turn-state`.
   */
  private publishBackgroundTasks(
    entry: AgentSessionRuntimeEntry,
    tasks: AgentSessionBackgroundTasks,
    connection = this.currentConnection(entry)
  ): void {
    if (!this.isCurrentEntry(entry) || (connection && this.currentConnection(entry) !== connection)) return
    application.get('CacheService').setShared(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY(entry.sessionId), tasks)
  }

  private backgroundCallIds(entry: AgentSessionRuntimeEntry, turn: AgentSessionRun): Set<string> {
    const pending = getAgentSessionRuntimeReply(entry.runtimeState, turn)?.pendingResultToolCallIds ?? []
    const parts = turn.projection?.parts(turn.runId) ?? []
    return new Set([...pending, ...parts.flatMap((part) => (isToolUIPart(part) ? [part.toolCallId] : []))])
  }

  private handleBackgroundResults(
    entry: AgentSessionRuntimeEntry,
    result: Extract<AgentRuntimeEvent, { type: 'background-results' }>['result'],
    connection = this.currentConnection(entry)
  ): void {
    if (!this.isCurrentEntry(entry) || (connection && this.currentConnection(entry) !== connection)) return
    if (result.status !== 'confirmed') {
      const turn = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
      if (turn) this.applyRuntimeStateEvent(entry, { type: 'reply-results', turn, toolCallIds: undefined })
      logger.warn('Background result attribution is unknown', { sessionId: entry.sessionId, error: result.error })
      return
    }
    for (const turn of getAgentSessionRuntimeTurns(entry.runtimeState)) {
      const owned = this.backgroundCallIds(entry, turn)
      this.applyRuntimeStateEvent(entry, {
        type: 'reply-results',
        turn,
        toolCallIds: result.value.filter((call) => owned.has(call))
      })
    }
  }

  private handleBackgroundWorkState(
    entry: AgentSessionRuntimeEntry,
    active: boolean,
    connection = this.currentConnection(entry)
  ): void {
    if (!this.isCurrentEntry(entry) || (connection && this.currentConnection(entry) !== connection)) return
    const turn = this.currentTurn(entry)
    this.applyRuntimeStateEvent(entry, {
      type: 'connection-occupancy',
      occupancy: 'background',
      active,
      ...(active
        ? { responder: turn && turn.headless !== true ? ('interactive' as const) : ('headless' as const) }
        : {})
    })
    if (active) {
      this.clearIdleTimer(entry)
    } else {
      if (!this.getSessionBusyState(entry.sessionId, { scope: 'foreground' }).busy) this.refreshIdleTimer(entry)
    }
  }

  private waitForBackgroundWorkRelease(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection,
    target: AgentSessionConnectionTarget
  ): Promise<void> {
    if (
      !this.isCurrentEntry(entry) ||
      this.currentConnection(entry) !== connection ||
      !hasAgentSessionRuntimeBackgroundWork(entry.runtimeState)
    ) {
      return Promise.resolve()
    }
    const existing = this.backgroundWorkWaiters.get(entry)
    if (existing?.connection === connection) return existing.promise

    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    this.backgroundWorkWaiters.set(entry, { connection, promise, resolve })
    this.applyRuntimeStateEvent(entry, { type: 'connection-rebuild-deferred', connection, target })
    return promise
  }

  private releaseBackgroundWorkWaiter(entry: AgentSessionRuntimeEntry, connection?: AgentRuntimeConnection): void {
    const waiter = this.backgroundWorkWaiters.get(entry)
    if (!waiter || (connection && waiter.connection !== connection)) return
    this.backgroundWorkWaiters.delete(entry)
    waiter.resolve()
  }

  private startBackgroundContinuationTurn(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection | undefined,
    event: Pick<
      Extract<AgentRuntimeEvent, { type: 'autonomous-turn-state'; state: 'started' }>,
      'origin' | 'interactive' | 'sourceToolCallIds' | 'targetReplyId' | 'recoveredInputId'
    >
  ): void {
    const source = this.currentTurn(entry)
    const background = event.origin.kind === 'background-work'
    const projection = background
      ? connection?.contextId
        ? this.rootProjection(entry, connection.contextId)
        : source?.projection
      : undefined
    const owners = new Set(event.sourceToolCallIds?.map((call) => projection?.toolCallMessageId(call)))
    const sourceReply = source && getAgentSessionRuntimeReply(entry.runtimeState, source)
    const recoveredReply = event.recoveredInputId
      ? agentSessionMessageService.replyTo(entry.sessionId, event.recoveredInputId)?.id
      : undefined
    // A queued input that starts native work has no reply yet; it gets its own instead of a background one.
    if (
      event.recoveredInputId &&
      !recoveredReply &&
      this.startPlacedInputs(entry, [event.recoveredInputId], connection, true)
    )
      return
    const explicitReply =
      event.targetReplyId && agentSessionMessageService.hasSessionMessage(entry.sessionId, event.targetReplyId)
        ? event.targetReplyId
        : undefined
    const assistantMessageId =
      recoveredReply ??
      (background
        ? (explicitReply ??
          (sourceReply?.admission === 'pending' || !source
            ? ((owners.size === 1 ? owners.values().next().value : undefined) ??
              projection?.lastMessageId ??
              source?.runId)
            : source.runId))
        : undefined)
    if (background) {
      if (!assistantMessageId) {
        logger.warn('Background generation has no existing reply', { sessionId: entry.sessionId })
        return
      }
      const current = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
      const reply = current && getAgentSessionRuntimeReply(entry.runtimeState, current)
      if (
        current?.runId === assistantMessageId &&
        reply &&
        ['open', 'attaching', 'unopened'].includes(reply.delivery.kind)
      ) {
        current.continuedInBackground = true
        this.applyRuntimeStateEvent(entry, { type: 'background-reply-resumed' })
        return
      }
    }
    if (entry.runtimeState.execution.kind === 'run-handoff' || entry.runtimeState.execution.kind === 'autonomous-turn')
      return
    const recoveredInput = event.recoveredInputId
    const interactiveGoal =
      event.origin.kind === 'goal-round' &&
      entry.interactionWindowId &&
      application.get('WindowManager').getWindow(entry.interactionWindowId)
    const headless =
      !!entry.secondaryContextId ||
      (recoveredInput
        ? entry.recoveryHeadless !== false
        : !event.interactive &&
          !interactiveGoal &&
          this.getInteractionState(entry.sessionId).userResponse === 'unavailable')
    const saved =
      assistantMessageId && assistantMessageId !== source?.runId
        ? agentSessionMessageService.getSessionMessage(entry.sessionId, assistantMessageId)
        : undefined
    const modelId = saved?.modelId ? UniqueModelIdSchema.parse(saved.modelId) : (source?.modelId ?? entry.modelId)
    const turn = createSessionRun({
      ...this.connectionTarget(entry),
      modelId: background ? modelId : entry.modelId,
      taskIds: recoveredInput ? [recoveredInput] : [],
      userMessage: recoveredInput
        ? agentSessionMessageService.getSessionMessage(entry.sessionId, recoveredInput)
        : createSyntheticUserMessage(entry.sessionId),
      parentId: entry.branchHead,
      messageSnapshot: background
        ? (saved?.messageSnapshot ?? source?.messageSnapshot ?? entry.messageSnapshot)
        : entry.messageSnapshot,
      headless,
      origin: event.origin,
      ...(background ? { runId: assistantMessageId } : {})
    })
    if (background) turn.projection = projection
    this.clearIdleTimer(entry)
    void this.notifyTurnBefore(entry, turn, 'already-running')
    this.applyRuntimeStateEvent(entry, {
      type: 'autonomous-turn-started',
      turn,
      deferCurrentTurn:
        source !== undefined &&
        (this.isTurnLive(entry, source) ||
          getAgentSessionRuntimeReply(entry.runtimeState, source)?.delivery.kind === 'awaiting-persistence')
    })
  }

  private handleAutonomousGenerationFinished(
    entry: AgentSessionRuntimeEntry,
    connection = this.currentConnection(entry)
  ): void {
    if (!this.isCurrentEntry(entry) || (connection && this.currentConnection(entry) !== connection)) return
    this.applyRuntimeStateEvent(entry, { type: 'autonomous-turn-finished' })
    this.refreshIdleTimer(entry)
  }

  /** Keep the latest lifecycle edge per task for the current connection. */
  private publishBackgroundTaskEvent(
    entry: AgentSessionRuntimeEntry,
    data: AgentTaskEventPartData,
    connection = this.currentConnection(entry)
  ): void {
    if (!this.isCurrentEntry(entry) || (connection && this.currentConnection(entry) !== connection)) return
    const cache = application.get('CacheService')
    const key = AGENT_SESSION_TASK_EVENTS_CACHE_KEY(entry.sessionId)
    const events = cache.getShared(key) ?? {}
    const previous = events[data.taskId]
    // Run ids sort in open order; a frame naming an earlier run is a late duplicate.
    if (data.runId && previous?.runId && data.runId < previous.runId) return
    // Merge instead of replace: identity fields and the row title may exist only on the start edge.
    // A completion overwriting it wholesale would strip the task of its type and display name.
    const merged: Record<string, unknown> = { ...previous }
    for (const [field, value] of Object.entries(data)) {
      if (value !== undefined) merged[field] = value
    }
    cache.setShared(key, { ...events, [data.taskId]: merged as unknown as AgentTaskEventPartData })
    const projections = [...(entry.rootProjections?.values() ?? [])]
    let retired: RootMessageProjection | undefined
    if (
      typeof merged.toolUseId === 'string' &&
      (merged.status === 'completed' || merged.status === 'stopped' || merged.status === 'error')
    ) {
      const owners = projections.flatMap((projection) => {
        const messageId = projection.toolCallMessageId(merged.toolUseId as string)
        return messageId ? [{ projection, messageId }] : []
      })
      if (new Set(owners.map((owner) => owner.messageId)).size === 1) {
        const owner = owners[0]
        if (owner.projection.retireToolApproval(merged.toolUseId)) retired = owner.projection
        application.get('AiStreamManager').retireToolApproval(entry.topicId, merged.toolUseId, {
          anchorMessageId: owner.messageId
        })
      } else {
        logger.warn('Cannot uniquely assign terminal task approval', {
          sessionId: entry.sessionId,
          toolCallId: merged.toolUseId,
          messageIds: owners.map((owner) => owner.messageId)
        })
      }
    }
    for (const projection of projections) {
      const messageId =
        projection.taskEvent(merged as unknown as AgentTaskEventPartData) ??
        (projection === retired ? projection.toolCallMessageId(merged.toolUseId as string) : undefined)
      if (messageId) this.publishRootMessage(entry, projection, messageId, projection.replyEntries(messageId) ?? [])
    }
    if (isAgentSessionRuntimeAwaitingBackground(entry.runtimeState)) {
      this.deliverRuntimeChunk(entry, {
        type: 'data-agent-task-event',
        id: uuidv7(),
        data: merged as unknown as AgentTaskEventPartData
      })
    }
  }

  presentLocalToolApproval(sessionId: string, request: AgentRuntimeToolApprovalRequest): void {
    const entry = this.entries.get(sessionId)
    if (!entry || entry.agentType !== 'local' || !this.liveTurn(entry)) throw new Error('Local turn ended')
    this.handleToolApprovalRequest(entry, request)
  }

  private handleToolApprovalRequest(entry: AgentSessionRuntimeEntry, request: AgentRuntimeToolApprovalRequest): void {
    if (this.autoSettledBeforePresentation.delete(request.approvalId)) return
    this.rememberBoundedId(this.presentedApprovals, request.approvalId)
    if (request.presentation === 'stream') {
      const turn = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
      const hasBufferedInput =
        turn &&
        getAgentSessionRuntimeReply(entry.runtimeState, turn)?.buffer.some(
          (chunk) => chunk.type === 'tool-input-available' && chunk.toolCallId === request.toolCallId
        )
      if (
        turn &&
        (request.providerMetadata?.cherry?.commandPolicy !== undefined ||
          request.providerMetadata?.cherry?.approval !== undefined ||
          request.providerMetadata?.cherry?.canonicalTool !== undefined ||
          (!hasBufferedInput &&
            !turn.activeToolIds.has(request.toolCallId) &&
            !turn.projection?.toolCallMessageId(request.toolCallId)))
      )
        this.deliverRuntimeChunk(entry, {
          type: 'tool-input-available',
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          input: request.input,
          providerExecuted: true,
          ...(request.providerMetadata ? { providerMetadata: request.providerMetadata } : {})
        })
      const contextId = this.currentConnection(entry)?.contextId
      if (turn) {
        const projection = turn.projection ?? (contextId ? this.rootProjection(entry, contextId) : undefined)
        if (projection) {
          turn.projection = projection
          projection.control(turn.runId, {
            type: 'tool-input-available',
            toolCallId: request.toolCallId,
            toolName: request.toolName,
            input: request.input,
            providerExecuted: true,
            dynamic: true,
            ...(request.providerMetadata ? { providerMetadata: request.providerMetadata } : {})
          })
        }
      }
      const chunk: AgentControlChunk = {
        type: 'tool-approval-request',
        approvalId: request.approvalId,
        toolCallId: request.toolCallId
      }
      if (!this.deliverRuntimeChunk(entry, chunk)) {
        logger.warn('Live tool approval request lost its turn stream', {
          sessionId: entry.sessionId,
          approvalId: request.approvalId
        })
        toolApprovalRegistry.dispatch(request.approvalId, {
          approved: false,
          reason: 'The turn ended before this approval request could be presented'
        })
      }
      return
    }

    // The requesting agent outlived its parent turn. Persist a settled assistant row containing the
    // pending interaction instead of reopening a streaming turn: user follow-ups remain admissible,
    // and several subagents can wait independently without overwriting one shared live message.
    const part = {
      type: `tool-${request.toolName}`,
      toolCallId: request.toolCallId,
      state: 'approval-requested',
      input: request.input,
      approval: { id: request.approvalId },
      ...(request.providerMetadata ? { callProviderMetadata: request.providerMetadata } : {})
    } as CherryMessagePart

    try {
      saveMessageWithDeferredToolMedia(
        {
          sessionId: entry.sessionId,
          message: {
            role: 'assistant',
            status: 'success',
            data: { parts: [part] },
            modelId: getProviderModelId(this.connectionTarget(entry).modelId),
            messageSnapshot: entry.messageSnapshot
          }
        },
        { publishDataChange: true }
      )
      this._onApprovalRequested.fire({
        topicId: entry.topicId,
        approvalId: request.approvalId,
        requestedAt: Date.now()
      })
    } catch (error) {
      logger.error('Failed to persist background tool approval request', {
        sessionId: entry.sessionId,
        approvalId: request.approvalId,
        error
      })
      toolApprovalRegistry.dispatch(request.approvalId, {
        approved: false,
        reason: 'Unable to present this approval request to the user'
      })
    }
  }

  /**
   * Connection-scoped status is reset at every attach/detach boundary. Keep the mutation guarded by
   * the captured connection so a late old loop cannot clear its successor.
   */
  private resetConnectionRuntimeState(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection,
    options?: { preserveContextUsage?: boolean; clearPersistedContextUsage?: boolean }
  ): void {
    if (!this.isCurrentEntry(entry) || this.currentConnection(entry) !== connection) return
    delete entry.goal
    if (!options?.preserveContextUsage) {
      this.invalidateContextUsage(entry, { clearPersisted: options?.clearPersistedContextUsage })
    }
    this.applyRuntimeStateEvent(entry, { type: 'connection-occupancy', occupancy: 'background', active: false })
    if (entry.runtimeState.execution.kind === 'autonomous-turn') {
      this.applyRuntimeStateEvent(entry, { type: 'autonomous-turn-finished' })
    }
    const cache = application.get('CacheService')
    if (this.entries.get(entry.sessionId) === entry) {
      const key = AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(entry.sessionId)
      const goal = cache.getShared(AGENT_SESSION_GOAL_CACHE_KEY(entry.sessionId))
      const keepGoal = goal && goal.contextId === connection.contextId
      const kept = cache
        .getShared(key)
        ?.filter((command) => command.source === 'offline' || (command.goalStatus && keepGoal))
      if (kept?.length) cache.setShared(key, kept)
      else cache.deleteShared(key)
    }
    if (connection.changeFollowups) {
      cache.setShared(AGENT_SESSION_FOLLOWUPS_CACHE_KEY(entry.topicId), { items: [], paused: false })
      if (this.entries.get(entry.sessionId) === entry) {
        this.bumpFollowupQueueRevision(entry.sessionId)
      }
    }
    cache.setShared(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY(entry.sessionId), [])
    cache.setShared(AGENT_SESSION_TASK_EVENTS_CACHE_KEY(entry.sessionId), {})
  }

  private handleRuntimeError(entry: AgentSessionRuntimeEntry, error: unknown): void {
    this.clearApiRetry(entry)
    const missingStorage = isMissingNativeStorageError(error)
    if (isStaleResumeError(error) || missingStorage) {
      // CLI-side conversation is gone but host/DB still pin its token — every
      // subsequent turn would fail identically (#23421 unrecoverable session).
      // Cold start with a missing archive (`native-storage-missing`) is the same
      // shape: the saved id is confirmed gone, so route it through the same
      // scoped invalidation; transient `native-storage-unavailable` stays out
      // and preserves bindings (#23519 review).
      // Drop the in-memory token now and null persisted tokens so the next
      // turn connects fresh. This path surfaces the error without a
      // `data-conversation-reset` divider; the renderer still renders the
      // divider when present. Also drop `nativeSessionId` bindings: the
      // driver falls back to them when no resume token exists, and they point
      // at the same dead conversation.
      // Scoped to the failed conversation only so healthy sibling branches
      // keep their resume identities (#23519 review).
      const failedBranchHead = entry.branchHead
      const staleToken = entry.lastResumeToken
      const staleErrorId = extractStaleConversationId(error)
      let stalePersistedToken: string | null | undefined
      let staleNativeId: string | undefined
      try {
        stalePersistedToken = agentSessionMessageService.getLastRuntimeResumeToken(entry.sessionId, failedBranchHead)
      } catch (persistError) {
        logger.warn('Stale scope persisted token read failed — treating as unknown', {
          sessionId: entry.sessionId,
          branchHead: failedBranchHead,
          error: persistError
        })
        stalePersistedToken = undefined
      }
      try {
        staleNativeId = agentSessionMessageService.getPersistedNativeSessionId(entry.sessionId, failedBranchHead)
      } catch (persistError) {
        logger.warn('Stale scope native id read failed — treating as unknown', {
          sessionId: entry.sessionId,
          branchHead: failedBranchHead,
          error: persistError
        })
        staleNativeId = undefined
      }
      // The error id is added to both lists: the driver resumes via
      // `resumeToken` on one path and `nativeSessionId` on another, so the
      // dead CLI id could live in either column.
      // Only trust ancestry reads when they match the failed identity from
      // the connection or error — otherwise they can return a healthy
      // ancestor (e.g., after edit + `/clear` rotation the descendant has no
      // binding yet) and a session-wide delete by value would wipe it
      // (#23519 review). When neither the error nor the in-memory token
      // identifies the failure, keep DB untouched and fall through to the
      // unknown-id branch below.
      const trustedInMemoryToken = staleToken && (!staleErrorId || staleToken === staleErrorId) ? staleToken : undefined
      const trustedPersistedToken =
        stalePersistedToken &&
        (stalePersistedToken === staleErrorId ||
          (trustedInMemoryToken !== undefined && stalePersistedToken === trustedInMemoryToken))
          ? stalePersistedToken
          : undefined
      const trustedNativeId =
        staleNativeId &&
        (staleNativeId === staleErrorId ||
          (trustedInMemoryToken !== undefined && staleNativeId === trustedInMemoryToken))
          ? staleNativeId
          : undefined
      const staleTokens = [
        ...new Set([trustedInMemoryToken, trustedPersistedToken, staleErrorId].filter((v): v is string => !!v))
      ]
      const staleNativeIds = [...new Set([trustedNativeId, staleErrorId].filter((v): v is string => !!v))]
      // In-memory barriers can hold either a resume token or a native-side
      // value (`getLastRuntimeResumeToken` may return a `nativeThreadId`), so
      // match against the union — consistent with the "either column" model.
      const staleAll = new Set([...staleTokens, ...staleNativeIds])
      // `runConnectionLoop` only calls us when this entry still owns the
      // failed connection, so a branch switch reusing the same connection is
      // unlikely — but guard anyway: only drop the in-memory token when it
      // matches the dead conversation, otherwise a late error could wipe a
      // healthy branch's freshly-hydrated token.
      const entryMatches =
        !staleToken ||
        !staleErrorId ||
        staleToken === staleErrorId ||
        staleToken === stalePersistedToken ||
        staleToken === staleNativeId
      if (entryMatches) {
        entry.lastResumeToken = undefined
      } else {
        logger.warn('Preserved in-memory resume token after branch switch — stale id did not match entry', {
          sessionId: entry.sessionId,
          branchHead: failedBranchHead
        })
      }
      const closing = this.closingSessions.get(entry.sessionId)
      const failed = this.failedClosures.get(entry.sessionId)
      if (staleTokens.length === 0 && staleNativeIds.length === 0) {
        // Could not scope (no in-memory, persisted, or parseable id). Clear
        // in-memory resurrection paths so the next turn still goes fresh;
        // DB has nothing scoped to wipe on this branch, so siblings are
        // untouched. This preserves the old recovery guarantee without a
        // session-wide DB wipe. Context-table bindings (`nativeThreadId`) are
        // never cleared here, so the orphan sweep keep-set still sees healthy
        // siblings; only per-connection failed-close claims are dropped.
        // A branch-specific reset boundary still blocks ancestor fallback for
        // this branch so it reconnects fresh (#23519 review).
        if (closing?.resumeToken) closing.resumeToken = undefined
        if (failed) {
          for (const connection of failed) this.failedClosureResumeTokens.delete(connection)
        }
        if (failedBranchHead) {
          try {
            agentSessionMessageService.markStaleResumeResetBoundary(entry.sessionId, failedBranchHead)
          } catch (boundaryError) {
            logger.warn('Failed to mark stale reset boundary', {
              sessionId: entry.sessionId,
              branchHead: failedBranchHead,
              error: boundaryError
            })
          }
        }
        logger.warn('Cleared stale resume state with unknown id — cleared closing barrier, kept DB', {
          sessionId: entry.sessionId,
          branchHead: failedBranchHead,
          hadEntryToken: !!staleToken,
          hadErrorId: !!staleErrorId
        })
      } else {
        // A racing closeSession barrier would otherwise resurrect the stale
        // token via `closing.resumeToken` in ensureConnection — clear it only
        // when it matches the failed conversation, preserving healthy branches.
        if (closing?.resumeToken && staleAll.has(closing.resumeToken)) closing.resumeToken = undefined
        // Preserve failed-close ownership: the older connection still owns its
        // teardown and must keep blocking history edits / archive retry
        // (`failedClosures.has` gates `assertSessionEditable`, not normal
        // sends, so next turns still recover). Drop only the stale token
        // mapping so a later close cannot resurrect the dead conversation;
        // the set entry stays until teardown completes and cleans up via the
        // `failed.size === 0` path. Unblock path: `closeSessionForArchive`
        // retries each failed connection with `strict=true`, and
        // `closeRuntimeConnection` success deletes the connection and the map
        // entry when empty.
        if (failed) {
          for (const connection of failed) {
            const token = this.failedClosureResumeTokens.get(connection)
            if (token && staleAll.has(token)) this.failedClosureResumeTokens.delete(connection)
          }
        }
        // One transaction: retire the dead bindings AND pin the branch reset
        // boundary. Separate writes could strand a cleared branch whose
        // boundary write failed, letting it fall back to a healthy ancestor
        // (#23519 review). The service snapshots pre-clear rows and notifies
        // scoped GC with the dead native id after commit.
        try {
          agentSessionMessageService.invalidateStaleResumeBindings(
            entry.sessionId,
            [...staleTokens, ...staleNativeIds],
            failedBranchHead || undefined
          )
        } catch (clearError) {
          logger.warn('Failed to invalidate stale resume bindings', {
            sessionId: entry.sessionId,
            branchHead: failedBranchHead,
            error: clearError
          })
        }
        logger.warn('Cleared stale resume token after native session not found', {
          sessionId: entry.sessionId,
          branchHead: failedBranchHead,
          entryPreserved: !entryMatches,
          staleTokens,
          staleNativeIds
        })
      }
    }
    if (entry.agentType !== 'pi-durable') this.clearPendingSteers(entry)
    const compaction = application.get('CacheService').getShared(AGENT_SESSION_COMPACTION_CACHE_KEY(entry.sessionId))
    if (
      isAgentSessionRuntimeCompacting(entry.runtimeState) ||
      (this.liveTurn(entry) &&
        compaction?.status === 'failed' &&
        compaction.error === (error instanceof Error ? error.message : String(error)))
    ) {
      // The terminal error owns this failure's presentation; do not also leave a compaction warning.
      this.settleCompactionError(entry)
    }

    const turn = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
    const execution = entry.runtimeState.execution
    if (
      turn &&
      (execution.kind === 'run-handoff' ||
        execution.kind === 'autonomous-turn' ||
        (execution.kind === 'turn' && this.isTurnLive(entry, turn)))
    ) {
      this.applyRuntimeStateEvent(entry, {
        type: 'runtime-terminal',
        turn,
        outcome: { status: 'error', error: normalizeWorkOutputTruncationError(error) }
      })
    } else if (isAbortError(error)) {
      // Expected when a turn was interrupted/closed — the connection ending is not a fault.
      logger.warn('Agent runtime connection ended without an active turn', { sessionId: entry.sessionId, error })
    } else {
      // No turn to surface this on, so a real runtime failure would otherwise vanish — log it loudly
      // so the next reconnect-into-the-same-failure is at least traceable.
      logger.error('Agent runtime connection ended without an active turn', { sessionId: entry.sessionId, error })
    }
  }

  private async admitTurn(entry: AgentSessionRuntimeEntry, turn: AgentSessionRun): Promise<void> {
    if (!this.isCurrentEntry(entry) || this.currentTurn(entry) !== turn || !this.isTurnLive(entry, turn)) return
    if (isAgentSessionRuntimeTurnAdmitted(entry.runtimeState, turn)) return
    for (
      let connection = this.currentConnection(entry);
      connection?.claimLocalContext;
      connection = this.currentConnection(entry)
    ) {
      if (connection.claimLocalContext(turn.userMessage.id)) break
      this.closeConnectionAsync(entry)
      if (!(await this.ensureConnection(entry))) return
      if (!this.isCurrentEntry(entry) || this.currentTurn(entry) !== turn || !this.isTurnLive(entry, turn)) return
      if (isAgentSessionRuntimeTurnAdmitted(entry.runtimeState, turn)) return
    }

    const db = application.get('DbService').getDb()
    const currentAgent = agentService.getAgent(entry.agentId)
    let connection = this.currentConnection(entry)
    if (!connection) throw new Error('Agent runtime connection unavailable')

    const sanitizedParts = stripContextHandoffPart(turn.userMessage.data?.parts ?? [])
    const outboundMessage =
      sanitizedParts.length !== (turn.userMessage.data?.parts?.length ?? 0)
        ? { ...turn.userMessage, data: { ...turn.userMessage.data, parts: sanitizedParts } }
        : turn.userMessage

    const resolveTargetSync = (conn: AgentRuntimeConnection) => {
      if (!currentAgent || !turn.taskIds.includes(turn.userMessage.id) || !isLiveRuntimeKind(currentAgent.type)) {
        return { resolved: true as const, target: undefined }
      }
      if (currentAgent.type === 'pi-durable') {
        return {
          resolved: true as const,
          target: {
            kind: 'pi-durable' as const,
            agentId: currentAgent.id,
            agentUpdatedAt: currentAgent.updatedAt
          }
        }
      }
      if (currentAgent.type === 'local') {
        let localProviderId: string | null = currentAgent.localRuntime?.providerId ?? null
        try {
          localProviderId = agentProviderService.getProjection(currentAgent.id)?.providerId ?? localProviderId
        } catch {
          // Fall back to embedded localRuntime.providerId when provider binding is absent.
        }
        return {
          resolved: true as const,
          target: {
            kind: 'local' as const,
            agentId: currentAgent.id,
            agentUpdatedAt: currentAgent.updatedAt,
            localProviderId
          }
        }
      }
      if (conn.contextId) {
        try {
          const active = childContexts.context(conn.contextId)
          if (active.runtimeKind === 'claude-code') {
            return {
              resolved: true as const,
              target: {
                kind: 'claude-code' as const,
                agentId: currentAgent.id,
                agentUpdatedAt: currentAgent.updatedAt,
                claudeConfigDir: active.runtimeMeta?.configDir ?? null
              }
            }
          }
        } catch {
          // Fall through to async configDir resolution when context row is absent.
        }
      }
      return { resolved: false as const, target: undefined }
    }

    const resolveHandoverForConnection = async (conn: AgentRuntimeConnection) => {
      const sync = resolveTargetSync(conn)
      const target = sync.resolved
        ? sync.target
        : currentAgent && turn.taskIds.includes(turn.userMessage.id)
          ? await resolveTargetAgentRuntime(entry.sessionId, currentAgent, {
              headless: turn.headless === true,
              activeContextId: conn.contextId
            })
          : undefined
      return currentAgent && target
        ? resolveTurnHandover(db, {
            sessionId: entry.sessionId,
            userMessageId: turn.userMessage.id,
            agent: currentAgent,
            target,
            admittedContextId: conn.contextId
          })
        : undefined
    }

    const effectiveModelId = turn.modelId ?? entry.modelId
    const targetModel = this.resolveHandoffTargetModel(db, effectiveModelId, entry.agentType)
    const runtimeKind = isLiveRuntimeKind(entry.agentType) ? entry.agentType : undefined
    const modelContextWindow = targetModel ? resolveAgentContextWindow(targetModel.model) : undefined
    const maxOutputTokens = targetModel?.model.maxOutputTokens
    const observedOverheadTokens = this.observedRuntimeOverhead.get(this.runtimeOverheadKey(entry))

    const syncTarget = resolveTargetSync(connection)
    let resolvedHandover =
      syncTarget.resolved && currentAgent && syncTarget.target
        ? resolveTurnHandover(db, {
            sessionId: entry.sessionId,
            userMessageId: turn.userMessage.id,
            agent: currentAgent,
            target: syncTarget.target,
            admittedContextId: connection.contextId
          })
        : undefined
    let handoverResolved = syncTarget.resolved

    let confirmedUsage: ThreadContextUsage | undefined
    let currentTurnInputTokens: number | undefined
    let budgetDecision: HandoffBudgetDecision | undefined

    // Only delta handoffs can roll over before `turn-admitted`; keep ordinary reuse / cold-start
    // turns synchronously admitted without introducing extra microtask hops before `turn-admitted`.
    if (resolvedHandover?.history.kind === 'delta' && connection.contextId) {
      currentTurnInputTokens = await estimateCurrentTurnInputTokensBpe(outboundMessage.data?.parts, {
        systemReminder: turn.systemReminder === true
      })
      if (
        !this.isCurrentEntry(entry) ||
        entry.stopping ||
        this.currentTurn(entry) !== turn ||
        !this.isTurnLive(entry, turn) ||
        this.currentConnection(entry) !== connection
      )
        return

      confirmedUsage = await this.readConfirmedContextUsage(entry, connection, effectiveModelId)
      if (
        !this.isCurrentEntry(entry) ||
        entry.stopping ||
        this.currentTurn(entry) !== turn ||
        !this.isTurnLive(entry, turn) ||
        this.currentConnection(entry) !== connection
      )
        return

      budgetDecision = evaluateHandoffBudget({
        mode: 'delta',
        modelContextWindow,
        maxOutputTokens,
        maxTokensCap: resolvedHandover.history.maxTokens,
        contextUsage: confirmedUsage,
        runtimeKind,
        observedOverheadTokens,
        currentTurnInputTokens
      })

      // Single-shot pre-admission rollover strictly before `turn-admitted` when a `resume_with_delta`
      // context lacks useful headroom and a fresh context provides strictly more room.
      // Never detach `oldContextId` globally: sibling branches sharing it keep their native continuation,
      // and `activateContextTx` reclaims unreferenced same-backend roots automatically while preserving nativeThreadId.
      if (budgetDecision.mode === 'rollover-fresh') {
        const oldContextId = connection.contextId
        logger.info('Rolling over near-full resume_with_delta context to a fresh context before admission', {
          sessionId: entry.sessionId,
          oldContextId,
          deltaHeadroom: budgetDecision.deltaHeadroom,
          freshHeadroom: budgetDecision.freshHeadroom
        })
        this.invalidateContextUsage(entry)
        entry.lastResumeToken = undefined
        entry.pendingRolloverExcludeContextId = oldContextId
        this.closeConnectionAsync(entry)
        try {
          if (!(await this.ensureConnection(entry))) return
        } finally {
          if (entry.pendingRolloverExcludeContextId === oldContextId) {
            entry.pendingRolloverExcludeContextId = undefined
          }
        }
        if (
          !this.isCurrentEntry(entry) ||
          entry.stopping ||
          this.currentTurn(entry) !== turn ||
          !this.isTurnLive(entry, turn)
        )
          return
        for (
          let nextConnection = this.currentConnection(entry);
          nextConnection?.claimLocalContext;
          nextConnection = this.currentConnection(entry)
        ) {
          if (nextConnection.claimLocalContext(turn.userMessage.id)) break
          this.closeConnectionAsync(entry)
          if (!(await this.ensureConnection(entry))) return
          if (
            !this.isCurrentEntry(entry) ||
            entry.stopping ||
            this.currentTurn(entry) !== turn ||
            !this.isTurnLive(entry, turn)
          )
            return
        }
        const rolledConnection = this.currentConnection(entry)
        if (!rolledConnection) throw new Error('Agent runtime connection unavailable after capacity rollover')
        connection = rolledConnection
        resolvedHandover = await resolveHandoverForConnection(connection)
        handoverResolved = true
        if (
          !this.isCurrentEntry(entry) ||
          entry.stopping ||
          this.currentTurn(entry) !== turn ||
          !this.isTurnLive(entry, turn) ||
          this.currentConnection(entry) !== connection
        )
          return
        confirmedUsage = await this.readConfirmedContextUsage(entry, connection, effectiveModelId)
        if (
          !this.isCurrentEntry(entry) ||
          entry.stopping ||
          this.currentTurn(entry) !== turn ||
          !this.isTurnLive(entry, turn) ||
          this.currentConnection(entry) !== connection
        )
          return
        budgetDecision = evaluateHandoffBudget({
          mode: 'fresh',
          modelContextWindow,
          maxOutputTokens,
          maxTokensCap:
            resolvedHandover?.history.kind === 'full' ? resolvedHandover.history.maxTokens : DEFAULT_HANDOFF_MAX_TOKENS,
          contextUsage: confirmedUsage,
          runtimeKind,
          observedOverheadTokens,
          currentTurnInputTokens
        })
      }
    }

    this.applyRuntimeStateEvent(entry, { type: 'turn-admitted', turn })
    // A fresh request starts clean — drop status left over from the previous turn.
    this.clearApiRetry(entry)
    const cache = application.get('CacheService')
    const compactionKey = AGENT_SESSION_COMPACTION_CACHE_KEY(entry.sessionId)
    const compaction = cache.getShared(compactionKey)
    if (compaction?.status === 'failed' || (compaction?.status === 'idle' && compaction.part))
      cache.setShared(compactionKey, { status: 'idle' })
    const before = this.notifyTurnBefore(entry, turn, 'before-send')
    await this.refreshTurnTraceContext(entry, turn)
    // A Stop during the await must not reach a connection that it leaves open.
    if (
      !this.isCurrentEntry(entry) ||
      entry.stopping ||
      this.currentTurn(entry) !== turn ||
      !this.isTurnLive(entry, turn) ||
      this.currentConnection(entry) !== connection
    )
      return

    if (!handoverResolved) {
      resolvedHandover = await resolveHandoverForConnection(connection)
      if (
        !this.isCurrentEntry(entry) ||
        entry.stopping ||
        this.currentTurn(entry) !== turn ||
        !this.isTurnLive(entry, turn) ||
        this.currentConnection(entry) !== connection
      )
        return
    }

    if (resolvedHandover && resolvedHandover.history.kind !== 'none' && !budgetDecision) {
      currentTurnInputTokens ??= await estimateCurrentTurnInputTokensBpe(outboundMessage.data?.parts, {
        systemReminder: turn.systemReminder === true
      })
      confirmedUsage ??= await this.readConfirmedContextUsage(entry, connection, effectiveModelId)
      if (
        !this.isCurrentEntry(entry) ||
        entry.stopping ||
        this.currentTurn(entry) !== turn ||
        !this.isTurnLive(entry, turn) ||
        this.currentConnection(entry) !== connection
      )
        return
      budgetDecision = evaluateHandoffBudget({
        mode: resolvedHandover.history.kind === 'delta' ? 'delta' : 'fresh',
        modelContextWindow,
        maxOutputTokens,
        maxTokensCap: resolvedHandover.history.maxTokens,
        contextUsage: confirmedUsage,
        runtimeKind,
        observedOverheadTokens,
        currentTurnInputTokens
      })
    }

    const historyOptions: Omit<ReadSessionHistoryOptions, 'afterMessageId' | 'maxTokens'> | undefined =
      targetModel || budgetDecision || confirmedUsage || runtimeKind || currentTurnInputTokens !== undefined
        ? {
            ...(targetModel && { targetModel }),
            ...(budgetDecision && { budgetDecision }),
            ...(confirmedUsage && { contextUsage: confirmedUsage }),
            ...(runtimeKind && { runtimeKind }),
            ...(currentTurnInputTokens !== undefined && { currentTurnInputTokens })
          }
        : undefined

    const historyResult = resolvedHandover
      ? await readHistoryForDirectiveWithManifest(
          entry.sessionId,
          turn.userMessage.id,
          resolvedHandover.history,
          connection.contextId,
          historyOptions
        )
      : await readSessionHistoryWithManifest(
          entry.sessionId,
          turn.userMessage.id,
          connection.contextId,
          false,
          historyOptions
        )
    if (before) await before
    if (
      !this.isCurrentEntry(entry) ||
      entry.stopping ||
      this.currentTurn(entry) !== turn ||
      !this.isTurnLive(entry, turn) ||
      this.currentConnection(entry) !== connection
    )
      return

    const isDeltaHandoff = resolvedHandover?.history.kind === 'delta'
    const inlineGuard =
      entry.agentType !== 'pi-durable'
        ? applyInlineHandoffGuard(outboundMessage.data?.parts, historyResult?.parts, {
            supportedCommands: this.supportedSlashCommandNames(entry),
            allowCompactSuppress: isDeltaHandoff
          })
        : undefined
    const outboundContext = inlineGuard ? inlineGuard.context : historyResult?.parts
    const handoffSuppressedByGuard = inlineGuard?.suppressed === true
    if (handoffSuppressedByGuard && isDeltaHandoff && inlineGuard?.command === 'compact') {
      agentSessionMessageService.markHandoffSuppressed?.(entry.sessionId, [turn.userMessage.id, turn.runId])
    }

    if (connection.contextId) this.confirmedContextUsageByContext.delete(connection.contextId)
    const receipt = await connection.send({
      message: outboundMessage,
      systemReminder: turn.systemReminder === true,
      ...(outboundContext && {
        context: outboundContext,
        contextMode: isDeltaHandoff ? ('delta' as const) : ('seed' as const),
        ...(inlineGuard && {
          contextPlacement: inlineGuard.placement === 'append' ? ('append' as const) : ('prepend' as const)
        })
      })
    })
    if (
      resolvedHandover?.handoff &&
      turn.taskIds.includes(turn.userMessage.id) &&
      (resolvedHandover.handoff.mode === 'native_reuse' || Boolean(outboundContext)) &&
      !handoffSuppressedByGuard &&
      !(receipt && receipt.handoffSuppressed)
    ) {
      try {
        agentSessionMessageService.attachContextHandoffPart?.(
          entry.sessionId,
          turn.userMessage.id,
          resolvedHandover.handoff
        )
      } catch (error) {
        logger.warn('Failed to attach data-handoff part after native admission', {
          sessionId: entry.sessionId,
          messageId: turn.userMessage.id,
          error
        })
      }
    }
  }

  private resolveHandoffTargetModel(
    db: ReturnType<ReturnType<typeof application.get<'DbService'>>['getDb']>,
    modelId?: string,
    agentType?: string
  ): ReadSessionHistoryTargetModel | undefined {
    if (!modelId || !isUniqueModelId(modelId)) return undefined
    try {
      const model = modelService.findByIdTx?.(db, modelId)
      if (!model) return undefined
      const provider = providerService.getByProviderId(model.providerId)
      if (!provider) return undefined
      const endpointType =
        agentType === 'pi-durable'
          ? resolvePiModelEndpoint(provider, model).endpointType
          : agentType === 'claude-code' && model.endpointTypes?.includes(ENDPOINT_TYPE.ANTHROPIC_MESSAGES)
            ? ENDPOINT_TYPE.ANTHROPIC_MESSAGES
            : undefined
      return { provider, model, ...(endpointType && { endpointType }) }
    } catch {
      return undefined
    }
  }

  private notifyTurnBefore(
    entry: AgentSessionRuntimeEntry,
    turn: AgentSessionRun,
    timing: Parameters<typeof notifyAgentTurnBefore>[0]['timing']
  ): Promise<AgentTurnBeforeResult> | undefined {
    if (this.turnBeforeNotified.has(turn)) return
    this.turnBeforeNotified.add(turn)
    return notifyAgentTurnBefore(
      {
        timing,
        sessionId: entry.sessionId,
        workspacePath: this.resolveSessionWorkspacePathSafe(entry.sessionId),
        assistantMessageId: turn.runId
      },
      { signal: turn.abortController.signal }
    )
  }

  private publishRootMessage(
    entry: AgentSessionRuntimeEntry,
    projection: RootMessageProjection,
    messageId: string,
    entries: readonly ExecutionPart[]
  ): void {
    const turn = getAgentSessionRuntimeTurns(entry.runtimeState).find((candidate) => candidate.runId === messageId)
    if (turn && !entry.persistedMessageIds?.has(messageId)) {
      this.publishTurnMessage(entry, turn, entries)
      return
    }
    const body = MessagePartBody.fromEntries(
      entries.map(({ partId, pos, payload }) => [asMessagePartId(partId), { payload, pos }]),
      { sessionId: entry.sessionId, messageId }
    )
    replaceMessagePartsWithDeferredToolMedia(
      entry.sessionId,
      messageId,
      body,
      this.rootCheckpoint(entry, projection, messageId)
    )
    projection.committedReply(messageId)
  }

  private publishTurnMessage(
    entry: AgentSessionRuntimeEntry,
    turn: AgentSessionRun,
    entries: readonly ExecutionPart[]
  ): void {
    if (!turn.controller?.message || !this.isTurnLive(entry, turn)) return
    this.clearApiRetry(entry)
    turn.activeToolIds.clear()
    for (const { payload: part } of entries) {
      if (!isToolUIPart(part)) continue
      if (part.state !== 'output-available' && part.state !== 'output-error' && part.state !== 'output-denied')
        turn.activeToolIds.add(part.toolCallId)
    }
    turn.controller.message(entries)
    this.saveCompletedParts(entry, turn, entries)
  }

  /** Persists parts that reached their own completion; deltas of unfinished parts write nothing. */
  private saveCompletedParts(
    entry: AgentSessionRuntimeEntry,
    turn: AgentSessionRun,
    changed: ExecutionPart | readonly ExecutionPart[]
  ): void {
    const projection = turn.projection
    if (!projection) return
    const completed =
      'partId' in changed && changed.pos !== null
        ? {
            order: { partId: changed.partId, pos: changed.pos },
            parts: new Map([[changed.partId, changed.payload]]),
            positions: new Map([[changed.partId, changed.pos]])
          }
        : projection.completions('partId' in changed ? (projection.replyEntries(turn.runId) ?? []) : changed)
    if (!completed.parts.size) return
    try {
      if (saveCompletedMessagePartsWithDeferredToolMedia(entry.sessionId, turn.runId, completed)) {
        projection.committed(turn.runId, completed.parts)
      }
    } catch (error) {
      // Reply completion saves the same parts again; a failed early save only narrows crash recovery.
      logger.warn('Failed to save completed agent reply parts', {
        sessionId: entry.sessionId,
        messageId: turn.runId,
        error
      })
    }
  }

  private rootCheckpoint(entry: AgentSessionRuntimeEntry, projection: RootMessageProjection, savingMessageId: string) {
    const pending = getAgentSessionRuntimeTurns(entry.runtimeState)
      .filter((turn) => turn.runId !== savingMessageId && !entry.persistedMessageIds?.has(turn.runId))
      .map((turn) => turn.runId)
    return projection.checkpoint(new Set(pending))
  }

  private timelineFor(entry: AgentSessionRuntimeEntry): { lastPos: number } {
    return (entry.timeline ??= this.liveTimeline(entry.sessionId) ?? {
      lastPos: agentSessionMessageService.lastTimelinePosition(entry.sessionId)
    })
  }

  private liveTimeline(sessionId: string): { lastPos: number } | undefined {
    for (const entry of this.allEntries()) if (entry.sessionId === sessionId && entry.timeline) return entry.timeline
    return undefined
  }

  private rootProjection(entry: AgentSessionRuntimeEntry, contextId: string): RootMessageProjection {
    const projections = (entry.rootProjections ??= new Map())
    let projection = projections.get(contextId)
    if (!projection) {
      projection = new RootMessageProjection(
        contextId,
        this.timelineFor(entry),
        entry.agentType === 'pi-durable' ? (inputId) => this.unsettledReply(entry, inputId) : undefined
      )
      projections.set(contextId, projection)
    }
    return projection
  }

  private unsettledReply(entry: AgentSessionRuntimeEntry, inputId: string): string | undefined {
    if (entry.stopping?.input?.ids.includes(inputId)) return entry.stopping.input.replyId
    const reply = agentSessionMessageService.replyTo(entry.sessionId, inputId)
    return reply?.status === 'pending' ? reply.id : undefined
  }

  /** Records native input outcomes for live settlement, handoff and recovery. */
  private noteNativeOutcome(entry: AgentSessionRuntimeEntry, contextId: string, input: NativeInputState): void {
    if (entry.agentType !== 'pi-durable' || !input.outcome) return
    if (entry.stopping?.input?.ids.includes(input.inputId)) {
      entry.stopping.input.outcomes.set(input.inputId, input)
      return
    }
    const run = getAgentSessionRuntimeTurns(entry.runtimeState).find((run) => run.taskIds.includes(input.inputId))
    if (run) (run.inputOutcomes ??= new Map()).set(input.inputId, input)
    const followed = entry.followedReplies?.get(input.inputId)
    if (followed) {
      entry.followedReplies!.delete(input.inputId)
      followed.pending.delete(input.inputId)
      followed.outcomes.push(input)
      if (!followed.pending.size) this.correctFollowedRun(entry, followed, contextId)
      return
    }
    const replyId = this.unsettledReply(entry, input.inputId)
    if (replyId && getAgentSessionRuntimeTurns(entry.runtimeState).some((turn) => turn.runId === replyId)) return
    if (replyId)
      void this.recoverPendingReplies({ sessionId: entry.sessionId, runId: replyId }).catch((error) =>
        logger.warn('Could not recover terminal input', { replyId, error })
      )
    // An input withdrawn before native placement has no reply to settle.
    else if (
      input.outcome === 'aborted' &&
      !input.facts.includes('placed') &&
      !agentSessionMessageService.replyTo(entry.sessionId, input.inputId)
    )
      agentSessionMessageService.markUserMessageUnsent(entry.sessionId, input.inputId)
  }

  private correctFollowedRun(
    entry: AgentSessionRuntimeEntry,
    followed: { runId: string; outcomes: NativeInputState[] },
    contextId: string | undefined
  ): void {
    const outcome = runInputOutcome(followed.outcomes)
    if (contextId && outcome && outcome.outcome !== 'completed')
      void this.correctFollowedReply(entry, contextId, followed.runId, outcome)
  }

  private async correctFollowedReply(
    entry: AgentSessionRuntimeEntry,
    contextId: string,
    replyId: string,
    input: NativeInputState
  ): Promise<void> {
    try {
      await application.get('AiStreamManager').drainRuntimeReply(entry.topicId, replyId)
      if (this.isCurrentEntry(entry))
        this.settleFromNativeOutcome(entry, this.rootProjection(entry, contextId), replyId, input)
    } catch (error) {
      logger.warn('Failed to apply a late Durable outcome to a followed reply', {
        sessionId: entry.sessionId,
        replyId,
        error
      })
    }
  }

  /** Persists a reply with the status that the native outcome maps to. */
  private settleFromNativeOutcome(
    entry: AgentSessionRuntimeEntry,
    projection: RootMessageProjection,
    replyId: string,
    input: NativeInputState
  ): void {
    const terminal = nativeOutcomeTerminal(input)
    if (!terminal) return
    const { status } = terminal
    const row = agentSessionMessageService.getSessionMessage(entry.sessionId, replyId)
    const parts = projection.parts(replyId) ?? row.data.parts ?? []
    const traceAttempt = findProviderExchangeAttempt(buildAgentSessionTopicId(entry.sessionId), replyId)
    const error = terminal.status === 'error' ? serializeError(terminal.error) : undefined
    if (error && traceAttempt) error.traceAttemptId = traceAttempt.reference
    const message: CherryUIMessage = {
      id: replyId,
      role: 'assistant',
      parts: error
        ? [
            ...parts,
            {
              type: 'data-error',
              data: { ...error, executionFailure: toExecutionFailure(error, row.modelId ?? undefined) }
            }
          ]
        : parts
    }
    new AgentSessionMessageBackend({
      sessionId: entry.sessionId,
      assistantMessageId: replyId,
      modelId: row.modelId ? UniqueModelIdSchema.parse(row.modelId) : undefined,
      runtimeResumeToken: () => entry.lastResumeToken,
      contextId: () => projection.contextId ?? this.currentConnection(entry)?.contextId,
      projection: () => this.rootCheckpoint(entry, projection, replyId),
      partBody: (messageId) => projection.partBody(messageId),
      onPersisted: () => {
        projection.committedReply(replyId)
        ;(entry.persistedMessageIds ??= new Set()).add(replyId)
        entry.usageAttribution?.flush(replyId)
      }
    }).persistAssistant({ finalMessage: projection.prepare(message, status), status })
    finishProviderExchangeAttempt(traceAttempt, status === 'error')
    this.emitTurnTerminal({ sessionId: entry.sessionId, assistantMessageId: replyId, status, boundary: 'turn' })
  }

  private resolveSessionWorkspacePathSafe(sessionId: string): string | undefined {
    try {
      const session = agentSessionService.getById(sessionId)
      if (!session?.workspace && !session?.environment) return undefined
      // System sessions use a private sandbox rather than a user project; keep project turn hooks out of it.
      if (session.workspace?.type === AGENT_WORKSPACE_TYPE.SYSTEM) return undefined
      return getSessionWorkingDirectory(session) || undefined
    } catch {
      return undefined
    }
  }

  private emitTurnTerminal(event: AgentSessionTurnTerminalEvent): void {
    this._onTurnTerminal.fire(event)
    if (event.boundary !== 'turn') return
    const status = event.status === 'success' ? 'completed' : event.status === 'paused' ? 'stopped' : 'failed'
    void notifyAgentTurnAfter({
      sessionId: event.sessionId,
      workspacePath: this.resolveSessionWorkspacePathSafe(event.sessionId),
      assistantMessageId: event.assistantMessageId,
      status
    })
  }

  private deliverRuntimeChunk(
    entry: AgentSessionRuntimeEntry,
    chunk: Exclude<AgentControlChunk, { type: 'start' }>
  ): boolean {
    const turn = getAgentSessionRuntimeNativeTurn(entry.runtimeState)
    if (!turn) return false
    if (chunk.type !== 'message-metadata') {
      const contextId = this.currentConnection(entry)?.contextId
      if (!turn.projection && contextId) turn.projection = this.rootProjection(entry, contextId)
      if (turn.projection) {
        const change = turn.projection.control(turn.runId, chunk)
        if (change === 'reconcile') {
          const entries = turn.projection.replyEntries(turn.runId)
          if (entries) this.publishTurnMessage(entry, turn, entries)
        } else if (change && turn.controller && this.isTurnLive(entry, turn)) {
          turn.controller.part(change.patch)
          if (change.completed) this.saveCompletedParts(entry, turn, change.completed)
        }
      }
    }
    if (!hasAgentSessionRuntimeOpenStream(entry.runtimeState, turn)) {
      this.applyRuntimeStateEvent(entry, { type: 'buffer-chunk', turn, chunk })
      return true
    }
    this.enqueueTurnChunk(turn, chunk)
    return true
  }

  private enqueueTurnChunk(turn: AgentSessionRun, chunk: AgentControlChunk): void {
    if (chunk.type === 'tool-input-available') turn.activeToolIds.add(chunk.toolCallId)
    turn.controller?.enqueue(chunk)
  }

  /** Pure resource release. Terminality itself lives in the machine (the `settle-turn` transition
   *  is synchronous, so a trailing event in the same connection loop already reads not-live
   *  and never touches the closed controller). */
  private closeTurn(turn: AgentSessionRun): void {
    try {
      turn.controller?.close()
    } catch {
      // Already closed by the stream reader.
    }
    turn.controller = undefined
    turn.activeToolIds.clear()
  }

  private errorTurn(turn: AgentSessionRun, error: unknown): void {
    try {
      turn.controller?.error(error)
    } catch {
      // Already closed by the stream reader.
    }
    turn.controller = undefined
    turn.activeToolIds.clear()
  }

  private async refreshTurnTraceContext(entry: AgentSessionRuntimeEntry, turn: AgentSessionRun): Promise<void> {
    if (!this.isCurrentEntry(entry) || this.currentTurn(entry) !== turn || !this.isTurnLive(entry, turn)) return
    const traceContext = this.sessionTraceContext(entry, turn.modelId)
    if (traceContext) await this.currentConnection(entry)?.refreshTraceContext?.(traceContext)
  }

  private scheduleRuntimeLaunch(
    entry: AgentSessionRuntimeEntry,
    target: AgentSessionRuntimeLaunchTarget<AgentSessionRun>
  ): void {
    if (
      !this.isCurrentEntry(entry) ||
      entry.runtimeState.launch.kind !== 'scheduled' ||
      entry.runtimeState.launch.target !== target
    )
      return
    const launch = new Promise<void>((resolve) => {
      queueMicrotask(() => {
        if (!this.isCurrentEntry(entry)) {
          resolve()
          return
        }
        if (this.isWriteQuiesced || entry.closing) {
          this.applyRuntimeStateEvent(entry, { type: 'launch-suppressed', target })
          if (this.inFlightTurnStarts.get(entry) === launch) this.inFlightTurnStarts.delete(entry)
          resolve()
          return
        }
        this.applyRuntimeStateEvent(entry, { type: 'launch-started', target })
        const run = target.kind === 'queued-turn' ? this.startNextTurn(entry) : this.prepareReply(entry, target.turn)
        void run
          .catch((error) => {
            logger.error('Failed to launch agent reply', { sessionId: entry.sessionId, error })
          })
          .finally(() => {
            if (this.inFlightTurnStarts.get(entry) === launch) this.inFlightTurnStarts.delete(entry)
            this.applyRuntimeStateEvent(entry, { type: 'launch-finished', target })
            resolve()
          })
      })
    })
    this.inFlightTurnStarts.set(entry, launch)
  }

  private async startNextTurn(entry: AgentSessionRuntimeEntry): Promise<void> {
    if (entry.runtimeState.execution.kind !== 'idle') return
    const pending = entry.runtimeState.queue[0]
    if (!pending) return
    if (entry.agentType === 'pi-durable')
      agentSessionMessageService.publishStagedFollowup(entry.sessionId, pending.message.id)
    const liveAgent = agentService.getAgent(entry.agentId)
    const sessionOverride =
      pending.headless && !pending.message.delivery ? null : this.readSessionModelOverride(entry.sessionId)
    const effectiveModel = this.getAgentExecutionId(liveAgent, sessionOverride)
    if (effectiveModel && effectiveModel !== entry.modelId) {
      entry.modelId = effectiveModel
      this.invalidateContextUsage(entry, { clearPersisted: true })
    }
    const effectiveModelName =
      sessionOverride && sessionOverride !== liveAgent?.model
        ? (modelService
            .getNamesByUniqueIdsTx(application.get('DbService').getDb(), [sessionOverride])
            .get(sessionOverride) ?? parseUniqueModelId(sessionOverride).modelId)
        : liveAgent?.modelName
    const turn = createSessionRun({
      taskIds: [pending.message.id],
      userMessage: pending.message,
      parentId: pending.message.id,
      systemReminder: pending.steer === true,
      modelId: entry.modelId,
      messageSnapshot: reconcileSnapshotModel(
        pending.messageSnapshot ?? entry.messageSnapshot,
        entry.modelId,
        effectiveModelName
      ),
      reasoningEffort: pending.reasoningEffort,
      serviceTier: pending.serviceTier,
      knowledgeBaseIds: pending.knowledgeBaseIds,
      fastMode: pending.fastMode,
      headless: pending.headless,
      ...(pending.headless === true && pending.autoApproveHeadlessTools === true
        ? { autoApproveHeadlessTools: true }
        : {}),
      ...(pending.headless === true && pending.readonlyEventTurn === true ? { readonlyEventTurn: true } : {}),
      permissionModeOverride: pending.permissionModeOverride,
      trustedNotifyChannels: pending.trustedNotifyChannels
    })
    this.applyRuntimeStateEvent(entry, { type: 'dequeue-turn' })
    this.applyRuntimeStateEvent(entry, { type: 'begin-turn', turn, reserved: true })
    if (!liveAgent || !effectiveModel) {
      this.applyRuntimeStateEvent(entry, { type: 'clear-queue' })
      this.applyRuntimeStateEvent(entry, {
        type: 'reply-delivery-failed',
        turn,
        error: serializeError(new Error(`Agent ${entry.agentId} has no model configured`))
      })
      return
    }
    await this.prepareReply(entry, turn)
  }

  private suspendTurn(entry: AgentSessionRuntimeEntry, turn: AgentSessionRun): void {
    const suspended = application.get('AiStreamManager').suspendUnadmittedRuntimeTurn(entry.topicId)
    this.closeTurn(turn)
    void suspended
      .catch((error) => logger.warn('Failed to suspend agent reply', { sessionId: entry.sessionId, error }))
      .finally(() => this.applyRuntimeStateEvent(entry, { type: 'turn-suspended', turn }))
  }

  private saveReply(entry: AgentSessionRuntimeEntry, turn: AgentSessionRun): void {
    const background = turn.origin?.kind === 'background-work'
    if (background) entry.persistedMessageIds?.delete(turn.runId)
    const partBody = turn.projection?.partBody(turn.runId) ?? MessagePartBody.fromFreshParts([])
    saveMessageWithDeferredToolMedia(
      {
        sessionId: entry.sessionId,
        partBody,
        parentId: turn.parentId
          ? agentSessionMessageService.branchTip(
              entry.sessionId,
              turn.parentId,
              undefined,
              extractAgentContextId(entry.topicId)
            )
          : undefined,
        message: {
          id: turn.runId,
          role: 'assistant',
          status: 'pending',
          data: {},
          modelId: getProviderModelId(turn.modelId),
          messageSnapshot: turn.messageSnapshot
        }
      },
      { publishDataChange: true }
    )
    agentSessionMessageService.linkReply(entry.sessionId, turn.taskIds, turn.runId)
    this.attachPendingRunCheckpoints(entry, turn)
    if (!background) entry.branchHead = turn.runId
    if (turn.origin)
      application
        .get('CacheService')
        .setShared(AGENT_SESSION_TURN_ORIGIN_CACHE_KEY(entry.sessionId, turn.runId), turn.origin)
    this.applyRuntimeStateEvent(entry, { type: 'turn-prepared', turn })
    entry.usageAttribution?.flush(turn.runId)
  }

  private async prepareReply(entry: AgentSessionRuntimeEntry, turn: AgentSessionRun): Promise<void> {
    if (!this.isCurrentEntry(entry) || entry.closing || this.currentTurn(entry) !== turn) return
    let rootSpan: Span | undefined
    try {
      const reply = getAgentSessionRuntimeReply(entry.runtimeState, turn)
      if (reply?.delivery.kind === 'reserved') this.saveReply(entry, turn)
      if (getAgentSessionRuntimeReply(entry.runtimeState, turn)?.delivery.kind !== 'unopened') return
      rootSpan = this.startRuntimeRootSpan(entry, turn.modelId)
      await this.refreshTurnTraceContext(entry, turn)
      if (
        !this.isCurrentEntry(entry) ||
        entry.closing ||
        this.currentTurn(entry) !== turn ||
        !this.isTurnLive(entry, turn)
      ) {
        rootSpan?.end()
        return
      }
      const messages = createRuntimeSeedMessages(turn.userMessage, turn.runId)
      if (rootSpan)
        applyTurnInputAttributes(rootSpan, {
          modelId: turn.modelId,
          topicId: entry.topicId,
          operation: 'invoke_agent',
          messages
        })
      this.applyRuntimeStateEvent(entry, { type: 'turn-stream-attaching', turn })
      application.get('AiStreamManager').startRuntimeTurn({
        taskIds: turn.taskIds,
        topicId: entry.topicId,
        modelId: turn.modelId,
        rootSpan,
        request: {
          conversation: { id: entry.sessionId, topicId: entry.topicId },
          trigger: 'submit-message',
          messageId: turn.runId,
          messages,
          reasoningEffort: turn.reasoningEffort,
          serviceTier: turn.serviceTier,
          ...(turn.fastMode ? { fastMode: true } : {}),
          runtime: { kind: 'agent-session', sessionId: entry.sessionId, turnId: turn.turnId }
        },
        abortController: turn.abortController,
        listeners: [
          this.createPersistenceListener(entry, turn),
          new AgentSessionRuntimeTerminalListener(this, entry.sessionId, turn.turnId),
          new TraceFlushListener(entry.topicId)
        ]
      })
    } catch (error) {
      rootSpan?.setStatus({ code: SpanStatusCode.ERROR, message: 'Reply preparation failed' })
      rootSpan?.end()
      this.applyRuntimeStateEvent(entry, { type: 'reply-delivery-failed', turn, error: serializeError(error) })
    }
  }

  getMcpInteractionHost(sessionId: string): { windowId: string; topicId: string; model: string } | undefined {
    const entry = this.entries.get(sessionId)
    if (!entry || this.getInteractionState(sessionId).userResponse === 'unavailable') return undefined
    const windowId = application.get('AiStreamManager').getInteractionWindow(entry.topicId) ?? entry.interactionWindowId
    if (!windowId || !application.get('WindowManager').getWindow(windowId)) return undefined
    entry.interactionWindowId = windowId
    return { windowId, topicId: entry.topicId, model: entry.modelId }
  }

  getInteractionState(sessionId: string, contextId?: string): AgentSessionInteractionState {
    const entry = this.entryForContext(sessionId, contextId)
    if (!entry || (contextId && this.currentConnection(entry)?.contextId !== contextId))
      return { currentTurn: 'none', userResponse: 'unavailable' }

    const turn = this.liveTurn(entry)
    const execution = entry.runtimeState.execution
    const currentTurn = turn ? (turn.headless === true ? 'headless' : 'interactive') : 'none'
    const attachmentPaths = extractAttachmentPaths(turn?.userMessage)
    const attachments = attachmentPaths.length > 0 ? { attachmentPaths } : {}
    const local = turn?.localToolRefusal ? { localToolRefusal: turn.localToolRefusal } : undefined
    if (execution.kind === 'run-handoff') {
      const replyTurn = execution.reply.turn
      const replyAttachments = extractAttachmentPaths(replyTurn.userMessage)
      return {
        currentTurn,
        ...(replyTurn.localToolRefusal && { localToolRefusal: replyTurn.localToolRefusal }),
        userResponse: replyTurn.headless ? 'unavailable' : 'stream',
        ...(replyAttachments.length > 0 ? { attachmentPaths: replyAttachments } : {}),
        ...(replyTurn.headless === true && replyTurn.autoApproveHeadlessTools === true
          ? { autoApproveHeadlessTools: true }
          : {}),
        ...(replyTurn.headless === true && replyTurn.readonlyEventTurn === true ? { readonlyEventTurn: true } : {})
      }
    }
    const unattended: AgentSessionInteractionState = {
      ...local,
      currentTurn,
      userResponse: 'unavailable',
      ...attachments,
      ...(currentTurn === 'headless' && turn?.autoApproveHeadlessTools === true
        ? { autoApproveHeadlessTools: true }
        : {}),
      ...(currentTurn === 'headless' && turn?.readonlyEventTurn === true ? { readonlyEventTurn: true } : {})
    }
    const backgroundResponder = getAgentSessionRuntimeOccupancy(entry.runtimeState)?.background?.responder
    if (backgroundResponder) {
      if (backgroundResponder === 'headless') {
        return unattended
      }
      // A background wake is deliberately an independent interaction. It must not attach approval
      // UI to a prior turn's stream merely because the receive-only projection is still opening.
      if (execution.kind === 'autonomous-turn') {
        return { ...local, currentTurn, userResponse: 'message', ...attachments }
      }
      const hasStream =
        hasAgentSessionRuntimeOpenStream(entry.runtimeState, turn) && turn !== undefined && this.isTurnLive(entry, turn)
      return { ...local, currentTurn, userResponse: hasStream ? 'stream' : 'message', ...attachments }
    }
    if (currentTurn !== 'interactive') return unattended
    const hasStream =
      hasAgentSessionRuntimeOpenStream(entry.runtimeState, turn) && turn !== undefined && this.isTurnLive(entry, turn)
    return { ...local, currentTurn, userResponse: hasStream ? 'stream' : 'message', ...attachments }
  }

  private startRuntimeRootSpan(
    entry: AgentSessionRuntimeEntry,
    modelId: ExecutionId = entry.modelId
  ): Span | undefined {
    const traceId = entry.sessionTraceId
    if (!traceId) return undefined
    const turnTrace = startAiChildTurnSpan(
      'ai.turn',
      {
        attributes: {
          'cs.topic_id': entry.topicId,
          'cs.trigger': 'submit-message',
          'cs.model_id': modelId,
          'cs.role': 'assistant',
          'cs.agent_id': entry.agentId,
          'cs.session_id': entry.sessionId
        }
      },
      { topicId: entry.topicId, modelName: traceModelName(modelId) },
      traceId
    )
    return turnTrace.rootSpan
  }

  /** Container trace passed to the driver as the connection's traceparent. */
  private sessionTraceContext(
    entry: AgentSessionRuntimeEntry,
    modelId: ExecutionId = entry.modelId
  ): AgentRuntimeTraceContext | undefined {
    const traceId = entry.sessionTraceId
    if (!traceId) return undefined
    return {
      topicId: entry.topicId,
      traceId,
      rootSpanId: deriveRootSpanId(traceId),
      sessionId: entry.sessionId,
      turnId: this.currentTurn(entry)?.turnId ?? '',
      modelName: traceModelName(modelId)
    }
  }

  private isExplicitCompactTurn(turn: AgentSessionRun): boolean {
    if (turn.origin || turn.headless) return false
    return parseAgentSlashCommand(extractMessageText(turn.userMessage))?.name === 'compact'
  }

  private createPersistenceListener(entry: AgentSessionRuntimeEntry, currentTurn: AgentSessionRun): StreamListener {
    const { runId: assistantMessageId, modelId } = currentTurn
    const userText = extractMessageText(currentTurn.userMessage)
    const afterPersist = currentTurn.shouldAutoName
      ? async (finalMessage: CherryUIMessage) => {
          await topicNamingService.maybeRenameAgentSession(entry.agentId, entry.sessionId, userText, finalMessage)
        }
      : undefined
    return new PersistenceListener({
      userInitiated: !currentTurn.origin && !currentTurn.headless && currentTurn.taskIds.length > 0,
      topicId: entry.topicId,
      modelId,
      allowEmptySuccess: this.isExplicitCompactTurn(currentTurn),
      prepareMessage: (message, status) => currentTurn.projection?.prepare(message, status),
      backend: new AgentSessionMessageBackend({
        sessionId: entry.sessionId,
        assistantMessageId,
        modelId: getProviderModelId(modelId),
        localTurnUsage: () => currentTurn.localTurnUsage,
        runtimeResumeToken: () => entry.lastResumeToken,
        contextId: () => currentTurn.projection?.contextId ?? this.currentConnection(entry)?.contextId,
        forkAnchor: () => currentTurn.forkAnchor,
        projection: () =>
          currentTurn.projection ? this.rootCheckpoint(entry, currentTurn.projection, currentTurn.runId) : undefined,
        partBody: (messageId) => currentTurn.projection?.partBody(messageId),
        onPersisted: () => {
          currentTurn.projection?.committedReply(assistantMessageId)
          ;(entry.persistedMessageIds ??= new Set()).add(assistantMessageId)
          entry.usageAttribution?.flush(assistantMessageId)
        },
        afterPersist
      }),
      onPersistFailed: (error) =>
        this.applyRuntimeStateEvent(entry, { type: 'reply-delivery-failed', turn: currentTurn, error })
    })
  }

  private getLocalSessionOverrides(sessionId: string): LocalAgentSessionOverrides | undefined {
    try {
      const store = application.get('CacheService').getPersist?.('local_agent.session_overrides')
      return store?.[sessionId]
    } catch {
      return undefined
    }
  }

  private saveLocalSessionOverride(
    sessionId: string,
    patch: {
      thoughtLevel?: LocalAgentSessionOverrides['thoughtLevel']
      configOption?: { configId: string; value: string | boolean }
    }
  ): void {
    try {
      const cache = application.get('CacheService')
      if (!cache.getPersist || !cache.setPersist) return
      const store = cache.getPersist('local_agent.session_overrides') ?? {}
      const existing = store[sessionId]
      const nextEntry: LocalAgentSessionOverrides = {
        thoughtLevel: patch.thoughtLevel ?? existing?.thoughtLevel,
        configOptions: existing?.configOptions,
        ...(patch.configOption
          ? {
              configOptions: {
                ...existing?.configOptions,
                [patch.configOption.configId]: patch.configOption.value
              }
            }
          : {}),
        updatedAt: Date.now()
      }
      const entries: Array<[string, LocalAgentSessionOverrides]> = [
        [sessionId, nextEntry],
        ...Object.entries(store).filter(([id]) => id !== sessionId)
      ]
      const nextStore = Object.fromEntries(entries.sort(([, a], [, b]) => b.updatedAt - a.updatedAt).slice(0, 500))
      cache.setPersist('local_agent.session_overrides', nextStore)
    } catch (error) {
      logger.warn('Failed to persist local session override', error as Error, { sessionId })
    }
  }

  private thoughtLevelModelMatches(
    savedModelId: string | undefined,
    liveModelId: string | undefined,
    catalogModels: readonly { id: string; resolvedModel?: string }[] | undefined
  ): boolean {
    if (savedModelId === undefined || liveModelId === savedModelId) return true
    if (!liveModelId || !catalogModels?.length) return false
    return catalogModels.some(
      (item) =>
        (item.id === savedModelId && item.resolvedModel === liveModelId) ||
        (item.resolvedModel === savedModelId && item.id === liveModelId)
    )
  }

  private async restoreLocalSessionOverrides(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection,
    attemptId: string,
    saved: LocalAgentSessionOverrides
  ): Promise<boolean> {
    const thoughtInfo = connection.localSessionInfo?.thoughtLevel
    if (
      saved.thoughtLevel &&
      connection.setThoughtLevel &&
      thoughtInfo &&
      (!saved.thoughtLevel.configId || thoughtInfo.id === saved.thoughtLevel.configId) &&
      this.thoughtLevelModelMatches(
        saved.thoughtLevel.modelId,
        thoughtInfo.modelId,
        connection.localSessionInfo?.models
      ) &&
      thoughtInfo.currentValue !== saved.thoughtLevel.value &&
      thoughtInfo.options.some((option) => option.value === saved.thoughtLevel!.value)
    ) {
      try {
        await connection.setThoughtLevel(thoughtInfo.id, saved.thoughtLevel.value)
      } catch (error) {
        logger.warn('Failed to restore local session thought level override', error as Error, {
          sessionId: entry.sessionId,
          configId: saved.thoughtLevel.configId,
          value: saved.thoughtLevel.value
        })
      }
      if (!this.isCurrentGeneration(entry, attemptId) || entry.closing) {
        return false
      }
    }
    if (saved.configOptions && connection.setConfigOption) {
      for (const [configId, value] of Object.entries(saved.configOptions)) {
        const option = connection.localSessionInfo?.configOptions?.find((item) => item.id === configId)
        if (!option || option.currentValue === value) continue
        if (option.type === 'boolean' && typeof value !== 'boolean') continue
        if (
          option.type === 'select' &&
          (typeof value !== 'string' ||
            !option.options
              .flatMap((choice) => ('group' in choice ? choice.options : [choice]))
              .some((choice) => choice.value === value))
        ) {
          continue
        }
        try {
          await connection.setConfigOption(configId, value)
        } catch (error) {
          logger.warn('Failed to restore local session config option override', error as Error, {
            sessionId: entry.sessionId,
            configId,
            value
          })
        }
        if (!this.isCurrentGeneration(entry, attemptId) || entry.closing) {
          return false
        }
      }
    }
    return this.isCurrentGeneration(entry, attemptId) && !entry.closing
  }

  private localOptionConnection(sessionId: string) {
    const entry = this.entries.get(sessionId)
    return entry?.agentType === 'local' && !entry.closing ? this.currentConnection(entry) : undefined
  }

  async selectLocalSessionModel(sessionId: string, modelId: string) {
    const entry = this.entries.get(sessionId)
    const connection = this.localOptionConnection(sessionId)
    if (this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy) {
      throw new Error('Local agent session is unavailable or busy')
    }
    if (entry && connection?.selectModel) {
      const previousModelId = entry.activeLocalModelId ?? connection.localSessionInfo?.activeModel?.id
      const info = await connection.selectModel(modelId)
      const nextModelId = info?.activeModel?.id ?? modelId
      if (this.isCurrentEntry(entry) && nextModelId && nextModelId !== previousModelId) {
        entry.activeLocalModelId = nextModelId
        this.invalidateContextUsage(entry, { clearPersisted: true })
      }
      // Sync any persisted offline model override without bumping historyRevision so reconnect never reverts a newer live choice.
      if (agentSessionService.getLocalModel(sessionId)) {
        agentSessionService.updateLocalModel(sessionId, { kind: 'native', modelId })
        connection.syncLocalModelTarget?.({ kind: 'native', modelId })
      }
      return info
    }
    const session = this.tryGetSession(sessionId)
    const idleView = session ? this.localIdleView(sessionId, session.agentId) : { info: null }
    const cached = idleView.info === null ? idleView.cachedInfo : undefined
    if (!cached || cached.modelSelection !== 'selectable' || !cached.models.some((model) => model.id === modelId)) {
      throw new Error('Local agent session is unavailable or busy')
    }
    agentSessionService.updateLocalModel(sessionId, { kind: 'native', modelId })
    if (cached.activeModel?.id !== modelId) {
      application.get('CacheService').deleteShared(AGENT_SESSION_CONTEXT_USAGE_CACHE_KEY(sessionId))
      agentSessionService.saveContextUsage(sessionId, null)
    }
    const updatedView = this.localIdleView(sessionId, session?.agentId)
    application.get('IpcApiService').broadcast('ai.local_agents.session_updated', { sessionId, ...updatedView })
    this._onLocalSessionUpdated.fire({ sessionId, view: updatedView })
    return (updatedView.info === null ? updatedView.cachedInfo : updatedView.info) ?? cached
  }

  private assertLocalConfigOptionAllowed(
    targetOption: LocalAgentConfigOption | undefined,
    configId: string,
    value: string | boolean,
    options?: { enforceRiskConfirmation?: boolean; confirmedRisk?: boolean }
  ): void {
    if (!options?.enforceRiskConfirmation) return
    if (!targetOption) throw DataApiErrorFactory.notFound('ConfigOption', configId)
    if (targetOption.type === 'boolean') {
      if (typeof value !== 'boolean') {
        throw DataApiErrorFactory.invalidOperation('set local config option', 'Boolean option requires a boolean value')
      }
      if (
        targetOption.confirmationValue !== undefined &&
        value === targetOption.confirmationValue &&
        options.confirmedRisk !== true
      ) {
        throw new ConfirmationRequiredError('Confirming this high-risk option is required')
      }
    } else {
      if (typeof value !== 'string') {
        throw DataApiErrorFactory.invalidOperation('set local config option', 'Select option requires a string value')
      }
      const matched = targetOption.options
        .flatMap((choice) => ('group' in choice ? choice.options : [choice]))
        .find((choice) => choice.value === value)
      if (!matched) {
        throw DataApiErrorFactory.invalidOperation(
          'set local config option',
          'This session option value is no longer available'
        )
      }
      if (requiresPermissionConfirmation(matched) && options.confirmedRisk !== true) {
        throw new ConfirmationRequiredError('Confirming this high-risk option is required')
      }
    }
  }

  async setLocalConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
    options?: { enforceRiskConfirmation?: boolean; confirmedRisk?: boolean }
  ) {
    const streamManager = application.getExisting?.('AiStreamManager')
    if (
      this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy ||
      streamManager?.hasUnsettledTopicWork?.(buildAgentSessionTopicId(sessionId))
    ) {
      throw new AgentSessionEditError('busy')
    }
    const connection = this.localOptionConnection(sessionId)
    if (connection?.setConfigOption) {
      const targetOption = connection.localSessionInfo?.configOptions?.find((item) => item.id === configId)
      this.assertLocalConfigOptionAllowed(targetOption, configId, value, options)
      const info = await connection.setConfigOption(configId, value)
      const option = info.configOptions?.find((item) => item.id === configId)
      if (option?.application === 'session' && this.localOptionConnection(sessionId) === connection) {
        this.saveLocalSessionOverride(sessionId, { configOption: { configId, value } })
      }
      return info
    }
    const session = this.tryGetSession(sessionId)
    const idleView = session ? this.localIdleView(sessionId, session.agentId) : { info: null }
    const cached = idleView.info === null ? idleView.cachedInfo : undefined
    const option = cached?.configOptions?.find((item) => item.id === configId && !item.liveOnly)
    if (!cached || !option) throw new Error('Local agent session is unavailable or busy')
    this.assertLocalConfigOptionAllowed(option, configId, value, options)
    this.saveLocalSessionOverride(sessionId, { configOption: { configId, value } })
    const updatedView = this.localIdleView(sessionId, session?.agentId)
    application.get('IpcApiService').broadcast('ai.local_agents.session_updated', { sessionId, ...updatedView })
    this._onLocalSessionUpdated.fire({ sessionId, view: updatedView })
    return (updatedView.info === null ? updatedView.cachedInfo : updatedView.info) ?? cached
  }

  refreshIdleLocalSessionsForAgent(agentId: string): void {
    const ipc = application.getExisting('IpcApiService')
    if (!ipc) return
    const visited = new Set<string>()
    for (const sessionId of this.interactiveLocalSessions.values()) {
      if (visited.has(sessionId)) continue
      visited.add(sessionId)
      if (this.localOptionConnection(sessionId)) continue
      const session = agentSessionService.getById(sessionId)
      if (session?.agentId !== agentId) continue
      const view = this.localIdleView(sessionId, agentId)
      ipc.broadcast('ai.local_agents.session_updated', { sessionId, ...view })
    }
  }

  async onLocalPresetChanged(presetIds: readonly string[]): Promise<void> {
    const uniquePresets = [...new Set(presetIds)]
    for (const presetId of uniquePresets) {
      invalidateLocalPresetCapabilities(presetId)
    }
    const matchingAgents = agentService
      .listAgents()
      .agents.filter(
        (agent) =>
          agent.type === 'local' && agent.localRuntime?.presetId && uniquePresets.includes(agent.localRuntime.presetId)
      )
    await Promise.allSettled(matchingAgents.map((agent) => invalidateLocalWarmAgent(agent.id)))
    for (const agent of matchingAgents) {
      this.refreshIdleLocalSessionsForAgent(agent.id)
    }
  }

  private tryGetSession(sessionId: string) {
    try {
      return agentSessionService.getById(sessionId)
    } catch {
      return undefined
    }
  }

  private localIdleView(sessionId: string, agentId?: string | null): LocalAgentSessionView {
    const config = this.localConfigForSession(sessionId, agentId)
    if (!config?.enabled) return { info: null }
    const metadata = this.localViewMetadata(config)
    const isInteractivePrewarm = supportsLocalInteractivePrewarm(config.presetId)
    const sessionModel = isInteractivePrewarm ? agentSessionService.getLocalModel(sessionId) : undefined
    const preferredModelId =
      sessionModel?.kind === 'native'
        ? sessionModel.modelId
        : !config.sourceModelViaGateway
          ? config.nativeModel
          : undefined
    const idleView = buildLocalIdleSessionView(config, {
      isOrdinaryConversation: isInteractivePrewarm ? agentSessionService.isOrdinaryConversation(sessionId) : true,
      isConnecting: this.entries.get(sessionId)?.runtimeState.connection.kind === 'connecting',
      preferredModelId
    })
    const overrides = this.getLocalSessionOverrides(sessionId)
    let cachedInfo = idleView.cachedInfo
    if (cachedInfo && overrides) {
      const nextThought =
        overrides.thoughtLevel &&
        cachedInfo.thoughtLevel &&
        (!overrides.thoughtLevel.configId || cachedInfo.thoughtLevel.id === overrides.thoughtLevel.configId) &&
        this.thoughtLevelModelMatches(
          overrides.thoughtLevel.modelId,
          cachedInfo.thoughtLevel.modelId,
          cachedInfo.models
        ) &&
        cachedInfo.thoughtLevel.options.some((option) => option.value === overrides.thoughtLevel!.value)
          ? { ...cachedInfo.thoughtLevel, currentValue: overrides.thoughtLevel.value }
          : cachedInfo.thoughtLevel
      const nextConfigOptions =
        overrides.configOptions && cachedInfo.configOptions
          ? cachedInfo.configOptions.map((option) => {
              const savedValue = overrides.configOptions?.[option.id]
              if (savedValue === undefined || option.liveOnly) return option
              if (option.type === 'boolean' && typeof savedValue === 'boolean') {
                return { ...option, currentValue: savedValue }
              }
              if (option.type === 'select' && typeof savedValue === 'string') {
                return { ...option, currentValue: savedValue }
              }
              return option
            })
          : cachedInfo.configOptions
      cachedInfo = {
        ...cachedInfo,
        ...(nextThought ? { thoughtLevel: nextThought } : {}),
        ...(nextConfigOptions ? { configOptions: nextConfigOptions } : {})
      }
    }
    return {
      ...metadata,
      info: null,
      ...idleView,
      ...(cachedInfo ? { cachedInfo } : {})
    }
  }

  private localConfigForSession(sessionId: string, agentId?: string | null) {
    if (!agentId) return
    const agent = agentService.getAgent(agentId)
    if (agent?.type !== 'local' || !agent.localRuntime?.enabled) return
    const branchHead = this.entries.get(sessionId)?.branchHead
    // Resolve decrypted provider credentials for fresh sessions too so cache keys match live launches.
    try {
      const resolved = resolveLocalSessionBinding(sessionId, agentId, branchHead)
      if (resolved) return resolved
    } catch {
      if (resolveLocalContext(sessionId, branchHead)) {
        return resolveLocalSessionBinding(sessionId, agentId, branchHead)
      }
    }
    const sessionModel = agentSessionService.getLocalModel(sessionId)
    return sessionModel ? { ...agent.localRuntime, ...localAgentModelConfig(sessionModel) } : agent.localRuntime
  }

  private localViewMetadata(config?: LocalAgentRuntime, info?: LocalAgentSessionInfo) {
    if (!config) return {}
    const subscriptionUsage =
      !config.sourceModelViaGateway &&
      (info?.subscriptionUsage ||
        (getLocalAgentPreset(config.presetId)?.subscriptionUsage && supportsPresetSubscriptionUsage(config)))
    return {
      providerId: config.providerId,
      presetId: config.presetId,
      ...(subscriptionUsage && { subscriptionUsage: true as const })
    }
  }

  private async reconcileLocalPermission(
    entry: AgentSessionRuntimeEntry,
    connection: AgentRuntimeConnection,
    target: AgentSessionConnectionTarget
  ): Promise<AgentRuntimeReconcileResult> {
    let previous = this.localPermissionUpdates.get(connection)
    while (previous) {
      if ((await previous) === 'rebuild') return 'rebuild'
      previous = this.localPermissionUpdates.get(connection)
    }
    if (
      !target.localPermissionMode ||
      this.currentConnection(entry) !== connection ||
      !this.connectionTargetEquals(entry, target)
    )
      return 'current'
    const update = this.applyLocalPermission(connection, target.localPermissionMode)
    this.localPermissionUpdates.set(connection, update)
    try {
      return await update
    } finally {
      if (this.localPermissionUpdates.get(connection) === update) this.localPermissionUpdates.delete(connection)
    }
  }

  private async applyLocalPermission(
    connection: AgentRuntimeConnection,
    mode: AgentPermissionMode
  ): Promise<AgentRuntimeReconcileResult> {
    if (connection.applyPermissionMode) return connection.applyPermissionMode(mode)
    const info = connection.localSessionInfo
    const selection = getLocalSessionPermission(info)
    const choice = getLocalPermissionChoice(selection, mode)
    if (!selection || !choice) throw new Error(`This local agent session does not support permission mode ${mode}`)
    if (
      selection.currentValue === choice.value &&
      (getLocalAgentProtocol(connection.localRuntime?.presetId) !== 'claude' ||
        connection.effectivePermissionMode === mode)
    )
      return 'current'
    const currentChoice = selection.options.find(({ value }) => value === selection.currentValue)
    if (
      currentChoice?.requiresReconnect ||
      choice.requiresReconnect ||
      selection.application === 'reconnect' ||
      info?.mode?.application === 'reconnect'
    ) {
      return selection.currentValue === choice.value ? 'current' : 'rebuild'
    }

    const control = info?.hostPermission ?? info?.mode
    if (!control || !connection.setMode) throw new Error('The local agent permission control is unavailable')
    await connection.setMode(control.id, choice.value)
    if (getLocalSessionPermission(connection.localSessionInfo)?.currentValue !== choice.value)
      throw new Error('The local agent did not confirm the configured permission mode')
    return 'patched'
  }

  async setLocalThoughtLevel(sessionId: string, configId: string, value: string, modelId?: string) {
    const streamManager = application.getExisting?.('AiStreamManager')
    if (
      this.getSessionBusyState(sessionId, { scope: 'foreground' }).busy ||
      streamManager?.hasUnsettledTopicWork?.(buildAgentSessionTopicId(sessionId))
    ) {
      throw new AgentSessionEditError('busy')
    }
    const connection = this.localOptionConnection(sessionId)
    if (connection?.setThoughtLevel) {
      const effort = connection.localSessionInfo?.thoughtLevel
      if (
        !effort ||
        effort.id !== configId ||
        effort.modelId !== modelId ||
        !effort.options.some((option) => option.value === value)
      )
        throw new Error('This session option is no longer available')
      const info = await connection.setThoughtLevel(configId, value)
      if (
        this.localOptionConnection(sessionId) !== connection ||
        info.thoughtLevel?.id !== configId ||
        info.thoughtLevel.modelId !== modelId
      )
        throw new Error('This session option is no longer available')
      if (info.thoughtLevel.currentValue === value)
        this.saveLocalSessionOverride(sessionId, { thoughtLevel: { configId, value, modelId } })
      return info
    }
    const session = this.tryGetSession(sessionId)
    const idleView = session ? this.localIdleView(sessionId, session.agentId) : { info: null }
    const cached = idleView.info === null ? idleView.cachedInfo : undefined
    const effort = cached?.thoughtLevel
    if (
      !cached ||
      !effort ||
      effort.id !== configId ||
      effort.modelId !== modelId ||
      !effort.options.some((option) => option.value === value)
    )
      throw new Error('Local agent session is unavailable or busy')
    this.saveLocalSessionOverride(sessionId, { thoughtLevel: { configId, value, modelId } })
    const updatedView = this.localIdleView(sessionId, session?.agentId)
    application.get('IpcApiService').broadcast('ai.local_agents.session_updated', { sessionId, ...updatedView })
    this._onLocalSessionUpdated.fire({ sessionId, view: updatedView })
    return (updatedView.info === null ? updatedView.cachedInfo : updatedView.info) ?? cached
  }

  getLocalSessionView(sessionId: string): LocalAgentSessionView {
    const connection = this.localOptionConnection(sessionId)
    const info = connection?.localSessionInfo
    if (info) return { ...this.localViewMetadata(connection.localRuntime, info), info }
    const session = agentSessionService.getById(sessionId)
    return this.localIdleView(sessionId, session?.agentId)
  }

  getConnectedLocalRuntime(sessionId: string): LocalAgentRuntime | undefined {
    return this.localOptionConnection(sessionId)?.localRuntime
  }

  private publishLocalSessionInfo(
    entry: AgentSessionRuntimeEntry,
    info: LocalAgentSessionInfo | null,
    options?: { restoreUnavailable: true }
  ): void {
    if (this.isShuttingDown || entry.agentType !== 'local') return
    const nextLocalModelId = info?.activeModel?.id
    if (nextLocalModelId) {
      if (entry.activeLocalModelId && entry.activeLocalModelId !== nextLocalModelId) {
        this.invalidateContextUsage(entry, { clearPersisted: true })
      }
      entry.activeLocalModelId = nextLocalModelId
    }
    const prediction = entry.prediction
    if (prediction?.localModelId && prediction.localModelId !== info?.activeModel?.id) prediction.controller.abort()
    const rawView: LocalAgentSessionView = info
      ? { ...this.localViewMetadata(this.currentConnection(entry)?.localRuntime, info), info }
      : this.localIdleView(entry.sessionId, entry.agentId)
    // oxlint-disable-next-line no-restricted-globals -- Retained publication payload must own an immutable snapshot so in-place connection mutations cannot mask updates.
    const view = structuredClone(rawView)
    const payload = {
      sessionId: entry.sessionId,
      ...view,
      ...options
    }
    if (isDeepStrictEqual(entry.lastPublishedLocalSessionPayload, payload)) return
    entry.lastPublishedLocalSessionPayload = payload
    application.get('IpcApiService').broadcast('ai.local_agents.session_updated', payload)
    this._onLocalSessionUpdated.fire({ sessionId: entry.sessionId, view })
  }

  private shouldRetainWhileIdle(entry: AgentSessionRuntimeEntry): boolean {
    if (this.hasInteractiveLocalSession(entry.sessionId)) return true
    if (!this.currentConnection(entry)?.retainWhileIdle) return false
    return entry.agentType !== 'local' || !agentSessionService.isOneOffTaskSession(entry.sessionId)
  }

  private hasInteractiveLocalSession(sessionId: string): boolean {
    return [...this.interactiveLocalSessions.values()].includes(sessionId)
  }

  private refreshIdleTimer(entry: AgentSessionRuntimeEntry): void {
    this.clearIdleTimer(entry)
    if (
      hasAgentSessionRuntimeBackgroundWork(entry.runtimeState) ||
      this.runtimeStatus(entry) !== 'idle' ||
      this.shouldRetainWhileIdle(entry)
    ) {
      return
    }
    entry.idleTimer = setTimeout(() => {
      if (
        !this.isCurrentEntry(entry) ||
        hasAgentSessionRuntimeBackgroundWork(entry.runtimeState) ||
        this.runtimeStatus(entry) !== 'idle' ||
        this.shouldRetainWhileIdle(entry)
      ) {
        return
      }
      const { sessionId, agentType, lastResumeToken } = entry
      if (entry.secondaryContextId) void this.closeSecondary(entry)
      else void this.closeSession(sessionId, false, 'idle')
      if (lastResumeToken) {
        runtimeDriverRegistry.getAgentSessionDriver(agentType)?.onSessionIdle?.(sessionId)
      }
    }, DEFAULT_IDLE_TTL_MS)
    entry.idleTimer.unref?.()
  }

  private clearIdleTimer(entry: AgentSessionRuntimeEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
  }

  private closeAll(): Promise<void> {
    const sessionIds = new Set([...this.entries.keys(), ...this.closingSessions.keys()])
    const closings = [...sessionIds].map((sessionId) => this.closeSession(sessionId))
    for (const entry of this.secondaryRoots.values()) closings.push(this.closeSecondary(entry))
    closings.push(closeLocalRuntimeWarmPools())
    return Promise.allSettled(closings).then(() => undefined)
  }

  /**
   * Bound a pending `driver.connect()` wait so shutdown never stalls on it.
   * While shutting down the bound is 1.5s; otherwise the wait is unbounded
   * until shutdown starts, then 1.5s. Uses a removable shutdown subscription
   * (not `shutdownStarted.then()`) and clears any timer when the wait settles
   * so completed closes leave no handlers or timers behind (#23519 review
   * inv_bf75f32eb09d3192).
   */
  private async boundedPendingConnectWait(connectionAttempt: Promise<unknown>): Promise<void> {
    if (this.isShuttingDown) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          connectionAttempt.catch(() => undefined),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1500)
          })
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let onShutdown: (() => void) | undefined
    try {
      await Promise.race([
        connectionAttempt.catch(() => undefined),
        new Promise<void>((resolve) => {
          onShutdown = () => {
            timer = setTimeout(resolve, 1500)
          }
          this.shutdownListeners.add(onShutdown)
        })
      ])
    } finally {
      if (onShutdown) this.shutdownListeners.delete(onShutdown)
      if (timer) clearTimeout(timer)
    }
  }

  private async closeSecondary(entry: AgentSessionRuntimeEntry, interrupt = false): Promise<void> {
    await this.closeEntry(entry, interrupt)
    if (this.secondaryRoots.get(entry.secondaryContextId!) === entry)
      this.secondaryRoots.delete(entry.secondaryContextId!)
  }

  private async closeEntry(entry: AgentSessionRuntimeEntry, interrupt = false, reason?: 'idle'): Promise<void> {
    this.clearIdleTimer(entry)
    entry.closing = true
    this.publishSessionReadiness(entry.sessionId)
    const turns = getAgentSessionRuntimeTurns(entry.runtimeState)
    const streamDrain = Promise.allSettled(
      turns.map((turn) => application.get('AiStreamManager').drainRuntimeReply(entry.topicId, turn.runId))
    )
    for (const turn of turns) this.closeTurn(turn)
    const connectionAttempt = this.connectionAttempts.get(entry)?.promise
    const connection = this.currentConnection(entry)
    const connectionLoop = entry.connectionLoop
    await this.closeRuntimeConnection(connection, entry, true, interrupt)
    // Bound the pending-connect wait (1.5s while shutting down) so shutdown does
    // not stall on a hung `driver.connect()`; the late attempt still serializes
    // against teardown via `connectionAttempts` and self-closes on `entry.closing`
    // (#23519 review). When shutdown starts mid-wait, the same 1.5s bound applies
    // to the already-in-progress wait so one close cannot consume the 4s budget in
    // both stop and destroy (inv_8fa258e00144e9e7).
    if (connectionAttempt) await this.boundedPendingConnectWait(connectionAttempt)
    if (connectionLoop) await connectionLoop
    await streamDrain
    for (const turn of getAgentSessionRuntimeTurns(entry.runtimeState)) {
      const reply = getAgentSessionRuntimeReply(entry.runtimeState, turn)
      if (reply?.delivery.kind === 'settled' && entry.persistedMessageIds?.has(turn.runId)) {
        this.closeTurn(turn)
        continue
      }
      if (
        !turn.projection &&
        !['reserved', 'unopened', 'attaching', 'suspending', 'failed'].includes(reply?.delivery.kind ?? '')
      )
        continue
      if (reply?.delivery.kind === 'failed') this.applyRuntimeStateEvent(entry, { type: 'retry-reply', turn })
      if (reply?.delivery.kind === 'reserved' || reply?.delivery.kind === 'failed') this.saveReply(entry, turn)
      let status: 'success' | 'paused' | 'error' =
        reply?.deliveryFailure || reply?.terminal?.status === 'error'
          ? 'error'
          : reply?.delivery.kind === 'settled'
            ? reply.delivery.status
            : (reply?.terminal?.status ?? 'paused')
      const baseParts = turn.projection?.parts(turn.runId) ?? []
      let parts = baseParts
      if (status === 'success' && !this.isExplicitCompactTurn(turn) && !hasRenderableTurnContent(baseParts)) {
        status = 'error'
        parts = attachErrorPartIfMissing(baseParts, 'turn.no_content')
      } else if (status === 'error') {
        parts = attachErrorPartIfMissing(baseParts, reply?.deliveryFailure?.error ?? 'turn.interrupted')
      }
      const message: CherryUIMessage = {
        id: turn.runId,
        role: 'assistant',
        parts
      }
      new AgentSessionMessageBackend({
        sessionId: entry.sessionId,
        assistantMessageId: turn.runId,
        modelId: getProviderModelId(turn.modelId),
        localTurnUsage: () => turn.localTurnUsage,
        runtimeResumeToken: () => entry.lastResumeToken,
        contextId: () => turn.projection?.contextId ?? this.currentConnection(entry)?.contextId,
        forkAnchor: () => turn.forkAnchor,
        projection: () => (turn.projection ? this.rootCheckpoint(entry, turn.projection, turn.runId) : undefined),
        partBody: (messageId) => turn.projection?.partBody(messageId),
        onPersisted: () => {
          turn.projection?.committedReply(turn.runId)
          ;(entry.persistedMessageIds ??= new Set()).add(turn.runId)
          entry.usageAttribution?.flush(turn.runId)
        }
      }).persistAssistant({ finalMessage: turn.projection?.prepare(message, status) ?? message, status })
      this.closeTurn(turn)
    }
    if (this.entries.get(entry.sessionId) === entry) {
      try {
        this.clearApiRetry(entry)
        const cache = application.get('CacheService')
        const commandsKey = AGENT_SESSION_SLASH_COMMANDS_CACHE_KEY(entry.sessionId)
        const goalKey = AGENT_SESSION_GOAL_CACHE_KEY(entry.sessionId)
        const retainedGoal = reason === 'idle' && cache.getShared(goalKey)
        const goalCommands = retainedGoal
          ? cache.getShared(commandsKey)?.filter((command) => command.goalStatus)
          : undefined
        if (goalCommands?.length) cache.setShared(commandsKey, goalCommands)
        else cache.deleteShared(commandsKey)
        if (!retainedGoal) cache.deleteShared(goalKey)
        cache.deleteShared(AGENT_SESSION_BACKGROUND_TASKS_CACHE_KEY(entry.sessionId))
        cache.deleteShared(AGENT_SESSION_TASK_EVENTS_CACHE_KEY(entry.sessionId))
      } catch (error) {
        logger.warn('Failed to clear closed session cache', { sessionId: entry.sessionId, error })
      }
    }
    this.closeConnection(entry, false)
    this.applyRuntimeStateEvent(entry, { type: 'reset' })
    entry.stopping?.confirmed()
    delete entry.closing
  }

  private closeFailedPolicyUpdateConnection(entry: AgentSessionRuntimeEntry, connection: AgentRuntimeConnection): void {
    if (!this.isCurrentEntry(entry) || entry.closing || this.currentConnection(entry) !== connection) return
    if (this.liveTurn(entry)) {
      // Pause the live turn so the renderer learns it stopped (the abort path then tears the session
      // down via `closeSession`); a failed tighten must not keep streaming under the old policy.
      application.get('AiStreamManager').pauseRuntimeTurn(entry.topicId, 'agent-policy-update-failed')
    }
    this.closeConnectionAsync(entry)
  }

  private closeConnection(
    entry: AgentSessionRuntimeEntry,
    resetRuntimeState = true
  ): AgentRuntimeConnection | undefined {
    const connection = this.currentConnection(entry)
    if (connection && resetRuntimeState) this.resetConnectionRuntimeState(entry, connection)
    if (connection) {
      if (connection.contextId) this.confirmedContextUsageByContext.delete(connection.contextId)
      this.applyRuntimeStateEvent(entry, { type: 'connection-disconnected', connection })
      this.publishRuntimeControls(entry)
      this.publishLocalSessionInfo(entry, null)
    }
    entry.connectionLoop = undefined
    entry.connectionGeneration = undefined
    return connection
  }

  private closeConnectionAsync(entry: AgentSessionRuntimeEntry): void {
    const connection = this.closeConnection(entry)
    void this.closeRuntimeConnection(connection, entry)
  }

  private retryConnectionClose(connection: AgentRuntimeConnection, sessionId: string) {
    // A retained archive close needs its original entry to finish after the connection drains.
    const entry = [...this.allEntries()].find((owner) => this.currentConnection(owner) === connection)
    return this.closeRuntimeConnection(connection, entry ?? sessionId, true)
  }

  async retryWorkspaceCleanup(usageId: string): Promise<boolean> {
    for (const [sessionId, connections] of this.failedClosures) {
      for (const connection of connections) {
        if (this.workspaceUsage.get(connection) !== usageId && !connection.ownsRecoveryUsage?.(usageId)) continue
        await this.retryConnectionClose(connection, sessionId)
        return true
      }
    }
    for (const driver of runtimeDriverRegistry.getAgentSessionDrivers()) {
      if (await driver.retryWorkspaceCleanup?.(usageId)) return true
    }
    return false
  }

  private async closeRuntimeConnection(
    connection: AgentRuntimeConnection | undefined,
    owner: AgentSessionRuntimeEntry | string,
    strict = false,
    interrupt = false
  ): Promise<void> {
    if (!connection) return
    const entry = typeof owner === 'string' ? undefined : owner
    const sessionId = typeof owner === 'string' ? owner : owner.sessionId
    entry?.prediction?.controller.abort()
    const priorClosing = this.closingSessions.get(sessionId)
    const resumeToken =
      entry?.lastResumeToken ?? priorClosing?.resumeToken ?? this.failedClosureResumeTokens.get(connection)
    const branchHead = entry?.lastResumeToken ? entry.branchHead : priorClosing?.branchHead
    const settled = Promise.withResolvers<void>()
    void this.trackSessionClosing(sessionId, settled.promise, resumeToken, branchHead)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const close = () => (connection.closeForEdit ? connection.closeForEdit() : connection.close())
      const closing =
        interrupt && connection.interrupt
          ? Promise.resolve()
              .then(() => connection.interrupt!())
              .then(close, async (interruptError) => {
                try {
                  await close()
                } catch (closeError) {
                  throw new AggregateError([interruptError, closeError], 'Agent runtime interruption and close failed')
                }
                throw interruptError
              })
          : close()
      // Shutdown path already bounds closeAll at 4s; keep per-connection wait
      // well inside it so one hung subprocess can't consume the whole budget.
      const closeTimeoutMs = this.isShuttingDown ? 2500 : 20_000
      await Promise.race([
        Promise.resolve(closing).then(() => {
          const usageId = this.workspaceUsage.get(connection)
          if (usageId) {
            this.workspaceUsage.delete(connection)
            application.get('AgentWorkspaceStorageService').releaseUsage(usageId)
          }
          const failed = this.failedClosures.get(sessionId)
          const completedLate = failed?.delete(connection)
          this.failedClosureResumeTokens.delete(connection)
          if (failed?.size === 0) {
            this.failedClosures.delete(sessionId)
            this.publishSessionReadiness(sessionId)
          }
          if (completedLate && entry?.closing)
            queueMicrotask(() => {
              if (!entry.closing || !this.isCurrentEntry(entry) || this.currentConnection(entry) !== connection) return
              if (entry.secondaryContextId) void this.closeSecondary(entry)
              else void this.closeSession(sessionId)
            })
          this.syncRuntimeActivity()
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new AgentSessionEditError('close_failed')), closeTimeoutMs)
        })
      ])
    } catch (error) {
      const usageId = this.workspaceUsage.get(connection)
      if (usageId) application.get('AgentWorkspaceStorageService').markUsageUnconfirmed(usageId)
      // During shutdown the process is exiting and `failedClosures` would die
      // with it — but `onStop` can also run on service restart without exit.
      // Never poison the edit gate with a shutdown-budget timeout; just warn.
      if (!this.isShuttingDown) {
        const failed = this.failedClosures.get(sessionId) ?? new Set<AgentRuntimeConnection>()
        failed.add(connection)
        if (resumeToken) this.failedClosureResumeTokens.set(connection, resumeToken)
        this.failedClosures.set(sessionId, failed)
      }
      this.publishSessionReadiness(sessionId)
      logger.warn('Agent runtime connection close failed', { sessionId, error })
      if (strict) throw new AgentSessionEditError('close_failed')
    } finally {
      clearTimeout(timer)
      settled.resolve()
    }
  }
}

function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object' && 'name' in error && error.name === 'AbortError'
}

/** Trace label for a model id; local-CLI `runtime:` ids carry no provider split. */
function traceModelName(modelId: ExecutionId): string {
  const providerModelId = getProviderModelId(modelId)
  if (!providerModelId) return modelId.startsWith('runtime:') ? modelId.slice('runtime:'.length) : modelId
  return parseUniqueModelId(providerModelId).modelId
}

// Queued turns keep their submit-time author and record the model that actually runs.
function reconcileSnapshotModel(
  snapshot: MessageSnapshot | undefined,
  modelId: ExecutionId,
  modelName: string | null | undefined
): MessageSnapshot | undefined {
  if (!snapshot) return undefined
  const providerModelId = getProviderModelId(modelId)
  if (!providerModelId) return snapshot
  if (snapshot.model && createUniqueModelId(snapshot.model.provider, snapshot.model.id) === providerModelId)
    return snapshot
  const { providerId, modelId: rawModelId } = parseUniqueModelId(providerModelId)
  return { ...snapshot, model: { id: rawModelId, name: modelName ?? rawModelId, provider: providerId } }
}

function sourceSnapshotFromMessageSnapshot(snapshot: MessageSnapshot | undefined): SourceSnapshot | null {
  if (!snapshot) return null
  return {
    type: 'agent',
    id: snapshot.id,
    name: snapshot.name,
    icon: snapshot.emoji ?? null
  }
}

function normalizeAgentSdkModelAlias(value: string): string {
  return value.trim().replace(/\[1m\]$/, '')
}

function createRuntimeSeedMessages(
  userMessage: AgentSessionMessageEntity,
  assistantMessageId: string
): CherryUIMessage[] {
  return [
    {
      id: userMessage.id,
      role: 'user',
      parts: userMessage.data?.parts ?? []
    },
    {
      id: assistantMessageId,
      role: 'assistant',
      parts: []
    }
  ] as CherryUIMessage[]
}

function createSyntheticUserMessage(sessionId: string): AgentSessionMessageEntity {
  const now = new Date().toISOString()
  return {
    id: uuidv7(),
    sessionId,
    role: 'user',
    data: { parts: [] },
    status: 'success',
    searchableText: '',
    modelId: null,
    messageSnapshot: null,
    stats: null,
    createdAt: now,
    updatedAt: now
  }
}

function extractMessageText(message: AgentSessionMessageEntity): string {
  return (
    message.data?.parts
      ?.filter((part): part is { type: 'text'; text: string } => part.type === 'text' && 'text' in part)
      .map((part) => part.text)
      .join('\n') ?? ''
  )
}

function extractAttachmentPaths(message: AgentSessionMessageEntity | undefined): string[] {
  const paths: string[] = []
  for (const part of message?.data?.parts ?? []) {
    if (part.type !== 'file') continue
    const path = localFilePath(part)
    if (path) paths.push(path)
  }
  return paths
}

function runInputOutcome(inputs: readonly NativeInputState[]): NativeInputState | undefined {
  if (!inputs.length || inputs.some((input) => !input.outcome)) return undefined
  return (
    inputs.find((input) => input.outcome === 'failed' || input.outcome === 'unanswered') ??
    inputs.find((input) => input.outcome === 'aborted') ??
    inputs[0]
  )
}

function createSessionRun(
  input: Omit<
    AgentSessionRun,
    'turnId' | 'runId' | 'abortController' | 'activeToolIds' | 'controller' | 'projection'
  > & { runId?: string }
): AgentSessionRun {
  return {
    ...input,
    turnId: crypto.randomUUID(),
    runId: input.runId ?? uuidv7(),
    // oxlint-disable-next-line no-restricted-globals -- Detach per-turn model/settings metadata from the caller-owned turn input.
    messageSnapshot: input.messageSnapshot ? structuredClone(input.messageSnapshot) : undefined,
    abortController: new AbortController(),
    activeToolIds: new Set()
  }
}
