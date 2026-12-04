import { arrayMove } from '@dnd-kit/helpers'
import { CircleOff, ExternalLink, LoaderCircle, WifiOff } from 'lucide-react'
import type { Ref } from 'react'
import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useOptimistic, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { usePersistCache } from '@data/hooks/useCache'
import SidebarShortcutIcon from '@renderer/components/icons/SidebarShortcutIcon'
import { OpenInNewWindowIcon } from '@renderer/components/icons/WindowIcons'
import { useSidebarShortcuts } from '@renderer/hooks/useSidebarShortcuts'
import { toast } from '@renderer/services/toast'
import { createSidebarShortcutTarget, SIDEBAR_SHORTCUT_PROVIDER_IDS } from '@renderer/utils/sidebar'
import { createSidebarShortcutId, type SidebarShortcutItem } from '@shared/data/preference/preferenceTypes'

import { AppUpdateButton } from '../layout/ShellTabBarActions'
import { useAccountTrigger, UserAccountMenu } from '../layout/UserAccountMenu'
import { PluginSidebarEntries } from '../plugins/PluginSidebarEntries'
import {
  getSidebarDisplayWidthCss,
  getSidebarLayout,
  normalizeSidebarWidth,
  type ResolvedSidebarEntry,
  type SidebarIconPresentation,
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

const launchpadTarget = createSidebarShortcutTarget(SIDEBAR_SHORTCUT_PROVIDER_IDS.LAUNCHPAD, 'launchpad')
const launchpadShortcut: SidebarShortcutItem = {
  type: 'shortcut',
  id: createSidebarShortcutId(launchpadTarget),
  target: launchpadTarget
}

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
  const { user, renderUserTrigger } = useAccountTrigger('sidebar')
  const { shortcuts, remove, reorder } = useSidebarShortcuts()
  const registry = useSidebarShortcutRegistry()
  const entriesToResolve = useMemo(() => [launchpadShortcut, ...shortcuts], [shortcuts])
  const resolutions = useResolvedSidebarShortcuts(entriesToResolve, registry)
  const activateShortcut = useSidebarShortcutActivation()
  const navigation = useSidebarNavigationSnapshot()

  const [sidebarWidth, setSidebarWidth] = usePersistCache('ui.sidebar.width')
  const [, setLastVisibleWidth] = usePersistCache('ui.sidebar.last_visible_width')
  const [previewSidebarWidth, setPreviewSidebarWidth] = useState<number | null>(null)
  const [userMenuOpen, setUserMenuOpen] = useState(false)
  const [hoverVisible, setHoverVisible] = useState(false)
  const normalizedSidebarWidth = normalizeSidebarWidth(sidebarWidth)
  const activeSidebarWidth = previewSidebarWidth ?? normalizedSidebarWidth
  const layout = getSidebarLayout(activeSidebarWidth)

  useLayoutEffect(() => {
    const displayWidth = getSidebarDisplayWidthCss(activeSidebarWidth)
    document.documentElement.style.setProperty('--sidebar-width', displayWidth)
    document.documentElement.style.setProperty('--notification-left', layout === 'hidden' ? '0px' : displayWidth)
  }, [activeSidebarWidth, layout])

  useEffect(() => {
    if (previewSidebarWidth !== null) return
    if (normalizedSidebarWidth !== sidebarWidth) setSidebarWidth(normalizedSidebarWidth)
  }, [normalizedSidebarWidth, previewSidebarWidth, setSidebarWidth, sidebarWidth])

  useEffect(() => {
    if (layout === 'hidden') {
      setUserMenuOpen(false)
      setHoverVisible(false)
    }
  }, [layout])

  const handleUserMenuOpenChange = useCallback(
    (open: boolean) => {
      setUserMenuOpen(open)
      if (!open && layout === 'hidden') setHoverVisible(false)
    },
    [layout]
  )

  const resolvedEntries = useMemo(
    () =>
      resolutions.map((resolution) => {
        const { shortcut } = resolution
        const isLaunchpad = shortcut.id === launchpadShortcut.id
        const provider = registry.resolve(shortcut.target)
        const isResolved = resolution.status === 'resolved'
        const label = isResolved
          ? resolution.resource.label
          : isLaunchpad
            ? t('title.launchpad')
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
        const activateInNewTab = isResolved && provider ? () => activate('new-tab') : undefined
        const dataUi =
          shortcut.target.locator.providerId === 'core.app' && shortcut.target.locator.resourceId === 'marketplace'
            ? 'sidebar.extensions'
            : undefined

        return {
          key: shortcut.id,
          dataUi,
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
            ...(isLaunchpad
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
  const fixedEntry = resolvedEntries[0]
  const sortableEntries = useMemo(() => resolvedEntries.slice(1), [resolvedEntries])
  const [entries, setOptimisticEntryOrder] = useOptimistic(sortableEntries, applyEntryOrder)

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

  const sidebarProps = {
    isFullscreen,
    entries,
    fixedEntry,
    emptyHint: t('sidebar.empty_hint', { launchpad: t('title.launchpad') }),
    user,
    userAction: layout === 'full' ? <AppUpdateButton placement="top" /> : undefined,
    extraContent: (visibleLayout: SidebarVisibleLayout) => (
      <PluginSidebarEntries layout={visibleLayout} navigation={navigation} />
    ),
    renderUserTrigger,
    onEntriesReorder: handleReorder
  }

  return (
    <div ref={ref} id="app-sidebar" data-ui="app.sidebar" className="relative h-full [-webkit-app-region:no-drag]">
      <UserAccountMenu
        open={userMenuOpen && (layout !== 'hidden' || hoverVisible)}
        onOpenChange={handleUserMenuOpenChange}
        side="top">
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
