import type { UpdateInfo } from 'builder-util-runtime'

import type { McpTool } from '@cherrystudio/protocol/domain/mcp'
import type {
  LocalAgentConfigOption,
  LocalAgentModelCatalog,
  LocalAgentSelection,
  LocalAgentSessionInfo
} from '@shared/ai/localAgent'
import type { DoctorState } from '@shared/types/doctor'
import type { DoctorAgentState } from '@shared/types/doctorAgent'
import type { AbsoluteFilePath, FileType } from '@shared/types/file'
import type { MarketplaceSkill } from '@shared/types/skillMarketplace'

import type { AgentSessionApiRetryState } from '../../ai/agentSessionApiRetry'
import type { AgentSessionBackgroundTasks, AgentSessionTaskEvents } from '../../ai/agentSessionBackgroundTasks'
import type { AgentSessionCompactionState } from '../../ai/agentSessionCompaction'
import type { AgentSessionContextUsage } from '../../ai/agentSessionContextUsage'
import type { AgentSessionCostSnapshot } from '../../ai/agentSessionCost'
import type { AgentSessionReadinessSnapshot } from '../../ai/agentSessionReadiness'
import type { AgentCommandIntent, AgentSessionSlashCommand } from '../../ai/agentSessionSlashCommands'
import type { AutonomousTurnOrigin } from '../../ai/agentSessionTurnOrigin'
import type { McpServer } from '../types/mcpServer'
import type { UniqueModelId } from '../types/model'
import type { ComposerMessageTokenKind } from '../types/uiParts'
import type { WebSearchStatus } from '../types/webSearch'

export type CacheAppUpdateState = {
  info: UpdateInfo | null
  checking: boolean
  downloading: boolean
  downloaded: boolean
  downloadProgress: number
  available: boolean
  ignore: boolean
  //   /** Whether the update check was manually triggered by user clicking the button */
  manualCheck: boolean
  lastErrorKey: 'settings.about.updateError' | 'settings.about.updateNotPublished' | null
}

export type CacheActiveSearches = Record<string, WebSearchStatus>

export type CacheMarketplaceSkillCatalog = MarketplaceSkill[] | null

// For cache schema, we use any for complex types to avoid circular dependencies
// The actual type checking will be done at runtime by the cache system
export type CacheMcpTool = McpTool

export type McpRuntimeStatus = {
  /** A ready hosted server connects on first discovery. */
  state: 'disabled' | 'ready' | 'connecting' | 'connected' | 'error'
  lastCheckedAt: number
  lastError?: string
  /** Set while `connecting` waits for the user to finish OAuth in the browser. */
  authorizing?: boolean
  /** Active authorization URL exposed for manual copy/paste fallback while `authorizing`. */
  authorizationUrl?: string
  /** Set when automatic browser launch failed during OAuth sign-in. */
  browserOpenFailed?: boolean
  /** Set when `error` requires explicit user OAuth sign-in. */
  authRequired?: boolean
}

/**
 * MCP registry "available servers" fetched per marketplace provider, keyed by
 * provider key. Re-fetchable network data, so it lives in persist cache rather
 * than Preference/DataApi.
 */
export type McpAvailableServers = Record<string, McpServer[]>

/**
 * Tab type for browser-like tabs
 *
 * - 'route': Internal app routes rendered via MemoryRouter
 * - 'webview': External web content rendered via Electron webview
 */
export type TabType = 'route' | 'webview'

/**
 * Tab saved state for hibernation recovery
 */
export interface TabSavedState {
  scrollPosition?: number
  // 其他必要草稿字段可在此扩展
}

export interface Tab {
  id: string
  type: TabType
  url: string
  title: string
  icon?: string
  /** Emoji descriptor shown when an image `icon` fails to load. */
  iconFallback?: string
  metadata?: Record<string, unknown>
  // LRU 字段
  lastAccessTime?: number // open/switch 时更新
  isDormant?: boolean // 是否已休眠
  isPinned?: boolean // 是否置顶（soft cap 下豁免 LRU；超过 hard cap 时可能休眠）
  savedState?: TabSavedState // 休眠前保存的状态
}

export interface TabsState {
  tabs: Tab[]
  activeTabId: string
}

export type GlobalSearchRecentEntry =
  | {
      kind: 'route'
      url: string
      title: string
      icon?: string
      lastAccessTime: number
    }
  | {
      kind: 'topic'
      topicId: string
      title: string
      lastAccessTime: number
    }
  | {
      kind: 'session'
      sessionId: string
      title: string
      lastAccessTime: number
    }

