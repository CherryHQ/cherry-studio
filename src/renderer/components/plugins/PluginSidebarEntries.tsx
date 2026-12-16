import { memo, useMemo } from 'react'
import { useTranslation } from 'react-i18next'

import {
  appSidebarPageSlot,
  type AppSidebarPageSlotContribution,
  type RegisteredSlotEntry,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@cherrystudio/plugin-sdk/ui'
import { Button, MenuItem, Tooltip } from '@cherrystudio/ui'
import type { SidebarVisibleLayout } from '@renderer/components/Sidebar'
import { uiPluginRegistry, usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
import { parseAppRouteUrl } from '@renderer/utils/appRouteUrl'

import { type SidebarNavigationSnapshot, useSidebarActivationGateway } from '../app/sidebarShortcuts'
import { buildPluginPageUrl, parsePluginPagePathname } from './pluginSidebarRoute'

const FULL_ICON_PRESENTATION = { slotSize: 18, glyphSize: 16 } as const
const ICON_ICON_PRESENTATION = { slotSize: 24, glyphSize: 18 } as const

function PluginSidebarEntryButton({
  entry,
  layout,
  isActive,
  onOpen
}: {
  readonly entry: RegisteredSlotEntry<AppSidebarPageSlotContribution>
  readonly layout: SidebarVisibleLayout
  readonly isActive: boolean
  readonly onOpen: (label: string, inNewTab?: boolean) => void
}) {
  const { t } = usePluginNamespaceTranslation(entry.pluginId)
  const label = t(entry.contribution.titleKey)
  const Icon = entry.contribution.icon
  const presentation = layout === 'icon' ? ICON_ICON_PRESENTATION : FULL_ICON_PRESENTATION

  const iconNode = (
    <span
      data-slot="sidebar-entry-icon"
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center"
      style={{ width: presentation.slotSize, height: presentation.slotSize }}>
      <Icon size={presentation.glyphSize} strokeWidth={1.6} />
    </span>
  )

  if (layout === 'icon') {
    return (
      <Tooltip content={label} placement="right" delay={400}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={label}
          aria-current={isActive ? 'page' : undefined}
          data-active={isActive || undefined}
          data-testid={`plugin-sidebar-entry-${entry.pluginId}-${entry.contribution.id}`}
          onClick={() => onOpen(label)}
          onMouseDown={(event) => {
            if (event.button === 1) event.preventDefault()
          }}
          onAuxClick={(event) => {
            if (event.button === 1) {
              event.preventDefault()
              onOpen(label, true)
            }
          }}
          className="shell-navigation-item relative flex h-9 w-9 items-center justify-center rounded-full border-[0.5px] border-transparent [--app-nav-state-transition:none] [&_svg:not([class*='size-'])]:size-4.5">
          {iconNode}
        </Button>
      </Tooltip>
    )
  }

  return (
    <Tooltip content={label} placement="right" delay={400} fullWidthTrigger>
      <MenuItem
        variant="ghost"
        icon={iconNode}
        label={label}
        aria-label={label}
        active={isActive}
        aria-current={isActive ? 'page' : undefined}
        data-testid={`plugin-sidebar-entry-${entry.pluginId}-${entry.contribution.id}`}
        onClick={() => onOpen(label)}
        onMouseDown={(event) => {
          if (event.button === 1) event.preventDefault()
        }}
        onAuxClick={(event) => {
          if (event.button === 1) {
            event.preventDefault()
            onOpen(label, true)
          }
        }}
        className="shell-navigation-item rounded-full border-[0.5px] [--app-nav-state-transition:none]"
      />
    </Tooltip>
  )
}

export const PluginSidebarEntries = memo(function PluginSidebarEntries({
  layout,
  navigation,
  registry = uiPluginRegistry
}: {
  readonly layout: SidebarVisibleLayout
  readonly navigation: SidebarNavigationSnapshot
  readonly registry?: UiPluginRegistry
}) {
  useTranslation()
  const snapshot = useUiPluginRegistrySnapshot(registry)
  const gateway = useSidebarActivationGateway()
  const entries = useMemo(() => {
    void snapshot.version
    return registry.getSlotEntries(appSidebarPageSlot)
  }, [registry, snapshot.version])

  if (entries.length === 0) return null

  const activePathname = parseAppRouteUrl(navigation.url)?.pathname ?? ''
  const activeTarget = parsePluginPagePathname(activePathname)

  return (
    <div
      className={
        layout === 'icon'
          ? 'mt-1 flex flex-col items-center gap-1 px-1.5 [-webkit-app-region:no-drag]'
          : 'mt-1 space-y-0.5 px-2 [-webkit-app-region:no-drag]'
      }>
      {entries.map((entry) => {
        const url = buildPluginPageUrl(entry.pluginId, entry.contribution.id)
        const isActive = activeTarget?.pluginId === entry.pluginId && activeTarget?.pageId === entry.contribution.id

        return (
          <PluginSidebarEntryButton
            key={`${entry.pluginId}:${entry.contribution.id}`}
            entry={entry}
            layout={layout}
            isActive={isActive}
            onOpen={(label, inNewTab) => {
              gateway.openWorkspace(
                {
                  url,
                  title: label,
                  matchesCurrent: (tabUrl) => parseAppRouteUrl(tabUrl)?.pathname === url,
                  matchesTab: (tabUrl) => parseAppRouteUrl(tabUrl)?.pathname === url
                },
                inNewTab ? 'new-tab' : 'current'
              )
            }}
          />
        )
      })}
    </div>
  )
})
