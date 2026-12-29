import type { ReactNode } from 'react'

import type { DiffFileSummary, DiffReviewTarget } from '@cherrystudio/protocol/ui/diff'
import type { DeleteMessageOptions, MessageDeleteAvailability } from '@renderer/hooks/chat/ChatWriteContext'
import type { SerializedError } from '@renderer/types/error'
import type { FileMetadata } from '@renderer/types/file'
import type { FileLocation } from '@renderer/types/fileLocation'
import type { InputFilePreview } from '@renderer/types/inputFilePreview'
import type { Citation, MessageUiState } from '@renderer/types/message'
import type { MessageExportTarget, MessageExportView } from '@renderer/types/messageExport'
import type { Topic } from '@renderer/types/topic'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import type { AgentTaskFlowKind } from '@shared/ai/agentSessionBackgroundTasks'
import type { AgentSessionDelivery, AgentSessionScheduledRun } from '@shared/ai/agentSessionDelivery'
import type { AutonomousTurnOrigin } from '@shared/ai/agentSessionTurnOrigin'
import type { LocalAgentTurnUsage } from '@shared/ai/localAgentUsage'
import type {
  ChatMessageStyle,
  MultiModelFoldDisplayMode,
  MultiModelGridPopoverTrigger,
  MultiModelMessageStyle,
  TranslateLangCode
} from '@shared/data/preference/preferenceTypes'
import type { AiUsageRecordMessageKind } from '@shared/data/types/aiUsageRecord'
import type { FileHandle } from '@shared/data/types/file'
import type {
  CherryMessagePart,
  CherryUIMessage,
  MessageSnapshot,
  MessageStats,
  MessageStatus,
  ModelSnapshot
} from '@shared/data/types/message'
import type { Model, UniqueModelId } from '@shared/data/types/model'
import type { TranslateLanguage } from '@shared/data/types/translate'
import type { ContextHandoffPartData } from '@shared/data/types/uiParts'
import type { OutputFor } from '@shared/ipc/types'
import type { FileUrlString } from '@shared/types/file'
import type { McpTool } from '@shared/types/mcp'

import type { MenuCommandBinding } from '../actions/bindMenu'
import type { ActionAvailabilityInput } from '../actions/menuPresentation'

export type { MessageUiState } from '@renderer/types/message'

export type SelectAllState = boolean | 'indeterminate'

// Lives in `@renderer/types/message` so data hooks can import it without
// reaching into the component layer; re-exported for component consumers.
export type { MessageListSelectAllPagination } from '@renderer/types/message'

export interface MessageListSelectionState {
  enabled: boolean
  isMultiSelectMode: boolean
  selectedMessageIds?: readonly string[]
  selectAllState?: SelectAllState
  selectAllDisabled?: boolean
  /** True while select-all is waiting for older message pages to finish loading. */
  isSelectAllLoading?: boolean
}

export interface MessageListRuntime {
  scrollToBottom: () => void
  locateMessage: (messageId: string) => void
  copyTopicImage: () => Promise<void>
  exportTopicImage: () => Promise<void>
}

export interface MessageRuntime {
  locateMessage: (highlight?: boolean) => void
  startEditing: () => void
}

export interface MessageGroupRuntime {
  locateMessage: (messageId: string) => void
}

export interface MessageSiblingInfo {
  group: Array<{ id: string; preview?: string }>
  activeIndex: number
}

export interface MessageActivityState {
  isProcessing: boolean
  isStreamTarget: boolean
  isApprovalAnchor: boolean
  isActiveTurnProcessing: boolean
  isStreamLive: boolean
}

export interface MessageActivityStore {
  getSnapshot: (message: MessageListItem) => MessageActivityState
  subscribe: (message: MessageListItem, listener: () => void) => () => void
}

export interface MessageFileView {
  displayName: string
  previewUrl?: FileUrlString
}

/**
 * A message attachment the user can open or preview.
 *
 * Carries a `FileHandle` rather than a path: Main owns path resolution, so no
 * renderer surface reconstructs one from the part's `file://` URL.
 */
export interface MessageAttachmentTarget {
  handle: FileHandle
  name: string
  ext: string
}

