import type { RelayEndpoint } from '@cherrystudio/remote-protocol'
import type { AgentSessionFollowupQueue } from '@shared/ai/agentSessionFollowups'
import type { AgentSessionGoal } from '@shared/ai/agentSessionGoal'
import type { AgentSessionRuntimeControls } from '@shared/ai/agentSessionRuntimeControls'
import type { ComposerFollowupAcceptance, ComposerFollowupQueueSnapshot } from '@shared/ai/composerFollowups'
import type { InterpretationTranscriptResult } from '@shared/ai/interpretation'
import type { LocalAgentPreset, LocalAgentSessionOverrides } from '@shared/ai/localAgent'
import type {
  AiUsageRecordListSortBy,
  AiUsageRecordScope,
  AiUsageRecordSortOrder
} from '@shared/data/api/schemas/aiUsageRecords'
import type { JobProgress, JobSnapshot } from '@shared/data/api/schemas/jobs'
import type { LocalModelStatusSnapshots } from '@shared/data/presets/localModel'
import type { ChannelStatus } from '@shared/data/types/channel'
import type { FileProcessingTask } from '@shared/data/types/fileProcessing'
import type { MiniAppRegion, TransientMiniApp } from '@shared/data/types/miniApp'
import type { Currency } from '@shared/data/types/model'
import type { CherryCloudPlanModel } from '@shared/ipc/schemas/cherryCloud'
import type { AutoBackupEvent, AutoBackupType } from '@shared/types/backup'
import type { BinaryToolSnapshot } from '@shared/types/binary'
import type { AbsoluteFilePath } from '@shared/types/file'
import type { CodeBuddyWebUiStatus, ManagedToolStatusState } from '@shared/types/managedTool'
import type { SelectionAgentCapsule } from '@shared/types/selection'
import type { MarketplaceSkillMember, SkillSubscriptionSnapshot } from '@shared/types/skillMarketplace'
import type { StorageHealth } from '@shared/types/storageMonitor'
import type { TerminalResourceView } from '@shared/types/terminal'

import type { TopicStatusSnapshotEntry } from '../../ai/transport'
import type * as CacheValueTypes from './cacheValueTypes'

export type RemoteIdentityFailure = { status: 'retry' } | { status: 'reset'; revision: string; devices: number }

export type RemoteRelayState =
  | { status: 'connected'; endpoint: RelayEndpoint }
  | {
      status: 'disabled' | 'connecting' | 'unavailable' | 'sign_in_required' | 'entitlement_required'
      endpoint?: never
    }

/**
 * Cache Schema Definitions
 *
 * ## Key Naming Convention
 *
 * All cache keys (fixed and template) MUST follow the format: `namespace.sub.key_name`
 *
 * Rules:
 * - At least 2 segments separated by dots (.)
 * - Each segment uses lowercase letters, numbers, and underscores only
 * - Pattern: /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/
 * - Template placeholders `${xxx}` are treated as literal string segments
 *
 * Examples:
 * - 'app.path.resources' (valid)
 * - 'chat.multi_select_mode' (valid)
 * - 'scroll.position.${topicId}' (valid template key)
 * - 'userAvatar' (invalid - missing dot separator)
 * - 'App.user' (invalid - uppercase not allowed)
 * - 'scroll.position:${id}' (invalid - colon not allowed)
 *
 * ## Template Key Support
 *
 * Template keys allow type-safe dynamic keys using template literal syntax.
 * Define in schema with `${variable}` placeholder, use with actual values.
 * Template keys follow the same dot-separated pattern as fixed keys.
 *
 * Examples:
 * - Schema: `'scroll.position.${topicId}': number`
 * - Usage: `useCache('scroll.position.topic123')` -> infers `number` type
 *
 * Multiple placeholders are supported:
 * - Schema: `'entity.cache.${type}_${id}': CacheData`
 * - Usage: `useCache('entity.cache.user_456')` -> infers `CacheData` type
 *
 * This convention is enforced by ESLint rule: data-schema-key/valid-key
 */

// ============================================================================
// Template Key Type Utilities
// ============================================================================

/**
 * Detects whether a key string contains template placeholder syntax.
 *
 * Template keys use `${variable}` syntax to define dynamic segments.
 * This type returns `true` if the key contains at least one `${...}` placeholder.
 *
 * @template K - The key string to check
 * @returns `true` if K contains `${...}`, `false` otherwise
 *
 * @example
 * ```typescript
 * type Test1 = IsTemplateKey<'scroll.position.${id}'>     // true
 * type Test2 = IsTemplateKey<'entity.cache.${a}_${b}'>    // true
 * type Test3 = IsTemplateKey<'app.path.resources'>           // false
 * ```
 */
export type IsTemplateKey<K extends string> = K extends `${string}\${${string}}${string}` ? true : false

/**
 * Expands a template key pattern into a matching literal type.
 *
 * Replaces each `${variable}` placeholder with `string`, allowing
 * TypeScript to match concrete keys against the template pattern.
 * Recursively processes multiple placeholders.
 *
 * @template T - The template key pattern to expand
 * @returns A template literal type that matches all valid concrete keys
 *
 * @example
 * ```typescript
 * type Test1 = ExpandTemplateKey<'scroll.position.${id}'>
 * // Result: `scroll.position.${string}` (matches 'scroll.position.123', etc.)
 *
 * type Test2 = ExpandTemplateKey<'entity.cache.${type}_${id}'>
 * // Result: `entity.cache.${string}_${string}` (matches 'entity.cache.user_123', etc.)
 *
 * type Test3 = ExpandTemplateKey<'app.path.resources'>
 * // Result: 'app.path.resources' (unchanged for non-template keys)
 * ```
 */
export type ExpandTemplateKey<T extends string> = T extends `${infer Prefix}\${${string}}${infer Suffix}`
  ? `${Prefix}${string}${ExpandTemplateKey<Suffix>}`
  : T

