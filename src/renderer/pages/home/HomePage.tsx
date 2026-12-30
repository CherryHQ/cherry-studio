import { getRouteApi, useNavigate } from '@tanstack/react-router'
import type { TFunction } from 'i18next'
import type { Dispatch, FC, HTMLAttributes, RefObject, SetStateAction } from 'react'
import { use, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { cacheService } from '@data/CacheService'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import type { ResourcePaneConfig, ResourcePaneCountButtonProps } from '@renderer/components/chat/panes/Shell'
import { AssistantResourceList } from '@renderer/components/chat/resourceList/AssistantResourceList'
import type { ResourceListRevealRequest } from '@renderer/components/chat/resourceList/base'
import { ConversationBackButton } from '@renderer/components/chat/shell/ConversationBackButton'
import type { ChatPanePosition } from '@renderer/components/chat/shell/paneLayout'
import {
  createRecentTopicEntryFromTopic,
  recordGlobalSearchRecentEntry
} from '@renderer/components/GlobalSearch/globalSearchGroups'
import {
  type GlobalSearchTopicMessageSelectionPayload,
  type GlobalSearchTopicSelectionPayload,
  isGlobalSearchSelectionForTab
} from '@renderer/components/GlobalSearch/globalSearchSelectionEvents'
import HistoryRecordsView from '@renderer/components/history/HistoryRecordsView'
import { ConversationResourceView } from '@renderer/components/resourceCatalog/conversation'
import { usePersistCache } from '@renderer/data/hooks/useCache'
import { useCommandHandler } from '@renderer/hooks/command'
import { useAssistantTopicsSource } from '@renderer/hooks/resourceViewSources'
import { useCurrentTabId, useIsActiveTab } from '@renderer/hooks/tab'
import { useAssistants } from '@renderer/hooks/useAssistant'
import { toCreateAssistantDtoFromCatalogPreset } from '@renderer/hooks/useAssistantCatalogPresets'
import { useClassicLayoutRightPaneOpen } from '@renderer/hooks/useClassicLayoutRightPaneOpen'
import { useComposerFocusRequest } from '@renderer/hooks/useComposerFocusRequest'
import { useConversationCenterSurface } from '@renderer/hooks/useConversationCenterSurface'
import { useConversationLocateRequest } from '@renderer/hooks/useConversationLocateRequest'
import { useConversationShellPaneState } from '@renderer/hooks/useConversationShellPaneState'
import { MinimalModeContext } from '@renderer/hooks/useMinimalMode'
import { useModelById } from '@renderer/hooks/useModel'
import { mapApiTopicToRendererTopic, useActiveTopic, useTopicMutations } from '@renderer/hooks/useTopic'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import type { ResourceListRevealPayload } from '@renderer/services/resourceListRevealEvents'
import { toast } from '@renderer/services/toast'
import type { AppRouter } from '@renderer/types/router'
import type { Topic } from '@renderer/types/topic'
import { getTopicAssistantDisplayGroupId } from '@renderer/utils/chat/topicsHelpers'
import { formatErrorMessageWithPrefix } from '@renderer/utils/error'
import { getDefaultRouteTitle } from '@renderer/utils/routeTitle'
import { cn } from '@renderer/utils/style'
import { isDataApiNotFoundError } from '@shared/data/api/errors'

import Chat from './Chat'
import {
  AssistantConversationPickerDialog,
  type AssistantConversationSelection
} from './components/AssistantConversationPickerDialog'
import { HomeTabRuntime } from './components/HomeTabRuntime'
import { TopicRightPane } from './components/TopicRightPane'
import { Topics } from './Tabs/components/topics'
import HomeTabs from './Tabs/HomeTabs'
import type { AddNewTopicPayload } from './types'

const logger = loggerService.withContext('HomePage')
const chatRouteApi = getRouteApi('/app/chat')
const LAST_USED_ASSISTANT_CACHE_KEY = 'ui.chat.last_used_assistant_id'
type AssistantConversationResourceKind = 'assistant'
const ASSISTANT_CONVERSATION_RESOURCE_KINDS = [
  'assistant'
] as const satisfies readonly AssistantConversationResourceKind[]

type NewTopicAssistantSelectionSource = 'explicit' | 'route' | 'last-used' | 'first-assistant' | 'runtime-fallback'
type ResolvedNewTopicAssistantSelection = { assistantId?: string; source: NewTopicAssistantSelectionSource }

type NewTopicAssistantTargetOptions = {
  excludedAssistantIds?: readonly string[]
}

interface HomePageDeps {
  activeTopicId: string | null
  addAssistant: ReturnType<typeof useAssistants>['addAssistant']
  allTopics: ReturnType<typeof useAssistantTopicsSource>['topics']
  assistantIdSet: ReadonlySet<string>
  assistants: ReturnType<typeof useAssistants>['assistants']
  clearActiveTopic?: () => void
  clearLocate?: () => void
  closeSurface?: () => void
  createTopic: ReturnType<typeof useTopicMutations>['createTopic']
  isWindowFrame: boolean
  lastUsedAssistantId: string | null | undefined
  loadLatestTopic: ReturnType<typeof useAssistantTopicsSource>['loadLatestTopic']
  navigate: ReturnType<typeof useNavigate>
  ownerFallbackRequestIdRef: RefObject<number>
  pendingLocalPermanentDeleteIdRef: RefObject<string | null>
  refreshTopics: ReturnType<typeof useTopicMutations>['refreshTopics']
  rendererTopics: readonly Topic[]
  requestComposerFocus?: (topicId: string) => void
  requestLocate?: (topicId: string, messageId: string) => void
  reuseOrCreateTopic: ReturnType<typeof useAssistantTopicsSource>['reuseOrCreateTopic']
  routeAssistantId: string | undefined
  routeTopicId: string | undefined
  setActiveTopic?: (topic: Topic) => void
  setActiveTopicIdState: Dispatch<SetStateAction<string | null>>
  setAssistantPickerOpen: Dispatch<SetStateAction<boolean>>
  setLastUsedAssistantId: (value: string | null) => void
  setPanePosition: (value: ChatPanePosition) => void | Promise<void>
  setPendingLocalPermanentDeleteId: Dispatch<SetStateAction<string | null>>
  setShellPaneOpen: (open: boolean) => void
  setTopicDisplayMode: (mode: 'assistant' | 'time') => void | Promise<void>
  setTopicPaneOpen: (open: boolean, options?: { force?: boolean }) => void
  setTopicRevealRequest: Dispatch<SetStateAction<ResourceListRevealRequest | undefined>>
  t: TFunction
  toggleHistoryRecords?: () => void
  toggleResource?: (kind: AssistantConversationResourceKind) => void
  topicRevealRequestIdRef: RefObject<number>
  validLastUsedAssistantId: string | undefined
  visibleAssistantId: string | undefined
  visibleTopic: Topic | undefined
}

function createHomePageActions(depsRef: { current: HomePageDeps }) {
  // Guards the classic-layout topic-create paths against re-entry: a rapid double-click would
  // otherwise read the same pre-refresh topic list twice and stack duplicate blank topics.
  let isCreatingTopic = false

  const resolveNewTopicAssistantTarget = (
    explicitAssistantId?: string | null,
    options: NewTopicAssistantTargetOptions = {}
  ): ResolvedNewTopicAssistantSelection => {
    const { assistantIdSet, assistants, routeAssistantId, validLastUsedAssistantId } = depsRef.current
    const excludedAssistantIds = new Set(options.excludedAssistantIds ?? [])
    const isAvailableAssistantId = (assistantId: string | null | undefined): assistantId is string =>
      !!assistantId && assistantIdSet.has(assistantId) && !excludedAssistantIds.has(assistantId)

    if (explicitAssistantId === null) {
      return { source: 'explicit' }
    }
    if (isAvailableAssistantId(explicitAssistantId)) {
      return { assistantId: explicitAssistantId, source: 'explicit' }
    }
    // A sidebar `?assistantId=` entry whose assistant has no topics yet creates for that exact
    // assistant, not whatever was last focused (mirrors AgentPage's `preferredAgentId`).
    if (isAvailableAssistantId(routeAssistantId)) {
      return { assistantId: routeAssistantId, source: 'route' }
    }
    if (isAvailableAssistantId(validLastUsedAssistantId)) {
      return { assistantId: validLastUsedAssistantId, source: 'last-used' }
    }
    const fallbackAssistantId = assistants.find((assistant) => !excludedAssistantIds.has(assistant.id))?.id
    if (fallbackAssistantId) {
      return { assistantId: fallbackAssistantId, source: 'first-assistant' }
    }
    return { source: 'runtime-fallback' }
  }

  // Page-initiated selection writes the tab URL — the conversation's sole identity channel —
  // and mirrors into state immediately so the UI doesn't wait a router round trip. Route-driven
  // changes (entry interceptor, recovery) flow back through the sync effect below. Clearing
  // (`null`) never navigates: the next selection or the recovery path owns the URL then.
  const setActiveTopicId = (id: string | null) => {
    const { navigate, ownerFallbackRequestIdRef, setActiveTopicIdState } = depsRef.current
    ownerFallbackRequestIdRef.current += 1
    setActiveTopicIdState(id)
    if (id) {
      void navigate({ to: '/app/chat', search: { topicId: id }, replace: true })
    }
  }

  const reenterChatRoute = () => {
    const { activeTopicId, clearActiveTopic, navigate, routeTopicId } = depsRef.current
    const staleTopicId = activeTopicId ?? routeTopicId
    if (staleTopicId) {
      cacheService.setPersist('ui.chat.last_used_topic_id', (current) => (current === staleTopicId ? null : current))
    }
    clearActiveTopic?.()
    void navigate({ to: '/app/chat', search: {}, replace: true })
  }

  const onLocalPermanentDeletePendingChange = (id: string | null) => {
    const { pendingLocalPermanentDeleteIdRef, setPendingLocalPermanentDeleteId } = depsRef.current
    pendingLocalPermanentDeleteIdRef.current = id
    setPendingLocalPermanentDeleteId(id)
  }

  const toggleAssistantResourceView = () => depsRef.current.toggleResource?.('assistant')

  const clearTopicRevealRequestAfterPaint = (requestId: number) => {
    const clear = () => {
      depsRef.current.setTopicRevealRequest((current) => (current?.requestId === requestId ? undefined : current))
    }

    if (window.requestAnimationFrame) {
      window.requestAnimationFrame(clear)
      return
    }

    window.setTimeout(clear, 0)
  }

  const setActiveTopicAndCloseResourceView = (topic: Topic) => {
    const { clearLocate, closeSurface, setActiveTopic } = depsRef.current
    closeSurface?.()
    clearLocate?.()
    setActiveTopic?.(topic)
    return true
  }

  const openProfileTopic = (topicId: string) => {
    const { clearLocate, closeSurface, rendererTopics } = depsRef.current
    const topic = rendererTopics.find((item) => item.id === topicId)
    if (topic) {
      setActiveTopicAndCloseResourceView(topic)
    } else {
      closeSurface?.()
      clearLocate?.()
      setActiveTopicId(topicId)
    }
  }

  const clearActiveTopicAndCloseResourceView = () => {
    depsRef.current.closeSurface?.()
    reenterChatRoute()
  }

  const activateCreatedTopic = (topic: Topic) => {
    setActiveTopicAndCloseResourceView(topic)
    depsRef.current.requestComposerFocus?.(topic.id)
  }

  const resolveAssistantIdForSelection = async (selection: AssistantConversationSelection) => {
    if (selection.type === 'assistant') return selection.assistantId

    const { addAssistant, assistants } = depsRef.current
    // Reuse an assistant already created from this preset (matched by name, the only persistent
    // link we have) instead of creating a duplicate every time the preset is picked.
    const presetName = selection.preset.name.trim()
    const existing = assistants.find((assistant) => assistant.name === presetName)
    if (existing) return existing.id

    return (await addAssistant(toCreateAssistantDtoFromCatalogPreset(selection.preset))).id
  }

  const handleAssistantConversationSelect = async (selection: AssistantConversationSelection) => {
    if (isCreatingTopic) return
    isCreatingTopic = true
    const { refreshTopics, reuseOrCreateTopic, setAssistantPickerOpen, t } = depsRef.current
    // Close the picker first so the topic/assistant data churn below doesn't refresh the dialog
    // while it's still visible (which reads as a black/white flash + the dialog reopening).
    setAssistantPickerOpen(false)
    try {
      const assistantId = await resolveAssistantIdForSelection(selection)

      const result = await reuseOrCreateTopic(assistantId)
      const rendererTopic = mapApiTopicToRendererTopic(result.topic)

      activateCreatedTopic(rendererTopic)
      if (result.created) {
        void refreshTopics().catch((err) => {
          logger.warn('Failed to refresh topics after assistant picker topic create', err as Error)
        })
      }
    } catch (err) {
      logger.error('Failed to create assistant conversation from classic-layout picker', err as Error)
      toast.error(formatErrorMessageWithPrefix(err, t('common.error')))
    } finally {
      isCreatingTopic = false
    }
  }

  const resolveEmptyTopic = async (
    payload?: AddNewTopicPayload,
    options?: NewTopicAssistantTargetOptions
  ): Promise<Topic> => {
    const { createTopic, refreshTopics, reuseOrCreateTopic } = depsRef.current
    const selection = resolveNewTopicAssistantTarget(payload?.assistantId, options)
    const reuseTargetAssistantId = selection.assistantId ?? (payload?.assistantId === null ? null : undefined)
    const result =
      reuseTargetAssistantId === undefined
        ? {
            topic: await createTopic({
              ...(selection.assistantId ? { assistantId: selection.assistantId } : {})
            }),
            created: true
          }
        : await reuseOrCreateTopic(reuseTargetAssistantId)

    if (result.created) {
      void refreshTopics().catch((err) => {
        logger.warn('Failed to refresh topics after composer topic create', err as Error)
      })
    }
    return mapApiTopicToRendererTopic(result.topic)
  }

  const createAndActivateEmptyTopic = async (
    payload?: AddNewTopicPayload,
    options?: NewTopicAssistantTargetOptions
  ): Promise<Topic | null> => {
    if (isCreatingTopic) return null
    isCreatingTopic = true
    try {
      const topic = await resolveEmptyTopic(payload, options)
      activateCreatedTopic(topic)
      return topic
    } catch (err) {
      logger.error('Failed to create empty topic', err as Error)
      toast.error(formatErrorMessageWithPrefix(err, depsRef.current.t('common.error')))
      return null
    } finally {
      isCreatingTopic = false
    }
  }

  const cycleTopic = (step: 1 | -1) => {
    const { activeTopicId, rendererTopics, visibleAssistantId } = depsRef.current
    // Cycle the renderer topics the list actually shows: the visible assistant's topics, or
    // only unlinked topics when no assistant is visible (matches `matchesAssistantFilter`).
    const scopedTopics = visibleAssistantId
      ? rendererTopics.filter((topic) => topic.assistantId === visibleAssistantId)
      : rendererTopics.filter((topic) => !topic.assistantId)
    if (scopedTopics.length === 0) return
    const currentIndex = scopedTopics.findIndex((topic) => topic.id === activeTopicId)
    const nextIndex = currentIndex === -1 ? 0 : (currentIndex + step + scopedTopics.length) % scopedTopics.length
    const nextTopic = scopedTopics[nextIndex]
    if (nextTopic.id !== activeTopicId) setActiveTopicAndCloseResourceView(nextTopic)
  }

  const cycleAssistant = (step: 1 | -1) => {
    const { assistants, visibleAssistantId } = depsRef.current
    if (assistants.length === 0) return
    const currentIndex = assistants.findIndex((assistant) => assistant.id === visibleAssistantId)
    const nextIndex = currentIndex === -1 ? 0 : (currentIndex + step + assistants.length) % assistants.length
    const nextAssistant = assistants[nextIndex]
    if (nextAssistant.id === visibleAssistantId) return
    void handleAssistantConversationSelect({ type: 'assistant', assistantId: nextAssistant.id })
  }

  const handleCreateEmptyTopic = async (payload?: AddNewTopicPayload) => {
    await createAndActivateEmptyTopic(payload)
  }

  const handleCreateEmptyTopicForAssistant = (assistantId: string | null) => resolveEmptyTopic({ assistantId })

  // After deleting the active assistant, settle on the latest remaining topic or the empty route.
  const handleActiveAssistantDeleted = async (deletedAssistantId: string) => {
    const { lastUsedAssistantId, loadLatestTopic, ownerFallbackRequestIdRef, setLastUsedAssistantId, t } =
      depsRef.current
    const requestId = ++ownerFallbackRequestIdRef.current
    if (lastUsedAssistantId === deletedAssistantId) {
      setLastUsedAssistantId(null)
    }
    try {
      const nextTopic = await loadLatestTopic()
      if (requestId !== ownerFallbackRequestIdRef.current) return
      if (nextTopic) {
        setActiveTopicAndCloseResourceView(mapApiTopicToRendererTopic(nextTopic))
        return
      }
      reenterChatRoute()
    } catch (err) {
      if (requestId !== ownerFallbackRequestIdRef.current) return
      logger.error('Failed to settle chat after deleting active assistant', err as Error, { deletedAssistantId })
      toast.error(formatErrorMessageWithPrefix(err, t('common.error')))
      reenterChatRoute()
    }
  }

  // "去对话" from the assistant library (after adding a preset): create/open a real empty topic
  // with that assistant selected.
  const handleOpenAssistantChatFromLibrary = (assistantId: string) => {
    void createAndActivateEmptyTopic({ assistantId })
  }

  const handleHistoryTopicSelect = (topic: Topic, messageId?: string) => {
    const { closeSurface, requestLocate, setShellPaneOpen, setTopicRevealRequest, topicRevealRequestIdRef } =
      depsRef.current
    closeSurface?.()
    if (!setActiveTopicAndCloseResourceView(topic)) return
    setShellPaneOpen(true)
    if (messageId) requestLocate?.(topic.id, messageId)
    topicRevealRequestIdRef.current += 1
    setTopicRevealRequest({
      clearFilters: true,
      clearQuery: true,
      itemId: topic.id,
      requestId: topicRevealRequestIdRef.current
    })
  }

  const closeHistoryRecords = () => {
    depsRef.current.closeSurface?.()
  }

  const openHistoryRecords = () => {
    depsRef.current.toggleHistoryRecords?.()
  }

  const handleHistoryRecordsTopicSelect = (topic: Topic) => {
    closeHistoryRecords()
    handleHistoryTopicSelect(topic)
  }

  const handleHistoryActiveTopicChange = (topic: Topic | null) => {
    const { clearLocate, setActiveTopic } = depsRef.current
    clearLocate?.()
    if (topic) setActiveTopic?.(topic)
    else reenterChatRoute()
  }

  const setTopicListPosition = async (position: ChatPanePosition) => {
    const {
      allTopics,
      isWindowFrame,
      setPanePosition,
      setShellPaneOpen,
      setTopicDisplayMode,
      setTopicPaneOpen,
      visibleTopic
    } = depsRef.current
    await setTopicDisplayMode('assistant')
    if (position === 'left') {
      const activeAssistantGroupId = visibleTopic ? getTopicAssistantDisplayGroupId(visibleTopic) : undefined
      const collapsedAssistantGroupIds = Array.from(
        new Set(allTopics.map(getTopicAssistantDisplayGroupId).filter((groupId) => groupId !== activeAssistantGroupId))
      )
      if (isWindowFrame) {
        cacheService.set('ui.window.chat.topic.expansion.assistant', collapsedAssistantGroupIds)
      } else {
        cacheService.setPersist('ui.topic.expansion.assistant', collapsedAssistantGroupIds)
      }
    }
    await setPanePosition(position)
    setTopicPaneOpen(position === 'right', { force: true })
    setShellPaneOpen(true)
  }

  return {
    setActiveTopicId,
    reenterChatRoute,
    onLocalPermanentDeletePendingChange,
    toggleAssistantResourceView,
    clearTopicRevealRequestAfterPaint,
    setActiveTopicAndCloseResourceView,
    openProfileTopic,
    clearActiveTopicAndCloseResourceView,
    handleAssistantConversationSelect,
    cycleTopic,
    cycleAssistant,
    handleCreateEmptyTopic,
    handleCreateEmptyTopicForAssistant,
    handleActiveAssistantDeleted,
    handleOpenAssistantChatFromLibrary,
    handleHistoryTopicSelect,
    closeHistoryRecords,
    openHistoryRecords,
    handleHistoryRecordsTopicSelect,
    handleHistoryActiveTopicChange,
    setTopicListPosition
  }
}

const HomePage: FC = () => {
  const minimalContext = use(MinimalModeContext)
  const { t } = useTranslation()
  const [topicRevealRequest, setTopicRevealRequest] = useState<ResourceListRevealRequest>()
  const topicRevealRequestIdRef = useRef(0)
  const ownerFallbackRequestIdRef = useRef(0)
  const [lastUsedAssistantId, setLastUsedAssistantId] = usePersistCache(LAST_USED_ASSISTANT_CACHE_KEY)
  const lastRecordedRecentTopicRef = useRef<string | undefined>(undefined)
  const [showSidebar, setShowSidebar] = usePreference('topic.tab.show')
  const [topicDisplayMode, setTopicDisplayMode] = usePreference('topic.tab.display_mode')
  const [panePosition, setPanePosition] = usePreference('topic.tab.position')
  const isClassicTopicLayout = topicDisplayMode === 'assistant'
  const [assistantPickerOpen, setAssistantPickerOpen] = useState(false)

  const routeSearch = chatRouteApi.useSearch<AppRouter>()
  const navigate = useNavigate()
  const routeTopicId = routeSearch.topicId
  const routeAssistantId = routeSearch.assistantId
  const {
    isWindowFrame,
    shellPaneOpen,
    paneManualToggle,
    setShellPaneOpen,
    setShellPaneOpenManually,
    toggleShellPane,
    handlePaneAutoCollapseChange
  } = useConversationShellPaneState({
    persistedPaneOpen: showSidebar,
    setPersistedPaneOpen: setShowSidebar
  })
  const topicListPosition: ChatPanePosition =
    !isWindowFrame && isClassicTopicLayout && panePosition === 'right' ? 'right' : 'left'
  const [topicPaneOpen, setTopicPaneOpen] = useClassicLayoutRightPaneOpen('chat', {
    enabled: isClassicTopicLayout,
    defaultOpen: !isWindowFrame && panePosition === 'right'
  })
  // Shared full-topics list source plus exact latest/reusable lookups.
  const assistantTopicsSource = useAssistantTopicsSource()
  const { topics: allTopics, rendererTopics, loadLatestTopic, reuseOrCreateTopic } = assistantTopicsSource

  const { createTopic, refreshTopics } = useTopicMutations()
  const {
    assistants,
    hasLoaded: hasAssistantsLoaded,
    isLoading: isAssistantsLoading,
    isRefreshing: isAssistantsRefreshing,
    addAssistant
  } = useAssistants()
  const assistantIdSet = useMemo(() => new Set(assistants.map((assistant) => assistant.id)), [assistants])
  const validLastUsedAssistantId =
    lastUsedAssistantId && assistantIdSet.has(lastUsedAssistantId) ? lastUsedAssistantId : undefined
  const isAssistantListResolved = hasAssistantsLoaded && !isAssistantsLoading && !isAssistantsRefreshing
  const routeActiveTopicId = routeTopicId ?? null
  const [activeTopicId, setActiveTopicIdState] = useState<string | null>(() => routeActiveTopicId)
  const pendingLocalPermanentDeleteIdRef = useRef<string | null>(null)
  const [pendingLocalPermanentDeleteId, setPendingLocalPermanentDeleteId] = useState<string | null>(null)

  const [depsRef] = useState<{ current: HomePageDeps }>(() => ({
    current: {
      activeTopicId,
      addAssistant,
      allTopics,
      assistantIdSet,
      assistants,
      createTopic,
      isWindowFrame,
      lastUsedAssistantId,
      loadLatestTopic,
      navigate,
      ownerFallbackRequestIdRef,
      pendingLocalPermanentDeleteIdRef,
      refreshTopics,
      rendererTopics,
      reuseOrCreateTopic,
      routeAssistantId,
      routeTopicId,
      setActiveTopicIdState,
      setAssistantPickerOpen,
      setLastUsedAssistantId,
      setPanePosition,
      setPendingLocalPermanentDeleteId,
      setShellPaneOpen,
      setTopicDisplayMode,
      setTopicPaneOpen,
      setTopicRevealRequest,
      t,
      topicRevealRequestIdRef,
      validLastUsedAssistantId,
      visibleAssistantId: undefined,
      visibleTopic: undefined
    }
  }))
  const [actions] = useState(() => createHomePageActions(depsRef))

  useLayoutEffect(() => {
    ownerFallbackRequestIdRef.current += 1
    setActiveTopicIdState(routeActiveTopicId)
    return () => {
      ownerFallbackRequestIdRef.current += 1
    }
  }, [routeActiveTopicId])

  const {
    activeTopic,
    setActiveTopic,
    clearActiveTopic,
    isLoading: isActiveTopicLoading,
    error: activeTopicError,
    topicSource: activeTopicSource
  } = useActiveTopic({
    activeTopicId,
    setActiveTopicId: actions.setActiveTopicId
  })
  // The URL-bound topic no longer exists: its by-id query settled with NOT_FOUND (deleted while
  // this tab was dormant, or a rotted deep link). Recovery is a plain replace-navigation back
  // through the entry interceptor, which resolves the next target — no in-page state surgery.
  useEffect(() => {
    if (!routeTopicId || activeTopicId !== routeTopicId) return
    if (activeTopic || isActiveTopicLoading) return
    if (!isDataApiNotFoundError(activeTopicError)) return
    if (pendingLocalPermanentDeleteIdRef.current === routeTopicId) return
    actions.reenterChatRoute()
  }, [
    actions,
    activeTopic,
    activeTopicError,
    activeTopicId,
    isActiveTopicLoading,
    pendingLocalPermanentDeleteId,
    routeTopicId
  ])
  const lastVisibleTopicRef = useRef<Topic | undefined>(undefined)
  const visibleTopic =
    activeTopic ??
    (isActiveTopicLoading && lastVisibleTopicRef.current?.id === activeTopicId
      ? lastVisibleTopicRef.current
      : undefined)
  const requestComposerFocus = useComposerFocusRequest(visibleTopic?.id)
  const resourceConversationKey = useMemo(() => {
    if (visibleTopic?.id) return `topic:${visibleTopic.id}`
    return 'empty'
  }, [visibleTopic?.id])
  const conversationResourcesEnabled = !isWindowFrame
  const {
    activeResourceKind,
    closeSurface,
    historyActive: historyRecordsActive,
    toggleHistory: toggleHistoryRecords,
    toggleResource
  } = useConversationCenterSurface<AssistantConversationResourceKind>({
    conversationKey: resourceConversationKey,
    disabled: !conversationResourcesEnabled,
    resourceKinds: ASSISTANT_CONVERSATION_RESOURCE_KINDS
  })
  const manageAssistantsActive = activeResourceKind === 'assistant'
  const onManageAssistants = conversationResourcesEnabled ? actions.toggleAssistantResourceView : undefined

  useEffect(() => {
    if (!isAssistantListResolved || !lastUsedAssistantId || assistantIdSet.has(lastUsedAssistantId)) return
    setLastUsedAssistantId(null)
  }, [assistantIdSet, isAssistantListResolved, lastUsedAssistantId, setLastUsedAssistantId])

  useEffect(() => {
    const assistantId = activeTopic?.assistantId
    if (assistantId) {
      setLastUsedAssistantId(assistantId)
    }
  }, [activeTopic, setLastUsedAssistantId])

  // All non-dormant tabs mount at once (Activity keep-alive), so each chat tab runs its
  // own HomePage. `currentTabId` is *this* tab's id.
  const currentTabId = useCurrentTabId()

  const revealActiveTopicInResourceList = useEffectEvent(() => {
    if (!visibleTopic?.id) return
    const requestId = topicRevealRequestIdRef.current + 1
    topicRevealRequestIdRef.current = requestId
    setTopicRevealRequest({
      itemId: visibleTopic.id,
      requestId
    })
    actions.clearTopicRevealRequestAfterPaint(requestId)
  })

  useEffect(() => {
    const unsubscribe = EventEmitter.on(EVENT_NAMES.REVEAL_ACTIVE_RESOURCE_LIST, (payload) => {
      const { source, tabId } = payload as ResourceListRevealPayload
      if (source !== 'assistants' || tabId !== currentTabId) return
      revealActiveTopicInResourceList()
    })

    return unsubscribe
  }, [currentTabId])

  const visibleAssistantId = visibleTopic?.assistantId
  const visibleAssistant = assistants.find((assistant) => assistant.id === visibleAssistantId)
  // Start the managed model query before assistant details resolve; Chat shares the same SWR request.
  useModelById(visibleAssistant?.modelId)
  const topicResourcePaneCount = useMemo<ResourcePaneCountButtonProps | undefined>(() => {
    if (!isClassicTopicLayout || topicListPosition !== 'right' || !visibleAssistantId) return undefined

    return {
      label: t('chat.topics.title'),
      count: allTopics.filter((topic) => topic.assistantId === visibleAssistantId).length
    }
  }, [allTopics, isClassicTopicLayout, topicListPosition, t, visibleAssistantId])
  const targetTopicId = activeTopicId ?? undefined
  const { locateMessageId, locateToEnd, requestLocate, clearLocate } = useConversationLocateRequest({
    navigationTabId: currentTabId ?? undefined,
    activeConversationId: targetTopicId,
    visibleConversationId: visibleTopic?.id
  })
  // Label this tab with its assistant emoji + topic name so multiple chat tabs are distinguishable.
  const preserveTabVisuals = !!targetTopicId && visibleTopic?.id !== targetTopicId
  const tabTitle = visibleTopic?.name?.trim() || visibleAssistant?.name?.trim() || getDefaultRouteTitle('/app/chat')

  useLayoutEffect(() => {
    depsRef.current = {
      activeTopicId,
      addAssistant,
      allTopics,
      assistantIdSet,
      assistants,
      clearActiveTopic,
      clearLocate,
      closeSurface,
      createTopic,
      isWindowFrame,
      lastUsedAssistantId,
      loadLatestTopic,
      navigate,
      ownerFallbackRequestIdRef,
      pendingLocalPermanentDeleteIdRef,
      refreshTopics,
      rendererTopics,
      requestComposerFocus,
      requestLocate,
      reuseOrCreateTopic,
      routeAssistantId,
      routeTopicId,
      setActiveTopic,
      setActiveTopicIdState,
      setAssistantPickerOpen,
      setLastUsedAssistantId,
      setPanePosition,
      setPendingLocalPermanentDeleteId,
      setShellPaneOpen,
      setTopicDisplayMode,
      setTopicPaneOpen,
      setTopicRevealRequest,
      t,
      toggleHistoryRecords,
      toggleResource,
      topicRevealRequestIdRef,
      validLastUsedAssistantId,
      visibleAssistantId,
      visibleTopic
    }
  }, [
    activeTopicId,
    addAssistant,
    allTopics,
    assistantIdSet,
    assistants,
    clearActiveTopic,
    clearLocate,
    closeSurface,
    createTopic,
    depsRef,
    isWindowFrame,
    lastUsedAssistantId,
    loadLatestTopic,
    navigate,
    refreshTopics,
    rendererTopics,
    requestComposerFocus,
    requestLocate,
    reuseOrCreateTopic,
    routeAssistantId,
    routeTopicId,
    setActiveTopic,
    setLastUsedAssistantId,
    setPanePosition,
    setShellPaneOpen,
    setTopicDisplayMode,
    setTopicPaneOpen,
    t,
    toggleHistoryRecords,
    toggleResource,
    validLastUsedAssistantId,
    visibleAssistantId,
    visibleTopic
  ])

  useEffect(() => {
    if (locateMessageId || locateToEnd) closeSurface()
  }, [closeSurface, locateMessageId, locateToEnd])

  useEffect(() => {
    if (activeTopic) lastVisibleTopicRef.current = activeTopic
  }, [activeTopic])

  useEffect(() => {
    if (!activeTopic) return
    const signature = `${activeTopic.id}:${activeTopic.name}`
    if (lastRecordedRecentTopicRef.current === signature) return

    lastRecordedRecentTopicRef.current = signature
    recordGlobalSearchRecentEntry(createRecentTopicEntryFromTopic(activeTopic))
  }, [activeTopic])

  const [topicPaneUserOpenIntentSeq, setTopicPaneUserOpenIntentSeq] = useState(0)
  useCommandHandler('app.sidebar.toggle', toggleShellPane)

  const isActiveTab = useIsActiveTab()
  useCommandHandler('topic.next', () => actions.cycleTopic(1), { enabled: isActiveTab })
  useCommandHandler('topic.prev', () => actions.cycleTopic(-1), { enabled: isActiveTab })
  useCommandHandler('assistant.next', () => actions.cycleAssistant(1), { enabled: isActiveTab })
  useCommandHandler('assistant.prev', () => actions.cycleAssistant(-1), { enabled: isActiveTab })

  const handleGlobalSearchTopicSelect = useEffectEvent((topic: Topic, messageId?: string) => {
    actions.handleHistoryTopicSelect(topic, messageId)
  })

  useEffect(() => {
    const unsubscribe = EventEmitter.on(EVENT_NAMES.GLOBAL_SEARCH_SELECT_TOPIC, (payload) => {
      const selection = payload as GlobalSearchTopicSelectionPayload
      if (!selection.topic || !isGlobalSearchSelectionForTab(selection, currentTabId)) return

      handleGlobalSearchTopicSelect(selection.topic)
    })
    const unsubscribeMessage = EventEmitter.on(EVENT_NAMES.GLOBAL_SEARCH_SELECT_TOPIC_MESSAGE, (payload) => {
      const selection = payload as GlobalSearchTopicMessageSelectionPayload
      if (!selection.topic || !selection.messageId || !isGlobalSearchSelectionForTab(selection, currentTabId)) return

      handleGlobalSearchTopicSelect(selection.topic, selection.messageId)
    })

    return () => {
      unsubscribe()
      unsubscribeMessage()
    }
  }, [currentTabId])

  const handleLocateMessageHandled = clearLocate
  const resourceCenter = useMemo(
    () =>
      activeResourceKind
        ? {
            className: 'relative bg-transparent',
            hideLeftPane: true,
            content: (
              <ConversationResourceView
                kind={activeResourceKind}
                onOpenAssistantChat={actions.handleOpenAssistantChatFromLibrary}
                toolbarLeading={<ConversationBackButton onClick={closeSurface} />}
              />
            )
          }
        : null,
    [actions, activeResourceKind, closeSurface]
  )
  const historyRecordsCenter = historyRecordsActive
    ? {
        className: 'relative bg-transparent',
        hideLeftPane: true,
        content: (
          <HistoryRecordsView
            mode="assistant"
            open={historyRecordsActive && !isWindowFrame}
            activeRecordId={activeTopicId}
            onClose={actions.closeHistoryRecords}
            onRecordSelect={actions.handleHistoryRecordsTopicSelect}
            onActiveRecordChange={actions.handleHistoryActiveTopicChange}
            onLocalPermanentDeletePendingChange={actions.onLocalPermanentDeletePendingChange}
            toolbarLeading={<ConversationBackButton onClick={closeSurface} />}
          />
        )
      }
    : null
  // Classic layout = entity rail + right topic panel; modern layout = one left navigation panel (HomeTabs).
  const pane =
    isClassicTopicLayout && topicListPosition === 'right' ? (
      <AssistantResourceList
        activeAssistantId={visibleAssistantId ?? null}
        activeTopicId={visibleTopic?.id ?? null}
        dataEnabled={shellPaneOpen}
        assistantTopicsSource={assistantTopicsSource}
        onAddAssistant={() => {
          setAssistantPickerOpen(true)
        }}
        historyRecordsActive={historyRecordsActive}
        onOpenHistoryRecords={isWindowFrame ? undefined : actions.openHistoryRecords}
        onSelectTopic={actions.setActiveTopicAndCloseResourceView}
        onClearActiveTopic={actions.clearActiveTopicAndCloseResourceView}
        onSelectedAssistantClick={() => {
          closeSurface()
          if (!topicPaneOpen) setTopicPaneUserOpenIntentSeq((seq) => seq + 1)
          setTopicPaneOpen(!topicPaneOpen)
        }}
        onCreateTopic={actions.handleCreateEmptyTopicForAssistant}
        manageAssistantsActive={manageAssistantsActive}
        onManageAssistants={onManageAssistants}
        onActiveAssistantDeleted={actions.handleActiveAssistantDeleted}
      />
    ) : (
      <HomeTabs
        activeTopic={visibleTopic}
        dataEnabled={shellPaneOpen}
        assistantTopicsSource={assistantTopicsSource}
        onActiveAssistantDeleted={actions.handleActiveAssistantDeleted}
        onAddAssistant={() => {
          setAssistantPickerOpen(true)
        }}
        clearActiveTopic={actions.clearActiveTopicAndCloseResourceView}
        setActiveTopic={actions.setActiveTopicAndCloseResourceView}
        onNewTopic={actions.handleCreateEmptyTopic}
        historyRecordsActive={historyRecordsActive}
        onOpenHistoryRecords={isWindowFrame ? undefined : actions.openHistoryRecords}
        onLocalPermanentDeletePendingChange={actions.onLocalPermanentDeletePendingChange}
        revealRequest={topicRevealRequest}
        manageAssistantsActive={manageAssistantsActive}
        onManageAssistants={onManageAssistants}
        onSetPanePosition={isWindowFrame ? undefined : actions.setTopicListPosition}
        panePosition="left"
      />
    )
  // In classic layout the topic list moves into the chat's right pane as a capability; the single page-level
  // provider owns the RightPanel for both views so the rail and the right panel share its open/maximize
  // state. New (sidebar) view passes a null config, leaving the pane as branch/trace only.
  const resourcePane: ResourcePaneConfig | null =
    isClassicTopicLayout && topicListPosition === 'right'
      ? {
          label: t('chat.topics.title'),
          node: (
            <Topics
              assistantTopicsSource={assistantTopicsSource}
              dataEnabled={topicPaneOpen}
              presentation="right-panel"
              activeTopic={visibleTopic}
              assistantIdFilter={visibleAssistantId ?? null}
              clearActiveTopic={actions.clearActiveTopicAndCloseResourceView}
              setActiveTopic={actions.setActiveTopicAndCloseResourceView}
              onNewTopic={actions.handleCreateEmptyTopic}
              onLocalPermanentDeletePendingChange={actions.onLocalPermanentDeletePendingChange}
              onSetPanePosition={actions.setTopicListPosition}
              panePosition="right"
              revealRequest={topicRevealRequest}
            />
          )
        }
      : null
  const assistantPickerDialog = isClassicTopicLayout ? (
    <AssistantConversationPickerDialog
      open={assistantPickerOpen}
      onOpenChange={setAssistantPickerOpen}
      assistants={assistants}
      assistantsLoading={isAssistantsLoading || isAssistantsRefreshing}
      onSelect={actions.handleAssistantConversationSelect}
    />
  ) : null

  const centerSurface = historyRecordsCenter ?? resourceCenter

  // The provider, conversation shell, and viewport stay at one React ownership path while the center
  // switches between loading, chat, history, and resource surfaces. Capability identity alone now
  // decides whether a visited right-panel subtree survives.
  return (
    <TopicRightPane.Scope
      assistantId={visibleAssistantId}
      onOpenTopic={actions.openProfileTopic}
      resourcePane={resourcePane}
      topicId={visibleTopic?.id}
      topicName={visibleTopic?.name}
      traceId={visibleTopic?.traceId}
      present={!centerSurface}
      defaultOpen={topicPaneOpen}
      onOpenChange={isClassicTopicLayout ? setTopicPaneOpen : undefined}
      userOpenIntentSeq={topicPaneUserOpenIntentSeq}
      revealRequest={topicRevealRequest}>
      <HomeTabRuntime
        title={tabTitle}
        emoji={visibleAssistant?.emoji}
        icon={visibleAssistant?.avatarSrc}
        preserveVisuals={preserveTabVisuals}
        activeTopicId={activeTopic?.id}
        activeTopicSource={activeTopicSource}
      />
      <Container id="home-page">
        <ContentContainer $detached={isWindowFrame} className={minimalContext?.enabled ? 'max-w-full' : undefined}>
          <Chat
            activeTopic={visibleTopic}
            topicPending={isActiveTopicLoading}
            centerSurface={centerSurface}
            pane={pane}
            paneOpen={shellPaneOpen}
            panePosition="left"
            onPaneCollapse={() => setShellPaneOpenManually(false)}
            onPaneAutoCollapseChange={handlePaneAutoCollapseChange}
            paneManualToggle={paneManualToggle}
            onNewTopic={actions.handleCreateEmptyTopic}
            onCreateEmptyTopic={actions.handleCreateEmptyTopic}
            sidebarOpen={shellPaneOpen}
            onSidebarToggle={toggleShellPane}
            locateMessageId={locateMessageId}
            locateToEnd={locateToEnd}
            onLocateMessageHandled={handleLocateMessageHandled}
            resourcePaneCount={topicResourcePaneCount}
          />
        </ContentContainer>
        {assistantPickerDialog}
      </Container>
    </TopicRightPane.Scope>
  )
}

function Container({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('relative flex max-w-[100vw] flex-1 flex-col overflow-hidden', className)} {...props} />
}

function ContentContainer({
  $detached,
  className,
  ...props
}: HTMLAttributes<HTMLDivElement> & { $detached?: boolean }) {
  return (
    <div
      className={cn(
        'flex min-h-0 flex-1 overflow-hidden',
        $detached ? 'max-w-[100vw]' : 'max-w-[calc(100vw_-_12px)]',
        className
      )}
      {...props}
    />
  )
}

export default HomePage
