import { Bell, CalendarClock, Check, ChevronRight } from 'lucide-react'
import {
  createContext,
  lazy,
  Suspense,
  use,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject
} from 'react'
import { useTranslation } from 'react-i18next'

import {
  Button,
  Checkbox,
  ConfirmDialog,
  Drawer,
  DrawerContent,
  DrawerTitle,
  Label,
  ScrollArea,
  Switch
} from '@cherrystudio/ui'
import { useDataChange, useInfiniteFlatItems, useInfiniteQuery, useMutation, useQuery } from '@data/hooks/useDataApi'
import { loggerService } from '@logger'
import { useOptionalTabsContext } from '@renderer/hooks/tab'
import { useAppUpdateState } from '@renderer/hooks/useAppUpdateState'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import type { NotificationRecord } from '@shared/data/types/notification'

import NotificationAnnouncement from './NotificationAnnouncement'
import { notificationCategoryIcons, notificationPreview } from './notificationPresentation'
import { NotificationTaskIdentity } from './NotificationTaskIdentity'
import { NotificationTitle } from './NotificationTitle'

const logger = loggerService.withContext('NotificationCenter')
const ReleaseNotes = lazy(() => import('./ReleaseNotes').then((module) => ({ default: module.ReleaseNotes })))
type DrawerSide = 'left' | 'right'
const NotificationCenterContext = createContext<{
  open: boolean
  hasUnread: boolean
  toggle: (side: DrawerSide) => void
} | null>(null)

const visibleTrigger = () =>
  Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-notification-anchor], [data-notification-trigger]')
  ).find((button) => button.getClientRects().length > 0)