/**
 * Processes a cache key, expanding template patterns if present.
 *
 * For template keys (containing `${...}`), returns the expanded pattern.
 * For fixed keys, returns the key unchanged.
 *
 * @template K - The key to process
 * @returns The processed key type (expanded if template, unchanged if fixed)
 *
 * @example
 * ```typescript
 * type Test1 = ProcessKey<'scroll.position.${id}'>  // `scroll.position.${string}`
 * type Test2 = ProcessKey<'app.path.resources'>        // 'app.path.resources'
 * ```
 */
export type ProcessKey<K extends string> = IsTemplateKey<K> extends true ? ExpandTemplateKey<K> : K

/**
 * Use cache schema for renderer hook
 */

export type UseCacheSchema = {
  // App state
  'app.dist.update_state': Pick<CacheValueTypes.CacheAppUpdateState, 'ignore' | 'manualCheck'>

  'app.path.resources': string

  // Chat context
  'chat.multi_select_mode': boolean
  'chat.selected_message_ids': string[]
  'chat.web_search.searching': boolean
  // Per-topic composer draft. Renderer memory only; app restart discards it.
  'chat.composer_draft.${topicId}': CacheValueTypes.CacheChatComposerDraft
  // Unsent field values of a render_ui call, keyed by message and tool call. Renderer memory only; restart discards them.
  'chat.gen_ui.draft.${messageId}.${toolCallId}': Record<string, unknown> | null
  // Message-list scroll position memory, keyed per topic / agent session.
  // `null` = follow the latest message (at bottom or never scrolled).
  'chat.scroll_anchor.${topicId}': CacheValueTypes.ChatScrollAnchor | null
  'agent.resource_tabs.${sessionId}': {
    order: string[]
    fileBrowserOpen: boolean
    terminals: { id: string; title: string; generation?: string }[]
    closeIntents: Pick<TerminalResourceView, 'id' | 'host'>[]
    hiddenTerminalIds: string[]
    selectedTerminalId: string | null
  }
  // Per-session workbench maximized presentation state. Renderer memory only; app restart discards it.
  'agent.workbench.maximized.${sessionId}': CacheValueTypes.AgentWorkbenchSessionMaximizedState | null
  // Detached Chat/Agent windows keep pane state within their renderer process. These values are
  // seeded from the matching persisted preference but never sync back to the main window.
  'ui.window.chat.sidebar.width': number
  'ui.window.chat.browser_pane.width': number | null
  'ui.window.chat.artifact_pane.width': number
  'ui.window.chat.resource_pane.width': number
  'ui.window.chat.profile_pane.width': number
  'ui.window.chat.narrow_width': number
  'ui.window.chat.right_pane_open_override': boolean | null
  'ui.window.agent.right_pane_open_override': boolean | null
  'ui.window.agent.workbench.right_width_custom': boolean
  'ui.window.agent.workbench.bottom_height': number | null

  // Detached Chat/Agent windows keep list-group expansion within their renderer process. These
  // values are seeded from the matching persisted preference but never sync back to the main window.
  'ui.window.chat.topic.expansion.time': string[]
  'ui.window.chat.topic.expansion.assistant': string[] | null
  'ui.window.agent.session.expansion.time': string[]
  'ui.window.agent.session.expansion.agent': string[] | null
  'ui.window.agent.session.expansion.workdir': string[] | null
  'ui.window.agent.session.expansion.status': string[] | null

  // Knowledge recall test query history (session-only)
  'knowledge.recall.search_queries': Record<string, string[]>

  // Notes page state
  'notes.active_file_path': AbsoluteFilePath | undefined

  // MiniApp management
  'mini_app.detected_region': MiniAppRegion | null
  'mini_app.split': { appId: string | null } | null

  // Topic management
  'topic.renaming': string[]
  'topic.newly_renamed': string[]

  // Agent management
  'agent.session.waiting_id_map': Record<string, boolean>
  'local_agent.versions': Record<
    string,
    { path: string; current?: string; latest?: string; canUpgrade: boolean; upgradeHint?: string }
  >
  'code_cli.versions': Record<string, { snapshot?: BinaryToolSnapshot; latest?: string }>
  'agent.prompt_suggestion.${sessionId}': { turnKey: string; text: string } | null
  // Per-session composer draft. Renderer memory only; app restart discards it.
  'agent.composer_draft.${sessionId}': CacheValueTypes.CacheAgentComposerDraft
  // Unsubmitted AskUserQuestion answers. Renderer memory only; cleared on submit/dismiss.
  'agent.ask_user_question_draft.${approvalId}': CacheValueTypes.CacheAskUserQuestionDraft

  // Translate page state management
  /** Input text */
  'translate.input': string
  /** Output text */
  'translate.output': string
  /** Whether detecting source language or not */
  'translate.detecting': boolean
  /** Whether translating input text */
  'translate.translating': CacheValueTypes.TranslatingState

  // Painting in-flight generation state, keyed by paintingId. Survives page
  // navigation so the spinner reappears when the user returns mid-run.
  'painting.generation.${paintingId}': CacheValueTypes.CachePaintingGenerationState | null
  // Per-tab draft that was never generated. Renderer memory only; app restart discards it.
  'painting.draft.${tabId}': CacheValueTypes.CachePaintingDraft | null

  // Template key examples (for testing and demonstration)
  'scroll.position.${topicId}': number
  'entity.cache.${type}_${id}': { loaded: boolean; data: unknown }

  // ============================================================================
  // Message Streaming Cache (Temporary)
  // ============================================================================
  // TODO [v2]: Replace `any` with proper types after newMessage.ts types are
  // migrated to src/shared/data/types/message.ts
  // Current types:
  // - StreamingTask: defined locally in StreamingService.ts
  // - Message: src/renderer/types/newMessage.ts (renderer format, not shared/Message)
  // - MessageBlock: src/renderer/types/newMessage.ts
  'message.streaming.task.${messageId}': any // StreamingTask
  'message.streaming.topic_tasks.${topicId}': string[]
  'message.streaming.content.${messageId}': any // Message (renderer format)
  'message.streaming.block.${blockId}': any // MessageBlock
  'message.streaming.siblings_counter.${topicId}': number
  'message.streaming.chat_session.${topicId}': any // { chat: Chat<CherryUIMessage> } (renderer memory-only)
  'message.ui.${messageId}': {
    foldSelected?: boolean
    foldSelectedBranchId?: string | null
    multiModelMessageStyle?: string
    useful?: boolean
    disclosures?: Record<string, boolean>
  }
}

