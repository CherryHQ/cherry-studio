import {
  type ComponentProps,
  type Dispatch,
  lazy,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  memo,
  Suspense,
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { HtmlArtifactPopupHost } from '@renderer/components/chat/HtmlArtifactPopupHost'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import { useChatBottomOverlayInset } from '@renderer/components/chat/layout/ChatViewportInsetContext'
import MultiSelectActionPopup from '@renderer/components/chat/messages/MultiSelectActionPopup'
import LoadingIcon from '@renderer/components/icons/LoadingIcon'
import SelectionContextMenu from '@renderer/components/SelectionContextMenu'
import { useAppEdition } from '@renderer/hooks/useAppEdition'
import { useTimer } from '@renderer/hooks/useTimer'
import { EVENT_NAMES, EventEmitter } from '@renderer/services/EventService'
import { removeSpecialCharactersForFileName } from '@renderer/utils/file'
import { dataUrlToBlob } from '@renderer/utils/image'
import { messagePartsAt } from '@renderer/utils/message/messagePartRows'
import { classNames } from '@renderer/utils/style'
import type { MultiModelMessageStyle } from '@shared/data/preference/preferenceTypes'
import type { CherryMessagePart } from '@shared/data/types/message'

import NarrowLayout from '../layout/NarrowLayout'
import { PartsProvider, usePartsMap } from './blocks/MessagePartsContext'
import { MessageListInitialLoading } from './layout/MessageListLoading'
import { MessagesContainer } from './layout/shared'
import MessageAnchorLine from './list/MessageAnchorLine'
import MessageGroup from './list/MessageGroup'
import { MessageListSearch } from './list/MessageListSearch'
import { MessageMountLeaseProvider, useMessageMountLeases } from './list/MessageMountLeaseContext'
import {
  MESSAGE_VIRTUAL_LIST_DEFAULT_BOTTOM_PADDING_PX,
  MESSAGE_VIRTUAL_LIST_DEFAULT_TOP_PADDING_PX,
  MessageVirtualList,
  type MessageVirtualListHandle
} from './list/MessageVirtualList'
import SelectionBox from './list/SelectionBox'
import {
  useAnyMessageListItemProcessing,
  useMessageListActions,
  useMessageListData,
  useMessageListMeta,
  useMessageListSelection,
  useMessageListUi,
  useMessageRenderConfig
} from './MessageListProvider'
import { ScheduledRunNavigationContext } from './ScheduledRunNavigationContext'
import { CHAT_CAPTURE_BACKDROP_VARIABLE, defaultMessageRenderConfig, type MessageListItem } from './types'
import {
  dispatchLocateMessage,
  highlightLocatedMessage,
  LOCATE_HIGHLIGHT_DURATION_MS,
  LOCATE_HIGHLIGHT_DELAY_MS
} from './utils/dispatchLocateMessage'
import { getLatestAssistantGroupKey, getMessageGroupKey, withHistoricalProcessGroups } from './utils/messageGroupKey'
import { shouldUseWideLayoutForMessageGroup } from './utils/messageGroupLayout'
import { getDirectAssistantModelsByUserId, shareDirectAssistantModelsByUserId } from './utils/messageListItem'
import { getScheduledRunReport } from './utils/scheduledRunReport'
import { createStableAnchorMessagesCache, stableAnchorMessages } from './utils/stableAnchorMessages'
import { stableGroupedMessages } from './utils/stableGroupedMessages'

const MULTI_SELECT_BOTTOM_PADDING_PX = 96
const MESSAGE_OUTLINE_LAYOUTS: MultiModelMessageStyle[] = ['horizontal', 'vertical', 'fold', 'grid']
const MessageOutline = lazy(() => import('./frame/MessageOutline'))
/** Max gutter the content yields on both sides as the column widens. The total
 * (base + max = 48px) exactly covers the rail's 32px hit strip + its margin, so
 * hover growth never touches the content nor does content enter the strip. */
const RAIL_GUTTER_MAX_PX = 24
/** Below this chat-column width the gutter is zero; the rail keeps its 8px hit strip. */
const RAIL_GUTTER_START_PX = 700
/** Width range over which the gutter and rail hit strip grow smoothly. */
const RAIL_GUTTER_FADE_PX = 120
const AFTER_MESSAGES = { key: 'after-messages' } as const
const EMPTY_LIVE_MESSAGE_IDS: readonly string[] = []
const EMPTY_PARTS_BY_MESSAGE_ID: Record<string, CherryMessagePart[]> = {}

/** Accepted deliveries are queued in main until the target Session is idle. */
function isQueuedSessionDeliveryMessage(message: MessageListItem): boolean {
  return message.role === 'user' && message.delivery?.status === 'accepted'
}

interface ActiveMessageOutline {
  messageId: string
  multiModelMessageStyle: MultiModelMessageStyle
}

type TopicImageRuntimeAction = 'copy' | 'export'

interface PendingTopicImageRuntimeAction {
  action: TopicImageRuntimeAction
  captureWidth?: number
  reject: (reason?: unknown) => void
  resolve: () => void
}

const pendingTopicImageActionsByTopic = new Map<string, PendingTopicImageRuntimeAction[]>()

function enqueuePendingTopicImageAction(topicId: string, action: PendingTopicImageRuntimeAction): void {
  const pendingActions = pendingTopicImageActionsByTopic.get(topicId) ?? []
  pendingActions.push(action)
  pendingTopicImageActionsByTopic.set(topicId, pendingActions)
}

function takePendingTopicImageActions(topicId: string): PendingTopicImageRuntimeAction[] {
  const pendingActions = pendingTopicImageActionsByTopic.get(topicId)
  if (!pendingActions) return []

  pendingTopicImageActionsByTopic.delete(topicId)
  return pendingActions
}

function rejectPendingTopicImageActions(topicId: string, reason: unknown): void {
  for (const pendingAction of takePendingTopicImageActions(topicId)) {
    pendingAction.reject(reason)
  }
}

function getMessageElementLayout(element: HTMLElement): MultiModelMessageStyle {
  return MESSAGE_OUTLINE_LAYOUTS.find((layout) => element.classList.contains(layout)) ?? 'fold'
}

type MessageGroupLayerProps = ComponentProps<typeof MessageGroup> & {
  groupKey: string
  isLive: boolean
  narrowMode: boolean
  railGutterPx: number
  sidePaddingPx: number
  messageEndInsetPx: number
  messageHead?: ReactNode
  messageFooter?: {
    messageId: string
    content: ReactNode
  }
}

function MessageGroupLayer({
  groupKey,
  isLive,
  narrowMode,
  railGutterPx,
  sidePaddingPx,
  messageEndInsetPx,
  messageHead,
  messageFooter,
  messages,
  partsByMessageId,
  ...messageGroupProps
}: MessageGroupLayerProps) {
  return (
    <PartsProvider value={partsByMessageId ?? null}>
      <NarrowLayout
        narrowMode={narrowMode}
        withSidePadding
        // The gutter is mirrored on the left so the column stays
        // centred and both margins match as the gutter grows.
        style={{
          paddingLeft: sidePaddingPx + railGutterPx,
          paddingRight: sidePaddingPx + messageEndInsetPx + railGutterPx
        }}>
        {messageHead}
        <MessageGroup
          key={groupKey}
          {...messageGroupProps}
          messages={messages}
          partsByMessageId={partsByMessageId}
          messageFooter={messageFooter}
        />
      </NarrowLayout>
    </PartsProvider>
  )
}

function groupPartsShallowEqual(
  previous: MessageGroupLayerProps['partsByMessageId'],
  next: MessageGroupLayerProps['partsByMessageId'],
  messages: MessageGroupLayerProps['messages']
): boolean {
  if (previous === next) return true
  return messages.every((message) => messagePartsAt(previous, message.id) === messagePartsAt(next, message.id))
}

/**
 * One component identity owns both sealed history and the mutable live tail.
 * A boundary transition must update a group without remounting its stateful
 * markdown and code-block descendants.
 *
 * Live groups always update. Historical groups compare only their own parts,
 * so rebuilding the map container does not invalidate unrelated history.
 * The per-group layout callback identity is deliberately ignored because the
 * virtual item key guarantees that it closes over the same group.
 */
const MessageLayer = memo(MessageGroupLayer, (previous, next) => {
  if (previous.isLive || next.isLive) return false
  return (
    previous.groupKey === next.groupKey &&
    previous.narrowMode === next.narrowMode &&
    previous.railGutterPx === next.railGutterPx &&
    previous.sidePaddingPx === next.sidePaddingPx &&
    previous.messageEndInsetPx === next.messageEndInsetPx &&
    previous.messages === next.messages &&
    groupPartsShallowEqual(previous.partsByMessageId, next.partsByMessageId, next.messages) &&
    previous.captureMode === next.captureMode &&
    previous.quoteTopicId === next.quoteTopicId &&
    previous.registerMessageElement === next.registerMessageElement &&
    previous.isLatestAssistantGroup === next.isLatestAssistantGroup &&
    previous.directAssistantModelsByUserId === next.directAssistantModelsByUserId &&
    previous.messageTail === next.messageTail &&
    previous.messageHead === next.messageHead &&
    previous.aiDisclaimer === next.aiDisclaimer &&
    previous.messageFooter?.messageId === next.messageFooter?.messageId &&
    previous.messageFooter?.content === next.messageFooter?.content
  )
})

interface MessageListDeps {
  clearTimeoutTimer: ReturnType<typeof useTimer>['clearTimeoutTimer']
  copyImage: ReturnType<typeof useMessageListActions>['copyImage']
  hasOlder: boolean
  imageExportFileName: ReturnType<typeof useMessageListMeta>['imageExportFileName']
  isInitialLoading: ReturnType<typeof useMessageListData>['isInitialLoading']
  loadOlder?: () => void
  loadOlderDelayMs: ReturnType<typeof useMessageListData>['loadOlderDelayMs']
  loadingResetDelayMs: ReturnType<typeof useMessageListData>['loadingResetDelayMs']
  messageById: Map<string, MessageListItem>
  messageElements: RefObject<Map<string, HTMLElement>>
  messageListRef: RefObject<MessageVirtualListHandle | null>
  saveImage: ReturnType<typeof useMessageListActions>['saveImage']
  scheduledNavigation: unknown
  scrollContainerRef: RefObject<HTMLDivElement | null>
  setActiveAnchorMessageId: Dispatch<SetStateAction<string | null>>
  setActiveOutline: Dispatch<SetStateAction<ActiveMessageOutline | null>>
  setIsLoadingMore: Dispatch<SetStateAction<boolean>>
  setTimeoutTimer: ReturnType<typeof useTimer>['setTimeoutTimer']
  setTopicImageCaptureActions: Dispatch<SetStateAction<PendingTopicImageRuntimeAction[]>>
  shouldTrackAnchorPosition: boolean
  shouldTrackMessageOutline: boolean
  topicId: string
  topicImageCaptureActionsRef: RefObject<PendingTopicImageRuntimeAction[]>
}

function createMessageListActions(depsRef: { current: MessageListDeps }) {
  let reportHighlight: {
    ids: string[]
    startedAt: number
    cleanups: Map<string, () => void>
  } | null = null
  let activeMessageOutlineFrame: number | null = null
  let activeAnchorFrame: number | null = null
  let isLoadingMore = false

  const cancelReportHighlight = () => {
    const { clearTimeoutTimer } = depsRef.current
    clearTimeoutTimer('scheduled-report-highlight')
    clearTimeoutTimer('scheduled-report-end')
    reportHighlight?.cleanups.forEach((cleanup) => cleanup())
    reportHighlight = null
  }

  const updateReportHighlight = (id: string, element: HTMLElement | null) => {
    const active = reportHighlight
    if (!active) return
    const index = active.ids.indexOf(id)
    if (index < 0) return
    active.cleanups.get(id)?.()
    active.cleanups.delete(id)
    const elapsed = performance.now() - active.startedAt
    if (element && elapsed < LOCATE_HIGHLIGHT_DURATION_MS) {
      active.cleanups.set(id, highlightLocatedMessage(element, index === 0, index === active.ids.length - 1, elapsed))
    }
  }

  const registerMessageElement = (id: string, element: HTMLElement | null) => {
    const { messageElements } = depsRef.current
    if (element) {
      messageElements.current.set(id, element)
    } else {
      messageElements.current.delete(id)
    }
    updateReportHighlight(id, element)
  }

  const getMessageElement = (id: string) => depsRef.current.messageElements.current.get(id) ?? null

  const scrollToBottom = () => {
    depsRef.current.messageListRef.current?.scrollToBottom()
  }

  const scrollToMessageById = (messageId: string) => {
    const { messageById, messageListRef, scheduledNavigation, setTimeoutTimer } = depsRef.current
    const target = messageById.get(messageId)
    if (!target) return
    cancelReportHighlight()
    const key = getMessageGroupKey(target)
    if (scheduledNavigation && getScheduledRunReport(target)) {
      setTimeoutTimer(
        'scheduled-report-highlight',
        () => {
          // Determine turn boundaries from data, not the subset mounted by the virtualizer.
          const ids: string[] = []
          for (const message of depsRef.current.messageById.values()) {
            if (!ids.length) {
              if (message.id !== messageId) continue
            } else if (message.role !== 'assistant' || message.isContextBoundary) break
            ids.push(message.id)
          }
          reportHighlight = { ids, startedAt: performance.now(), cleanups: new Map() }
          for (const id of ids) updateReportHighlight(id, getMessageElement(id))
          setTimeoutTimer('scheduled-report-end', cancelReportHighlight, LOCATE_HIGHLIGHT_DURATION_MS)
        },
        LOCATE_HIGHLIGHT_DELAY_MS
      )
      messageListRef.current?.scrollToKey(key, 'start', 'instant')
    } else {
      messageListRef.current?.scrollToKey(key, 'start')
    }
  }

  const scrollToOutlineElement = (element: HTMLElement) => {
    depsRef.current.messageListRef.current?.scrollToElement(element)
  }

  const scrollToRange = (range: Range) => {
    depsRef.current.messageListRef.current?.scrollToRange(range)
  }

  const getOuterScroller = () => depsRef.current.messageListRef.current?.getScrollElement() ?? null

  const updateActiveMessageOutline = () => {
    const {
      messageById,
      messageElements,
      messageListRef,
      scrollContainerRef,
      setActiveOutline,
      shouldTrackMessageOutline
    } = depsRef.current
    if (!shouldTrackMessageOutline) {
      setActiveOutline((current) => (current ? null : current))
      return
    }

    const scrollElement = scrollContainerRef.current ?? messageListRef.current?.getScrollElement()
    if (!scrollElement) {
      setActiveOutline(null)
      return
    }

    const containerRect = scrollElement.getBoundingClientRect()
    const viewportCenter = containerRect.top + containerRect.height / 2
    let bestMatch: { messageId: string; multiModelMessageStyle: MultiModelMessageStyle; distance: number } | null = null

    for (const [messageId, element] of messageElements.current) {
      const message = messageById.get(messageId)
      if (!message) {
        messageElements.current.delete(messageId)
        continue
      }
      if (message.role !== 'assistant' || message.isContextBoundary) continue

      if (!element.isConnected || !scrollElement.contains(element)) {
        messageElements.current.delete(messageId)
        continue
      }

      const rect = element.getBoundingClientRect()
      const visibleHeight = Math.min(rect.bottom, containerRect.bottom) - Math.max(rect.top, containerRect.top)
      if (visibleHeight <= 0) continue

      const distance =
        rect.top <= viewportCenter && rect.bottom >= viewportCenter
          ? 0
          : Math.min(Math.abs(rect.top - viewportCenter), Math.abs(rect.bottom - viewportCenter))

      if (!bestMatch || distance < bestMatch.distance) {
        bestMatch = {
          messageId: message.id,
          multiModelMessageStyle: getMessageElementLayout(element),
          distance
        }
      }
    }

    setActiveOutline((current) => {
      if (
        current?.messageId === bestMatch?.messageId &&
        current?.multiModelMessageStyle === bestMatch?.multiModelMessageStyle
      ) {
        return current
      }
      return bestMatch
        ? {
            messageId: bestMatch.messageId,
            multiModelMessageStyle: bestMatch.multiModelMessageStyle
          }
        : null
    })
  }

  const requestActiveMessageOutlineUpdate = () => {
    if (activeMessageOutlineFrame !== null) return

    activeMessageOutlineFrame = requestAnimationFrame(() => {
      activeMessageOutlineFrame = null
      updateActiveMessageOutline()
    })
  }

  const cancelActiveMessageOutlineUpdate = () => {
    if (activeMessageOutlineFrame === null) return
    cancelAnimationFrame(activeMessageOutlineFrame)
    activeMessageOutlineFrame = null
  }

  // Anchor rail counterpart of the outline tracker: resolve the message near
  // the viewport top (any role) so the rail can darken the current turn's tick.
  // Top-aligned so a turn jumped to via its tick immediately reads as current;
  // at the very bottom the last turn wins regardless of its height.
  const updateActiveAnchorMessage = () => {
    const {
      messageById,
      messageElements,
      messageListRef,
      scrollContainerRef,
      setActiveAnchorMessageId,
      shouldTrackAnchorPosition
    } = depsRef.current
    if (!shouldTrackAnchorPosition) return
    if (messageListRef.current?.isFollowing()) {
      setActiveAnchorMessageId(null)
      return
    }

    const list = messageListRef.current
    const scrollElement = scrollContainerRef.current ?? list?.getScrollElement()
    if (!list || !scrollElement) return

    const containerRect = scrollElement.getBoundingClientRect()
    const atBottom = list.getDistanceToBottom() <= 2
    // The reading line sits near the viewport top (so a turn jumped to via its
    // tick immediately reads as current); at the very bottom it clamps to the
    // bottom edge so the last turn wins regardless of its height.
    const readingLineY = atBottom
      ? containerRect.bottom - 1
      : containerRect.top + Math.min(120, containerRect.height * 0.25)
    let bestMatch: { messageId: string; distance: number } | null = null

    for (const [messageId, element] of messageElements.current) {
      const message = messageById.get(messageId)
      if (!message || message.isContextBoundary) continue
      if (!element.isConnected || !scrollElement.contains(element)) continue

      const rect = element.getBoundingClientRect()
      const visibleHeight = Math.min(rect.bottom, containerRect.bottom) - Math.max(rect.top, containerRect.top)
      if (visibleHeight <= 0) continue

      const distance =
        rect.top <= readingLineY && rect.bottom >= readingLineY
          ? 0
          : Math.min(Math.abs(rect.top - readingLineY), Math.abs(rect.bottom - readingLineY))

      if (!bestMatch || distance < bestMatch.distance) {
        bestMatch = { messageId, distance }
      }
    }

    const nextId = bestMatch?.messageId ?? null
    setActiveAnchorMessageId((current) => (current === nextId ? current : nextId))
  }

  const requestActiveAnchorUpdate = () => {
    if (activeAnchorFrame !== null) return
    activeAnchorFrame = requestAnimationFrame(() => {
      activeAnchorFrame = null
      updateActiveAnchorMessage()
    })
  }

  const cancelActiveAnchorUpdate = () => {
    if (activeAnchorFrame === null) return
    cancelAnimationFrame(activeAnchorFrame)
    activeAnchorFrame = null
  }

  const loadMoreMessages = () => {
    const { hasOlder, loadOlder, loadOlderDelayMs, loadingResetDelayMs, setIsLoadingMore, setTimeoutTimer } =
      depsRef.current
    if (!hasOlder || isLoadingMore || !loadOlder) return
    isLoadingMore = true
    setIsLoadingMore(true)
    setTimeoutTimer(
      'message-list-load-older',
      () => {
        try {
          depsRef.current.loadOlder?.()
        } finally {
          setTimeoutTimer(
            'message-list-load-older-spinner',
            () => {
              isLoadingMore = false
              depsRef.current.setIsLoadingMore(false)
            },
            loadingResetDelayMs
          )
        }
      },
      loadOlderDelayMs
    )
  }

  const executeTopicImageAction = async (
    action: TopicImageRuntimeAction,
    captureRef: RefObject<HTMLElement | null>
  ) => {
    const { copyImage, imageExportFileName, saveImage } = depsRef.current
    const { exportService } = await import('@renderer/services/ExportService')

    if (action === 'copy') {
      const imageData = await exportService.captureScrollableAsDataUrl(captureRef, CHAT_CAPTURE_BACKDROP_VARIABLE)
      const blob = imageData ? dataUrlToBlob(imageData) : null
      if (!blob) {
        throw new Error('Failed to capture topic image')
      }
      await copyImage?.(blob)
      return
    }

    if (!imageExportFileName || !saveImage) {
      throw new Error('Topic image export is unavailable')
    }

    const imageData = await exportService.captureScrollableAsDataUrl(captureRef, CHAT_CAPTURE_BACKDROP_VARIABLE)
    if (!imageData) {
      throw new Error('Failed to capture topic image')
    }

    const saved = await saveImage(removeSpecialCharactersForFileName(imageExportFileName), imageData)
    if (saved === false) {
      throw new Error('Failed to save topic image')
    }
  }

  const enqueueTopicImageCaptureAction = (action: TopicImageRuntimeAction) => {
    return new Promise<void>((resolve, reject) => {
      const { scrollContainerRef, setTopicImageCaptureActions, topicImageCaptureActionsRef } = depsRef.current
      const scrollContainer = scrollContainerRef.current
      // Feed the clone the page's rendered .narrow-mode width — the scroll
      // container's clientWidth (scrollbar + rail gutter) squeezes its column.
      const narrowWidth = scrollContainer?.querySelector<HTMLElement>('.narrow-mode')?.getBoundingClientRect().width
      const captureWidth =
        (narrowWidth && Math.ceil(narrowWidth)) ||
        scrollContainer?.clientWidth ||
        scrollContainer?.getBoundingClientRect().width ||
        undefined
      const captureAction = { action, captureWidth, reject, resolve }
      setTopicImageCaptureActions((current) => {
        const nextActions = [...current, captureAction]
        topicImageCaptureActionsRef.current = nextActions
        return nextActions
      })
    })
  }

  const runTopicImageAction = async (action: TopicImageRuntimeAction) => {
    const { isInitialLoading, scrollContainerRef, topicId } = depsRef.current
    if (isInitialLoading || !scrollContainerRef.current) {
      return new Promise<void>((resolve, reject) => {
        enqueuePendingTopicImageAction(topicId, { action, reject, resolve })
      })
    }

    await enqueueTopicImageCaptureAction(action)
  }

  const flushPendingTopicImageAction = () => {
    const { isInitialLoading, scrollContainerRef, topicId } = depsRef.current
    if (isInitialLoading || !scrollContainerRef.current) return

    for (const pendingAction of takePendingTopicImageActions(topicId)) {
      void enqueueTopicImageCaptureAction(pendingAction.action).then(pendingAction.resolve, pendingAction.reject)
    }
  }

  const handleScrollContainerReady = (element: HTMLDivElement) => {
    depsRef.current.scrollContainerRef.current = element
    flushPendingTopicImageAction()
  }

  return {
    cancelReportHighlight,
    registerMessageElement,
    getMessageElement,
    scrollToBottom,
    scrollToMessageById,
    scrollToOutlineElement,
    scrollToRange,
    getOuterScroller,
    requestActiveMessageOutlineUpdate,
    cancelActiveMessageOutlineUpdate,
    requestActiveAnchorUpdate,
    cancelActiveAnchorUpdate,
    loadMoreMessages,
    executeTopicImageAction,
    runTopicImageAction,
    flushPendingTopicImageAction,
    handleScrollContainerReady
  }
}

interface MessageListProps {
  enableSearch?: boolean
  showAiDisclaimer?: boolean
  scrollPositionKey?: string
}

const MessageList = ({ enableSearch = false, showAiDisclaimer = false, scrollPositionKey }: MessageListProps) => {
  const { t } = useTranslation()
  const edition = useAppEdition()
  const data = useMessageListData()
  const actions = useMessageListActions()
  const meta = useMessageListMeta()
  const renderConfig = useMessageRenderConfig() ?? defaultMessageRenderConfig
  const selection = useMessageListSelection()
  const messageUi = useMessageListUi()
  const partsByMessageId = usePartsMap()
  // The rail gutter lives in the chat layout context (single source of truth) so
  // the composer yields the same right-hand space and stays aligned with the
  // message column; this component both writes it (via the resize observer
  // below) and renders from it.
  const { setForceWideLayout, railGutterPx, setRailGutterPx, sidePaddingPx, messageEndInsetPx } = useChatLayoutMode()
  const {
    topic,
    beforeList,
    afterMessages,
    messageHead,
    messageTail,
    messageFooters,
    hasOlder = false,
    messageNavigation
  } = data
  const historicalProcessCache = useRef(new WeakMap<MessageListItem, MessageListItem>())
  const hydratedMessages = useMemo(
    () => withHistoricalProcessGroups(data.messages, partsByMessageId, historicalProcessCache.current),
    [data.messages, partsByMessageId]
  )
  const messages = useMemo(
    () => hydratedMessages.filter((message) => !isQueuedSessionDeliveryMessage(message)),
    [hydratedMessages]
  )
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const { setTimeoutTimer, clearTimeoutTimer } = useTimer()
  const isMultiSelectMode = selection?.isMultiSelectMode ?? false
  const selectedMessageIds = selection?.selectedMessageIds ?? []
  const [activeOutline, setActiveOutline] = useState<ActiveMessageOutline | null>(null)
  const [activeAnchorMessageId, setActiveAnchorMessageId] = useState<string | null>(null)
  const bottomOverlayInsets = useChatBottomOverlayInset()

  // The gutter follows column width and the anchor preference, independently
  // of turn count, so mounting the rail does not shift the content.

  const messageListRef = useRef<MessageVirtualListHandle | null>(null)
  const messageListScopeRef = useRef<HTMLDivElement | null>(null)
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const topicImageCaptureRef = useRef<HTMLDivElement | null>(null)
  const messageElements = useRef<Map<string, HTMLElement>>(new Map())
  const { leasedMessageIds, acquireMessageMountLease } = useMessageMountLeases()
  const [groupLayoutOverrides, setGroupLayoutOverrides] = useState<Record<string, MultiModelMessageStyle>>({})
  const [topicImageCaptureActions, setTopicImageCaptureActions] = useState<PendingTopicImageRuntimeAction[]>([])
  const topicImageCaptureActionsRef = useRef<PendingTopicImageRuntimeAction[]>([])

  const previousGroups = useRef<ReturnType<typeof stableGroupedMessages>>(undefined)
  const { entries: groupedMessages, indexByKey } = useMemo(() => {
    const groups = stableGroupedMessages(messages, previousGroups.current)
    previousGroups.current = groups
    return groups
  }, [messages])
  const listItems = useMemo(
    () => (afterMessages ? [...groupedMessages, AFTER_MESSAGES] : groupedMessages),
    [afterMessages, groupedMessages]
  )
  const leasedGroupKeys = useMemo(() => {
    if (leasedMessageIds.length === 0) return []

    const leasedIds = new Set(leasedMessageIds)
    return groupedMessages.flatMap(([groupKey, groupMessages]) =>
      groupMessages.some((message) => leasedIds.has(message.id)) ? [groupKey] : []
    )
  }, [groupedMessages, leasedMessageIds])
  // Streaming allocates a fresh `messages` array per chunk, so the anchor rail
  // needs a projection that only changes when its topology does — otherwise its
  // `memo` never bails and every chunk re-renders all of its ticks.
  const anchorMessagesCacheRef = useRef(createStableAnchorMessagesCache())
  const anchorMessages = useMemo(() => stableAnchorMessages(messages, anchorMessagesCacheRef.current), [messages])
  const messageById = useMemo(() => new Map(messages.map((message) => [message.id, message])), [messages])
  const directAssistantModelsByUserIdRef = useRef<ReturnType<typeof getDirectAssistantModelsByUserId> | undefined>(
    undefined
  )
  const directAssistantModelsByUserId = useMemo(() => {
    const next = getDirectAssistantModelsByUserId(messages)
    const shared = shareDirectAssistantModelsByUserId(directAssistantModelsByUserIdRef.current, next)
    directAssistantModelsByUserIdRef.current = shared
    return shared
  }, [messages])
  const latestAssistantGroupKey = useMemo(() => getLatestAssistantGroupKey(messages), [messages])
  const latestAssistantGroupMessages = useMemo(
    () =>
      latestAssistantGroupKey
        ? (groupedMessages
            .find(([key]) => key === latestAssistantGroupKey)?.[1]
            .filter((message) => message.role === 'assistant') ?? [])
        : [],
    [groupedMessages, latestAssistantGroupKey]
  )
  const isLatestAssistantGroupProcessing = useAnyMessageListItemProcessing(latestAssistantGroupMessages)
  const aiDisclaimer =
    showAiDisclaimer && edition === 'cn' && !isLatestAssistantGroupProcessing
      ? t('chat.input.ai_disclaimer')
      : undefined
  const streamingLayers = data.streamingLayers
  const liveMessageIds = streamingLayers?.liveMessageIds ?? EMPTY_LIVE_MESSAGE_IDS
  const liveMessageIdSet = useMemo(() => new Set(liveMessageIds), [liveMessageIds])
  const isSearchStreaming = useMemo(
    () => liveMessageIds.length > 0 || messages.some((message) => message.status === 'pending'),
    [liveMessageIds.length, messages]
  )
  const firstLiveGroupIndex = useMemo(() => {
    if (!streamingLayers) return 0
    let first = groupedMessages.length
    for (const id of liveMessageIds) {
      const message = messageById.get(id)
      if (message) first = Math.min(first, indexByKey.get(getMessageGroupKey(message)) ?? first)
    }
    return first
  }, [groupedMessages.length, indexByKey, liveMessageIds, messageById, streamingLayers])
  const { bindRuntime, copyImage, loadOlder, saveImage } = actions
  const useWideMessageLayout = useMemo(
    () =>
      groupedMessages.some(([key, groupMessages]) =>
        shouldUseWideLayoutForMessageGroup(
          groupMessages,
          (messageId) => {
            const uiState = messageUi.getMessageUiState?.(messageId) ?? {}
            return {
              ...uiState,
              multiModelMessageStyle: groupLayoutOverrides[key] ?? uiState.multiModelMessageStyle
            }
          },
          renderConfig.multiModelMessageStyle,
          isMultiSelectMode
        )
      ),
    [groupLayoutOverrides, groupedMessages, isMultiSelectMode, messageUi, renderConfig.multiModelMessageStyle]
  )
  const messageListNarrowMode = renderConfig.narrowMode && !useWideMessageLayout
  const shouldTrackMessageOutline = renderConfig.showMessageOutline && !isMultiSelectMode
  const shouldTrackAnchorPosition = messageNavigation === 'anchor'
  const scheduledNavigation = use(ScheduledRunNavigationContext)

  const [depsRef] = useState<{ current: MessageListDeps }>(() => ({
    current: {
      clearTimeoutTimer,
      copyImage,
      hasOlder,
      imageExportFileName: meta.imageExportFileName,
      isInitialLoading: data.isInitialLoading,
      loadOlder,
      loadOlderDelayMs: data.loadOlderDelayMs,
      loadingResetDelayMs: data.loadingResetDelayMs,
      messageById,
      messageElements,
      messageListRef,
      saveImage,
      scheduledNavigation,
      scrollContainerRef,
      setActiveAnchorMessageId,
      setActiveOutline,
      setIsLoadingMore,
      setTimeoutTimer,
      setTopicImageCaptureActions,
      shouldTrackAnchorPosition,
      shouldTrackMessageOutline,
      topicId: topic.id,
      topicImageCaptureActionsRef
    }
  }))
  useLayoutEffect(() => {
    depsRef.current = {
      clearTimeoutTimer,
      copyImage,
      hasOlder,
      imageExportFileName: meta.imageExportFileName,
      isInitialLoading: data.isInitialLoading,
      loadOlder,
      loadOlderDelayMs: data.loadOlderDelayMs,
      loadingResetDelayMs: data.loadingResetDelayMs,
      messageById,
      messageElements,
      messageListRef,
      saveImage,
      scheduledNavigation,
      scrollContainerRef,
      setActiveAnchorMessageId,
      setActiveOutline,
      setIsLoadingMore,
      setTimeoutTimer,
      setTopicImageCaptureActions,
      shouldTrackAnchorPosition,
      shouldTrackMessageOutline,
      topicId: topic.id,
      topicImageCaptureActionsRef
    }
  }, [
    clearTimeoutTimer,
    copyImage,
    data.isInitialLoading,
    data.loadOlderDelayMs,
    data.loadingResetDelayMs,
    depsRef,
    hasOlder,
    loadOlder,
    messageById,
    meta.imageExportFileName,
    saveImage,
    scheduledNavigation,
    setTimeoutTimer,
    shouldTrackAnchorPosition,
    shouldTrackMessageOutline,
    topic.id
  ])
  const [listActions] = useState(() => createMessageListActions(depsRef))

  useEffect(() => {
    setForceWideLayout(useWideMessageLayout)
    return () => setForceWideLayout(false)
  }, [setForceWideLayout, useWideMessageLayout])

  useEffect(() => listActions.cancelReportHighlight, [listActions, topic.id])

  const messageMountLeaseContextValue = useMemo(
    () => ({
      acquireMessageMountLease,
      getRenderedMessageElement: listActions.getMessageElement
    }),
    [acquireMessageMountLease, listActions]
  )

  useEffect(() => {
    const topicId = topic.id
    return () => {
      const cancelReason = new Error('Topic image export was cancelled')
      rejectPendingTopicImageActions(topicId, cancelReason)
      for (const pendingAction of topicImageCaptureActionsRef.current) {
        pendingAction.reject(cancelReason)
      }
      topicImageCaptureActionsRef.current = []
    }
  }, [topic.id])

  const activeTopicImageCaptureAction = topicImageCaptureActions[0] ?? null

  useEffect(() => {
    topicImageCaptureActionsRef.current = topicImageCaptureActions
  }, [topicImageCaptureActions])

  useEffect(() => {
    if (!activeTopicImageCaptureAction || !topicImageCaptureRef.current) return

    let cancelled = false
    let secondFrame: number | undefined
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        if (cancelled) return

        void listActions
          .executeTopicImageAction(activeTopicImageCaptureAction.action, topicImageCaptureRef)
          .then(activeTopicImageCaptureAction.resolve, activeTopicImageCaptureAction.reject)
          .finally(() => {
            if (cancelled) return

            setTopicImageCaptureActions((current) => {
              const nextActions =
                current[0] === activeTopicImageCaptureAction
                  ? current.slice(1)
                  : current.filter((captureAction) => captureAction !== activeTopicImageCaptureAction)
              topicImageCaptureActionsRef.current = nextActions
              return nextActions
            })
          })
      })
    })

    return () => {
      cancelled = true
      cancelAnimationFrame(firstFrame)
      if (secondFrame !== undefined) {
        cancelAnimationFrame(secondFrame)
      }
    }
  }, [activeTopicImageCaptureAction, listActions])

  useEffect(() => {
    scrollContainerRef.current = (messageListRef.current?.getScrollElement() as HTMLDivElement | null) ?? null
    listActions.flushPendingTopicImageAction()
  }, [data.isInitialLoading, groupedMessages, listActions, topic.id])

  useEffect(() => {
    if (shouldTrackMessageOutline) {
      listActions.requestActiveMessageOutlineUpdate()
      return
    }
    listActions.cancelActiveMessageOutlineUpdate()
    setActiveOutline((current) => (current ? null : current))
  }, [groupedMessages, listActions, shouldTrackMessageOutline])

  useEffect(() => listActions.cancelActiveMessageOutlineUpdate, [listActions])

  useEffect(() => {
    if (!shouldTrackMessageOutline) return
    const scrollElement = messageListRef.current?.getScrollElement()
    if (!scrollElement) return

    const handleOutlineUpdate = listActions.requestActiveMessageOutlineUpdate
    scrollElement.addEventListener('scroll', handleOutlineUpdate, { passive: true })
    window.addEventListener('resize', handleOutlineUpdate)

    return () => {
      scrollElement.removeEventListener('scroll', handleOutlineUpdate)
      window.removeEventListener('resize', handleOutlineUpdate)
    }
  }, [data.isInitialLoading, data.listKey, listActions, shouldTrackMessageOutline, topic.id])

  useEffect(() => {
    if (!shouldTrackAnchorPosition) {
      setRailGutterPx(0)
      return
    }
    const scrollElement = messageListRef.current?.getScrollElement()
    if (!scrollElement) return

    const updateRailGutter = () => {
      // Continuous gutter growth keeps messages and composer aligned without
      // jumps; narrow columns keep their base padding and an 8px rail hit strip.
      const ramp = (scrollElement.clientWidth - RAIL_GUTTER_START_PX) / RAIL_GUTTER_FADE_PX
      const gutter = Math.round(Math.max(0, Math.min(1, ramp)) * RAIL_GUTTER_MAX_PX)
      setRailGutterPx(gutter)
    }
    updateRailGutter()
    const resizeObserver = new ResizeObserver(updateRailGutter)
    resizeObserver.observe(scrollElement)

    scrollElement.addEventListener('scroll', listActions.requestActiveAnchorUpdate, { passive: true })
    window.addEventListener('resize', listActions.requestActiveAnchorUpdate)

    // The layout owner survives topic switches, so preserve its width-derived gutter.
    return () => {
      resizeObserver.disconnect()
      scrollElement.removeEventListener('scroll', listActions.requestActiveAnchorUpdate)
      window.removeEventListener('resize', listActions.requestActiveAnchorUpdate)
    }
  }, [data.isInitialLoading, data.listKey, listActions, setRailGutterPx, shouldTrackAnchorPosition, topic.id])

  useEffect(() => {
    if (shouldTrackAnchorPosition) {
      listActions.requestActiveAnchorUpdate()
    } else {
      setActiveAnchorMessageId(null)
    }
  }, [groupedMessages, listActions, messageById, shouldTrackAnchorPosition])

  useEffect(() => listActions.cancelActiveAnchorUpdate, [listActions, shouldTrackAnchorPosition])

  useEffect(() => {
    return bindRuntime?.({
      scrollToBottom: () => listActions.scrollToBottom(),
      locateMessage: (messageId) => listActions.scrollToMessageById(messageId),
      copyTopicImage: () => listActions.runTopicImageAction('copy'),
      exportTopicImage: () => listActions.runTopicImageAction('export')
    })
  }, [bindRuntime, listActions])

  useEffect(() => {
    if (!actions.bindMessageRuntime) return
    return EventEmitter.on(EVENT_NAMES.LOCATE_QUOTED_MESSAGE, (messageId) => {
      if (typeof messageId !== 'string' || !depsRef.current.messageById.has(messageId)) return
      dispatchLocateMessage({ locateMessage: listActions.scrollToMessageById }, messageId, true)
    })
  }, [actions.bindMessageRuntime, depsRef, listActions])

  const keepMountedKeys = useMemo(() => {
    const keys = new Set<string>()
    if (isLatestAssistantGroupProcessing && latestAssistantGroupKey) keys.add(latestAssistantGroupKey)
    for (const key of leasedGroupKeys) keys.add(key)
    return [...keys]
  }, [leasedGroupKeys, latestAssistantGroupKey, isLatestAssistantGroupProcessing])

  if (data.isInitialLoading && (messages.length === 0 || data.isMessagesStale)) {
    return <MessageListInitialLoading />
  }

  const activeOutlineMessage = activeOutline
    ? messages.find((message) => message.id === activeOutline.messageId)
    : undefined
  const defaultBottomPadding = isMultiSelectMode
    ? MULTI_SELECT_BOTTOM_PADDING_PX
    : MESSAGE_VIRTUAL_LIST_DEFAULT_BOTTOM_PADDING_PX
  const bottomPadding =
    bottomOverlayInsets == null
      ? defaultBottomPadding
      : Math.max(bottomOverlayInsets.contentBottomPadding, isMultiSelectMode ? defaultBottomPadding : 0)
  const scrollerBottomMargin = bottomOverlayInsets?.scrollerBottomMargin ?? 0
  const topPadding = MESSAGE_VIRTUAL_LIST_DEFAULT_TOP_PADDING_PX
  const topicImageCaptureWidth = activeTopicImageCaptureAction?.captureWidth

  const messageList = (
    <MessagesContainer
      id="messages"
      className={classNames(['messages-container', { 'multi-select-mode': isMultiSelectMode }])}
      key={data.listKey}>
      {beforeList && (
        <NarrowLayout
          narrowMode={messageListNarrowMode}
          withSidePadding
          className="shrink-0"
          style={{
            paddingLeft: sidePaddingPx + railGutterPx,
            paddingRight: sidePaddingPx + messageEndInsetPx + railGutterPx
          }}>
          {beforeList}
        </NarrowLayout>
      )}
      {enableSearch && (
        <MessageListSearch
          messages={messages}
          partsByMessageId={partsByMessageId ?? EMPTY_PARTS_BY_MESSAGE_ID}
          renderUserTextAsMarkdown={renderConfig.renderInputMessageAsMarkdown}
          keepIntermediateAssistantText={renderConfig.keepIntermediateAssistantText}
          excludedMessageIds={liveMessageIdSet}
          isStreaming={isSearchStreaming}
          locateMessage={listActions.scrollToMessageById}
          scrollToRange={listActions.scrollToRange}
          getOuterScroller={listActions.getOuterScroller}
          scopeRef={messageListScopeRef}
        />
      )}
      <SelectionContextMenu
        openBrowserUrl={actions.openBrowserUrl}
        quoteTopicId={actions.locateMessage ? topic.id : undefined}
        replyDisabled={isMultiSelectMode}>
        <div ref={messageListScopeRef} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <MessageVirtualList
            handleRef={messageListRef}
            items={listItems}
            getItemKey={(item) => (Array.isArray(item) ? item[0] : item.key)}
            estimateSize={data.estimateSize}
            fillInitialViewport={renderConfig.presentation === 'simplified'}
            overscan={data.overscan}
            topPadding={topPadding}
            bottomPadding={bottomPadding}
            keepMountedKeys={afterMessages ? [...keepMountedKeys, AFTER_MESSAGES.key] : keepMountedKeys}
            showScrollToBottomButton
            scrollToBottomButtonBottomOffset={Math.max(24, bottomPadding)}
            topicId={scrollPositionKey ?? topic.id}
            hasMoreTop={hasOlder}
            onScrollContainerReady={listActions.handleScrollContainerReady}
            onReachTop={listActions.loadMoreMessages}
            renderItem={(item, index) => {
              if (!Array.isArray(item)) {
                return (
                  <NarrowLayout
                    narrowMode={messageListNarrowMode}
                    withSidePadding
                    style={{
                      paddingLeft: sidePaddingPx + railGutterPx,
                      paddingRight: sidePaddingPx + messageEndInsetPx + railGutterPx
                    }}>
                    {afterMessages}
                  </NarrowLayout>
                )
              }
              const [key, groupMessages] = item
              const isLatestAssistantGroup = key === latestAssistantGroupKey
              const groupMessageTail =
                messageTail && groupMessages.some((message) => message.id === messageTail.messageId)
                  ? messageTail
                  : undefined
              const groupMessageHead = messageHead?.messageId === groupMessages[0]?.id ? messageHead.content : undefined
              let groupMessageFooter: MessageGroupLayerProps['messageFooter']
              if (messageFooters?.size) {
                for (let i = groupMessages.length - 1; i >= 0; i--) {
                  const candidate = messageFooters.get(groupMessages[i].id)
                  if (candidate !== undefined) {
                    groupMessageFooter = { messageId: groupMessages[i].id, content: candidate }
                    break
                  }
                }
              }
              const props: MessageGroupLayerProps = {
                groupKey: key,
                isLive: index >= firstLiveGroupIndex,
                narrowMode: messageListNarrowMode,
                railGutterPx,
                sidePaddingPx,
                messageEndInsetPx,
                quoteTopicId: actions.locateMessage ? topic.id : undefined,
                isLatestAssistantGroup,
                aiDisclaimer: isLatestAssistantGroup ? aiDisclaimer : undefined,
                directAssistantModelsByUserId,
                messageTail: groupMessageTail,
                messageHead: groupMessageHead,
                messageFooter: groupMessageFooter,
                messages: groupMessages,
                partsByMessageId:
                  index < firstLiveGroupIndex && streamingLayers
                    ? streamingLayers.historyPartsByMessageId
                    : partsByMessageId,
                registerMessageElement: listActions.registerMessageElement,
                onMultiModelMessageStyleChange: (style) => {
                  setGroupLayoutOverrides((current) =>
                    current[key] === style ? current : { ...current, [key]: style }
                  )
                }
              }

              return <MessageLayer {...props} />
            }}
            style={{ flex: 1, minHeight: 0, marginBottom: scrollerBottomMargin }}
          />
          {isLoadingMore && (
            <div
              className="pointer-events-none flex w-full justify-center py-2.5"
              style={{ background: 'var(--background)' }}>
              <LoadingIcon color="var(--muted-foreground)" />
            </div>
          )}
        </div>
      </SelectionContextMenu>
      {topicImageCaptureActions.length > 0 && (
        <div
          ref={topicImageCaptureRef}
          aria-hidden="true"
          data-topic-image-capture
          className={classNames(
            '-left-[10000px] pointer-events-none fixed top-0 overflow-visible bg-chat-message-well-solid text-foreground',
            !topicImageCaptureWidth && 'w-full'
          )}
          style={topicImageCaptureWidth ? { width: `${topicImageCaptureWidth}px` } : undefined}>
          {groupedMessages.map(([key, groupMessages]) => (
            <NarrowLayout key={key} narrowMode={messageListNarrowMode} withSidePadding>
              <MessageGroup
                captureMode
                isLatestAssistantGroup={key === latestAssistantGroupKey}
                directAssistantModelsByUserId={directAssistantModelsByUserId}
                messages={groupMessages}
                partsByMessageId={partsByMessageId}
              />
            </NarrowLayout>
          ))}
        </div>
      )}
      {messageNavigation === 'anchor' && (
        <MessageAnchorLine
          messages={anchorMessages}
          activeMessageId={activeAnchorMessageId}
          hasOlder={hasOlder}
          historyPartsByMessageId={
            streamingLayers?.historyPartsByMessageId ?? partsByMessageId ?? EMPTY_PARTS_BY_MESSAGE_ID
          }
          liveMessageIds={liveMessageIds}
          railOpacity={railGutterPx / RAIL_GUTTER_MAX_PX}
          scrollToMessageId={listActions.scrollToMessageById}
          bottomInset={(bottomOverlayInsets?.contentBottomPadding ?? 0) + scrollerBottomMargin}
        />
      )}
      {activeOutline && activeOutlineMessage && (
        <Suspense fallback={null}>
          <MessageOutline
            getMessageElement={listActions.getMessageElement}
            message={activeOutlineMessage}
            multiModelMessageStyle={activeOutline.multiModelMessageStyle}
            onNavigateToElement={listActions.scrollToOutlineElement}
          />
        </Suspense>
      )}
      {meta.selectionLayer && (
        <SelectionBox
          isMultiSelectMode={isMultiSelectMode}
          scrollContainerRef={scrollContainerRef}
          messageElements={messageElements.current}
          handleSelectMessage={(messageId, selected) => actions.selectMessage?.(messageId, selected)}
        />
      )}
      <MultiSelectActionPopup
        selectedMessageIds={selectedMessageIds}
        isMultiSelectMode={isMultiSelectMode}
        selectAllState={selection?.selectAllState}
        selectAllDisabled={selection?.selectAllDisabled}
        isSelectAllLoading={selection?.isSelectAllLoading}
        onToggleSelectAll={actions.toggleSelectAllMessages}
        deleteDisabledReason={
          selectedMessageIds
            .map((messageId) => actions.getMessageDeleteAvailability?.(messageId))
            .find((availability) => availability?.enabled === false)?.reason
        }
        onSave={
          actions.saveSelectedMessages ? () => void actions.saveSelectedMessages?.(selectedMessageIds) : undefined
        }
        onCopy={
          actions.copySelectedMessages ? () => void actions.copySelectedMessages?.(selectedMessageIds) : undefined
        }
        exportMenuOptions={messageUi.menuConfig?.exportMenuOptions}
        onExport={
          actions.exportSelectedMessages
            ? (target) => void actions.exportSelectedMessages?.(selectedMessageIds, target)
            : undefined
        }
        onDelete={
          actions.deleteSelectedMessages ? () => void actions.deleteSelectedMessages?.(selectedMessageIds) : undefined
        }
        onClose={() => actions.toggleMultiSelectMode?.(false)}
      />
    </MessagesContainer>
  )

  return (
    <HtmlArtifactPopupHost>
      <MessageMountLeaseProvider value={messageMountLeaseContextValue}>{messageList}</MessageMountLeaseProvider>
    </HtmlArtifactPopupHost>
  )
}

export default MessageList
