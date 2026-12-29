import type {
  DataUIPart,
  DynamicToolUIPart,
  FileUIPart,
  InferUIMessageChunk,
  ReasoningUIPart,
  TextUIPart,
  UIDataTypes,
  UIMessage,
  UIMessagePart,
  UITools
} from 'ai'
import * as z from 'zod'

import { CURRENCY, objectValues } from '@cherrystudio/provider-registry'
import { AgentSessionCostSnapshotSchema, type AgentSessionCostSnapshot } from '@shared/ai/agentSessionCost'
import type { AgentSessionDelivery } from '@shared/ai/agentSessionDelivery'
import type { AutonomousTurnOrigin } from '@shared/ai/agentSessionTurnOrigin'
import { LocalAgentTurnUsageSchema, type LocalAgentTurnUsage } from '@shared/ai/localAgentUsage'
import type { CursorPaginationResponse } from '@shared/data/api/types'
import { type ReasoningEffortOption, ReasoningEffortOptionSchema } from '@shared/types/aiSdk'

import type { MessageProvenance } from './conversationImport'
import { FileEntryIdSchema } from './file'
import { type ServiceTierSelection, ServiceTierSelectionSchema } from './model'
import type { CherryDataPartTypes } from './uiParts'

/**
 * Canonical schema for message IDs. Accepts any UUID version — v1 legacy IDs
 * are UUIDv4, v2-native IDs are UUIDv7, dedup-remapped IDs are UUIDv4.
 *
 * Note: `MessageId` is inferred as `string` at the type level — it does NOT
 * carry runtime validation. Boundary handlers (IPC, DataApi) MUST validate
 * incoming IDs with `MessageIdSchema.parse()` to reject non-UUID strings.
 */
export const MessageIdSchema = z.uuid()
export type MessageId = z.infer<typeof MessageIdSchema>

/**
 * Materialized statistics for one assistant message.
 *
 * Usage, request counts, costs, and provider performance are projections of
 * immutable `ai_usage_record` rows. Runtime timing and the durable-compaction
 * context anchor are message-owned and written by runtime persistence. Scalar
 * timing fields are historical compatibility data read only when
 * `runtimeTiming` is absent.
 */
const MessageProviderPerformanceSchema = z.strictObject({
  measuredOutputTokens: z.number().nonnegative(),
  generationDurationMs: z.number().nonnegative()
})
export type MessageProviderPerformance = z.infer<typeof MessageProviderPerformanceSchema>

const MessageRuntimeToolExecutionSpanSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.literal('tool-execution'),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1).optional(),
  startedAt: z.number(),
  completedAt: z.number().optional()
})

const MessageRuntimeApprovalWaitSpanSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.literal('approval-wait'),
  approvalId: z.string().min(1),
  toolCallId: z.string().min(1),
  toolName: z.string().min(1).optional(),
  startedAt: z.number(),
  completedAt: z.number().optional()
})

export const MessageRuntimeTimingSchema = z.strictObject({
  startedAt: z.number(),
  completedAt: z.number().optional(),
  spans: z.array(
    z.discriminatedUnion('kind', [MessageRuntimeToolExecutionSpanSchema, MessageRuntimeApprovalWaitSpanSchema])
  )
})
export type MessageRuntimeTiming = z.infer<typeof MessageRuntimeTimingSchema>
export type MessageRuntimeSpan = MessageRuntimeTiming['spans'][number]