export const DefaultUseCache: UseCacheSchema = {
  // App state
  'app.dist.update_state': {
    ignore: false,
    manualCheck: false
  },
  'app.path.resources': '',
  // Chat context
  'chat.multi_select_mode': false,
  'chat.selected_message_ids': [],
  'chat.web_search.searching': false,
  'chat.composer_draft.${topicId}': {
    text: '',
    tokens: [],
    files: [],
    knowledgeBaseIds: [],
    mentionedModelIds: [],
    modelMultiSelectMode: false
  },
  'chat.gen_ui.draft.${messageId}.${toolCallId}': null,
  'chat.scroll_anchor.${topicId}': null,
  'agent.resource_tabs.${sessionId}': {
    order: [],
    fileBrowserOpen: false,
    terminals: [],
    closeIntents: [],
    hiddenTerminalIds: [],
    selectedTerminalId: null
  },
  'agent.workbench.maximized.${sessionId}': null,
  'ui.window.chat.sidebar.width': 275,
  'ui.window.chat.browser_pane.width': null,
  'ui.window.chat.artifact_pane.width': 460,
  'ui.window.chat.resource_pane.width': 275,
  'ui.window.chat.profile_pane.width': 360,
  'ui.window.chat.narrow_width': 800,
  'ui.window.chat.right_pane_open_override': null,
  'ui.window.agent.right_pane_open_override': null,
  'ui.window.agent.workbench.right_width_custom': false,
  'ui.window.agent.workbench.bottom_height': null,
  'ui.window.chat.topic.expansion.time': [],
  'ui.window.chat.topic.expansion.assistant': null,
  'ui.window.agent.session.expansion.time': [],
  'ui.window.agent.session.expansion.agent': null,
  'ui.window.agent.session.expansion.workdir': null,
  'ui.window.agent.session.expansion.status': null,
  'knowledge.recall.search_queries': {},
  'notes.active_file_path': undefined,

  // MiniApp management
  'mini_app.detected_region': null,
  'mini_app.split': null,

  // Topic management
  'topic.renaming': [],
  'topic.newly_renamed': [],

  // Agent management
  'agent.session.waiting_id_map': {},
  'local_agent.versions': {},
  'code_cli.versions': {},
  'agent.prompt_suggestion.${sessionId}': null,
  'agent.composer_draft.${sessionId}': {
    text: '',
    tokens: [],
    files: [],
    knowledgeBaseIds: [],
    workspaceKey: '',
    agentId: ''
  },
  'agent.ask_user_question_draft.${approvalId}': {
    selectedAnswers: {},
    customAnswers: {},
    currentIndex: 0
  },

  // Translate page state management
  'translate.input': '',
  'translate.output': '',
  'translate.detecting': false,
  'translate.translating': {
    isTranslating: false,
    abortKey: null
  },

  'painting.generation.${paintingId}': null,
  'painting.draft.${tabId}': null,

  // Template key examples (for testing and demonstration)
  'scroll.position.${topicId}': 0,
  'entity.cache.${type}_${id}': { loaded: false, data: null },

  // Message Streaming Cache
  'message.streaming.task.${messageId}': null,
  'message.streaming.topic_tasks.${topicId}': [],
  'message.streaming.content.${messageId}': null,
  'message.streaming.block.${blockId}': null,
  'message.streaming.siblings_counter.${topicId}': 0,
  'message.streaming.chat_session.${topicId}': null,
  'message.ui.${messageId}': {}
}

/**
 * Use shared cache schema for renderer hook
 */