export type TranslatingState =
  | {
      isTranslating: true
      abortKey: string
    }
  | {
      isTranslating: false
      abortKey: null
    }

export type OpenClawGatewayStatus = 'stopped' | 'starting' | 'running' | 'error'

/**
 * Saved scroll position for a chat topic / agent-session message list.
 *
 * Stored per topic id in the Memory cache so switching topics or sessions
 * restores the previous reading position instead of jumping to the first
 * message. A `null` cache value (the schema default) means "follow the
 * latest message" — the user was at the bottom or never scrolled, so the
 * list restores to the newest message.
 */
export interface ChatScrollAnchor {
  /** Stable group key of the top-most visible message group at save time. */
  key: string
  /** Pixels scrolled past the top of that group. */
  offset: number
}

export interface CacheComposerSerializedToken {
  id: string
  kind: ComposerMessageTokenKind | 'promptVariable' | 'messagePart'
  label: string
  icon?: string
  description?: string
  sourceMessageId?: string
  promptText?: string
  payload?: unknown
  index: number
  textOffset: number
}

export interface CacheComposerAttachment {
  fileTokenSourceId: string
  /** In-memory attachment; shared by drafts, undo history and queued sends. */
  blob?: Blob
  path?: AbsoluteFilePath
  name: string
  origin_name: string
  ext: string
  size: number
  type: FileType
  composerFileKind?: 'pasted-text'
}

export interface CacheComposerDraftBase {
  text: string
  tokens: CacheComposerSerializedToken[]
  files: CacheComposerAttachment[]
  knowledgeBaseIds: string[]
}

export interface CacheChatComposerDraft extends CacheComposerDraftBase {
  /** Explicit per-topic model selection; runtime model records are resolved when restoring. */
  mentionedModelIds: UniqueModelId[]
  /** Selection behavior cannot be inferred when zero or one models remain selected. */
  modelMultiSelectMode: boolean
}

export interface CacheAgentComposerDraft extends CacheComposerDraftBase {
  commandIntent?: AgentCommandIntent
  workspaceKey: string
  agentId: string
  shouldValidateSkills?: boolean
}

/** Unsubmitted AskUserQuestion answers, keyed per question index. Survives composer remounts. */
export interface CacheAskUserQuestionDraft {
  selectedAnswers: Record<number, string[]>
  customAnswers: Record<number, string>
  currentIndex: number
}

export type ExternalOpenTargetPreferences = Record<string, string>

/** Icon and "not done yet" rule of a profile starter; Assistant questions are always `generic`. */
export type ProfileStarterKind = 'schedule' | 'github' | 'skills' | 'memory' | 'knowledge' | 'generic'

/** A generated Agent suggestion or Assistant opening question; `prompt` goes into the composer. */
export interface ProfileStarter {
  kind: ProfileStarterKind
  title: string
  hint: string
  prompt: string
}

/** Generated starters per Assistant / Agent ID; `hash` identifies compatible generations. */
export type ProfileStartersCache = Record<string, { hash: string; items: ProfileStarter[] }>

export type CachePaintingGenerationState = {
  status: 'running' | 'failed' | 'canceled'
  taskId: string | null
  error: string | null
  progress: number | null
}

export type CacheAgentSessionCost = AgentSessionCostSnapshot | null
export type CacheAgentSessionContextUsage = AgentSessionContextUsage | null
export type CacheAgentSessionCompactionState = AgentSessionCompactionState | null
export type CacheAgentSessionApiRetryState = AgentSessionApiRetryState | null
export type CacheAgentSessionSlashCommands = AgentSessionSlashCommand[] | null
export type CacheAgentSessionBackgroundTasks = AgentSessionBackgroundTasks
export type CacheAgentSessionReadiness = AgentSessionReadinessSnapshot
export type CacheAgentSessionTaskEvents = AgentSessionTaskEvents
export type CacheAgentSessionTurnOrigin = AutonomousTurnOrigin | null

/**
 * Persisted window geometry for the WindowManager "remember bounds" capability.
 *
 * Stored in the main-process persist cache under `window.bounds`, keyed by
 * WindowType. Captured from `getNormalBounds()` (the pre-maximize rect) plus the
 * maximized flag, so a maximized window restores to maximized while un-maximizing
 * returns to the saved normal size.
 */