export const MessageStatsSchema = z.strictObject({
  // ── Token usage (AI SDK v6 `LanguageModelUsage` names, minus its
  //    deprecated flat mirrors — the nested breakdowns are the only truth) ──
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  /**
   * Real end-of-turn context size: the last step's total tokens, rather than
   * the cumulative per-invocation sum. Message-owned durable-compaction anchor.
   */
  contextTokens: z.number().optional(),

  /** Input token breakdown (cache accounting). Mirrors v6 `inputTokenDetails`. */
  inputTokenDetails: z
    .strictObject({
      noCacheTokens: z.number().optional(),
      cacheReadTokens: z.number().optional(),
      cacheWriteTokens: z.number().optional()
    })
    .optional(),
  /** Output token breakdown. Mirrors v6 `outputTokenDetails`. */
  outputTokenDetails: z
    .strictObject({
      textTokens: z.number().optional(),
      reasoningTokens: z.number().optional()
    })
    .optional(),

  requestCount: z.number().int().nonnegative().optional(),
  estimatedRequestCount: z.number().int().nonnegative().optional(),
  unpricedRequestCount: z.number().int().nonnegative().optional(),
  /**
   * Total tokens recorded by earlier attempts of this row before its latest
   * in-place retry reset. The per-task token budget subtracts this baseline
   * when seeding an approval continuation so the retry starts a fresh
   * budget; billing history (all attempts) remains in the usage records.
   */
  taskTokenBudgetBaselineTokens: z.number().int().nonnegative().optional(),
  /**
   * Turn-start fold (compaction) tokens billed against the FIRST placeholder
   * of a multi-model turn, shared with this sibling placeholder. An approval
   * continuation seeds its task token budget from this row's own usage plus
   * this shared charge, which its own usage projection never contains.
   */
  taskTokenBudgetSharedPriorTokens: z.number().int().nonnegative().optional(),
  costs: z
    .array(
      z.strictObject({
        currency: z.enum(objectValues(CURRENCY)),
        amount: z.number().nonnegative(),
        providerReportedRequestCount: z.number().int().nonnegative(),
        computedRequestCount: z.number().int().nonnegative()
      })
    )
    .optional(),

  // ── Provider performance (projected from measured invocation records) ──
  providerPerformance: MessageProviderPerformanceSchema.optional(),

  // ── Message runtime timing (measured locally) ──
  runtimeTiming: MessageRuntimeTimingSchema.optional(),

  // ── Historical scalar timing compatibility (rows without runtimeTiming) ──
  timeFirstTokenMs: z.number().optional(),
  timeCompletionMs: z.number().optional(),
  timeThinkingMs: z.number().optional()
})
export type MessageStats = z.infer<typeof MessageStatsSchema>
export type MessageRuntimeStatsInput = Readonly<Pick<MessageStats, 'runtimeTiming' | 'contextTokens'>>

// ============================================================================
// Message Data
// ============================================================================

/** Cherry-specific UIMessagePart with our custom DataUIPart types baked in. */
export type CherryMessagePart = UIMessagePart<CherryDataPartTypes, UITools>

/** Request controls frozen when an assistant turn is created. */
export interface AssistantTurnOptions {
  reasoningEffort?: ReasoningEffortOption
  serviceTier?: ServiceTierSelection
  fastMode?: boolean
}

/**
 * Message data field structure — the type for the `data` column in the
 * message table. Messages are stored in AI SDK `UIMessage.parts` format.
 *
 * Accepts the generic `UIMessagePart[]` for writes — the DB stores whatever
 * parts the AI SDK produces. Readers can narrow to `CherryMessagePart[]` when
 * they need Cherry-specific data part type safety.
 */
export interface MessageData {
  importedHistory?: {
    insertedAt?: string
    source: 'deepseek'
    messageId: string
    status: string
    missingFiles?: Array<{ id: string; name: string; size: number; isImage: boolean }>
  }
  parts?: CherryMessagePart[]
  /** Explicit multi-model or per-reply selection; default for ordinary single-model turns, absent on old replies. */
  modelSelection?: 'default' | 'explicit'
  /** Main-authoritative request controls for resuming this assistant turn. */
  turnOptions?: AssistantTurnOptions
  localTurnUsage?: LocalAgentTurnUsage
  /** Main-authored cumulative native-session cost, independent of per-message usage statistics. */
  localSessionCost?: AgentSessionCostSnapshot
  /** Main-authored trusted wakeup marker for non-delivery (standing) autonomous triggers. */
  wakeupKind?: 'mcp-task' | 'mcp-events'
}

