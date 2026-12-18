import { useNavigate } from '@tanstack/react-router'
import { Blocks, ChevronRight } from 'lucide-react'
import { type KeyboardEvent, memo, useCallback, useDeferredValue, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace, type PluginIconDescriptor } from '@cherrystudio/plugin-sdk/ui'
import { Badge, EmptyState, ScrollArea, Switch } from '@cherrystudio/ui'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import {
  ExtensionsRowAction,
  extensionsListGridClassName,
  extensionsListRowClassName,
  pairRows
} from '@renderer/components/extensions/ExtensionsList'
import { PluginIcon } from '@renderer/components/plugins/PluginIcon'
import { ResourceCatalogSearchInput } from '@renderer/components/resourceCatalog/ResourceCatalogSearchInput'
import { settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import {
  SettingGroup,
  SettingRowTitle,
  SettingsContentBody,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { DynamicVirtualList } from '@renderer/components/VirtualList'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  uiPluginRegistry,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import { isTruePlugin } from '@shared/utils/pluginClassification'

import { usePluginCatalog } from './usePluginCatalog'

interface PluginsSettingsProps {
  readonly registry?: UiPluginRegistry
}

interface PreparedPluginItem {
  readonly item: PluginCatalogItem
  readonly title: string
  readonly description?: string
  readonly pluginIcon?: PluginIconDescriptor
  readonly haystack: string
  readonly buttonLabel: string
}

const PLUGIN_ROW_ESTIMATE_PX = 60

const pluginBadgeClassName = 'shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground'

function activateRowOnKeyDown(event: KeyboardEvent<HTMLDivElement>, activate: () => void) {
  if (event.target !== event.currentTarget) return
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    activate()
  }
}

interface PluginCatalogRowProps {
  readonly item: PluginCatalogItem
  readonly title: string
  readonly description?: string
  readonly pluginIcon?: PluginIconDescriptor
  readonly buttonLabel: string
  readonly pending: boolean
  readonly builtinBadgeLabel: string
  readonly skillsBadgeLabel?: string
  readonly mcpBadgeLabel?: string
  readonly onOpenDetail: (pluginId: string) => void
  readonly onToggle: (pluginId: string, displayName: string, nextEnabled: boolean) => void
}

const PluginCatalogRow = memo(function PluginCatalogRow({
  item,
  title,
  description,
  pluginIcon,
  buttonLabel,
  pending,
  builtinBadgeLabel,
  skillsBadgeLabel,
  mcpBadgeLabel,
  onOpenDetail,
  onToggle
}: PluginCatalogRowProps) {
  const pluginId = item.id
  const enabled = item.installState === 'installed-enabled'
  const logoDataUrl = item.display?.logoDataUrl
  const handleOpen = () => onOpenDetail(pluginId)

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label={title}
      onClick={handleOpen}
      onKeyDown={(event) => activateRowOnKeyDown(event, handleOpen)}
      className={cn(extensionsListRowClassName, 'flex min-w-0 items-center gap-3')}>
      {logoDataUrl ? (
        <img
          src={logoDataUrl}
          alt={title}
          loading="lazy"
          decoding="async"
          className="size-10 shrink-0 rounded-xl object-contain"
        />
      ) : pluginIcon?.svgIcon ? (
        // svgIcon artwork is full-bleed tile art, so it fills the tile instead of sitting inside one.
        <div className="size-10 shrink-0 overflow-hidden rounded-xl">
          <PluginIcon icon={pluginIcon.icon} svgIcon={pluginIcon.svgIcon} variant="tile" />
        </div>
      ) : (
        <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-background text-muted-foreground">
          {pluginIcon ? (
            <PluginIcon icon={pluginIcon.icon} size={20} className="size-5" />
          ) : (
            <Blocks className="size-5" aria-hidden />
          )}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <SettingRowTitle className="min-w-0 flex-nowrap font-medium">
            <span className="truncate">{title}</span>
          </SettingRowTitle>
          {!item.builtin && item.version && item.version !== '0.0.0' && (
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">v{item.version}</span>
          )}
          {item.builtin && <Badge className={pluginBadgeClassName}>{builtinBadgeLabel}</Badge>}
          {skillsBadgeLabel && <Badge className={pluginBadgeClassName}>{skillsBadgeLabel}</Badge>}
          {mcpBadgeLabel && <Badge className={pluginBadgeClassName}>{mcpBadgeLabel}</Badge>}
        </div>
        {description && <p className="mt-0.5 truncate text-xs leading-4 text-muted-foreground">{description}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-2" onClick={(e) => e.stopPropagation()}>
        <Switch
          size="sm"
          aria-label={title}
          checked={enabled}
          disabled={pending}
          onCheckedChange={(checked) => onToggle(pluginId, title, checked)}
        />
        <ExtensionsRowAction label={buttonLabel} aria-label={`${buttonLabel}: ${title}`} onClick={handleOpen}>
          <ChevronRight />
        </ExtensionsRowAction>
      </div>
    </div>
  )
})

export function PluginsSettings({ registry = uiPluginRegistry }: PluginsSettingsProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const extensionsCtx = useOptionalExtensionsContext()
  const uiSnapshot = useUiPluginRegistrySnapshot(registry)
  const { rawCatalog, catalog, isLoading, refresh, patchPlugin, upsertPlugin, removePlugin } = usePluginCatalog()
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [searchText, setSearchText] = useState('')
  const deferredSearchText = useDeferredValue(searchText)
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(null)
  const catalogIdsRef = useRef<Set<string>>(new Set())
  catalogIdsRef.current = useMemo(() => new Set(catalog.map((item) => item.id)), [catalog])

  useIpcOn('plugin.state_changed', (summary) => {
    if (summary.installState === 'uninstalled') {
      removePlugin(summary.id)
      return
    }
    if (catalogIdsRef.current.has(summary.id)) {
      patchPlugin(summary.id, summary)
      return
    }
    void ipcApi
      .request('plugin.get', { pluginId: summary.id })
      .then((item) => {
        if (!item) {
          void refresh()
          return
        }
        upsertPlugin(item)
      })
      .catch(() => {
        void refresh()
      })
  })

  const togglePlugin = useCallback(
    async (pluginId: string, displayName: string, nextEnabled: boolean) => {
      setPendingIds((prev) => new Set(prev).add(pluginId))
      try {
        const updated = await ipcApi.request('plugin.set_enabled', { pluginId, enabled: nextEnabled })
        patchPlugin(pluginId, updated)
        if (nextEnabled) registry.enablePlugin(pluginId)
        else registry.disablePlugin(pluginId)
      } catch {
        toast.error({ title: t('settings.plugins.toggleFailed', { name: displayName }) })
      } finally {
        setPendingIds((prev) => {
          const next = new Set(prev)
          next.delete(pluginId)
          return next
        })
      }
    },
    [patchPlugin, registry, t]
  )

  const openPluginDetail = useCallback(
    (pluginId: string) => {
      void navigate({ to: '/app/marketplace/plugins/$pluginId', params: { pluginId } })
    },
    [navigate]
  )

  const handleToggleRow = useCallback(
    (pluginId: string, displayName: string, checked: boolean) => {
      void togglePlugin(pluginId, displayName, checked)
    },
    [togglePlugin]
  )

  const truePlugins = useMemo(() => catalog.filter(isTruePlugin), [catalog])
  const builtinBadgeLabel = t('settings.plugins.builtinBadge')

  const preparedCatalog = useMemo<readonly PreparedPluginItem[]>(() => {
    void uiSnapshot.version
    const configureLabel = t('settings.plugins.configure')
    const detailsLabel = t('settings.plugins.details')

    return truePlugins.map((item) => {
      const settingsEntry = registry.getSettingsPage(item.id)
      const pluginNs = [getPluginI18nNamespace(item.id), 'translation']
      const title = settingsEntry
        ? String(t(settingsEntry.contribution.titleKey, { ns: pluginNs, defaultValue: item.id }))
        : (item.display?.displayName ?? item.id)
      const description = settingsEntry?.contribution.descriptionKey
        ? String(t(settingsEntry.contribution.descriptionKey, { ns: pluginNs, defaultValue: '' }))
        : (item.display?.shortDescription ?? item.display?.longDescription)
      const hasSettingsPage = Boolean(
        settingsEntry && ((settingsEntry.contribution.schema?.length ?? 0) > 0 || settingsEntry.contribution.component)
      )
      const buttonLabel = hasSettingsPage || item.builtin ? configureLabel : detailsLabel
      const pluginIcon = registry.getPluginIcon(item.id)
      const haystack = `${title} ${item.id} ${description ?? ''} ${item.display?.developerName ?? ''}`.toLowerCase()

      return { item, title, description, pluginIcon, haystack, buttonLabel }
    })
  }, [registry, t, truePlugins, uiSnapshot.version])

  const filteredCatalog = useMemo(() => {
    const keywords = deferredSearchText.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (keywords.length === 0) return [...preparedCatalog]

    return preparedCatalog.filter((entry) => keywords.every((keyword) => entry.haystack.includes(keyword)))
  }, [preparedCatalog, deferredSearchText])

  const pluginRows = useMemo(() => pairRows(filteredCatalog), [filteredCatalog])
  const estimatePluginRowSize = useCallback(() => PLUGIN_ROW_ESTIMATE_PX, [])
  const getPluginRowKey = useCallback((index: number) => pluginRows[index]?.[0].item.id ?? index, [pluginRows])
  const listScrollerProps = useMemo(() => ({ 'aria-label': t('settings.plugins.title') }), [t])

  const renderPluginItem = useCallback(
    (entry: PreparedPluginItem) => {
      const skillsCount = entry.item.skills?.length ?? 0
      const mcpCount = entry.item.mcpServers?.length ?? 0
      return (
        <div role="listitem" key={entry.item.id} className="min-w-0">
          <PluginCatalogRow
            item={entry.item}
            title={entry.title}
            description={entry.description}
            pluginIcon={entry.pluginIcon}
            buttonLabel={entry.buttonLabel}
            pending={pendingIds.has(entry.item.id)}
            builtinBadgeLabel={builtinBadgeLabel}
            skillsBadgeLabel={
              skillsCount > 0 ? t('settings.plugins.skillsCountBadge', { count: skillsCount }) : undefined
            }
            mcpBadgeLabel={mcpCount > 0 ? t('settings.plugins.mcpCountBadge', { count: mcpCount }) : undefined}
            onOpenDetail={openPluginDetail}
            onToggle={handleToggleRow}
          />
        </div>
      )
    },
    [builtinBadgeLabel, handleToggleRow, openPluginDetail, pendingIds, t]
  )
  const renderPluginRow = useCallback(
    (pair: readonly PreparedPluginItem[]) => (
      <div className={cn(extensionsListGridClassName, 'pb-2')}>{pair.map(renderPluginItem)}</div>
    ),
    [renderPluginItem]
  )

  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 flex-1 flex-col">
      <SettingsPageHeader
        title={t('settings.plugins.title')}
        className="mb-3"
        actionLayout="toolbar"
        action={
          <>
            <ResourceCatalogSearchInput
              value={searchText}
              onValueChange={setSearchText}
              placeholder={t('extensions.search.plugins')}
              aria-label={t('extensions.search.plugins')}
              className="w-72 max-w-full"
            />
            {extensionsCtx && <ExtensionsAddMenu context="plugins" />}
          </>
        }
      />

      {/* The top padding keeps the first row's focus halo inside the scroll clip; the margin cancels it. */}
      <ScrollArea
        className="-mt-[3px] min-h-0 flex-1"
        viewportProps={{ ref: setScrollElement }}
        contentProps={{ className: '@container pt-[3px]' }}>
        <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
          {isLoading && rawCatalog === undefined ? null : filteredCatalog.length === 0 ? (
            <EmptyState
              compact
              title={truePlugins.length === 0 ? t('settings.plugins.emptyTitle') : undefined}
              description={truePlugins.length === 0 ? t('settings.plugins.emptyDescription') : t('common.no_results')}
              className="py-16"
            />
          ) : (
            <DynamicVirtualList
              externalScrollElement={scrollElement}
              list={pluginRows}
              role="list"
              scrollerProps={listScrollerProps}
              estimateSize={estimatePluginRowSize}
              overscan={6}
              getItemKey={getPluginRowKey}>
              {renderPluginRow}
            </DynamicVirtualList>
          )}
        </SettingGroup>
      </ScrollArea>
    </SettingsContentBody>
  )
}