export interface MessageMenuExportOptions {
  image: boolean
  markdown: boolean
  markdown_reason: boolean
  notion: boolean
  yuque: boolean
  joplin: boolean
  obsidian: boolean
  siyuan: boolean
  docx: boolean
  plain_text: boolean
}

export interface MessageMenuConfig {
  confirmDeleteMessage: boolean
  enableDeveloperMode: boolean
  exportMenuOptions: MessageMenuExportOptions
}

/**
 * Backdrop the conversation image exports paint behind the captured messages.
 * The solid variant, not `--chat-message-well` itself: an export has no window behind
 * it, so it needs the tone the message well resolves to rather than the translucent
 * value, which would leave the PNG semi-transparent. The generic `--background`
 * default would make the export lighter than the conversation on screen.
 */
export const CHAT_CAPTURE_BACKDROP_VARIABLE = '--chat-message-well-solid'

export const defaultMessageMenuExportOptions: MessageMenuExportOptions = {
  image: false,
  markdown: false,
  markdown_reason: false,
  notion: false,
  yuque: false,
  joplin: false,
  obsidian: false,
  siyuan: false,
  docx: false,
  plain_text: false
}

export const defaultMessageMenuConfig: MessageMenuConfig = {
  confirmDeleteMessage: false,
  enableDeveloperMode: false,
  exportMenuOptions: defaultMessageMenuExportOptions
}

export interface MessageModelPickerRenderOptions {
  message: MessageListItem
  messageParts: CherryMessagePart[]
  trigger: ReactNode
  onOpenChange?: (open: boolean) => void
}

export interface MessageErrorDiagnosisStep {
  text: string
}

export interface MessageErrorDiagnosisResult {
  summary: string
  category: string
  explanation: string
  steps: MessageErrorDiagnosisStep[]
}

export interface MessageErrorDiagnosisInput {
  message: MessageListItem
  partId: string
  error: SerializedError
  language: string
}

export interface MessageUserProfile {
  id?: string
  avatarIcon?: ReactNode
  name?: string
  avatar?: string
}

export interface MessageToolApprovalMatch {
  part: CherryMessagePart
  state: string
  toolCallId: string
  messageId: string
  approvalId: string
  input?: unknown
}

export interface MessageToolApprovalInput {
  match: MessageToolApprovalMatch
  denialDelivery?: 'steer' | 'followUp'
  approved: boolean
  reason?: string
  updatedInput?: Record<string, unknown>
}

export interface MessageErrorDetailInput {
  message: MessageListItem
  partId: string
  error?: SerializedError
  localizedErrorMessage?: string
}

export interface OpenAgentToolFlowInput {
  toolCallId: string
  toolName?: string
  title?: string
  delegationSessionId?: string
  delegationAgentId?: string
  agentId?: string
  role?: string
  flowKind?: AgentTaskFlowKind
}

export type MessageInputFilePreview = InputFilePreview

export interface RemoveMessageErrorPartInput {
  messageId: string
  partId: string
}

export interface MessageListItem {
  /** Durable owner when this row is a segment of an execution. */
  sourceMessageId?: string
  /** True only when the source message was split into multiple or non-content timeline rows. */
  isFilteredSlice?: boolean
  isBeforeLatestRunInput?: boolean
  isRunBoundary?: boolean
  presentation?: 'content' | 'marker' | 'interrupted'
  showHeader?: boolean
  partIds?: readonly string[]
  id: string
  role: CherryUIMessage['role']
  assistantId?: string
  topicId: string
  parentId?: string | null
  /** Display-only group for adjacent imported replies and process records; every original ID stays selectable. */
  historicalProcessGroupId?: string
  isImportedHistory?: boolean
  createdAt: string
  updatedAt?: string
  status: MessageStatus
  modelId?: string
  /** Resolved display model identity (the answered model when routed, else the selected snapshot). */
  model?: ModelSnapshot
  /** Producing-author snapshot (assistant|agent, model nested) frozen at creation. */
  messageSnapshot?: MessageSnapshot
  siblingsGroupId?: number
  isActiveBranch?: boolean
  localTurnUsage?: LocalAgentTurnUsage
  stats?: MessageStats
  delivery?: AgentSessionDelivery
  wakeupKind?: 'mcp-task' | 'mcp-events'
  /** A forked copy of a task run's report, which has no delivery. */
  scheduledRunReport?: AgentSessionScheduledRun
  waitingForModel?: boolean
  turnOrigin?: AutonomousTurnOrigin
  mentions?: Array<{
    id: string
    name: string
    provider: string
    group?: string
  }>
  /** Derived from the message's hidden `data-clear` part. */
  isContextBoundary?: boolean
  /** Derived from the message's hidden `data-handoff` part on agent switches. */
  contextHandoff?: ContextHandoffPartData
}

