import { arrayMove } from '@dnd-kit/helpers'
import { CircleOff, LoaderCircle, Settings, WifiOff } from 'lucide-react'
import type { ReactElement, Ref } from 'react'
import {
  lazy,
  startTransition,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useOptimistic,
  useRef,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuTrigger, Tooltip } from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import useAvatar from '@renderer/hooks/useAvatar'
import { useCherryCloudSubscribeReminder } from '@renderer/hooks/useCherryCloudPlans'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { isMac } from '@renderer/utils/platform'

import { HelpMenu } from '../layout/HelpMenu'
import { AppUpdateButton } from '../layout/ShellTabBarActions'
import { useNotificationCenter } from '../NotificationCenter'
import {
  getSidebarDisplayWidth,
  getSidebarLayout,
  normalizeSidebarWidth,
  type ResolvedSidebarEntry,
  type SidebarIconPresentation,
  type SidebarUser,
  type SidebarVisibleLayout,
  Sidebar as UISidebar
} from '../Sidebar'
import { UserAccountPanel } from '../UserAccountPanel'
import {
  useResolvedSidebarShortcuts,
  useSidebarNavigationSnapshot,
  useSidebarShortcutActivation,
  useSidebarShortcutRegistry
} from './sidebarShortcuts'

const logger = loggerService.withContext('Sidebar')

const FeedbackDialog = lazy(() => import('../feedback/FeedbackDialog'))

function applyEntryOrder(entries: ResolvedSidebarEntry[], orderedKeys: readonly string[]): ResolvedSidebarEntry[] {
  const byKey = new Map(entries.map((entry) => [entry.key, entry]))
  const optimisticKeys = new Set(orderedKeys)
  return [
    ...orderedKeys.flatMap((key) => {
      const entry = byKey.get(key)
      return entry ? [entry] : []
    }),
    ...entries.filter((entry) => !optimisticKeys.has(entry.key))
  ]
}