function NotificationItem({
  record,
  initiallyExpanded = false,
  selected,
  selectionDisabled = false,
  onToggleSelect,
  onReadExpansionChange,
  onNavigate,
  onDismiss
}: {
  record: NotificationRecord
  initiallyExpanded?: boolean
  selected: boolean
  selectionDisabled?: boolean
  onToggleSelect: (id: string, selected: boolean) => void
  onReadExpansionChange: (id: string, open: boolean) => void
  onNavigate: () => void
  onDismiss: () => void
}) {
  const { t, i18n } = useTranslation()
  const unreadDescriptionId = useId()
  const [expanded, setExpanded] = useState(initiallyExpanded)
  const [activating, setActivating] = useState(false)
  const { appUpdateState, checkForUpdate } = useAppUpdateState(async (releaseInfo) => {
    const { default: UpdateDialogPopup } = await import('./UpdateDialogPopup')
    return UpdateDialogPopup.show({ releaseInfo })
  })
  const { trigger: markRead } = useMutation('PATCH', '/notifications/:id', {
    refresh: ['/notifications', '/notifications/unread-count']
  })
  const { trigger: dismiss, isLoading: dismissing } = useMutation('DELETE', `/notifications/${record.id}`, {
    refresh: ['/notifications', '/notifications/unread-count']
  })
  const release = record.target?.kind === 'release' ? record.target : null
  const announcement = record.target?.kind === 'announcement' ? record.target : null
  const announcementUrl = announcement?.url
  const expandable = !!(release || announcement)
  const Icon = record.target?.kind === 'scheduled-task' ? CalendarClock : notificationCategoryIcons[record.category]
  const task =
    record.target?.kind === 'scheduled-task' ||
    (record.target?.kind === 'conversation' &&
      (record.kind === 'task-completion' || record.kind === 'queue-completion' || !!record.target.result))
  const resultStatus = record.target?.result?.status ?? 'succeeded'
  const replyPreview =
    (record.target?.kind === 'conversation' ? record.target.replyPreview : undefined) ??
    (record.kind === 'task-completion' || record.kind === 'queue-completion'
      ? record.message.split('\n').slice(1).join('\n').trim()
      : record.message.trim())
  const showReplyPreview =
    task && record.target?.kind === 'conversation' && resultStatus === 'succeeded' && !!replyPreview
  const resultLabels = {
    succeeded: t('notification.center.result.succeeded'),
    failed: t('notification.center.result.failed'),
    cancelled: t('notification.center.result.cancelled'),
    interrupted: t('notification.center.result.interrupted')
  }
  const created = new Date(record.createdAt)
  const timeLabel = created.toLocaleString(i18n.language, {
    ...(created.toDateString() === new Date().toDateString() ? {} : { dateStyle: 'short' as const }),
    timeStyle: 'short'
  })
  const canUpdate = release && appUpdateState.available && appUpdateState.info?.version === release.version

  const activate = async () => {
    const openingUnread = expandable && !expanded && record.readAt === null
    setActivating(true)
    if (openingUnread) onReadExpansionChange(record.id, true)
    try {
      if (expandable) {
        if (record.readAt === null) await markRead({ params: { id: record.id }, body: { read: true } })
        setExpanded(!expanded)
        if (expanded) onReadExpansionChange(record.id, false)
      } else {
        await ipcApi.request('notification.activate', { id: record.id })
        onNavigate()
      }
    } catch (error) {
      if (openingUnread) onReadExpansionChange(record.id, false)
      logger.error('Failed to activate notification', error as Error)
      toast.error(t('notification.center.activation_failed'))
    } finally {
      setActivating(false)
    }
  }

  const selectLabel = t('notification.center.select_item', {
    title: record.title.trim() || t('notification.center.title')
  })

  return (
    <li
      data-requested={initiallyExpanded}
      className={`group border-b border-border-subtle last:border-0 ${selected ? 'rounded-md bg-accent/40' : ''}`}>
      <div className="flex items-start gap-2 py-2 pl-2">
        <Checkbox
          size="sm"
          className="mt-2.5 shrink-0"
          checked={selected}
          disabled={selectionDisabled}
          aria-label={selectLabel}
          onCheckedChange={(checked) => onToggleSelect(record.id, checked === true)}
        />
        <div className="relative min-w-0 flex-1">
          <Button
            variant="ghost"
            aria-label={task ? undefined : record.title}
            aria-describedby={record.readAt === null ? unreadDescriptionId : undefined}
            aria-expanded={expandable ? expanded : undefined}
            className="block h-auto w-full min-w-0 whitespace-normal px-2 py-2 text-left group-hover:bg-accent group-focus-within:bg-accent"
            disabled={activating}
            onClick={() => void activate()}>
            <span
              className={`mb-1 flex min-h-5 min-w-0 items-center gap-2 pr-8 ${record.readAt === null ? 'font-semibold text-foreground' : 'font-normal text-muted-foreground'}`}>
              {task ? (
                <NotificationTaskIdentity record={record} />
              ) : (
                <span className="min-w-0 flex-1 truncate">
                  <NotificationTitle record={record} />
                </span>
              )}
              {record.readAt === null && (
                <span id={unreadDescriptionId} aria-hidden="true" className="sr-only">
                  {t('notification.center.unread')}
                </span>
              )}
            </span>
            <span className="block">
              {task ? (
                <span
                  className={
                    resultStatus === 'failed' || resultStatus === 'interrupted'
                      ? 'block text-sm text-error'
                      : 'block max-h-[2lh] overflow-hidden break-words text-sm text-muted-foreground'
                  }>
                  {showReplyPreview ? notificationPreview(replyPreview) : resultLabels[resultStatus]}
                </span>
              ) : announcement ? (
                <NotificationAnnouncement id={record.id} announcement={announcement} expanded={expanded} />
              ) : (
                <span className="block max-h-[2lh] overflow-hidden break-words text-sm text-muted-foreground">
                  {notificationPreview(record.message)}
                </span>
              )}
              <span className="mt-1 flex min-h-4 items-center justify-between gap-2 text-foreground-tertiary">
                <time
                  dateTime={created.toISOString()}
                  aria-label={created.toLocaleString(i18n.language, { dateStyle: 'full', timeStyle: 'long' })}
                  className="text-xs text-muted-foreground">
                  {timeLabel}
                </time>
                {(!task || record.target?.kind === 'scheduled-task') && (
                  <Icon aria-hidden="true" className="size-3.5 shrink-0" />
                )}
              </span>
            </span>
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            className="absolute right-1 top-1 text-muted-foreground opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            aria-label={t('notification.center.dismiss')}
            disabled={dismissing || selectionDisabled}
            onClick={() =>
              void dismiss()
                .then(onDismiss)
                .catch((error) => {
                  logger.error('Failed to dismiss notification', error as Error)
                  toast.error(t('notification.center.error'))
                })
            }>
            <Check className="lucide-custom size-4 text-foreground-tertiary" />
          </Button>
        </div>
      </div>
      {expanded && (release || announcementUrl) && (
        <div className="space-y-3 pb-4 pl-8 pr-2">
          {release && (
            <Suspense fallback={<p className="text-sm text-muted-foreground">{t('common.loading')}</p>}>
              <ReleaseNotes content={release.releaseNotes} />
            </Suspense>
          )}
          {announcementUrl && (
            <Button
              variant="outline"
              onClick={() =>
                void ipcApi
                  .request('system.shell.open_website', announcementUrl)
                  .catch((error) => logger.error('Failed to open announcement link', error as Error))
              }>
              {t('common.open')}
            </Button>
          )}
          {canUpdate && appUpdateState.lastErrorKey && (
            <p role="alert" className="text-sm text-destructive">
              {t(appUpdateState.lastErrorKey)}
            </p>
          )}
          {canUpdate && (
            <Button
              onClick={() => void checkForUpdate()}
              disabled={appUpdateState.checking || appUpdateState.downloading}>
              {appUpdateState.downloading
                ? `${t('settings.about.downloading')} ${Math.round(appUpdateState.downloadProgress)}%`
                : appUpdateState.downloaded
                  ? t('update.install')
                  : t('notification.center.update_now')}
            </Button>
          )}
        </div>
      )}
    </li>
  )
}

