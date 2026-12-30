import { ChevronDown, Clock3, CornerDownLeft, Search, X } from 'lucide-react'
import {
  type Dispatch,
  lazy,
  type SetStateAction,
  Suspense,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  Input,
  Kbd,
  KbdGroup,
  SegmentedControl
} from '@cherrystudio/ui'
import { cacheService } from '@data/CacheService'
import { dataApiService } from '@data/DataApiService'
import { usePersistCache } from '@data/hooks/useCache'
import { useInvalidateCache } from '@data/hooks/useDataApi'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import {
  ResourceEditDialogHost,
  type ResourceEditDialogTarget
} from '@renderer/components/resourceCatalog/dialogs/edit'
import {
  type DynamicVirtualListRef,
  GroupedVirtualList,
  type GroupedVirtualListGroup
} from '@renderer/components/VirtualList'
import { useTabs } from '@renderer/hooks/tab'
import { useConversationNavigation } from '@renderer/hooks/useConversationNavigation'
import { useMinimalModePreference } from '@renderer/hooks/useMinimalMode'
import { mapApiTopicToRendererTopic } from '@renderer/hooks/useTopic'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { emitResourceListReveal } from '@renderer/services/resourceListRevealEvents'
import { toast } from '@renderer/services/toast'
import { resolveAgentEntrySessionIdForAgent } from '@renderer/utils/conversationEntry'
import { findMinimalFeatureTab, getMinimalFeatureKey } from '@renderer/utils/minimalNavigation'
import { cn } from '@renderer/utils/style'
import type { EntitySearchItem } from '@shared/data/api/schemas/search'
import type { GlobalSearchRecentEntry } from '@shared/data/cache/cacheValueTypes'

import {
  areGlobalSearchRecentEntriesEqual,
  getDisplayGlobalSearchRecentEntries,
  getGlobalSearchRecentEntryId,
  type GlobalMessageSearchPanelItem,
  type GlobalMessageSearchResult,
  type GlobalMessageSearchSourceFilter,
  type GlobalSearchFilter,
  type GlobalSearchPanelGroup,
  type GlobalSearchPanelGroupFooter,
  sanitizeGlobalSearchRecentEntries
} from './globalSearchGroups'
import type { GlobalSearchMessagePreviewTarget } from './GlobalSearchMessagePreviewPanel'
import {
  GlobalMessageSearchGroupHeader,
  GlobalMessageSearchRow,
  GlobalSearchGroupFooter,
  GlobalSearchGroupHeader,
  GlobalSearchRecentHint,
  GlobalSearchRow,
  GlobalSearchState
} from './GlobalSearchResults'
import type {
  GlobalSearchAgentSessionMessageSelectionPayload,
  GlobalSearchAgentSessionSelectionPayload,
  GlobalSearchTopicMessageSelectionPayload,
  GlobalSearchTopicSelectionPayload
} from './globalSearchSelectionEvents'
import {
  getGlobalSearchFooterItemId,
  getGlobalSearchOptionDomId,
  GLOBAL_MESSAGE_SEARCH_LOAD_MORE_ITEM_ID,
  type GlobalSearchKeyboardItem,
  useGlobalSearchKeyboard
} from './useGlobalSearchKeyboard'
import {
  type GlobalSearchPanelMode,
  type GlobalSearchTimeFilter,
  useGlobalSearchPanelData
} from './useGlobalSearchPanelData'
import { GLOBAL_SEARCH_QUERY_DEBOUNCE_MS, useImeAwareDebouncedValue } from './useImeAwareDebouncedValue'

const LazyGlobalSearchMessagePreviewPanel = lazy(() =>
  import('./GlobalSearchMessagePreviewPanel').then((module) => ({
    default: module.GlobalSearchMessagePreviewPanel
  }))
)

type GlobalSearchPanelProps = {
  onClose: () => void
}

type GlobalSearchScope = 'all' | 'messages'

// Only one of the two virtual lists is mounted at a time, so they can share one
// listbox id that the search input references via `aria-controls`.
const GLOBAL_SEARCH_LISTBOX_ID = 'global-search-listbox'

const SEARCH_FILTERS: Exclude<GlobalSearchFilter, 'all'>[] = ['topic', 'session', 'assistant', 'agent', 'knowledge']
const MINIMAL_SEARCH_FILTERS = SEARCH_FILTERS.filter((filter) => filter !== 'assistant' && filter !== 'topic')
const MESSAGE_SOURCE_FILTER_BUTTONS: Exclude<GlobalMessageSearchSourceFilter, 'all'>[] = ['topic', 'session']
const SEARCH_SCOPE_CONTROL_CLASS_NAME =
  'h-7 shrink-0 border-border-subtle bg-muted/40 p-0.5 [&_[role=radio]]:h-6 [&_[role=radio]]:px-2 [&_[role=radio]]:text-xs [&_[role=radio]]:leading-none'
const logger = loggerService.withContext('GlobalSearchPanel')
const RECENT_ITEMS_REFRESH_THROTTLE_MS = 60 * 1000 // 1 minute throttle
const recentRefreshCacheKey = (id: string) => `global-search:recent-refresh:${id}`
const FILTER_LABEL_KEYS: Record<GlobalSearchFilter, string> = {
  all: 'globalSearch.filters.all',
  topic: 'globalSearch.filters.topic',
  session: 'globalSearch.filters.session',
  assistant: 'globalSearch.filters.assistant',
  agent: 'globalSearch.filters.agent',
  knowledge: 'globalSearch.filters.knowledge'
}
const MESSAGE_SOURCE_FILTER_LABEL_KEYS: Record<GlobalMessageSearchSourceFilter, string> = {
  all: 'globalSearch.messageSearch.sources.all',
  topic: 'globalSearch.messageSearch.sources.topic',
  session: 'globalSearch.messageSearch.sources.session'
}
const TIME_FILTERS: GlobalSearchTimeFilter[] = ['any', 'today', 'week', 'month', 'quarter']
const TIME_FILTER_LABEL_KEYS: Record<GlobalSearchTimeFilter, string> = {
  any: 'globalSearch.timeFilters.any',
  today: 'globalSearch.timeFilters.today',
  week: 'globalSearch.timeFilters.week',
  month: 'globalSearch.timeFilters.month',
  quarter: 'globalSearch.timeFilters.quarter'
}

function getFilterLabelKey(filter: GlobalSearchFilter, minimal: boolean) {
  return minimal && filter === 'session' ? 'globalSearch.filters.conversation' : FILTER_LABEL_KEYS[filter]
}

function getTimeFilterLabelKey(filter: GlobalSearchTimeFilter) {
  return TIME_FILTER_LABEL_KEYS[filter]
}

