import { arrayMove } from '@dnd-kit/helpers'
import { CircleOff, ExternalLink, LoaderCircle, Settings, WifiOff } from 'lucide-react'
import type { ReactElement, Ref } from 'react'
import {
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useOptimistic,
  useState
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, DropdownMenuTrigger, Tooltip } from '@cherrystudio/ui'
import { usePersistCache } from '@data/hooks/useCache'
import { usePreference } from '@data/hooks/usePreference'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import { OpenInNewWindowIcon } from '@renderer/components/icons/WindowIcons'
import useAvatar from '@renderer/hooks/useAvatar'
import { useCherryCloudSubscribeReminder } from '@renderer/hooks/useCherryCloudPlans'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { openSettingsTab } from '@renderer/services/mainWindowNavigation'
import { toast } from '@renderer/services/toast'
import { isLaunchpadSidebarShortcut } from '@renderer/utils/sidebar'

import { AppUpdateButton } from '../layout/ShellTabBarActions'
import { UserAccountMenu } from '../layout/UserAccountMenu'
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
import {
  type SidebarOpenMode,
  useResolvedSidebarShortcuts,
  useSidebarNavigationSnapshot,
  useSidebarShortcutActivation,
  useSidebarShortcutRegistry
} from './sidebarShortcuts'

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
  const showUserInFooter = isSidebarAccountInFooter()
  const [userName] = usePreference('app.user.name')
  const { shortcuts, remove, reorder } = useSidebarShortcuts()
  const registry = useSidebarShortcutRegistry()
  const resolutions = useResolvedSidebarShortcuts(shortcuts, registry)
  const activateShortcut = useSidebarShortcutActivation()
  const navigation = useSidebarNavigationSnapshot()

  const [sidebarWidth, setSidebarWidth] = usePersistCache('ui.sidebar.width')
  const [, setLastVisibleWidth] = usePersistCache('ui.sidebar.last_visible_width')
  const [previewSidebarWidth, setPreviewSidebarWidth] = useState<number | null>(null)
  const [userMenuOpen, setUserMenuOpen] = useState(false)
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
        data-navigation-account="sidebar"
        aria-describedby={notificationCenter?.hasUnread || showSubscribeDot ? unreadDescriptionId : undefined}>
        {trigger}
      </DropdownMenuTrigger>
    ),
    [notificationCenter?.hasUnread, showSubscribeDot, unreadDescriptionId]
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
                    icon: <ExternalLink size={14} />,
                    onSelect: activateInNewTab
                  },
                  {
                    type: 'item' as const,
                    id: `sidebar.open-in-new-window.${shortcut.id}`,
                    label: t('tab.open_in_new_window'),
                    icon: <OpenInNewWindowIcon size={14} />,
                    onSelect: () => activate('new-window')
                  }
                ]
              : []),
            ...(isLaunchpadSidebarShortcut(shortcut.target)
              ? []
              : [
                  {
                    type: 'item' as const,
                    id: `sidebar.remove.${shortcut.id}`,
                    label: t('launchpad.unpin_from_sidebar'),
                    icon: <SidebarShortcutIcon size={14} pinned />,
                    onSelect: () => remove(shortcut.target)
                  }
                ])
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

  const settingsLabel = t('settings.title')
  const sidebarProps = {
    isFullscreen,
    entries,
    emptyHint: t('sidebar.empty_hint', { launchpad: t('title.launchpad') }),
    user: sidebarUser,
    actions:
      !showUserInFooter && layout !== 'hidden'
        ? (footerLayout: SidebarVisibleLayout) => (
            <Tooltip content={settingsLabel} placement="right" delay={400} fullWidthTrigger={footerLayout === 'full'}>
              <Button
                type="button"
                variant="ghost"
                size={footerLayout === 'icon' ? 'icon' : 'default'}
                aria-label={settingsLabel}
                onClick={() => openSettingsTab()}
                className={
                  footerLayout === 'icon'
                    ? 'shell-navigation-item size-9 rounded-full'
                    : 'shell-navigation-item flex w-full items-center justify-start gap-2.5 rounded-full px-2.5 py-1.75 text-[13px]'
                }>
                <Settings className="size-4.5" strokeWidth={1.6} />
                {footerLayout === 'full' && <span>{settingsLabel}</span>}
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
      <UserAccountMenu
        open={userMenuOpen && (layout !== 'hidden' || hoverVisible)}
        onOpenChange={handleUserMenuOpenChange}
        side={showUserInFooter ? 'top' : 'bottom'}>
        <UISidebar
          width={activeSidebarWidth}
          setWidth={setSidebarWidth}
          onHoverChange={setHoverVisible}
          onResizePreview={setPreviewSidebarWidth}
          onResizeCollapse={setLastVisibleWidth}
          {...sidebarProps}
        />
        {layout === 'hidden' && (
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
        )}
      </UserAccountMenu>
    </div>
  )
}