/**
 * The message topology the anchor rail derives its turns from — deliberately
 * the complete set of fields it may read.
 *
 * Streaming rewrites message content and array identity on every chunk but
 * never the topology, so projecting onto these fields lets the rail keep a
 * referentially stable `messages` prop and skip the render entirely. Reading
 * any other field from the rail means widening this type first, which is a
 * compile error rather than a silently stale render.
 */
export interface AnchorMessage {
  id: string
  role: MessageListItem['role']
  isActiveBranch?: boolean
  isContextBoundary?: boolean
  /** Set on a task run's report, which previews as its marker instead of its text. */
  reportRun?: AgentSessionScheduledRun
}

export interface MessageRenderConfig {
  subagentListTitle?: string
  presentation?: 'standard' | 'simplified'
  userName: string
  narrowMode: boolean
  messageStyle: ChatMessageStyle
  messageFont: string
  fontSize: number
  renderInputMessageAsMarkdown: boolean
  userMessageDefaultExpanded: boolean
  codeFancyBlock: boolean
  thoughtAutoCollapse: boolean
  collapseCompletedToolHistory: boolean
  /** Open tool groups and the finished process by default, so each step reads without a click. */
  expandToolSteps: boolean
  /** Open running (live) nested tool groups by default; Agent keeps them visible while the turn runs. */
  expandLiveToolSteps: boolean
  /** Keep intermediate assistant text outside process groups while a turn is actively running. */
  keepLiveIntermediateAssistantText?: boolean
  keepIntermediateAssistantText: boolean
  mathEnableSingleDollar: boolean
  showMessageOutline: boolean
  /** Off hides the header of bubble-style assistant messages; side-by-side replies and selection keep the model. */
  showMessageHeader: boolean
  showEstimatedTokens: boolean
  multiModelMessageStyle: MultiModelMessageStyle
  multiModelFoldDisplayMode: MultiModelFoldDisplayMode
  multiModelGridColumns: number
  multiModelGridPopoverTrigger: MultiModelGridPopoverTrigger
}

export const defaultMessageRenderConfig: MessageRenderConfig = {
  userName: '',
  narrowMode: false,
  messageStyle: 'bubble',
  messageFont: 'system',
  fontSize: 14,
  renderInputMessageAsMarkdown: false,
  userMessageDefaultExpanded: false,
  codeFancyBlock: true,
  thoughtAutoCollapse: true,
  collapseCompletedToolHistory: true,
  expandToolSteps: false,
  expandLiveToolSteps: false,
  keepIntermediateAssistantText: false,
  mathEnableSingleDollar: false,
  showMessageOutline: false,
  showMessageHeader: true,
  showEstimatedTokens: false,
  multiModelMessageStyle: 'horizontal',
  multiModelFoldDisplayMode: 'expanded',
  multiModelGridColumns: 2,
  multiModelGridPopoverTrigger: 'click'
}

export type MessageRenderConfigUpdate = Partial<
  Pick<MessageRenderConfig, 'multiModelGridColumns' | 'multiModelGridPopoverTrigger' | 'multiModelFoldDisplayMode'>
>

/**
 * Layered streaming state. `historyPartsByMessageId` holds the persisted
 * parts used by the sealed history render layer (it never sees per-frame
 * stream snapshots); `liveMessageIds` marks the mutable streaming tail.
 */
export interface MessageStreamingLayers {
  historyPartsByMessageId: MessagePartRows
  liveMessageIds: readonly string[]
}

export interface MessageTailSlot {
  messageId: string
  content: ReactNode
}

