import { useNavigate } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'
import { type KeyboardEvent, memo, useCallback, useDeferredValue, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Badge, Button, EmptyState, ScrollArea, Switch } from '@cherrystudio/ui'
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import { ExtensionsAddMenu } from '@renderer/components/extensions/ExtensionsAddMenu'
import { useOptionalExtensionsContext } from '@renderer/components/extensions/ExtensionsContext'
import { PluginIcon } from '@renderer/components/plugins/PluginIcon'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentBody,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { DynamicVirtualList } from '@renderer/components/VirtualList'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  uiPluginRegistry,
  type UiPluginRegistry,
  usePluginsI18nVersion,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { getPluginDisplayName, getPluginSettingsIcon } from '@renderer/utils/pluginDisplay'
import { getPluginI18nNamespace, type PluginIconDescriptor } from '@renderer/utils/pluginUi'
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
  readonly pluginIcon: PluginIconDescriptor
  readonly haystack: string
  readonly buttonLabel: string
}

const PLUGIN_ROW_ESTIMATE_PX = 68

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
  readonly pluginIcon: PluginIconDescriptor
  readonly buttonLabel: string
  readonly pending: boolean
  readonly builtinBadgeLabel: string
  readonly updateBadgeLabel?: string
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
  updateBadgeLabel,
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
    <>
      <div
        role="button"
        tabIndex={0}
        aria-label={title}
        onClick={handleOpen}
        onKeyDown={(event) => activateRowOnKeyDown(event, handleOpen)}
        className="cursor-pointer bg-transparent py-1">
        <SettingRow>
          {/* The basis keeps the badges readable: below it the controls wrap instead of squeezing this column. */}
          <div className="flex min-w-0 grow basis-40 items-center gap-2.5">
            {logoDataUrl ? (
              <img
                src={logoDataUrl}
                alt={title}
                loading="lazy"
                decoding="async"
                className="size-4 shrink-0 rounded object-contain [color-scheme:light] dark:[color-scheme:dark]"
              />
            ) : (
              <PluginIcon
                icon={pluginIcon.icon}
                svgIcon={pluginIcon.svgIcon}
                prefer="svgIcon"
                size={16}
                className="size-4 shrink-0 rounded object-contain text-muted-foreground"
              />
            )}
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <SettingRowTitle className="font-medium wrap-anywhere">{title}</SettingRowTitle>
                {!item.builtin && item.version && item.version !== '0.0.0' && (
                  <span className="max-w-full text-xs wrap-anywhere text-muted-foreground tabular-nums">
                    v{item.version}
                  </span>
                )}
                {item.builtin && (
                  <Badge
                    variant="secondary"
                    className="shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                    {builtinBadgeLabel}
                  </Badge>
                )}
                {updateBadgeLabel && <Badge variant="secondary">{updateBadgeLabel}</Badge>}
                {skillsBadgeLabel && (
                  <Badge
                    variant="secondary"
                    className="shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                    {skillsBadgeLabel}
                  </Badge>
                )}
                {mcpBadgeLabel && (
                  <Badge
                    variant="secondary"
                    className="shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                    {mcpBadgeLabel}
                  </Badge>
                )}
              </div>
              {description && (
                <p className="min-w-0 flex-1 truncate text-xs leading-4 text-muted-foreground">{description}</p>
              )}
            </div>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2" onClick={(e) => e.stopPropagation()}>
            <Switch
              size="sm"
              aria-label={title}
              checked={enabled}
              disabled={pending}
              onCheckedChange={(checked) => onToggle(pluginId, title, checked)}
            />
            <Button
              variant="ghost"
              size="sm"
              className="h-8 gap-1 px-2 text-muted-foreground hover:text-foreground"
              onClick={handleOpen}>
              <span>{buttonLabel}</span>
              <ChevronRight className="size-3.5" />
            </Button>
          </div>
        </SettingRow>
      </div>
      <SettingDivider className={settingsFlatDividerClassName} />
    </>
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
  const pendingCatalogReadsRef = useRef(new Map<string, symbol>())

  useIpcOn('plugin.state_changed', (summary) => {
    if (rawCatalog === undefined) {
      void refresh()
      return
    }
    if (summary.installState === 'uninstalled') {
      pendingCatalogReadsRef.current.delete(summary.id)
      removePlugin(summary.id)
      return
    }
    patchPlugin(summary.id, summary)
    const request = Symbol()
    pendingCatalogReadsRef.current.set(summary.id, request)
    void ipcApi
      .request('plugin.get', { pluginId: summary.id })
      .then((item) => {
        if (pendingCatalogReadsRef.current.get(summary.id) !== request) return
        if (!item) {
          void refresh()
          return
        }
        upsertPlugin(item)
      })
      .catch(() => {
        if (pendingCatalogReadsRef.current.get(summary.id) === request) void refresh()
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

  const truePlugins = useMemo(
    () => catalog.filter(isTruePlugin).sort((left, right) => Number(left.builtin) - Number(right.builtin)),
    [catalog]
  )
  const pluginIds = useMemo(() => truePlugins.map((item) => item.id), [truePlugins])
  const localeVersion = usePluginsI18nVersion(pluginIds)
  const builtinBadgeLabel = t('settings.plugins.builtinBadge')

  const preparedCatalog = useMemo<readonly PreparedPluginItem[]>(() => {
    localeVersion
    uiSnapshot.version
    const configureLabel = t('settings.plugins.configure')
    const detailsLabel = t('settings.plugins.details')

    return truePlugins.map((item) => {
      const settingsEntry = registry.getSettingsPage(item.id)
      const pluginNs = [getPluginI18nNamespace(item.id), 'translation']
      const displayName = getPluginDisplayName(item, t)
      const title = settingsEntry
        ? String(t(settingsEntry.contribution.titleKey, { ns: pluginNs, defaultValue: displayName }))
        : displayName
      const description = settingsEntry?.contribution.descriptionKey
        ? String(t(settingsEntry.contribution.descriptionKey, { ns: pluginNs, defaultValue: '' }))
        : (item.display?.shortDescription ?? item.display?.longDescription)
      const hasSettingsPage = Boolean(
        settingsEntry && ((settingsEntry.contribution.schema?.length ?? 0) > 0 || settingsEntry.contribution.component)
      )
      const buttonLabel = hasSettingsPage || item.builtin ? configureLabel : detailsLabel
      const pluginIcon = getPluginSettingsIcon(item, registry.getPluginIcon(item.id))
      const haystack =
        `${title} ${item.display?.displayName ?? ''} ${item.id} ${description ?? ''} ${item.display?.developerName ?? ''}`.toLowerCase()

      return { item, title, description, pluginIcon, haystack, buttonLabel }
    })
  }, [registry, t, truePlugins, uiSnapshot.version, localeVersion])

  const filteredCatalog = useMemo(() => {
    const keywords = deferredSearchText.trim().toLowerCase().split(/\s+/).filter(Boolean)
    if (keywords.length === 0) return [...preparedCatalog]

    return preparedCatalog.filter((entry) => keywords.every((keyword) => entry.haystack.includes(keyword)))
  }, [preparedCatalog, deferredSearchText])

  const estimatePluginRowSize = useCallback(() => PLUGIN_ROW_ESTIMATE_PX, [])
  const getPluginRowKey = useCallback((index: number) => filteredCatalog[index]?.item.id ?? index, [filteredCatalog])
  const listScrollerProps = useMemo(() => ({ 'aria-label': t('settings.plugins.title') }), [t])

  const renderPluginRow = useCallback(
    (entry: PreparedPluginItem) => {
      const skillsCount = entry.item.skills?.length ?? 0
      const mcpCount = entry.item.mcpServers?.length ?? 0
      return (
        <div role="listitem">
          <PluginCatalogRow
            item={entry.item}
            title={entry.title}
            description={entry.description}
            pluginIcon={entry.pluginIcon}
            buttonLabel={entry.buttonLabel}
            pending={pendingIds.has(entry.item.id)}
            builtinBadgeLabel={builtinBadgeLabel}
            updateBadgeLabel={
              entry.item.official?.pending &&
              t('extensions.install.official.update.pending', { version: entry.item.official.pending.version })
            }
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
            <CollapsibleSearchBar
              onSearch={setSearchText}
              value={searchText}
              placeholder={t('common.search')}
              label={t('common.search')}
              variant="settings"
            />
            {extensionsCtx && <ExtensionsAddMenu context="plugins" />}
          </>
        }
      />

      <div className="shrink-0 px-4">
        <SettingDivider className={cn(settingsFlatDividerClassName, 'mt-0')} />
      </div>

      {/* The top padding keeps the first row's focus halo inside the scroll clip; the margin cancels it. */}
      <ScrollArea
        className="extensions-page-scroll -mt-[3px] min-h-0 flex-1"
        viewportProps={{ ref: setScrollElement }}
        contentProps={{ className: 'pt-[3px]' }}>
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
              list={filteredCatalog}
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
