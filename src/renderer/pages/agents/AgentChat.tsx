import { ContactRound, Settings2, TriangleAlert } from 'lucide-react'
import type { ComponentProps, ReactNode } from 'react'
import { Activity, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { AgentPageContext } from '@cherrystudio/protocol/domain/agent-session'
import { Button, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import { ChatLayoutModeProvider } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import type { MessageStreamingLayers } from '@renderer/components/chat/messages/types'
import { useProfilePaneToggle } from '@renderer/components/chat/panes/profile'
import {
  ConversationPanelPresentation,
  type ResourcePaneConfig,
  ResourcePaneCountButton,
  type ResourcePaneCountButtonProps
} from '@renderer/components/chat/panes/Shell'
import type { ResourceListRevealRequest } from '@renderer/components/chat/resourceList/base'
import ConversationCenterState from '@renderer/components/chat/shell/ConversationCenterState'
import { ConversationGreeting } from '@renderer/components/chat/shell/ConversationGreeting'
import { ConversationIdentityCapsule } from '@renderer/components/chat/shell/ConversationIdentityCapsule'
import ConversationShell from '@renderer/components/chat/shell/ConversationShell'
import ConversationStageCenter from '@renderer/components/chat/shell/ConversationStageCenter'
import { useConversationTopBarPortalLayout } from '@renderer/components/chat/shell/ConversationTopBarPortal'
import type { ChatPanePosition } from '@renderer/components/chat/shell/paneLayout'
import { useMessageHeadersHidden } from '@renderer/components/chat/shell/useMessageHeadersHidden'
import ConversationComposerSlot from '@renderer/components/composer/ConversationComposerSlot'
import {
  AgentComposerStateProvider,
  EMPTY_AGENT_COMPOSER_DELIVERIES
} from '@renderer/components/composer/variants/agent/AgentComposerStateContext'
import {
  AgentConversationControls,
  type AgentConversationControlsProps,
  WorkspaceControl
} from '@renderer/components/composer/variants/agent/AgentConversationControls'
import {
  type AgentComposerLaunchOptions,
  MissingAgentHomeComposer
} from '@renderer/components/composer/variants/AgentComposer'
import PermissionRequestComposer, {
  type PermissionRequestComposerProps
} from '@renderer/components/composer/variants/PermissionRequestComposer'
import { DoctorPopup } from '@renderer/components/doctor'
import { LocalAgentIcon } from '@renderer/components/icons/LocalAgentIcon'
import type { ModelSelectorFilter } from '@renderer/components/ModelSelector'
import { ResourceEditDialogEventHost } from '@renderer/components/resourceCatalog/dialogs/ResourceEditDialogEventHost'
import { dataApiService } from '@renderer/data/DataApiService'
import { useCache } from '@renderer/data/hooks/useCache'
import { useDataChange } from '@renderer/data/hooks/useDataApi'
import { useUpdateAgent } from '@renderer/hooks/agent/useAgent'
import { useAgentModelFilter } from '@renderer/hooks/agent/useAgentModelFilter'
import { useAgentWorkspaceProvisioning } from '@renderer/hooks/agent/useAgentWorkspaceProvisioning'
import { useAgentWorkspaceWarning } from '@renderer/hooks/agent/useAgentWorkspaceWarning'
import { useLocalAgentSessionInfoSelector } from '@renderer/hooks/agent/useLocalAgentSessionInfo'
import { useUpdateSession } from '@renderer/hooks/agent/useSession'
import { useCurrentTabId, useIsActiveTab } from '@renderer/hooks/tab'
import { useIsMinimalHome, useMinimalHome } from '@renderer/hooks/useMinimalMode'
import { ipcApi } from '@renderer/ipc'
import { registerAgentSessionTurnTarget } from '@renderer/services/agentSessionTurnGate'
import {
  agentWorkspaceProvisioningService,
  type PendingEnvironmentProvision,
  type ProvisioningActivity,
  type SessionProvisioningSnapshot
} from '@renderer/services/AgentWorkspaceProvisioningService'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import type { GetAgentResponse } from '@renderer/types/agent'
import type { ConversationCenterSlot, PaneManualToggleSignal } from '@renderer/types/conversationLayout'
import type { Citation } from '@renderer/types/message'
import { getAgentAvatarFromConfiguration } from '@renderer/utils/agent'
import { fileHandleFromPart } from '@renderer/utils/file/fileHandle'
import type { MessagePartRows } from '@renderer/utils/message/messagePartRows'
import { cn } from '@renderer/utils/style'
import { pageContextText, withPageContext } from '@shared/ai/agentPageContext'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { BROWSER_TOOL_GROUP } from '@shared/ai/browserTools'
import { BUILTIN_AGENT_ROLE } from '@shared/ai/builtinAgent'
import { getLocalRuntimeCapabilities, isAcpLocalAgentProtocol } from '@shared/ai/localAgent'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import { type AgentSessionEntity, getSessionWorkingDirectory } from '@shared/data/api/schemas/agentSessions'
import type { CherryMessagePart, CherryUIMessage } from '@shared/data/types/message'
import type { Model } from '@shared/data/types/model'

import AgentChatMain from './AgentChatMain'
import AgentComposerSlot from './AgentComposerSlot'
import { AgentChatNavbar } from './components/AgentChatNavbar'
import AgentCitationsPanel from './components/AgentCitationsPanel'
import {
  type AgentFileNavigationRequest,
  AgentComposerStatusCapsule,
  AgentRightPane,
  useAgentRightPaneActions,
  useOptionalAgentRightPaneActions,
  useOptionalAgentWorkbench
} from './components/AgentRightPane'
import {
  getUserWorkspaceId,
  useWorkspaceEnvironmentBarData,
  WorkspaceEnvironmentComposerBar
} from './components/WorkspaceEnvironmentAction'
import { locateAgentMessageInList, scrollAgentMessageListToEnd } from './messages/agentMessageListAdapter'
import type { CreateAgentSessionDefaults } from './types'
import {
  type AgentChatRuntimeState,
  dispatchAgentSessionTurnInBackground,
  useAgentChatRuntimeState
} from './useAgentChatRuntimeState'
import type { AgentConversationBootstrap } from './useAgentConversationBootstrap'

const WARM_SESSION_CAPACITY = 3
const EMPTY_MESSAGES: CherryUIMessage[] = []
const EMPTY_PARTS: Record<string, CherryMessagePart[]> = {}
const EMPTY_STREAMING_LAYERS: MessageStreamingLayers = {
  historyPartsByMessageId: EMPTY_PARTS,
  liveMessageIds: []
}
const logger = loggerService.withContext('AgentChat')
type AgentChatMainProps = ComponentProps<typeof AgentChatMain>

function AgentPermissionRequestComposer(props: PermissionRequestComposerProps) {
  const { openAgentToolFlow, canOpenAgentToolFlow } = useAgentRightPaneActions()
  return (
    <PermissionRequestComposer
      {...props}
      requiresAgentConfigPreview
      onOpenSource={
        canOpenAgentToolFlow
          ? (source) => openAgentToolFlow({ toolCallId: source.toolCallId, title: source.title })
          : undefined
      }
    />
  )
}

interface ModelSwitchTarget {
  sessionId: string
  agentId: string
  model: Model
  updateAgentDefault: boolean
}

interface CitationPanelState {
  sessionId: string
  citations: Citation[]
}

type AgentTopBarControlsProps = Omit<AgentConversationControlsProps, 'iconOnly' | 'side'>

function AgentTopBarControls(props: AgentTopBarControlsProps) {
  const { iconOnly } = useConversationTopBarPortalLayout()

  return <AgentConversationControls {...props} side="bottom" iconOnly={iconOnly} />
}

interface AgentChatProps {
  getPageContext?: () => readonly AgentPageContext[]
  /** Page-owned toolbar that replaces the standard Agent navbar. */
  conversationToolbar?: ReactNode
  centerSurface?: ConversationCenterSlot | null
  pane?: ReactNode
  paneOpen?: boolean
  panePosition?: ChatPanePosition
  conversationBootstrap: AgentConversationBootstrap
  showResourceListControls?: boolean
  sidebarOpen?: boolean
  onSidebarToggle?: () => void
  locateMessageId?: string
  locateToEnd?: boolean
  onLocateMessageHandled?: () => void
  onPaneCollapse?: () => void
  onPaneAutoCollapseChange?: (collapsed: boolean) => void
  onFileNavigationRequestChange?: (request: AgentFileNavigationRequest | null) => void
  requestFileNavigation?: AgentFileNavigationRequest
  paneManualToggle?: PaneManualToggleSignal
  missingAgentSelection?: boolean
  onCreateEmptySession?: (defaults?: CreateAgentSessionDefaults) => void | Promise<unknown>
  onStartNewTaskConversation?: (agentId: string) => void
  onMissingAgentSelectionAgentChange?: (agentId: string | null) => void | Promise<void>
  onSessionWorkspaceChange?: (workspaceId: string | null) => void | Promise<void>
  /** Activates or refreshes a Session after binding or provisioning a workspace environment. */
  onEnvironmentSessionUpdated?: (session: AgentSessionEntity) => void
  onVisibleAgentChange?: (agentId: string) => void
  selectingMissingAgent?: boolean
  replacingSessionWorkspace?: boolean
  resourcePane?: ResourcePaneConfig | null
  resourcePaneCount?: ResourcePaneCountButtonProps
  resourcePaneRevealRequest?: ResourceListRevealRequest
  sessionPaneOpen?: boolean
  onSessionPaneOpenChange?: (open: boolean) => void
  sessionPaneUserOpenIntentSeq?: number
  composerLaunchOptions?: AgentComposerLaunchOptions
  hideRightPane?: boolean
}

interface AgentChatLayoutProps {
  onSidebarToggle?: () => void
  activeAgent?: GetAgentResponse
  browserEnabled?: boolean
  subscriptionUsageRevision?: string
  /** Active model — the right pane needs it for the context-usage denominator. */
  model?: Model
  /** The same confirmed model switch as the top bar, for the profile pane. */
  onModelChange?: (model: Model) => void
  center?: ReactNode
  centerClassName?: string
  centerSurface?: ConversationCenterSlot | null
  className?: string
  conversationState: 'pending' | 'ready' | 'unavailable'
  isStreaming: boolean
  streamingLayers: MessageStreamingLayers
  isMessageHistoryLoading: boolean
  messages: CherryUIMessage[]
  onPaneAutoCollapseChange?: (collapsed: boolean) => void
  onPaneCollapse?: () => void
  onFileNavigationRequestChange?: (request: AgentFileNavigationRequest | null) => void
  pane?: ReactNode
  paneManualToggle?: PaneManualToggleSignal
  paneOpen?: boolean
  panePosition?: ChatPanePosition
  hasOlder: boolean
  partsByMessageId: MessagePartRows
  resourcePane?: ResourcePaneConfig | null
  resourcePaneRevealRequest?: ResourceListRevealRequest
  rightPanelDefaultOpen?: boolean
  onRightPanelOpenChange?: (open: boolean) => void
  rightPanelUserOpenIntentSeq?: number
  hideRightPane?: boolean
  sessionSnapshot: AgentSessionEntity | null
  sidePanel?: ReactNode
  topBar?: ReactNode
  topBarCenter?: ReactNode
  topRightTool?: ReactNode
}

const AgentChat = ({
  getPageContext,
  conversationToolbar,
  centerSurface,
  pane,
  paneOpen,
  panePosition,
  conversationBootstrap,
  showResourceListControls = true,
  sidebarOpen,
  onSidebarToggle,
  locateMessageId,
  locateToEnd,
  onLocateMessageHandled,
  onPaneCollapse,
  onPaneAutoCollapseChange,
  onFileNavigationRequestChange,
  requestFileNavigation,
  paneManualToggle,
  missingAgentSelection = false,
  onCreateEmptySession,
  onStartNewTaskConversation,
  onMissingAgentSelectionAgentChange,
  onSessionWorkspaceChange,
  onEnvironmentSessionUpdated,
  onVisibleAgentChange,
  selectingMissingAgent,
  replacingSessionWorkspace,
  resourcePane,
  resourcePaneCount,
  resourcePaneRevealRequest,
  sessionPaneOpen,
  onSessionPaneOpenChange,
  sessionPaneUserOpenIntentSeq,
  composerLaunchOptions,
  hideRightPane = false
}: AgentChatProps) => {
  const { t } = useTranslation()
  const minimalHome = useIsMinimalHome()
  const [messageStyle] = usePreference('chat.message.style')
  const showIdentityCapsule = useMessageHeadersHidden() && !minimalHome
  const [sessionDisplayMode] = usePreference('agent.session.display_mode')
  const [isMultiSelectMode] = useCache('chat.multi_select_mode')
  const currentSessionId = conversationBootstrap.session?.id
  const [citationPanelState, setCitationPanelState] = useState<CitationPanelState | null>(null)
  const [shouldMountCitationsPanel, setShouldMountCitationsPanel] = useState(false)
  const [sessionAgentChanging, setSessionAgentChanging] = useState(false)

  const sessionSnapshot = conversationBootstrap.session
  const visibleAgentId = sessionSnapshot?.agentId ?? null
  const visibleWorkspace = sessionSnapshot?.workspace ?? null
  const activeAgent = conversationBootstrap.resources.agent
  const localRuntime = activeAgent?.localRuntime
  const localMeta = useLocalAgentSessionInfoSelector(
    sessionSnapshot?.id ?? '',
    activeAgent?.type === 'local' && activeAgent.id === visibleAgentId && !!sessionSnapshot,
    (view) =>
      view
        ? {
            providerId: view.providerId,
            presetId: view.presetId,
            subscriptionUsage: view.subscriptionUsage,
            activeModelId: view.info?.activeModel?.id
          }
        : undefined,
    activeAgent && JSON.stringify([activeAgent.id, activeAgent.updatedAt])
  )
  const localPresetId = localMeta?.providerId ? localMeta.presetId : localRuntime?.presetId
  const subscriptionUsageRevision =
    activeAgent?.type === 'local' &&
    activeAgent.id === visibleAgentId &&
    localRuntime?.enabled &&
    localMeta?.subscriptionUsage &&
    (localPresetId !== 'minimax' || !!localMeta.activeModelId)
      ? JSON.stringify([localMeta.providerId, activeAgent.updatedAt, localMeta.activeModelId])
      : undefined
  const isSupportAgent = activeAgent?.configuration?.builtin_role === BUILTIN_AGENT_ROLE.SUPPORT
  const isAssistantAgent = activeAgent?.configuration?.builtin_role === BUILTIN_AGENT_ROLE.ASSISTANT
  // Assistant now exposes prepare_diagnostic_report, so it needs the same review dialog as Support.
  const canReviewDiagnosticReport = isSupportAgent || isAssistantAgent
  const isActiveAgentLoading = conversationBootstrap.resources.agentLoading
  const activeModel = conversationBootstrap.resources.model
  const isActiveModelLoading = conversationBootstrap.resources.modelLoading
  const { updateSession, reassignSessionAgent } = useUpdateSession()
  const { updateAgent } = useUpdateAgent()
  const agentModelFilter = useAgentModelFilter(activeAgent?.type)
  const workspacePath =
    sessionSnapshot && visibleWorkspace?.type === 'user' ? getSessionWorkingDirectory(sessionSnapshot) : undefined
  const workspaceWarning = useAgentWorkspaceWarning(workspacePath)
  const citationPanelCitations =
    citationPanelState && citationPanelState.sessionId === currentSessionId ? citationPanelState.citations : null

  useEffect(() => {
    if (visibleAgentId) onVisibleAgentChange?.(visibleAgentId)
  }, [onVisibleAgentChange, visibleAgentId])
  useEffect(() => {
    setCitationPanelState(null)
  }, [currentSessionId])

  const handleOpenCitationsPanel = useCallback(
    ({ citations }: { citations: Citation[] }) => {
      if (!currentSessionId) return
      setShouldMountCitationsPanel(true)
      setCitationPanelState({ sessionId: currentSessionId, citations })
    },
    [currentSessionId]
  )

  const isInitializing = !sessionSnapshot && conversationBootstrap.sessionLoading
  const activeSessionId = sessionSnapshot?.id ?? null
  const activeUserWorkspaceId = sessionSnapshot ? getUserWorkspaceId(sessionSnapshot) : null
  const provisioning = useAgentWorkspaceProvisioning(activeSessionId)
  const environmentBusy =
    Boolean(provisioning.activity && provisioning.activity.status !== 'completed') ||
    provisioning.operationId !== null ||
    provisioning.environmentSwitching
  const citationsPanelOpen = citationPanelCitations !== null
  const conversationState = sessionSnapshot ? 'ready' : isInitializing ? 'pending' : 'unavailable'
  const sessionAgentId = sessionSnapshot?.agentId ?? null
  const sendableAgentId = activeAgent && sessionAgentId ? sessionAgentId : undefined
  const composerAgentId = isActiveAgentLoading ? (sessionAgentId ?? undefined) : sendableAgentId
  const shouldFetchSessionHistoryOnMount = Boolean(
    sessionSnapshot &&
    (conversationBootstrap.sessionSource === 'query' ||
      conversationBootstrap.sessionSource === 'pending' ||
      conversationBootstrap.sessionSource === 'none')
  )
  const sessionMessagesEnabled = Boolean(sessionSnapshot)
  const runtime = useAgentChatRuntimeState({
    sessionId: sessionSnapshot?.id ?? '',
    modelId: activeModel?.id,
    agentType: activeAgent?.type,
    agentName: activeAgent?.name,
    localPresetId,
    permissionRequestComponent: AgentPermissionRequestComposer,
    sessionMessagesEnabled,
    sessionHistoryFetchOnMount: shouldFetchSessionHistoryOnMount,
    reservedMessages: EMPTY_MESSAGES
  })
  const {
    hasOlder: runtimeHasOlder,
    isLoading: runtimeIsLoading,
    loadOlder: runtimeLoadOlder,
    sessionId: runtimeSessionId,
    uiMessages: runtimeUiMessages
  } = runtime
  const openDiagnosticReport = useCallback(
    (description = '') => {
      if (!currentSessionId) return
      void DoctorPopup.show({ initialPanel: 'report', initialDescription: description })
    },
    [currentSessionId]
  )
  const isEmptyConversation = Boolean(
    sessionSnapshot &&
    sessionMessagesEnabled &&
    runtime.pagesBelongToSession &&
    !runtime.isLoading &&
    !runtime.isPending &&
    !runtime.hasOlder &&
    runtime.uiMessages.length === 0
  )
  const canChangeWorkspace = Boolean(onSessionWorkspaceChange && isEmptyConversation)
  const visibleAgentTriggerMode = !sessionSnapshot?.deletedAt && !onStartNewTaskConversation ? 'selector' : 'edit'
  const agentTriggerMode = sidebarOpen && sessionDisplayMode === 'agent' ? 'hidden' : visibleAgentTriggerMode
  const runAfterFileNavigation = useCallback(
    (transition: () => void) => {
      if (requestFileNavigation) {
        requestFileNavigation(transition)
        return
      }
      transition()
    },
    [requestFileNavigation]
  )
  const handleSessionAgentChange = useCallback(
    async (nextAgentId: string | null) => {
      if (sessionAgentChanging || !sessionSnapshot || !nextAgentId || nextAgentId === sessionSnapshot.agentId) return
      setSessionAgentChanging(true)
      try {
        await reassignSessionAgent(sessionSnapshot.id, nextAgentId)
      } finally {
        setSessionAgentChanging(false)
      }
    },
    [reassignSessionAgent, sessionAgentChanging, sessionSnapshot]
  )
  const applyModelSwitch = useCallback(
    ({ sessionId, agentId, model, updateAgentDefault }: ModelSwitchTarget) =>
      updateAgentDefault
        ? updateAgent({ id: agentId, model: model.id, modelSessionId: sessionId }, { showSuccessToast: false })
        : updateSession({ id: sessionId, model: model.id }, { showSuccessToast: false }),
    [updateAgent, updateSession]
  )
  const handleAgentModelChange = useCallback(
    async (nextModel?: Model, updateAgentDefault = false) => {
      if (!sessionSnapshot || !activeAgent || !nextModel || nextModel.id === activeModel?.id) return
      await applyModelSwitch({
        sessionId: sessionSnapshot.id,
        agentId: activeAgent.id,
        model: nextModel,
        updateAgentDefault
      })
    },
    [activeAgent, activeModel?.id, applyModelSwitch, sessionSnapshot]
  )
  const handleAgentModelSelect = useCallback(
    (nextModel?: Model) => handleAgentModelChange(nextModel, true),
    [handleAgentModelChange]
  )
  const handleSessionModelSelect = useCallback(
    (nextModel?: Model) => {
      if (runtime.editing) return
      return handleAgentModelChange(nextModel, false)
    },
    [handleAgentModelChange, runtime.editing]
  )
  const handleSessionWorkspaceChange = useCallback(
    (workspaceId: string | null) => {
      if (environmentBusy) return
      runAfterFileNavigation(() => {
        void onSessionWorkspaceChange?.(workspaceId)
      })
    },
    [environmentBusy, onSessionWorkspaceChange, runAfterFileNavigation]
  )
  const handleCreateEmptySession = useCallback(() => {
    if (!sessionSnapshot || !onCreateEmptySession) return
    const transition = () => {
      void onCreateEmptySession({
        agentId: sessionSnapshot.agentId,
        workspace: activeUserWorkspaceId ? { type: 'user', workspaceId: activeUserWorkspaceId } : { type: 'system' }
      })
    }
    if (activeUserWorkspaceId) {
      transition()
      return
    }
    runAfterFileNavigation(transition)
  }, [activeUserWorkspaceId, onCreateEmptySession, runAfterFileNavigation, sessionSnapshot])
  const handleRestoreComposerFocus = useCallback(() => {
    if (!runtime.sessionId) return
    void EventEmitter.emit(EVENT_NAMES.FOCUS_CHAT_COMPOSER, {
      topicId: buildAgentSessionTopicId(runtime.sessionId)
    })
  }, [runtime.sessionId])
  const firstMessageId =
    !runtime.hasOlder && runtime.uiMessages[0]?.role === 'user' ? runtime.uiMessages[0].id : undefined
  const locateLoadRequestRef = useRef<string | undefined>(undefined)
  const sessionTopicId = runtimeSessionId ? buildAgentSessionTopicId(runtimeSessionId) : ''

  useEffect(() => {
    if (!sessionSnapshot) return
    agentWorkspaceProvisioningService.reconcileSession(
      sessionSnapshot.id,
      activeUserWorkspaceId,
      isEmptyConversation,
      firstMessageId
    )
  }, [activeUserWorkspaceId, firstMessageId, isEmptyConversation, provisioning.activity?.status, sessionSnapshot])

  const liveSessionRef = useRef({
    session: sessionSnapshot ?? null,
    runtimeSessionId: runtime.sessionId,
    isEmptyConversation,
    sendMessage: runtime.sendMessage,
    onEnvironmentSessionUpdated
  })
  liveSessionRef.current = {
    session: sessionSnapshot ?? null,
    runtimeSessionId: runtime.sessionId,
    isEmptyConversation,
    sendMessage: runtime.sendMessage,
    onEnvironmentSessionUpdated
  }

  const runTurnWithProvision = useCallback(
    async (
      dispatch: () => Promise<boolean>,
      preview?: Pick<ProvisioningActivity, 'text' | 'files' | 'images'>
    ): Promise<boolean> => {
      const live = liveSessionRef.current
      const targetSession = live.session
      if (!targetSession) return false
      return agentWorkspaceProvisioningService.sendWithProvision({
        preview,
        session: targetSession,
        isEmptyConversation: live.isEmptyConversation,
        onSessionUpdated: (updated) => liveSessionRef.current.onEnvironmentSessionUpdated?.(updated),
        onProvisionError: () => {
          toast.error({ title: t('agent.session.derived_workspace.create_failed') })
        },
        dispatch
      })
    },
    [t]
  )

  const sendMessageWithProvision = useCallback<AgentChatRuntimeState['sendMessage']>(
    async (message, options) => {
      const targetSession = liveSessionRef.current.session
      if (!targetSession) return false
      const previewParts = options?.body?.userMessageParts ?? []
      const preview = {
        text: message?.text ?? '',
        files: previewParts.flatMap((part) =>
          part.type === 'file' && !part.mediaType.startsWith('image/') ? [part.filename ?? part.mediaType] : []
        ),
        images: previewParts.flatMap((part) => {
          if (part.type !== 'file' || !part.mediaType.startsWith('image/') || !part.url) return []
          const handle = fileHandleFromPart(part)
          return [{ url: part.url, ...(handle ? { handle } : {}) }]
        })
      }
      const page = getPageContext?.()
      if (page?.length && !options?.body?.resendUnsentMessageId) {
        if (options?.body)
          options = {
            ...options,
            body: { ...options.body, userMessageParts: withPageContext(options.body.userMessageParts, page) }
          }
        else message = { text: (message?.text ?? '') + pageContextText(page) }
      }
      return runTurnWithProvision(
        () =>
          liveSessionRef.current.runtimeSessionId === targetSession.id
            ? liveSessionRef.current.sendMessage(message, options)
            : dispatchAgentSessionTurnInBackground(targetSession.id, message, options),
        preview
      )
    },
    [getPageContext, runTurnWithProvision]
  )

  const handleSelectEnvironment = useCallback(
    async (environmentId: string | null) => {
      const targetSession = liveSessionRef.current.session
      if (!canChangeWorkspace || !targetSession) return
      await agentWorkspaceProvisioningService.selectEnvironment({
        sessionId: targetSession.id,
        environmentId,
        onSessionUpdated: (updated) => liveSessionRef.current.onEnvironmentSessionUpdated?.(updated),
        onError: () => {
          toast.error({ title: t('agent.session.derived_workspace.create_failed') })
        }
      })
    },
    [canChangeWorkspace, t]
  )

  const handlePendingProvisionChange = useCallback(
    (next: PendingEnvironmentProvision | null) => {
      if (!sessionSnapshot) return
      agentWorkspaceProvisioningService.setPendingProvision(sessionSnapshot.id, activeUserWorkspaceId, next)
    },
    [activeUserWorkspaceId, sessionSnapshot]
  )

  const handleWorkspaceModeChange = useCallback(
    (next: PendingEnvironmentProvision | null) => {
      if (!activeUserWorkspaceId) return
      const selection = next
        ? {
            kind: 'provision' as const,
            pluginId: next.pluginId,
            provisionerId: next.provisionerId,
            options: next.options as never
          }
        : { kind: 'current' as const }
      void ipcApi
        .request('agent.workspace.environment.set_project_default', {
          workspaceId: activeUserWorkspaceId,
          selection
        })
        .catch((error) => logger.warn('Failed to remember workspace mode', { error }))
    },
    [activeUserWorkspaceId]
  )

  const handleCancelProvision = useCallback(() => {
    if (!sessionSnapshot) return
    agentWorkspaceProvisioningService.cancel(sessionSnapshot.id)
  }, [sessionSnapshot])

  useEffect(() => {
    if (centerSurface || !runtimeSessionId || (!locateMessageId && !locateToEnd)) {
      locateLoadRequestRef.current = undefined
      return
    }

    const targetLoaded = runtimeUiMessages.some((message) => message.id === locateMessageId)
    if (runtimeIsLoading || !runtime.pagesBelongToSession) return

    if (!targetLoaded && !locateToEnd && runtimeHasOlder) {
      const requestKey = `${runtimeSessionId}:${locateMessageId}:${runtimeUiMessages.length}`
      if (locateLoadRequestRef.current !== requestKey) {
        locateLoadRequestRef.current = requestKey
        runtimeLoadOlder?.()
      }
      return
    }

    locateLoadRequestRef.current = undefined
    // Claim scroll ownership before the list's pending initial-restore frame.
    if (locateToEnd || !targetLoaded) scrollAgentMessageListToEnd(sessionTopicId)
    else if (locateMessageId) locateAgentMessageInList(sessionTopicId, locateMessageId, true)
    onLocateMessageHandled?.()
  }, [
    centerSurface,
    locateMessageId,
    locateToEnd,
    onLocateMessageHandled,
    runtimeHasOlder,
    runtimeIsLoading,
    runtimeLoadOlder,
    runtime.pagesBelongToSession,
    runtimeSessionId,
    runtimeUiMessages,
    sessionTopicId
  ])
  const browserEnabled = !!activeAgent && !activeAgent.disabledTools?.includes(BROWSER_TOOL_GROUP)
  const rightPaneTools =
    !centerSurface && (sessionSnapshot || resourcePane) ? (
      <div className="flex items-center gap-2">
        {resourcePaneCount && <ResourcePaneCountButton {...resourcePaneCount} />}
        <AgentRightPane.Shortcuts browserEnabled={browserEnabled} />
      </div>
    ) : undefined
  let topBar: ReactNode
  let topBarCenter: ReactNode
  let center: ReactNode
  let sidePanel: ReactNode
  let centerClassName = centerSurface?.className

  if (centerSurface) {
    center = centerSurface.content
  } else if (isInitializing) {
    topBar = (
      <AgentChatNavbar
        activeAgent={null}
        showSidebarControls={showResourceListControls}
        sidebarOpen={sidebarOpen}
        onSidebarToggle={onSidebarToggle}
      />
    )
    center = <ConversationCenterState state="loading" />
  } else if (!sessionSnapshot && missingAgentSelection) {
    const composer = !isMultiSelectMode ? (
      <ConversationComposerSlot
        fallback={
          <MissingAgentHomeComposer
            onAgentChange={onMissingAgentSelectionAgentChange}
            agentChanging={selectingMissingAgent}
          />
        }
      />
    ) : undefined
    topBar = (
      <AgentChatNavbar
        activeAgent={null}
        showSidebarControls={showResourceListControls}
        sidebarOpen={sidebarOpen}
        onSidebarToggle={onSidebarToggle}
      />
    )
    center = <ConversationStageCenter placement="docked" main={null} composer={composer} />
  } else if (!sessionSnapshot) {
    topBar = (
      <AgentChatNavbar
        activeAgent={null}
        showSidebarControls={showResourceListControls}
        sidebarOpen={sidebarOpen}
        onSidebarToggle={onSidebarToggle}
      />
    )
    center = <ConversationCenterState state="empty" />
  } else {
    const isAgentSwitchDisabled = runtime.isPending || runtime.editBusy || Boolean(runtime.editing)
    const identityProps = {
      agent: activeAgent ?? undefined,
      localSessionId: sessionSnapshot.id,
      model: activeModel,
      selectAgentLabel: t('chat.alerts.select_agent'),
      selectModelLabel: t('button.select_model'),
      selectWorkspaceLabel: t('agent.session.workspace_selector.placeholder'),
      shouldAutoSelectCreatedAgent: true,
      agentChanging: sessionAgentChanging,
      agentDisabled: isAgentSwitchDisabled,
      canChangeModel: true,
      showModelControl: false,
      hideWorkspace: true,
      onAgentChange: handleSessionAgentChange,
      onModelSelect: (model) => handleAgentModelChange(model, true),
      modelFilter: agentModelFilter,
      onAgentDialogCloseAutoFocus: handleRestoreComposerFocus
    } satisfies Omit<AgentTopBarControlsProps, 'agentTriggerMode'>
    topBarCenter =
      activeAgent && showIdentityCapsule ? (
        <ConversationIdentityCapsule name={activeAgent.name}>
          {({ iconOnly, nameRef }) => (
            <AgentConversationControls
              {...identityProps}
              agentTriggerMode={visibleAgentTriggerMode}
              side="bottom"
              iconOnly={iconOnly}
              agentNameRef={nameRef}
            />
          )}
        </ConversationIdentityCapsule>
      ) : undefined
    topBar = (
      <AgentChatNavbar
        className="min-w-0"
        activeAgent={activeAgent ?? null}
        conversationControls={
          activeAgent ? (
            <div className="flex min-w-0 items-center gap-1">
              {!showIdentityCapsule && (
                <AgentTopBarControls {...identityProps} agentTriggerMode={minimalHome ? 'hidden' : agentTriggerMode} />
              )}
              {!canChangeWorkspace && workspaceWarning && (
                <Tooltip content={workspaceWarning} asChild>
                  <span role="status" aria-label={workspaceWarning} tabIndex={0} className="text-warning">
                    <TriangleAlert className="size-4" />
                  </span>
                </Tooltip>
              )}
            </div>
          ) : undefined
        }
        showSidebarControls={showResourceListControls}
        sidebarOpen={sidebarOpen}
        onSidebarToggle={onSidebarToggle}
      />
    )
    sidePanel = shouldMountCitationsPanel ? (
      <Suspense fallback={null}>
        <AgentCitationsPanel
          open={citationsPanelOpen}
          onClose={() => setCitationPanelState(null)}
          citations={citationPanelCitations ?? []}
        />
      </Suspense>
    ) : undefined
    centerClassName = 'transform-[translateZ(0)] relative justify-between'
    center = (
      <AgentChatSessionCenter
        session={sessionSnapshot}
        runtime={runtime}
        homeWelcomeText={t('agent.home.welcome_title')}
        agentId={composerAgentId}
        composerPending={isActiveAgentLoading || isActiveModelLoading}
        activeAgent={activeAgent}
        localPresetId={localPresetId}
        activeModel={activeModel}
        workspaceWarning={workspaceWarning}
        isEmptyConversation={isEmptyConversation}
        isMultiSelectMode={isMultiSelectMode}
        sessionMessagesEnabled={sessionMessagesEnabled}
        onAgentChange={handleSessionAgentChange}
        agentChanging={sessionAgentChanging}
        onModelSelect={handleAgentModelSelect}
        onSessionModelSelect={activeAgent?.type !== 'local' ? handleSessionModelSelect : undefined}
        modelFilter={agentModelFilter}
        onOpenCitationsPanel={handleOpenCitationsPanel}
        onCreateEmptySession={sessionAgentId && onCreateEmptySession ? handleCreateEmptySession : undefined}
        onStartNewTaskConversation={onStartNewTaskConversation}
        composerLaunchOptions={composerLaunchOptions}
        openDiagnosticReport={canReviewDiagnosticReport ? openDiagnosticReport : undefined}
        canChangeWorkspace={canChangeWorkspace}
        workspaceChanging={replacingSessionWorkspace}
        onWorkspaceChange={canChangeWorkspace ? handleSessionWorkspaceChange : undefined}
        environmentBusy={environmentBusy}
        provisioning={provisioning}
        sendMessageWithProvision={sendMessageWithProvision}
        runTurnWithProvision={runTurnWithProvision}
        onPendingProvisionChange={handlePendingProvisionChange}
        onWorkspaceModeChange={handleWorkspaceModeChange}
        onSelectEnvironment={handleSelectEnvironment}
        onCancelProvision={handleCancelProvision}
      />
    )
  }

  const layoutProps: AgentChatLayoutProps = {
    activeAgent,
    browserEnabled,
    subscriptionUsageRevision,
    model: activeModel,
    onModelChange: handleAgentModelChange,
    center,
    centerClassName,
    centerSurface,
    className: cn(messageStyle, {
      'multi-select-mode': Boolean(!centerSurface && sessionSnapshot && isMultiSelectMode)
    }),
    conversationState,
    isStreaming: sessionSnapshot ? runtime.isPending : false,
    streamingLayers: runtime.streamingLayers,
    isMessageHistoryLoading: runtimeIsLoading,
    messages: sessionSnapshot ? runtime.uiMessages : EMPTY_MESSAGES,
    onFileNavigationRequestChange,
    onPaneAutoCollapseChange,
    onPaneCollapse,
    onSidebarToggle,
    pane,
    paneOpen,
    panePosition,
    hasOlder: runtime.hasOlder ?? false,
    partsByMessageId: sessionSnapshot ? runtime.partsByMessageId : EMPTY_PARTS,
    resourcePane,
    resourcePaneRevealRequest,
    rightPanelDefaultOpen: sessionPaneOpen,
    onRightPanelOpenChange: onSessionPaneOpenChange,
    rightPanelUserOpenIntentSeq: sessionPaneUserOpenIntentSeq,
    hideRightPane,
    paneManualToggle,
    sessionSnapshot,
    sidePanel,
    topBar: conversationToolbar ?? topBar,
    topBarCenter: conversationToolbar ? undefined : topBarCenter,
    topRightTool: hideRightPane ? undefined : rightPaneTools
  }

  return (
    <>
      <AgentChatLayout {...layoutProps} />
      <ResourceEditDialogEventHost />
    </>
  )
}

interface AgentChatSessionCenterProps {
  session: AgentSessionEntity
  runtime: AgentChatRuntimeState
  homeWelcomeText?: string
  agentId?: string
  composerPending: boolean
  activeAgent: GetAgentResponse | undefined
  localPresetId?: string
  activeModel?: Model
  workspaceWarning?: string
  isEmptyConversation: boolean
  isMultiSelectMode: boolean
  sessionMessagesEnabled: boolean
  onAgentChange?: (agentId: string | null) => void | Promise<void>
  agentChanging?: boolean
  onModelSelect?: (model: Model | undefined) => void | Promise<void>
  onSessionModelSelect?: (model: Model | undefined) => void | Promise<void>
  modelFilter?: ModelSelectorFilter
  onOpenCitationsPanel: (payload: { citations: Citation[] }) => void
  onCreateEmptySession?: () => void | Promise<unknown>
  onStartNewTaskConversation?: (agentId: string) => void
  composerLaunchOptions?: AgentComposerLaunchOptions
  openDiagnosticReport?: (description?: string) => void
  canChangeWorkspace?: boolean
  workspaceChanging?: boolean
  onWorkspaceChange?: (workspaceId: string | null) => void | Promise<void>
  environmentBusy?: boolean
  provisioning: SessionProvisioningSnapshot
  sendMessageWithProvision: AgentChatRuntimeState['sendMessage']
  runTurnWithProvision: (dispatch: () => Promise<boolean>) => Promise<boolean>
  onPendingProvisionChange: (next: PendingEnvironmentProvision | null) => void
  onWorkspaceModeChange?: (next: PendingEnvironmentProvision | null) => void
  onSelectEnvironment: (environmentId: string | null) => void | Promise<void>
  onCancelProvision: () => void
}

const AgentChatSessionCenter = ({
  session,
  runtime,
  homeWelcomeText,
  agentId,
  composerPending,
  activeAgent,
  localPresetId,
  activeModel,
  workspaceWarning,
  isEmptyConversation,
  isMultiSelectMode,
  sessionMessagesEnabled,
  onAgentChange,
  agentChanging,
  onModelSelect,
  onSessionModelSelect,
  modelFilter,
  onOpenCitationsPanel,
  onCreateEmptySession,
  onStartNewTaskConversation,
  composerLaunchOptions,
  openDiagnosticReport,
  canChangeWorkspace = false,
  workspaceChanging = false,
  onWorkspaceChange,
  environmentBusy = false,
  provisioning,
  sendMessageWithProvision,
  runTurnWithProvision,
  onPendingProvisionChange,
  onWorkspaceModeChange,
  onSelectEnvironment,
  onCancelProvision
}: AgentChatSessionCenterProps) => {
  const { t } = useTranslation()
  const minimalHome = useIsMinimalHome()
  const profile = useProfilePaneToggle()
  const rightPaneActions = useOptionalAgentRightPaneActions()
  const [localRestoreState, setLocalRestoreState] = useState<{
    sessionId: string
    agentId?: string
    agentType?: GetAgentResponse['type']
    unavailable: boolean
  } | null>(null)
  const localRestoreUnavailable =
    localRestoreState &&
    localRestoreState.sessionId === session.id &&
    localRestoreState.agentId === activeAgent?.id &&
    localRestoreState.agentType === activeAgent?.type
      ? localRestoreState.unavailable
      : undefined
  const activeRestoreScopeRef = useRef({
    sessionId: session.id,
    agentId: activeAgent?.id,
    agentType: activeAgent?.type
  })
  activeRestoreScopeRef.current = {
    sessionId: session.id,
    agentId: activeAgent?.id,
    agentType: activeAgent?.type
  }
  const handleLocalRestoreChecked = useCallback((slotSessionId: string, unavailable: boolean) => {
    const scope = activeRestoreScopeRef.current
    if (scope.sessionId !== slotSessionId) return
    setLocalRestoreState({
      sessionId: scope.sessionId,
      agentId: scope.agentId,
      agentType: scope.agentType,
      unavailable
    })
  }, [])
  const userWorkspaceId = getUserWorkspaceId(session)
  const environmentBarData = useWorkspaceEnvironmentBarData(isEmptyConversation ? userWorkspaceId : null)

  useEffect(() => {
    if (!userWorkspaceId || environmentBarData.workspaceId !== userWorkspaceId) return
    agentWorkspaceProvisioningService.reconcileAvailableProvisioners(
      session.id,
      userWorkspaceId,
      environmentBarData.provisioners
    )
  }, [environmentBarData.provisioners, environmentBarData.workspaceId, session.id, userWorkspaceId])
  useEffect(() => {
    if (!userWorkspaceId || !isEmptyConversation || session.environmentId) return
    let cancelled = false
    void Promise.resolve()
      .then(() => ipcApi.request('agent.workspace.environment.get_project_default', { workspaceId: userWorkspaceId }))
      .then((defaultProvision) => {
        if (!cancelled) {
          agentWorkspaceProvisioningService.initializeDefaultProvision(session.id, userWorkspaceId, defaultProvision)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [isEmptyConversation, session.environmentId, session.id, userWorkspaceId])
  const localRuntime = activeAgent?.type === 'local' ? activeAgent.localRuntime : undefined
  const localCapabilities = localRuntime ? getLocalRuntimeCapabilities(localPresetId) : undefined
  const checkLocalRestore = !!onStartNewTaskConversation && localCapabilities?.supportsSessionRestoreCheck === true
  const historyOnly = checkLocalRestore && localRestoreUnavailable === true
  const checkingRestore = checkLocalRestore && localRestoreUnavailable === undefined
  const tabId = useCurrentTabId()
  const isActiveTab = useIsActiveTab()
  const sessionId = session.id
  const workspacePath = getSessionWorkingDirectory(session)
  const { sendMessage } = runtime
  const sendText = useCallback((text: string) => sendMessage({ text }), [sendMessage])
  const usesSessionLease = localRuntime?.enabled === true && isAcpLocalAgentProtocol(localPresetId)
  const turnGateRef = useRef({
    session,
    isActive: !tabId || isActiveTab,
    isEligible:
      (!tabId || isActiveTab) &&
      !session.deletedAt &&
      !composerPending &&
      !environmentBusy &&
      !historyOnly &&
      !checkingRestore &&
      !runtime.editing &&
      !runtime.turnBusy &&
      !runtime.isLoading &&
      !runtime.isPending,
    runWithProvision: runTurnWithProvision
  })
  turnGateRef.current = {
    session,
    isActive: !tabId || isActiveTab,
    isEligible:
      (!tabId || isActiveTab) &&
      !session.deletedAt &&
      !composerPending &&
      !environmentBusy &&
      !historyOnly &&
      !checkingRestore &&
      !runtime.editing &&
      !runtime.turnBusy &&
      !runtime.isLoading &&
      !runtime.isPending,
    runWithProvision: runTurnWithProvision
  }
  useEffect(
    () =>
      registerAgentSessionTurnTarget({
        sessionId,
        getSessionMeta: () => turnGateRef.current.session,
        isActive: () => turnGateRef.current.isActive,
        isEligible: () => turnGateRef.current.isEligible,
        runWithProvision: (dispatch) => turnGateRef.current.runWithProvision(dispatch)
      }),
    [sessionId]
  )
  const canActivateRuntime =
    (!tabId || isActiveTab) &&
    !onStartNewTaskConversation &&
    !session.deletedAt &&
    !!workspacePath &&
    activeAgent?.id === session.agentId &&
    (activeAgent?.type !== 'local' || localRuntime?.enabled === true)

  useEffect(() => {
    if (!canActivateRuntime || !agentId || !workspacePath) return
    let active = true
    const activate = usesSessionLease
      ? ipcApi.request('ai.local_agents.set_session_interactive', { sessionId, active: true, prewarmOnly: true })
      : ipcApi.request('ai.agent.session.commands', { sessionId, refresh: true })
    void activate.catch((error) => {
      if (active) logger.warn('Failed to prepare active agent session', { sessionId, error })
    })
    return () => {
      active = false
      if (usesSessionLease) {
        void ipcApi.request('ai.local_agents.set_session_interactive', { sessionId, active: false }).catch((error) => {
          logger.warn('Failed to leave active local agent session', { sessionId, error })
        })
      }
    }
  }, [agentId, canActivateRuntime, sessionId, usesSessionLease, workspacePath])

  const showGreeting = isEmptyConversation && !provisioning.activity
  const profileLabel =
    showGreeting && profile && activeAgent ? t('chat.profile_pane.open', { name: activeAgent.name }) : undefined
  const modelSettingsLabel =
    showGreeting && minimalHome && activeAgent && !composerPending && !activeModel && activeAgent.type !== 'local'
      ? t('library.config.prompt.open_default_model_settings')
      : undefined
  const workspaceControls =
    canChangeWorkspace && !provisioning.activity ? (
      <WorkspaceEnvironmentComposerBar
        session={session}
        leadingControl={
          <WorkspaceControl
            workspace={
              session.workspace && session.environment
                ? { ...session.workspace, path: session.environment.path }
                : session.workspace
            }
            workspaceId={session.workspace?.type === 'system' ? null : session.workspaceId}
            workspaceChanging={workspaceChanging || environmentBusy}
            workspaceWarning={workspaceWarning}
            selectWorkspaceLabel={t('agent.session.workspace_selector.placeholder')}
            side="top"
            compact
            onWorkspaceChange={onWorkspaceChange}
          />
        }
        pendingProvision={provisioning.pendingProvision}
        onPendingProvisionChange={onPendingProvisionChange}
        onWorkspaceModeChange={onWorkspaceModeChange}
        onSelectEnvironment={onSelectEnvironment}
        environmentChanging={workspaceChanging || provisioning.environmentSwitching}
        operationId={provisioning.operationId}
        progress={provisioning.progress}
        onCancelProvision={onCancelProvision}
        data={environmentBarData}
      />
    ) : undefined
  const aboveControls =
    profileLabel || modelSettingsLabel ? (
      <div className="flex min-w-0 items-center gap-1.5">
        {workspaceControls && <div className="min-w-0 flex-1">{workspaceControls}</div>}
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {profile && profileLabel && (
            <Tooltip content={profileLabel} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="text-muted-foreground hover:text-foreground focus-visible:text-foreground aria-pressed:bg-secondary aria-pressed:text-secondary-foreground"
                aria-label={profileLabel}
                aria-pressed={profile.active}
                onClick={profile.toggle}>
                <ContactRound />
              </Button>
            </Tooltip>
          )}
          {modelSettingsLabel && (
            <Tooltip content={modelSettingsLabel} asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={modelSettingsLabel}
                onClick={() => openSettingsTab('/settings')}>
                <Settings2 />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>
    ) : (
      workspaceControls
    )

  const composer = (
    <div className="flex w-full flex-col">
      {!isMultiSelectMode && (
        <AgentComposerStatusCapsule
          sessionId={sessionId}
          streaming={runtime.isPending}
          onOpenToolFlow={rightPaneActions?.canOpenAgentToolFlow ? rightPaneActions.openAgentToolFlow : undefined}
        />
      )}
      {checkingRestore ? (
        <p className="px-4 py-3 text-center text-sm text-muted-foreground" role="status">
          {t('common.loading')}
        </p>
      ) : historyOnly ? (
        <div className="flex flex-wrap items-center justify-center gap-2 px-4 py-3 text-sm text-muted-foreground">
          <p>{t('local_agents.no_resume')}</p>
          {agentId && (
            <Button
              size="sm"
              variant="outline"
              className="pointer-events-auto"
              onClick={() => onStartNewTaskConversation?.(agentId)}>
              {t('chat.add.topic.title')}
            </Button>
          )}
        </div>
      ) : (
        <AgentComposerStateProvider
          value={{
            sessionId,
            session,
            activeAgent,
            activeModel,
            workspaceWarning: workspaceWarning ?? null,
            suggestSubscriptionModel: Boolean(runtime.suggestSubscriptionModel),
            providerQuotaExhausted: Boolean(runtime.providerQuotaExhausted),
            queuedSessionDeliveries: runtime.queuedSessionDeliveries ?? EMPTY_AGENT_COMPOSER_DELIVERIES,
            promptSuggestionMessages: runtime.promptSuggestionMessages
          }}>
          <AgentComposerSlot
            editBusy={runtime.editBusy}
            agentId={agentId}
            agentType={activeAgent?.type}
            isMultiSelectMode={isMultiSelectMode}
            sessionId={runtime.sessionId}
            sendMessage={sendMessageWithProvision}
            stop={runtime.stop}
            isStreaming={runtime.isPending}
            sendDisabled={composerPending || environmentBusy}
            onAgentChange={onAgentChange}
            agentChanging={agentChanging}
            onModelSelect={onModelSelect}
            onCreateEmptySession={onCreateEmptySession}
            composerContext={runtime.composerContext}
            composerLaunchOptions={composerLaunchOptions}
            editing={runtime.editing}
            cancelEditing={runtime.cancelEditing}
            resendEditedMessage={runtime.resendEditedMessage}
            aboveControls={aboveControls}
          />
        </AgentComposerStateProvider>
      )}
    </div>
  )
  const [warmSessionIds, setWarmSessionIds] = useState<string[]>(() => [sessionId])
  const lruOrderRef = useRef<string[]>([sessionId])
  const warmSlotsRef = useRef(new Map<string, AgentChatMainProps>())
  useDataChange('/agent-sessions', (effects) => {
    if (!effects.some((effect) => effect.kind === 'membership')) return
    for (const candidateId of [...lruOrderRef.current]) {
      if (candidateId === sessionId) continue
      void dataApiService.get(`/agent-sessions/${candidateId}`).catch((error) => {
        if (!isDataApiNotFoundError(error)) return
        warmSlotsRef.current.delete(candidateId)
        lruOrderRef.current = lruOrderRef.current.filter((id) => id !== candidateId)
        setWarmSessionIds((prev) => (prev.includes(candidateId) ? prev.filter((id) => id !== candidateId) : prev))
      })
    }
  })

  let renderedSessionIds = warmSessionIds
  if (!warmSessionIds.includes(sessionId)) {
    if (warmSessionIds.length < WARM_SESSION_CAPACITY) {
      renderedSessionIds = [...warmSessionIds, sessionId]
    } else {
      const evictedId =
        lruOrderRef.current.find((id) => id !== sessionId && warmSessionIds.includes(id)) ?? warmSessionIds[0]
      renderedSessionIds = [...warmSessionIds.filter((id) => id !== evictedId), sessionId]
    }
    setWarmSessionIds(renderedSessionIds)
  }

  const cachedActiveSlot = warmSlotsRef.current.get(sessionId)
  const hasWarmSessionHistory = Boolean(cachedActiveSlot && cachedActiveSlot.messages.length > 0)
  const pagesBelongToSession = runtime.pagesBelongToSession
  const activeOnLocalRestoreChecked = useMemo(
    () => (checkLocalRestore ? (unavailable: boolean) => handleLocalRestoreChecked(sessionId, unavailable) : undefined),
    [checkLocalRestore, handleLocalRestoreChecked, sessionId]
  )
  const activeChatMainProps: AgentChatMainProps = {
    placement: 'docked',
    sessionMessagesEnabled,
    agentId,
    session,
    sessionId: runtime.sessionId,
    workspacePath,
    messages: pagesBelongToSession ? runtime.uiMessages : EMPTY_MESSAGES,
    historyActions: pagesBelongToSession ? runtime.historyActions : undefined,
    activeAgent,
    partsByMessageId: pagesBelongToSession ? runtime.partsByMessageId : EMPTY_PARTS,
    streamingLayers: pagesBelongToSession ? runtime.streamingLayers : EMPTY_STREAMING_LAYERS,
    optimisticAskUserQuestionInputsByToolCallId: runtime.optimisticAskUserQuestionInputsByToolCallId,
    isLoading: runtime.isLoading && !hasWarmSessionHistory && runtime.uiMessages.length === 0,
    isMessagesStale: !pagesBelongToSession,
    hasOlder: pagesBelongToSession ? runtime.hasOlder : false,
    loadOlder: runtime.loadOlder,
    selectAllPagination: runtime.selectAllPagination,
    onOpenCitationsPanel,
    openDiagnosticReport,
    sendMessage: sendText,
    getMessageSiblings: runtime.getMessageSiblings,
    setActiveBranch: runtime.setActiveBranch,
    deleteMessage: runtime.deleteMessage,
    startEditing: runtime.startEditing,
    retryMessage: runtime.retryMessage,
    activeModel,
    onModelSelect: onSessionModelSelect,
    modelFilter,
    editBusy: runtime.editBusy,
    isEditing: Boolean(runtime.editing),
    respondToolApproval: runtime.respondToolApproval,
    readOnly: checkingRestore || historyOnly,
    onLocalRestoreChecked: activeOnLocalRestoreChecked
  }

  const activeSlotProps: AgentChatMainProps =
    !pagesBelongToSession && cachedActiveSlot
      ? {
          ...cachedActiveSlot,
          session,
          agentId,
          workspacePath,
          activeAgent,
          activeModel,
          modelFilter,
          readOnly: checkingRestore || historyOnly,
          onLocalRestoreChecked: activeOnLocalRestoreChecked
        }
      : activeChatMainProps

  if (pagesBelongToSession) {
    warmSlotsRef.current.set(sessionId, activeSlotProps)
  }

  useLayoutEffect(() => {
    const activeSet = new Set(renderedSessionIds)
    lruOrderRef.current = [...lruOrderRef.current.filter((id) => id !== sessionId && activeSet.has(id)), sessionId]
    for (const cachedId of warmSlotsRef.current.keys()) {
      if (!activeSet.has(cachedId)) {
        warmSlotsRef.current.delete(cachedId)
      }
    }
  }, [renderedSessionIds, sessionId])

  const main = (
    <div className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden">
      {showGreeting && (
        <ConversationGreeting
          avatarIcon={
            activeAgent?.localRuntime ? (
              <LocalAgentIcon presetId={activeAgent.localRuntime.presetId} size={48} />
            ) : undefined
          }
          avatar={
            activeAgent
              ? getAgentAvatarFromConfiguration(activeAgent.configuration, activeAgent.avatarSrc, activeAgent.id)
              : undefined
          }
          title={homeWelcomeText ?? ''}
        />
      )}
      {renderedSessionIds.map((slotSessionId) => {
        const isSlotActive = slotSessionId === sessionId
        const slotProps = isSlotActive ? activeSlotProps : warmSlotsRef.current.get(slotSessionId)
        if (!slotProps) return null
        return (
          <Activity key={slotSessionId} mode={isSlotActive ? 'visible' : 'hidden'}>
            <AgentChatMain {...slotProps} />
          </Activity>
        )
      })}
    </div>
  )

  return <ConversationStageCenter placement="docked" main={main} composer={composer} />
}

function AgentConversationShell({
  hideBottomPane = false,
  ...props
}: ComponentProps<typeof ConversationShell> & { readonly hideBottomPane?: boolean }) {
  const dock = useOptionalAgentWorkbench()?.dockState
  const maximized = hideBottomPane ? null : dock?.maximizedGroup
  const showConversation = Boolean(maximized && dock?.conversationSelected)
  return (
    <ConversationShell
      {...props}
      bottomPane={hideBottomPane ? undefined : <AgentRightPane.BottomViewport />}
      bottomPaneMaximized={maximized === 'bottom'}
      topBar={maximized ? null : props.topBar}
      topBarCenter={maximized ? null : props.topBarCenter}
      topRightTool={maximized ? null : props.topRightTool}
      centerClassName={cn(
        props.centerClassName,
        maximized && !showConversation && 'invisible pointer-events-none opacity-0',
        showConversation &&
          'absolute inset-x-0 top-(--navbar-height) bottom-0 z-[43] bg-chat-message-well-solid motion-safe:animate-in motion-safe:fade-in-0 motion-safe:slide-in-from-left-1 motion-safe:duration-200 motion-safe:ease-out'
      )}
      center={<ConversationPanelPresentation active={Boolean(maximized)}>{props.center}</ConversationPanelPresentation>}
    />
  )
}

function AgentChatLayout({
  activeAgent,
  browserEnabled = true,
  subscriptionUsageRevision,
  model,
  onModelChange,
  center,
  centerClassName,
  centerSurface,
  className,
  conversationState,
  isStreaming,
  streamingLayers,
  isMessageHistoryLoading,
  messages,
  onFileNavigationRequestChange,
  onPaneAutoCollapseChange,
  onPaneCollapse,
  onSidebarToggle,
  pane,
  paneOpen,
  panePosition,
  hasOlder,
  partsByMessageId,
  resourcePane,
  resourcePaneRevealRequest,
  rightPanelDefaultOpen,
  onRightPanelOpenChange,
  rightPanelUserOpenIntentSeq,
  hideRightPane = false,
  paneManualToggle,
  sessionSnapshot,
  sidePanel,
  topBar,
  topBarCenter,
  topRightTool
}: AgentChatLayoutProps) {
  const minimalMode = useMinimalHome()
  return (
    <AgentRightPane.Scope
      browserEnabled={browserEnabled}
      model={model}
      onModelChange={onModelChange}
      conversationState={conversationState}
      isStreaming={isStreaming}
      streamingLayers={streamingLayers}
      isMessageHistoryLoading={isMessageHistoryLoading}
      workspaceId={sessionSnapshot?.workspaceId}
      workspacePath={sessionSnapshot ? getSessionWorkingDirectory(sessionSnapshot) : undefined}
      workspaceName={sessionSnapshot?.workspace?.name}
      environment={sessionSnapshot?.environment}
      workspaceType={sessionSnapshot?.workspace?.type}
      messages={messages}
      hasOlder={hasOlder}
      partsByMessageId={partsByMessageId}
      resourcePane={resourcePane}
      defaultOpen={rightPanelDefaultOpen}
      onOpenChange={onRightPanelOpenChange}
      onFileNavigationRequestChange={onFileNavigationRequestChange}
      userOpenIntentSeq={rightPanelUserOpenIntentSeq}
      sessionId={sessionSnapshot?.id}
      sessionName={sessionSnapshot?.name}
      traceId={sessionSnapshot?.traceId ?? undefined}
      agentId={sessionSnapshot?.agentId ?? undefined}
      agentName={activeAgent?.name}
      runtimeType={activeAgent?.type}
      subscriptionUsageRevision={subscriptionUsageRevision}
      agentAvatar={
        activeAgent
          ? getAgentAvatarFromConfiguration(activeAgent.configuration, activeAgent.avatarSrc, activeAgent.id)
          : undefined
      }
      present={!centerSurface && !hideRightPane}
      revealRequest={resourcePaneRevealRequest}>
      <AgentConversationShell
        transparentNavigation={!!minimalMode}
        navigationToggle={minimalMode?.renderSidebarToggle?.(!!paneOpen, onSidebarToggle)}
        renderMainHeader={
          minimalMode?.renderHomeToolbar ? (bar) => minimalMode.renderHomeToolbar?.(!!paneOpen, bar) : undefined
        }
        className={className}
        pane={pane}
        paneOpen={paneOpen}
        panePosition={panePosition}
        hideBottomPane={hideRightPane}
        hideLeftPane={centerSurface?.hideLeftPane}
        onPaneCollapse={onPaneCollapse}
        onPaneAutoCollapseChange={onPaneAutoCollapseChange}
        paneManualToggle={paneManualToggle}
        topBar={topBar}
        topBarCenter={topBarCenter}
        topRightTool={topRightTool}
        showTopRightToolWhenPaneOpen
        center={<ChatLayoutModeProvider>{center}</ChatLayoutModeProvider>}
        sidePanel={sidePanel}
        rightPane={hideRightPane ? undefined : <AgentRightPane.Viewport />}
        centerId={centerSurface?.id}
        centerRef={centerSurface?.ref}
        centerClassName={centerClassName}
      />
    </AgentRightPane.Scope>
  )
}

export default AgentChat