export type SharedCacheSchema = {
  'app.dist.update_status': Omit<CacheValueTypes.CacheAppUpdateState, 'ignore' | 'manualCheck'>
  'chat.web_search.active_searches': CacheValueTypes.CacheActiveSearches
  'mcp.tools.${serverId}': CacheValueTypes.CacheMcpTool[]
  'mcp.status.${serverId}': CacheValueTypes.McpRuntimeStatus
  'doctor.state.${scope}': CacheValueTypes.CacheDoctorState
  'doctor.agent.${scope}': CacheValueTypes.CacheDoctorAgentState
  'network.online': boolean
  // Whether the transcript of the last interpretation session could be stored; null until one was tried.
  'interpretation.transcript.result': InterpretationTranscriptResult | null
  // Runtime-only opt-out shared across windows; resets when the app exits.
  'agent.model_switch_confirmation.skipped': boolean
  'agent.session.compaction.${sessionId}': CacheValueTypes.CacheAgentSessionCompactionState
  'agent.session.runtime_controls.${sessionId}': AgentSessionRuntimeControls | null
  'agent.session.goal.${sessionId}': AgentSessionGoal | null
  'agent.session.stream_topic.${sessionId}': string | null
  'agent.session.followups.${topicId}': AgentSessionFollowupQueue
  'agent.session.readiness.${sessionId}': CacheValueTypes.CacheAgentSessionReadiness
  'agent.session.api_retry.${sessionId}': CacheValueTypes.CacheAgentSessionApiRetryState
  'agent.session.local_model.${sessionId}': { requestId: string; percent?: number } | null
  'agent.session.cost.${sessionId}': CacheValueTypes.CacheAgentSessionCost
  'agent.session.context_usage.${sessionId}': CacheValueTypes.CacheAgentSessionContextUsage
  'agent.session.slash_commands.${sessionId}': CacheValueTypes.CacheAgentSessionSlashCommands
  'agent.session.background_tasks.${sessionId}': CacheValueTypes.CacheAgentSessionBackgroundTasks
  'agent.session.task_events.${sessionId}': CacheValueTypes.CacheAgentSessionTaskEvents
  'agent.session.turn_origin.${sessionId}.${messageId}': CacheValueTypes.CacheAgentSessionTurnOrigin
  'message.context.compacting.${messageId}': boolean
  'topic.stream.statuses.${topicId}': TopicStatusSnapshotEntry | null
  'composer.followups.${topicId}': ComposerFollowupQueueSnapshot
  'composer.followup_acceptance.${itemId}': ComposerFollowupAcceptance | null
  'topic.stream.last_seen_completion.${topicId}': number | null
  'feature.openclaw.gateway_owned': boolean
  'feature.openclaw.gateway_status': CacheValueTypes.OpenClawGatewayStatus
  'feature.deepseek_harness.status': ManagedToolStatusState
  'feature.local_agent.web_ui.status': Record<string, ManagedToolStatusState>
  'feature.local_agent.installing': Partial<Record<LocalAgentPreset['id'], { targetVersion?: string }>>
  'feature.codebuddy.web_ui.status': CodeBuddyWebUiStatus
  'feature.hermes_dashboard.status': ManagedToolStatusState
  // API gateway  runtime running state.
  'feature.api_gateway.running': boolean
  'feature.api_gateway.endpoint': { host: string; port: number } | null
  'feature.remote_access.identity_failure': RemoteIdentityFailure | null
  'feature.remote_access.discovery_status': 'inactive' | 'starting' | 'available' | 'unavailable'
  'feature.remote_access.relay_status': RemoteRelayState
  'feature.api_gateway.lan_running': boolean
  // Main-owned, session-only local model status and download progress.
  'local_model.statuses': LocalModelStatusSnapshots
  'local_model.diarization_circuit_open': boolean
  // Refresh open model lists after a Provider Registry update.
  'local_model.registry_revision': number
  // Main-owned capsule stack of collapsed selection agent windows on one display, nearest the corner first.
  'selection.agent_capsules.${displayId}': SelectionAgentCapsule[]
  'feature.binary.latest_versions': Record<string, string>
  // API key rotation state (cross-window, tracks last used key per provider)
  'web_search.provider.last_used_key.${providerId}': string
  'ocr.provider.last_used_key.${providerId}': string
  // Job system: state snapshot + progress, broadcast main → all windows. TTL 60s
  // (JobManager sets ttl when calling setShared, so cache miss after a job
  // terminates is acceptable — useJob falls back to dataApi.get).
  // Value is nullable: template default is `null`, replaced by JobSnapshot when
  // a concrete job exists. Renderer treats null as cache miss.
  'jobs.state.${jobId}': JobSnapshot | null
  'jobs.progress.${jobId}': JobProgress
  // Embedding batch progress for a knowledge item, main → all windows. Purely
  // in-memory: created by the index-documents job only when it actually embeds
  // chunks (subscribers read-only via useSharedCacheValue), kept TTL-free while
  // active, then left to linger under a short TTL after the job exits so the
  // polled item status can reach its terminal state before the value vanishes.
  'knowledge.item.embedding_progress.${itemId}': number | null
  // A mini app opened via `openSmartMiniApp` (OpenClaw's dashboard, the S3 help page,
  // the release notes) has no database row, so `/app/mini-app/<id>` is unresolvable
  // through DataApi. Publishing the descriptor here — not into the keep-alive list,
  // which doubles as the per-window WebView LRU — makes it readable by every window
  // and outlives any single window's eviction, so detaching such a tab and attaching
  // it back both keep resolving. Memory-only: the URL can hold a session secret (the
  // OpenClaw dashboard embeds the gateway auth token) and must not reach disk.
  // Nothing evicts an entry — that is the point, and it costs a handful of rows per
  // session. Null is the cache miss (see the `jobs.state` precedent above).
  'mini_app.transient_descriptor.${appId}': TransientMiniApp | null
  // Apps that want the user's attention, and why (a host-added permission, or an update).
  // Main-owned runtime state, shared with every renderer window.
  'mini_app.attention': CacheValueTypes.CacheMiniAppAttention[]
  'channel.status.${channelId}': ChannelStatus | null
  'storage.health': StorageHealth
  'backup.auto_sync.state.${type}': AutoBackupEvent | null
  // Directory copy progress for a knowledge item, main -> all windows. Like
  // embedding progress, the prepare job owns this runtime-only value.
  'knowledge.item.directory_copy_progress.${itemId}': number | null
  // Last blocked directory rebuild, owned by main and cleared when a new rebuild is accepted.
  'knowledge.item.reindex_blocked.${itemId}': string | null
  // File-processing progress for a knowledge item, main -> all windows. KnowledgeService
  // mirrors the progress of the task the item waits on here when it changes, so the row can
  // show a percentage during the 'processing' wait; absence means the conversion has not started.
  'knowledge.item.file_processing_progress.${itemId}': number | null
  // A file-processing task's latest state, main -> all windows. FileProcessingService rewrites it on
  // every change and lets only a terminal state expire; after that, ask `file_processing.get_task`.
  'file_processing.task.${taskId}': FileProcessingTask | null
  // Per-session Agent Workbench tab layout synced across windows and mirrored into MainPersistCache.
  'agent.workbench.tab_groups.${sessionId}': CacheValueTypes.AgentWorkbenchSessionTabGroups | null
  // Per-key disposable cross-window memory cache partitioned by hex-encoded pluginId and entryKey.
  'plugin.ui_shared_cache.${pluginId}.${entryKey}': unknown
}