// ── Cherry-specific UI message types ────────────────────────────────

/**
 * Metadata carried on a streamed `CherryUIMessage`.
 *
 * Live cumulative token usage rides in the nested `stats` snapshot — there are
 * deliberately no flat token mirrors. This stream metadata is not the
 * persistent fact source: SQLite `MessageStats` usage/cost is rebuilt from
 * per-invocation records, while message persistence owns only message timing.
 *
 * Deep-merge invariant: the AI SDK recursively merges each
 * `message-metadata` chunk into the accumulating message. Usage writers still
 * emit a FULL cumulative `stats` snapshot every step because the object
 * represents message totals, not a per-step patch. A partial step snapshot
 * would overwrite present counters with the latest step while retaining
 * omitted buckets from earlier steps, producing a mixed and invalid total.
 */
export interface CherryUIMessageMetadata {
  importedHistory?: MessageData['importedHistory']
  // ── DB-backed tree/ownership (populated by `toUIMessage` from the branch
  //    response, or seeded locally when pushing a placeholder before the
  //    first refresh completes). Keeping these on the message itself means
  //    shared message-list consumers can read directly from `message.metadata`
  //    without a parallel `metadataMap` lookup that lags behind state.messages.
  /** `parent_id` of the persisted row; drives `askId` / tree walks. */
  parentId?: string | null
  /** Non-zero for messages that belong to a regenerate/multi-model cohort. */
  siblingsGroupId?: number
  /** `UniqueModelId` (`providerId::modelId`) the assistant was generated with. */
  modelId?: string
  /** Persisted model selection source used when regenerating this reply. */
  modelSelection?: MessageData['modelSelection']
  /** Snapshot of the producing author (assistant|agent, model nested) captured at creation. */
  messageSnapshot?: MessageSnapshot
  /** The real model a routed turn answered on; saving records it as `messageSnapshot.answeredModel`. */
  answeredModel?: ModelSnapshot
  /** Source identity for imported history; retained by display and capture projections. */
  provenance?: MessageProvenance
  /** Persistence status: mirrors the DB row's `status` column. */
  status?: MessageStatus
  /** Main-authoritative request controls frozen with the persisted assistant row. */
  turnOptions?: AssistantTurnOptions
  localTurnUsage?: LocalAgentTurnUsage
  /**
   * Whether this message is on the currently-active branch of the topic tree. Seeded `true` on
   * locally-reserved skeletons (the row being created is the active leaf). The full branch-tree
   * recompute is owned by the chat-page renderer slice.
   */
  isActiveBranch?: boolean

  /** Creation timestamp (ISO). */
  createdAt?: string
  /** Last modification timestamp (ISO). Mirrors v1 Message.updatedAt during migration. */
  updatedAt?: string

  /**
   * Total-tokens convenience mirror of `MessageStats.totalTokens`, populated by
   * the DB→UI projection so call-sites that only need the single counter can
   * skip the nested `stats` object.
   */
  totalTokens?: number
  /** Live token/timing view using the same shape as persisted `MessageStats`. */
  stats?: MessageStats
  /** Trusted cross-session sender attribution and durable delivery lifecycle. */
  delivery?: AgentSessionDelivery
  /** Trusted wakeup marker mirrored from delivery or standing-trigger user data. */
  wakeupKind?: 'mcp-task' | 'mcp-events'
  /** Why a runtime opened this assistant turn with no user message (goal round, background work). */
  turnOrigin?: AutonomousTurnOrigin
}

/** Cherry Studio's UIMessage with custom metadata and data part types. */
export type CherryUIMessage = UIMessage<CherryUIMessageMetadata, CherryDataPartTypes> & {
  /** Stable IDs parallel to parts, for live Agent projection packets. */
  partIds?: readonly string[]
  partPositions?: readonly (number | null)[]
  timeline?: { pos?: number | null; replyId?: string | null }
}

