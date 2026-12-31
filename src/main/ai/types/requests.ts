import type { ProviderOptions } from '@ai-sdk/provider-utils'
import type { ChatTransport, streamText, ToolChoice, ToolSet, UIMessage } from 'ai'

import type { RecordAiInvocationInput, SourceSnapshot } from '@data/services/AiUsageRecordService'
import type { RetainedContext } from '@main/ai/messages/retainedContext'
import type { AgentRuntimeTraceContext, ProviderExchangeAttempt } from '@main/ai/observability'
import type { ReasoningSummary, ServiceTierSelection, UniqueModelId } from '@shared/data/types/model'
import type { WindowId } from '@shared/ipc/types'
import type { ReasoningEffortOption } from '@shared/types/aiSdk'

/**
 * IPC-safe per-request transport config. Every field here survives
 * Electron's structured-clone — used on preload-bridge / IPC-handler
 * signatures so renderer payloads can't smuggle in `AbortSignal`.
 */
export interface AiTransportOptions {
  /** Layered on top of provider-aware app attribution + `provider.settings.extraHeaders`; caller wins on conflict. */
  headers?: Record<string, string | undefined>
  /** Idle-chunk timeout (ms); resets per chunk. Chat execution defaults to `CHAT_STREAM_IDLE_TIMEOUT_MS` (120 min). */
  timeout?: number
  /** AI SDK transparent-retry override. Defaults to 0 (direct image requests default to the `image.retry.max_attempts` preference) — retries can duplicate stream state in tool loops. */
  maxRetries?: number
}

/** In-process-only usage correlation; never accepted on renderer IPC schemas. */
export interface InProcessUsageContext {
  agentSessionId: string
  /** Trusted runtime parent for provider spans crossing the local HTTP gateway. */
  traceContext?: AgentRuntimeTraceContext
  /** Assistant message that owns this request: a reserved steer continuation or the active turn. */
  assistantMessageId?: string
  providerExchangeAttempt?: ProviderExchangeAttempt
  /** Immutable source captured by the owning Agent turn. `null` means intentionally unavailable. */
  source: SourceSnapshot | null
  /** Native correlation can arrive after the provider finishes. Captured prices and credentials stay immutable. */
  recordInvocation?: (input: RecordAiInvocationInput) => void
}

/** Identifies which layer owns prompts, tools, and history shaping for an in-process AI request. */
export type ContextOwner = 'cherry' | 'caller'

/**
 * First-class per-request overrides for callers that have no assistant to derive
 * settings from (the API gateway). Merged at highest precedence inside
 * `buildAgentParams` — NOT applied as a post-hoc plugin mutation.
 *
 * IN-PROCESS ONLY: `tools` carries an AI SDK `ToolSet` (functions / zod schemas)
 * which is not structured-clone-safe, so `callOverrides` must never be set on the
 * renderer/IPC path — same constraint as `AbortSignal` (see `AsInProcess`).
 */
export interface CallOverrides {
  temperature?: number
  maxOutputTokens?: number
  topP?: number
  topK?: number
  stopSequences?: string[]
  presencePenalty?: number
  frequencyPenalty?: number
  seed?: number
  output?: Parameters<typeof streamText>[0]['output']
  activeTools?: string[]
  /** Client tool definitions WITHOUT `execute` — the model emits the call and the gateway forwards it. */
  tools?: ToolSet
  toolChoice?: ToolChoice<ToolSet>
  providerOptions?: ProviderOptions
}

/**
 * The conversation a chat request belongs to. Supplied by the caller — the only
 * party that knows its unit of work (a topic, an agent session, one probe).
 */
export interface ConversationRef {
  /** One-off probe with no subsequent turns to reuse a connection. */
  singleShot?: boolean
  id: string
  /** Latest chat clear boundary, independent of the provider selected for each attempt. */
  clearContextMarkerId?: string
  /** The stream manager's topic key (a chat topic, or a prompt stream's own id); absent for probes. */
  topicId?: string
}

/** Transport-level request every modality shares: which model, which credential, how to send. */
export interface AiRequest {
  /** "providerId::modelId" */
  uniqueModelId?: UniqueModelId
  /** Usage attribution and, when `uniqueModelId` is absent, the model to fall back to. */
  assistantId?: string
  /** Selected API key override, currently used by provider health checks. */
  apiKeyOverride?: string
  requestOptions?: AiTransportOptions
}