export const DefaultSharedCache: SharedCacheSchema = {
  'app.dist.update_status': {
    lastErrorKey: null,
    info: null,
    checking: false,
    downloading: false,
    downloaded: false,
    downloadProgress: 0,
    available: false
  },
  'chat.web_search.active_searches': {},
  'mcp.tools.${serverId}': [],
  'mcp.status.${serverId}': { state: 'disabled', lastCheckedAt: 0 },
  'doctor.state.${scope}': { status: 'idle' },
  'doctor.agent.${scope}': { status: 'idle' },
  'network.online': true,
  'interpretation.transcript.result': null,
  'agent.model_switch_confirmation.skipped': false,
  'agent.session.compaction.${sessionId}': null,
  'agent.session.runtime_controls.${sessionId}': null,
  'agent.session.goal.${sessionId}': null,
  'agent.session.stream_topic.${sessionId}': null,
  'agent.session.followups.${topicId}': { items: [], paused: false },
  'agent.session.readiness.${sessionId}': { busy: false },
  'agent.session.api_retry.${sessionId}': null,
  'agent.session.local_model.${sessionId}': null,
  'agent.session.cost.${sessionId}': null,
  'agent.session.context_usage.${sessionId}': null,
  'agent.session.slash_commands.${sessionId}': null,
  'agent.session.background_tasks.${sessionId}': [],
  'agent.session.task_events.${sessionId}': {},
  'agent.session.turn_origin.${sessionId}.${messageId}': null,
  'message.context.compacting.${messageId}': false,
  'topic.stream.statuses.${topicId}': null,
  'composer.followups.${topicId}': { items: [], paused: false },
  'composer.followup_acceptance.${itemId}': null,
  'topic.stream.last_seen_completion.${topicId}': null,
  'feature.openclaw.gateway_owned': false,
  'feature.openclaw.gateway_status': 'stopped',
  'feature.deepseek_harness.status': { status: 'stopped' },
  'feature.local_agent.web_ui.status': {},
  'feature.local_agent.installing': {},
  'feature.codebuddy.web_ui.status': { status: 'stopped', owned: false },
  'feature.hermes_dashboard.status': { status: 'stopped' },
  'feature.api_gateway.running': false,
  'feature.api_gateway.endpoint': null,
  'feature.remote_access.identity_failure': null,
  'feature.remote_access.discovery_status': 'inactive',
  'feature.remote_access.relay_status': { status: 'disabled' },
  'feature.api_gateway.lan_running': false,
  'local_model.statuses': {},
  'local_model.diarization_circuit_open': false,
  'local_model.registry_revision': 0,
  'selection.agent_capsules.${displayId}': [],
  'feature.binary.latest_versions': {},
  'web_search.provider.last_used_key.${providerId}': '',
  'ocr.provider.last_used_key.${providerId}': '',
  // Template defaults are placeholders never consumed at runtime — concrete
  // keys are populated by JobManager when actual jobs exist.
  'jobs.state.${jobId}': null,
  'jobs.progress.${jobId}': { progress: 0 },
  'knowledge.item.embedding_progress.${itemId}': null,
  'mini_app.transient_descriptor.${appId}': null,
  'mini_app.attention': [],
  'channel.status.${channelId}': null,
  'storage.health': { level: 'ok', freeBytes: 0, totalBytes: 0, checkedAt: 0 },
  'backup.auto_sync.state.${type}': null,
  'knowledge.item.directory_copy_progress.${itemId}': null,
  'knowledge.item.reindex_blocked.${itemId}': null,
  'knowledge.item.file_processing_progress.${itemId}': null,
  'file_processing.task.${taskId}': null,
  'agent.workbench.tab_groups.${sessionId}': null,
  'plugin.ui_shared_cache.${pluginId}.${entryKey}': undefined
}

/**
 * Persist cache schema defining allowed keys and their value types
 * This ensures type safety and prevents key conflicts
 */
