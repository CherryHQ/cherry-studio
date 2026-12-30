import { getRouteApi, useNavigate } from '@tanstack/react-router'
import type { PropsWithChildren } from 'react'
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { cacheService } from '@data/CacheService'
import { dataApiService } from '@data/DataApiService'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import type { ResourcePaneConfig, ResourcePaneCountButtonProps } from '@renderer/components/chat/panes/Shell'
import { AgentResourceList } from '@renderer/components/chat/resourceList/AgentResourceList'
import type { ResourceListRevealRequest } from '@renderer/components/chat/resourceList/base'
import { ConversationBackButton } from '@renderer/components/chat/shell/ConversationBackButton'
import type { AgentComposerLaunchOptions } from '@renderer/components/composer/variants/AgentComposer'
import {
  createRecentSessionEntryFromSession,
  recordGlobalSearchRecentEntry
} from '@renderer/components/GlobalSearch/globalSearchGroups'
import {
  type GlobalSearchAgentSessionMessageSelectionPayload,
  type GlobalSearchAgentSessionSelectionPayload,
  isGlobalSearchSelectionForTab
} from '@renderer/components/GlobalSearch/globalSearchSelectionEvents'
import HistoryRecordsView from '@renderer/components/history/HistoryRecordsView'
import { AgentCreateDialog } from '@renderer/components/resourceCatalog/dialogs/AgentCreateDialog'
import { useInvalidateCache } from '@renderer/data/hooks/useDataApi'
import { resolveTemplate } from '@renderer/data/utils/dataApiPath'
import { useAgents } from '@renderer/hooks/agent/useAgent'
import { useAgentSessionStreamStatuses } from '@renderer/hooks/agent/useAgentSessionStreamStatuses'
import { useActiveSession, useUpdateSession } from '@renderer/hooks/agent/useSession'
import { useAgentSessionsSource } from '@renderer/hooks/resourceViewSources'
import { useCloseConversationTabs, useCurrentTab, useCurrentTabId, useTabs } from '@renderer/hooks/tab'
import { useClassicLayoutRightPaneOpen } from '@renderer/hooks/useClassicLayoutRightPaneOpen'
import { useComposerFocusRequest } from '@renderer/hooks/useComposerFocusRequest'
import { useConversationLocateRequest } from '@renderer/hooks/useConversationLocateRequest'
import { useConversationShellPaneState } from '@renderer/hooks/useConversationShellPaneState'
import { useIsMinimalHome } from '@renderer/hooks/useMinimalMode'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import type { ResourceListRevealPayload } from '@renderer/services/resourceListRevealEvents'
import { toast } from '@renderer/services/toast'
import type { AppRouter } from '@renderer/types/router'
import { buildAgentFileWorkspaceKey } from '@renderer/utils/agentSession'
import { filterSessionList, hasSessionStatusFilter } from '@renderer/utils/chat/sessionListHelpers'
import { formatErrorMessage, formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { isEmoji } from '@renderer/utils/naming'
import { getDefaultRouteTitle } from '@renderer/utils/routeTitle'
import { cn } from '@renderer/utils/style'
import { localAgentTabIcon } from '@renderer/utils/tabIcons'
import { buildAgentSessionTopicId } from '@shared/ai/agentSessionTopic'
import { isDataApiNotFoundError } from '@shared/data/api/errors'
import type { ConcreteApiPaths } from '@shared/data/api/paths'
import type { AgentSessionEntity } from '@shared/data/api/schemas/agentSessions'
import { AGENT_WORKSPACE_TYPE, type AgentSessionWorkspaceSource } from '@shared/data/api/schemas/agentWorkspaces'
import type { TopicTabPosition } from '@shared/data/preference/preferenceTypes'
import type { InstalledSkill } from '@shared/data/types/agent'
import { isCherryIpAvatar } from '@shared/utils/cherryIpAvatar'

import AgentChat from './AgentChat'
import AgentSidePanel from './AgentSidePanel'
import type { AgentFileNavigationRequest } from './components/AgentRightPane'
import { AgentTabRuntime } from './components/AgentTabRuntime'
import { Sessions } from './components/sessions'
import {
  createFeedbackComposerLaunch,
  FEEDBACK_INTENT_GUARD_TTL_MS,
  type FeedbackComposerLaunch,
  getFeedbackIntentGuardCacheKey
} from './feedbackComposerLaunch'
import {
  createSkillComposerLaunch,
  getSkillIntentGuardCacheKey,
  SKILL_INTENT_GUARD_TTL_MS,
  type SkillComposerLaunch
} from './skillComposerLaunch'
import {
  createTaskComposerLaunch,
  getTaskIntentGuardCacheKey,
  TASK_INTENT_GUARD_TTL_MS,
  type TaskComposerLaunch
} from './taskComposerLaunch'
import type { CreateAgentSessionDefaults } from './types'
import { useAgentConversationBootstrap } from './useAgentConversationBootstrap'

const logger = loggerService.withContext('AgentPage')
const agentsRouteApi = getRouteApi('/app/agents')

function isUserWorkspaceSession(session: AgentSessionEntity | null | undefined): boolean {
  return !!session?.workspaceId && session.workspace?.type !== 'system'
}

function isSystemWorkspaceSession(session: AgentSessionEntity | null | undefined): boolean {
  return (
    !!session &&
    (session.workspace?.type === AGENT_WORKSPACE_TYPE.SYSTEM ||
      (!session.workspaceId && session.workspace?.type !== AGENT_WORKSPACE_TYPE.USER))
  )
}

function persistLastUsedAgentId(agentId: string | null) {
  cacheService.setPersist('ui.agent.last_used_agent_id', agentId)
}

interface AgentPageActionDeps {
  readonly agentSessions: readonly AgentSessionEntity[]
  readonly clearActiveSession: () => void
  readonly clearLocate: () => void
  readonly closeConversationTabs: ReturnType<typeof useCloseConversationTabs>
  readonly fileNavigationRequestRef: React.RefObject<AgentFileNavigationRequest | null>
  readonly invalidateCache: ReturnType<typeof useInvalidateCache>
  readonly isCreatingEmptySessionRef: React.RefObject<boolean>
  readonly isWindowFrame: boolean
  readonly loadLatestSession: () => Promise<AgentSessionEntity | null>
  readonly navigate: ReturnType<typeof useNavigate>
  readonly ownerFallbackRequestIdRef: React.RefObject<number>
  readonly pendingLocalPermanentDeleteIdRef: React.RefObject<string | null>
  readonly pendingSessionDefaults: CreateAgentSessionDefaults | null
  readonly replacingSessionWorkspace: boolean
  readonly requestComposerFocus: (topicId: string) => void
  readonly requestLocate: (conversationId: string, messageId: string) => void
  readonly reuseOrCreateSession: ReturnType<typeof useAgentSessionsSource>['reuseOrCreateSession']
  readonly routeAgentId: string | undefined
  readonly selectSession: (id: string, session?: AgentSessionEntity | null) => void
  readonly sessionRevealRequestIdRef: React.RefObject<number>
  readonly setActiveSession: (session: AgentSessionEntity) => void
  readonly setAgentCreateOpen: React.Dispatch<React.SetStateAction<boolean>>
  readonly setHistoryRecordsActive: React.Dispatch<React.SetStateAction<boolean>>
  readonly setMissingAgentSelection: React.Dispatch<React.SetStateAction<boolean>>
  readonly setPanePosition: (position: TopicTabPosition) => Promise<void>
  readonly setPendingLocalPermanentDeleteId: React.Dispatch<React.SetStateAction<string | null>>
  readonly setPendingSessionDefaults: React.Dispatch<React.SetStateAction<CreateAgentSessionDefaults | null>>
  readonly setReplacingSessionWorkspace: React.Dispatch<React.SetStateAction<boolean>>
  readonly setSelectingMissingAgent: React.Dispatch<React.SetStateAction<boolean>>
  readonly setSessionDisplayMode: (mode: 'time' | 'workdir' | 'agent' | 'status') => Promise<void>
  readonly setSessionPaneOpen: (open: boolean, options?: { force?: boolean }) => void
  readonly setSessionRevealRequest: React.Dispatch<React.SetStateAction<ResourceListRevealRequest | undefined>>
  readonly setSessionWorkspace: ReturnType<typeof useUpdateSession>['setSessionWorkspace']
  readonly setShellPaneOpen: (open: boolean) => void
  readonly t: ReturnType<typeof useTranslation>['t']
  readonly visibleSession: AgentSessionEntity | null
}

function createAgentPageActions(depsRef: { readonly current: AgentPageActionDeps }) {
  const reenterAgentRoute = () => {
    // The bound session is gone. Drop the remembered id too: `ui.agent.last_used_session_id`
    // is never cleared on delete, so without this the bare re-entry re-reads the stale id in
    // `resolveAgentEntrySessionId`, 404s, and the NOT_FOUND recovery fires again — a navigate
    // loop React aborts as a maximum-update-depth render error that tears down the window.
    cacheService.setPersist('ui.agent.last_used_session_id', null)
    depsRef.current.clearActiveSession()
    void depsRef.current.navigate({ to: '/app/agents', search: {}, replace: true })
  }

  const onLocalPermanentDeletePendingChange = (id: string | null) => {
    depsRef.current.pendingLocalPermanentDeleteIdRef.current = id
    depsRef.current.setPendingLocalPermanentDeleteId(id)
  }

  const handleFileNavigationRequestChange = (request: AgentFileNavigationRequest | null) => {
    depsRef.current.fileNavigationRequestRef.current = request
  }

  const requestFileNavigation = (transition: () => void) => {
    const request = depsRef.current.fileNavigationRequestRef.current
    if (request) {
      request(transition)
      return
    }
    transition()
  }

  const closeHistoryRecords = () => depsRef.current.setHistoryRecordsActive(false)

  const clearSessionRevealRequestAfterPaint = (requestId: number) => {
    const clear = () => {
      depsRef.current.setSessionRevealRequest((current) => (current?.requestId === requestId ? undefined : current))
    }

    if (window.requestAnimationFrame) {
      window.requestAnimationFrame(clear)
      return
    }

    window.setTimeout(clear, 0)
  }

  const activateSession = (session: AgentSessionEntity, fallbackAgentId?: string | null) => {
    const { clearLocate, requestComposerFocus, setActiveSession, setMissingAgentSelection, setPendingSessionDefaults } =
      depsRef.current
    clearLocate()
    setMissingAgentSelection(false)
    setPendingSessionDefaults(null)
    const agentId = session.agentId ?? fallbackAgentId
    if (agentId) persistLastUsedAgentId(agentId)
    setActiveSession(session)
    closeHistoryRecords()
    requestComposerFocus(buildAgentSessionTopicId(session.id))
  }

  const resolveEmptySession = async (
    agentId: string,
    workspace: AgentSessionWorkspaceSource = { type: AGENT_WORKSPACE_TYPE.SYSTEM }
  ): Promise<AgentSessionEntity> => {
    const { closeConversationTabs, invalidateCache, reuseOrCreateSession } = depsRef.current
    const result = await reuseOrCreateSession(agentId, workspace)

    closeConversationTabs('agents', result.deletedDuplicateSessionIds)
    if (result.created || result.deletedDuplicateSessionIds.length > 0) {
      void invalidateCache([
        '/agent-sessions',
        '/agent-workspaces',
        `/agent-sessions/${result.session.id}`,
        ...result.deletedDuplicateSessionIds.map((sessionId) => `/agent-sessions/${sessionId}`)
      ]).catch((err) => {
        logger.warn('Failed to refresh session metadata after placeholder resolution', err as Error)
      })
    }

    return result.session
  }

  const activateEnvironmentSession = (session: AgentSessionEntity) => {
    const { invalidateCache, setActiveSession, visibleSession } = depsRef.current
    void invalidateCache(['/agent-sessions', `/agent-sessions/${session.id}`]).catch((err) => {
      logger.warn('Failed to refresh sessions after updating workspace environment', err as Error)
    })
    if (session.id === visibleSession?.id) {
      setActiveSession(session)
    }
  }

  const createAndActivateEmptySession = async (
    defaults: CreateAgentSessionDefaults = {}
  ): Promise<AgentSessionEntity | null> => {
    const {
      clearActiveSession,
      clearLocate,
      isCreatingEmptySessionRef,
      routeAgentId,
      setMissingAgentSelection,
      setPendingSessionDefaults,
      t,
      visibleSession
    } = depsRef.current
    if (isCreatingEmptySessionRef.current) return null
    isCreatingEmptySessionRef.current = true
    // A sidebar `?agentId=` entry whose agent has no sessions yet falls through to the page;
    // create for that exact agent rather than whatever session happens to be visible.
    const agentId =
      defaults.agentId === undefined ? (visibleSession?.agentId ?? routeAgentId ?? null) : defaults.agentId
    try {
      closeHistoryRecords()

      if (!agentId) {
        clearLocate()
        setPendingSessionDefaults(defaults)
        clearActiveSession()
        setMissingAgentSelection(true)
        return null
      }

      const session = await resolveEmptySession(agentId, defaults.workspace)
      activateSession(session, agentId)
      return session
    } catch (err) {
      logger.error('Failed to create empty agent session', err as Error, { agentId })
      toast.error(formatErrorMessageWithPrefix(err, t('agent.session.create.error.failed')))
      return null
    } finally {
      isCreatingEmptySessionRef.current = false
    }
  }

  const showMissingAgentSelection = () => {
    const { clearActiveSession, clearLocate, setMissingAgentSelection, setPendingSessionDefaults } = depsRef.current
    closeHistoryRecords()
    clearLocate()
    setPendingSessionDefaults(null)
    clearActiveSession()
    setMissingAgentSelection(true)
  }

  const handleCreateSessionForAgent = (agentId: string) => {
    const { visibleSession } = depsRef.current
    const workspaceId =
      visibleSession?.agentId === agentId && isUserWorkspaceSession(visibleSession)
        ? visibleSession.workspaceId
        : undefined
    return resolveEmptySession(agentId, workspaceId ? { type: AGENT_WORKSPACE_TYPE.USER, workspaceId } : undefined)
  }

  const handleMissingAgentSelectionAgentChange = async (agentId: string | null) => {
    if (!agentId) return
    const { pendingSessionDefaults, setSelectingMissingAgent } = depsRef.current
    setSelectingMissingAgent(true)
    try {
      await createAndActivateEmptySession({ ...pendingSessionDefaults, agentId })
    } finally {
      setSelectingMissingAgent(false)
    }
  }

  const handleAgentConversationSelect = async (agentId: string) => {
    const { isCreatingEmptySessionRef, pendingSessionDefaults, setAgentCreateOpen, t } = depsRef.current
    if (isCreatingEmptySessionRef.current) return
    isCreatingEmptySessionRef.current = true
    // Close the dialog first so the session/state churn below doesn't refresh it while it's
    // still visible (which reads as a black/white flash + the dialog reopening).
    setAgentCreateOpen(false)
    try {
      const session = await resolveEmptySession(agentId, pendingSessionDefaults?.workspace)
      activateSession(session, agentId)
    } catch (err) {
      logger.error('Failed to create agent session after agent creation', err as Error, { agentId })
      toast.error(formatErrorMessageWithPrefix(err, t('agent.session.create.error.failed')))
    } finally {
      isCreatingEmptySessionRef.current = false
    }
  }

  const requestSessionNavigation = (sessionId: string | null, transition: () => void) => {
    const { agentSessions, visibleSession } = depsRef.current
    const targetSession = sessionId ? agentSessions.find((session) => session.id === sessionId) : undefined
    const preservesFileWorkspace =
      sessionId === visibleSession?.id ||
      (targetSession !== undefined &&
        visibleSession !== null &&
        visibleSession !== undefined &&
        buildAgentFileWorkspaceKey(targetSession.workspaceId, targetSession.workspace?.path) ===
          buildAgentFileWorkspaceKey(visibleSession.workspaceId, visibleSession.workspace?.path))

    if (preservesFileWorkspace) {
      transition()
      return
    }
    requestFileNavigation(transition)
  }

  const handleHistorySessionSelect = (sessionId: string, messageId?: string) => {
    const transition = () => {
      const {
        clearLocate,
        requestLocate,
        selectSession,
        sessionRevealRequestIdRef,
        setMissingAgentSelection,
        setPendingSessionDefaults,
        setSessionPaneOpen,
        setSessionRevealRequest,
        setShellPaneOpen
      } = depsRef.current
      closeHistoryRecords()
      setShellPaneOpen(true)
      // Locate (history / global search) should reveal the target in the right session pane. In modern layout
      // this setter is a no-op; classic layout feeds the explicit open intent into the stable AgentChat shell.
      setSessionPaneOpen(true)
      setMissingAgentSelection(false)
      setPendingSessionDefaults(null)
      if (sessionId && messageId) {
        requestLocate(sessionId, messageId)
      } else {
        clearLocate()
      }

      selectSession(sessionId)
      sessionRevealRequestIdRef.current += 1
      setSessionRevealRequest({
        clearFilters: true,
        clearQuery: true,
        itemId: sessionId,
        requestId: sessionRevealRequestIdRef.current
      })
    }
    requestSessionNavigation(sessionId, transition)
  }

  const openHistoryRecords = () => {
    depsRef.current.setHistoryRecordsActive((active) => !active)
  }

  const handleHistoryRecordsSessionSelect = (sessionId: string) => {
    handleHistorySessionSelect(sessionId)
  }

  const handleHistoryActiveSessionChange = (sessionId: string | null) => {
    requestSessionNavigation(sessionId, () => {
      const { clearLocate, selectSession, setMissingAgentSelection, setPendingSessionDefaults } = depsRef.current
      clearLocate()
      setMissingAgentSelection(false)
      setPendingSessionDefaults(null)
      if (sessionId) selectSession(sessionId)
      else reenterAgentRoute()
    })
  }

  const setActiveSessionAndClearTransient = (sessionId: string | null, session?: AgentSessionEntity | null) => {
    const { clearLocate, selectSession, setMissingAgentSelection, setPendingSessionDefaults } = depsRef.current
    closeHistoryRecords()
    clearLocate()
    if (!sessionId) {
      reenterAgentRoute()
      return
    }
    setMissingAgentSelection(false)
    setPendingSessionDefaults(null)
    selectSession(sessionId, session)
  }

  const handleResourceSessionSelect = (sessionId: string, session: AgentSessionEntity) => {
    closeHistoryRecords()
    setActiveSessionAndClearTransient(sessionId, session)
  }

  const handleMinimalSessionActivation = (session: AgentSessionEntity, created: boolean) => {
    if (created) activateSession(session)
    else setActiveSessionAndClearTransient(session.id, session)
  }

  // After deleting the active agent, settle on the latest remaining session or the empty route.
  const handleActiveAgentDeleted = async (deletedAgentId: string) => {
    const { loadLatestSession, ownerFallbackRequestIdRef, t } = depsRef.current
    const requestId = ++ownerFallbackRequestIdRef.current
    try {
      const nextSession = await loadLatestSession()
      if (requestId !== ownerFallbackRequestIdRef.current) return
      if (nextSession) {
        setActiveSessionAndClearTransient(nextSession.id, nextSession)
        return
      }
      reenterAgentRoute()
    } catch (err) {
      if (requestId !== ownerFallbackRequestIdRef.current) return
      logger.error('Failed to settle agent page after deleting active agent', err as Error, { deletedAgentId })
      toast.error(formatErrorMessageWithPrefix(err, t('agent.session.create.error.failed')))
      reenterAgentRoute()
    }
  }

  const replaceSessionWorkspace = async (workspaceId: string | null) => {
    const {
      replacingSessionWorkspace,
      setActiveSession,
      setReplacingSessionWorkspace,
      setSessionWorkspace,
      visibleSession
    } = depsRef.current
    const current = visibleSession
    if (!current) return

    if (workspaceId === null && isSystemWorkspaceSession(current)) return
    if (workspaceId && isUserWorkspaceSession(current) && workspaceId === current.workspaceId) {
      return
    }
    if (replacingSessionWorkspace) return

    setReplacingSessionWorkspace(true)
    try {
      const workspaceSource: AgentSessionWorkspaceSource = workspaceId
        ? { type: AGENT_WORKSPACE_TYPE.USER, workspaceId }
        : { type: AGENT_WORKSPACE_TYPE.SYSTEM }
      const updated = await setSessionWorkspace(current.id, workspaceSource)
      if (!updated) return

      setActiveSession(updated)
    } finally {
      setReplacingSessionWorkspace(false)
    }
  }

  const setSessionListPosition = async (position: TopicTabPosition) => {
    const {
      agentSessions,
      isWindowFrame,
      setPanePosition,
      setSessionDisplayMode,
      setSessionPaneOpen,
      setShellPaneOpen,
      visibleSession
    } = depsRef.current
    await setSessionDisplayMode('agent')
    if (position === 'left') {
      const activeAgentId = visibleSession?.agentId
      const collapsedAgentGroupIds = Array.from(
        new Set(
          agentSessions
            .map((session) => session.agentId)
            .filter((agentId): agentId is string => !!agentId && agentId !== activeAgentId)
            .map((agentId) => `session:agent:${agentId}`)
        )
      )
      if (isWindowFrame) {
        cacheService.set('ui.window.agent.session.expansion.agent', collapsedAgentGroupIds)
      } else {
        cacheService.setPersist('ui.agent.session.expansion.agent', collapsedAgentGroupIds)
      }
    }
    await setPanePosition(position)
    setSessionPaneOpen(position === 'right', { force: true })
    setShellPaneOpen(true)
  }

  return {
    activateEnvironmentSession,
    activateSession,
    clearSessionRevealRequestAfterPaint,
    closeHistoryRecords,
    createAndActivateEmptySession,
    handleActiveAgentDeleted,
    handleAgentConversationSelect,
    handleCreateSessionForAgent,
    handleFileNavigationRequestChange,
    handleHistoryActiveSessionChange,
    handleHistoryRecordsSessionSelect,
    handleHistorySessionSelect,
    handleMinimalSessionActivation,
    handleMissingAgentSelectionAgentChange,
    handleResourceSessionSelect,
    onLocalPermanentDeletePendingChange,
    openHistoryRecords,
    reenterAgentRoute,
    replaceSessionWorkspace,
    requestFileNavigation,
    resolveEmptySession,
    setActiveSessionAndClearTransient,
    setSessionListPosition,
    showMissingAgentSelection
  }
}

const AgentPage = () => {
  const minimalMode = useIsMinimalHome()
  const [minimalPaneOpen, setMinimalPaneOpen] = useState(true)
  const [showSidebar, setShowSidebar] = usePreference('topic.tab.show')
  const [sessionDisplayMode, setSessionDisplayMode] = usePreference('agent.session.display_mode')
  const [panePosition, setPanePosition] = usePreference('agent.session.position')
  const isClassicSessionLayout = !minimalMode && sessionDisplayMode === 'agent'
  const routeSearch = agentsRouteApi.useSearch<AppRouter>()
  const navigate = useNavigate()
  const { t } = useTranslation()
  const isFeedbackIntent = routeSearch.intent === 'feedback'
  const isSkillIntent = routeSearch.intent === 'skill'
  const isTaskIntent = routeSearch.intent === 'task'
  const isPreparedIntent = isFeedbackIntent || isSkillIntent || isTaskIntent
  const currentTabId = useCurrentTabId()
  const currentTab = useCurrentTab()
  const agentPinPending = currentTab?.metadata?.agentPinPending === true
  const currentTabRef = useRef(currentTab)
  currentTabRef.current = currentTab
  const { updateTab } = useTabs()
  const routeSessionId = routeSearch.sessionId
  const forkReturnSessionId = routeSearch.forkReturnSessionId
  const routeAgentId = routeSearch.agentId
  const routeSkillId = routeSearch.skillId
  const routeActiveSessionId = routeSessionId ?? null
  // Shared full-list source for session UI plus exact latest/reusable lookups.
  const agentSessionsSource = useAgentSessionsSource()
  const { sessions: agentSessions, loadLatestSession, reuseOrCreateSession } = agentSessionsSource
  const {
    isWindowFrame,
    shellPaneOpen,
    paneManualToggle,
    setShellPaneOpen,
    setShellPaneOpenManually,
    toggleShellPane,
    handlePaneAutoCollapseChange
  } = useConversationShellPaneState({
    persistedPaneOpen: minimalMode ? minimalPaneOpen : showSidebar,
    setPersistedPaneOpen: minimalMode ? setMinimalPaneOpen : setShowSidebar
  })
  const sessionListPosition: TopicTabPosition =
    !isWindowFrame && isClassicSessionLayout && panePosition === 'right' ? 'right' : 'left'
  const { agents, isLoading: isAgentsLoading } = useAgents()
  const routeAgentExists = !!routeAgentId && agents.some((agent) => agent.id === routeAgentId)
  const [activeSessionId, setActiveSessionIdState] = useState<string | null>(() => routeActiveSessionId)
  const requestComposerFocus = useComposerFocusRequest(
    activeSessionId ? buildAgentSessionTopicId(activeSessionId) : null
  )
  const syncedRouteActiveSessionIdRef = useRef(routeActiveSessionId)
  const ownerFallbackRequestIdRef = useRef(0)
  // Page-initiated selection writes the tab URL — the conversation's sole identity channel —
  // and mirrors into state immediately so the UI doesn't wait a router round trip. Route-driven
  // changes (entry interceptor, recovery) flow back through the sync effect below. Clearing
  // (`null`) never navigates: the next selection or the recovery path owns the URL then.
  const setActiveSessionId = useCallback(
    (id: string | null) => {
      ownerFallbackRequestIdRef.current += 1
      setActiveSessionIdState(id)
      if (id) {
        void navigate({ to: '/app/agents', search: { sessionId: id }, replace: true })
      }
    },
    [navigate]
  )
  const [sessionPaneOpen, setSessionPaneOpen] = useClassicLayoutRightPaneOpen('agent', {
    enabled: isClassicSessionLayout,
    defaultOpen: !isWindowFrame && panePosition === 'right'
  })
  const isCreatingEmptySessionRef = useRef(false)
  const routeAgentActivationGenerationRef = useRef(0)
  const routeAgentSessionRequestRef = useRef<{
    agentId: string
    promise: Promise<AgentSessionEntity>
  } | null>(null)

  useLayoutEffect(() => {
    ownerFallbackRequestIdRef.current += 1
    const previousRouteActiveSessionId = syncedRouteActiveSessionIdRef.current
    syncedRouteActiveSessionIdRef.current = routeActiveSessionId

    // A pending session left over from the previous route no longer matches the new active id, so
    // `useActiveSession` ignores it — no need to null it here.
    setActiveSessionIdState((currentActiveSessionId) => {
      if (routeActiveSessionId) {
        return routeActiveSessionId
      }

      if (previousRouteActiveSessionId && currentActiveSessionId === previousRouteActiveSessionId) {
        return null
      }

      return currentActiveSessionId
    })
    return () => {
      ownerFallbackRequestIdRef.current += 1
    }
  }, [routeActiveSessionId])
  const lastRecordedRecentSessionRef = useRef<string | undefined>(undefined)
  const [sessionRevealRequest, setSessionRevealRequest] = useState<ResourceListRevealRequest>()
  const sessionRevealRequestIdRef = useRef(0)
  const routeFeedbackComposerLaunch = useMemo<FeedbackComposerLaunch | null>(
    () =>
      isFeedbackIntent && routeSessionId
        ? createFeedbackComposerLaunch(routeSessionId, t('settings.about.feedback.agent.description'))
        : null,
    [isFeedbackIntent, routeSessionId, t]
  )
  const [feedbackComposerLaunch, setFeedbackComposerLaunch] = useState<FeedbackComposerLaunch | null>(
    routeFeedbackComposerLaunch
  )
  const [skillComposerLaunch, setSkillComposerLaunch] = useState<SkillComposerLaunch | null>(null)
  const routeTaskComposerLaunch = useMemo<TaskComposerLaunch | null>(
    () =>
      isTaskIntent && routeSessionId
        ? createTaskComposerLaunch(routeSessionId, t('settings.scheduledTasks.chatDraft'))
        : null,
    [isTaskIntent, routeSessionId, t]
  )
  const [taskComposerLaunch, setTaskComposerLaunch] = useState<TaskComposerLaunch | null>(routeTaskComposerLaunch)
  const [selectingMissingAgent, setSelectingMissingAgent] = useState(false)
  const [replacingSessionWorkspace, setReplacingSessionWorkspace] = useState(false)
  const [missingAgentSelection, setMissingAgentSelection] = useState(false)
  const [pendingSessionDefaults, setPendingSessionDefaults] = useState<CreateAgentSessionDefaults | null>(null)
  const [agentCreateOpen, setAgentCreateOpen] = useState(false)
  const invalidateCache = useInvalidateCache()
  const closeConversationTabs = useCloseConversationTabs()
  const { setSessionWorkspace } = useUpdateSession()
  useEffect(() => {
    if (activeSessionId || agents.length > 0 || isAgentsLoading || isPreparedIntent || missingAgentSelection) {
      return
    }

    setMissingAgentSelection(true)
  }, [activeSessionId, agents.length, isAgentsLoading, isPreparedIntent, missingAgentSelection])
  const initialActiveSession = useMemo(
    () => (activeSessionId ? agentSessions.find((session) => session.id === activeSessionId) : undefined),
    [activeSessionId, agentSessions]
  )
  const {
    session: activeSession,
    isLoading: isActiveSessionLoading,
    error: activeSessionError,
    sessionSource: activeSessionSource,
    setActiveSession,
    selectSession,
    clearActiveSession,
    mutate: refreshActiveSession
  } = useActiveSession({
    activeSessionId,
    setActiveSessionId,
    initialSession: initialActiveSession
  })
  useEffect(() => {
    if (!forkReturnSessionId || !routeSessionId || activeSessionId !== routeSessionId) return
    let cancelled = false
    // Await the destination query: the pre-navigation check cannot cover concurrent deletion.
    void refreshActiveSession(() => dataApiService.get(`/agent-sessions/${routeSessionId}`), {
      revalidate: false
    }).then(
      () => {
        if (!cancelled) void navigate({ to: '/app/agents', search: { sessionId: routeSessionId }, replace: true })
      },
      (error) => {
        if (cancelled) return
        toast.error(
          isDataApiNotFoundError(error) ? t('agent_session_fork.source_not_found') : formatErrorMessage(error)
        )
        void navigate({ to: '/app/agents', search: { sessionId: forkReturnSessionId }, replace: true })
      }
    )
    return () => {
      cancelled = true
    }
  }, [activeSessionId, forkReturnSessionId, navigate, refreshActiveSession, routeSessionId, t])
  // Ref is visible to a NOT_FOUND effect that runs before this state commits. State retriggers
  // that effect when the local delete settles, so a last-item route can still recover.
  const pendingLocalPermanentDeleteIdRef = useRef<string | null>(null)
  const [pendingLocalPermanentDeleteId, setPendingLocalPermanentDeleteId] = useState<string | null>(null)
  const lastVisibleSessionRef = useRef<AgentSessionEntity | null>(null)
  const visibleSession =
    activeSession ??
    (isActiveSessionLoading && lastVisibleSessionRef.current?.id === activeSessionId
      ? lastVisibleSessionRef.current
      : null)
  const visibleAgentFromList = agents.find((agent) => agent.id === visibleSession?.agentId)
  const conversationBootstrap = useAgentConversationBootstrap({
    session: visibleSession ?? null,
    sessionLoading: isActiveSessionLoading,
    sessionSource: activeSessionSource,
    agentHint: visibleAgentFromList
  })
  const fileNavigationRequestRef = useRef<AgentFileNavigationRequest | null>(null)
  const [historyRecordsActive, setHistoryRecordsActive] = useState(false)
  const targetSessionId = activeSessionId ?? undefined
  const { locateMessageId, locateToEnd, requestLocate, clearLocate } = useConversationLocateRequest({
    navigationTabId: currentTabId ?? undefined,
    activeConversationId: targetSessionId,
    visibleConversationId: visibleSession?.id
  })

  const [depsRef] = useState<{ current: AgentPageActionDeps }>(() => ({
    current: {
      agentSessions,
      clearActiveSession,
      clearLocate,
      closeConversationTabs,
      fileNavigationRequestRef,
      invalidateCache,
      isCreatingEmptySessionRef,
      isWindowFrame,
      loadLatestSession,
      navigate,
      ownerFallbackRequestIdRef,
      pendingLocalPermanentDeleteIdRef,
      pendingSessionDefaults,
      replacingSessionWorkspace,
      requestComposerFocus,
      requestLocate,
      reuseOrCreateSession,
      routeAgentId,
      selectSession,
      sessionRevealRequestIdRef,
      setActiveSession,
      setAgentCreateOpen,
      setHistoryRecordsActive,
      setMissingAgentSelection,
      setPanePosition,
      setPendingLocalPermanentDeleteId,
      setPendingSessionDefaults,
      setReplacingSessionWorkspace,
      setSelectingMissingAgent,
      setSessionDisplayMode,
      setSessionPaneOpen,
      setSessionRevealRequest,
      setSessionWorkspace,
      setShellPaneOpen,
      t,
      visibleSession
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      agentSessions,
      clearActiveSession,
      clearLocate,
      closeConversationTabs,
      fileNavigationRequestRef,
      invalidateCache,
      isCreatingEmptySessionRef,
      isWindowFrame,
      loadLatestSession,
      navigate,
      ownerFallbackRequestIdRef,
      pendingLocalPermanentDeleteIdRef,
      pendingSessionDefaults,
      replacingSessionWorkspace,
      requestComposerFocus,
      requestLocate,
      reuseOrCreateSession,
      routeAgentId,
      selectSession,
      sessionRevealRequestIdRef,
      setActiveSession,
      setAgentCreateOpen,
      setHistoryRecordsActive,
      setMissingAgentSelection,
      setPanePosition,
      setPendingLocalPermanentDeleteId,
      setPendingSessionDefaults,
      setReplacingSessionWorkspace,
      setSelectingMissingAgent,
      setSessionDisplayMode,
      setSessionPaneOpen,
      setSessionRevealRequest,
      setSessionWorkspace,
      setShellPaneOpen,
      t,
      visibleSession
    }
  }, [
    depsRef,
    agentSessions,
    clearActiveSession,
    clearLocate,
    closeConversationTabs,
    invalidateCache,
    isWindowFrame,
    loadLatestSession,
    navigate,
    pendingSessionDefaults,
    replacingSessionWorkspace,
    requestComposerFocus,
    requestLocate,
    reuseOrCreateSession,
    routeAgentId,
    selectSession,
    setActiveSession,
    setPanePosition,
    setSessionDisplayMode,
    setSessionPaneOpen,
    setSessionWorkspace,
    setShellPaneOpen,
    t,
    visibleSession
  ])
  const [actions] = useState(() => createAgentPageActions(depsRef))
  const {
    activateEnvironmentSession,
    activateSession,
    clearSessionRevealRequestAfterPaint,
    closeHistoryRecords,
    createAndActivateEmptySession,
    handleActiveAgentDeleted,
    handleAgentConversationSelect,
    handleCreateSessionForAgent,
    handleFileNavigationRequestChange,
    handleHistoryActiveSessionChange,
    handleHistoryRecordsSessionSelect,
    handleHistorySessionSelect,
    handleMinimalSessionActivation,
    handleMissingAgentSelectionAgentChange,
    handleResourceSessionSelect,
    onLocalPermanentDeletePendingChange,
    openHistoryRecords,
    reenterAgentRoute,
    replaceSessionWorkspace,
    requestFileNavigation,
    resolveEmptySession,
    setActiveSessionAndClearTransient,
    setSessionListPosition,
    showMissingAgentSelection
  } = actions

  // The URL-bound session no longer exists: its by-id query settled with NOT_FOUND (deleted while
  // this tab was dormant, or a rotted deep link). Recovery is a plain replace-navigation back
  // through the entry interceptor, which resolves the next target — no in-page state surgery.
  useEffect(() => {
    if (isPreparedIntent || forkReturnSessionId) return
    if (!routeSessionId || activeSessionId !== routeSessionId) return
    if (activeSession || isActiveSessionLoading) return
    if (!isDataApiNotFoundError(activeSessionError)) return
    if (pendingLocalPermanentDeleteIdRef.current === routeSessionId) return
    reenterAgentRoute()
  }, [
    activeSession,
    activeSessionError,
    activeSessionId,
    forkReturnSessionId,
    isActiveSessionLoading,
    isPreparedIntent,
    pendingLocalPermanentDeleteId,
    reenterAgentRoute,
    routeSessionId
  ])

  // All non-dormant tabs mount at once (Activity keep-alive), so each agent tab runs its
  // own AgentPage.
  const revealActiveSessionInResourceList = useEffectEvent(() => {
    if (!activeSessionId) return
    const requestId = sessionRevealRequestIdRef.current + 1
    sessionRevealRequestIdRef.current = requestId
    setSessionRevealRequest({
      itemId: activeSessionId,
      requestId
    })
    clearSessionRevealRequestAfterPaint(requestId)
  })

  useEffect(() => {
    const unsubscribe = EventEmitter.on(EVENT_NAMES.REVEAL_ACTIVE_RESOURCE_LIST, (payload) => {
      const { source, tabId } = payload as ResourceListRevealPayload
      if (source !== 'agents' || tabId !== currentTabId) return
      revealActiveSessionInResourceList()
    })

    return unsubscribe
  }, [currentTabId])
  const visibleAgent = conversationBootstrap.resources.agent
  const localAgentIcon =
    visibleAgent?.type === 'local' || visibleAgent?.localRuntime
      ? localAgentTabIcon(visibleAgent.localRuntime?.presetId)
      : undefined
  const agentAvatar = localAgentIcon ? undefined : visibleAgent?.configuration?.avatar || undefined
  const agentGlyph = agentAvatar && (isEmoji(agentAvatar) || isCherryIpAvatar(agentAvatar)) ? agentAvatar : undefined
  // Label this tab with its agent avatar + session name so multiple Work tabs are distinguishable.
  const preserveTabVisuals = !!targetSessionId && visibleSession?.id !== targetSessionId

  useEffect(() => {
    if (locateMessageId || locateToEnd) closeHistoryRecords()
  }, [closeHistoryRecords, locateMessageId, locateToEnd])

  const [sessionPaneUserOpenIntentSeq, setSessionPaneUserOpenIntentSeq] = useState(0)

  useEffect(() => {
    if (!activeSession) return

    const signature = `${activeSession.id}:${activeSession.name}`
    if (lastRecordedRecentSessionRef.current === signature) return

    lastRecordedRecentSessionRef.current = signature
    recordGlobalSearchRecentEntry(createRecentSessionEntryFromSession(activeSession))
  }, [activeSession])

  useEffect(() => {
    if (activeSession) lastVisibleSessionRef.current = activeSession
  }, [activeSession])

  useEffect(() => {
    const generation = ++routeAgentActivationGenerationRef.current
    const enteredByPin = agentPinPending
    const activationResolved = Boolean(routeAgentId) && !routeSessionId

    if (enteredByPin || activationResolved) {
      closeHistoryRecords()
    }
    if (enteredByPin && currentTabRef.current) {
      const metadata = { ...currentTabRef.current.metadata }
      delete metadata.agentPinPending
      updateTab(currentTabRef.current.id, { metadata })
    }
    if (!routeAgentId || routeSessionId) return
    if (activeSessionId || isAgentsLoading || !routeAgentExists) return
    const pendingRequest = routeAgentSessionRequestRef.current
    const sessionPromise =
      pendingRequest?.agentId === routeAgentId ? pendingRequest.promise : resolveEmptySession(routeAgentId)
    routeAgentSessionRequestRef.current = { agentId: routeAgentId, promise: sessionPromise }

    void sessionPromise
      .then((session) => {
        if (generation !== routeAgentActivationGenerationRef.current) return
        activateSession(session, routeAgentId)
      })
      .catch((err) => {
        if (generation !== routeAgentActivationGenerationRef.current) return
        logger.error('Failed to create empty agent session', err as Error, { agentId: routeAgentId })
        toast.error(formatErrorMessageWithPrefix(err, t('agent.session.create.error.failed')))
      })
      .finally(() => {
        if (routeAgentSessionRequestRef.current?.promise === sessionPromise) {
          routeAgentSessionRequestRef.current = null
        }
      })

    return () => {
      if (generation === routeAgentActivationGenerationRef.current) {
        routeAgentActivationGenerationRef.current += 1
      }
    }
  }, [
    activeSessionId,
    activateSession,
    agentPinPending,
    closeHistoryRecords,
    currentTabId,
    isAgentsLoading,
    resolveEmptySession,
    routeAgentExists,
    routeAgentId,
    routeSessionId,
    t,
    updateTab
  ])

  const handleGlobalSearchSessionSelect = useEffectEvent((sessionId: string, messageId?: string) => {
    handleHistorySessionSelect(sessionId, messageId)
  })

  useEffect(() => {
    const unsubscribeSession = EventEmitter.on(EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION, (payload) => {
      const selection = payload as GlobalSearchAgentSessionSelectionPayload
      if (!selection.sessionId || !isGlobalSearchSelectionForTab(selection, currentTabId)) return

      handleGlobalSearchSessionSelect(selection.sessionId)
    })
    const unsubscribeMessage = EventEmitter.on(EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE, (payload) => {
      const selection = payload as GlobalSearchAgentSessionMessageSelectionPayload
      if (!selection.sessionId || !selection.messageId || !isGlobalSearchSelectionForTab(selection, currentTabId))
        return

      handleGlobalSearchSessionSelect(selection.sessionId, selection.messageId)
    })

    return () => {
      unsubscribeSession()
      unsubscribeMessage()
    }
  }, [currentTabId])

  const runFeedbackIntent = useEffectEvent(async (intentGuardCacheKey: string) => {
    closeHistoryRecords()
    clearLocate()
    setMissingAgentSelection(false)
    try {
      if (!routeSessionId || !routeFeedbackComposerLaunch) {
        throw new Error('Feedback intent is missing its prepared session')
      }
      try {
        await invalidateCache(['/agents', '/agent-sessions', `/agent-sessions/${routeSessionId}`])
      } catch (err) {
        logger.warn('Failed to refresh Agent cache for prepared feedback session', err as Error, {
          sessionId: routeSessionId
        })
      }
      setFeedbackComposerLaunch(routeFeedbackComposerLaunch)
    } catch (err) {
      setFeedbackComposerLaunch(null)
      logger.error('Failed to prepare Cherry Support feedback session', err as Error)
      toast.error(t('settings.about.feedback.agent_error'))
      showMissingAgentSelection()
    } finally {
      try {
        await navigate({
          to: '/app/agents',
          search: routeSessionId ? { sessionId: routeSessionId } : {},
          replace: true
        })
      } finally {
        cacheService.deleteCasual(intentGuardCacheKey)
      }
    }
  })

  useEffect(() => {
    if (!isFeedbackIntent || !currentTabId) return
    const intentGuardCacheKey = getFeedbackIntentGuardCacheKey(currentTabId)
    if (cacheService.hasCasual(intentGuardCacheKey)) return
    cacheService.setCasual(intentGuardCacheKey, true, FEEDBACK_INTENT_GUARD_TTL_MS)
    void runFeedbackIntent(intentGuardCacheKey)
  }, [currentTabId, isFeedbackIntent, routeSessionId])

  const runSkillIntent = useEffectEvent(async (intentGuardCacheKey: string) => {
    closeHistoryRecords()
    clearLocate()
    setMissingAgentSelection(false)
    try {
      if (!routeSessionId || !routeSkillId) throw new Error('Skill intent is missing its prepared session or Skill')
      const skillPath = resolveTemplate('/skills/:skillId', { skillId: routeSkillId }) as ConcreteApiPaths
      const [skill] = await Promise.all([
        dataApiService.get(skillPath) as Promise<InstalledSkill>,
        invalidateCache(['/agents', '/skills', '/agent-sessions', `/agent-sessions/${routeSessionId}`]).catch((err) => {
          logger.warn('Failed to refresh Agent cache for prepared Skill session', err as Error, {
            sessionId: routeSessionId,
            skillId: routeSkillId
          })
        })
      ])
      setSkillComposerLaunch(
        createSkillComposerLaunch(routeSessionId, skill, t('settings.skills.launchDraft', { name: skill.name }))
      )
    } catch (err) {
      setSkillComposerLaunch(null)
      logger.error('Failed to prepare Skill session', err as Error, {
        sessionId: routeSessionId,
        skillId: routeSkillId
      })
      toast.error(t('settings.skills.intentInvalid'))
    } finally {
      try {
        await navigate({
          to: '/app/agents',
          search: routeSessionId ? { sessionId: routeSessionId } : {},
          replace: true
        })
      } finally {
        cacheService.deleteCasual(intentGuardCacheKey)
      }
    }
  })

  useEffect(() => {
    if (!isSkillIntent || !currentTabId) return
    const intentGuardCacheKey = getSkillIntentGuardCacheKey(currentTabId)
    if (cacheService.hasCasual(intentGuardCacheKey)) return
    cacheService.setCasual(intentGuardCacheKey, true, SKILL_INTENT_GUARD_TTL_MS)
    void runSkillIntent(intentGuardCacheKey)
  }, [currentTabId, isSkillIntent, routeSessionId, routeSkillId])

  const runTaskIntent = useEffectEvent(async (intentGuardCacheKey: string) => {
    closeHistoryRecords()
    clearLocate()
    setMissingAgentSelection(false)
    try {
      if (routeSessionId) {
        await invalidateCache(['/agents', '/agent-sessions', `/agent-sessions/${routeSessionId}`]).catch((err) => {
          logger.warn('Failed to refresh Agent cache for prepared task session', err as Error, {
            sessionId: routeSessionId
          })
        })
      }
      setTaskComposerLaunch(routeTaskComposerLaunch)
      await navigate({
        to: '/app/agents',
        search: routeSessionId ? { sessionId: routeSessionId } : {},
        replace: true
      })
    } finally {
      cacheService.deleteCasual(intentGuardCacheKey)
    }
  })

  useEffect(() => {
    if (!isTaskIntent || !currentTabId) return
    const intentGuardCacheKey = getTaskIntentGuardCacheKey(currentTabId)
    if (cacheService.hasCasual(intentGuardCacheKey)) return
    cacheService.setCasual(intentGuardCacheKey, true, TASK_INTENT_GUARD_TTL_MS)
    void runTaskIntent(intentGuardCacheKey)
  }, [currentTabId, isTaskIntent, routeSessionId])

  const visibleSessionId = visibleSession?.id
  const feedbackLaunch = feedbackComposerLaunch ?? routeFeedbackComposerLaunch
  const visibleFeedbackComposerLaunch = feedbackLaunch?.sessionId === visibleSessionId ? feedbackLaunch : null
  const visibleSkillComposerLaunch = skillComposerLaunch?.sessionId === visibleSessionId ? skillComposerLaunch : null
  const taskLaunch = taskComposerLaunch ?? routeTaskComposerLaunch
  const visibleTaskComposerLaunch = taskLaunch?.sessionId === visibleSessionId ? taskLaunch : null
  const composerLaunchOptions = useMemo<AgentComposerLaunchOptions | undefined>(() => {
    const launch = visibleSkillComposerLaunch ?? visibleFeedbackComposerLaunch ?? visibleTaskComposerLaunch
    if (!launch) return undefined
    return {
      initialDraft: launch.initialDraft,
      queuedItemId: launch.queuedItemId,
      onQueued: (itemId) => {
        if (visibleSkillComposerLaunch) {
          setSkillComposerLaunch((current) =>
            current?.sessionId === launch.sessionId ? { ...current, queuedItemId: itemId } : current
          )
        } else if (visibleFeedbackComposerLaunch) {
          setFeedbackComposerLaunch((current) =>
            current?.sessionId === launch.sessionId ? { ...current, queuedItemId: itemId } : current
          )
        } else {
          setTaskComposerLaunch((current) =>
            current?.sessionId === launch.sessionId ? { ...current, queuedItemId: itemId } : current
          )
        }
      },
      onSent: () => {
        if (visibleSkillComposerLaunch) {
          setSkillComposerLaunch((current) => (current?.sessionId === launch.sessionId ? null : current))
        } else if (visibleFeedbackComposerLaunch) {
          setFeedbackComposerLaunch((current) => (current?.sessionId === launch.sessionId ? null : current))
        } else {
          setTaskComposerLaunch((current) => (current?.sessionId === launch.sessionId ? null : current))
        }
      }
    }
  }, [visibleFeedbackComposerLaunch, visibleSkillComposerLaunch, visibleTaskComposerLaunch])

  const handleLocateMessageHandled = clearLocate

  // Classic layout = entity rail + right session panel; modern layout = one left navigation panel (AgentSidePanel).
  const activeResourceAgentId = visibleSession?.agentId ?? null
  const [panelFilters] = usePreference('agent.session.panel_hidden_filters')
  const panelSessions = useMemo(
    () =>
      isClassicSessionLayout && sessionListPosition === 'right' && activeResourceAgentId
        ? agentSessions.filter((session) => session.agentId === activeResourceAgentId)
        : [],
    [activeResourceAgentId, agentSessions, isClassicSessionLayout, sessionListPosition]
  )
  const panelStatusIds = useMemo(
    () => (hasSessionStatusFilter(panelFilters) ? panelSessions.map((session) => session.id) : []),
    [panelFilters, panelSessions]
  )
  const panelStatuses = useAgentSessionStreamStatuses(panelStatusIds)
  const sessionResourcePaneCount: ResourcePaneCountButtonProps | undefined =
    isClassicSessionLayout && sessionListPosition === 'right' && activeResourceAgentId
      ? {
          label: t('agent.session.list.title'),
          count: filterSessionList(panelSessions, panelFilters, panelStatuses).length
        }
      : undefined
  const pane =
    isClassicSessionLayout && sessionListPosition === 'right' ? (
      <AgentResourceList
        activeAgentId={activeResourceAgentId}
        activeSessionId={visibleSession?.id ?? null}
        dataEnabled={shellPaneOpen}
        agentSessionsSource={agentSessionsSource}
        onAddAgent={() => {
          setAgentCreateOpen(true)
        }}
        historyRecordsActive={historyRecordsActive}
        onOpenHistoryRecords={isWindowFrame ? undefined : openHistoryRecords}
        onSelectSession={handleResourceSessionSelect}
        onSelectedAgentClick={() => {
          closeHistoryRecords()
          if (!sessionPaneOpen) setSessionPaneUserOpenIntentSeq((seq) => seq + 1)
          setSessionPaneOpen(!sessionPaneOpen)
        }}
        onCreateSession={resolveEmptySession}
        onShowMissingAgentSelection={showMissingAgentSelection}
        onActiveAgentDeleted={handleActiveAgentDeleted}
      />
    ) : (
      <AgentSidePanel
        activeSessionId={activeSessionId}
        dataEnabled={shellPaneOpen}
        agentSessionsSource={agentSessionsSource}
        onActiveAgentDeleted={handleActiveAgentDeleted}
        onAddAgent={() => {
          setAgentCreateOpen(true)
        }}
        historyRecordsActive={historyRecordsActive}
        revealRequest={sessionRevealRequest}
        onOpenHistoryRecords={isWindowFrame ? undefined : openHistoryRecords}
        onCreateSession={createAndActivateEmptySession}
        onCreateSessionForAgent={handleCreateSessionForAgent}
        onActivateMinimalSession={handleMinimalSessionActivation}
        onShowMissingAgentSelection={showMissingAgentSelection}
        onSetPanePosition={isWindowFrame || minimalMode ? undefined : setSessionListPosition}
        panePosition="left"
        onLocalPermanentDeletePendingChange={onLocalPermanentDeletePendingChange}
        setActiveSessionId={setActiveSessionAndClearTransient}
      />
    )
  // In classic layout the session list moves into AgentChat's stable right-pane capability catalog.
  // The config stays mounted while AgentChat swaps its conversation and center-surface content.
  const resourcePane: ResourcePaneConfig | null =
    isClassicSessionLayout && sessionListPosition === 'right'
      ? {
          label: t('agent.session.list.title'),
          node: (
            <Sessions
              agentSessionsSource={agentSessionsSource}
              dataEnabled={sessionPaneOpen}
              presentation="right-panel"
              activeSessionId={activeSessionId}
              agentIdFilter={activeResourceAgentId}
              onActiveAgentDeleted={handleActiveAgentDeleted}
              revealRequest={sessionRevealRequest}
              onCreateSession={createAndActivateEmptySession}
              onShowMissingAgentSelection={showMissingAgentSelection}
              onSetPanePosition={setSessionListPosition}
              panePosition="right"
              onLocalPermanentDeletePendingChange={onLocalPermanentDeletePendingChange}
              setActiveSessionId={setActiveSessionAndClearTransient}
            />
          )
        }
      : null
  const historyRecordsCenter = historyRecordsActive
    ? {
        className: 'relative bg-transparent',
        hideLeftPane: true,
        content: (
          <HistoryRecordsView
            mode="agent"
            open={historyRecordsActive && !isWindowFrame}
            activeRecordId={activeSessionId}
            onClose={closeHistoryRecords}
            onRecordSelect={handleHistoryRecordsSessionSelect}
            onActiveRecordChange={handleHistoryActiveSessionChange}
            onLocalPermanentDeletePendingChange={onLocalPermanentDeletePendingChange}
            toolbarLeading={<ConversationBackButton onClick={closeHistoryRecords} />}
          />
        )
      }
    : null

  return (
    <>
      <AgentTabRuntime
        title={visibleSession?.name?.trim() || visibleAgent?.name?.trim() || getDefaultRouteTitle('/app/agents')}
        emoji={agentGlyph}
        icon={localAgentIcon ?? (visibleAgent?.avatarSrc || (agentGlyph ? undefined : agentAvatar))}
        preserveVisuals={preserveTabVisuals}
        activeSessionId={activeSession?.id}
        activeSessionSource={activeSessionSource}
        onToggleSidebar={toggleShellPane}
      />
      <Container>
        <div className="flex min-w-0 flex-1 shrink flex-row overflow-hidden">
          <AgentChat
            centerSurface={historyRecordsCenter}
            conversationBootstrap={conversationBootstrap}
            pane={pane}
            paneOpen={shellPaneOpen}
            panePosition="left"
            onPaneCollapse={() => setShellPaneOpenManually(false)}
            onPaneAutoCollapseChange={handlePaneAutoCollapseChange}
            onFileNavigationRequestChange={handleFileNavigationRequestChange}
            requestFileNavigation={requestFileNavigation}
            paneManualToggle={paneManualToggle}
            showResourceListControls={!minimalMode || isWindowFrame}
            sidebarOpen={shellPaneOpen}
            onSidebarToggle={toggleShellPane}
            missingAgentSelection={missingAgentSelection && !visibleSession}
            onCreateEmptySession={createAndActivateEmptySession}
            onMissingAgentSelectionAgentChange={handleMissingAgentSelectionAgentChange}
            onSessionWorkspaceChange={replaceSessionWorkspace}
            onEnvironmentSessionUpdated={activateEnvironmentSession}
            onVisibleAgentChange={persistLastUsedAgentId}
            locateMessageId={locateMessageId}
            locateToEnd={locateToEnd}
            onLocateMessageHandled={handleLocateMessageHandled}
            selectingMissingAgent={selectingMissingAgent}
            replacingSessionWorkspace={replacingSessionWorkspace}
            resourcePane={resourcePane}
            resourcePaneCount={sessionResourcePaneCount}
            resourcePaneRevealRequest={sessionRevealRequest}
            sessionPaneOpen={isClassicSessionLayout ? sessionPaneOpen : undefined}
            onSessionPaneOpenChange={isClassicSessionLayout ? setSessionPaneOpen : undefined}
            sessionPaneUserOpenIntentSeq={sessionPaneUserOpenIntentSeq}
            composerLaunchOptions={composerLaunchOptions}
          />
        </div>
        <AgentCreateDialog
          open={agentCreateOpen}
          onOpenChange={setAgentCreateOpen}
          onStartConversation={handleAgentConversationSelect}
        />
      </Container>
    </>
  )
}

const Container = ({ children, className }: PropsWithChildren<{ className?: string }>) => {
  return (
    <div
      data-ui="agent.view"
      id="agent-page"
      className={cn('relative flex flex-1 flex-col overflow-hidden', className)}>
      {children}
    </div>
  )
}

export default AgentPage