export type WindowBoundsState = {
  x: number
  y: number
  width: number
  height: number
  /** Whether the window was maximized at capture time. Restored by the consumer
   *  (e.g. MainWindowService) on its own show schedule, not by WindowManager. */
  isMaximized: boolean
  /** Bounds of the display the window was last on — used at restore to put the
   *  window back onto the same display (clamping into it if the saved rect no
   *  longer fits), instead of resetting to the primary display. */
  displayBounds: { x: number; y: number; width: number; height: number }
}

/**
 * Why a mini app's tile carries a dot. Derived by main, identical in every window; an
 * entry exists only while at least one reason does.
 */
export type CacheMiniAppAttention = {
  appId: string
  /** The version the last update check found, or null. */
  updateVersion: string | null
  /** Leaves a Cherry release added under a namespace the app declared, still awaiting the user. */
  pendingPermissions: string[]
  /** An update in flight: the version landing, and how far its download is (`null` = not measurable yet). */
  updating: { version: string; fraction: number | null } | null
}

/** System Doctor run state; see `@shared/types/doctor`. */
export type CacheDoctorState = DoctorState

export interface LocalAgentModelCacheEntry {
  catalog: LocalAgentModelCatalog
  updatedAt: number
}

/** Persisted ACP capability snapshot keyed by non-secret launch fingerprint digest. */
export interface CachedAcpCapabilities {
  schemaVersion: 1
  updatedAt: number
  presetId?: string
  agentVersion?: string
  models: LocalAgentModelCatalog['models']
  activeModel?: LocalAgentModelCatalog['activeModel']
  modelSelection?: LocalAgentSessionInfo['modelSelection']
  perModelThoughtLevels?: Record<string, NonNullable<LocalAgentSessionInfo['thoughtLevel']>>
  mode?: LocalAgentSelection
  hostPermission?: LocalAgentSelection
  launchPermission?: LocalAgentSelection
  thoughtLevel?: LocalAgentSessionInfo['thoughtLevel']
  configOptions?: LocalAgentConfigOption[]
  images: boolean
  audio?: boolean
  resume: boolean
  subscriptionUsage?: true
}
/** Doctor Agent analysis state; see `@shared/types/doctorAgent`. */
export type CacheDoctorAgentState = DoctorAgentState

/** Restorable layout and active keys per Agent session workbench. */
export interface AgentWorkbenchSessionTabGroups {
  rightKeys?: string[]
  bottomKeys?: string[]
  rightActiveKey?: string | null
  bottomActiveKey?: string | null
  rightOpen?: boolean
  bottomOpen?: boolean
}

/** Session-scoped workbench maximized state cached in renderer memory (discarded on restart). */
export interface AgentWorkbenchSessionMaximizedState {
  maximizedGroup: 'right' | 'bottom' | null
  conversationSelected: boolean
}

export interface DiffScopePreference {
  sourceId: string
  scopeKind: 'turn' | 'tool-call' | 'workspace' | 'comparison' | 'snapshot' | 'external'
}

export interface DiffReviewedFileEntry {
  contentDigest: string
  reviewedAt: number
}

export interface DiffSessionReviewRecord {
  updatedAt: number
  selectedScope?: {
    sourceId: string
    scopeId: string
    scopeKind: DiffScopePreference['scopeKind']
  }
  searchQuery?: string
  reviewedByScope?: Record<string, Record<string, DiffReviewedFileEntry>>
}

export type DiffSessionReviewStateMap = Record<string, DiffSessionReviewRecord>

/**
 * Durable model-check evidence (#18967, Spec #25690). One record per (provider, model, endpoint,
 * capability, credential) tuple. The identity is a non-secret allowlist that carries the durable
 * endpoint and credential revisions, which is what makes an edit a sanitized URL cannot see change
 * the staleness answer.
 */
export interface ModelCheckEvidenceIdentity {
  probeContractVersion: number
  providerId: string
  modelId: string
  wireModelId: string | null
  endpointType: string
  endpointUrl: string | null
  capability: string
  credentialReference: string | null
  credentialRevision: string | null
  endpointRevision: string | null
  supportsStreaming: boolean
  /** False when a revision the identity needs is missing: such evidence can never be current. */
  revisionsComplete: boolean
}

export interface ModelCheckEvidenceRecord {
  /** Stable key of the identity this record was gathered against. */
  tuple: string
  identity: ModelCheckEvidenceIdentity
  outcome: 'passed' | 'failed' | 'skipped'
  /** Epoch milliseconds. */
  checkedAt: number
  /** Successful latency only; a failed check carries none. */
  latencyMs?: number
  /** Failure category from the error classifier. Never raw error text. */
  failureCategory?: string
}