function getTimeFilterAriaLabelKey(mode: GlobalSearchPanelMode) {
  return mode === 'message-search' ? 'globalSearch.timeFilters.messageLabel' : 'globalSearch.timeFilters.label'
}

function getMessageSourceFilterLabelKey(filter: GlobalMessageSearchSourceFilter) {
  return MESSAGE_SOURCE_FILTER_LABEL_KEYS[filter]
}

function getAssistantTargetId(target: EntitySearchItem['target']) {
  return 'assistantId' in target && typeof target.assistantId === 'string' ? target.assistantId : undefined
}

function getAgentTargetId(target: EntitySearchItem['target']) {
  return 'agentId' in target && typeof target.agentId === 'string' ? target.agentId : undefined
}

function getTopicTargetId(target: EntitySearchItem['target']) {
  return 'topicId' in target && typeof target.topicId === 'string' ? target.topicId : undefined
}

function getSessionTargetId(target: EntitySearchItem['target']) {
  return 'sessionId' in target && typeof target.sessionId === 'string' ? target.sessionId : undefined
}

function getKnowledgeBaseTargetId(target: EntitySearchItem['target']) {
  return 'knowledgeBaseId' in target && typeof target.knowledgeBaseId === 'string' ? target.knowledgeBaseId : undefined
}

type GlobalSearchMessageJumpTarget =
  | {
      sourceType: 'topic'
      topicId: string
      messageId: string
    }
  | {
      sourceType: 'session'
      sessionId: string
      messageId: string
    }

function getMessageSearchResultJumpTarget(result: GlobalMessageSearchResult): GlobalSearchMessageJumpTarget {
  if (result.sourceType === 'topic') {
    return {
      sourceType: 'topic',
      topicId: result.topicId,
      messageId: result.messageId
    }
  }

  return {
    sourceType: 'session',
    sessionId: result.sessionId,
    messageId: result.messageId
  }
}

function getPreviewMessageJumpTarget(
  target: GlobalSearchMessagePreviewTarget,
  messageId: string
): GlobalSearchMessageJumpTarget {
  if (target.sourceType === 'topic') {
    return {
      sourceType: 'topic',
      topicId: target.topicId,
      messageId
    }
  }

  return {
    sourceType: 'session',
    sessionId: target.sessionId,
    messageId
  }
}

function getOpenItemLogContext(item: GlobalSearchKeyboardItem) {
  switch (item.kind) {
    case 'footer':
      return { itemKind: item.kind, footerKind: item.footer.kind }
    case 'message':
      return {
        itemKind: item.kind,
        sourceType: item.result.sourceType,
        messageId: item.result.messageId
      }
    case 'recent':
      return { itemKind: item.kind, recentKind: item.recent.kind }
    case 'result':
      return { itemKind: item.kind, resultType: item.result.type }
  }
}

function logOpenFailure(error: unknown, context: Record<string, unknown>) {
  logger.error('Failed to open global search result', error as Error, context)
}

function emitGlobalSearchSelection(eventName: string, payload: unknown, context: Record<string, unknown>) {
  void Promise.resolve(EventEmitter.emit(eventName, payload)).catch((error) => {
    logger.error('Failed to emit global search selection event', error as Error, context)
  })
}

function logMissingSelectionTarget(context: Record<string, unknown>) {
  logger.warn('Skipped global search selection event without target tab', context)
}

function getGroupedVirtualListRowIndex<TGroup, TItem, TFooter>(
  groups: readonly GroupedVirtualListGroup<TGroup, TItem, TGroup, TFooter>[],
  itemId: string,
  getItemId: (item: TItem) => string,
  getFooterId?: (group: TGroup, footer: TFooter) => string
) {
  let rowIndex = 0

  for (const entry of groups) {
    if (entry.header !== undefined) {
      rowIndex += 1
    }

    for (const item of entry.items) {
      if (getItemId(item) === itemId) return rowIndex
      rowIndex += 1
    }

    if (entry.footer !== undefined) {
      if (getFooterId?.(entry.group, entry.footer) === itemId) return rowIndex
      rowIndex += 1
    }
  }

  return undefined
}

