import * as z from 'zod'

import type { DirectEndpoint } from '@cherrystudio/remote-protocol'
import type { RemoteProviderId, WebSearchCapability as SharedWebSearchCapability } from '@cherrystudio/web-search'
import type { MinutesOptions } from '@shared/ai/interpretationMinutes'
import type { AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { BootConfigPreferenceKeys } from '@shared/data/bootConfig/bootConfigTypes'
import type { LocalChatSettings } from '@shared/data/presets/localLlm'
import type { LocalModelBundleId } from '@shared/data/presets/localModel'
import type { AgentLanguage } from '@shared/data/types/agentLanguage'
import type { UniqueModelId } from '@shared/data/types/model'
import { CodeCli } from '@shared/types/codeCli'
import type { ShortcutBinding } from '@shared/utils/shortcut'

import type { PreferenceSchemas } from './preferenceSchemas'

export type { AgentSessionShowConfig, AgentSessionShowField, ConversationListSort } from '../types/conversationList'
export type LocalChatModelSettings = Partial<Record<LocalModelBundleId, LocalChatSettings>>
export type LocalModelDownloadSource = 'auto' | 'huggingface' | 'hf-mirror' | 'modelscope'

/** DB-backed preferences only (stored in SQLite) */
export type PreferenceDefaultScopeType = PreferenceSchemas['default']
export type PreferenceKeyType = keyof PreferenceDefaultScopeType

/** Unified type: DB-backed preferences + file-backed boot config (BootConfig.* prefix) */
export type UnifiedPreferenceType = PreferenceDefaultScopeType & BootConfigPreferenceKeys
export type UnifiedPreferenceKeyType = keyof UnifiedPreferenceType

/**
 * Result type for getMultipleRaw - maps requested keys to their values
 */
export type UnifiedPreferenceMultipleResultType<K extends UnifiedPreferenceKeyType> = {
  [P in K]: UnifiedPreferenceType[P]
}

export type PreferenceUpdateOptions = {
  optimistic: boolean
}

export type PreferenceShortcutType = {
  binding: ShortcutBinding
  enabled: boolean
}

/** Global menu presentation mode: native system menus or Cherry custom menus. */
export type MenuPresentationMode = 'native' | 'cherry'

export type TerminalCursorStyle = 'block' | 'bar' | 'underline'

/** Side of a wide Agent file pane that holds the file tree. */
export type AgentFilePaneTreePosition = 'left' | 'right'

/** Layout mode for rendering file diffs in the Agent diff pane. */
export type AgentDiffPaneStyle = 'unified' | 'split'

export type AgentDetailsSectionConfig = { id: string; visible: boolean }

export type AgentWorkbenchDockPosition = 'right' | 'bottom'

export type AgentWorkbenchConfig = {
  order: string[]
  pinnedIds: string[]
  hiddenIds: string[]
  dockPosition: AgentWorkbenchDockPosition
}

export type AgentWorkbenchHintsConfig = {
  launcherHintDismissed: boolean
  terminalDockHintDismissed: boolean
  hasMovedDock: boolean
  tipsDisabled: boolean
  seenToolIds: string[] | null
}

export type OnboardingProviderSetupStatus = 'pending' | 'completed' | 'skipped'

export type RetryFallbackModelId = UniqueModelId

/**
 * Global default Agent reply language (`agent.language`). Human-readable label
 * ("English", "ไทย"), not an app locale code; null = no constraint injected.
 */
export type AgentLanguagePreference = AgentLanguage

export enum SelectionTriggerMode {
  Selected = 'selected',
  Ctrlkey = 'ctrlkey',
  Shortcut = 'shortcut'
}

export enum SelectionFilterMode {
  Default = 'default',
  Whitelist = 'whitelist',
  Blacklist = 'blacklist'
}

/** BCP 47 tags. One way means from `first` to `second`. */
export type InterpretationLanguagePair = { first: string; second: string; twoWay: boolean }
export type InterpretationCaptionContent = 'bilingual' | 'translation' | 'original'
/** Colours only. Size, lines and opacity are separate choices. */
export type InterpretationCaptionPreset = 'dark' | 'clear' | 'light'
export type InterpretationCaptionFont = 'sans' | 'serif' | 'rounded' | 'kai'
export type InterpretationCaptionEdge = 'none' | 'outline' | 'shadow'
/** What a session listens to. */
export type InterpretationAudioSource = 'microphone' | 'system' | 'both'
/** How easily a sound counts as speech, from distant voices to noisy rooms. */
export type InterpretationMicrophoneSensitivity = 'sensitive' | 'medium' | 'noise-resistant'
/** `ask` until someone has answered. Only `on` stores anything. */
export type InterpretationTranscriptKeeping = 'ask' | 'on' | 'off'
/** What minutes are asked for, unless somebody chooses something else for one session. */
export type InterpretationMinutesOptions = Omit<MinutesOptions, 'changes'>
/** A voice and the model that it belongs to. */
export type InterpretationVoice = { modelId: string; voice: string }
/** By BCP 47 tag. `null` leaves a language unread. */
export type InterpretationVoices = Record<string, InterpretationVoice | null>
/** IDs of output devices, as the browser gives them to this application. */
export type InterpretationOutputDevices = string[]

export const SELECTION_ACTION_RUNNERS = ['default', 'assistant', 'agent'] as const
export type SelectionActionRunner = (typeof SELECTION_ACTION_RUNNERS)[number]
export const SELECTION_ACTION_RUNNER = {
  DEFAULT: 'default',
  ASSISTANT: 'assistant',
  AGENT: 'agent'
} as const satisfies Record<string, SelectionActionRunner>

/**
 * Stored shape of a selection action. Readers narrow it through `SelectionActionSchema`
 * (`@shared/types/selection`), which fixes the fields each built-in and custom action carries.
 */
export type SelectionActionItem = {
  id: string
  name: string
  enabled: boolean
  isBuiltIn: boolean
  icon?: string
  prompt?: string
  /** What runs a custom action. `assistantId` and `agentId` keep each runner's last choice. */
  runner?: SelectionActionRunner
  assistantId?: string
  /** `ask-agent` without one uses Cherry Assistant (the agent whose `builtin_role` is `assistant`). */
  agentId?: string
  /** Missing means the system workspace. */
  agentWorkspace?: AgentSessionWorkspaceSource
  selectedText?: string
  /**
   * Platform identifier of the selection's source application: the executable name on Windows,
   * the bundle ID on macOS, `WM_CLASS` on X11, and empty on Wayland. Runtime-only like `selectedText`.
   */
  programName?: string
  searchEngine?: string
}

export enum ThemeMode {
  light = 'light',
  dark = 'dark',
  system = 'system'
}

/** 有限的UI语言 */
export type LanguageVarious =
  | 'zh-CN'
  | 'zh-TW'
  | 'cs-CZ'
  | 'de-DE'
  | 'el-GR'
  | 'en-US'
  | 'es-ES'
  | 'fr-FR'
  | 'it-IT'
  | 'ja-JP'
  | 'ko-KR'
  | 'pl-PL'
  | 'pt-PT'
  | 'ro-RO'
  | 'ru-RU'
  | 'th-TH'
  | 'tr-TR'
  | 'vi-VN'

export type WindowStyle = 'transparent' | 'opaque'

export type ComposerHistoryRecall = 'arrow' | 'ctrl_arrow' | 'off'

/**
 * A composer key binding (send / line break / steer). Stored as a token array so the
 * platform-aware `CommandOrControl` token and the shared formatting helpers apply.
 * Values written before 2.0 are one of five fixed strings; readers normalize them.
 */
export type ComposerShortcut = ShortcutBinding

export type AssistantTabSortType = 'tags' | 'list'

export type TopicDisplayMode = 'time' | 'assistant'

export type TopicTabPosition = 'left' | 'right'

export type AgentSessionFilter =
  | 'ordinary'
  | 'scheduled'
  | 'channel'
  | 'imported'
  | 'active'
  | 'needs-you'
  | 'idle'
  | 'done'
  | 'system'
  | 'user'
export type AgentSessionDisplayMode = 'time' | 'agent' | 'workdir' | 'status'

export type BrowserStartPageMode = 'blank' | 'last' | 'custom'
export type RemoteRelayMode = 'auto' | 'official' | 'custom'

export const SIDEBAR_FAVORITES = [
  'assistants',
  'agents',
  'scheduled_tasks',
  'paintings',
  'marketplace',
  'translate',
  'mini_app',
  'knowledge',
  'files',
  'code_tools',
  'notes',
  'api_gateway',
  'phone_remote',
  'usage',
  'archive',
  'openclaw'
] as const

export type SidebarFavorite = (typeof SIDEBAR_FAVORITES)[number]

/**
 * Group-ready sidebar storage contract.
 *
 * Leaf items are stored as tagged objects, not bare ids. Keep the `type` values,
 * id semantics, and one ordered heterogeneous top-level array stable: a future
 * `group` variant can then be added as another top-level item without migrating
 * existing flat `SidebarFavoriteItem[]` values.
 */
export type SidebarFavoriteItem =
  | { type: 'app'; id: SidebarFavorite }
  | { type: 'mini_app'; id: string }
  | { type: 'agent'; id: string }
  | { type: 'assistant'; id: string }

export interface ResourceLocator {
  providerId: string
  resourceId: string
}

export type SidebarShortcutTarget = {
  kind: 'resource'
  locator: ResourceLocator
  activationId?: string
}

export interface SidebarShortcutItem {
  type: 'shortcut'
  id: string
  target: SidebarShortcutTarget
  fallbackLabel?: string
}

export function createSidebarShortcutId(target: SidebarShortcutTarget): string {
  const parts = ['sidebar-shortcut', target.locator.providerId, target.locator.resourceId]
  if (target.activationId !== undefined) parts.push(target.activationId)
  return parts.map(encodeURIComponent).join(':')
}

export type AssistantIconType = 'model' | 'emoji' | 'none'

export type ProxyMode = 'system' | 'custom' | 'none'

export type MultiModelFoldDisplayMode = 'expanded' | 'compact'

export enum UpgradeChannel {
  LATEST = 'latest', // 最新稳定版本
  RC = 'rc', // 公测版本
  BETA = 'beta' // 预览版本
}

export type ChatMessageStyle = 'plain' | 'bubble'

export type ChatMessageNavigationMode = 'none' | 'buttons' | 'anchor'

export type MultiModelMessageStyle = 'horizontal' | 'vertical' | 'fold' | 'grid'

export type MultiModelGridPopoverTrigger = 'hover' | 'click'

// ============================================================================
// Translate Types
// ============================================================================

export type AutoDetectionMethod = 'franc' | 'llm' | 'auto'

/** The canonical reasoning-effort selection — the same type an assistant persists. */
export type { ReasoningEffortOption } from '@shared/types/aiSdk'

/**
 * Strict language code pattern — only real codes such as "en-us" / "zh-cn" / "ja".
 *
 * Prefer this in persistence paths (API DTOs, DB entities). {@link TranslateLangCodeSchema}
 * below widens it with the `'unknown'` UI sentinel, which must not leak into the DB:
 * there is no matching row in the `translate_language` table, and the history FK
 * would silently break.
 *
 * Pattern: 2–3 lowercase letters, optionally followed by `-` and 2–4 lowercase letters.
 */
export const PersistedLangCodeSchema = z
  .string()
  .regex(/^[a-z]{2,3}(-[a-z]{2,4})?$/)
  .brand<'PersistedLangCode'>()
export type PersistedLangCode = z.infer<typeof PersistedLangCodeSchema>
export const parsePersistedLangCode = (value: string): PersistedLangCode => PersistedLangCodeSchema.parse(value)

const TranslateLangCodePatternSchema = z.string().regex(/^[a-z]{2,3}(-[a-z]{2,4})?$/)

/**
 * Permissive language code — persisted-code shape plus the `'unknown'` UI sentinel.
 *
 * Use in preference/UI state and detection paths where "unknown" is meaningful.
 * Persistence paths should parse with {@link PersistedLangCodeSchema} instead.
 */
export const TranslateLangCodeSchema = z.union([z.literal('unknown'), TranslateLangCodePatternSchema])
export type TranslateLangCode = z.infer<typeof TranslateLangCodeSchema>
export const parseTranslateLangCode = (value: string): TranslateLangCode => TranslateLangCodeSchema.parse(value)
export const isTranslateLangCode = (value: unknown): value is TranslateLangCode =>
  TranslateLangCodeSchema.safeParse(value).success
export type TranslateSourceLanguage = TranslateLangCode | 'auto'
/**
 * Fold a UI-side language code down to what persistence accepts.
 *
 * `'unknown'` and `'auto'` are UI sentinels with no `translate_language` row, so
 * they collapse to `null` — the FK's "language not recorded" state — instead of
 * breaking the FK or the read-side {@link PersistedLangCodeSchema} parse. Shared
 * by the renderer's history mutations and main's `PdfTranslationService`.
 */
export const toPersistedLangCodeOrNull = (
  langCode: TranslateSourceLanguage | null | undefined
): PersistedLangCode | null => {
  if (langCode === null || langCode === undefined || langCode === 'unknown' || langCode === 'auto') return null
  return parsePersistedLangCode(langCode)
}
export type TranslateBidirectionalPair = [TranslateLangCode, TranslateLangCode]
export const parseTranslateBidirectionalPair = (value: readonly [string, string]): TranslateBidirectionalPair => [
  parseTranslateLangCode(value[0]),
  parseTranslateLangCode(value[1])
]

// ============================================================================
// WebSearch Types
// ============================================================================

export const WEB_SEARCH_PROVIDER_TYPES = ['api', 'mcp'] as const

export type WebSearchProviderType = (typeof WEB_SEARCH_PROVIDER_TYPES)[number]

export const WEB_SEARCH_PROVIDER_IDS = [
  'zhipu',
  'tavily',
  'searxng',
  'exa',
  'exa-mcp',
  'bocha',
  'stepfun',
  'querit',
  'fetch',
  'jina',
  'firecrawl',
  'crawl4ai',
  'parallel',
  'serply',
  'yuanbao',
  'deepseek',
  'desearch',
  'searchapi',
  'serpapi',
  'serpkite',
  'duckduckgo'
] as const satisfies readonly (RemoteProviderId | 'fetch' | 'duckduckgo')[]

export type WebSearchProviderId = (typeof WEB_SEARCH_PROVIDER_IDS)[number]

export const WEB_SEARCH_CAPABILITIES = ['searchKeywords', 'fetchUrls', 'searchImages'] as const

export type WebSearchCapability = SharedWebSearchCapability

export type WebSearchProviderCapabilityOverride = {
  apiHost?: string
}

export type WebSearchProviderCapabilityOverrides = Partial<
  Record<WebSearchCapability, WebSearchProviderCapabilityOverride>
>

export type WebSearchProviderOverride = {
  apiKeys?: string[]
  capabilities?: WebSearchProviderCapabilityOverrides
  engines?: string[]
  basicAuthUsername?: string
  basicAuthPassword?: string | null
}

export type WebSearchProviderOverrides = Partial<Record<WebSearchProviderId, WebSearchProviderOverride>>

/**
 * Full WebSearch Provider configuration
 * Generated at runtime by merging preset with user overrides
 */
export interface WebSearchProvider {
  /** Unique provider identifier */
  id: WebSearchProviderId
  /** Display name (from preset) */
  name: string
  /** Provider type (from preset) */
  type: WebSearchProviderType
  /** API keys (from user overrides) */
  apiKeys: string[]
  /** Capability API settings (user override merged into preset capabilities) */
  capabilities: Array<{
    feature: WebSearchCapability
    /** Whether this capability requires a configured HTTP(S) endpoint. */
    requiresApiHost?: boolean
    /** Whether this capability requires at least one configured API key. */
    requiresApiKey?: boolean
    /** Can be empty for self-hosted or hostless providers; resolve and validate via resolveProviderApiHost. */
    apiHost?: string
  }>
  /** Search engines (from user overrides) */
  engines: string[]
  /** Basic auth username (from user overrides) */
  basicAuthUsername: string
  /** Basic auth password (from user overrides) */
  basicAuthPassword: string
}

// ============================================================================
// CodeCLI Types
// ============================================================================

// Retain retired CLI configuration keys when reading and updating stored preferences.
export const CODE_CLI_IDS = [...Object.values(CodeCli), 'gemini-cli'] as unknown as readonly [
  'claude-code',
  'openai-codex',
  'opencode',
  'openclaw',
  'deepseek-harness',
  'gemini-cli',
  'antigravity-cli',
  'qwen-code',
  'kimi-code',
  'qoder-cli',
  'github-copilot-cli',
  'pi',
  'omp',
  'hermes',
  'minimax-code'
]

export type CodeCliId = (typeof CODE_CLI_IDS)[number]

/** A per-tool provider entry, keyed by providerId in `CodeCliToolState.providers`. */
export interface CliProviderConfig {
  /**
   * Unique model id ("providerId::modelId"), or null for the two legal
   * model-less states: the own-login placeholder and a Claude detailed-models
   * config with no common model.
   */
  modelId: UniqueModelId | null
  /** User-edited tool-specific config blob. */
  config?: Record<string, unknown>
  /** Sort order in the provider list (lower = first). */
  sortIndex?: number
}

/** Per-CLI-tool state: per-provider configs (keyed by providerId) + the active one. */
export interface CodeCliToolState {
  providers: Record<string, CliProviderConfig>
  /** Currently enabled providerId (single-select). */
  current: string | null
  /** Terminal app — an id from `code_cli.get_available_terminals`. */
  terminal?: string
  /** Legacy per-tool working directory and history, read when initializing the shared workspace. */
  directory?: string
  directoryHistory?: string[]
}

/** Code Mate state keyed by CLI id, or by preset id for ACP-only agents. */
export type CodeCliConfigs = Partial<Record<string, CodeCliToolState>>

export interface CodeCliWorkspace {
  directory?: string
  directoryHistory?: string[]
}

// ============================================================================
// WebSearch Compression Types (v2 - Flattened)
// ============================================================================

/**
 * Compression method type
 * Stored in chat.web_search.compression.method
 */
export type WebSearchCompressionMethod = 'none' | 'cutoff'

// ============================================================================
// File Processor Types
// ============================================================================

export const FILE_PROCESSOR_TYPES = ['api', 'builtin'] as const

export type FileProcessorType = (typeof FILE_PROCESSOR_TYPES)[number]

export const FILE_PROCESSOR_FEATURES = ['image_to_text', 'document_to_markdown'] as const

export type FileProcessorFeature = (typeof FILE_PROCESSOR_FEATURES)[number]

export const FILE_PROCESSOR_IDS = [
  'tesseract',
  'system',
  'local-document',
  'paddleocr',
  'local-paddleocr',
  'ovocr',
  'mineru',
  'doc2x',
  'minicpm',
  'mistral',
  'jina',
  'open-mineru'
] as const

export type FileProcessorId = (typeof FILE_PROCESSOR_IDS)[number]

export type FileProcessorOptions = {
  langs?: string[]
}

export type FileProcessorCapabilityOverride = {
  apiHost?: string
  modelId?: string
  formulaLevel?: 0 | 1 | 2
  mergeCrossPageForms?: boolean
}

export type FileProcessorCapabilityOverrides = Partial<Record<FileProcessorFeature, FileProcessorCapabilityOverride>>

export type FileProcessorOverride = {
  apiKeys?: string[]
  capabilities?: FileProcessorCapabilityOverrides
  options?: FileProcessorOptions
}

export type FileProcessorOverrides = Partial<Record<FileProcessorId, FileProcessorOverride>>

/** Region types for miniApps visibility */
export type MiniAppRegion = 'CN' | 'Global'

export type MiniAppRegionFilter = 'auto' | MiniAppRegion

/** User-configurable settings for BinaryManager's isolated mise install environment. */
export type BinaryInstallSettings = {
  githubMirror: string
  githubToken: string
  npmRegistry: string
  pipIndexUrl: string
  verifySignatures: boolean
}

/** A user-added custom tool definition persisted in the BinaryManager custom registry. */
export type CustomToolDefinition = {
  name: string
  tool: string
  requestedVersion?: string
}

export type { SkillSubscriptionSource } from '@shared/types/skillMarketplace'

export type AdvertisedRemoteEndpoint = DirectEndpoint & {
  /** Original validated input for display; transport endpoints omit this field. */
  inputUrl?: string
}

export type HtmlArtifactDefaultView = 'preview' | 'code'

export type ContextUsageDisplayFormat = 'compact' | 'exact'

export type {
  RedactionAuditRecord,
  RedactionAuditStatus,
  RedactionCategory,
  RedactionCustomRule,
  RedactionDistinctValueItem,
  RedactionFailureMode,
  RedactionFlowEdge,
  RedactionLayer,
  RedactionLayersConfig,
  RedactionLiveEvent,
  RedactionOverviewStats,
  RedactionRequestSourceType,
  RedactionRetentionDays,
  RedactionPreferences,
  RedactionSourceSummary,
  RedactionStorageMode,
  RedactionTimelineBucket,
  RedactionValueHitRecord,
  RedactionWhitelistItem
} from '../types/redaction'