export type RendererPersistCacheSchema = {
  'local_agent.model_catalogs': Record<string, CacheValueTypes.LocalAgentModelCacheEntry>
  'ui.model_selector.presentation': 'popover' | 'dialog'
  'ui.model_selector.cherryai_pinned': boolean
  'ui.browser.import_prompt_hidden': boolean
  // Set by the composer's "don't ask again" when another surface replaces a non-empty draft.
  'ui.composer.prefill_confirm_hidden': boolean
  'ui.browser.last_urls': Record<string, string>
  'ui.tab.pinned_tabs': CacheValueTypes.Tab[]
  // Open (unpinned) tabs and the active tab id, persisted so the tab session is restored on
  // restart. Main window only — written from TabsContext, gated on includePinnedTabs.
  'ui.tab.normal_tabs': CacheValueTypes.Tab[]
  'ui.tab.active_tab_id': string
  'ui.global_search.recent_items': CacheValueTypes.GlobalSearchRecentEntry[]
  'ui.sidebar.docked_tabs': CacheValueTypes.Tab[]
  'ui.sidebar.width': number
  'ui.sidebar.last_visible_width': number
  'ui.chat.sidebar.width': number
  'ui.chat.artifact_pane.width': number
  // A null browser width uses the current shell width until the user resizes the pane.
  'ui.chat.browser_pane.width': number | null
  // Right-pane width for the topic/session list tab. Separate from the artifact pane's key so a
  // width dragged for an artifact never widens the list (and vice versa).
  'ui.chat.resource_pane.width': number
  // Right-pane width for the Assistant / Agent profile; its own key so the other panes keep theirs.
  'ui.chat.profile_pane.width': number
  'ui.chat.narrow_width': number
  // Generated Agent suggestions / Assistant opening questions, regenerated when the identity hash changes.
  'ui.chat.profile_pane.starters': CacheValueTypes.ProfileStartersCache
  // Assistant / Agent IDs whose suggestions or opening questions the user hid.
  'ui.chat.profile_pane.hidden_starters': string[]
  // Recent composer inputs shared by chat and agent surfaces (MRU order, capped by the consumer)
  'ui.composer.input_history': string[]
  'ui.chat.last_used_assistant_id': string | null
  'ui.chat.last_used_topic_id': string | null
  // Per-surface classic-layout right-pane override. Null delegates to the page's position-derived
  // default; booleans preserve an explicit user choice across page re-entry.
  'ui.chat.right_pane_open_override': boolean | null
  // Classic assistant rail group collapse, kept separate from topic display-mode groups.
  'ui.assistant.entity_rail.expansion': string[]
  // Sidebar section/group collapse — one fixed key per display mode so toggling a group in one
  // mode never re-writes the others (avoids the whole-blob cross-mode/cross-window clobber).
  // Stores the flat list of collapsed section/group ids; empty = everything expanded.
  // Null means no user preference has been written yet, so the view may apply its default.
  'ui.topic.expansion.time': string[]
  'ui.topic.expansion.assistant': string[] | null
  'ui.agent.last_used_session_id': string | null
  'ui.agent.last_used_agent_id': string | null
  // Kept separate so the assistant and agent surfaces don't bleed into each other.
  'ui.agent.right_pane_open_override': boolean | null
  'ui.agent.workbench.right_width_custom': boolean
  'ui.agent.workbench.bottom_height': number | null
  'ui.agent.details.open': boolean
  'ui.agent.session.expansion.time': string[]
  'ui.agent.session.expansion.agent': string[] | null
  'ui.agent.session.expansion.workdir': string[] | null
  'ui.agent.session.expansion.status': string[] | null
  // Workspace paths whose file tree is unpinned in a wide Agent file pane; absent means pinned.
  'ui.agent.file_pane.unpinned_tree_workspaces': string[]
  // File tree column width in a wide Agent file pane, in pixels.
  'ui.agent.file_pane.tree_width': number
  // Workspace paths whose changed-files tree is unpinned in a wide Agent diff pane; absent means pinned.
  'ui.agent.diff_pane.unpinned_tree_workspaces': string[]
  // Changed-files tree column width in a wide Agent diff pane, in pixels.
  'ui.agent.diff_pane.tree_width': number
  // Sticky global fallback diff scope preference for new sessions without a remembered scope.
  'ui.agent.diff_pane.last_scope_preference': CacheValueTypes.DiffScopePreference | null
  // Bounded per-session diff review continuity (selected scope, search query, and content-keyed reviewed files).
  'ui.agent.diff_pane.session_review_state': CacheValueTypes.DiffSessionReviewStateMap
  'settings.provider.last_selected_provider_id': string | null
  'settings.provider.filter_mode': 'all' | 'agent' | 'enabled' | 'disabled'
  'settings.skills.enabled_only': boolean
  'settings.device_connections.step': 'download' | 'connect' | 'complete'
  // Usage statistics view selections, persisted so leaving and re-entering the page restores
  // them. The heatmap drill-down date stays component-local: a stored past date would reopen
  // the page on an empty range.
  'settings.usage.window': '30d' | '90d' | '365d'
  'settings.usage.scope': AiUsageRecordScope
  'settings.usage.group_by': 'provider' | 'model' | 'apiKey' | 'source'
  'settings.usage.chart_metric': 'tokens' | 'requests' | 'cost'
  'settings.usage.chart_type': 'stack' | 'pie' | 'bar' | 'line'
  'settings.usage.rollup': 'total' | 'daily' | 'weekly' | 'monthly'
  'settings.usage.top_count': 5 | 10 | 20
  'settings.usage.heatmap_metric': 'tokens' | 'cost'
  'settings.usage.entry_sort_by': AiUsageRecordListSortBy
  'settings.usage.entry_sort_order': AiUsageRecordSortOrder
  // Null defers to the cost-total fallback (USD, else the first currency with usage).
  'settings.usage.currency': Currency | null
  // MCP marketplace "available servers" fetched per provider; re-fetchable, so cached not stored
  'feature.mcp.provider_available_servers': CacheValueTypes.McpAvailableServers
  'feature.marketplace.skill_catalog': CacheValueTypes.CacheMarketplaceSkillCatalog
  // Last successful external-open target per directory or file-extension scope.
  'external_app.target.preferences': CacheValueTypes.ExternalOpenTargetPreferences
  // Recently picked emojis (MRU order, capped to 32) shown at the top of the shared emoji picker
  'ui.emoji.recently_used': string[]
  // Languages picked for interpretation (BCP 47, MRU order, capped to 5), shown at the top of its language menus
  'ui.interpretation.recent_languages': string[]
  // Screenshot overlay tool preferences — persisted because muscle memory should survive restarts,
  // and main's relay of renderer persist writes also keeps a session's per-display overlays in step.
  'ui.screenshot.color_mode': 'hex' | 'rgb'
  'ui.screenshot.annotation_color': string
  'ui.screenshot.annotation_stroke_width': number
  'ui.screenshot.annotation_font_size': number
  // Set once any Subscribe touchpoint is used; hides the account-avatar subscription dot for good.
  'ui.cherry_cloud.subscribe_prompt_seen': boolean
  // Set once the one-time Extensions navigation Spotlight guide is dismissed or confirmed inapplicable.
  'ui.extensions.nav_guide_seen': boolean
  'ui.agent.project_overview_guide_seen': boolean
  // Paid plan models last seen while signed in; the plans API needs a session, and the model picker
  // keeps offering them as locked rows after sign-out.
  'ui.cherry_cloud.plan_models': CherryCloudPlanModel[]
  // A paid plan activation waiting for its first Auto policy read, with the chat, translate and quick assistant
  // defaults seen at activation; losing it only skips one silent switch to Auto.
  'feature.cherry_cloud.pending_auto_default': { accountId: string; defaultModelIds: Array<string | null> } | null
  // Disposable plugin UI persist cache partitioned by pluginId -> key.
  'plugin.ui_persist_cache': Record<string, Record<string, unknown>>
}

const DEFAULT_SIDEBAR_ICON_WIDTH = 48