/** Cherry Studio's UIMessageChunk — inferred from CherryUIMessage. */
export type CherryUIMessageChunk = InferUIMessageChunk<CherryUIMessage>

// Re-export AI SDK part types for convenience
export type {
  DataUIPart,
  DynamicToolUIPart,
  FileUIPart,
  ReasoningUIPart,
  TextUIPart,
  UIDataTypes,
  UIMessage,
  UIMessagePart,
  UITools
}

//FIXME [v2] 注意，以下类型只是占位，接口未稳定，随时会变

// ============================================================================
// Content Reference Types
// ============================================================================

/**
 * Reference category for content references
 */
export enum ReferenceCategory {
  CITATION = 'citation',
  MENTION = 'mention'
}

/**
 * Citation source type
 */
export enum CitationType {
  WEB = 'web',
  KNOWLEDGE = 'knowledge',
  MEMORY = 'memory'
}

/**
 * Base reference structure for inline content references
 */
export interface BaseReference {
  category: ReferenceCategory
  /** Text marker in content, e.g., "[1]", "@user" */
  marker?: string
  /** Position range in content */
  range?: { start: number; end: number }
}

/**
 * Base citation reference
 */
interface BaseCitationReference extends BaseReference {
  category: ReferenceCategory.CITATION
  citationType: CitationType
}

/**
 * Web search citation reference
 * Data structure compatible with WebSearchResponse from renderer
 */
export interface WebCitationReference extends BaseCitationReference {
  citationType: CitationType.WEB
  content: {
    results?: unknown // types needs to be migrated from renderer ( newMessage.ts )
    source: unknown // types needs to be migrated from renderer ( newMessage.ts )
  }
}

/**
 * Knowledge base citation reference
 */
export interface KnowledgeCitationReference extends BaseCitationReference {
  citationType: CitationType.KNOWLEDGE

  // types needs to be migrated from renderer ( newMessage.ts )
  content: {
    id: number
    content: string
    sourceUrl: string
    type: string
    file?: unknown
    metadata?: Record<string, unknown>
  }[]
}

/**
 * Memory citation reference
 */
export interface MemoryCitationReference extends BaseCitationReference {
  citationType: CitationType.MEMORY
  // types needs to be migrated from renderer ( newMessage.ts )
  content: {
    id: string
    memory: string
    hash?: string
    createdAt?: string
    updatedAt?: string
    score?: number
    metadata?: Record<string, unknown>
  }[]
}

/**
 * Union type of all citation references
 */
export type CitationReference = WebCitationReference | KnowledgeCitationReference | MemoryCitationReference

/**
 * Mention reference for @mentions in content
 * References a Model entity
 */
export interface MentionReference extends BaseReference {
  category: ReferenceCategory.MENTION
  /** Model ID being mentioned */
  modelId: string //FIXME 未定接口，model的数据结构还未确定，先占位
  /** Display name for the mention */
  displayName?: string
}

/**
 * Union type of all content references
 */
export type ContentReference = CitationReference | MentionReference

/**
 * Type guard: check if reference is a citation
 */
export function isCitation(ref: ContentReference): ref is CitationReference {
  return ref.category === ReferenceCategory.CITATION
}

/**
 * Type guard: check if reference is a mention
 */
export function isMention(ref: ContentReference): ref is MentionReference {
  return ref.category === ReferenceCategory.MENTION
}

/**
 * Type guard: check if reference is a web citation
 */
export function isWebCitation(ref: ContentReference): ref is WebCitationReference {
  return isCitation(ref) && ref.citationType === CitationType.WEB
}

/**
 * Type guard: check if reference is a knowledge citation
 */