function NotificationList({
  requestedId,
  drawerTitleRef,
  onNavigate,
  onDismissRequested,
  onConfirmDialogOpenChange
}: {
  requestedId: string | null
  drawerTitleRef: RefObject<HTMLHeadingElement | null>
  onNavigate: () => void
  onDismissRequested: () => void
  onConfirmDialogOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation()
  const selectAllId = useId()
  const unreadOnlyId = useId()
  const clearButtonRef = useRef<HTMLButtonElement>(null)
  const [unreadOnly, setUnreadOnly] = useState(false)
  const [expandedUnreadIds, setExpandedUnreadIds] = useState<Set<string>>(() => new Set())
  const [prevRequestedId, setPrevRequestedId] = useState(requestedId)
  if (requestedId !== prevRequestedId) {
    setPrevRequestedId(requestedId)
    if (requestedId && unreadOnly) setUnreadOnly(false)
  }
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [confirmClearOpen, setConfirmClearOpen] = useState(false)
  const updateConfirmClearOpen = (next: boolean) => {
    setConfirmClearOpen(next)
    onConfirmDialogOpenChange(next)
  }
  useEffect(() => () => onConfirmDialogOpenChange(false), [onConfirmDialogOpenChange])

  const { pages, hasNext, loadNext, isLoading, isRefreshing, error, refresh } = useInfiniteQuery('/notifications', {
    limit: 50
  })
  const items = useInfiniteFlatItems(pages)
  const {
    data: requested,
    error: requestedError,
    refetch: refetchRequested
  } = useQuery('/notifications/:id', {
    params: { id: requestedId ?? '' },
    enabled: !!requestedId,
    swrOptions: { shouldRetryOnError: false }
  })
  const { trigger: markBatchRead, isLoading: markingSelectedRead } = useMutation('POST', '/notifications/read-batch', {
    refresh: ['/notifications', '/notifications/unread-count']
  })
  const { trigger: dismissBatch, isLoading: clearingSelected } = useMutation('POST', '/notifications/dismiss-batch', {
    refresh: ['/notifications', '/notifications/unread-count']
  })
  const bulkBusy = markingSelectedRead || clearingSelected

  useDataChange('/notifications', () => {
    void refresh()
    if (requestedId) void refetchRequested()
  })
  const requestedRecord = !requestedError && requestedId && requested?.id === requestedId ? requested : undefined
  const allItems = requestedRecord
    ? [...items.filter((item) => item.id !== requestedId), requestedRecord].sort(
        (a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)
      )
    : items
  if (expandedUnreadIds.size > 0) {
    // Rows whose requested status changes remount with their initial expansion.
    const loadedExpandedIds = new Set(
      allItems
        .filter(({ id }) => expandedUnreadIds.has(id) && (id === requestedId) === (id === prevRequestedId))
        .map(({ id }) => id)
    )
    if (loadedExpandedIds.size < expandedUnreadIds.size) setExpandedUnreadIds(loadedExpandedIds)
  }
  const visibleItems = unreadOnly
    ? allItems.filter((item) => item.readAt === null || expandedUnreadIds.has(item.id))
    : allItems
  const selectedVisibleIds = visibleItems.filter((item) => selectedIds.has(item.id)).map((item) => item.id)
  if (unreadOnly && selectedIds.size > 0) {
    const nextSelectedIds = new Set(selectedVisibleIds)
    if (nextSelectedIds.size < selectedIds.size) setSelectedIds(nextSelectedIds)
  }
  const selectedUnreadIds = visibleItems
    .filter((item) => selectedIds.has(item.id) && item.readAt === null)
    .map((item) => item.id)
  const selectAllChecked =
    visibleItems.length > 0 && selectedVisibleIds.length === visibleItems.length
      ? true
      : selectedVisibleIds.length > 0
        ? 'indeterminate'
        : false

  const handleToggleSelectAll = (checked: boolean) => {
    setSelectedIds(checked ? new Set(visibleItems.map((item) => item.id)) : new Set())
  }

  const handleToggleItem = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const handleReadExpansionChange = (id: string, open: boolean) => {
    if (open && !unreadOnly) return
    setExpandedUnreadIds((prev) => {
      if (prev.has(id) === open) return prev
      const next = new Set(prev)
      if (open) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const handleDismissItem = (id: string) => {
    setSelectedIds((prev) => {
      if (!prev.has(id)) return prev
      const next = new Set(prev)
      next.delete(id)
      return next
    })
    if (id === requestedId) onDismissRequested()
  }

  const handleMarkSelectedRead = async () => {
    if (selectedUnreadIds.length === 0) return
    try {
      await markBatchRead({ body: { ids: selectedUnreadIds } })
      const readSet = new Set(selectedUnreadIds)
      setSelectedIds((prev) => {
        const next = new Set([...prev].filter((id) => !readSet.has(id)))
        return next.size === prev.size ? prev : next
      })
    } catch (error) {
      logger.error('Failed to mark selected notifications read', error as Error)
      toast.error(t('notification.center.error'))
    }
  }

  const handleConfirmClear = async (): Promise<boolean> => {
    const idsToClear = selectedVisibleIds
    if (idsToClear.length === 0) return true
    try {
      await dismissBatch({ body: { ids: idsToClear } })
      const clearedSet = new Set(idsToClear)
      setSelectedIds((prev) => {
        const next = new Set([...prev].filter((id) => !clearedSet.has(id)))
        return next.size === prev.size ? prev : next
      })
      if (requestedId && clearedSet.has(requestedId)) onDismissRequested()
      return true
    } catch (error) {
      logger.error('Failed to clear selected notifications', error as Error)
      toast.error(t('notification.center.error'))
      return false
    }
  }

  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    if (requestedRecord) listRef.current?.querySelector('[data-requested="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [requestedRecord])

  return (
    <>
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-6 py-2">
        <div className="flex items-center gap-2">
          <Checkbox
            id={selectAllId}
            size="sm"
            checked={selectAllChecked}
            disabled={visibleItems.length === 0 || bulkBusy}
            aria-label={t('notification.center.select_all')}
            onCheckedChange={(checked) => handleToggleSelectAll(checked === true)}
          />
          <Label htmlFor={selectAllId} className="cursor-pointer text-xs font-normal text-muted-foreground select-none">
            {t('notification.center.select_all')}
          </Label>
        </div>
        <div className="flex items-center gap-2">
          <Label
            htmlFor={unreadOnlyId}
            className="cursor-pointer text-xs font-normal text-muted-foreground select-none">
            {t('notification.center.unread_only')}
          </Label>
          <Switch
            id={unreadOnlyId}
            size="xs"
            checked={unreadOnly}
            disabled={bulkBusy}
            onCheckedChange={setUnreadOnly}
          />
        </div>
      </div>
      {selectedVisibleIds.length > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle bg-background-subtle px-6 py-1.5">
          <span className="text-xs text-muted-foreground">
            {t('notification.center.selected_count', { count: selectedVisibleIds.length })}
          </span>
          <div className="flex items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={selectedUnreadIds.length === 0 || bulkBusy}
              loading={markingSelectedRead}
              onClick={() => void handleMarkSelectedRead()}>
              {t('notification.center.mark_selected_read')}
            </Button>
            <Button
              ref={clearButtonRef}
              type="button"
              variant="ghost"
              size="sm"
              disabled={bulkBusy}
              loading={clearingSelected}
              onClick={() => updateConfirmClearOpen(true)}>
              {t('notification.center.clear_selected')}
            </Button>
          </div>
        </div>
      )}
      <ScrollArea contentProps={{ className: 'px-4' }} className="min-h-0 flex-1">
        {requestedError && (
          <p role="status" className="p-3 text-sm text-muted-foreground">
            {t('notification.center.unavailable')}
          </p>
        )}
        {isLoading && (
          <p role="status" className="p-6 text-center text-sm text-muted-foreground">
            {t('common.loading')}
          </p>
        )}
        {error && (
          <div role="alert" className="space-y-2 p-4 text-sm text-muted-foreground">
            <p>{t('notification.center.error')}</p>
            <Button variant="outline" onClick={() => void refresh()}>
              {t('common.retry')}
            </Button>
          </div>
        )}
        {!isLoading && !error && visibleItems.length === 0 && (
          <p className="p-8 text-center text-sm text-muted-foreground">
            {unreadOnly ? t('notification.center.empty_unread') : t('notification.center.empty')}
          </p>
        )}
        <ul ref={listRef} aria-label={t('notification.center.title')}>
          {visibleItems.map((record) => (
            <NotificationItem
              key={`${record.id}:${requestedId === record.id}`}
              record={record}
              initiallyExpanded={requestedId === record.id}
              selected={selectedIds.has(record.id)}
              selectionDisabled={bulkBusy}
              onToggleSelect={handleToggleItem}
              onReadExpansionChange={handleReadExpansionChange}
              onNavigate={onNavigate}
              onDismiss={() => handleDismissItem(record.id)}
            />
          ))}
        </ul>
        {hasNext && (
          <Button variant="ghost" className="my-2 w-full" loading={isRefreshing} onClick={loadNext}>
            {t('notification.center.load_more')}
          </Button>
        )}
      </ScrollArea>
      <ConfirmDialog
        open={confirmClearOpen}
        onOpenChange={updateConfirmClearOpen}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const target = clearButtonRef.current ?? drawerTitleRef.current
          target?.focus()
        }}
        title={t('notification.center.clear_confirm_title')}
        description={t('notification.center.clear_confirm_description', { count: selectedVisibleIds.length })}
        confirmText={t('notification.center.clear_selected')}
        cancelText={t('common.cancel')}
        destructive
        confirmLoading={clearingSelected}
        confirmDisabled={selectedVisibleIds.length === 0 || clearingSelected}
        cancelDisabled={clearingSelected}
        onConfirm={handleConfirmClear}
      />
    </>
  )
}

export function useNotificationCenter() {
  return use(NotificationCenterContext)
}

export function NotificationCenterButton({
  onRequestClose,
  drawerSide = 'left'
}: {
  onRequestClose?: () => void
  drawerSide?: DrawerSide
}) {
  const { t } = useTranslation()
  const unreadDescriptionId = useId()
  const center = useNotificationCenter()
  if (!center) return null
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      data-notification-trigger={drawerSide}
      className="h-8 min-h-8 w-full justify-start gap-2 rounded-md bg-transparent px-2 py-0 text-[13px] text-foreground leading-5"
      aria-label={t('settings.notification.title')}
      aria-describedby={center.hasUnread ? unreadDescriptionId : undefined}
      aria-expanded={center.open}
      aria-controls="notification-center"
      onClick={() => {
        center.toggle(drawerSide)
        onRequestClose?.()
      }}>
      <Bell className="!text-muted-foreground size-4" aria-hidden="true" />
      <span className="min-w-0 flex-1 text-left">{t('settings.notification.title')}</span>
      {center.hasUnread && (
        <span className="size-1.5 shrink-0 rounded-full bg-destructive">
          <span id={unreadDescriptionId} className="sr-only" aria-hidden="true">
            {t('notification.center.unread')}
          </span>
        </span>
      )}
      <span className="shrink-0 text-muted-foreground">
        <ChevronRight className="size-4" aria-hidden="true" />
      </span>
    </Button>
  )
}

export function NotificationCenterProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [side, setSide] = useState<DrawerSide>('left')
  const [requestedId, setRequestedId] = useState<string | null>(null)
  const [confirmDialogOpen, setConfirmDialogOpen] = useState(false)
  const returnFocus = useRef(false)
  const drawerTitleRef = useRef<HTMLHeadingElement>(null)
  const [portalContainer, setPortalContainer] = useState<HTMLDivElement | null>(null)
  const { data: unread, refetch } = useQuery('/notifications/unread-count')
  const { trigger: markAllRead, isLoading: markingAllRead } = useMutation('POST', '/notifications/read-all', {
    refresh: ['/notifications', '/notifications/unread-count']
  })
  useDataChange('/notifications/unread-count', () => {
    void refetch()
  })
  useIpcOn('notification.open', ({ id }) => {
    setRequestedId(id)
    setSide(
      (visibleTrigger()?.dataset.notificationAnchor ?? visibleTrigger()?.dataset.notificationTrigger) === 'right'
        ? 'right'
        : 'left'
    )
    setOpen(true)
  })
  const changeOpen = (value: boolean) => {
    setOpen(value)
    if (!value) {
      setRequestedId(null)
      setConfirmDialogOpen(false)
    }
  }
  const tabs = useOptionalTabsContext()
  const page = `${tabs?.activeTabId}:${tabs?.tabs.find((tab) => tab.id === tabs.activeTabId)?.url}`
  const [openedPage, setOpenedPage] = useState(page)
  if (page !== openedPage) {
    setOpenedPage(page)
    if (open) changeOpen(false)
  }
  return (
    <NotificationCenterContext
      value={{
        open,
        hasUnread: (unread?.count ?? 0) > 0,
        toggle: (nextSide) => {
          setSide(nextSide)
          changeOpen(!open)
        }
      }}>
      {children}
      <div
        ref={setPortalContainer}
        data-notification-viewport
        className="pointer-events-none fixed z-50 overflow-hidden rounded-[12px]"
        style={{
          left: 'var(--notification-left, 0px)',
          top: 'max(44px, env(titlebar-area-height, 0px))',
          bottom: '6px',
          right: '6px'
        }}
      />
      <Drawer open={open} onOpenChange={changeOpen} direction={side} modal={false}>
        <DrawerContent
          id="notification-center"
          aria-describedby={undefined}
          showOverlay={false}
          portalContainer={portalContainer}
          style={{
            [side]: 0,
            top: 0,
            bottom: 0,
            width: 'min(384px, 100%)',
            maxWidth: 'none'
          }}
          className="pointer-events-auto absolute overflow-hidden rounded-[12px] border-[0.5px] border-border bg-popover text-popover-foreground shadow-lg motion-reduce:transition-none motion-reduce:animate-none"
          onEscapeKeyDown={(event) => {
            if (confirmDialogOpen) {
              event.preventDefault()
              return
            }
            returnFocus.current = true
          }}
          onPointerDownOutside={(event) => {
            if (
              confirmDialogOpen ||
              (event.target instanceof Element &&
                event.target.closest(
                  '[data-notification-trigger], [data-slot="dialog-content"], [data-slot="dialog-overlay"]'
                ))
            )
              event.preventDefault()
          }}
          onInteractOutside={(event) => {
            if (confirmDialogOpen) event.preventDefault()
          }}
          onFocusOutside={(event) => {
            if (confirmDialogOpen || event.target === document.body) event.preventDefault()
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            if (returnFocus.current) {
              visibleTrigger()?.focus()
              returnFocus.current = false
            }
          }}>
          <div className="flex shrink-0 items-center gap-2 px-6 pt-3 pb-1">
            <DrawerTitle ref={drawerTitleRef} tabIndex={-1} className="mr-auto text-sm font-medium">
              {t('notification.center.title')}
            </DrawerTitle>
            <Button
              variant="ghost"
              size="sm"
              className="px-0"
              disabled={!unread?.count}
              loading={markingAllRead}
              onClick={() =>
                void markAllRead().catch((error) => {
                  logger.error('Failed to mark notifications read', error as Error)
                  toast.error(t('notification.center.error'))
                })
              }>
              {t('notification.center.mark_all_read')}
            </Button>
          </div>
          <NotificationList
            requestedId={requestedId}
            drawerTitleRef={drawerTitleRef}
            onNavigate={() => changeOpen(false)}
            onDismissRequested={() => setRequestedId(null)}
            onConfirmDialogOpenChange={setConfirmDialogOpen}
          />
        </DrawerContent>
      </Drawer>
    </NotificationCenterContext>
  )
}