export const DefaultRendererPersistCache: RendererPersistCacheSchema = {
  'local_agent.model_catalogs': {},
  'ui.model_selector.presentation': 'popover',
  'ui.model_selector.cherryai_pinned': true,
  'ui.browser.import_prompt_hidden': false,
  'ui.composer.prefill_confirm_hidden': false,
  'ui.browser.last_urls': {},
  'ui.tab.pinned_tabs': [],
  'ui.tab.normal_tabs': [],
  'ui.tab.active_tab_id': '',
  'ui.global_search.recent_items': [],
  'ui.sidebar.docked_tabs': [],
  'ui.sidebar.last_visible_width': DEFAULT_SIDEBAR_ICON_WIDTH,
  'ui.sidebar.width': DEFAULT_SIDEBAR_ICON_WIDTH,
  'ui.chat.sidebar.width': 275,
  'ui.chat.browser_pane.width': null,
  'ui.chat.artifact_pane.width': 280,
  'ui.chat.resource_pane.width': 275, // keep in sync with 'ui.chat.sidebar.width'
  'ui.chat.profile_pane.width': 360,
  'ui.chat.narrow_width': 800,
  'ui.chat.profile_pane.starters': {},
  'ui.chat.profile_pane.hidden_starters': [],
  'ui.composer.input_history': [],
  'ui.chat.last_used_assistant_id': null,
  'ui.chat.last_used_topic_id': null,
  'ui.chat.right_pane_open_override': null,
  'ui.assistant.entity_rail.expansion': [],
  'ui.topic.expansion.time': [],
  'ui.topic.expansion.assistant': null,
  'ui.agent.last_used_session_id': null,
  'ui.agent.last_used_agent_id': null,
  'ui.agent.right_pane_open_override': null,
  'ui.agent.workbench.right_width_custom': false,
  'ui.agent.workbench.bottom_height': null,
  'ui.agent.details.open': true,
  'ui.agent.session.expansion.time': [],
  'ui.agent.session.expansion.agent': null,
  'ui.agent.session.expansion.workdir': null,
  'ui.agent.session.expansion.status': null,
  'ui.agent.file_pane.unpinned_tree_workspaces': [],
  'ui.agent.file_pane.tree_width': 256,
  'ui.agent.diff_pane.unpinned_tree_workspaces': [],
  'ui.agent.diff_pane.tree_width': 256,
  'ui.agent.diff_pane.last_scope_preference': null,
  'ui.agent.diff_pane.session_review_state': {},
  'settings.provider.last_selected_provider_id': null,
  'settings.provider.filter_mode': 'all',
  'settings.skills.enabled_only': false,
  'settings.device_connections.step': 'download',
  'settings.usage.window': '30d',
  'settings.usage.scope': 'provider',
  'settings.usage.group_by': 'provider',
  'settings.usage.chart_metric': 'tokens',
  'settings.usage.chart_type': 'bar',
  'settings.usage.rollup': 'daily',
  'settings.usage.top_count': 10,
  'settings.usage.heatmap_metric': 'tokens',
  'settings.usage.entry_sort_by': 'createdAt',
  'settings.usage.entry_sort_order': 'desc',
  'settings.usage.currency': null,
  'feature.mcp.provider_available_servers': {},
  'feature.marketplace.skill_catalog': null,
  'external_app.target.preferences': {},
  'ui.emoji.recently_used': [],
  'ui.interpretation.recent_languages': [],
  'ui.screenshot.color_mode': 'hex',
  // Each must be a member of the matching preset list in renderer/windows/screenshot/constants.ts,
  // or the overlay opens with no swatch, width or size marked as current.
  'ui.screenshot.annotation_color': '#F54A45',
  'ui.screenshot.annotation_stroke_width': 4,
  'ui.screenshot.annotation_font_size': 20,
  'ui.cherry_cloud.subscribe_prompt_seen': false,
  'ui.extensions.nav_guide_seen': false,
  'ui.agent.project_overview_guide_seen': false,
  'ui.cherry_cloud.plan_models': [],
  'feature.cherry_cloud.pending_auto_default': null,
  'plugin.ui_persist_cache': {}
}

/**
 * Main-process persist cache schema (fixed keys only, main-authoritative).
 *
 * Independent from the renderer persist cache: the main-process CacheService
 * stores these keys in its own JSON file. They are never relayed to, synced
 * with, or readable by the renderer.
 */
export type MainPersistCacheSchema = {
  'mcp.stdio.legacy_hints': Record<string, { fingerprint: string; checkedAt: number }>
  'skill.subscription.catalogs': Record<string, SkillSubscriptionSnapshot>
  // ZIP-derived contents only; installed state still comes from the skill library.
  'skill.marketplace.members': Record<string, MarketplaceSkillMember[]>
  'browser.favicons': Record<string, string>
  // Last completed automatic-backup attempt (or manual backup) per backend.
  // AutoBackupService owns this restart-safe scheduling baseline.
  'backup.auto_sync.last_attempt_times': Record<AutoBackupType, number | null>
  // Plain interval schedules need a starting point even before the first attempt.
  'backup.auto_sync.first_interval_starts': Partial<Record<AutoBackupType, number>>
  // Last processed Cherry Cloud notification position per account id; losing one only rebuilds that baseline.
  'cherry_cloud.notification_cursors': Record<string, string>
  'cherryin.models.last_attempt_at': number | null
  // Latest Codex CLI release on npm; losing it falls back to the built-in version until the next lookup.
  'codex.client_version': { version: string | null; checkedAt: number | null }
  // Persist-layer self-test key: exercises the typed persist API and round-trip
  // tests for the generic mechanism, independent of any real consumer.
  'internal.persist_probe': number
  // Window geometry for WindowManager's "remember bounds" capability, keyed by
  // WindowType value (a string). The schema lives in @shared while WindowType is
  // a @main enum (no reverse import), so the key type is `string`; the
  // windowBoundsTracker is the sole writer and controls which keys appear.
  'window.bounds': Record<string, CacheValueTypes.WindowBoundsState>
  // Where the user last put the interpretation captions, without the strip beside them; null for the default place.
  'interpretation.caption_box': CacheValueTypes.CaptionBoxBounds | null
  'local_agent.session_overrides': Record<string, LocalAgentSessionOverrides>
  // Persistent ACP capability snapshots keyed by non-secret launch fingerprint digest.
  'local_agent.acp_capabilities': Record<string, CacheValueTypes.CachedAcpCapabilities>
  // Positive-only startup prewarm list: Agent IDs previously observed returning `available` subscription quota.
  'local_agent.subscription_usage.prewarm_agents': Record<string, number>
  // Authoritative restorable Agent Workbench tab-group layouts keyed by sessionId.
  'agent.workbench.tab_groups': Record<string, CacheValueTypes.AgentWorkbenchSessionTabGroups>
}