function TimeFilterDropdown({
  timeFilter,
  panelMode,
  onSelect
}: {
  timeFilter: GlobalSearchTimeFilter
  panelMode: GlobalSearchPanelMode
  onSelect: (filter: GlobalSearchTimeFilter) => void
}) {
  const { t } = useTranslation()

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="h-7 gap-1.5 rounded-[8px] px-2 text-xs font-medium text-muted-foreground hover:bg-muted/50 hover:text-foreground"
          aria-label={`${t(getTimeFilterAriaLabelKey(panelMode))}: ${t(getTimeFilterLabelKey(timeFilter))}`}>
          <Clock3 className="size-3.5" />
          <span>{t(getTimeFilterLabelKey(timeFilter))}</span>
          <ChevronDown className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="z-[90] min-w-[132px]">
        <DropdownMenuRadioGroup value={timeFilter} onValueChange={(value) => onSelect(value as GlobalSearchTimeFilter)}>
          {TIME_FILTERS.map((filterOption) => (
            <DropdownMenuRadioItem
              key={filterOption}
              value={filterOption}
              className="h-8 rounded-[7px] text-xs font-medium data-[state=checked]:bg-accent data-[state=checked]:text-accent-foreground">
              {t(getTimeFilterLabelKey(filterOption))}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface GlobalSearchPanelActionDeps {
  activeItemId: string | undefined
  activeTab: ReturnType<typeof useTabs>['activeTab']
  agentNav: ReturnType<typeof useConversationNavigation>
  chatNav: ReturnType<typeof useConversationNavigation>
  debouncedQuery: string
  deferredQuery: string
  error: unknown
  invalidateCache: ReturnType<typeof useInvalidateCache>
  isEntitySearchRefreshing: boolean
  isLoadingMoreMessageResults: boolean
  isMessageSearchFetching: boolean
  isMessageSearchMode: boolean
  keyboardItems: ReturnType<typeof useGlobalSearchKeyboard>['keyboardItems']
  loadMoreMessageResults: () => void
  messageError: unknown
  messagePreviewTarget: GlobalSearchMessagePreviewTarget | null
  minimal: boolean
  moveActiveItem: ReturnType<typeof useGlobalSearchKeyboard>['moveActiveItem']
  onClose: () => void
  openTab: ReturnType<typeof useTabs>['openTab']
  replaceActiveRoute: ReturnType<typeof useTabs>['replaceActiveRoute']
  setActiveTab: ReturnType<typeof useTabs>['setActiveTab']
  setEditDialogTarget: Dispatch<SetStateAction<ResourceEditDialogTarget | null>>
  setExpandedMessageParentIds: Dispatch<SetStateAction<ReadonlySet<string>>>
  setExpandedSearchGroupIds: Dispatch<SetStateAction<ReadonlySet<GlobalSearchPanelGroup['id']>>>
  setFilter: Dispatch<SetStateAction<GlobalSearchFilter>>
  setMessagePreviewTarget: Dispatch<SetStateAction<GlobalSearchMessagePreviewTarget | null>>
  setMessageSourceFilter: Dispatch<SetStateAction<GlobalMessageSearchSourceFilter>>
  setPanelMode: Dispatch<SetStateAction<GlobalSearchPanelMode>>
  setQuery: Dispatch<SetStateAction<string>>
  setTimeFilter: Dispatch<SetStateAction<GlobalSearchTimeFilter>>
  t: (key: string) => string
  tabs: ReturnType<typeof useTabs>['tabs']
  updateTab: ReturnType<typeof useTabs>['updateTab']
}

function createGlobalSearchPanelActions(depsRef: { current: GlobalSearchPanelActionDeps }) {
  const commitQueryValue = (rawValue: string) => {
    const { setMessagePreviewTarget, setPanelMode, setQuery } = depsRef.current
    const nextQuery = rawValue.trimStart()
    setQuery(nextQuery)
    setPanelMode((current) => (!nextQuery ? 'search' : current))
    setMessagePreviewTarget(null)
  }

  const handleSearchScopeChange = (nextScope: GlobalSearchScope) => {
    const { setMessagePreviewTarget, setPanelMode } = depsRef.current
    setPanelMode(nextScope === 'messages' ? 'message-search' : 'search')
    setMessagePreviewTarget(null)
  }

  const openTopic = async (topicId: string) => {
    const { chatNav, onClose } = depsRef.current
    const apiTopic = await dataApiService.get(`/topics/${topicId}`)
    const topic = mapApiTopicToRendererTopic(apiTopic)
    const targetTabId = chatNav.navigateToConversation(topic.id)
    if (!targetTabId) {
      logMissingSelectionTarget({ eventName: EVENT_NAMES.GLOBAL_SEARCH_SELECT_TOPIC, topicId })
      onClose()
      return
    }
    emitResourceListReveal({ source: 'assistants', tabId: targetTabId })
    window.requestAnimationFrame(() => {
      emitGlobalSearchSelection(
        EVENT_NAMES.GLOBAL_SEARCH_SELECT_TOPIC,
        {
          targetTabId,
          topic
        } satisfies GlobalSearchTopicSelectionPayload,
        {
          eventName: EVENT_NAMES.GLOBAL_SEARCH_SELECT_TOPIC,
          targetTabId,
          topicId
        }
      )
    })
    onClose()
  }

  const getSessionTargetTabId = (sessionId: string) => {
    const { activeTab, agentNav, minimal } = depsRef.current
    // Let the mounted agent page handle selection through its unsaved-file guard.
    if (minimal && activeTab?.type === 'route' && getMinimalFeatureKey(activeTab.url) === '/app/agents') {
      return activeTab.id
    }
    return agentNav.navigateToConversation(sessionId, undefined, { forceNew: !minimal })
  }

  const openSession = (sessionId: string) => {
    const { onClose } = depsRef.current
    const targetTabId = getSessionTargetTabId(sessionId)
    if (!targetTabId) {
      logMissingSelectionTarget({ eventName: EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION, sessionId })
      onClose()
      return
    }
    emitResourceListReveal({ source: 'agents', tabId: targetTabId })
    window.requestAnimationFrame(() => {
      emitGlobalSearchSelection(
        EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION,
        {
          sessionId,
          targetTabId
        } satisfies GlobalSearchAgentSessionSelectionPayload,
        {
          eventName: EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION,
          sessionId,
          targetTabId
        }
      )
    })
    onClose()
  }

  const openTopicMessageById = async (topicId: string, messageId: string) => {
    const { chatNav, invalidateCache, onClose } = depsRef.current
    const messagePathEndpoint = `/topics/${topicId}/path` as const
    const [apiTopic, messagePath] = await Promise.all([
      dataApiService.get(`/topics/${topicId}`),
      dataApiService.get(messagePathEndpoint, { query: { nodeId: messageId } })
    ])
    const activeNodeId = Array.isArray(messagePath) ? (messagePath[messagePath.length - 1]?.id ?? messageId) : messageId
    const topic = {
      ...mapApiTopicToRendererTopic(apiTopic),
      activeNodeId
    }

    if (apiTopic.activeNodeId !== activeNodeId) {
      await dataApiService.put(`/topics/${topicId}/active-node`, { body: { nodeId: activeNodeId } })
    }
    await invalidateCache([`/topics/${topicId}/messages`, `/topics/${topicId}/tree`])
    const targetTabId = chatNav.navigateToConversation(topic.id)
    if (!targetTabId) {
      logMissingSelectionTarget({ eventName: EVENT_NAMES.GLOBAL_SEARCH_SELECT_TOPIC_MESSAGE, messageId, topicId })
      onClose()
      return
    }
    emitResourceListReveal({ source: 'assistants', tabId: targetTabId })
    window.requestAnimationFrame(() => {
      emitGlobalSearchSelection(
        EVENT_NAMES.GLOBAL_SEARCH_SELECT_TOPIC_MESSAGE,
        { messageId, targetTabId, topic } satisfies GlobalSearchTopicMessageSelectionPayload,
        {
          eventName: EVENT_NAMES.GLOBAL_SEARCH_SELECT_TOPIC_MESSAGE,
          messageId,
          targetTabId,
          topicId
        }
      )
    })
    onClose()
  }

  const openSessionMessageById = async (sessionId: string, messageId: string) => {
    const { invalidateCache, onClose } = depsRef.current
    await invalidateCache(['/agent-sessions', `/agent-sessions/${sessionId}`, `/agent-sessions/${sessionId}/messages`])
    const targetTabId = getSessionTargetTabId(sessionId)
    if (!targetTabId) {
      logMissingSelectionTarget({
        eventName: EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE,
        messageId,
        sessionId
      })
      onClose()
      return
    }
    emitResourceListReveal({ source: 'agents', tabId: targetTabId })
    window.requestAnimationFrame(() => {
      emitGlobalSearchSelection(
        EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE,
        { messageId, sessionId, targetTabId } satisfies GlobalSearchAgentSessionMessageSelectionPayload,
        {
          eventName: EVENT_NAMES.GLOBAL_SEARCH_SELECT_AGENT_SESSION_MESSAGE,
          messageId,
          sessionId,
          targetTabId
        }
      )
    })
    onClose()
  }

  const openKnowledgeBase = (knowledgeBaseId: string) => {
    const { minimal, onClose, openTab, replaceActiveRoute, setActiveTab, tabs, updateTab } = depsRef.current
    const url = `/app/knowledge?baseId=${encodeURIComponent(knowledgeBaseId)}`
    if (replaceActiveRoute(url)) {
      onClose()
      return
    }
    if (minimal) {
      const existing = findMinimalFeatureTab(tabs, url)
      if (existing) {
        updateTab(existing.id, { url })
        setActiveTab(existing.id)
      } else openTab(url)
      onClose()
      return
    }
    openTab('/app/knowledge')
    window.requestAnimationFrame(() => {
      emitGlobalSearchSelection(EVENT_NAMES.GLOBAL_SEARCH_SELECT_KNOWLEDGE_BASE, knowledgeBaseId, {
        eventName: EVENT_NAMES.GLOBAL_SEARCH_SELECT_KNOWLEDGE_BASE,
        knowledgeBaseId
      })
    })
    onClose()
  }

  const jumpToMessage = (target: GlobalSearchMessageJumpTarget) => {
    const { t } = depsRef.current
    if (target.sourceType === 'topic') {
      void openTopicMessageById(target.topicId, target.messageId).catch((error) => {
        logOpenFailure(error, target)
        toast.error(t('globalSearch.open_failed'))
      })
      return
    }

    void openSessionMessageById(target.sessionId, target.messageId).catch((error) => {
      logOpenFailure(error, target)
      toast.error(t('globalSearch.open_failed'))
    })
  }

  const openMessagePanelItem = (item: GlobalMessageSearchPanelItem) => {
    const { setExpandedMessageParentIds, setMessagePreviewTarget } = depsRef.current
    if (item.kind === 'more') {
      setExpandedMessageParentIds((current) => {
        const next = new Set(current)
        next.add(item.parentId)
        return next
      })
      return
    }

    if (item.result.sourceType === 'topic') {
      setMessagePreviewTarget({
        sourceType: 'topic',
        topicId: item.result.topicId,
        title: item.result.topicName,
        messageId: item.result.messageId,
        assistantId: item.result.topicAssistantId,
        createdAt: item.result.topicCreatedAt,
        updatedAt: item.result.topicUpdatedAt
      })
      return
    }

    setMessagePreviewTarget({
      sourceType: 'session',
      sessionId: item.result.sessionId,
      title: item.result.sessionName,
      messageId: item.result.messageId,
      agentId: item.result.agentId,
      createdAt: item.result.createdAt
    })
  }

  const jumpMessagePanelItem = (item: GlobalMessageSearchPanelItem) => {
    if (item.kind === 'more') {
      openMessagePanelItem(item)
      return
    }

    jumpToMessage(getMessageSearchResultJumpTarget(item.result))
  }

  const openMessagePreviewMessage = (messageId: string) => {
    const { messagePreviewTarget } = depsRef.current
    if (!messagePreviewTarget) return

    jumpToMessage(getPreviewMessageJumpTarget(messagePreviewTarget, messageId))
  }

  const openGlobalSearchFooter = (footer: GlobalSearchPanelGroupFooter) => {
    const { setExpandedSearchGroupIds, setMessagePreviewTarget, setMessageSourceFilter, setPanelMode } = depsRef.current
    if (footer.kind === 'expand-results') {
      setExpandedSearchGroupIds((current) => {
        const next = new Set(current)
        next.add(footer.groupId)
        return next
      })
      return
    }

    setMessageSourceFilter('all')
    setMessagePreviewTarget(null)
    setPanelMode('message-search')
  }

  const handleLoadMoreMessageResults = () => {
    const { isLoadingMoreMessageResults, loadMoreMessageResults } = depsRef.current
    if (isLoadingMoreMessageResults) return
    loadMoreMessageResults()
  }

  const openPanelItem = async (item: GlobalSearchKeyboardItem) => {
    const {
      minimal,
      onClose,
      openTab,
      replaceActiveRoute,
      setEditDialogTarget,
      setMessageSourceFilter,
      setPanelMode,
      t
    } = depsRef.current
    try {
      if (item.kind === 'footer') {
        openGlobalSearchFooter(item.footer)
        return
      }

      if (item.kind === 'message') {
        setMessageSourceFilter('all')
        setPanelMode('message-search')
        openMessagePanelItem(item)
        return
      }

      if (item.kind === 'recent') {
        switch (item.recent.kind) {
          case 'route': {
            const options = { title: item.recent.title, icon: item.recent.icon }
            if (!replaceActiveRoute(item.recent.url, options)) openTab(item.recent.url, options)
            onClose()
            return
          }
          case 'topic':
            await openTopic(item.recent.topicId)
            return
          case 'session':
            openSession(item.recent.sessionId)
            return
        }
      }

      const result = item.result

      switch (result.type) {
        case 'assistant': {
          const assistantId = getAssistantTargetId(result.target)
          if (!assistantId) return
          setEditDialogTarget({ kind: 'assistant', id: assistantId })
          return
        }
        case 'agent': {
          const agentId = getAgentTargetId(result.target)
          if (!agentId) return
          if (minimal) {
            const sessionId = await resolveAgentEntrySessionIdForAgent(agentId)
            if (sessionId) openSession(sessionId)
            else {
              const url = `/app/agents?agentId=${encodeURIComponent(agentId)}`
              if (!replaceActiveRoute(url)) openTab(url)
              onClose()
            }
            return
          }
          setEditDialogTarget({ kind: 'agent', id: agentId })
          return
        }
        case 'topic': {
          const topicId = getTopicTargetId(result.target)
          if (!topicId) return
          await openTopic(topicId)
          return
        }
        case 'session': {
          const sessionId = getSessionTargetId(result.target)
          if (!sessionId) return
          openSession(sessionId)
          return
        }
        case 'knowledge-base': {
          const knowledgeBaseId = getKnowledgeBaseTargetId(result.target)
          if (!knowledgeBaseId) return
          openKnowledgeBase(knowledgeBaseId)
          return
        }
        default:
          return
      }
    } catch (error) {
      logOpenFailure(error, getOpenItemLogContext(item))
      toast.error(t('globalSearch.open_failed'))
    }
  }

  const handleInputKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    // IME candidate confirmation still emits keydown; do not let panel shortcuts intercept it.
    // oxlint-disable-next-line no-deprecated
    if (event.nativeEvent.isComposing || event.keyCode === 229) return

    const {
      activeItemId,
      debouncedQuery,
      deferredQuery,
      error,
      isEntitySearchRefreshing,
      isMessageSearchFetching,
      isMessageSearchMode,
      keyboardItems,
      messageError,
      moveActiveItem,
      onClose
    } = depsRef.current

    if (event.key === 'Escape') {
      event.preventDefault()
      onClose()
      return
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveActiveItem(1)
      return
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveActiveItem(-1)
      return
    }

    if (event.key === 'Enter') {
      // Swallow Enter while the rendered results still belong to a previous
      // query: while the queries misalign (DOM value, debounce, deferred lane),
      // while the fetch for the aligned query is still in flight, or when that
      // fetch failed (keepPreviousData leaves the stale list rendered); read
      // the input's DOM value, as the state can lag it by a frame.
      const inputValue = event.currentTarget.value.trim()
      const resultsInFlight = isMessageSearchMode ? isMessageSearchFetching : isEntitySearchRefreshing
      const resultsErrored = isMessageSearchMode ? messageError != null : error != null
      if (inputValue !== debouncedQuery || debouncedQuery !== deferredQuery || resultsInFlight || resultsErrored) {
        event.preventDefault()
        return
      }
      const item = keyboardItems.find((candidate) => candidate.id === activeItemId)
      if (!item) return
      event.preventDefault()
      if (isMessageSearchMode) {
        if (item.kind === 'message-load-more') {
          handleLoadMoreMessageResults()
          return
        }
        openMessagePanelItem(item as GlobalMessageSearchPanelItem)
        return
      }
      void openPanelItem(item as GlobalSearchKeyboardItem)
    }
  }

  const handleFilterSelect = (nextFilter: Exclude<GlobalSearchFilter, 'all'>) => {
    depsRef.current.setFilter((current) => (current === nextFilter ? 'all' : nextFilter))
  }

  const handleTimeFilterSelect = (nextFilter: GlobalSearchTimeFilter) => {
    const { setMessagePreviewTarget, setTimeFilter } = depsRef.current
    setTimeFilter(nextFilter)
    setMessagePreviewTarget(null)
  }

  const handleMessageSourceFilterSelect = (nextFilter: Exclude<GlobalMessageSearchSourceFilter, 'all'>) => {
    const { setExpandedMessageParentIds, setMessagePreviewTarget, setMessageSourceFilter } = depsRef.current
    setMessageSourceFilter((current) => (current === nextFilter ? 'all' : nextFilter))
    setExpandedMessageParentIds(new Set())
    setMessagePreviewTarget(null)
  }

  return {
    commitQueryValue,
    handleFilterSelect,
    handleInputKeyDown,
    handleLoadMoreMessageResults,
    handleMessageSourceFilterSelect,
    handleSearchScopeChange,
    handleTimeFilterSelect,
    jumpMessagePanelItem,
    openGlobalSearchFooter,
    openMessagePanelItem,
    openMessagePreviewMessage,
    openPanelItem
  }
}

export function GlobalSearchPanel({ onClose }: GlobalSearchPanelProps) {
  const { t, i18n } = useTranslation()
  const { activeTab, openTab, replaceActiveRoute, setActiveTab, tabs, updateTab } = useTabs()
  const chatNav = useConversationNavigation('assistants')
  const agentNav = useConversationNavigation('agents')
  const invalidateCache = useInvalidateCache()
  const inputRef = useRef<HTMLInputElement>(null)
  const messageListRef = useRef<DynamicVirtualListRef>(null)
  const searchListRef = useRef<DynamicVirtualListRef>(null)
  const [query, setQuery] = useState('')
  const [panelMode, setPanelMode] = useState<GlobalSearchPanelMode>('search')
  const [filter, setFilter] = useState<GlobalSearchFilter>('all')
  const [timeFilter, setTimeFilter] = useState<GlobalSearchTimeFilter>('any')
  const [messageSourceFilter, setMessageSourceFilter] = useState<GlobalMessageSearchSourceFilter>('all')
  const [expandedSearchGroupIds, setExpandedSearchGroupIds] = useState<ReadonlySet<GlobalSearchPanelGroup['id']>>(
    () => new Set()
  )
  const [expandedMessageParentIds, setExpandedMessageParentIds] = useState<ReadonlySet<string>>(() => new Set())
  const [messagePreviewTarget, setMessagePreviewTarget] = useState<GlobalSearchMessagePreviewTarget | null>(null)
  const [editDialogTarget, setEditDialogTarget] = useState<ResourceEditDialogTarget | null>(null)
  const [depsRef] = useState<{ current: GlobalSearchPanelActionDeps }>(() => ({
    current: {
      activeItemId: undefined,
      activeTab,
      agentNav,
      chatNav,
      debouncedQuery: '',
      deferredQuery: '',
      error: undefined,
      invalidateCache,
      isEntitySearchRefreshing: false,
      isLoadingMoreMessageResults: false,
      isMessageSearchFetching: false,
      isMessageSearchMode: false,
      keyboardItems: [],
      loadMoreMessageResults: () => {},
      messageError: undefined,
      messagePreviewTarget,
      minimal: false,
      moveActiveItem: () => {},
      onClose,
      openTab,
      replaceActiveRoute,
      setActiveTab,
      setEditDialogTarget,
      setExpandedMessageParentIds,
      setExpandedSearchGroupIds,
      setFilter,
      setMessagePreviewTarget,
      setMessageSourceFilter,
      setPanelMode,
      setQuery,
      setTimeFilter,
      t,
      tabs,
      updateTab
    }
  }))
  const [actions] = useState(() => createGlobalSearchPanelActions(depsRef))
  const {
    commitQueryValue,
    handleFilterSelect,
    handleInputKeyDown,
    handleLoadMoreMessageResults,
    handleMessageSourceFilterSelect,
    handleSearchScopeChange,
    handleTimeFilterSelect,
    jumpMessagePanelItem,
    openGlobalSearchFooter,
    openMessagePanelItem,
    openMessagePreviewMessage,
    openPanelItem
  } = actions
  // Debounce the backend query, freezing it during IME composition;
  // `useDeferredValue` stays downstream to schedule heavy result renders.
  const { committedValue: debouncedQuery, compositionHandlers: searchInputCompositionHandlers } =
    useImeAwareDebouncedValue(query.trim(), GLOBAL_SEARCH_QUERY_DEBOUNCE_MS, commitQueryValue)
  const deferredQuery = useDeferredValue(debouncedQuery)
  const [recentItems, setRecentItems] = usePersistCache('ui.global_search.recent_items')
  const sanitizedRecentItems = useMemo(() => sanitizeGlobalSearchRecentEntries(recentItems ?? []), [recentItems])
  const minimal = useMinimalModePreference()
  const placeholder = t(minimal ? 'common.search' : 'globalSearch.placeholder')
  const searchFilters = (minimal ? MINIMAL_SEARCH_FILTERS : SEARCH_FILTERS).map((filter) => ({
    filter,
    label: t(getFilterLabelKey(filter, minimal))
  }))
  const recentHint = minimal ? searchFilters.map(({ label }) => label).join(' · ') : t('globalSearch.recent_hint')
  const displayedRecentItems = useMemo(
    () => (minimal ? sanitizedRecentItems.filter((entry) => entry.kind === 'session') : sanitizedRecentItems),
    [minimal, sanitizedRecentItems]
  )
  const [userName] = usePreference('app.user.name')
  const {
    error,
    groups,
    hasMoreMessageResults,
    hasQuery,
    isLoading,
    isLoadingMoreMessageResults,
    isEntitySearchRefreshing,
    isMessageSearchFetching,
    isMessageLoading,
    isMessageSearchMode,
    loadMoreMessageResults,
    messageError,
    messageGroups,
    messageLoadMoreCount,
    messageVirtualGroups,
    updatedAtFrom,
    virtualGroups
  } = useGlobalSearchPanelData({
    deferredQuery,
    expandedMessageParentIds,
    expandedSearchGroupIds,
    filter: minimal && (filter === 'topic' || filter === 'assistant') ? 'all' : filter,
    messageSourceFilter: minimal ? 'session' : messageSourceFilter,
    minimal,
    panelMode,
    recentItems: displayedRecentItems,
    timeFilter
  })
  const { activeItemId, keyboardItems, messageSelectableItems, moveActiveItem, selectableItems, setActiveItemId } =
    useGlobalSearchKeyboard({
      groups,
      hasMoreMessageResults,
      isMessageSearchMode,
      messageGroups,
      panelMode
    })
  const shouldShowRecentHint =
    !hasQuery && !isLoading && !error && selectableItems.length > 0 && selectableItems.length < 3
  const messageVirtualGroupsWithLoadMore = useMemo(() => {
    if (!hasMoreMessageResults || messageVirtualGroups.length === 0) {
      return messageVirtualGroups
    }

    const lastGroupIndex = messageVirtualGroups.length - 1

    return messageVirtualGroups.map((entry, index) =>
      index === lastGroupIndex ? { ...entry, footer: true as const } : entry
    )
  }, [hasMoreMessageResults, messageVirtualGroups])

  useEffect(() => {
    const frameId = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [])

  useEffect(() => {
    if (!recentItems || sanitizedRecentItems === recentItems) return
    setRecentItems(sanitizedRecentItems)
  }, [recentItems, sanitizedRecentItems, setRecentItems])

  // On open: best-effort refresh of up to GLOBAL_SEARCH_DISPLAY_RECENT_LIMIT
  // recent topic/session titles. Persisted snapshots may carry stale titles
  // when the entity was renamed after the last visit; a single parallel
  // fetch per id corrects the snapshot in place. Failures (deleted entity,
  // network) silently fall back to the cached title. Runs once per mount
  // (deps intentionally empty); the functional setRecentItems updater reads the
  // latest snapshot when the fetch resolves, so the effect doesn't re-run.
  useEffect(() => {
    const display = getDisplayGlobalSearchRecentEntries(displayedRecentItems)
    type Refreshable = Extract<GlobalSearchRecentEntry, { kind: 'topic' | 'session' }>
    const refreshable: Refreshable[] = display.flatMap((entry): Refreshable[] => {
      if (entry.kind === 'route') return []
      return [entry]
    })

    const due = refreshable.filter((entry) => {
      if (entry.title.trim() === '') return true
      return !cacheService.hasCasual(recentRefreshCacheKey(getGlobalSearchRecentEntryId(entry)))
    })

    if (due.length === 0) return

    let cancelled = false
    void Promise.all(
      due.map(async (entry) => {
        const refreshKey = getGlobalSearchRecentEntryId(entry)
        // Don't poison the cooldown on failure: only mark the throttle slot
        // after a fetch resolves (success or empty-name) so retries aren't
        // blocked for an entry we never actually refreshed.
        try {
          const fetched = await dataApiService.get(
            entry.kind === 'topic' ? `/topics/${entry.topicId}` : `/agent-sessions/${entry.sessionId}`
          )
          const name = (fetched as { name?: string })?.name?.trim()
          if (name) {
            cacheService.setCasual(recentRefreshCacheKey(refreshKey), true, RECENT_ITEMS_REFRESH_THROTTLE_MS)
            return { id: refreshKey, name }
          }
          cacheService.setCasual(recentRefreshCacheKey(refreshKey), true, RECENT_ITEMS_REFRESH_THROTTLE_MS)
          return null
        } catch (error) {
          logger.warn('Failed to refresh recent title', { entryKind: entry.kind, id: refreshKey, error })
          return null
        }
      })
    ).then((results) => {
      if (cancelled) return
      const updates = new Map<string, string>()
      for (const result of results) {
        if (!result) continue
        updates.set(result.id, result.name)
      }
      if (updates.size === 0) return
      // Functional update resolves against the latest persisted value (the list
      // may have changed during the fetch). Returning `current` unchanged lets
      // the CacheService isEqual short-circuit drop the write.
      setRecentItems((prev) => {
        const current = [...(prev ?? [])]
        const next = current.map((entry) => {
          if (entry.kind === 'route') return entry
          const updateName = updates.get(getGlobalSearchRecentEntryId(entry))
          // Compare against the trimmed name so a fetch returning "" or " "
          // never overwrites a non-empty cached title; the empty-title bypass
          // above keeps refetching until the server actually returns one.
          return updateName && entry.title.trim() !== updateName ? { ...entry, title: updateName } : entry
        })
        return next.every((entry, index) => areGlobalSearchRecentEntriesEqual(entry, current[index])) ? current : next
      })
    })

    return () => {
      cancelled = true
    }
    // Mount-only: displayedRecentItems is read once (closure-captured at mount)
    // and updates flow through the functional setRecentItems updater.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    setExpandedSearchGroupIds(new Set())
    setExpandedMessageParentIds(new Set())
    setMessagePreviewTarget(null)
  }, [deferredQuery, filter, updatedAtFrom])

  useLayoutEffect(() => {
    depsRef.current = {
      activeItemId,
      activeTab,
      agentNav,
      chatNav,
      debouncedQuery,
      deferredQuery,
      error,
      invalidateCache,
      isEntitySearchRefreshing,
      isLoadingMoreMessageResults,
      isMessageSearchFetching,
      isMessageSearchMode,
      keyboardItems,
      loadMoreMessageResults,
      messageError,
      messagePreviewTarget,
      minimal,
      moveActiveItem,
      onClose,
      openTab,
      replaceActiveRoute,
      setActiveTab,
      setEditDialogTarget,
      setExpandedMessageParentIds,
      setExpandedSearchGroupIds,
      setFilter,
      setMessagePreviewTarget,
      setMessageSourceFilter,
      setPanelMode,
      setQuery,
      setTimeFilter,
      t,
      tabs,
      updateTab
    }
  }, [
    depsRef,
    activeItemId,
    activeTab,
    agentNav,
    chatNav,
    debouncedQuery,
    deferredQuery,
    error,
    invalidateCache,
    isEntitySearchRefreshing,
    isLoadingMoreMessageResults,
    isMessageSearchFetching,
    isMessageSearchMode,
    keyboardItems,
    loadMoreMessageResults,
    messageError,
    messagePreviewTarget,
    minimal,
    moveActiveItem,
    onClose,
    openTab,
    replaceActiveRoute,
    setActiveTab,
    t,
    tabs,
    updateTab
  ])

  const showEmptyState = !isLoading && !error && selectableItems.length === 0
  const showMessageEmptyState =
    !isMessageLoading && !messageError && (hasQuery ? messageSelectableItems.length === 0 : true)
  const showSearchControls = hasQuery || isMessageSearchMode
  const isSearchListboxVisible = !isMessageSearchMode && !(isLoading && hasQuery) && !error && !showEmptyState
  const isMessageListboxVisible =
    isMessageSearchMode &&
    !messagePreviewTarget &&
    !(isMessageLoading && hasQuery) &&
    !messageError &&
    !showMessageEmptyState
  const isListboxVisible = isSearchListboxVisible || isMessageListboxVisible
  const activeMessageRowIndex = useMemo(() => {
    if (!isMessageListboxVisible || !activeItemId) return undefined

    return getGroupedVirtualListRowIndex(
      messageVirtualGroupsWithLoadMore,
      activeItemId,
      (item) => item.id,
      () => GLOBAL_MESSAGE_SEARCH_LOAD_MORE_ITEM_ID
    )
  }, [activeItemId, isMessageListboxVisible, messageVirtualGroupsWithLoadMore])
  const activeSearchRowIndex = useMemo(() => {
    if (!isSearchListboxVisible || !activeItemId) return undefined

    return getGroupedVirtualListRowIndex(
      virtualGroups,
      activeItemId,
      (item) => item.id,
      (group, footer) => getGlobalSearchFooterItemId(group.id, footer)
    )
  }, [activeItemId, isSearchListboxVisible, virtualGroups])

  useEffect(() => {
    if (activeMessageRowIndex === undefined) return

    messageListRef.current?.scrollToIndex(activeMessageRowIndex, { align: 'auto' })
  }, [activeMessageRowIndex])

  useEffect(() => {
    if (activeSearchRowIndex === undefined) return

    searchListRef.current?.scrollToIndex(activeSearchRowIndex, { align: 'auto' })
  }, [activeSearchRowIndex])

  const messageResultsContent =
    isMessageLoading && hasQuery ? (
      <GlobalSearchState label={t('common.loading')} />
    ) : messageError ? (
      <GlobalSearchState label={t('globalSearch.error')} />
    ) : showMessageEmptyState ? (
      <GlobalSearchState label={hasQuery ? t('common.no_results') : t('globalSearch.messageSearch.hint')} />
    ) : (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">
          <GroupedVirtualList
            ref={messageListRef}
            role="listbox"
            scrollerProps={{ id: GLOBAL_SEARCH_LISTBOX_ID }}
            groups={messageVirtualGroupsWithLoadMore}
            estimateGroupHeaderSize={() => 32}
            estimateItemSize={(item) => {
              if (item.kind === 'more') return 36
              return 44
            }}
            estimateGroupFooterSize={() => 48}
            contentProps={{ className: 'pt-2 pb-2' }}
            renderGroupHeader={(group) => <GlobalMessageSearchGroupHeader minimal={minimal} group={group} />}
            renderGroupFooter={() => {
              const active = activeItemId === GLOBAL_MESSAGE_SEARCH_LOAD_MORE_ITEM_ID

              return (
                <div className="h-12 px-4 pt-2">
                  <Button
                    type="button"
                    id={getGlobalSearchOptionDomId(GLOBAL_MESSAGE_SEARCH_LOAD_MORE_ITEM_ID)}
                    role="option"
                    aria-selected={active}
                    aria-disabled={isLoadingMoreMessageResults}
                    variant="ghost"
                    disabled={isLoadingMoreMessageResults}
                    onMouseEnter={() => setActiveItemId(GLOBAL_MESSAGE_SEARCH_LOAD_MORE_ITEM_ID)}
                    onClick={handleLoadMoreMessageResults}
                    className={cn(
                      'h-8 w-full rounded-[8px] text-xs font-medium hover:bg-muted/50 hover:text-foreground',
                      // The input keeps focus and forced colors drop the background, so outline the active row there.
                      active ? 'bg-muted/60 text-accent-foreground forced-colors:outline-2' : 'text-muted-foreground'
                    )}>
                    {isLoadingMoreMessageResults
                      ? t('common.loading')
                      : t('globalSearch.showMore', { count: messageLoadMoreCount })}
                  </Button>
                </div>
              )
            }}
            renderItem={(item) => (
              <GlobalMessageSearchRow
                item={item}
                active={item.id === activeItemId}
                language={i18n.language}
                query={deferredQuery}
                userName={userName}
                onMouseEnter={() => setActiveItemId(item.id)}
                onOpen={() => openMessagePanelItem(item)}
                onJump={() => jumpMessagePanelItem(item)}
              />
            )}
          />
        </div>
      </div>
    )

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 px-4 pt-4 pb-2">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={inputRef}
            value={query}
            {...searchInputCompositionHandlers}
            onChange={(event) => commitQueryValue(event.target.value)}
            onKeyDown={handleInputKeyDown}
            placeholder={placeholder}
            aria-label={placeholder}
            role="combobox"
            aria-expanded={isListboxVisible}
            aria-controls={isListboxVisible ? GLOBAL_SEARCH_LISTBOX_ID : undefined}
            aria-activedescendant={
              isListboxVisible && activeItemId ? getGlobalSearchOptionDomId(activeItemId) : undefined
            }
            spellCheck={false}
            className="h-10 rounded-xl border-border bg-background-subtle px-10 text-sm shadow-none placeholder:text-muted-foreground focus-visible:border-border-strong dark:bg-background-subtle"
          />
          {query && (
            <button
              type="button"
              aria-label={t('globalSearch.clear')}
              onClick={() => {
                setQuery('')
                setPanelMode('search')
                setMessagePreviewTarget(null)
                inputRef.current?.focus({ preventScroll: true })
              }}
              className="absolute top-1/2 right-2 flex size-7 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
              <X className="size-4" />
            </button>
          )}
        </div>

        {showSearchControls && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <SegmentedControl<GlobalSearchScope>
              size="sm"
              aria-label={t('globalSearch.filters.label')}
              value={isMessageSearchMode ? 'messages' : 'all'}
              onValueChange={handleSearchScopeChange}
              className={SEARCH_SCOPE_CONTROL_CLASS_NAME}
              options={[
                { value: 'all', label: t('globalSearch.filters.all') },
                { value: 'messages', label: t('globalSearch.messageSearch.entry') }
              ]}
            />
            {isMessageSearchMode ? (
              <>
                {!minimal &&
                  MESSAGE_SOURCE_FILTER_BUTTONS.map((filterOption) => (
                    <Button
                      key={filterOption}
                      type="button"
                      variant="ghost"
                      aria-label={`${t('globalSearch.messageSearch.sourceLabel')}: ${t(
                        getMessageSourceFilterLabelKey(filterOption)
                      )}`}
                      aria-pressed={messageSourceFilter === filterOption}
                      onClick={() => handleMessageSourceFilterSelect(filterOption)}
                      className={cn(
                        'h-7 rounded-[8px] px-2 text-xs font-medium text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                        messageSourceFilter === filterOption && 'bg-muted text-foreground hover:bg-muted'
                      )}>
                      {t(getMessageSourceFilterLabelKey(filterOption))}
                    </Button>
                  ))}
                <TimeFilterDropdown timeFilter={timeFilter} panelMode={panelMode} onSelect={handleTimeFilterSelect} />
              </>
            ) : (
              <>
                {searchFilters.map(({ filter: filterOption, label }) => (
                  <Button
                    key={filterOption}
                    type="button"
                    variant="ghost"
                    aria-label={`${t('globalSearch.filters.label')}: ${label}`}
                    aria-pressed={filter === filterOption}
                    onClick={() => handleFilterSelect(filterOption)}
                    className={cn(
                      'h-7 rounded-[8px] px-2 text-xs font-medium text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                      filter === filterOption && 'bg-muted text-foreground hover:bg-muted'
                    )}>
                    {label}
                  </Button>
                ))}
                <TimeFilterDropdown timeFilter={timeFilter} panelMode={panelMode} onSelect={handleTimeFilterSelect} />
              </>
            )}
          </div>
        )}
      </div>

      <div className={cn('min-h-0 flex-1', showSearchControls && 'border-t border-border-subtle')}>
        {isMessageSearchMode ? (
          messagePreviewTarget ? (
            <Suspense fallback={null}>
              <LazyGlobalSearchMessagePreviewPanel
                minimal={minimal}
                className="h-full min-w-0"
                searchQuery={deferredQuery}
                target={messagePreviewTarget}
                onClose={() => setMessagePreviewTarget(null)}
                onOpenMessage={openMessagePreviewMessage}
              />
            </Suspense>
          ) : (
            messageResultsContent
          )
        ) : isLoading && hasQuery ? (
          <GlobalSearchState label={t('common.loading')} />
        ) : error ? (
          <GlobalSearchState label={t('globalSearch.error')} />
        ) : showEmptyState ? (
          <GlobalSearchState label={hasQuery ? t('common.no_results') : recentHint} />
        ) : (
          <div className="relative h-full">
            <GroupedVirtualList
              ref={searchListRef}
              role="listbox"
              scrollerProps={{ id: GLOBAL_SEARCH_LISTBOX_ID }}
              groups={virtualGroups}
              estimateGroupHeaderSize={() => 28}
              estimateItemSize={(item) => {
                if (item.kind === 'message-parent') return 32
                if (item.kind === 'message') return 44
                return 52
              }}
              estimateGroupFooterSize={() => 36}
              contentProps={{ className: 'pt-1 pb-2' }}
              renderGroupHeader={(group) => <GlobalSearchGroupHeader minimal={minimal} group={group} />}
              renderGroupFooter={(footer, group) => {
                const footerId = getGlobalSearchFooterItemId(group.id, footer)
                return (
                  <GlobalSearchGroupFooter
                    footer={footer}
                    active={footerId === activeItemId}
                    domId={getGlobalSearchOptionDomId(footerId)}
                    onMouseEnter={() => setActiveItemId(footerId)}
                    onOpen={() => openGlobalSearchFooter(footer)}
                  />
                )
              }}
              renderItem={(item) =>
                item.kind === 'message-parent' ? (
                  <GlobalMessageSearchGroupHeader minimal={minimal} group={item.group} inset="nested" />
                ) : item.kind === 'message' ? (
                  <GlobalMessageSearchRow
                    item={item}
                    active={item.id === activeItemId}
                    inset="nested"
                    language={i18n.language}
                    query={deferredQuery}
                    userName={userName}
                    onMouseEnter={() => setActiveItemId(item.id)}
                    onOpen={() => void openPanelItem(item)}
                    onJump={() => jumpMessagePanelItem(item)}
                  />
                ) : (
                  <GlobalSearchRow
                    item={item}
                    active={item.id === activeItemId}
                    language={i18n.language}
                    query={deferredQuery}
                    onMouseEnter={() => setActiveItemId(item.id)}
                    onOpen={() => void openPanelItem(item)}
                  />
                )
              }
            />
            {shouldShowRecentHint && (
              <GlobalSearchRecentHint label={recentHint} offset={4 + 28 + selectableItems.length * 52 + 8} />
            )}
          </div>
        )}
      </div>

      {showSearchControls && (
        <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-border-subtle px-4 py-2 text-xs text-muted-foreground">
          <KbdGroup>
            <Kbd className="bg-muted text-muted-foreground shadow-none">↑↓</Kbd>
            <span>{t('globalSearch.keyboard.select')}</span>
          </KbdGroup>
          <KbdGroup>
            <Kbd className="bg-muted text-muted-foreground shadow-none">
              <CornerDownLeft className="size-3" />
            </Kbd>
            <span>{t('common.open')}</span>
          </KbdGroup>
          <KbdGroup>
            <Kbd className="bg-muted text-muted-foreground shadow-none">ESC</Kbd>
            <span>{t('common.close')}</span>
          </KbdGroup>
        </div>
      )}
      {editDialogTarget ? (
        <ResourceEditDialogHost
          target={editDialogTarget}
          onOpenChange={(open) => {
            if (!open) setEditDialogTarget(null)
          }}
        />
      ) : null}
    </div>
  )
}