export function isKnowledgeCitation(ref: ContentReference): ref is KnowledgeCitationReference {
  return isCitation(ref) && ref.citationType === CitationType.KNOWLEDGE
}

/**
 * Type guard: check if reference is a memory citation
 */
export function isMemoryCitation(ref: ContentReference): ref is MemoryCitationReference {
  return isCitation(ref) && ref.citationType === CitationType.MEMORY
}

/**
 * Serialized error for storage
 */
export interface SerializedErrorData {
  name?: string
  message: string
  code?: string
  stack?: string
  cause?: unknown
}

/**
 * Runtime schema for `MessageData`. `parts` is optional on the TS interface
 * and the DB column, so the runtime check mirrors that: accept any object,
 * reject only if `parts` is present and the wrong shape. Part entry types
 * stay runtime-opaque for now; tighten with per-entry schemas in a follow-up.
 */
export const MessageDataSchema = z.custom<MessageData>((value) => {
  if (typeof value !== 'object' || value === null) return false
  const v = value as MessageData
  if (v.parts !== undefined && !Array.isArray(v.parts)) return false
  if (v.localSessionCost !== undefined && !AgentSessionCostSnapshotSchema.safeParse(v.localSessionCost).success)
    return false
  if (v.localTurnUsage !== undefined && !LocalAgentTurnUsageSchema.safeParse(v.localTurnUsage).success) return false
  if (v.wakeupKind !== undefined && v.wakeupKind !== 'mcp-task' && v.wakeupKind !== 'mcp-events') return false
  if (v.modelSelection !== undefined && v.modelSelection !== 'default' && v.modelSelection !== 'explicit') return false
  if (v.turnOptions !== undefined) {
    if (typeof v.turnOptions !== 'object' || v.turnOptions === null || Array.isArray(v.turnOptions)) return false
    if (
      v.turnOptions.reasoningEffort !== undefined &&
      !ReasoningEffortOptionSchema.safeParse(v.turnOptions.reasoningEffort).success
    ) {
      return false
    }
    if (
      v.turnOptions.serviceTier !== undefined &&
      !ServiceTierSelectionSchema.safeParse(v.turnOptions.serviceTier).success
    ) {
      return false
    }
    if (v.turnOptions.fastMode !== undefined && typeof v.turnOptions.fastMode !== 'boolean') return false
  }
  return true
})

// ============================================================================
// Snapshot Types (immutable records captured at message creation time)
// ============================================================================

/**
 * Model identity captured at message creation time.
 * Preserves model identity even if the model is later removed from provider.
 */
const ModelIdentitySnapshotSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  group: z.string().optional()
})

export const ModelSnapshotSchema = ModelIdentitySnapshotSchema
export type ModelSnapshot = z.infer<typeof ModelSnapshotSchema>

/**
 * Keeps the selected model (`model`) and records the model that answered a routed turn separately, so readers
 * choose the identity they mean instead of decoding an overloaded field.
 */
export function withAnsweredModel(snapshot: MessageSnapshot, answered: ModelSnapshot): MessageSnapshot {
  const selected = snapshot.model
  if (!selected) return snapshot
  if (selected.provider === answered.provider && selected.id === answered.id) return snapshot
  return { ...snapshot, answeredModel: answered }
}

/**
 * Per-message snapshot of the producing author (chat assistant or session agent),
 * captured at creation time so the header/export can still show it after the entity
 * is renamed or deleted. The author owns the model it ran — `model` is nested. Chat
 * vs session is already implied by the message's topic, so the kind isn't recorded
 * here (and the two are converging), keeping this a single flat author shape.
 */
export const MessageSnapshotSchema = z.strictObject({
  avatarFileId: z.lazy(() => FileEntryIdSchema).optional(),
  id: z.string(),
  name: z.string(),
  emoji: z.string().optional(),
  model: ModelSnapshotSchema.optional(),
  /** The model that answered a routed turn, when it differs from the selected `model`. */
  answeredModel: ModelSnapshotSchema.optional(),
  nativeModel: z.object({ runtime: z.string(), id: z.string().optional(), name: z.string().optional() }).optional()
})
export type MessageSnapshot = z.infer<typeof MessageSnapshotSchema>