export interface MessageTurnDiffSummary {
  turnId: string
  partial: boolean
  files: readonly DiffFileSummary[]
  totalAdditions: number
  totalDeletions: number
}

export interface MessageTurnDiffStore {
  hasTurnDiff: (messageId: string) => boolean
  subscribe: (messageId: string, listener: () => void) => () => void
  getSnapshot: (messageId: string) => MessageTurnDiffSummary | undefined
}

export interface MessageListState {
  topic: Topic
  messages: MessageListItem[]
  partsByMessageId: MessagePartRows
  /** When provided, streaming updates stay isolated from historical message subtrees. */
  streamingLayers?: MessageStreamingLayers
  beforeList?: ReactNode
  /** Transient presentation inside the scroller, excluded from history actions and exports. */
  afterMessages?: ReactNode
  /** Optional adapter-owned content rendered after one message's body. */
  messageTail?: MessageTailSlot
  /** Optional adapter-owned content rendered above the list group that opens with this message. */
  messageHead?: MessageTailSlot
  /** Optional adapter-owned footer nodes keyed by message id (for example, first-turn activity summaries). */
  messageFooters?: ReadonlyMap<string, ReactNode>
  /** Optional per-message turn diff subscription store used by message-footer deliverables and diff cards. */
  turnDiffStore?: MessageTurnDiffStore
  /** Renders the live turn's processing status inline, replacing the default placeholder. Receives
   *  that placeholder as a fallback, so an override (e.g. an ephemeral agent api-retry line) can take
   *  over while active and fall back to the placeholder otherwise. Called only in the message that owns
   *  the live turn. */
  activeTurnStatus?: (placeholder: ReactNode) => ReactNode
  isInitialLoading?: boolean
  isMessagesStale?: boolean
  hasOlder?: boolean
  messageNavigation: string
  estimateSize: number
  overscan: number
  loadOlderDelayMs: number
  loadingResetDelayMs: number
  listKey?: string
  renderConfig: MessageRenderConfig
  menuConfig?: MessageMenuConfig
  selection?: MessageListSelectionState
  editingMessageId?: string | null
  translationLanguages?: TranslateLanguage[]
  translationLanguagesStatus?: 'loading' | 'error' | 'ready'
  getMessageUiState?: (messageId: string) => MessageUiState
  getMessageSiblings?: (messageId: string) => MessageSiblingInfo | null
  isAgentToolFlowActive?: (toolCallId: string) => boolean
  messageActivityStore?: MessageActivityStore
  getMessageActivityState?: (message: MessageListItem) => MessageActivityState
  isMessageTranslating?: (messageId: string) => boolean
  getFileView?: (file: Pick<FileMetadata, 'origin_name' | 'ext' | 'created_at'>) => MessageFileView
  isToolAutoApproved?: (tool: Pick<McpTool, 'id' | 'serverId' | 'name'>, allowedTools?: string[]) => boolean
  getTranslationLanguageLabel?: (
    language: TranslateLangCode | TranslateLanguage | null,
    withEmoji?: boolean
  ) => string | undefined
}

/** Shared list mechanics; page adapters provide data and capabilities, not separate geometry or loading timing. */
export const DEFAULT_MESSAGE_LIST_CONFIG = {
  estimateSize: 400,
  overscan: 6,
  loadOlderDelayMs: 0,
  loadingResetDelayMs: 600
} as const satisfies Pick<MessageListState, 'estimateSize' | 'overscan' | 'loadOlderDelayMs' | 'loadingResetDelayMs'>