export default function Sidebar({
  ref,
  isFullscreen = false
}: {
  ref?: Ref<HTMLDivElement | null>
  isFullscreen?: boolean
}) {
  const { t } = useTranslation()
  const notificationCenter = useNotificationCenter()
  const unreadDescriptionId = useId()
  const showUserInFooter = isMac && !isFullscreen
  const [userName] = usePreference('app.user.name')
  const { shortcuts, remove, reorder } = useSidebarShortcuts()
  const registry = useSidebarShortcutRegistry()
  const resolutions = useResolvedSidebarShortcuts(shortcuts, registry)
  const activateShortcut = useSidebarShortcutActivation()
  const navigation = useSidebarNavigationSnapshot()

  const [sidebarWidth, setSidebarWidth] = usePersistCache('ui.sidebar.width')
  const [previewSidebarWidth, setPreviewSidebarWidth] = useState<number | null>(null)
  const [feedbackDialogMounted, setFeedbackDialogMounted] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [userMenuOpen, setUserMenuOpen] = useState(false)
  const openingNotificationsRef = useRef(false)
  const feedbackReturnFocusRef = useRef<HTMLElement | null>(null)
  const pendingMenuActionRef = useRef<(() => void | Promise<void>) | null>(null)
  const [hoverVisible, setHoverVisible] = useState(false)
  const activeSidebarWidth = previewSidebarWidth ?? sidebarWidth
  const layout = getSidebarLayout(activeSidebarWidth)

  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--sidebar-width', `${getSidebarDisplayWidth(activeSidebarWidth)}px`)
    document.documentElement.style.setProperty(
      '--notification-left',
      layout === 'hidden' ? '0px' : `${getSidebarDisplayWidth(activeSidebarWidth)}px`
    )
  }, [activeSidebarWidth, layout])

  useEffect(() => {
    if (previewSidebarWidth !== null) return
    const normalizedWidth = normalizeSidebarWidth(sidebarWidth)
    if (normalizedWidth !== sidebarWidth) setSidebarWidth(normalizedWidth)
  }, [previewSidebarWidth, setSidebarWidth, sidebarWidth])

  useEffect(() => {
    if (layout === 'hidden') {
      setUserMenuOpen(false)
      setHoverVisible(false)
    }
  }, [layout])

  const avatar = useAvatar()
  const showSubscribeDot = useCherryCloudSubscribeReminder()
  const runPendingMenuAction = useCallback(() => {
    const action = pendingMenuActionRef.current
    if (!action) return
    pendingMenuActionRef.current = null
    window.setTimeout(() => {
      void Promise.resolve()
        .then(action)
        .catch((error) => logger.error('Failed to run help menu action', error as Error))
    }, 0)
  }, [])
  const handleUserMenuOpenChange = useCallback(
    (open: boolean) => {
      if (open) {
        openingNotificationsRef.current = false
        // Reopening inside the exit animation can keep the old content mounted so onCloseAutoFocus never
        // fires. A committed action still runs exactly once.
        runPendingMenuAction()
      }
      setUserMenuOpen(open)
      if (!open && layout === 'hidden') setHoverVisible(false)
    },
    [layout, runPendingMenuAction]
  )
  useEffect(() => {
    if (!userMenuOpen) return
    const handleWindowBlur = () => handleUserMenuOpenChange(false)
    window.addEventListener('blur', handleWindowBlur)
    return () => window.removeEventListener('blur', handleWindowBlur)
  }, [handleUserMenuOpenChange, userMenuOpen])

  const sidebarUser = useMemo<SidebarUser>(
    () => ({
      name: userName || t('chat.user', { defaultValue: t('export.user', { defaultValue: 'User' }) }),
      avatar: avatar || undefined,
      indicator:
        notificationCenter?.hasUnread || showSubscribeDot ? (
          <span className="pointer-events-none absolute right-0.5 top-0.5 size-1.5 rounded-full bg-destructive">
            <span id={unreadDescriptionId} className="sr-only" aria-hidden="true">
              {[
                notificationCenter?.hasUnread && t('notification.center.unread'),
                showSubscribeDot && t('settings.subscription.go_to_subscribe')
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </span>
        ) : undefined
    }),
    [avatar, notificationCenter?.hasUnread, showSubscribeDot, unreadDescriptionId, t, userName]
  )
  const renderSidebarUserTrigger = useCallback(
    (trigger: ReactElement) => (
      <DropdownMenuTrigger
        asChild
        className="relative"
        data-notification-anchor="left"
        aria-describedby={notificationCenter?.hasUnread || showSubscribeDot ? unreadDescriptionId : undefined}>
        {trigger}
      </DropdownMenuTrigger>
    ),
    [notificationCenter?.hasUnread, showSubscribeDot, unreadDescriptionId]
  )
  const renderUserMenu = () => (
    <DropdownMenuContent
      aria-label={t('sidebar.account_menu')}
      // Radix names the menu after its trigger; without this the label above would be shadowed.
      aria-labelledby={undefined}
      align="start"
      side={showUserInFooter ? 'top' : 'bottom'}
      sideOffset={8}
      className="w-56 rounded-md p-1.5"
      onCloseAutoFocus={(event) => {
        if (openingNotificationsRef.current) {
          event.preventDefault()
          openingNotificationsRef.current = false
        }
        // Help actions open popups: run them only now, after the exit animation and focus restore, so the
        // popup does not capture a closing menu item as its previously focused element.
        // Radix restores focus to the trigger right after this callback; the action is queued behind it so
        // the popup captures the trigger, not a closing menu item, as the element to return focus to.
        runPendingMenuAction()
      }}
      onClick={(event) => event.stopPropagation()}>
      <UserAccountPanel
        onRequestClose={() => handleUserMenuOpenChange(false)}
        onNotificationsOpen={() => {
          openingNotificationsRef.current = true
        }}>
        <HelpMenu
          onFeedbackClick={handleOpenFeedback}
          scheduleAfterClose={(action) => {
            pendingMenuActionRef.current = action
            handleUserMenuOpenChange(false)
          }}
        />
      </UserAccountPanel>
    </DropdownMenuContent>
  )

  const resolvedEntries = useMemo(
    () =>
      resolutions.map((resolution) => {
        const { shortcut } = resolution
        const provider = registry.resolve(shortcut.target)
        const isResolved = resolution.status === 'resolved'
        const label = isResolved
          ? resolution.resource.label
          : shortcut.fallbackLabel || shortcut.target.locator.resourceId
        const renderIcon = isResolved
          ? resolution.resource.renderIcon
          : ({ glyphSize }: SidebarIconPresentation) => {
              const Icon =
                resolution.status === 'loading' ? LoaderCircle : resolution.status === 'missing' ? CircleOff : WifiOff
              return (
                <Icon
                  size={glyphSize}
                  strokeWidth={1.6}
                  className={resolution.status === 'loading' ? 'animate-spin' : undefined}
                />
              )
            }
        const activate = (inNewTab = false) => {
          if (!isResolved || !provider) return
          void activateShortcut(provider, shortcut.target, resolution.resource, inNewTab).catch(() =>
            toast.error(t('common.error'))
          )
        }
        const activateInNewTab =
          isResolved && provider && resolution.resource.supportsNewTab ? () => activate(true) : undefined

        return {
          key: shortcut.id,
          label,
          renderIcon,
          disabled: !isResolved || !provider,
          isActive: !!provider?.isActive?.(shortcut.target, navigation),
          statusLabel: isResolved
            ? undefined
            : resolution.status === 'loading'
              ? t('common.loading')
              : resolution.status === 'missing'
                ? t('sidebar.resource_missing')
                : t('sidebar.resource_unavailable'),
          onOpen: () => activate(),
          onOpenNewTab: activateInNewTab,
          contextMenuItems: [
            ...(activateInNewTab
              ? [
                  {
                    type: 'item' as const,
                    id: `sidebar.open-in-new-tab.${shortcut.id}`,
                    label: t('common.open_in_new_tab'),
                    onSelect: activateInNewTab
                  }
                ]
              : []),
            {
              type: 'item' as const,
              id: `sidebar.remove.${shortcut.id}`,
              label: t('launchpad.unpin_from_sidebar'),
              onSelect: () => remove(shortcut.target)
            }
          ]
        }
      }),
    [activateShortcut, navigation, registry, remove, resolutions, shortcuts, t]
  )
  const [entries, setOptimisticEntryOrder] = useOptimistic(resolvedEntries, applyEntryOrder)

  const handleReorder = useCallback(
    ({ oldIndex, newIndex }: { oldIndex: number; newIndex: number }) => {
      if (oldIndex === newIndex) return
      const byId = new Map(shortcuts.map((shortcut) => [shortcut.id, shortcut]))
      const reorderedEntries = arrayMove(entries, oldIndex, newIndex)
      const reorderedShortcuts = reorderedEntries.flatMap((entry) => {
        const shortcut = byId.get(entry.key)
        return shortcut ? [shortcut] : []
      })
      startTransition(async () => {
        setOptimisticEntryOrder(reorderedEntries.map((entry) => entry.key))
        await reorder(reorderedShortcuts).catch(() => undefined)
      })
    },
    [entries, reorder, setOptimisticEntryOrder, shortcuts]
  )

  const handleOpenFeedback = useCallback(() => {
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null
    // A reopen inside the menu's exit animation runs this while focus is still on a closing menu item.
    // Return focus to the account trigger instead of an element that is about to unmount.
    feedbackReturnFocusRef.current = active?.closest('[role="menu"]')
      ? document.querySelector<HTMLElement>('#app-sidebar [data-notification-anchor="left"]')
      : active
    setFeedbackDialogMounted(true)
    setFeedbackOpen(true)
  }, [])

  const sidebarProps = {
    isFullscreen,
    entries,
    emptyHint: t('sidebar.empty_hint', { launchpad: t('title.launchpad') }),
    user: sidebarUser,
    actions: !showUserInFooter
      ? (footerLayout: SidebarVisibleLayout) => (
          <Tooltip
            content={t('settings.title')}
            placement="right"
            delay={400}
            fullWidthTrigger={footerLayout === 'full'}>
            <Button
              type="button"
              variant="ghost"
              size={footerLayout === 'icon' ? 'icon' : 'default'}
              aria-label={t('settings.title')}
              onClick={() => openSettingsTab()}
              className={
                footerLayout === 'icon'
                  ? 'shell-navigation-item size-9 rounded-full'
                  : 'shell-navigation-item flex w-full items-center justify-start gap-2.5 rounded-full px-2.5 py-1.75 text-[13px]'
              }>
              <Settings className="size-4.5" strokeWidth={1.6} />
              {footerLayout === 'full' && <span>{t('settings.title')}</span>}
            </Button>
          </Tooltip>
        )
      : undefined,
    userAction: layout === 'full' ? <AppUpdateButton placement="top" /> : undefined,
    renderUserTrigger: renderSidebarUserTrigger,
    onEntriesReorder: handleReorder
  }

  return (
    <div ref={ref} id="app-sidebar" data-ui="app.sidebar" className="relative h-full [-webkit-app-region:no-drag]">
      <DropdownMenu modal={false} open={layout !== 'hidden' && userMenuOpen} onOpenChange={handleUserMenuOpenChange}>
        <UISidebar
          width={activeSidebarWidth}
          setWidth={setSidebarWidth}
          onHoverChange={setHoverVisible}
          onResizePreview={setPreviewSidebarWidth}
          {...sidebarProps}
        />
        {layout !== 'hidden' && renderUserMenu()}
      </DropdownMenu>
      {hoverVisible && layout === 'hidden' && (
        <DropdownMenu modal={false} open={userMenuOpen} onOpenChange={handleUserMenuOpenChange}>
          <UISidebar
            width={activeSidebarWidth}
            setWidth={setSidebarWidth}
            isFloating
            onDismiss={() => {
              if (!userMenuOpen) setHoverVisible(false)
            }}
            {...sidebarProps}
          />
          {renderUserMenu()}
        </DropdownMenu>
      )}
      {feedbackDialogMounted ? (
        <Suspense fallback={null}>
          <FeedbackDialog
            open={feedbackOpen}
            onOpenChange={setFeedbackOpen}
            onCloseAutoFocus={(event) => {
              // Radix would focus nothing here (no DialogTrigger), so focus would fall to body once the
              // dialog's exit animation removes the focused control. Restore the saved element instead.
              const target = feedbackReturnFocusRef.current
              feedbackReturnFocusRef.current = null
              if (target?.isConnected) {
                event.preventDefault()
                target.focus()
              }
            }}
          />
        </Suspense>
      ) : null}
    </div>
  )
}