/** Text generation (streaming or not): a conversation plus everything that shapes a turn. */
export interface AiChatRequest extends AiRequest {
  conversation: ConversationRef
  mcpToolIds?: string[]
  /** A utility task (naming, translation, diagnosis, prompt helpers) rather than a conversation turn. */
  utilityTask?: boolean
  /** Main-only identity from the verified plugin manifest for privacy audit records. */
  pluginSource?: { id: string; name?: string }
  /** Canonical per-turn reasoning selection captured when the message was submitted. */
  reasoningEffort?: ReasoningEffortOption
  /** Canonical provider request tier captured when the message was submitted. */
  serviceTier?: ServiceTierSelection
  /** Whether the turn requests the provider-model pair's Fast transport. */
  fastMode?: boolean
  /** The window shows this reply but cannot send another message, so inline UI is not offered. */
  oneShot?: boolean
  /**
   * Knowledge bases selected for this turn. Scope is resolved by `resolveKnowledgeBaseScope`: when
   * the assistant has its own bound bases they are a ceiling — these ids may narrow that binding but
   * never widen it, and are ignored entirely when none of them falls inside it. Only when the
   * assistant has no binding does this selection define the scope on its own.
   */
  knowledgeBaseIds?: string[]
  /**
   * Main-internal context ownership. Omitted means Cherry-managed; caller-owned
   * requests supply their own prompts/tools and use a single model invocation
   * without Cherry's history shaping, tool execution, repair, or retries.
   * This field is intentionally absent from renderer IPC schemas.
   */
  contextOwner?: ContextOwner
  /** Gateway-backed Claude Code supplies replay provenance while retaining history ownership. */
  replayProviderState?: boolean
  /** Trusted desktop gateway caller opting into model request repair. */
  repairRejectedRequest?: boolean
  /** Trusted caller-owned request opting into API-key failover and configured fallback models. */
  allowCallerFallbacks?: boolean
  /** Per-request overrides (in-process only; assistant-less callers like the API gateway). */
  callOverrides?: CallOverrides
  /** In-process caller identity used only for targeted embedded MCP authorization. */
  interactionWindowId?: WindowId
  /** In-process safety switch for MCP sampling; prevents tool recursion. */
  disableTools?: boolean
}

/**
 * Provider-scoped request without a model (ai.provider.model.list). Falls back to
 * the assistant's bound model's provider when only `assistantId` is given.
 * `throwOnError` surfaces upstream failures (used by model-sync UX).
 */
export interface ListModelsRequest {
  providerId?: string
  assistantId?: string
  throwOnError?: boolean
}

export type ChatTrigger = Parameters<ChatTransport<UIMessage>['sendMessages']>[0]['trigger']

export type AgentSessionStreamRuntime = { kind: 'agent-session'; sessionId: string; turnId: string }

export type EphemeralPiDurableStreamRuntime = {
  kind: 'ephemeral-pi-durable'
  instructions?: string
  effectiveLanguage?: string | null
  temperature?: number
  topP?: number
  maxOutputTokens?: number
  reasoningSummary?: ReasoningSummary
}

/** Main-internal streaming chat request with a required stream topic. */
export interface AiStreamRequest extends AiChatRequest {
  conversation: ConversationRef & { topicId: string }
  trigger: ChatTrigger
  messageId?: string
  messages?: UIMessage[]
  /**
   * Context that must survive durable compaction (attachment allow-list,
   * persisted-output blob paths), computed from the RAW message path before
   * folding removes it from `messages`. Main-internal (the renderer sends the
   * smaller AiStreamOpenRequest, so this never crosses IPC). Absent →
   * consumers fall back to scanning `messages`.
   */
  retainedContext?: RetainedContext
  runtime?: AgentSessionStreamRuntime | EphemeralPiDurableStreamRuntime
  /**
   * Attribution for callers with no assistant to derive it from. Neutral on purpose:
   * `usageContext` identifies a trusted agent turn; reusing it for source
   * attribution would misclassify a mini app's call as an agent turn.
   */
  source?: SourceSnapshot | null
}