// ============================================================================
// Message Entity Types
// ============================================================================

/**
 * Message role.
 *
 * - `user` / `assistant` / `system` — content messages.
 * - `root` — the per-topic content-less virtual root sentinel (one per topic,
 *   `parentId IS NULL`). Self-identifying so role-filtered content queries
 *   (`WHERE role = 'system'`) exclude it for free; never rendered or sent to a
 *   model. See `docs/dev/references/chat/message-tree.md`.
 */
export const MessageRoleSchema = z.enum(['user', 'assistant', 'system', 'root'])
export type MessageRole = z.infer<typeof MessageRoleSchema>

/**
 * Roles a caller may supply when creating/updating a message — content roles only.
 * The virtual-root sentinel (`role = 'root'`) is written exclusively by
 * `createRootMessageTx` / the migrator, never through the public create/update DTOs,
 * so input schemas use this to reject `'root'` at validation (a clean 422) rather than
 * letting it reach the DB and trip `message_root_parent_check`.
 */
export const ContentMessageRoleSchema = z.enum(['user', 'assistant', 'system'])
/** Roles that carry content — everything except the virtual-root sentinel. */
export type ContentMessageRole = z.infer<typeof ContentMessageRoleSchema>

/**
 * Narrow a message role to a content role for model serialization. The virtual root
 * (`role = 'root'`) is structural and never serialized — it is excluded from every
 * history/path query — so reaching here with `'root'` is a bug, not a state to map.
 */
export function toContentRole(role: MessageRole): ContentMessageRole {
  if (role === 'root') {
    throw new Error('virtual root (role=root) must not be serialized into model history')
  }
  return role
}

export const TOPIC_MESSAGE_SEARCH_ROLES = ['user', 'assistant'] as const satisfies readonly MessageRole[]
export type TopicMessageSearchRole = (typeof TOPIC_MESSAGE_SEARCH_ROLES)[number]

export const AGENT_SESSION_MESSAGE_SEARCH_ROLES = [
  'user',
  'assistant',
  'system'
] as const satisfies readonly MessageRole[]
export type AgentSessionMessageSearchRole = (typeof AGENT_SESSION_MESSAGE_SEARCH_ROLES)[number]

export function coerceSearchRole<TRole extends MessageRole>(
  role: string,
  allowedRoles: readonly TRole[]
): TRole | undefined {
  return allowedRoles.includes(role as TRole) ? (role as TRole) : undefined
}

/**
 * Message status
 * - pending: Placeholder created, streaming in progress
 * - success: Completed successfully
 * - error: Failed with error
 * - paused: User stopped generation
 */
export const MessageStatusSchema = z.enum(['pending', 'success', 'error', 'paused'])
export type MessageStatus = z.infer<typeof MessageStatusSchema>

/**
 * Complete message entity as stored in database.
 *
 * JSON blob columns (`data`, `messageSnapshot`, `stats`) are typed via
 * {@link MessageDataSchema} / {@link MessageSnapshotSchema} / {@link MessageStatsSchema}.
 */
