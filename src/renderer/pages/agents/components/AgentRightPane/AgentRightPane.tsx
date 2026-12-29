import { ArrowLeft, GitBranch } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import {
  Activity,
  createContext,
  lazy,
  memo,
  Suspense,
  use,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { AgentSessionPluginProvider } from '@cherrystudio/plugin-sdk/host'
import {
  type AgentSessionActions,
  type AgentSessionScope,
  formatWorkspaceEnvironmentName
} from '@cherrystudio/plugin-sdk/ui/agent'
import type { DiffReviewTarget } from '@cherrystudio/protocol/ui/diff'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  Button,
  CircularProgress,
  ConfirmDialog,
  Tooltip
} from '@cherrystudio/ui'
import { loggerService } from '@logger'
import { AgentContextUsageSummary } from '@renderer/components/chat/agent/AgentContextUsageSummary'
import { ContextUsageMeter } from '@renderer/components/chat/contextUsage'
import { KeyedMessageActivityStore } from '@renderer/components/chat/messages/hooks/useMessageActivityState'
import MessageList from '@renderer/components/chat/messages/MessageList'
import { MessageListProvider } from '@renderer/components/chat/messages/MessageListProvider'
import type { MessageInputFilePreview, MessageStreamingLayers } from '@renderer/components/chat/messages/types'
import {
  type ArtifactPaneFileSelection,
  ArtifactPaneView,
  getArtifactPaneSelectionPath,
  resolveArtifactPaneFileSelection
} from '@renderer/components/chat/panes/ArtifactPane'
import { getPathBasename } from '@renderer/components/chat/panes/artifactPanePath'
import { AgentProfilePane, PROFILE_PANE_ID } from '@renderer/components/chat/panes/profile'
import {
  createResourcePaneCapability,
  RESOURCE_PANE_TAB,
  type ResourcePaneConfig,
  ResourcePaneLocateOpener,
  RightPanel,
  type RightPanelCapability,
  type RightPanelComponentProps,
  type RightPanelComposition,
  RightPanelHeaderControls,
  RightPanelProvider,
  type RightPanelReadiness,
  RightPanelViewport,
  useRightPanelActions,
  useRightPanelState
} from '@renderer/components/chat/panes/Shell'
import {
  ARTIFACT_MISSING_WORKSPACE_TREE_OPTIONS,
  isSelectableFileNode,
  useArtifactFileTreeModel
} from '@renderer/components/chat/panes/useArtifactFileTreeModel'
import { useArtifactPanePreviewNavigation } from '@renderer/components/chat/panes/useArtifactPanePreviewNavigation'
import { EmptyState } from '@renderer/components/chat/primitives'
import type { ResourceListRevealRequest } from '@renderer/components/chat/resourceList/base'
import { BottomPaneHost } from '@renderer/components/chat/shell/BottomPaneHost'
import {
  ARTIFACT_RIGHT_PANE_DEFAULT_WIDTH,
  getRightPaneWindowCacheKey
} from '@renderer/components/chat/shell/paneLayout'
import type { RightPaneSizingPolicy } from '@renderer/components/chat/shell/RightPaneHost'
import ComposerFloatingCapsule from '@renderer/components/composer/ComposerFloatingCapsule'
import { type DiffReviewTargetRequest, LazyDiffReviewPanel } from '@renderer/components/diff/LazyDiffReviewPanel'
import type { DiffLineComment } from '@renderer/components/diff/StyledDiffView'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import type { CommittedLineComment } from '@renderer/components/FileEditor'
import { FilePreviewNavigationProvider, hasRenderedFilePreview } from '@renderer/components/FilePreview'
import { OverflowTooltip } from '@renderer/components/OverflowTooltip'
import type { PluginRightPanelCapability } from '@renderer/components/plugins/usePluginRightPanelCapabilities'
import { usePluginRightPanelCapabilities } from '@renderer/components/plugins/usePluginRightPanelCapabilities'
import { letters, StreamStyleContext } from '@renderer/components/StreamText'
import { TerminalResourcesProvider } from '@renderer/components/terminal/TerminalResourcesProvider'
import type { WebviewAnnotationSavedPayload } from '@renderer/components/WebviewAnnotationControls'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { ProjectionReaderProvider } from '@renderer/hooks/agent/ProjectionReaderProvider'
import { useAgent } from '@renderer/hooks/agent/useAgent'
import { useAgentChildProjection } from '@renderer/hooks/agent/useAgentChildProjection'
import { useAgentDesktopControls } from '@renderer/hooks/agent/useAgentDesktopControls'
import { useAgentSessionBackgroundTasks } from '@renderer/hooks/agent/useAgentSessionBackgroundTasks'
import { useAgentSessionCompaction } from '@renderer/hooks/agent/useAgentSessionCompaction'
import { useAgentSessionContextUsage } from '@renderer/hooks/agent/useAgentSessionContextUsage'
import { useAgentSessionCost } from '@renderer/hooks/agent/useAgentSessionCost'
import { useAgentSessionStreamTopic } from '@renderer/hooks/agent/useAgentSessionStreamTopic'
import { useAgentSessionTaskEvents } from '@renderer/hooks/agent/useAgentSessionTaskEvents'
import { useAgentToolParts } from '@renderer/hooks/agent/useAgentToolParts'
import { useLocalAgentSessionInfo } from '@renderer/hooks/agent/useLocalAgentSessionInfo'
import { useSession } from '@renderer/hooks/agent/useSession'
import { type TaskConversation, useTaskConversations } from '@renderer/hooks/agent/useTaskRuns'
import { ToolChangesContext } from '@renderer/hooks/agent/useToolChanges'
import { useCurrentTabId } from '@renderer/hooks/tab'
import { useAgentSessionParts } from '@renderer/hooks/useAgentSessionParts'
import { useDirectoryTree } from '@renderer/hooks/useDirectoryTree'
import { type FileEditSession, useFileEditSession } from '@renderer/hooks/useFileEditSession'
import { useModelById } from '@renderer/hooks/useModel'
import { useToolResult } from '@renderer/hooks/useToolResult'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { agentBrowserRuntimeService } from '@renderer/services/AgentBrowserRuntimeService'
import { messageProjectionService } from '@renderer/services/aiTransport'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import type { FileLocation } from '@renderer/types/fileLocation'
import { type ComposerFileReference, SELECTION_EXCERPT_MAX_LENGTH } from '@renderer/types/selectionReference'
import { type Topic, TopicType } from '@renderer/types/topic'
import { buildAgentFileWorkspaceKey } from '@renderer/utils/agentSession'
import { formatErrorMessage } from '@renderer/utils/error'
import { getFileMetadataByPath, readTextFile } from '@renderer/utils/file'
import { expandHomeRelativePath, resolveWorkspaceFilePath } from '@renderer/utils/filePath'
import { getFilePreviewExtension, normalizeFilePreviewPath } from '@renderer/utils/filePreview'
import { type MessagePartRows, messagePartEntries, messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { openFileTarget } from '@renderer/utils/openFileTarget'
import type { AgentSessionBackgroundTasks } from '@shared/ai/agentSessionBackgroundTasks'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { normalizeSubagentDelegation } from '@shared/ai/agentSubagentDelegation'
import { isDeferredToolOutput } from '@shared/ai/transport'
import { getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentWorkspaceType } from '@shared/data/api/schemas/agentWorkspaces'
import type { CherryUIMessage } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { WEBVIEW_ANNOTATION_LIMITS } from '@shared/types/webviewAnnotation'
import { resolveSafeExternalUrl } from '@shared/utils/externalUrlSafety'
import { createFilePathHandle, toSafeFileUrl, type TreeDirRoot } from '@shared/utils/file'
import { formatAgentWebviewAnnotationPrompt } from '@shared/utils/webviewAnnotations'
import { WebviewSecurityProfile } from '@shared/utils/webviewSecurity'

import { SessionChangeIndex, createBuiltInSessionDiffSource, isAgentDiffToolPart } from '../../diff/agentTurnDiffModel'
import { SessionChangesContext, useSessionChanges } from '../../diff/useSessionChanges'
import { useAgentMessageListProviderValue } from '../../messages/agentMessageListAdapter'
import { resolvePluginWorkspaceScope } from '../../pluginWorkspaceScope'
import { AgentBackgroundTaskSegment } from '../AgentSessionBackgroundTasks'
import { AgentStatusCapsulePopover } from '../AgentStatusCapsulePopover'
import { AgentBrowserView } from './AgentBrowserView'
import { useOverviewNavigation } from './AgentOverviewQuickNav'
import { AgentResourceHeaderControls, AgentResourceHeaderMenu, useResourceTabPrefix } from './AgentResourceHeaderSlot'
import {
  type AgentPreviewUrlCandidate,
  type AgentPreviewUrlFrontier,
  type AgentRightPaneStatus,
  type AgentRunLiveness,
  type AgentRunTask,
  type AgentTaskFlowKind,
  type AgentTaskInspectorModel,
  type AgentToolFlowOpenInput,
  type AgentToolFlowProjection,
  buildAgentRightPaneStatus,
  buildAgentTaskInspectorModel,
  buildAgentToolFlowProjection,
  findAgentPreviewUrlCandidates,
  findAgentToolFlowMeta,
  getAgentPreviewUrlFrontier,
  isAgentFlowPart,
  isAgentPreviewPart,
  isAgentStatusPart,
  isAgentPreviewUrlSourceAfterFrontier,
  resolveAgentTaskFlowKind
} from './agentRightPaneProjection'
import { AgentSessionDetailsProvider } from './AgentSessionDetails'
import {
  AgentPlanTaskList,
  AgentRunTaskStopsProvider,
  AgentSessionDetailsSections
} from './AgentSessionDetailsSections'
import { AgentShellFlowView, AgentWorkflowPendingView } from './AgentShellFlowView'
import { useSessionDelegationsIndicator } from './AgentSubagentsPane'
import { AgentSubscriptionUsage } from './AgentSubscriptionUsage'
import {
  type AgentWorkbenchContextValue,
  AgentWorkbenchProvider,
  buildFileTabKey,
  useAgentWorkbench,
  useOptionalAgentWorkbench,
  type WorkbenchFlowTabKind,
  type WorkbenchFlowTabMeta,
  type WorkbenchOpenTab
} from './AgentWorkbenchContext'
import { AgentWorkbenchCustomizeDialog } from './AgentWorkbenchCustomizeDialog'
import { AgentWorkbenchGroupPane } from './AgentWorkbenchGroupPane'
import { AgentWorkbenchDockOverlay } from './AgentWorkbenchHeader'
import { AgentWorkbenchLauncher } from './AgentWorkbenchLauncher'
import { WORKBENCH_LAUNCHER_PANE_ID } from './agentWorkbenchModel'
import { AgentWorkbenchShortcuts } from './AgentWorkbenchShortcuts'
import { getTabGroup, type WorkbenchDockGroup } from './agentWorkbenchTabLayout'
import { AgentWorkbenchToolbar } from './AgentWorkbenchToolbar'
import { AgentWorkspaceOpenShortcut } from './AgentWorkspaceOpenShortcut'
import { getAutomationsIndicator } from './SessionAutomationsSection'
import { SessionMcpActivityProvider, useOptionalSessionMcpActivity } from './SessionMcpConnectorsSection'
import { SubagentConfigDialog } from './SubagentConfigDialog'
import { useAgentPreviewUrl } from './useAgentPreviewUrl'
import { useAgentSessionDetails } from './useAgentSessionDetails'
import { useSessionDelegations } from './useSessionDelegations'
import {
  isWorkbenchRightWidthCustomized,
  resolveWorkbenchRightWidth,
  WORKBENCH_BOTTOM_CLOSE_DRAG_OVERSHOOT,
  WORKBENCH_BOTTOM_CONVERSATION_MIN_HEIGHT,
  WORKBENCH_BOTTOM_DEFAULT_RATIO,
  WORKBENCH_BOTTOM_MIN_HEIGHT,
  WORKBENCH_RIGHT_CONVERSATION_MIN_WIDTH,
  WORKBENCH_RIGHT_MIN_WIDTH
} from './workbenchDockLayout'

// ── Agent-specific composition over the generic right panel ─────────────────

const logger = loggerService.withContext('AgentRightPane')
const FLOW_TAB_PREFIX = 'flow:'
const FILES_PANE_ID = 'files'
const FALLBACK_TIMESTAMP = '1970-01-01T00:00:00.000Z'
const MAX_DIFF_CONTEXT_FILE_BYTES = 512 * 1024

/** HTML artifacts open in the browser pane instead of the file preview. */
function toBrowsableHtmlUrl(filePath: string): string | null {
  const extension = getFilePreviewExtension(filePath)
  if (extension !== 'html' && extension !== 'htm') return null
  const absolutePath = AbsoluteFilePathSchema.safeParse(filePath)
  return absolutePath.success ? toSafeFileUrl(absolutePath.data, extension) : null
}

const TerminalPane = lazy(() =>
  import('@renderer/components/terminal/TerminalPane').then((module) => ({ default: module.TerminalPane }))
)
const TracePane = lazy(() =>
  import('@renderer/components/chat/trace/TracePane').then((module) => ({ default: module.TracePane }))
)

/** Any non-ignored entry counts: a directory-only workspace is still browsable by expanding it. */
function containsEntry(root: TreeDirRoot | null): boolean {
  return (root?.childCount ?? 0) > 0
}

function getFlowTabValue(toolCallId: string): string {
  return `${FLOW_TAB_PREFIX}${toolCallId}`
}

function getFlowTabTitle(input: AgentToolFlowOpenInput): string {
  return input.title?.trim() || input.toolName?.trim() || input.toolCallId
}

function findDeferredToolResult(partsByMessageId: MessagePartRows, toolCallId: string | undefined) {
  if (!toolCallId) return undefined

  for (const [, parts] of messagePartEntries(partsByMessageId)) {
    for (const part of parts) {
      const source = part as unknown as { toolCallId?: unknown; output?: unknown }
      if (source.toolCallId !== toolCallId) continue
      return isDeferredToolOutput(source.output) ? source.output.$deferredToolResult : undefined
    }
  }

  return undefined
}

function isSameFileSelection(
  current: ArtifactPaneFileSelection | null,
  next: ArtifactPaneFileSelection | null
): boolean {
  if (!current || !next) return current === next
  return (
    current.workspacePath === next.workspacePath &&
    current.filePath === next.filePath &&
    (current.previewType ?? 'artifact') === (next.previewType ?? 'artifact') &&
    Boolean(current.readOnly) === Boolean(next.readOnly)
  )
}

interface AgentFlowTab {
  toolCallId: string
  toolName?: string
  title: string
  sourceSessionId?: string
  delegationSessionId?: string
  delegationAgentId?: string
  agentId?: string
  role?: string
  flowKind?: WorkbenchFlowTabKind
  status?: AgentRunTask['status']
}

interface AgentRightPaneMeta {
  runtimeType?: string
  subscriptionUsageRevision?: string
  sessionId?: string
  sessionName?: string
  /** Container-level trace id for the session. When developer mode is on, the Trace tab renders this trace tree. */
  traceId?: string
  agentId?: string
  agentName?: string
  agentAvatar?: string
  conversationState: AgentConversationState
  workspaceId?: string
  workspacePath?: string
  workspaceName?: string
  environment?: AgentSessionEntity['environment']
  workspaceType?: AgentWorkspaceType
  browserEnabled?: boolean
  /** Active model — supplies the context-usage denominator and guards against stale readings. */
  model?: Model
  /** Resolved local CLI model name for right-pane displays. */
  localModelName?: string
  /** Switches the session's model, asking first when the session already has messages. */
  onModelChange?: (model: Model) => void
}

interface AgentRightPaneRuntime {
  previewParts: MessagePartRows
  messages: CherryUIMessage[]
  hasOlder?: boolean
  partsByMessageId: MessagePartRows
  browserUrl: string | null
  browserProfile:
    | typeof WebviewSecurityProfile.AgentBrowser
    | typeof WebviewSecurityProfile.AgentDevPreview
    | typeof WebviewSecurityProfile.AgentHtmlArtifact
  openBrowserUrl: (url: string) => void
  acceptDetectedBrowserUrl: (url: string | null, source: AgentPreviewUrlCandidate | null) => void
}

interface ExplicitBrowserBaseline {
  liveCandidateKeys: Set<string>
  candidateKeys: Set<string>
  openedAt: number
  sessionId?: string
  frontier: AgentPreviewUrlFrontier | null
  waitingForHistory: boolean
  url: string
}

const IDLE_FILE_SESSION: FileEditSession = {
  status: 'idle',
  documentEpoch: 0,
  readOnly: true,
  savedContent: '',
  saveCount: 0,
  draft: '',
  isDirty: false,
  isSaving: false,
  conflict: false,
  metadataRecoveryPending: false,
  setDraft: () => {},
  discard: () => Promise.resolve(),
  reload: () => Promise.resolve(),
  refresh: () => Promise.resolve(),
  keepDraft: () => Promise.resolve(),
  flush: () => Promise.resolve(),
  prepareMutation: () => Promise.reject(new Error('File session is idle'))
}

function FileTabEditSessionBridge({
  tabKey,
  editPath,
  sessionId,
  autoSave,
  sessionsRef,
  onVersionBump
}: {
  tabKey: string
  editPath: ReturnType<typeof getArtifactPaneSelectionPath>
  sessionId: string | undefined
  autoSave: boolean
  sessionsRef: { current: Map<string, FileEditSession> }
  onVersionBump: () => void
}) {
  const handle = useMemo(() => createFilePathHandle(editPath), [editPath])
  const session = useFileEditSession(handle, `agent-artifact:${sessionId}`, { autoSave })
  sessionsRef.current.set(tabKey, session)

  useLayoutEffect(() => {
    sessionsRef.current.set(tabKey, session)
    onVersionBump()
  }, [
    tabKey,
    sessionsRef,
    onVersionBump,
    session,
    session.status,
    session.isDirty,
    session.isSaving,
    session.conflict,
    session.documentEpoch,
    session.saveError,
    session.metadataRecoveryPending
  ])

  useLayoutEffect(() => {
    const map = sessionsRef.current
    return () => {
      if (map.get(tabKey) === session) {
        map.delete(tabKey)
      }
    }
  }, [sessionsRef, tabKey, session])

  return null
}

const EMPTY_COMMITTED_LINE_COMMENTS_BY_PATH: Readonly<Record<string, readonly CommittedLineComment[]>> = {}

function toCommittedCommentPathKey(path: string): string {
  try {
    return normalizeFilePreviewPath(path)
  } catch {
    return path
  }
}

interface AgentRightPaneFileState {
  editMode: AgentFileEditorMode
  getFileEditMode: (file: ArtifactPaneFileSelection | null) => AgentFileEditorMode
  fileSession: FileEditSession
  getFileEditSession: (file: ArtifactPaneFileSelection | null) => FileEditSession
  /** Open file tabs; `previewFileSelection` is the active one. */
  fileTabs: ArtifactPaneFileSelection[]
  previewFileSelection: ArtifactPaneFileSelection | null
  selectedFile: string | null
  fileTreeExpandedIds: ReadonlySet<string>
  fileTreeSearchKeyword: string
  workspacePath?: string
  committedLineCommentsByPath: Readonly<Record<string, readonly CommittedLineComment[]>>
}

type AgentFileEditorMode = 'preview' | 'edit'
/** A file that is not open yet gets a new tab after the active one; an open file activates its tab. */
/** `closeActive` removes the active tab first; a `null` selection always closes it and activates its neighbour. */
type RequestFileSelection = (
  selection: ArtifactPaneFileSelection | null,
  onAccepted?: () => void,
  closeActive?: boolean,
  onCancelled?: () => void
) => void
export type AgentFileNavigationRequest = (transition: () => void) => void

export interface DelegatedSessionRenderProps {
  sessionId: string
  agentId?: string
  active: boolean
  previousFlowTab?: { toolCallId: string; title: string } | null
  onGoBack?: () => void
}

interface AgentRightPaneActions {
  isAgentToolFlowActive: (toolCallId: string) => boolean
  canOpenAgentToolFlow: boolean
  canOpenArtifactFile: boolean
  canOpenDiffReview: boolean
  canPreviewInputFileInRightPane: boolean
  openAgentToolFlow: (input: AgentToolFlowOpenInput, nested?: boolean) => void
  openArtifactFile: (path: string, location?: FileLocation) => void
  openDiffReview: (target?: DiffReviewTarget) => void
  openFileFromPreview: (path: string, location?: FileLocation) => void
  previewInputFileInRightPane: (input: MessageInputFilePreview) => void
  openBrowserUrl?: (url: string) => void
  openExternalUrl: (url: string) => void
  closeFilePreview: () => void
  attachPathToContext: (path: string, kind: 'file' | 'directory', name?: string) => void
  activateFileTab: (tab: ArtifactPaneFileSelection) => void
  closeFileTab: (tab: ArtifactPaneFileSelection, options?: { skipPrompt?: boolean }) => Promise<boolean>
  /** Keeps only `tab` open (Close others), or none (Close all). */
  retainFileTab: (tab: ArtifactPaneFileSelection | null) => void
  setFileEditMode: (mode: AgentFileEditorMode) => void
  setFileEditModeFor: (file: ArtifactPaneFileSelection | null, mode: AgentFileEditorMode) => void
  setSelectedFile: (file: string | null) => void
  setFileTreeExpandedIds: (ids: ReadonlySet<string>) => void
  setFileTreeSearchKeyword: (keyword: string) => void
  addCommittedLineComment: (path: string, comment: CommittedLineComment) => void
  removeCommittedLineComment: (path: string, id: string) => void
  updateCommittedLineComments: (path: string, comments: readonly CommittedLineComment[]) => void
}

interface AgentRightPanelScope {
  terminalTitle: string
  browserTitle: string
  changesTitle: string
  developerMode: boolean
  filePreviewSelection: ArtifactPaneFileSelection | null
  hasSystemWorkspaceEntries: boolean
  isStreaming: boolean
  filesTitle: string
  profileTitle: string
  flowTab: (WorkbenchFlowTabMeta & AgentFlowTab) | null
  flowTask?: AgentRunTask
  flowBackgroundTaskId?: string
  previousFlowTab: AgentFlowTab | null
  goBackFlow: () => void
  meta: AgentRightPaneMeta
  resourcePane: ResourcePaneConfig | null
  renderDelegatedSession?: (props: DelegatedSessionRenderProps) => ReactNode
  traceTitle: string
  workbenchTitle: string
}

type AgentConversationState = 'pending' | 'ready' | 'unavailable'

interface AgentRightPaneScopeProps extends Omit<AgentRightPaneMeta, 'conversationState'> {
  children: ReactNode
  browserEnabled?: boolean
  conversationState?: AgentConversationState
  /** Controls effective presentation without clearing panel intent. */
  present?: boolean
  resourcePane?: ResourcePaneConfig | null
  renderDelegatedSession?: (props: DelegatedSessionRenderProps) => ReactNode
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  onFileNavigationRequestChange?: (request: AgentFileNavigationRequest | null) => void
  userOpenIntentSeq?: number
  revealRequest?: ResourceListRevealRequest
  isStreaming?: boolean
  streamingLayers?: MessageStreamingLayers
  isMessageHistoryLoading?: boolean
  messages: CherryUIMessage[]
  hasOlder?: boolean
  partsByMessageId: MessagePartRows
}

const AgentRightPaneMetaContext = createContext<AgentRightPaneMeta | null>(null)
const AgentRightPaneRuntimeContext = createContext<AgentRightPaneRuntime | null>(null)
const AgentRightPaneFileStateContext = createContext<AgentRightPaneFileState | null>(null)
const AgentRightPaneActionsContext = createContext<AgentRightPaneActions | null>(null)
const AgentFileNavigationContext = createContext<AgentFileNavigationRequest | null>(null)
const AgentWorkbenchRenderContext = createContext<{
  readonly workspacePath?: string
  readonly attachPathToContext?: (path: string, kind: 'file' | 'directory', name?: string) => void
  readonly filesReadiness: RightPanelReadiness
  readonly renderPendingFilesFallback: () => ReactNode
  readonly renderTabBody: (
    tab: WorkbenchOpenTab,
    options: { readonly active: boolean; readonly group: WorkbenchDockGroup; readonly resizeSuspended: boolean }
  ) => ReactNode
} | null>(null)
const AgentRightPaneDiffRequestContext = createContext<DiffReviewTargetRequest | null>(null)

function useAgentRightPaneMeta(): AgentRightPaneMeta {
  const value = use(AgentRightPaneMetaContext)
  if (!value) throw new Error('useAgentRightPaneMeta must be used within <AgentRightPane.Scope>')
  return value
}

function useAgentRightPaneRuntime(): AgentRightPaneRuntime {
  const value = use(AgentRightPaneRuntimeContext)
  if (!value) throw new Error('useAgentRightPaneRuntime must be used within <AgentRightPane.Scope>')
  return value
}

function useAgentRightPaneFileState(): AgentRightPaneFileState {
  const value = use(AgentRightPaneFileStateContext)
  if (!value) throw new Error('useAgentRightPaneFileState must be used within <AgentRightPane.Scope>')
  return value
}

export function useAgentRightPaneActions(): AgentRightPaneActions {
  const value = use(AgentRightPaneActionsContext)
  if (!value) throw new Error('useAgentRightPaneActions must be used within <AgentRightPane.Scope>')
  return value
}

export function useOptionalAgentRightPaneActions(): AgentRightPaneActions | undefined {
  return use(AgentRightPaneActionsContext) ?? undefined
}

export function useOptionalAgentFileNavigation(): AgentFileNavigationRequest | null {
  return use(AgentFileNavigationContext)
}

interface AgentRightPaneActionsProviderProps {
  artifactOpenRequestRef: { current: number }
  children: ReactNode
  conversationState: AgentConversationState
  sessionId?: string
  workspacePath?: string
  acceptedWorkspacePath?: string
  replaceFlowTab: (input: AgentToolFlowOpenInput, nested?: boolean) => void
  openBrowserUrl: (url: string) => void
  previewFileSelection: ArtifactPaneFileSelection | null
  requestFileSelection: RequestFileSelection
  closeInactiveFileTab: (tab: ArtifactPaneFileSelection) => void
  retainFileTabs: RequestFileSelection
  selectFile: (file: string | null, onAccepted?: () => void) => void
  getFileEditSession: (file: ArtifactPaneFileSelection | null) => FileEditSession
  promptCloseDirtyTab: (
    tab: ArtifactPaneFileSelection,
    session: FileEditSession,
    onDiscard: () => void,
    onCancel: () => void
  ) => void
  setFileEditMode: (mode: AgentFileEditorMode) => void
  setFileEditModeFor: (file: ArtifactPaneFileSelection | null, mode: AgentFileEditorMode) => void
  setFileTreeExpandedIds: (ids: ReadonlySet<string>) => void
  setFileTreeSearchKeyword: (keyword: string) => void
  addCommittedLineComment: (path: string, comment: CommittedLineComment) => void
  removeCommittedLineComment: (path: string, id: string) => void
  updateCommittedLineComments: (path: string, comments: readonly CommittedLineComment[]) => void
  workspaceCurrent: boolean
  requestDiffReviewTarget: (target?: DiffReviewTarget) => void
}

function AgentRightPaneActionsProvider({
  artifactOpenRequestRef,
  children,
  conversationState,
  sessionId,
  workspacePath,
  acceptedWorkspacePath,
  replaceFlowTab,
  openBrowserUrl,
  previewFileSelection,
  requestFileSelection,
  closeInactiveFileTab,
  retainFileTabs,
  selectFile,
  getFileEditSession,
  promptCloseDirtyTab,
  setFileEditMode,
  setFileEditModeFor,
  setFileTreeExpandedIds,
  setFileTreeSearchKeyword,
  addCommittedLineComment,
  removeCommittedLineComment,
  updateCommittedLineComments,
  workspaceCurrent,
  requestDiffReviewTarget
}: AgentRightPaneActionsProviderProps) {
  const { t } = useTranslation()
  const [openLinksInBrowser] = usePreference('app.browser.open_links_in_browser')
  const [autoOpenPanel] = usePreference('app.browser.auto_open_panel')
  const [fileAutoSave] = usePreference('feature.agent.file_pane.auto_save')
  const panelActions = useRightPanelActions()
  const { isActive, presentationEnabled } = useRightPanelState()
  const isAgentToolFlowActive = useCallback((toolCallId: string) => isActive(getFlowTabValue(toolCallId)), [isActive])
  const canOpenBrowser = presentationEnabled && panelActions.canOpen(BROWSER_PANE_ID)
  const openBrowserPanel = useCallback(
    (url: string) => {
      openBrowserUrl(url)
      panelActions.tryOpen(BROWSER_PANE_ID, { userInitiated: true })
    },
    [openBrowserUrl, panelActions]
  )
  const openExternalUrl = useCallback(
    (url: string) => {
      if (resolveSafeExternalUrl(url)?.requiresConfirmation) {
        void openExternalWebsite(url)
        return
      }
      if (openLinksInBrowser && /^https?:\/\//i.test(url) && canOpenBrowser) {
        openBrowserPanel(url)
        return
      }
      window.open(url, '_blank', 'noopener,noreferrer')
    },
    [canOpenBrowser, openBrowserPanel, openLinksInBrowser]
  )
  useIpcOn('browser.pane.open_requested', (request) => {
    if (request.sessionId !== sessionId) return
    if (request.url) openBrowserUrl(request.url)
    if (autoOpenPanel && presentationEnabled) panelActions.tryOpen(BROWSER_PANE_ID, { userInitiated: false })
  })

  // Invalidate in-flight artifact-open requests when the session or workspace
  // changes (and on unmount), so a late getMetadata resolution cannot restore a
  // preview that the switch just cleared.
  useEffect(() => {
    return () => {
      artifactOpenRequestRef.current += 1
    }
  }, [artifactOpenRequestRef, sessionId, workspacePath])
  // Right-pane targets require a presented viewport so embedded views fall back to openPath / previewFile.
  const canOpenAgentToolFlow = presentationEnabled && conversationState === 'ready' && Boolean(sessionId)
  const canOpenArtifactFile =
    presentationEnabled && workspaceCurrent && Boolean(workspacePath) && conversationState === 'ready'
  const canOpenDiffReview = presentationEnabled && conversationState === 'ready' && Boolean(sessionId)
  const canPreviewInputFileInRightPane = presentationEnabled && conversationState === 'ready'
  const {
    clearReturnTarget,
    closeFilePreview,
    invalidatePreviewRequests,
    previewInputFile: previewInputFileInRightPane
  } = useArtifactPanePreviewNavigation({
    enabled: canPreviewInputFileInRightPane,
    paneId: FILES_PANE_ID,
    previewFileSelection,
    requestFileSelection,
    selectionGenerationRef: artifactOpenRequestRef,
    scopeKey: sessionId,
    acceptedWorkspacePath,
    workspacePath
  })
  const openAgentToolFlow = useCallback(
    (input: AgentToolFlowOpenInput, nested = false) => {
      if (!canOpenAgentToolFlow) return
      replaceFlowTab(input, nested)
      panelActions.requestOpen(getFlowTabValue(input.toolCallId), { userInitiated: true })
    },
    [canOpenAgentToolFlow, panelActions, replaceFlowTab]
  )
  const openDiffReview = useCallback(
    (target?: DiffReviewTarget) => {
      if (!canOpenDiffReview) return
      requestDiffReviewTarget(target)
      panelActions.requestOpen(CHANGES_PANE_ID, { userInitiated: true })
    },
    [canOpenDiffReview, panelActions, requestDiffReviewTarget]
  )
  const openArtifactFileTarget = useCallback(
    (path: string, fromPreview: boolean, location?: FileLocation) => {
      if (!canOpenArtifactFile) return
      const requestId = artifactOpenRequestRef.current + 1
      artifactOpenRequestRef.current = requestId
      const resolved = resolveArtifactPaneFileSelection(workspacePath, expandHomeRelativePath(path))
      const selection = resolved && location ? { ...resolved, location: { ...location } } : resolved
      const htmlUrl = selection && !location ? toBrowsableHtmlUrl(getArtifactPaneSelectionPath(selection)) : null
      if (htmlUrl) {
        openBrowserUrl(htmlUrl)
        panelActions.tryOpen(BROWSER_PANE_ID, { userInitiated: true })
        return
      }
      panelActions.tryOpen(FILES_PANE_ID, { userInitiated: true })

      if (!selection) {
        if (!fromPreview) requestFileSelection(null)
        return
      }

      const targetPath = getArtifactPaneSelectionPath(selection)
      void openFileTarget(targetPath, {
        openArtifactFile: () => {
          if (artifactOpenRequestRef.current !== requestId) return
          requestFileSelection(selection, () => {
            panelActions.requestOpen(FILES_PANE_ID, { userInitiated: true })
          })
        },
        openPath: async (path) => {
          if (artifactOpenRequestRef.current !== requestId) return
          await ipcApi.request('system.shell.open_path', path)
          if (artifactOpenRequestRef.current !== requestId || fromPreview) return
          requestFileSelection(null)
        },
        isDirectory: async () => {
          try {
            const metadata = await ipcApi.request('file.get_metadata', createFilePathHandle(targetPath))
            return metadata?.kind === 'directory'
          } catch {
            // Preserve the existing missing/inaccessible-file behavior: the preview reports the error.
            return false
          }
        },
        onError: () => {
          if (artifactOpenRequestRef.current !== requestId) return
          toast.error(t('chat.input.tools.open_file_error', { path: targetPath }))
        }
      })
    },
    [artifactOpenRequestRef, canOpenArtifactFile, panelActions, openBrowserUrl, requestFileSelection, t, workspacePath]
  )
  const openArtifactFile = useCallback(
    (path: string, location?: FileLocation) => openArtifactFileTarget(path, false, location),
    [openArtifactFileTarget]
  )
  const openFileFromPreview = useCallback(
    (path: string, location?: FileLocation) => openArtifactFileTarget(path, true, location),
    [openArtifactFileTarget]
  )
  const setSelectedFile = useCallback(
    (file: string | null) => {
      invalidatePreviewRequests()
      selectFile(file, clearReturnTarget)
    },
    [clearReturnTarget, invalidatePreviewRequests, selectFile]
  )
  const activateFileTab = useCallback(
    (tab: ArtifactPaneFileSelection) => {
      invalidatePreviewRequests()
      requestFileSelection({ ...tab, location: undefined }, () => {
        clearReturnTarget()
        panelActions.requestOpen(FILES_PANE_ID, { userInitiated: true })
      })
    },
    [clearReturnTarget, invalidatePreviewRequests, requestFileSelection, panelActions]
  )
  const closeFileTab = useCallback(
    (tab: ArtifactPaneFileSelection, options?: { skipPrompt?: boolean }): Promise<boolean> =>
      new Promise((resolve) => {
        invalidatePreviewRequests()
        const tabSession = getFileEditSession(tab)
        if (isSameFileSelection(previewFileSelection, tab)) {
          if (options?.skipPrompt) {
            closeInactiveFileTab(tab)
            clearReturnTarget()
            resolve(true)
            return
          }
          requestFileSelection(
            null,
            () => {
              clearReturnTarget()
              resolve(true)
            },
            true,
            () => resolve(false)
          )
        } else if (!options?.skipPrompt && !fileAutoSave && tabSession.isDirty) {
          promptCloseDirtyTab(
            tab,
            tabSession,
            () => {
              closeInactiveFileTab(tab)
              resolve(true)
            },
            () => resolve(false)
          )
        } else {
          closeInactiveFileTab(tab)
          resolve(true)
        }
      }),
    [
      clearReturnTarget,
      closeInactiveFileTab,
      fileAutoSave,
      getFileEditSession,
      invalidatePreviewRequests,
      previewFileSelection,
      promptCloseDirtyTab,
      requestFileSelection
    ]
  )
  const retainFileTab = useCallback(
    (tab: ArtifactPaneFileSelection | null) => {
      invalidatePreviewRequests()
      retainFileTabs(tab, clearReturnTarget)
    },
    [clearReturnTarget, invalidatePreviewRequests, retainFileTabs]
  )
  const attachPathToContext = useCallback(
    (path: string, kind: 'file' | 'directory', name?: string) => {
      if (!sessionId) return
      void EventEmitter.emit(EVENT_NAMES.ATTACH_AGENT_COMPOSER_PATH, {
        topicId: buildAgentSessionTopicId(sessionId),
        path,
        kind,
        name
      })
    },
    [sessionId]
  )
  const actions = useMemo<AgentRightPaneActions>(
    () => ({
      isAgentToolFlowActive,
      canOpenAgentToolFlow,
      canOpenArtifactFile,
      canOpenDiffReview,
      canPreviewInputFileInRightPane,
      openAgentToolFlow,
      openArtifactFile,
      openDiffReview,
      openFileFromPreview,
      previewInputFileInRightPane,
      openBrowserUrl: canOpenBrowser ? openBrowserPanel : undefined,
      openExternalUrl,
      closeFilePreview,
      attachPathToContext,
      activateFileTab,
      closeFileTab,
      retainFileTab,
      setFileEditMode,
      setFileEditModeFor,
      setSelectedFile,
      setFileTreeExpandedIds,
      setFileTreeSearchKeyword,
      addCommittedLineComment,
      removeCommittedLineComment,
      updateCommittedLineComments
    }),
    [
      activateFileTab,
      closeFileTab,
      retainFileTab,
      isAgentToolFlowActive,
      canOpenAgentToolFlow,
      canOpenArtifactFile,
      canOpenDiffReview,
      canPreviewInputFileInRightPane,
      closeFilePreview,
      attachPathToContext,
      canOpenBrowser,
      openBrowserPanel,
      openAgentToolFlow,
      openArtifactFile,
      openDiffReview,
      openFileFromPreview,
      openExternalUrl,
      previewInputFileInRightPane,
      setSelectedFile,
      setFileEditMode,
      setFileEditModeFor,
      setFileTreeExpandedIds,
      setFileTreeSearchKeyword,
      addCommittedLineComment,
      removeCommittedLineComment,
      updateCommittedLineComments
    ]
  )

  return <AgentRightPaneActionsContext value={actions}>{children}</AgentRightPaneActionsContext>
}

function AgentRightPaneStateProvider({
  runtimeType,
  subscriptionUsageRevision,
  children,
  browserEnabled = true,
  workspaceId,
  workspacePath,
  workspaceName,
  environment,
  workspaceType,
  messages,
  hasOlder,
  partsByMessageId,
  sessionId,
  sessionName,
  traceId,
  agentId,
  agentName,
  agentAvatar,
  model,
  localModelName,
  onModelChange,
  conversationState = 'ready',
  present = true,
  resourcePane = null,
  renderDelegatedSession,
  defaultOpen = false,
  onOpenChange,
  onFileNavigationRequestChange,
  userOpenIntentSeq,
  revealRequest,
  isStreaming = false,
  streamingLayers,
  isMessageHistoryLoading = false
}: AgentRightPaneScopeProps) {
  const { t } = useTranslation()
  const [enableDeveloperMode] = usePreference('app.developer_mode.enabled')
  const [autoSave] = usePreference('feature.agent.file_pane.auto_save')
  const [flowTabState, setFlowTabState] = useState<{ sessionId?: string; tabs: AgentFlowTab[] }>(() => ({
    sessionId,
    tabs: []
  }))
  const [diffReviewRequestState, setDiffReviewRequestState] = useState<{
    sessionId?: string
    request: DiffReviewTargetRequest
  } | null>(null)
  const diffReviewRequest =
    diffReviewRequestState && diffReviewRequestState.sessionId === sessionId ? diffReviewRequestState.request : null
  const requestDiffReviewTarget = useCallback(
    (target?: DiffReviewTarget) => {
      setDiffReviewRequestState((prev) => ({
        sessionId,
        request: {
          seq: (prev?.request.seq ?? 0) + 1,
          target
        }
      }))
    },
    [sessionId]
  )
  const [browserUrlState, setBrowserUrlState] = useState<{
    sessionId?: string
    url: string | null
    profile?: AgentRightPaneRuntime['browserProfile']
  }>(() => ({
    sessionId,
    url: null
  }))
  const explicitBrowserBaselineRef = useRef<ExplicitBrowserBaseline | null>(null)
  const [previewFileSelection, setPreviewFileSelection] = useState<ArtifactPaneFileSelection | null>(null)
  const [fileTabs, renderFileTabs] = useState<ArtifactPaneFileSelection[]>([])
  // A close batch can advance through several tabs before React commits.
  const openFiles = useRef(fileTabs)
  const setFileTabs = useCallback((tabs: ArtifactPaneFileSelection[]) => {
    openFiles.current = tabs
    renderFileTabs(tabs)
  }, [])
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [editModeByKey, setEditModeByKey] = useState<Record<string, AgentFileEditorMode>>({})
  const browserOwnerTabId = useCurrentTabId()
  useLayoutEffect(() => {
    if (sessionId && browserOwnerTabId) agentBrowserRuntimeService.declare(sessionId, browserOwnerTabId)
  }, [browserOwnerTabId, sessionId])
  const [fileTreeExpandedIds, setFileTreeExpandedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [fileTreeSearchKeyword, setFileTreeSearchKeyword] = useState('')
  const [committedLineCommentsState, setCommittedLineCommentsState] = useState<{
    sessionId?: string
    byPath: Record<string, CommittedLineComment[]>
  }>(() => ({ sessionId, byPath: {} }))
  const committedLineCommentsByPath =
    committedLineCommentsState.sessionId === sessionId
      ? committedLineCommentsState.byPath
      : EMPTY_COMMITTED_LINE_COMMENTS_BY_PATH
  const addCommittedLineComment = useCallback(
    (path: string, comment: CommittedLineComment) => {
      const key = toCommittedCommentPathKey(path)
      setCommittedLineCommentsState((current) => {
        const byPath = current.sessionId === sessionId ? current.byPath : {}
        const existing = byPath[key] ?? []
        return { sessionId, byPath: { ...byPath, [key]: [...existing, comment] } }
      })
    },
    [sessionId]
  )
  const removeCommittedLineComment = useCallback(
    (path: string, id: string) => {
      const key = toCommittedCommentPathKey(path)
      setCommittedLineCommentsState((current) => {
        if (current.sessionId !== sessionId) return current
        const existing = current.byPath[key]
        if (!existing) return current
        const next = existing.filter((item) => item.id !== id)
        if (next.length === existing.length) return current
        const nextByPath = { ...current.byPath }
        if (next.length === 0) delete nextByPath[key]
        else nextByPath[key] = next
        return { sessionId, byPath: nextByPath }
      })
    },
    [sessionId]
  )
  const updateCommittedLineComments = useCallback(
    (path: string, comments: readonly CommittedLineComment[]) => {
      const key = toCommittedCommentPathKey(path)
      setCommittedLineCommentsState((current) => {
        if (current.sessionId !== sessionId) return current
        const nextByPath = { ...current.byPath }
        if (comments.length === 0) delete nextByPath[key]
        else nextByPath[key] = [...comments]
        return { sessionId, byPath: nextByPath }
      })
    },
    [sessionId]
  )
  const previousSessionIdRef = useRef(sessionId)
  const artifactOpenRequestRef = useRef(0)
  const workspaceKey = buildAgentFileWorkspaceKey(workspaceId, workspacePath)
  // Keep the tree and selection on the same workspace while incoming props reconcile.
  const [fileWorkspace, setFileWorkspace] = useState(() => ({ key: workspaceKey, path: workspacePath }))
  const flowTabs = flowTabState.sessionId === sessionId ? flowTabState.tabs : []
  const flowTab = flowTabs.at(-1) ?? null
  const previousFlowTab = flowTabs.at(-2) ?? null
  const goBackFlow = useCallback(() => {
    setFlowTabState((state) => ({ ...state, tabs: state.tabs.slice(0, -1) }))
  }, [])
  const closeFlowTab = useCallback(
    (toolCallId?: string) => {
      setFlowTabState((state) => {
        if (state.sessionId !== sessionId || state.tabs.length === 0) return state
        if (!toolCallId || state.tabs.at(-1)?.toolCallId === toolCallId) {
          return { sessionId, tabs: [] }
        }
        const nextTabs = state.tabs.filter((item) => item.toolCallId !== toolCallId)
        return nextTabs.length === state.tabs.length ? state : { sessionId, tabs: nextTabs }
      })
    },
    [sessionId]
  )
  const index = useMemo(() => new SessionChangeIndex(workspacePath, sessionId), [workspacePath, sessionId])
  const diffToolParts = useAgentToolParts(sessionId, partsByMessageId, isAgentDiffToolPart)
  useLayoutEffect(() => {
    index.reconcile(messages, diffToolParts, hasOlder)
  }, [index, messages, diffToolParts, hasOlder])
  const previewParts = useAgentToolParts(sessionId, partsByMessageId, isAgentPreviewPart)
  const flowBackgroundTasks = useAgentSessionBackgroundTasks(flowTab ? sessionId : undefined)
  const flowTaskEvents = useAgentSessionTaskEvents(flowTab ? sessionId : undefined)
  const flowStatusParts = useAgentToolParts(flowTab ? sessionId : undefined, partsByMessageId, isAgentStatusPart)
  const flowLiveness = useAgentRunLiveness(messages, flowBackgroundTasks)
  const flowTask = useMemo(() => {
    if (!flowTab) return undefined
    return buildAgentRightPaneStatus(messages, flowStatusParts, flowTaskEvents, flowLiveness).runTasks.find(
      (task) => task.toolUseId === flowTab.toolCallId
    )
  }, [flowLiveness, flowStatusParts, flowTab, flowTaskEvents, messages])
  const liveFlowBackgroundTask = useMemo(
    () => (flowTab ? flowBackgroundTasks.find((task) => task.toolCallId === flowTab.toolCallId) : undefined),
    [flowBackgroundTasks, flowTab]
  )
  const flowTabMeta = useMemo<(WorkbenchFlowTabMeta & AgentFlowTab) | null>(() => {
    if (!flowTab) return null
    const flowKind: WorkbenchFlowTabKind =
      flowTab.flowKind ??
      resolveAgentTaskFlowKind(flowTask?.taskType) ??
      resolveAgentTaskFlowKind(liveFlowBackgroundTask?.type) ??
      'subagent'
    return {
      ...flowTab,
      agentId: flowTab.delegationAgentId ?? flowTab.agentId,
      role: flowTab.role ?? flowTask?.subagentType,
      flowKind,
      status: flowTask?.status ?? (liveFlowBackgroundTask ? 'in_progress' : undefined)
    }
  }, [flowTab, flowTask, liveFlowBackgroundTask])
  const flowLookupSourceRef = useRef({ messages, partsByMessageId })
  const previewUrlFrontier = useMemo(() => getAgentPreviewUrlFrontier(messages, previewParts), [messages, previewParts])
  const previewSourceRef = useRef({ messages, partsByMessageId: previewParts })
  const previewUrlFrontierRef = useRef(previewUrlFrontier)
  useLayoutEffect(() => {
    flowLookupSourceRef.current = { messages, partsByMessageId }
    previewUrlFrontierRef.current = previewUrlFrontier
    previewSourceRef.current = { messages, partsByMessageId: previewParts }
  }, [previewUrlFrontier, messages, partsByMessageId, previewParts])
  useLayoutEffect(() => {
    if (explicitBrowserBaselineRef.current?.sessionId !== sessionId) explicitBrowserBaselineRef.current = null
  }, [sessionId])
  useLayoutEffect(() => {
    const baseline = explicitBrowserBaselineRef.current
    if (!baseline || !streamingLayers) return
    const historicalKeys = new Set(
      findAgentPreviewUrlCandidates(messages, streamingLayers.historyPartsByMessageId).map((candidate) => candidate.key)
    )
    for (const candidate of findAgentPreviewUrlCandidates(messages, previewParts)) {
      if (
        streamingLayers.liveMessageIds.includes(candidate.messageId) &&
        !historicalKeys.has(candidate.key) &&
        !baseline.candidateKeys.has(candidate.key)
      )
        baseline.liveCandidateKeys.add(candidate.key)
    }
  }, [messages, previewParts, streamingLayers])
  // Holds whatever the browser pane last showed: the detected dev-server URL or an opened HTML artifact.
  const browserUrl = browserUrlState.sessionId === sessionId ? browserUrlState.url : null
  useLayoutEffect(() => {
    const baseline = explicitBrowserBaselineRef.current
    if (!baseline?.waitingForHistory || isMessageHistoryLoading) return
    if (baseline.sessionId !== sessionId || browserUrl !== baseline.url) {
      explicitBrowserBaselineRef.current = null
      return
    }
    const frontier =
      previewUrlFrontier?.createdAt && Date.parse(previewUrlFrontier.createdAt) > baseline.openedAt
        ? { createdAt: new Date(baseline.openedAt).toISOString(), messageId: '', partsLength: 0 }
        : previewUrlFrontier
    explicitBrowserBaselineRef.current = { ...baseline, frontier, waitingForHistory: false }
  }, [browserUrl, isMessageHistoryLoading, previewUrlFrontier, sessionId])
  const acceptDetectedBrowserUrl = useCallback(
    (url: string | null, source: AgentPreviewUrlCandidate | null) => {
      if (!url || !source) return
      const baseline = explicitBrowserBaselineRef.current
      const isNewLiveSource = baseline?.liveCandidateKeys.has(source.key)

      if (
        !isNewLiveSource &&
        baseline?.waitingForHistory &&
        (!source.createdAt || Date.parse(source.createdAt) <= baseline.openedAt)
      )
        return
      if (
        !isNewLiveSource &&
        baseline &&
        baseline.sessionId === sessionId &&
        browserUrl === baseline.url &&
        !isAgentPreviewUrlSourceAfterFrontier(source, baseline.frontier, messages, previewParts)
      ) {
        return
      }
      explicitBrowserBaselineRef.current = null
      if (browserUrl !== url) {
        if (sessionId)
          agentBrowserRuntimeService.openPage(sessionId, url, WebviewSecurityProfile.AgentDevPreview, {
            previewKey: new URL(url).origin,
            activate:
              !agentBrowserRuntimeService.get(sessionId) ||
              agentBrowserRuntimeService.get(sessionId)?.url === 'about:blank'
          })
        setBrowserUrlState({ sessionId, url, profile: WebviewSecurityProfile.AgentDevPreview })
      }
    },
    [browserUrl, messages, previewParts, sessionId]
  )
  const openBrowserUrl = useCallback(
    (url: string) => {
      const frontier = previewUrlFrontierRef.current
      explicitBrowserBaselineRef.current = {
        liveCandidateKeys: new Set(),
        candidateKeys: new Set(
          findAgentPreviewUrlCandidates(
            previewSourceRef.current.messages,
            previewSourceRef.current.partsByMessageId
          ).map((candidate) => candidate.key)
        ),
        openedAt: Date.now(),
        sessionId,
        frontier,
        waitingForHistory: isMessageHistoryLoading && !frontier,
        url
      }
      if (sessionId) agentBrowserRuntimeService.openPage(sessionId, url)
      setBrowserUrlState({
        sessionId,
        url,
        profile: url.startsWith('file:')
          ? WebviewSecurityProfile.AgentHtmlArtifact
          : WebviewSecurityProfile.AgentBrowser
      })
    },
    [isMessageHistoryLoading, sessionId]
  )
  const browserProfile =
    browserUrlState.sessionId === sessionId
      ? (browserUrlState.profile ?? WebviewSecurityProfile.AgentBrowser)
      : WebviewSecurityProfile.AgentBrowser
  const runtime = useMemo<AgentRightPaneRuntime>(
    () => ({
      messages,
      hasOlder,
      partsByMessageId,
      previewParts,
      browserUrl,
      browserProfile,
      openBrowserUrl,
      acceptDetectedBrowserUrl
    }),
    [
      acceptDetectedBrowserUrl,
      browserUrl,
      browserProfile,
      openBrowserUrl,
      messages,
      hasOlder,
      partsByMessageId,
      previewParts
    ]
  )
  const fileSessionsRef = useRef<Map<string, FileEditSession>>(new Map())
  const [fileSessionVersion, setFileSessionVersion] = useState(0)
  const bumpFileSessionVersion = useCallback(() => {
    setFileSessionVersion((version) => version + 1)
  }, [])
  const [bottomOpen, setBottomOpen] = useState(false)

  const getFileEditMode = useCallback(
    (selection: ArtifactPaneFileSelection | null): AgentFileEditorMode => {
      if (!selection || selection.readOnly) return 'preview'
      const key = buildFileTabKey(selection)
      return (
        editModeByKey[key] ?? (!hasRenderedFilePreview(getArtifactPaneSelectionPath(selection)) ? 'edit' : 'preview')
      )
    },
    [editModeByKey]
  )

  const getFileEditSession = useCallback(
    (selection: ArtifactPaneFileSelection | null): FileEditSession => {
      if (!selection || selection.readOnly) return IDLE_FILE_SESSION
      if (getFileEditMode(selection) !== 'edit') return IDLE_FILE_SESSION
      return fileSessionsRef.current.get(buildFileTabKey(selection)) ?? IDLE_FILE_SESSION
    },
    [getFileEditMode]
  )

  const editMode = getFileEditMode(previewFileSelection)
  const fileSession = useMemo(() => {
    fileSessionVersion
    return getFileEditSession(previewFileSelection)
  }, [fileSessionVersion, getFileEditSession, previewFileSelection])

  const dirtyFileKeys = useMemo(() => {
    fileSessionVersion
    const dirty = new Set<string>()
    for (const tab of fileTabs) {
      const key = buildFileTabKey(tab)
      if (getFileEditSession(tab).isDirty) dirty.add(key)
    }
    return dirty
  }, [fileSessionVersion, fileTabs, getFileEditSession])

  const editableFileTabs = useMemo(
    () =>
      fileTabs
        .filter((tab) => !tab.readOnly && getFileEditMode(tab) === 'edit')
        .map((tab) => ({
          key: buildFileTabKey(tab),
          editPath: getArtifactPaneSelectionPath(tab)
        })),
    [fileTabs, getFileEditMode]
  )

  const [pendingLeave, renderPendingLeave] = useState<{
    fileName: string
    session: FileEditSession
    proceed: () => void
    cancel?: () => void
  } | null>(null)
  const leaveRef = useRef(pendingLeave)
  const setPendingLeave = useCallback((next: typeof pendingLeave) => {
    leaveRef.current?.cancel?.()
    leaveRef.current = next
    renderPendingLeave(next)
  }, [])
  useLayoutEffect(
    () => () => {
      leaveRef.current?.cancel?.()
      leaveRef.current = null
    },
    [sessionId]
  )
  const systemWorkspacePath = useMemo(() => {
    if (workspaceType !== AGENT_WORKSPACE_TYPE.SYSTEM || !workspacePath) return undefined
    const result = AbsoluteFilePathSchema.safeParse(workspacePath)
    return result.success ? result.data : undefined
  }, [workspacePath, workspaceType])
  const { root: systemWorkspaceRoot, version: systemWorkspaceTreeVersion } = useDirectoryTree(
    systemWorkspacePath,
    ARTIFACT_MISSING_WORKSPACE_TREE_OPTIONS
  )
  const hasSystemWorkspaceEntries = useMemo(() => {
    systemWorkspaceTreeVersion
    return containsEntry(systemWorkspaceRoot)
  }, [systemWorkspaceRoot, systemWorkspaceTreeVersion])

  useEffect(() => {
    setFlowTabState((current) => (current.sessionId === sessionId ? current : { sessionId, tabs: [] }))
  }, [sessionId])

  const requestFileTransition = useCallback((transition: () => void) => {
    // Session detachment saves in the background; persistence never owns the next navigation.
    transition()
  }, [])

  useLayoutEffect(() => {
    onFileNavigationRequestChange?.(requestFileTransition)
    return () => onFileNavigationRequestChange?.(null)
  }, [onFileNavigationRequestChange, requestFileTransition])

  const showFileTabs = useCallback(
    (nextTabs: ArtifactPaneFileSelection[], next: ArtifactPaneFileSelection | null) => {
      artifactOpenRequestRef.current += 1
      if (next) {
        const key = buildFileTabKey(next)
        const nextDefaultMode: AgentFileEditorMode =
          !next.readOnly && !hasRenderedFilePreview(getArtifactPaneSelectionPath(next)) ? 'edit' : 'preview'
        setEditModeByKey((current) =>
          current[key] === nextDefaultMode ? current : { ...current, [key]: current[key] ?? nextDefaultMode }
        )
      }
      setFileTabs(nextTabs)
      setPreviewFileSelection(next)
      setSelectedFile(next && next.workspacePath === fileWorkspace.path ? next.filePath : null)
    },
    [artifactOpenRequestRef, fileWorkspace.path, setFileTabs]
  )
  const applyFileSelection = useCallback<RequestFileSelection>(
    (selection, onAccepted, closeActive = !selection) => {
      if (!closeActive && isSameFileSelection(previewFileSelection, selection)) {
        setPreviewFileSelection(selection)
        onAccepted?.()
        return
      }
      const fileTabs = openFiles.current
      const activeIndex = fileTabs.findIndex((tab) => isSameFileSelection(tab, previewFileSelection))
      let nextTabs = fileTabs
      let next = selection
      if (closeActive) {
        nextTabs = activeIndex < 0 ? fileTabs : fileTabs.toSpliced(activeIndex, 1)
        // Closing only moves among open tabs: a return target the user already closed stays closed.
        if (!nextTabs.some((tab) => isSameFileSelection(tab, next))) {
          next = nextTabs[Math.min(activeIndex, nextTabs.length - 1)] ?? null
        }
      } else if (next && !nextTabs.some((tab) => isSameFileSelection(tab, next))) {
        nextTabs = nextTabs.toSpliced(activeIndex + 1, 0, { ...next, location: undefined })
      }
      showFileTabs(nextTabs, next)
      onAccepted?.()
    },
    [previewFileSelection, showFileTabs]
  )
  // Without autosave, leaving a file with unsaved edits asks first; other exits still flush on release.
  const requestFileSelection = useCallback<RequestFileSelection>(
    (selection, onAccepted, closeActive, onCancelled) => {
      const currentSession = getFileEditSession(previewFileSelection)
      if (
        autoSave ||
        !currentSession.isDirty ||
        !previewFileSelection ||
        (!closeActive && isSameFileSelection(previewFileSelection, selection))
      ) {
        applyFileSelection(selection, onAccepted, closeActive)
        return
      }
      const requestId = artifactOpenRequestRef.current
      setPendingLeave({
        fileName: getPathBasename(previewFileSelection.filePath),
        session: currentSession,
        proceed: () => {
          if (artifactOpenRequestRef.current === requestId) applyFileSelection(selection, onAccepted, closeActive)
          else onCancelled?.()
        },
        cancel: onCancelled
      })
    },
    [applyFileSelection, artifactOpenRequestRef, autoSave, getFileEditSession, previewFileSelection, setPendingLeave]
  )
  const promptCloseDirtyTab = useCallback(
    (tab: ArtifactPaneFileSelection, session: FileEditSession, onDiscard: () => void, onCancel: () => void) => {
      const requestId = artifactOpenRequestRef.current
      setPendingLeave({
        fileName: getPathBasename(tab.filePath),
        session,
        proceed: () => {
          if (artifactOpenRequestRef.current === requestId) onDiscard()
          else onCancel()
        },
        cancel: onCancel
      })
    },
    [artifactOpenRequestRef, setPendingLeave]
  )
  const closeInactiveFileTab = useCallback(
    (tab: ArtifactPaneFileSelection) => {
      const nextTabs = openFiles.current.filter((candidate) => !isSameFileSelection(candidate, tab))
      setFileTabs(nextTabs)
      if (isSameFileSelection(previewFileSelection, tab)) {
        const nextSelection = nextTabs[0] ?? null
        setPreviewFileSelection(nextSelection)
        setSelectedFile(
          nextSelection && nextSelection.workspacePath === fileWorkspace.path ? nextSelection.filePath : null
        )
      }
    },
    [fileWorkspace.path, previewFileSelection, setFileTabs]
  )
  const focusFileSelectionDirectly = useCallback(
    (tab: ArtifactPaneFileSelection) => {
      setPreviewFileSelection(tab)
      setSelectedFile(tab.workspacePath === fileWorkspace.path ? tab.filePath : null)
    },
    [fileWorkspace.path]
  )
  const closeFileTabDirect = useCallback(
    (tab: ArtifactPaneFileSelection, options?: { skipPrompt?: boolean }): Promise<boolean> =>
      new Promise((resolve) => {
        const tabSession = getFileEditSession(tab)
        if (isSameFileSelection(previewFileSelection, tab)) {
          if (options?.skipPrompt) {
            closeInactiveFileTab(tab)
            resolve(true)
            return
          }
          requestFileSelection(
            null,
            () => resolve(true),
            true,
            () => resolve(false)
          )
          return
        }
        if (!options?.skipPrompt && !autoSave && tabSession.isDirty) {
          promptCloseDirtyTab(
            tab,
            tabSession,
            () => {
              closeInactiveFileTab(tab)
              resolve(true)
            },
            () => resolve(false)
          )
          return
        }
        closeInactiveFileTab(tab)
        resolve(true)
      }),
    [
      autoSave,
      closeInactiveFileTab,
      getFileEditSession,
      previewFileSelection,
      promptCloseDirtyTab,
      requestFileSelection
    ]
  )
  // Goes through one selection request, so unsaved edits still prompt before the tabs are dropped.
  const retainFileTabs = useCallback<RequestFileSelection>(
    (keep, onAccepted) => {
      requestFileSelection(keep, () => {
        setFileTabs(keep ? [keep] : [])
        if (!keep) {
          setPreviewFileSelection(null)
          setSelectedFile(null)
        }
        onAccepted?.()
      })
    },
    [requestFileSelection, setFileTabs]
  )

  // Attachment tabs preview the previous session's messages; workspace files stay open.
  useLayoutEffect(() => {
    const sessionChanged = previousSessionIdRef.current !== sessionId
    previousSessionIdRef.current = sessionId
    if (!sessionChanged) return
    const kept = fileTabs.filter((tab) => tab.previewType !== 'file')
    const next = previewFileSelection?.previewType === 'file' ? (kept[0] ?? null) : previewFileSelection
    if (kept.length === fileTabs.length && !next?.location) return
    showFileTabs(kept, next ? { ...next, location: undefined } : null)
  }, [fileTabs, previewFileSelection, sessionId, showFileTabs])

  const requestFileEditModeFor = useCallback((file: ArtifactPaneFileSelection | null, mode: AgentFileEditorMode) => {
    if (!file) return
    const key = buildFileTabKey(file)
    setEditModeByKey((current) => (current[key] === mode ? current : { ...current, [key]: mode }))
  }, [])
  const requestFileEditMode = useCallback(
    (mode: AgentFileEditorMode) => {
      requestFileEditModeFor(previewFileSelection, mode)
    },
    [previewFileSelection, requestFileEditModeFor]
  )

  const replaceFlowTab = useCallback(
    (input: AgentToolFlowOpenInput, nested = false) => {
      // Snapshot identity once on open so streaming renders never rescan conversation parts.
      const resolved =
        input.flowKind === 'shell' || input.flowKind === 'workflow' || input.agentId
          ? undefined
          : findAgentToolFlowMeta(
              flowLookupSourceRef.current.messages,
              flowLookupSourceRef.current.partsByMessageId,
              input.toolCallId
            )
      const nextTab: AgentFlowTab = {
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        title: getFlowTabTitle(input),
        ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
        ...(input.delegationSessionId ? { delegationSessionId: input.delegationSessionId } : {}),
        ...(input.delegationAgentId ? { delegationAgentId: input.delegationAgentId } : {}),
        agentId: input.agentId ?? resolved?.agentId,
        role: input.role ?? resolved?.role,
        flowKind: input.flowKind ?? (resolved?.isShell ? 'shell' : undefined)
      }
      setFlowTabState((state) => ({
        sessionId,
        tabs: nested && state.sessionId === sessionId ? [...state.tabs, nextTab] : [nextTab]
      }))
    },
    [sessionId]
  )

  const selectFile = useCallback(
    (file: string | null, onAccepted?: () => void) => {
      requestFileSelection(
        file && fileWorkspace.path ? { workspacePath: fileWorkspace.path, filePath: file } : null,
        onAccepted
      )
    },
    [fileWorkspace.path, requestFileSelection]
  )

  useLayoutEffect(() => {
    if (fileWorkspace.key === workspaceKey) return
    setPendingLeave(null)
    setFileWorkspace({ key: workspaceKey, path: workspacePath })
    setEditModeByKey({})
    setSelectedFile(null)
    setPreviewFileSelection(null)
    setFileTabs([])
    setFileTreeExpandedIds(new Set())
    setFileTreeSearchKeyword('')
    setCommittedLineCommentsState({ sessionId, byPath: {} })
  }, [fileWorkspace.key, workspaceKey, workspacePath, sessionId, setFileTabs, setPendingLeave])

  const fileState = useMemo<AgentRightPaneFileState>(
    () => ({
      editMode,
      getFileEditMode,
      fileSession,
      getFileEditSession,
      fileTabs,
      previewFileSelection,
      selectedFile,
      fileTreeExpandedIds,
      fileTreeSearchKeyword,
      workspacePath: fileWorkspace.path,
      committedLineCommentsByPath
    }),
    [
      committedLineCommentsByPath,
      editMode,
      fileSession,
      fileTabs,
      fileTreeExpandedIds,
      fileTreeSearchKeyword,
      fileWorkspace.path,
      getFileEditMode,
      getFileEditSession,
      previewFileSelection,
      selectedFile
    ]
  )
  const meta = useMemo<AgentRightPaneMeta>(
    () => ({
      runtimeType,
      subscriptionUsageRevision,
      sessionId,
      sessionName,
      traceId,
      agentId,
      agentName,
      agentAvatar,
      conversationState,
      workspaceId,
      workspacePath,
      workspaceName,
      environment,
      workspaceType,
      browserEnabled,
      model,
      localModelName,
      onModelChange
    }),
    [
      agentAvatar,
      runtimeType,
      subscriptionUsageRevision,
      agentId,
      agentName,
      browserEnabled,
      conversationState,
      localModelName,
      model,
      onModelChange,
      sessionId,
      sessionName,
      traceId,
      workspaceId,
      workspacePath,
      workspaceName,
      environment,
      workspaceType
    ]
  )
  const scope = useMemo<AgentRightPanelScope>(
    () => ({
      browserTitle: t('agent.right_pane.tabs.browser'),
      changesTitle: t('agent.right_pane.tabs.changes'),
      terminalTitle: t('terminal.title'),
      developerMode: enableDeveloperMode,
      filePreviewSelection: previewFileSelection,
      hasSystemWorkspaceEntries,
      isStreaming,
      filesTitle: t('agent.right_pane.tabs.files'),
      flowTab: flowTabMeta,
      flowTask,
      flowBackgroundTaskId: liveFlowBackgroundTask?.id,
      previousFlowTab,
      goBackFlow,
      meta,
      profileTitle: t('chat.profile_pane.title'),
      resourcePane,
      renderDelegatedSession,
      traceTitle: t('trace.label'),
      workbenchTitle: t('agent.workbench.title')
    }),
    [
      enableDeveloperMode,
      flowTabMeta,
      flowTask,
      liveFlowBackgroundTask?.id,
      previousFlowTab,
      goBackFlow,
      hasSystemWorkspaceEntries,
      isStreaming,
      meta,
      previewFileSelection,
      renderDelegatedSession,
      resourcePane,
      t
    ]
  )

  const toPluginSessionScope = useCallback((panelScope: AgentRightPanelScope): AgentSessionScope | null => {
    if (!panelScope.meta.sessionId) return null
    return {
      sessionId: panelScope.meta.sessionId,
      ...resolvePluginWorkspaceScope(panelScope.meta),
      isStreaming: panelScope.isStreaming
    }
  }, [])
  const pluginCapabilities = usePluginRightPanelCapabilities(toPluginSessionScope)
  const pluginLaunchers = useMemo(
    () => pluginCapabilities.flatMap((cap) => (cap.launcher ? [cap.launcher] : [])),
    [pluginCapabilities]
  )
  const workbenchPluginCapabilities = useMemo(
    () =>
      pluginCapabilities.flatMap((cap) => {
        const resolved = cap.resolve(scope)
        if (!resolved) return []
        return [{ ...resolved, pluginId: cap.pluginId, titleKey: cap.titleKey }]
      }),
    [pluginCapabilities, scope]
  )
  const capabilities = useMemo(() => {
    if (pluginCapabilities.length === 0) return AGENT_RIGHT_PANEL_CAPABILITIES
    // Keep AgentProfileRightPanel last so it never becomes the default sidebar fallback.
    return [
      ...AGENT_RIGHT_PANEL_CAPABILITIES.slice(0, -1),
      ...pluginCapabilities,
      AGENT_RIGHT_PANEL_CAPABILITIES[AGENT_RIGHT_PANEL_CAPABILITIES.length - 1]
    ]
  }, [pluginCapabilities])
  const pluginSessionScope = useMemo(() => toPluginSessionScope(scope), [scope, toPluginSessionScope])

  return (
    <AgentFileNavigationContext value={requestFileTransition}>
      <AgentRightPaneMetaContext value={meta}>
        <AgentRightPaneFileStateContext value={fileState}>
          <AgentRightPaneRuntimeContext value={runtime}>
            <SessionChangesContext value={index}>
              <ToolChangesContext value={index}>
                <AgentRightPaneDiffRequestContext value={diffReviewRequest}>
                  <RightPanelProvider
                    capabilities={capabilities}
                    scope={scope}
                    defaultPanelId={RESOURCE_PANE_TAB}
                    defaultOpen={defaultOpen}
                    onOpenChange={onOpenChange}
                    userOpenIntentSeq={userOpenIntentSeq}
                    present={present}>
                    <ResourcePaneLocateOpener revealRequest={revealRequest} />
                    <AgentRightPaneActionsProvider
                      artifactOpenRequestRef={artifactOpenRequestRef}
                      conversationState={conversationState}
                      sessionId={sessionId}
                      workspacePath={workspacePath}
                      acceptedWorkspacePath={fileWorkspace.path}
                      replaceFlowTab={replaceFlowTab}
                      openBrowserUrl={openBrowserUrl}
                      previewFileSelection={previewFileSelection}
                      requestFileSelection={requestFileSelection}
                      closeInactiveFileTab={closeInactiveFileTab}
                      retainFileTabs={retainFileTabs}
                      selectFile={selectFile}
                      getFileEditSession={getFileEditSession}
                      promptCloseDirtyTab={promptCloseDirtyTab}
                      setFileEditMode={requestFileEditMode}
                      setFileEditModeFor={requestFileEditModeFor}
                      setFileTreeExpandedIds={setFileTreeExpandedIds}
                      setFileTreeSearchKeyword={setFileTreeSearchKeyword}
                      addCommittedLineComment={addCommittedLineComment}
                      removeCommittedLineComment={removeCommittedLineComment}
                      updateCommittedLineComments={updateCommittedLineComments}
                      workspaceCurrent={fileWorkspace.key === workspaceKey}
                      requestDiffReviewTarget={requestDiffReviewTarget}>
                      <TerminalResourcesProvider sessionId={sessionId ?? ''} active={present} extraVisible={bottomOpen}>
                        {editableFileTabs.map((item) => (
                          <FileTabEditSessionBridge
                            key={item.key}
                            tabKey={item.key}
                            editPath={item.editPath}
                            sessionId={sessionId}
                            autoSave={autoSave}
                            sessionsRef={fileSessionsRef}
                            onVersionBump={bumpFileSessionVersion}
                          />
                        ))}
                        <AgentWorkbenchProvider
                          sessionId={sessionId}
                          agentAvatar={agentAvatar}
                          workspaceKey={workspaceKey}
                          filesReadiness={resolveAgentFilesReadiness(scope)}
                          browserEnabled={browserEnabled}
                          pluginLaunchers={pluginLaunchers}
                          pluginCapabilities={workbenchPluginCapabilities}
                          fileTabs={fileTabs}
                          activeFileSelection={previewFileSelection}
                          dirtyFileKeys={dirtyFileKeys}
                          flowTab={flowTabMeta}
                          browserUrl={browserUrl}
                          browserProfile={browserProfile}
                          onActivateFileSelection={focusFileSelectionDirectly}
                          onCloseFileSelection={closeFileTabDirect}
                          onCloseFlowTab={closeFlowTab}
                          onBottomOpenChange={setBottomOpen}>
                          <AgentWorkbenchRenderBridge scope={scope} pluginCapabilities={pluginCapabilities}>
                            <AgentDetailsScope present={present} pluginSessionScope={pluginSessionScope}>
                              {children}
                            </AgentDetailsScope>
                          </AgentWorkbenchRenderBridge>
                        </AgentWorkbenchProvider>
                      </TerminalResourcesProvider>
                    </AgentRightPaneActionsProvider>
                  </RightPanelProvider>
                </AgentRightPaneDiffRequestContext>
                <ConfirmDialog
                  open={pendingLeave !== null}
                  onOpenChange={(open) => {
                    if (!open) {
                      setPendingLeave(null)
                    }
                  }}
                  title={t('agent.preview_pane.edit.leave.title')}
                  description={t('agent.preview_pane.edit.leave.tab_description', {
                    name: pendingLeave?.fileName ?? ''
                  })}
                  cancelText={t('agent.preview_pane.edit.leave.keep_editing')}
                  confirmText={t('agent.preview_pane.edit.leave.discard')}
                  destructive
                  onConfirm={async () => {
                    const leave = leaveRef.current
                    leaveRef.current = null
                    renderPendingLeave(null)
                    await leave?.session.discard().catch(() => undefined)
                    leave?.proceed()
                  }}
                />
              </ToolChangesContext>
            </SessionChangesContext>
          </AgentRightPaneRuntimeContext>
        </AgentRightPaneFileStateContext>
      </AgentRightPaneMetaContext>
    </AgentFileNavigationContext>
  )
}

function AgentWorkbenchTerminalPane({
  group,
  ...props
}: ComponentProps<typeof TerminalPane> & { group: WorkbenchDockGroup }) {
  const workbench = useAgentWorkbench()
  return (
    <TerminalPane
      {...props}
      agentAvatar={props.agentAvatar ?? workbench.agentAvatar}
      onNewTerminal={() => workbench.openNewTerminalInGroup(group)}
    />
  )
}

function AgentWorkbenchRenderBridge({
  scope,
  pluginCapabilities,
  children
}: {
  scope: AgentRightPanelScope
  pluginCapabilities: readonly PluginRightPanelCapability<AgentRightPanelScope>[]
  children: ReactNode
}) {
  const { t } = useTranslation()
  const actions = useAgentRightPaneActions()
  const files = useAgentRightPaneFileState()

  const pluginById = useMemo(
    () => new Map(pluginCapabilities.map((cap) => [cap.contributionId, cap])),
    [pluginCapabilities]
  )

  const renderTabBody = useCallback(
    (
      tab: WorkbenchOpenTab,
      options: { readonly active: boolean; readonly group: WorkbenchDockGroup; readonly resizeSuspended: boolean }
    ) => {
      const { active, group, resizeSuspended } = options
      const sessionId = scope.meta.sessionId
      switch (tab.kind) {
        case 'file-browser':
        case 'file':
          return (
            <AgentRightPaneFilesPanel
              active={active}
              panelId={FILES_PANE_ID}
              scope={scope}
              group={group}
              selectionOverride={tab.kind === 'file' ? tab.file : null}
              isFileBrowser={tab.kind === 'file-browser'}
              tabKey={tab.key}
            />
          )
        case 'browser-empty':
        case 'browser':
          return (
            <AgentBrowserRightPanel
              active={active}
              panelId="browser"
              scope={scope}
              pageId={tab.kind === 'browser' ? tab.pageId : undefined}
              group={group}
            />
          )
        case 'terminal-empty':
        case 'terminal':
          return sessionId ? (
            <Suspense fallback={null}>
              <AgentWorkbenchTerminalPane
                group={group}
                sessionId={sessionId}
                active={active}
                resourceId={tab.kind === 'terminal' ? tab.id : null}
                resizeSuspended={resizeSuspended}
                renderHeaderMenu={({ items, onCloseAutoFocus }) => (
                  <AgentResourceHeaderMenu
                    active={active}
                    label={t('terminal.settings.title')}
                    onCloseAutoFocus={onCloseAutoFocus}>
                    {items}
                  </AgentResourceHeaderMenu>
                )}
              />
            </Suspense>
          ) : null
        case 'changes':
          return <AgentChangesRightPanel active={active} panelId={CHANGES_PANE_ID} scope={scope} group={group} />
        case 'trace':
          return <AgentTraceRightPanel active={active} panelId={TRACE_PANE_ID} scope={scope} />
        case 'flow':
          return <AgentFlowRightPanel active={active} panelId={tab.key} scope={scope} group={group} />
        case 'plugin': {
          const cap = pluginById.get(tab.id)
          if (!cap) return null
          const PluginPanel = cap.component
          return (
            <ErrorBoundary key={tab.instanceKey}>
              <PluginPanel active={active} panelId={cap.contributionId} scope={scope} />
            </ErrorBoundary>
          )
        }
      }
    },
    [pluginById, scope, t]
  )

  const filesReadiness = resolveAgentFilesReadiness(scope)
  const renderPendingFilesFallback = useCallback(
    () => <AgentRightPaneFilesPanel active={false} panelId={FILES_PANE_ID} scope={scope} group="right" />,
    [scope]
  )

  const value = useMemo(
    () => ({
      workspacePath: files.workspacePath,
      attachPathToContext: actions.attachPathToContext,
      filesReadiness,
      renderPendingFilesFallback,
      renderTabBody
    }),
    [actions.attachPathToContext, files.workspacePath, filesReadiness, renderPendingFilesFallback, renderTabBody]
  )

  return <AgentWorkbenchRenderContext value={value}>{children}</AgentWorkbenchRenderContext>
}

function AgentRightPaneFilesPanel({
  active,
  scope,
  group,
  selectionOverride,
  isFileBrowser,
  tabKey
}: RightPanelComponentProps<AgentRightPanelScope> & {
  group?: WorkbenchDockGroup
  selectionOverride?: ArtifactPaneFileSelection | null
  isFileBrowser?: boolean
  tabKey?: string
}) {
  const { t } = useTranslation()
  const state = useAgentRightPaneFileState()
  const actions = useAgentRightPaneActions()
  const meta = useAgentRightPaneMeta()
  const workbench = useOptionalAgentWorkbench()
  const resolvedSelection =
    selectionOverride !== undefined
      ? selectionOverride &&
        state.previewFileSelection &&
        isSameFileSelection(selectionOverride, state.previewFileSelection)
        ? state.previewFileSelection
        : selectionOverride
      : state.previewFileSelection
  const resolvedSession = state.getFileEditSession(resolvedSelection)
  const resolvedEditMode = resolvedSelection?.readOnly ? 'preview' : state.getFileEditMode(resolvedSelection)
  const resolvedSelectedFile =
    resolvedSelection && resolvedSelection.workspacePath === state.workspacePath
      ? resolvedSelection.filePath
      : isFileBrowser
        ? null
        : state.selectedFile
  const resolvedTabKey = tabKey ?? (resolvedSelection ? buildFileTabKey(resolvedSelection) : 'files')
  const lastSelectableFileRef = useRef<string | null>(null)
  // Save pending edits when closing the pane with autosave off, while preserving live dirty buffers across tab moves.
  const flushGuardRef = useRef({ session: resolvedSession, tabKey: resolvedTabKey, workbench })
  useLayoutEffect(() => {
    flushGuardRef.current = { session: resolvedSession, tabKey: resolvedTabKey, workbench }
  })
  useEffect(
    () => () => {
      const { session, tabKey: currentKey, workbench: wb } = flushGuardRef.current
      if (!session.isDirty) return
      if (wb && currentKey) {
        const owner = getTabGroup(wb.dockStateRef.current, currentKey)
        if (owner && wb.dockStateRef.current.openByGroup[owner]) return
      }
      session.flush().catch(() => {
        /* The retained session keeps the draft and reports the failure. */
      })
    },
    []
  )
  const model = useArtifactFileTreeModel({
    workspacePath: state.workspacePath,
    watchMissingRoot: meta.workspaceType === AGENT_WORKSPACE_TYPE.SYSTEM,
    treeOpen: meta.conversationState === 'ready' && active,
    expandedIds: state.fileTreeExpandedIds,
    searchKeyword: state.fileTreeSearchKeyword,
    enableFileSearch: true,
    selectedFile: resolvedSelectedFile,
    onExpandedIdsChange: actions.setFileTreeExpandedIds
  })

  // This subscription belongs to the files capability: message/status updates
  // cannot reach it, and filesystem updates cannot reach the other panels.
  useEffect(() => {
    if (!resolvedSelectedFile || !model.hasLoaded) {
      if (!resolvedSelectedFile) lastSelectableFileRef.current = null
      return
    }
    if (isSelectableFileNode(model.nodeById, resolvedSelectedFile)) {
      lastSelectableFileRef.current = resolvedSelectedFile
      return
    }
    if (lastSelectableFileRef.current !== resolvedSelectedFile) return
    if (
      resolvedSelection &&
      resolvedSelection.workspacePath === state.workspacePath &&
      resolvedSelection.filePath === resolvedSelectedFile
    ) {
      actions.closeFilePreview()
      return
    }
    lastSelectableFileRef.current = null
    actions.setSelectedFile(null)
  }, [actions, model.hasLoaded, model.nodeById, resolvedSelectedFile, resolvedSelection, state.workspacePath])

  const sessionId = meta.sessionId
  const insertSelectionReference = useCallback(
    (reference: ComposerFileReference) => {
      if (!sessionId) return
      if ('startLine' in reference) {
        actions.addCommittedLineComment(reference.path, {
          id: `line-comment:${reference.path}:${crypto.randomUUID()}`,
          startLine: reference.startLine,
          endLine: reference.endLine,
          comment: reference.comment
        })
      }
      void EventEmitter.emit(EVENT_NAMES.INSERT_COMPOSER_SELECTION_REFERENCE, {
        topicId: buildAgentSessionTopicId(sessionId),
        reference
      })
    },
    [actions, sessionId]
  )
  const pane = (
    <ArtifactPaneView
      paneTitle={scope.filesTitle}
      paneActions={group ? undefined : <RightPanelHeaderControls canMaximize />}
      renderHeader={(controls) => (
        <AgentResourceHeaderControls panelId="files" active={active}>
          {controls}
        </AgentResourceHeaderControls>
      )}
      renderHeaderMenu={
        group
          ? (items) => (
              <AgentResourceHeaderMenu active={active} label={t('agent.preview_pane.settings.title')}>
                {items}
              </AgentResourceHeaderMenu>
            )
          : undefined
      }
      workspacePath={state.workspacePath}
      previewFileSelection={resolvedSelection}
      fileTabs={state.fileTabs}
      onActivateFileTab={(tab) => {
        actions.activateFileTab(tab)
        if (group) workbench?.reportFileTabActivated(tab, group)
      }}
      onCloseFileTab={actions.closeFileTab}
      onRetainFileTab={actions.retainFileTab}
      onAttachPathToContext={actions.attachPathToContext}
      onPreviewClose={actions.closeFilePreview}
      fileSession={resolvedSession}
      editMode={resolvedEditMode}
      onEditModeChange={(mode) => actions.setFileEditModeFor(resolvedSelection, mode)}
      model={model}
      selectedFile={resolvedSelectedFile}
      onSelectedFileChange={actions.setSelectedFile}
      searchKeyword={state.fileTreeSearchKeyword}
      onSearchKeywordChange={actions.setFileTreeSearchKeyword}
      onInsertSelectionReference={insertSelectionReference}
      committedLineCommentsByPath={state.committedLineCommentsByPath}
      onRemoveCommittedLineComment={actions.removeCommittedLineComment}
      onUpdateCommittedLineComments={actions.updateCommittedLineComments}
    />
  )
  const workspacePath = AbsoluteFilePathSchema.safeParse(state.workspacePath)

  return actions.canOpenArtifactFile && workspacePath.success ? (
    <FilePreviewNavigationProvider openFile={actions.openFileFromPreview} workspacePath={workspacePath.data}>
      {pane}
    </FilePreviewNavigationProvider>
  ) : (
    pane
  )
}

const ANNOTATION_TOKEN_LABEL_MAX = 32

function AgentBrowserRightPanel({
  active,
  scope,
  pageId,
  group
}: RightPanelComponentProps<AgentRightPanelScope> & {
  pageId?: string
  group?: WorkbenchDockGroup
}) {
  const panelActions = useRightPanelActions()
  const workbench = useOptionalAgentWorkbench()
  const runtime = useAgentRightPaneRuntime()
  const { acceptDetectedBrowserUrl } = runtime
  const sessionId = scope.meta.sessionId
  const tabPrefix = useResourceTabPrefix()
  const detectedPreview = useAgentPreviewUrl(active, sessionId, runtime.messages, runtime.previewParts)

  useEffect(() => {
    if (active) acceptDetectedBrowserUrl(detectedPreview.url, detectedPreview.source)
  }, [acceptDetectedBrowserUrl, active, detectedPreview.source, detectedPreview.url])

  const target = useMemo(
    () => ({
      id: `agent-browser:${sessionId ?? 'unknown'}`.slice(0, WEBVIEW_ANNOTATION_LIMITS.targetId),
      label: (scope.meta.sessionName?.trim() || scope.browserTitle).slice(0, WEBVIEW_ANNOTATION_LIMITS.targetLabel)
    }),
    [scope.browserTitle, sessionId, scope.meta.sessionName]
  )

  // Every saved annotation lands in the composer as a reference chip the user can keep or delete.
  const handleAnnotationSaved = useCallback(
    ({ annotation, page, updated }: WebviewAnnotationSavedPayload) => {
      if (!sessionId) return
      const { comment } = annotation
      const label =
        comment.length > ANNOTATION_TOKEN_LABEL_MAX ? `${comment.slice(0, ANNOTATION_TOKEN_LABEL_MAX)}…` : comment
      const promptText = formatAgentWebviewAnnotationPrompt({ annotation, page })
      void EventEmitter.emit(EVENT_NAMES.INSERT_AGENT_COMPOSER_TOKEN, {
        updateOnly: updated,
        topicId: buildAgentSessionTopicId(sessionId),
        token: {
          id: `webview-annotation:${annotation.id}`,
          kind: 'webviewAnnotation' as const,
          label,
          description: promptText,
          promptText
        }
      })
    },
    [sessionId]
  )

  if (!sessionId) return null

  return (
    <AgentBrowserView
      initialUrl={runtime.browserUrl ?? undefined}
      securityProfile={runtime.browserProfile}
      sessionId={sessionId}
      pageId={pageId}
      agentAvatar={scope.meta.agentAvatar}
      target={target}
      isHostActive={active}
      onAnnotationSaved={handleAnnotationSaved}
      onActivatePage={
        group && workbench
          ? (targetPageId) => {
              const targetKey = `browser:${targetPageId}`
              const ownerGroup = getTabGroup(workbench.dockStateRef.current, targetKey)
              workbench.activateTabInGroup(ownerGroup ?? group, targetKey)
            }
          : undefined
      }
      toolbarActions={group ? undefined : <RightPanelHeaderControls canMaximize />}
      header={null}
      externalTabPrefix={tabPrefix}
      onEmpty={group && workbench ? () => workbench.closeGroup(group) : panelActions.close}
    />
  )
}

function AgentChangesRightPanel({
  active,
  scope,
  group
}: RightPanelComponentProps<AgentRightPanelScope> & { readonly group?: WorkbenchDockGroup }) {
  const { t } = useTranslation()
  const actions = useAgentRightPaneActions()
  const diffReviewRequest = use(AgentRightPaneDiffRequestContext)
  const sessionId = scope.meta.sessionId
  const workspacePath = scope.meta.workspacePath

  const turnDiffModel = useSessionChanges(sessionId)

  const labels = useMemo(
    () => ({
      partial: t('agent.diff.partial'),
      sessionAll: t('agent.diff.all_session_changes'),
      turnLabel: (turnNumber: number, filesCount: number) =>
        t('agent.diff.turn_scope_label', { turn: turnNumber, count: filesCount }),
      emptyMessage: t('agent.diff.empty.description')
    }),
    [t]
  )

  const readWorkspaceFile = useCallback(
    async (filePath: string): Promise<string | null> => {
      try {
        const selection = resolveArtifactPaneFileSelection(workspacePath, filePath)
        const fullPath = selection ? getArtifactPaneSelectionPath(selection) : filePath
        const metadata = await getFileMetadataByPath(fullPath)
        if (!metadata || metadata.size > MAX_DIFF_CONTEXT_FILE_BYTES) return null
        const content = await readTextFile(fullPath, { detectEncoding: true })
        return content.includes('\0') ? null : content
      } catch {
        return null
      }
    },
    [workspacePath]
  )

  const builtInSource = useMemo(
    () => turnDiffModel && createBuiltInSessionDiffSource(turnDiffModel, labels, { readWorkspaceFile }),
    [turnDiffModel, labels, readWorkspaceFile]
  )

  const pluginScope = useMemo<AgentSessionScope>(
    () => ({
      sessionId: sessionId ?? '',
      ...resolvePluginWorkspaceScope({
        workspaceId: scope.meta.workspaceId,
        environment: scope.meta.environment,
        workspacePath,
        workspaceType: scope.meta.workspaceType
      }),
      isStreaming: scope.isStreaming
    }),
    [
      scope.isStreaming,
      scope.meta.environment,
      scope.meta.workspaceId,
      scope.meta.workspaceType,
      sessionId,
      workspacePath
    ]
  )

  const insertDiffLineComment = useCallback(
    (filePath: string, diffComment: DiffLineComment) => {
      if (!sessionId) return
      const selection = resolveArtifactPaneFileSelection(workspacePath, filePath)
      const resolvedPath =
        (selection ? getArtifactPaneSelectionPath(selection) : null) ?? AbsoluteFilePathSchema.safeParse(filePath).data
      if (!resolvedPath) return
      const excerpt = [...diffComment.lines].slice(0, SELECTION_EXCERPT_MAX_LENGTH).join('')
      const reference: ComposerFileReference =
        diffComment.coordinateSpace === 'file'
          ? {
              path: resolvedPath,
              startLine: diffComment.startLine,
              endLine: diffComment.endLine,
              excerpt,
              comment: diffComment.comment
            }
          : {
              path: resolvedPath,
              kind: 'excerpt',
              excerpt,
              comment: diffComment.comment
            }
      void EventEmitter.emit(EVENT_NAMES.INSERT_COMPOSER_SELECTION_REFERENCE, {
        topicId: buildAgentSessionTopicId(sessionId),
        reference
      })
    },
    [sessionId, workspacePath]
  )

  const handleOpenFileInEditor = useCallback(
    (filePath: string) => {
      actions.openArtifactFile(filePath)
    },
    [actions]
  )

  if (!builtInSource) return null
  return (
    <LazyDiffReviewPanel
      active={active}
      scope={pluginScope}
      builtInSource={builtInSource}
      targetRequest={diffReviewRequest}
      paneActions={group ? undefined : <RightPanelHeaderControls canMaximize />}
      onLineComment={sessionId ? insertDiffLineComment : undefined}
      onOpenFileInEditor={actions.canOpenArtifactFile ? handleOpenFileInEditor : undefined}
    />
  )
}

const AgentToolFlowMessageList = memo(function AgentToolFlowMessageList({
  archiveSessionId,
  sourceSessionId,
  childActive,
  hasOlder = false,
  loadOlder,
  messages,
  partsByMessageId,
  title,
  toolCallId
}: {
  archiveSessionId?: string
  sourceSessionId?: string
  childActive?: boolean
  hasOlder?: boolean
  loadOlder?: () => void
  toolCallId: string
  title: string
  messages: CherryUIMessage[]
  partsByMessageId: MessagePartRows
}) {
  const actions = useAgentRightPaneActions()
  const { t } = useTranslation()
  const meta = useAgentRightPaneMeta()
  const [messageNavigation] = usePreference('chat.message.navigation_mode')
  const ownerSessionId = sourceSessionId ?? meta.sessionId
  const hasCustomOwnerSession = Boolean(sourceSessionId && sourceSessionId !== meta.sessionId)
  const { session: ownerSession } = useSession(hasCustomOwnerSession ? sourceSessionId! : null)
  const effectiveWorkspacePath = hasCustomOwnerSession
    ? ownerSession
      ? getSessionWorkingDirectory(ownerSession)
      : undefined
    : meta.workspacePath
  const childActivity = useMemo(() => {
    if (childActive === undefined) return undefined
    const store = new KeyedMessageActivityStore()
    store.update([], [], childActive ? 'streaming' : 'done')
    return store
  }, [childActive])
  const sessionId = archiveSessionId ?? ownerSessionId
  const topic = useMemo<Topic>(
    () => ({
      id: sessionId ? buildAgentSessionTopicId(sessionId) : 'agent-session:tool-flow',
      type: TopicType.Session,
      assistantId: ownerSession?.agentId ?? meta.agentId,
      name: ownerSession?.name ?? meta.sessionName ?? ownerSessionId ?? 'agent-tool-flow',
      lastActivityAt: FALLBACK_TIMESTAMP,
      createdAt: FALLBACK_TIMESTAMP,
      updatedAt: FALLBACK_TIMESTAMP,
      messages: []
    }),
    [meta.agentId, meta.sessionName, ownerSession?.agentId, ownerSession?.name, ownerSessionId, sessionId]
  )
  const { openAgentToolFlow, openArtifactFile: openRightPaneArtifactFile, previewInputFileInRightPane } = actions
  const openNestedFlow = useCallback(
    (input: AgentToolFlowOpenInput) =>
      openAgentToolFlow(
        {
          ...input,
          ...(sourceSessionId && !input.sourceSessionId ? { sourceSessionId } : {})
        },
        true
      ),
    [openAgentToolFlow, sourceSessionId]
  )
  const openOwnerArtifactFile = useCallback(
    (path: string, location?: FileLocation) => {
      const resolved = resolveWorkspaceFilePath(effectiveWorkspacePath, path) ?? path
      openRightPaneArtifactFile(resolved, location)
    },
    [effectiveWorkspacePath, openRightPaneArtifactFile]
  )
  const previewOwnerInputFile = useCallback(
    (input: MessageInputFilePreview) => {
      const resolved = resolveWorkspaceFilePath(effectiveWorkspacePath, input.previewPath) ?? input.previewPath
      previewInputFileInRightPane({ ...input, previewPath: resolved })
    },
    [effectiveWorkspacePath, previewInputFileInRightPane]
  )
  const streamTopicId = useAgentSessionStreamTopic(ownerSessionId)
  const target = useMemo(
    () =>
      ownerSessionId && archiveSessionId
        ? { kind: 'child' as const, sessionId: ownerSessionId, toolCallId }
        : { kind: 'topic' as const, topicId: streamTopicId },
    [archiveSessionId, ownerSessionId, streamTopicId, toolCallId]
  )
  const providerValue = useAgentMessageListProviderValue({
    topic,
    projectionTarget: target,
    messages,
    partsByMessageId,
    assistantProfile: { name: title },
    assistantId: ownerSession?.agentId ?? meta.agentId,
    isLoading: false,
    hasOlder,
    loadOlder,
    openAgentToolFlow: openNestedFlow,
    isAgentToolFlowActive: actions.isAgentToolFlowActive,
    openArtifactFile: actions.canOpenArtifactFile
      ? hasCustomOwnerSession
        ? effectiveWorkspacePath
          ? openOwnerArtifactFile
          : undefined
        : actions.openArtifactFile
      : undefined,
    previewInputFile: actions.canPreviewInputFileInRightPane
      ? hasCustomOwnerSession
        ? previewOwnerInputFile
        : actions.previewInputFileInRightPane
      : undefined,
    openBrowserUrl: actions.openBrowserUrl,
    openExternalUrl: actions.openExternalUrl,
    messageNavigation,
    // Tool output is commonly workspace-relative (`dist/report.md`). Without the
    // root, open/reveal cannot resolve it and the directory probe fails closed.
    workspacePath: effectiveWorkspacePath
  })
  const flowProviderValue = useMemo(
    () => ({
      ...providerValue,
      state: {
        ...providerValue.state,
        ...(childActivity && {
          messageActivityStore: childActivity,
          getMessageActivityState: childActivity.getSnapshot
        }),
        selection: undefined,
        renderConfig: {
          ...providerValue.state.renderConfig,
          collapseCompletedToolHistory: true,
          subagentListTitle: t('agent.right_pane.flow.child_subtasks')
        }
      }
    }),
    [childActivity, providerValue, t]
  )

  const partReader = useMemo(() => messageProjectionService.partsFor(target), [target])
  return (
    <ProjectionReaderProvider reader={partReader}>
      <ToolChangesContext value={null}>
        <MessageListProvider value={flowProviderValue} taskRows={partsByMessageId} taskTarget={target}>
          <div className="h-full min-h-0 [&_.MessageFooter]:hidden [&_.group-menu-bar]:hidden [&_.message-avatar]:hidden [&_.message-header-info-wrap]:hidden [&_.message-user_.message-content-container]:rounded-lg [&_.message-user_.message-content-container]:bg-background-subtle [&_.message-user_.message-content-container]:text-muted-foreground [&_.message-user>div>div]:max-w-full [&_.narrow-mode]:px-4!">
            <StreamStyleContext value={letters}>
              <MessageList scrollPositionKey={`${topic.id}:flow:${toolCallId}`} />
            </StreamStyleContext>
          </div>
        </MessageListProvider>
      </ToolChangesContext>
    </ProjectionReaderProvider>
  )
})

type FlowView = Pick<AgentToolFlowProjection, 'messages' | 'toolNodes' | 'selectedTool'> & {
  partsByMessageId: MessagePartRows
}

function isEmptyPendingFlow(flow: FlowView): boolean {
  if (flow.messages.length !== 1) return false
  const [only] = flow.messages
  if (only.role !== 'assistant' || only.metadata?.status !== 'pending') return false
  const parts = messagePartsAt(flow.partsByMessageId, only.id) ?? only.parts ?? []
  return parts.length === 0
}

function assertNeverInspector(value: never): never {
  throw new Error(`Unhandled task inspector kind: ${JSON.stringify(value)}`)
}

function DelegatedFlowRightPanel({
  active,
  tab,
  previousTab,
  goBackFlow,
  renderDelegatedSession
}: {
  active: boolean
  tab: AgentFlowTab
  previousTab: AgentFlowTab | null
  goBackFlow: () => void
  renderDelegatedSession?: (props: DelegatedSessionRenderProps) => ReactNode
}) {
  const panelActions = useRightPanelActions()
  const handleBack = useCallback(() => {
    if (!previousTab) return
    goBackFlow()
    panelActions.requestOpen(getFlowTabValue(previousTab.toolCallId), { userInitiated: true })
  }, [goBackFlow, panelActions, previousTab])

  return (
    renderDelegatedSession?.({
      sessionId: tab.delegationSessionId!,
      agentId: tab.delegationAgentId,
      active,
      previousFlowTab: previousTab,
      onGoBack: previousTab ? handleBack : undefined
    }) ?? null
  )
}

function ToolFlowRightPanel({
  active,
  tab,
  scope,
  group
}: {
  active: boolean
  tab: AgentFlowTab & WorkbenchFlowTabMeta
  scope: AgentRightPanelScope
  group?: WorkbenchDockGroup
}) {
  const meta = useAgentRightPaneMeta()
  const runtime = useAgentRightPaneRuntime()
  const hasCustomSourceSession = Boolean(tab.sourceSessionId && tab.sourceSessionId !== meta.sessionId)
  const effectiveSessionId = tab.sourceSessionId ?? meta.sessionId
  const { t } = useTranslation()
  const isShellFlow = tab.flowKind === 'shell'
  const child = useAgentChildProjection(
    effectiveSessionId ?? '',
    tab.toolCallId,
    active && !isShellFlow && !!effectiveSessionId
  )
  const sourceSessionHistory = useAgentSessionParts(
    hasCustomSourceSession && !child?.view ? (effectiveSessionId ?? '') : '',
    {
      enabled: active && hasCustomSourceSession && !child?.view,
      fetchOnMount: true
    }
  )
  const sourceMessages = hasCustomSourceSession ? sourceSessionHistory.messages : runtime.messages
  const sourceBaselineParts = hasCustomSourceSession
    ? sourceSessionHistory.persistedPartsByMessageId
    : runtime.partsByMessageId
  const contextUsage = useAgentSessionContextUsage(child?.view?.sessionId)
  const flowParts = useAgentToolParts(
    active && !child?.view ? effectiveSessionId : undefined,
    sourceBaselineParts,
    isAgentFlowPart
  )
  const deferredToolResult = useMemo(
    () => findDeferredToolResult(flowParts, tab.toolCallId),
    [flowParts, tab.toolCallId]
  )
  const { output: selectedToolOutput } = useToolResult(active ? deferredToolResult : undefined, 'preview')
  const retainedFlowRef = useRef<FlowView | null>(null)
  const retainedInspectorRef = useRef<AgentTaskInspectorModel | null>(null)
  const inspector = useMemo<AgentTaskInspectorModel | null>(
    () =>
      !tab
        ? null
        : !active && retainedInspectorRef.current && retainedInspectorRef.current.toolCallId === tab.toolCallId
          ? retainedInspectorRef.current
          : buildAgentTaskInspectorModel({
              tab,
              messages: runtime.messages,
              partsByMessageId: flowParts,
              selectedToolOutput,
              task: scope.flowTask,
              liveBackgroundTaskId: scope.flowBackgroundTaskId
            }),
    [active, flowParts, runtime.messages, scope.flowBackgroundTaskId, scope.flowTask, selectedToolOutput, tab]
  )
  const flow = useMemo<FlowView>(
    () =>
      isShellFlow
        ? { messages: [], partsByMessageId: {}, toolNodes: [] }
        : child?.view
          ? {
              messages: [...child.view.messages],
              partsByMessageId: child.partsByMessageId,
              toolNodes: []
            }
          : !active && retainedFlowRef.current
            ? retainedFlowRef.current
            : buildAgentToolFlowProjection(sourceMessages, flowParts, tab?.toolCallId, selectedToolOutput),
    [
      active,
      isShellFlow,
      sourceMessages,
      flowParts,
      selectedToolOutput,
      tab?.toolCallId,
      child?.view,
      child?.partsByMessageId
    ]
  )
  useLayoutEffect(() => {
    if (active) {
      retainedFlowRef.current = flow
      retainedInspectorRef.current = inspector
    }
  }, [active, flow, inspector])

  if (!inspector) return null

  const taskPath = [tab.title]
  const visited = new Set([tab.toolCallId])
  let parentId = flow.selectedTool?.parentToolCallId
  while (parentId && !visited.has(parentId)) {
    visited.add(parentId)
    const parent = flow.toolNodes.find((node) => node.toolCallId === parentId)
    if (!parent) break
    taskPath.unshift(parent.title ?? parent.toolName)
    parentId = parent.parentToolCallId
  }
  const isNested = taskPath.length > 1
  if (isNested) taskPath.unshift(t('agent.right_pane.flow.main_task'))
  const pathLabel = isNested ? taskPath.join(' › ') : undefined
  const nestedPathLabel =
    pathLabel ??
    (scope.previousFlowTab
      ? [t('agent.right_pane.flow.main_task'), scope.previousFlowTab.title, tab.title].join(' › ')
      : undefined)
  const flowUsage = child?.view ? (
    <AgentFlowContextUsage
      sessionId={child.view.sessionId}
      usage={contextUsage.usage}
      percentage={contextUsage.percentage}
    />
  ) : null

  const flowHeader = group ? (
    <>
      <AgentResourceHeaderControls active={active}>{flowUsage}</AgentResourceHeaderControls>
      {nestedPathLabel && (
        <div className="flex h-9 shrink-0 items-center border-b-[0.5px] border-border px-2 text-sm">
          <AgentFlowPanelTitle
            title={tab.title}
            pathLabel={nestedPathLabel}
            previousTab={scope.previousFlowTab}
            goBack={scope.goBackFlow}
            group={group}
          />
        </div>
      )}
    </>
  ) : (
    <div className="flex h-(--navbar-height) shrink-0 items-center gap-1.5 border-b-[0.5px] border-border px-2">
      <AgentFlowPanelTitle
        title={tab.title}
        pathLabel={nestedPathLabel}
        previousTab={scope.previousFlowTab}
        goBack={scope.goBackFlow}
        group={group}
      />
      {flowUsage}
      <RightPanelHeaderControls canMaximize={false} />
    </div>
  )

  const renderConversationBody = () => (
    <>
      <div className="min-h-0 flex-1">
        <AgentToolFlowMessageList
          archiveSessionId={child?.view?.sessionId}
          sourceSessionId={tab.sourceSessionId}
          childActive={child?.view?.active}
          hasOlder={child?.hasOlder}
          loadOlder={child?.loadOlder}
          toolCallId={tab.toolCallId}
          title={tab.title}
          messages={flow.messages}
          partsByMessageId={flow.partsByMessageId}
        />
      </div>
      {(child?.error || child?.view?.diagnostic) && (
        <p role="alert" className="px-4 py-2 text-sm text-error">
          {child?.error ?? child?.view?.diagnostic}
        </p>
      )}
    </>
  )

  let body: ReactNode
  switch (inspector.kind) {
    case 'shell':
      body = <AgentShellFlowView active={active} sessionId={meta.sessionId} model={inspector} />
      break
    case 'workflow':
      body =
        !child?.view && (!flow.messages.length || isEmptyPendingFlow(flow)) ? (
          <AgentWorkflowPendingView sessionId={meta.sessionId} model={inspector} />
        ) : (
          renderConversationBody()
        )
      break
    case 'subagent':
      body =
        !flow.messages.length && !child?.view ? (
          <EmptyState
            className="[&_h3]:font-medium [&_h3]:text-foreground"
            icon={GitBranch}
            title={tab.title || t('agent.right_pane.flow.no_messages.title')}
            description={t('agent.right_pane.flow.no_messages.description')}
          />
        ) : (
          renderConversationBody()
        )
      break
    default:
      return assertNeverInspector(inspector)
  }

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {flowHeader}
      {body}
    </div>
  )
}

function AgentFlowRightPanel({
  active,
  panelId,
  scope,
  group
}: RightPanelComponentProps<AgentRightPanelScope> & { group?: WorkbenchDockGroup }) {
  const tab = scope.flowTab && getFlowTabValue(scope.flowTab.toolCallId) === panelId ? scope.flowTab : null
  if (!tab) return null
  if (tab.delegationSessionId) {
    return (
      <DelegatedFlowRightPanel
        active={active}
        tab={tab}
        previousTab={scope.previousFlowTab}
        goBackFlow={scope.goBackFlow}
        renderDelegatedSession={scope.renderDelegatedSession}
      />
    )
  }
  return <ToolFlowRightPanel active={active} tab={tab} scope={scope} group={group} />
}

function AgentFlowContextUsage({
  sessionId,
  usage,
  percentage
}: {
  sessionId: string
  usage: ReturnType<typeof useAgentSessionContextUsage>['usage']
  percentage: number | null
}) {
  const { t } = useTranslation()
  const [tokenFormat] = usePreference('chat.input.context_usage_format')
  if (!usage || percentage === null) return null

  return (
    <Tooltip
      placement="bottom"
      sideOffset={8}
      showArrow={false}
      classNames={{
        placeholder: 'inline-grid shrink-0',
        content:
          'w-64 max-w-64 rounded-md border border-border bg-card p-3 text-card-foreground shadow-md dark:bg-card dark:text-card-foreground'
      }}
      content={
        <AgentContextUsageSummary
          usage={usage}
          percentage={percentage}
          showCategories={false}
          tokenFormat={tokenFormat}
        />
      }>
      <ContextUsageMeter
        label={t('agent.right_pane.info.context_usage')}
        percentage={percentage}
        onPointerEnter={() => {
          void ipcApi.request('ai.agent.session.refresh_context_usage', { sessionId })
        }}
      />
    </Tooltip>
  )
}

function AgentFlowPanelTitle({
  title,
  pathLabel,
  previousTab,
  goBack,
  group
}: {
  title: string
  pathLabel?: string
  previousTab: AgentFlowTab | null
  goBack: () => void
  group?: WorkbenchDockGroup
}) {
  const panelActions = useRightPanelActions()
  const workbench = useOptionalAgentWorkbench()
  const details = useAgentSessionDetails()
  const { t } = useTranslation()

  return (
    <div className="flex min-w-0 flex-1 items-center gap-0.5">
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className="shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground"
        aria-label={t('common.back')}
        onClick={() => {
          if (previousTab) {
            goBack()
            panelActions.requestOpen(getFlowTabValue(previousTab.toolCallId), { userInitiated: true })
          } else {
            if (group && workbench) workbench.closeGroup(group)
            else panelActions.close()
            details.openDetails()
          }
        }}>
        <ArrowLeft size={16} />
      </Button>
      {pathLabel ? (
        <Breadcrumb className="min-w-0 flex-1" aria-label={t('agent.right_pane.flow.main_task')}>
          <BreadcrumbList className="min-w-0 flex-nowrap gap-1">
            <BreadcrumbItem className="min-w-0">
              <OverflowTooltip content={pathLabel} asChild>
                <BreadcrumbPage
                  data-testid="shell-tab-title"
                  className="block min-w-0 truncate text-sm font-normal text-muted-foreground">
                  {pathLabel}
                </BreadcrumbPage>
              </OverflowTooltip>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
      ) : (
        <span
          data-testid="shell-tab-title"
          className="min-w-0 flex-1 truncate px-1 text-sm font-medium text-foreground select-none">
          {title}
        </span>
      )}
    </div>
  )
}

/** Foreground runs belong to one assistant row; detached runs use the runtime's current membership snapshot. */
function useAgentRunLiveness(
  messages: CherryUIMessage[],
  backgroundTasks: AgentSessionBackgroundTasks
): AgentRunLiveness {
  return useMemo(() => {
    const activeMessageIds = new Set(
      messages
        .filter((message) => message.role === 'assistant' && message.metadata?.status === 'pending')
        .map((message) => message.id)
    )
    const liveBackgroundTaskIds = new Set(backgroundTasks.map((task) => task.id))
    return { activeMessageIds, liveBackgroundTaskIds }
  }, [backgroundTasks, messages])
}

function useAgentRightPaneStatus(active = true): AgentRightPaneStatus {
  const runtime = useAgentRightPaneRuntime()
  const meta = useAgentRightPaneMeta()
  const backgroundTasks = useAgentSessionBackgroundTasks(meta.sessionId)
  // Current-process per-task lifecycle edges.
  const lateTaskEvents = useAgentSessionTaskEvents(meta.sessionId)
  const liveness = useAgentRunLiveness(runtime.messages, backgroundTasks)
  const retainedStatusRef = useRef<AgentRightPaneStatus | null>(null)
  const statusParts = useAgentToolParts(
    active ? meta.sessionId : undefined,
    runtime.partsByMessageId,
    isAgentStatusPart
  )
  const status = useMemo(
    () =>
      !active && retainedStatusRef.current
        ? retainedStatusRef.current
        : buildAgentRightPaneStatus(runtime.messages, statusParts, lateTaskEvents, liveness),
    [active, runtime.messages, statusParts, lateTaskEvents, liveness]
  )
  useLayoutEffect(() => {
    if (active) retainedStatusRef.current = status
  }, [active, status])
  return status
}

interface AgentComposerStatusCapsuleProps {
  sessionId?: string
  streaming?: boolean
  onOpenToolFlow?: (input: { toolCallId: string; title?: string; flowKind?: AgentTaskFlowKind }) => void
}

export function AgentComposerStatusCapsule({
  sessionId,
  streaming = false,
  onOpenToolFlow
}: AgentComposerStatusCapsuleProps) {
  const { t } = useTranslation()
  const status = useAgentRightPaneStatus()
  const backgroundTasks = useAgentSessionBackgroundTasks(sessionId)

  const hasOpenTasks = status.tasks.some((task) => task.status === 'pending' || task.status === 'in_progress')
  const planVisible = status.isTaskPlanActive && status.totalTaskCount > 0 && hasOpenTasks
  const hasBackground = Boolean(sessionId) && backgroundTasks.length > 0
  if (!planVisible && !hasBackground) return null

  const explicitActiveTaskIndex = status.tasks.findIndex((task) => task.status === 'in_progress')
  const inferredActiveTaskIndex =
    explicitActiveTaskIndex < 0 ? status.tasks.findIndex((task) => task.status === 'pending') : -1
  const currentTaskIndex =
    explicitActiveTaskIndex >= 0
      ? explicitActiveTaskIndex
      : inferredActiveTaskIndex >= 0
        ? inferredActiveTaskIndex
        : status.tasks.findIndex((task) => task.status !== 'completed')
  const inferredActiveTaskId = inferredActiveTaskIndex >= 0 ? status.tasks[inferredActiveTaskIndex]?.id : undefined
  const currentTaskNumber = currentTaskIndex >= 0 ? currentTaskIndex + 1 : status.completedTaskCount + 1
  const progressPercentage = planVisible ? (status.completedTaskCount / status.totalTaskCount) * 100 : 0
  const progressLabel = t('agent.right_pane.status.task_count', {
    completed: status.completedTaskCount,
    total: status.totalTaskCount
  })
  const compactProgressLabel = t('agent.right_pane.status.task_progress_compact', {
    current: currentTaskNumber,
    total: status.totalTaskCount
  })
  const testId = planVisible
    ? hasBackground
      ? 'agent-composer-status-capsule'
      : 'agent-task-progress-capsule'
    : 'agent-background-tasks-capsule'

  return (
    <div
      aria-label={
        !planVisible && hasBackground
          ? t('agent.composer.background_running', { count: backgroundTasks.length })
          : undefined
      }
      className="pointer-events-none flex w-full justify-center px-4 pb-2"
      data-testid={testId}>
      <ComposerFloatingCapsule className="gap-0 px-1.5">
        {planVisible && (
          <AgentStatusCapsulePopover
            viewportTestId="agent-task-progress-details"
            trigger={
              <button
                type="button"
                className="flex min-w-0 items-center gap-1.5 rounded-full px-1.5 py-1 text-inherit outline-none hover:bg-muted focus-visible:bg-accent/50">
                <span
                  role="progressbar"
                  aria-label={progressLabel}
                  aria-valuemin={0}
                  aria-valuemax={status.totalTaskCount}
                  aria-valuenow={status.completedTaskCount}
                  className="flex shrink-0 items-center justify-center">
                  <CircularProgress
                    value={progressPercentage}
                    size={17}
                    strokeWidth={2}
                    className="stroke-border"
                    progressClassName="stroke-info transition-[stroke-dashoffset] duration-300 motion-reduce:transition-none"
                  />
                </span>
                <span aria-live="polite" className="tabular-nums">
                  {compactProgressLabel}
                </span>
              </button>
            }>
            <div className="mb-1 flex items-baseline justify-between gap-2 border-b border-border-subtle px-1.5 pb-1.5 text-xs leading-4">
              <span className="font-medium text-foreground">{t('agent.right_pane.info.plan')}</span>
              <span className="text-muted-foreground tabular-nums">
                {t('agent.right_pane.status.task_count', {
                  completed: status.completedTaskCount,
                  total: status.totalTaskCount
                })}
              </span>
            </div>
            <AgentPlanTaskList tasks={status.tasks} activeTaskId={inferredActiveTaskId} />
          </AgentStatusCapsulePopover>
        )}
        {planVisible && hasBackground && <span aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border" />}
        {hasBackground && sessionId && (
          <AgentBackgroundTaskSegment sessionId={sessionId} streaming={streaming} onOpenToolFlow={onOpenToolFlow} />
        )}
      </ComposerFloatingCapsule>
    </div>
  )
}

export function AgentTaskProgressCapsule() {
  return <AgentComposerStatusCapsule />
}

const EMPTY_TASK_CONVERSATIONS: readonly TaskConversation[] = []

type DesktopControls = ReturnType<typeof useAgentDesktopControls>
const DesktopControlsContext = createContext<{
  rows: NonNullable<DesktopControls['controls']>
  failed: boolean
  pending: DesktopControls['pending']
  stopApp: DesktopControls['stopApp']
} | null>(null)
const SubagentConfigContext = createContext<(() => void) | null>(null)

function AgentSessionPluginBridge({ scope, children }: { scope: AgentSessionScope | null; children: ReactNode }) {
  const panelActions = useRightPanelActions()
  const { openArtifactFile, openDiffReview } = useAgentRightPaneActions()
  const { dismissPopup } = useAgentSessionDetails()
  const pluginSessionActions = useMemo<AgentSessionActions>(
    () => ({
      openRightPanel: (panelId: string) => {
        if (!panelActions.tryOpen(panelId, { userInitiated: true })) {
          panelActions.requestOpen(panelId, { userInitiated: true })
        }
        dismissPopup()
      },
      openDiffReview: (target) => {
        openDiffReview(target)
        dismissPopup()
      },
      openFileInEditor: (filePath: string, line?: number) => {
        openArtifactFile(filePath, line !== undefined ? { line } : undefined)
        dismissPopup()
      }
    }),
    [dismissPopup, openArtifactFile, openDiffReview, panelActions]
  )
  return (
    <AgentSessionPluginProvider scope={scope} actions={pluginSessionActions}>
      {children}
    </AgentSessionPluginProvider>
  )
}

function AgentDetailsScope({
  children,
  present,
  pluginSessionScope
}: {
  children: ReactNode
  present: boolean
  pluginSessionScope: AgentSessionScope | null
}) {
  const meta = useAgentRightPaneMeta()
  const panel = useRightPanelState()
  const desktopControls = useAgentDesktopControls()
  const [subagentConfigOpen, setSubagentConfigOpen] = useState(false)
  const openSubagentConfig = useCallback(() => setSubagentConfigOpen(true), [])
  const ownerKey = meta.sessionId && meta.agentId ? `agent:${meta.sessionId}:${meta.agentId}` : undefined
  const rows =
    desktopControls.controls?.filter(
      (row) =>
        ownerKey &&
        row.ownerId === ownerKey &&
        typeof row.appId === 'string' &&
        row.appId.length > 0 &&
        ['opening', 'active', 'stopping', 'stopped', 'unconfirmed'].includes(row.status)
    ) ?? []
  const { t } = useTranslation()
  useEffect(() => {
    if (desktopControls.failed) toast.error(t('agent.right_pane.info.desktop_control.load_failed'))
  }, [desktopControls.failed, t])
  const detailsAvailable =
    present && meta.conversationState === 'ready' && !!meta.sessionId && !panel.presentationMaximized
  const [sections] = usePreference('agent.details.sections')
  const showProject =
    meta.workspaceType === 'user' && !sections.some(({ id, visible }) => id === 'workspace' && !visible)
  const taskConversations = useTaskConversations(detailsAvailable)
  const scheduledTasks =
    (meta.sessionId ? taskConversations.get(meta.sessionId) : undefined) ?? EMPTY_TASK_CONVERSATIONS
  const automationsIndicator = getAutomationsIndicator(scheduledTasks, [])
  return (
    <DesktopControlsContext
      value={{
        rows,
        failed: desktopControls.failed,
        pending: desktopControls.pending,
        stopApp: desktopControls.stopApp
      }}>
      <SubagentConfigContext value={openSubagentConfig}>
        <SessionMcpActivityProvider sessionId={meta.sessionId} agentId={meta.agentId}>
          <AgentSessionDetailsProvider
            sessionId={meta.sessionId}
            available={detailsAvailable}
            showProjectGuide={showProject && Boolean(meta.workspaceName)}
            indicator={automationsIndicator}>
            <AgentRunTaskStopsProvider>
              <AgentSessionPluginBridge scope={pluginSessionScope}>
                <ProfileDetailsExclusivity />
                <AgentWorkbenchShortcuts active={present && meta.conversationState === 'ready'} />
                {present && meta.conversationState === 'ready' && meta.sessionId && meta.workspacePath && (
                  <AgentWorkspaceOpenShortcut workspacePath={meta.workspacePath} />
                )}
                {children}
                {subagentConfigOpen && meta.sessionId && meta.agentId ? (
                  <SubagentConfigDialog
                    open={subagentConfigOpen}
                    onOpenChange={setSubagentConfigOpen}
                    sessionId={meta.sessionId}
                    agentId={meta.agentId}
                  />
                ) : null}
              </AgentSessionPluginBridge>
            </AgentRunTaskStopsProvider>
          </AgentSessionDetailsProvider>
        </SessionMcpActivityProvider>
      </SubagentConfigContext>
    </DesktopControlsContext>
  )
}

/** The profile pane and the session details card never show together: opening either closes the other. */
function ProfileDetailsExclusivity() {
  const panel = useRightPanelState()
  const panelActions = useRightPanelActions()
  const details = useAgentSessionDetails()
  const profileOpen = panel.isActive(PROFILE_PANE_ID)
  const detailsOpen = details.popupOpen
  const previousRef = useRef({ profileOpen, detailsOpen })

  useEffect(() => {
    const previous = previousRef.current
    previousRef.current = { profileOpen, detailsOpen }
    if (!profileOpen || !detailsOpen) return
    if (!previous.profileOpen) details.setOpen(false)
    else if (!previous.detailsOpen) panelActions.close()
  }, [details, detailsOpen, panelActions, profileOpen])

  return null
}

function AgentProfileRightPanel({ scope }: RightPanelComponentProps<AgentRightPanelScope>) {
  const actions = useRightPanelActions()
  const paneActions = useAgentRightPaneActions()
  const { agentId, sessionId, workspacePath, model, onModelChange } = scope.meta
  const filesReady = actions.canOpen(FILES_PANE_ID)
  const workspace = useMemo(
    () =>
      workspacePath
        ? {
            path: workspacePath,
            open: filesReady ? () => actions.tryOpen(FILES_PANE_ID, { userInitiated: true }) : undefined
          }
        : undefined,
    [actions, filesReady, workspacePath]
  )
  return agentId ? (
    <AgentProfilePane
      agentId={agentId}
      sessionId={sessionId}
      workspace={workspace}
      onOpenOutput={paneActions.canOpenArtifactFile ? paneActions.openArtifactFile : undefined}
      model={model}
      onModelChange={onModelChange}
    />
  ) : null
}

function AgentDetailsContent() {
  const meta = useAgentRightPaneMeta()
  const navigation = useOverviewNavigation(meta.browserEnabled ?? true)
  const { sessionId } = meta
  const actions = useAgentRightPaneActions()
  const details = useAgentSessionDetails()
  const status = useAgentRightPaneStatus()
  const { usage, percentage } = useAgentSessionContextUsage(sessionId, meta.model)
  const cost = useAgentSessionCost(sessionId)
  const compaction = useAgentSessionCompaction(sessionId)
  const desktopControls = use(DesktopControlsContext)
  const openSubagentConfig = use(SubagentConfigContext)
  const { session } = useSession(sessionId ?? null)
  const { agent: activeAgent } = useAgent(meta.agentId ?? null)
  const localView = useLocalAgentSessionInfo(sessionId ?? '', Boolean(sessionId && activeAgent?.type === 'local'))
  const liveActiveModel = localView?.info?.activeModel
  const liveLocalModelName =
    (liveActiveModel && localView?.info?.models?.find((option) => option.id === liveActiveModel.id)?.name) ||
    liveActiveModel?.name ||
    liveActiveModel?.id
  const gatewayModelId =
    activeAgent?.localRuntime?.sourceModelViaGateway && activeAgent.localRuntime.sourceModelId
      ? activeAgent.localRuntime.sourceModelId
      : null
  const { model: gatewayModel } = useModelById(gatewayModelId)
  const activeModelLabel =
    meta.model?.name ??
    gatewayModel?.name ??
    meta.localModelName ??
    liveLocalModelName ??
    activeAgent?.localRuntime?.nativeModel
  const contextWindow = usage?.contextWindow ?? meta.model?.contextWindow ?? null
  const configuredSubagentCount =
    normalizeSubagentDelegation(session?.subagentDelegation ?? undefined, meta.agentId)?.members.length ?? 0
  const mcpActivity = useOptionalSessionMcpActivity()
  const taskConversations = useTaskConversations(!!sessionId)
  const scheduledTasks = (sessionId ? taskConversations.get(sessionId) : undefined) ?? EMPTY_TASK_CONVERSATIONS
  const { delegations, mutate: mutateDelegations } = useSessionDelegations(sessionId)
  const refreshMissingUsage = useEffectEvent(async (sessionId: string) => {
    if (percentage !== null || compaction.status === 'compacting') return
    try {
      await ipcApi.request('ai.agent.session.refresh_context_usage', { sessionId })
    } catch (error) {
      logger.warn('Could not refresh context usage', { sessionId, error })
    }
  })
  useEffect(() => {
    if (sessionId) void refreshMissingUsage(sessionId)
  }, [sessionId])

  return (
    <div key={meta.sessionId}>
      <AgentSessionDetailsSections
        desktopControls={desktopControls?.rows}
        pendingDesktopControls={desktopControls?.pending}
        stopDesktopControl={desktopControls?.stopApp}
        mcpConnectors={mcpActivity?.connectors}
        mcpSummary={mcpActivity?.summaryText}
        mcpHasActiveActivity={mcpActivity?.hasActiveActivity}
        mcpBusyId={mcpActivity?.busyId}
        scheduledTasks={scheduledTasks}
        onOpenScheduledTask={(taskId) => {
          openRoute('/app/scheduled-tasks', { taskId })
          details.dismissPopup()
        }}
        mcpWatches={mcpActivity?.watches}
        onRespondMcpTask={(taskId) => void mcpActivity?.openRespondTask(taskId)}
        onCancelMcpTask={(taskId) => void mcpActivity?.cancelTask(taskId)}
        onDismissMcpTask={mcpActivity?.dismissSettledTask}
        onPauseMcpWatch={(subscriptionId) => void mcpActivity?.pauseWatch(subscriptionId)}
        onResumeMcpWatch={(subscriptionId) => void mcpActivity?.resumeWatch(subscriptionId)}
        onDeleteMcpWatch={(subscriptionId) => void mcpActivity?.deleteWatch(subscriptionId)}
        contextUsage={
          usage?.used ? (
            <AgentContextUsageSummary
              cost={cost}
              usage={usage}
              percentage={percentage}
              isCompacting={compaction.status === 'compacting'}
            />
          ) : null
        }
        status={status}
        sessionId={meta.sessionId}
        activeAgent={activeAgent}
        activeModelLabel={activeModelLabel}
        contextWindow={contextWindow}
        delegations={delegations}
        configuredSubagentCount={configuredSubagentCount}
        onConfigureSubagents={
          meta.sessionId && meta.agentId && openSubagentConfig
            ? () => {
                details.dismissPopup()
                openSubagentConfig()
              }
            : undefined
        }
        onOpenDelegation={
          actions.canOpenAgentToolFlow
            ? (item) => {
                actions.openAgentToolFlow({
                  toolCallId: `delegation:${item.requestId}`,
                  title: item.sessionName || item.agentName,
                  delegationSessionId: item.targetSessionId,
                  delegationAgentId: item.agentId
                })
                details.dismissPopup()
              }
            : undefined
        }
        onCancelDelegation={async (item) => {
          try {
            await ipcApi.request('ai.agent.delegation.cancel', {
              originSessionId: item.originSessionId,
              requestId: item.requestId
            })
            await mutateDelegations()
          } catch (error) {
            toast.error(formatErrorMessage(error))
          }
        }}
        workspacePath={meta.workspacePath}
        workspaceName={meta.workspaceName}
        environmentName={meta.environment ? formatWorkspaceEnvironmentName(meta.environment.name) : undefined}
        workspaceType={meta.workspaceType}
        navigation={navigation}
        subscription={
          sessionId &&
          meta.agentId &&
          meta.subscriptionUsageRevision && (
            <AgentSubscriptionUsage
              key={JSON.stringify([meta.agentId, meta.subscriptionUsageRevision])}
              agentId={meta.agentId}
              sessionId={sessionId}
              cacheKey={meta.subscriptionUsageRevision}
            />
          )
        }
        onOpenFlow={
          actions.canOpenAgentToolFlow
            ? (input) => {
                actions.openAgentToolFlow(input)
                details.dismissPopup()
              }
            : undefined
        }
        onOpenArtifact={
          actions.canOpenArtifactFile
            ? (path) => {
                actions.openArtifactFile(path)
                details.dismissPopup()
              }
            : undefined
        }
      />
    </div>
  )
}

function AgentTraceRightPanel({ active, scope }: RightPanelComponentProps<AgentRightPanelScope>) {
  const traceTopicId = useAgentSessionStreamTopic(scope.meta.sessionId)
  if (!active) return null
  return (
    <Suspense fallback={null}>
      <TracePane payload={{ topicId: traceTopicId, traceId: scope.meta.traceId ?? '' }} />
    </Suspense>
  )
}

function resolveAgentFilesReadiness(scope: AgentRightPanelScope): RightPanelReadiness {
  if (scope.meta.conversationState !== 'ready') return scope.meta.conversationState
  if (scope.filePreviewSelection) return 'ready'
  if (scope.meta.workspaceType === AGENT_WORKSPACE_TYPE.SYSTEM && !scope.hasSystemWorkspaceEntries) {
    return 'unavailable'
  }
  return scope.meta.workspacePath ? 'ready' : 'unavailable'
}

function resolveAgentTraceReadiness(scope: AgentRightPanelScope): RightPanelReadiness {
  if (!scope.developerMode || scope.meta.conversationState === 'unavailable') return 'unavailable'
  if (scope.meta.conversationState === 'pending') return 'pending'
  return scope.meta.sessionId ? 'ready' : 'unavailable'
}

/** Stable capability registry; runtime messages are intentionally absent. */
const CHANGES_PANE_ID = 'changes'
const TRACE_PANE_ID = 'trace'
const BROWSER_PANE_ID = 'browser'
const TERMINAL_PANE_ID = 'terminal'
const AGENT_RESOURCE_PANE_CAPABILITY = createResourcePaneCapability<AgentRightPanelScope>({
  instanceKey: 'agent-resources'
})

const AGENT_TRACE_PANE_CAPABILITY = {
  component: AgentTraceRightPanel,
  resolve: (scope: AgentRightPanelScope) => ({
    id: TRACE_PANE_ID,
    instanceKey: `session:${scope.meta.sessionId ?? ''}:trace:${scope.meta.traceId ?? ''}`,
    title: scope.traceTitle,
    readiness: resolveAgentTraceReadiness(scope),
    canMaximize: false
  })
} satisfies RightPanelCapability<AgentRightPanelScope>
const WORKBENCH_LAUNCHER_PANE_CAPABILITY = {
  component: AgentWorkbenchLauncher,
  resolve: (scope: AgentRightPanelScope) => ({
    id: WORKBENCH_LAUNCHER_PANE_ID,
    instanceKey: `session:${scope.meta.sessionId ?? ''}:workbench-launcher`,
    title: scope.workbenchTitle,
    readiness: scope.meta.sessionId && scope.meta.conversationState !== 'unavailable' ? 'ready' : 'unavailable',
    headerMode: 'content',
    canMaximize: false
  })
} satisfies RightPanelCapability<AgentRightPanelScope>
const AGENT_BROWSER_PANE_CAPABILITY = {
  component: AgentBrowserRightPanel,
  resolve: (scope: AgentRightPanelScope) => ({
    id: BROWSER_PANE_ID,
    instanceKey: `session:${scope.meta.sessionId ?? ''}:browser`,
    title: scope.browserTitle,
    readiness: scope.meta.sessionId && scope.meta.conversationState !== 'unavailable' ? 'ready' : 'unavailable',
    headerMode: 'content',
    canMaximize: true
  })
} satisfies RightPanelCapability<AgentRightPanelScope>
const AGENT_CHANGES_PANE_CAPABILITY = {
  component: AgentChangesRightPanel,
  resolve: (scope: AgentRightPanelScope) => ({
    id: CHANGES_PANE_ID,
    instanceKey: `session:${scope.meta.sessionId ?? ''}:changes`,
    title: scope.changesTitle,
    readiness: scope.meta.sessionId && scope.meta.conversationState !== 'unavailable' ? 'ready' : 'unavailable',
    headerMode: 'content',
    canMaximize: true
  })
} satisfies RightPanelCapability<AgentRightPanelScope>
const AGENT_RIGHT_PANEL_CAPABILITIES = [
  AGENT_RESOURCE_PANE_CAPABILITY,
  {
    component: AgentRightPaneFilesPanel,
    resolve: (scope) => ({
      id: FILES_PANE_ID,
      instanceKey: `workspace:${scope.meta.workspaceId ?? ''}\0${scope.meta.workspacePath ?? ''}`,
      title: scope.filesTitle,
      readiness: resolveAgentFilesReadiness(scope),
      headerMode: 'content',
      canMaximize: true
    })
  },
  AGENT_BROWSER_PANE_CAPABILITY,
  AGENT_CHANGES_PANE_CAPABILITY,
  {
    component: ({ active, scope }) =>
      scope.meta.sessionId ? (
        <Suspense fallback={null}>
          <TerminalPane
            sessionId={scope.meta.sessionId}
            agentAvatar={scope.meta.agentAvatar}
            active={active}
            renderHeader={(controls) => (
              <AgentResourceHeaderControls panelId="terminal">{controls}</AgentResourceHeaderControls>
            )}
          />
        </Suspense>
      ) : null,
    resolve: (scope) => ({
      id: TERMINAL_PANE_ID,
      instanceKey: `session:${scope.meta.sessionId ?? ''}:terminal`,
      title: scope.terminalTitle,
      readiness: scope.meta.sessionId && scope.meta.conversationState === 'ready' ? 'ready' : 'unavailable',
      headerMode: 'content',
      canMaximize: true
    })
  },
  AGENT_TRACE_PANE_CAPABILITY,
  {
    component: AgentFlowRightPanel,
    resolve: (scope) => {
      const tab = scope.flowTab
      if (!tab) return null
      return {
        id: getFlowTabValue(tab.toolCallId),
        instanceKey: `session:${scope.meta.sessionId ?? ''}:flow:${tab.toolCallId}`,
        title: tab.title,
        readiness: scope.meta.conversationState,
        headerMode: 'content',
        canMaximize: false
      }
    }
  },
  WORKBENCH_LAUNCHER_PANE_CAPABILITY,
  // Last, so it never becomes the fallback the sidebar shortcut opens; the avatars are its entry.
  {
    component: AgentProfileRightPanel,
    widthPreset: 'profile',
    resolve: (scope) => ({
      id: PROFILE_PANE_ID,
      instanceKey: `profile:agent:${scope.meta.agentId ?? 'unavailable'}`,
      title: scope.profileTitle,
      readiness: scope.meta.agentId ? 'ready' : 'unavailable',
      headerMode: 'content',
      canMaximize: false
    })
  }
] satisfies readonly RightPanelCapability<AgentRightPanelScope>[]

function hasRetainedPlugin(workbench: AgentWorkbenchContextValue, group: WorkbenchDockGroup): boolean {
  return workbench.dockState.orderByGroup[group].some((key) => {
    const tab = workbench.tabMap.get(key)
    return tab?.kind === 'plugin' && tab.whenHidden === 'keep'
  })
}

const standalonePanelIds: readonly string[] = [RESOURCE_PANE_TAB, PROFILE_PANE_ID]

const AgentRightPaneViewport = memo(function AgentRightPaneViewport() {
  const panel = useRightPanelState()
  const workbench = useAgentWorkbench()
  const renderCtx = use(AgentWorkbenchRenderContext)
  const isNonWorkbench = standalonePanelIds.includes(panel.activePanelId ?? '')
  const rightOpen = workbench.dockState.openByGroup.right && !isNonWorkbench
  const [visitedFiles, setVisitedFiles] = useState(false)
  const filesReadiness = renderCtx?.filesReadiness ?? 'unavailable'
  const keepAliveFilesBrowser =
    !isNonWorkbench &&
    filesReadiness !== 'unavailable' &&
    workbench.dockState.orderByGroup.right.includes(FILES_PANE_ID)

  if (filesReadiness === 'unavailable' && visitedFiles) {
    setVisitedFiles(false)
  } else if (rightOpen && panel.activePanelId === FILES_PANE_ID && !visitedFiles) {
    setVisitedFiles(true)
  }

  const { rightWidthCustom, setRightWidthCustom } = workbench
  const workbenchSizingPolicy = useMemo<RightPaneSizingPolicy | undefined>(
    () =>
      isNonWorkbench
        ? undefined
        : {
            resolveMinWidth: ({ mainRegionWidth, minWidth }) =>
              mainRegionWidth === null ||
              mainRegionWidth >= WORKBENCH_RIGHT_MIN_WIDTH + WORKBENCH_RIGHT_CONVERSATION_MIN_WIDTH
                ? Math.max(minWidth, WORKBENCH_RIGHT_MIN_WIDTH)
                : minWidth,
            resolveDefaultWidth: ({ mainRegionWidth, storedWidth, minWidth, maxWidth, cacheKey }) => {
              if (isWorkbenchRightWidthCustomized(rightWidthCustom, storedWidth)) return undefined
              return resolveWorkbenchRightWidth(
                mainRegionWidth ?? 0,
                null,
                {
                  cacheKey,
                  windowCacheKey: getRightPaneWindowCacheKey(cacheKey),
                  minWidth,
                  maxWidth
                },
                true
              )
            },
            resetWidth: ARTIFACT_RIGHT_PANE_DEFAULT_WIDTH,
            onUserCommitWidth: () => setRightWidthCustom(true),
            onResetWidth: () => setRightWidthCustom(false)
          },
    [isNonWorkbench, rightWidthCustom, setRightWidthCustom]
  )

  return (
    <>
      <RightPanelViewport
        sizingPolicy={workbenchSizingPolicy}
        dockDragActive={workbench.dockDrag.active}
        onMainRegionSizeChange={workbench.setMainRegionSize}>
        {isNonWorkbench ? (
          <RightPanel panelIds={standalonePanelIds} />
        ) : rightOpen && !renderCtx ? (
          <RightPanel hideHeader />
        ) : null}
        {(rightOpen || keepAliveFilesBrowser || hasRetainedPlugin(workbench, 'right')) && renderCtx && (
          <Activity mode={isNonWorkbench ? 'hidden' : 'visible'}>
            <AgentWorkbenchGroupPane
              group="right"
              covered={isNonWorkbench}
              workspacePath={renderCtx.workspacePath}
              attachPathToContext={renderCtx.attachPathToContext}
              renderTabBody={renderCtx.renderTabBody}
            />
          </Activity>
        )}
        {!isNonWorkbench &&
          !rightOpen &&
          !keepAliveFilesBrowser &&
          visitedFiles &&
          filesReadiness === 'pending' &&
          renderCtx && <Activity mode="hidden">{renderCtx.renderPendingFilesFallback()}</Activity>}
      </RightPanelViewport>
      <AgentWorkbenchDockOverlay />
      <AgentWorkbenchCustomizeDialog />
    </>
  )
})

const AgentRightPaneBottomViewport = memo(function AgentRightPaneBottomViewport() {
  const workbench = useAgentWorkbench()
  const renderCtx = use(AgentWorkbenchRenderContext)
  const bottomOpen = workbench.dockState.openByGroup.bottom
  const bottomMaximized = workbench.dockState.maximizedGroup === 'bottom'

  return (
    <BottomPaneHost
      open={bottomOpen}
      maximized={bottomMaximized}
      dockDragActive={workbench.dockDrag.active}
      height={workbench.bottomHeight}
      onHeightChange={workbench.setBottomHeight}
      minHeight={WORKBENCH_BOTTOM_MIN_HEIGHT}
      minMainContentHeight={WORKBENCH_BOTTOM_CONVERSATION_MIN_HEIGHT}
      defaultHeightRatio={WORKBENCH_BOTTOM_DEFAULT_RATIO}
      closeDragOvershoot={WORKBENCH_BOTTOM_CLOSE_DRAG_OVERSHOOT}
      dataUi="part:conversation-bottom-workbench"
      onDragClose={() => workbench.closeGroupAndRestoreFocus('bottom')}>
      {(bottomOpen || hasRetainedPlugin(workbench, 'bottom')) && renderCtx && (
        <AgentWorkbenchGroupPane
          group="bottom"
          workspacePath={renderCtx.workspacePath}
          attachPathToContext={renderCtx.attachPathToContext}
          renderTabBody={renderCtx.renderTabBody}
        />
      )}
    </BottomPaneHost>
  )
})

const AgentRightPaneShortcuts = memo(function AgentRightPaneShortcuts({
  browserEnabled
}: {
  browserEnabled?: boolean
}) {
  const meta = useAgentRightPaneMeta()
  const detailsIndicator = useSessionDelegationsIndicator(meta.sessionId, meta.agentId)
  const { setShortcutsBrowserEnabled } = useAgentWorkbench()
  useLayoutEffect(() => {
    setShortcutsBrowserEnabled(browserEnabled)
    return () => setShortcutsBrowserEnabled(undefined)
  }, [browserEnabled, setShortcutsBrowserEnabled])

  return <AgentWorkbenchToolbar detailsContent={<AgentDetailsContent />} detailsIndicator={detailsIndicator} />
})

export const AgentRightPane = {
  Scope: AgentRightPaneStateProvider,
  Viewport: AgentRightPaneViewport,
  BottomViewport: AgentRightPaneBottomViewport,
  Shortcuts: AgentRightPaneShortcuts
} satisfies RightPanelComposition & { BottomViewport: typeof AgentRightPaneBottomViewport }

export type { AgentToolFlowOpenInput }