export interface MessageListActions {
  openMcpApp?: (messageId: string, toolCallId: string, requestId: string) => Promise<OutputFor<'mcp.app.open'>>
  addGeneratedImageToComposer?: (image: { url: string; name: string }) => void | Promise<void>
  /** Sends `text` as the user's next message; resolves false when the conversation did not accept it. */
  sendMessage?: (text: string) => Promise<boolean>
  openForkSourceSession?: (sessionId: string) => Promise<void>
  /** Sends again a user message (status `paused`) that the runtime withdrew before the agent received it. */
  resendUnsentMessage?: (message: MessageListItem) => void
  /** Moves such a withdrawn user message back into the composer. */
  editUnsentMessage?: (message: MessageListItem) => void
  loadOlder?: () => void
  bindRuntime?: (runtime: MessageListRuntime) => void | (() => void)
  bindMessageRuntime?: (messageId: string, runtime: MessageRuntime) => void | (() => void)
  bindMessageGroupRuntime?: (messageIds: string[], runtime: MessageGroupRuntime) => void | (() => void)
  locateMessage?: (messageId: string, highlight?: boolean) => void
  startNewContext?: () => void
  saveCodeBlock?: (data: { msgBlockId: string; originalContent: string; newContent: string }) => void | Promise<void>
  saveTextFile?: (fileName: string, content: string) => string | null | void | Promise<string | null | void>
  saveImage?: (fileName: string, dataUrl: string) => boolean | Promise<boolean>
  saveToKnowledge?: (message: MessageExportView) => void | Promise<void>
  exportMessageAsMarkdown?: (message: MessageExportView, includeReasoning?: boolean) => void | Promise<void>
  exportToNotes?: (message: MessageExportView) => void | Promise<void>
  exportToWord?: (markdown: string, title: string) => void | Promise<void>
  exportToNotion?: (message: MessageExportView) => void | Promise<void>
  exportToYuque?: (message: MessageExportView) => void | Promise<void>
  exportToObsidian?: (message: MessageExportView) => void | Promise<void>
  exportToJoplin?: (message: MessageExportView) => void | Promise<void>
  exportToSiyuan?: (message: MessageExportView) => void | Promise<void>
  openArtifactFile?: (path: string, location?: FileLocation) => void | Promise<void>
  openDiagnosticReport?: (description?: string) => void
  resolvePath?: (path: string) => string
  previewInputFile?: (input: MessageInputFilePreview) => void | Promise<void>
  isDirectory?: (path: string) => Promise<boolean>
  openFile?: (target: MessageAttachmentTarget) => void | Promise<void>
  openPath?: (path: string) => void | Promise<void>
  openCitationsPanel?: (data: { citations: Citation[] }) => void
  isAgentToolFlowActive?: (toolCallId: string) => boolean
  openAgentToolFlow?: (input: OpenAgentToolFlowInput) => void
  openDiffReview?: (target?: DiffReviewTarget) => void
  openBrowserUrl?: (url: string) => void
  openExternalUrl?: (url: string, options?: { preserveDefaultRouting?: boolean }) => void | Promise<void>
  navigateToRoute?: (target: { path: string; query?: Record<string, string> }) => void | Promise<void>
  openUserProfile?: () => void | Promise<void>
  /** Opens or closes the profile of the conversation's current Assistant or Agent. */
  toggleAuthorProfile?: () => void
  copyText?: (text: string, options?: { successMessage?: string; emptyMessage?: string }) => void | Promise<void>
  copyRichContent?: (
    content: { plainText: string; html: string; customFormats?: Record<string, string> },
    options?: { successMessage?: string }
  ) => void | Promise<void>
  copyImage?: (blob: Blob, options?: { successMessage?: string }) => void | Promise<void>
  exportTableAsExcel?: (data: string[][]) => boolean | Promise<boolean>
  notifyInfo?: (message: string) => void
  notifySuccess?: (message: string) => void
  notifyWarning?: (message: string) => void
  notifyError?: (message: string) => void
  previewFile?: (target: MessageAttachmentTarget, opener?: HTMLElement) => void | Promise<void>
  abortTool?: (toolId: string) => boolean | Promise<boolean>
  subscribeToolProgress?: (
    toolId: string,
    onProgress: (progress: number) => void,
    topicId?: string
  ) => void | (() => void)
  respondToolApproval?: (input: MessageToolApprovalInput) => void | Promise<void>
  diagnoseMessageError?: (
    input: MessageErrorDiagnosisInput
  ) => Promise<MessageErrorDiagnosisResult | string | null | undefined>
  removeMessageErrorPart?: (input: RemoveMessageErrorPartInput) => void | Promise<void>
  openErrorDetail?: (input: MessageErrorDetailInput) => void | Promise<void>
  navigateErrorTarget?: (target: string) => void | Promise<void>
  renderLocalAgentUpgrade?: () => ReactNode
  renderCompactionRecoveryActions?: (message: MessageListItem) => ReactNode
  requestTranslationLanguages?: () => void
  retryTranslationLanguages?: () => void
  translateMessage?: (messageId: string, language: TranslateLanguage, sourceText: string) => void | Promise<void>
  abortMessageTranslation?: (messageId: string) => void | Promise<void>
  removeMessageTranslation?: (messageId: string) => void | Promise<void>
  renderRegenerateModelPicker?: (options: MessageModelPickerRenderOptions) => ReactNode
  selectMessage?: (messageId: string, selected: boolean) => void
  toggleSelectAllMessages?: (checked: boolean) => void
  toggleMultiSelectMode?: (enabled: boolean) => void
  copySelectedMessages?: (messageIds?: readonly string[]) => void | Promise<void>
  saveSelectedMessages?: (messageIds?: readonly string[]) => void | Promise<void>
  exportSelectedMessages?: (
    messageIds: readonly string[] | undefined,
    target: MessageExportTarget
  ) => void | Promise<void>
  deleteSelectedMessages?: (messageIds?: readonly string[]) => void | Promise<void>
  updateMessageUiState?: (messageId: string, updates: MessageUiState) => void
  updateRenderConfig?: (updates: MessageRenderConfigUpdate) => void
  messagePermissions?: {
    subscribe: (message: MessageListItem, listener: () => void) => () => void
    getSnapshot: (message: MessageListItem) => boolean | string | null | undefined
  }
  canEditMessage?: (message: MessageListItem) => boolean
  editLabel?: string
  editMessage?: (messageId: string, parts: CherryMessagePart[]) => void | Promise<void>
  /** Open the inline editor for a message. Absent = editing unavailable (read-only embeds). */
  startEditing?: (
    message: MessageListItem,
    parts: CherryMessagePart[],
    options?: { lockedMentionedModels?: Model[] }
  ) => void
  /** Presentation eligibility for deleting this message on this surface. Absent = every message the action supports. */
  canDeleteMessage?: (message: MessageListItem) => boolean
  getMessageDeleteAvailability?: (messageId: string) => MessageDeleteAvailability
  deleteMessage?: (messageId: string, options?: DeleteMessageOptions) => void | Promise<void>
  startMessageBranch?: (messageId: string) => void | Promise<void>
  forkSession?: {
    menu?: (message: MessageListItem) => MenuCommandBinding | undefined
    label: string
    availability: (message: MessageListItem) => ActionAvailabilityInput
    run: (messageId: string) => void | Promise<void>
  }
  copyBranchToNewTopic?: (messageId: string) => void | Promise<void>
  setActiveBranch?: (messageId: string) => void | Promise<void>
  deleteMessageGroup?: (messageIds: readonly string[]) => void | Promise<void>
  deleteMessageGroupWithConfirm?: (messageIds: readonly string[]) => void | Promise<void>
  regenerateMessage?: (messageId: string) => void | Promise<void>
  /** Regenerate a specific reply with an explicit model (per-reply retry identity). */
  regenerateMessageUsingModel?: (messageId: string, modelId: UniqueModelId) => void | Promise<void>
}

export interface MessageListMeta {
  selectionLayer: boolean
  userProfile?: MessageUserProfile
  assistantProfile?: MessageUserProfile
  /** Per-agent profiles keyed by agent id so inline subagent replies render with their own avatar and name. */
  authorProfiles?: ReadonlyMap<string, MessageUserProfile>
  /** Current avatars keyed by author id; absent authors retain their message snapshot. */
  authorAvatars?: ReadonlyMap<string, string>
  assistantAvatarSources?: ReadonlyMap<string, string>
  /** Compact 15px agent badge icon for inline subagent task rows. */
  subagentBadgeIcon?: ReactNode
  /** Resolved active session model label fallback for inline subagent task rows. */
  activeModelLabel?: string
  imageExportFileName?: string
  /** Usage-record partition this surface's messages belong to. Defaults to 'chat'. */
  aiUsageMessageKind?: AiUsageRecordMessageKind
}

export interface MessageListProviderValue {
  state: MessageListState
  actions: MessageListActions
  meta: MessageListMeta
}
