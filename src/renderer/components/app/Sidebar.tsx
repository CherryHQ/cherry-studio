import { arrayMove } from '@dnd-kit/helpers'
import { CircleOff, LayoutGrid, LoaderCircle, WifiOff } from 'lucide-react'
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
import { useTabs } from '@renderer/hooks/tab'
import useAvatar from '@renderer/hooks/useAvatar'
import { useCherryCloudSubscribeReminder } from '@renderer/hooks/useCherryCloudPlans'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { toast } from '@renderer/services/toast'

import { HelpMenu } from '../layout/HelpMenu'
import { LAUNCHPAD_URL, openLaunchpadInTab } from '../layout/launchpadTab'
import { AppUpdateButton } from '../layout/ShellTabBarActions'
import { useNotificationCenter } from '../NotificationCenter'
import {
  getSidebarDisplayWidth,
  getSidebarLayout,
  isSidebarAccountInFooter,
  normalizeSidebarWidth,
  type ResolvedSidebarEntry,
  type SidebarIconPresentation,
  type SidebarUser,
  type SidebarVisibleLayout,
  Sidebar as UISidebar
} from '../Sidebar'
import { UserAccountPanel } from '../UserAccountPanel'
import {
  type SidebarOpenMode,
  useResolvedSidebarShortcuts,
  useSidebarNavigationSnapshot,
  useSidebarShortcutActivation,
  useSidebarShortcutRegistry
} from './sidebarShortcuts'

const FeedbackDialog = lazy(() => import('../feedback/FeedbackDialog'))

const logger = loggerService.withContext('Sidebar')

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
  const { activeTab, updateTab } = useTabs()
  const notificationCenter = useNotificationCenter()
  const unreadDescriptionId = useId()
  const showUserInFooter = isSidebarAccountInFooter()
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
  const restoreFocusAfterActionRef = useRef(false)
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
  const handleUserMenuOpenChange = useCallback(
    (open: boolean) => {
      setUserMenuOpen(open)
      if (!open && layout === 'hidden') setHoverVisible(false)
    },
    [layout]
  )
  const runAfterUserMenuClose = useCallback(
    (action: () => void | Promise<void>, options?: { restoreFocus?: boolean }) => {
      pendingMenuActionRef.current = action
      restoreFocusAfterActionRef.current = options?.restoreFocus === true
      handleUserMenuOpenChange(false)
    },
    [handleUserMenuOpenChange]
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
          <span className="pointer-events-none absolute top-0.5 right-0.5 size-1.5 rounded-full bg-destructive">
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
  const renderUserMenu = () =>
    userMenuOpen ? (
      <DropdownMenuContent
        aria-label={t('sidebar.account_menu')}
        align="start"
        side={showUserInFooter ? 'top' : 'bottom'}
        sideOffset={8}
        className="w-56"
        onCloseAutoFocus={(event) => {
          if (openingNotificationsRef.current) {
            event.preventDefault()
            openingNotificationsRef.current = false
          }
          const action = pendingMenuActionRef.current
          if (!action) return
          pendingMenuActionRef.current = null
          // Actions that only open a tab leave focus on the avatar; dialogs take focus themselves.
          if (!restoreFocusAfterActionRef.current) event.preventDefault()
          restoreFocusAfterActionRef.current = false
          void Promise.resolve()
            .then(action)
            .catch((error) => logger.error('Failed to run account menu action', error as Error))
        }}
        onClick={(event) => event.stopPropagation()}>
        <UserAccountPanel
          onRequestClose={() => handleUserMenuOpenChange(false)}
          onNotificationsOpen={() => {
            openingNotificationsRef.current = true
          }}>
          <HelpMenu onFeedbackClick={handleOpenFeedback} runAfterClose={runAfterUserMenuClose} />
        </UserAccountPanel>
      </DropdownMenuContent>
    ) : null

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
        const activate = (mode: SidebarOpenMode = 'current') => {
          if (!isResolved || !provider) return
          void activateShortcut(provider, shortcut.target, resolution.resource, mode).catch(() =>
            toast.error(t('common.error'))
          )
          setHoverVisible(false)
        }
        const activateInNewTab =
          isResolved && provider && resolution.resource.supportsNewTab ? () => activate('new-tab') : undefined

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
                  },
                  {
                    type: 'item' as const,
                    id: `sidebar.open-in-new-window.${shortcut.id}`,
                    label: t('tab.open_in_new_window'),
                    onSelect: () => activate('new-window')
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
    [activateShortcut, navigation, registry, remove, resolutions, t]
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
    setFeedbackDialogMounted(true)
    setFeedbackOpen(true)
  }, [])

  const launchpadLabel = t('title.launchpad')
  const isLaunchpadActive = activeTab?.url === LAUNCHPAD_URL
  const openLaunchpad = () => {
    openLaunchpadInTab(activeTab, launchpadLabel, updateTab)
    setHoverVisible(false)
  }

  const sidebarProps = {
    isFullscreen,
    entries,
    emptyHint: t('sidebar.empty_hint', { launchpad: launchpadLabel }),
    user: sidebarUser,
    listAction: (listLayout: SidebarVisibleLayout) => {
      const iconOnly = listLayout === 'icon'
      return (
        <div className={iconOnly ? 'mt-1 flex justify-center px-1.5' : 'mt-0.5 px-2'}>
          <Tooltip content={launchpadLabel} placement="right" delay={400} fullWidthTrigger={!iconOnly}>
            <Button
              type="button"
              variant="ghost"
              size={iconOnly ? 'icon' : 'default'}
              aria-label={launchpadLabel}
              aria-current={isLaunchpadActive ? 'page' : undefined}
              data-active={isLaunchpadActive || undefined}
              onClick={openLaunchpad}
              className={
                iconOnly
                  ? 'shell-navigation-item size-9 rounded-full transition-none [-webkit-app-region:no-drag]'
                  : 'shell-navigation-item flex w-full justify-start gap-2.5 rounded-full px-2.5 py-1.75 text-[13px] transition-none [-webkit-app-region:no-drag]'
              }>
              <LayoutGrid className="size-4.5" strokeWidth={1.6} />
              {!iconOnly && <span>{launchpadLabel}</span>}
            </Button>
          </Tooltip>
        </div>
      )
    },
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
      {layout === 'hidden' && (
        <DropdownMenu modal={false} open={hoverVisible && userMenuOpen} onOpenChange={handleUserMenuOpenChange}>
          <UISidebar
            width={activeSidebarWidth}
            setWidth={setSidebarWidth}
            isFloating
            floatingOpen={hoverVisible}
            onDismiss={() => {
              if (!userMenuOpen) setHoverVisible(false)
            }}
            {...sidebarProps}
          />
          {hoverVisible && renderUserMenu()}
        </DropdownMenu>
      )}
      {feedbackDialogMounted ? (
        <Suspense fallback={null}>
          <FeedbackDialog open={feedbackOpen} onOpenChange={setFeedbackOpen} />
        </Suspense>
      ) : null}
    </div>
  )
}