export const MessageSchema = z.strictObject({
  /** Message ID (UUID — v4 legacy or v7 v2-native) */
  id: MessageIdSchema,
  /** Topic ID this message belongs to */
  topicId: z.string(),
  /** Parent message ID (null for root) */
  parentId: z.string().nullable(),
  /** Message role */
  role: MessageRoleSchema,
  /** Message content stored as AI SDK UIMessage.parts */
  data: MessageDataSchema,
  /** Searchable text extracted from data.parts (DB DEFAULT ''; trigger fills on insert/update) */
  searchableText: z.string(),
  /** Message status */
  status: MessageStatusSchema,
  /** Siblings group ID (0 = normal branch, >0 = multi-model response group) */
  siblingsGroupId: z.number(),
  // Assistant info is derived via topic → assistant FK chain; not stored on message.
  /** Model identifier */
  modelId: z.string().nullable().optional(),
  /** Snapshot of the producing author (assistant|agent, model nested) at creation time */
  messageSnapshot: MessageSnapshotSchema.nullable().optional(),
  /** Statistics: token usage, performance metrics */
  stats: MessageStatsSchema.nullable().optional(),
  /** Durable compaction marker: rolling summary covering the conversation up to & incl. this row. */
  compactionSummary: z.string().nullable().optional(),
  /** Creation timestamp (ISO string) */
  createdAt: z.iso.datetime(),
  /** Last update timestamp (ISO string) */
  updatedAt: z.iso.datetime()
})
export type Message = z.infer<typeof MessageSchema>

// ============================================================================
// Tree Structure Types
// ============================================================================

/**
 * Lightweight tree node for tree visualization (ReactFlow)
 * Contains only essential display info, not full message content
 */
export interface TreeNode {
  /** Message ID */
  id: string
  /** Parent message ID — the topic's virtual root for first turns, else a content message; omitted in SiblingsGroup.nodes */
  parentId: string
  /** Message role — a tree node is never the virtual root, so content roles only */
  role: ContentMessageRole
  /** Derived from the message's hidden `data-clear` part. */
  isContextBoundary?: boolean
  /** Whether this is an empty successful user leaf awaiting composer input. */
  isAwaitingInput?: boolean
  /** Content preview (first 50 characters) */
  preview: string
  /** Model identifier */
  modelId?: string | null
  /** Message status */
  status: MessageStatus
  /** Creation timestamp (ISO string) */
  createdAt: string
  /** Whether this node has children (for expand indicator) */
  hasChildren: boolean
}

/**
 * Group of sibling nodes with same parentId and siblingsGroupId
 * Used for multi-model responses in tree view
 */
export interface SiblingsGroup {
  /** Parent message ID — the virtual root for first-turn groups, else a content message */
  parentId: string
  /** Siblings group ID (non-zero) */
  siblingsGroupId: number
  /** Nodes in this group (parentId omitted to avoid redundancy) */
  nodes: Omit<TreeNode, 'parentId'>[]
}

/**
 * Off-path branches in a {@link TreeResponse} stop this many levels below their first-turn
 * message, keeping the flow canvas within what its recursive Dagre layout can handle. The
 * active path and its direct children are always returned in full.
 */
export const TREE_OFF_PATH_DEPTH_LIMIT = 1000

/**
 * Tree query response structure
 */
export interface TreeResponse {
  /** Regular nodes (siblingsGroupId = 0) */
  nodes: TreeNode[]
  /** Multi-model response groups (siblingsGroupId != 0) */
  siblingsGroups: SiblingsGroup[]
  /** Current active node ID */
  activeNodeId: string | null
  /** The topic's virtual-root id */
  rootId: string | null
}

// ============================================================================
// Branch Message Types
// ============================================================================

/**
 * Message with optional siblings group for conversation view
 * Used in GET /topics/:id/messages response
 */
export interface BranchMessage {
  /** The message itself */
  message: Message
  /** Other messages in the same siblings group (only when siblingsGroupId != 0 and includeSiblings=true) */
  siblingsGroup?: Message[]
}

/**
 * Branch messages response structure
 */
export interface BranchMessagesResponse extends CursorPaginationResponse<BranchMessage> {
  /** Current active node ID */
  activeNodeId: string | null
  /** The topic's virtual-root id */
  rootId: string | null
  /**
   * Topic's `assistantId` — embedded in the response so renderers don't
   * need a separate `/topics/:id` round-trip just to enrich each message
   * with its parent assistant's id. Always present in successful responses.
   */
  assistantId: string | null
}