export const DefaultMainPersistCache: MainPersistCacheSchema = {
  'mcp.stdio.legacy_hints': {},
  'skill.subscription.catalogs': {},
  'skill.marketplace.members': {},
  'browser.favicons': {},
  'backup.auto_sync.last_attempt_times': { webdav: null, s3: null, local: null, nutstore: null },
  'backup.auto_sync.first_interval_starts': {},
  'cherry_cloud.notification_cursors': {},
  'cherryin.models.last_attempt_at': null,
  'codex.client_version': { version: null, checkedAt: null },
  'internal.persist_probe': 0,
  'window.bounds': {},
  'interpretation.caption_box': null,
  'local_agent.session_overrides': {},
  'local_agent.acp_capabilities': {},
  'local_agent.subscription_usage.prewarm_agents': {},
  'agent.workbench.tab_groups': {}
}

// ============================================================================
// Cache Key Types
// ============================================================================

/**
 * Key type for renderer persist cache (fixed keys only)
 */
export type RendererPersistCacheKey = keyof RendererPersistCacheSchema

/**
 * Key type for main-process persist cache (fixed keys only)
 */
export type MainPersistCacheKey = keyof MainPersistCacheSchema

/**
 * Key type for shared cache (supports both fixed and template keys).
 *
 * Mirrors UseCacheKey: expands each schema key through ProcessKey so that
 * template keys like 'web_search.provider.last_used_key.${providerId}' match
 * any concrete instance (e.g. 'web_search.provider.last_used_key.google').
 */
export type SharedCacheKey = {
  [K in keyof SharedCacheSchema]: ProcessKey<K & string>
}[keyof SharedCacheSchema]

/**
 * Infers the value type for a given shared cache key from SharedCacheSchema.
 *
 * Mirrors InferUseCacheValue: resolves template instances back to the schema
 * entry that defines them, so concrete keys still get precise value types.
 */
export type InferSharedCacheValue<K extends string> = {
  [S in keyof SharedCacheSchema]: K extends ProcessKey<S & string> ? SharedCacheSchema[S] : never
}[keyof SharedCacheSchema]

/**
 * Key type for memory cache (supports both fixed and template keys).
 *
 * This type expands all schema keys using ProcessKey, which:
 * - Keeps fixed keys unchanged (e.g., 'app.path.resources')
 * - Expands template keys to match patterns (e.g., 'scroll.position.${id}' -> `scroll.position.${string}`)
 *
 * The resulting union type allows TypeScript to accept any concrete key
 * that matches either a fixed key or an expanded template pattern.
 *
 * @example
 * ```typescript
 * // Given schema:
 * // 'app.path.resources': string
 * // 'scroll.position.${topicId}': number
 *
 * // UseCacheKey becomes: 'app.path.resources' | `scroll.position.${string}`
 *
 * // Valid keys:
 * const k1: UseCacheKey = 'app.path.resources'       // fixed key
 * const k2: UseCacheKey = 'scroll.position.123'   // matches template
 * const k3: UseCacheKey = 'scroll.position.abc'   // matches template
 *
 * // Invalid keys:
 * const k4: UseCacheKey = 'unknown.key'           // error: not in schema
 * ```
 */
export type UseCacheKey = {
  [K in keyof UseCacheSchema]: ProcessKey<K & string>
}[keyof UseCacheSchema]

// ============================================================================
// UseCache Specialized Types
// ============================================================================

/**
 * Infers the value type for a given cache key from UseCacheSchema.
 *
 * Works with both fixed keys and template keys:
 * - For fixed keys, returns the exact value type from schema
 * - For template keys, matches the key against expanded patterns and returns the value type
 *
 * If the key doesn't match any schema entry, returns `never`.
 *
 * @template K - The cache key to infer value type for
 * @returns The value type associated with the key, or `never` if not found
 *
 * @example
 * ```typescript
 * // Given schema:
 * // 'app.path.resources': string
 * // 'scroll.position.${topicId}': number
 *
 * type T1 = InferUseCacheValue<'app.path.resources'>       // string
 * type T2 = InferUseCacheValue<'scroll.position.123'>   // number
 * type T3 = InferUseCacheValue<'scroll.position.abc'>   // number
 * type T4 = InferUseCacheValue<'unknown.key'>           // never
 * ```
 */
export type InferUseCacheValue<K extends string> = {
  [S in keyof UseCacheSchema]: K extends ProcessKey<S & string> ? UseCacheSchema[S] : never
}[keyof UseCacheSchema]

/**
 * Type guard for casual cache keys that blocks schema-defined keys.
 *
 * Used to ensure casual API methods (getCasual, setCasual, etc.) cannot
 * be called with keys that are defined in the schema (including template patterns).
 * This enforces proper API usage: use type-safe methods for schema keys,
 * use casual methods only for truly dynamic/unknown keys.
 *
 * @template K - The key to check
 * @returns `K` if the key doesn't match any schema pattern, `never` if it does
 *
 * @example
 * ```typescript
 * // Given schema:
 * // 'app.path.resources': string
 * // 'scroll.position.${topicId}': number
 *
 * // These cause compile-time errors (key matches schema):
 * getCasual('app.path.resources')        // Error: never
 * getCasual('scroll.position.123')    // Error: never (matches template)
 *
 * // These are allowed (key doesn't match any schema pattern):
 * getCasual('my.custom.key')          // OK
 * getCasual('other.dynamic.key')      // OK
 * ```
 */
export type UseCacheCasualKey<K extends string> = K extends UseCacheKey ? never : K
