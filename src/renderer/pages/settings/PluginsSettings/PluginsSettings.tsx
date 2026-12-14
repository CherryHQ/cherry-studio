import { useNavigate } from '@tanstack/react-router'
import { ChevronRight, Plus } from 'lucide-react'
import { type KeyboardEvent, useCallback, useDeferredValue, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace, type UiPluginRegistry, useUiPluginRegistrySnapshot } from '@cherrystudio/plugin-sdk/ui'
import {
  Badge,
  Button,
  EmptyState,
  ScrollArea,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger
} from '@cherrystudio/ui'
import CollapsibleSearchBar from '@renderer/components/CollapsibleSearchBar'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentBody,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/pages/settings/settingsStyles'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

import { InstallPluginDialog } from './InstallPluginDialog'
import { getPendingGrantsCount } from './pluginGrantLabels'

interface PluginsSettingsProps {
  readonly registry?: UiPluginRegistry
}

type PluginComponentFilter = 'all' | 'plugins' | 'skills' | 'mcp'

function matchesComponentFilter(item: PluginCatalogItem, filter: PluginComponentFilter): boolean {
  if (filter === 'all') return true
  const skillsCount = item.skills?.length ?? 0
  const mcpCount = item.mcpServers?.length ?? 0
  if (filter === 'skills') return skillsCount > 0
  if (filter === 'mcp') return mcpCount > 0
  return (
    item.builtin ||
    (skillsCount > 0 && mcpCount > 0) ||
    (skillsCount === 0 && mcpCount === 0) ||
    (item.manifestSource !== 'SKILL.md' &&
      item.manifestSource !== 'skills-collection' &&
      item.manifestSource !== 'manifest.json' &&
      item.manifestSource !== 'mcp.json' &&
      item.manifestSource !== '.mcp.json' &&
      item.manifestSource !== 'mcp_config.json')
  )
}

function activateRowOnKeyDown(event: KeyboardEvent<HTMLDivElement>, activate: () => void) {
  if (event.target !== event.currentTarget) return
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    activate()
  }
}

export function PluginsSettings({ registry = uiPluginRegistry }: PluginsSettingsProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const uiSnapshot = useUiPluginRegistrySnapshot(registry)
  void uiSnapshot.version
  const [catalog, setCatalog] = useState<readonly PluginCatalogItem[]>([])
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [installOpen, setInstallOpen] = useState(false)
  const [componentFilter, setComponentFilter] = useState<PluginComponentFilter>('all')
  const [searchText, setSearchText] = useState('')
  const deferredSearchText = useDeferredValue(searchText)

  const refresh = useCallback(async () => {
    try {
      const list = await ipcApi.request('plugin.catalog')
      if (Array.isArray(list)) {
        setCatalog(list)
        return
      }
      setCatalog([])
    } catch {
      setCatalog([])
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  useIpcOn('plugin.state_changed', (summary) => {
    if (summary.installState === 'uninstalled') {
      setCatalog((prev) => prev.filter((item) => item.id !== summary.id))
      return
    }
    let found = false
    setCatalog((prev) =>
      prev.map((item) => {
        if (item.id !== summary.id) return item
        found = true
        return { ...item, ...summary }
      })
    )
    if (!found) {
      void refresh()
    }
  })

  const togglePlugin = async (pluginId: string, displayName: string, nextEnabled: boolean) => {
    setPendingIds((prev) => new Set(prev).add(pluginId))
    try {
      const updated = await ipcApi.request('plugin.set_enabled', { pluginId, enabled: nextEnabled })
      setCatalog((prev) => prev.map((item) => (item.id === pluginId ? { ...item, ...updated } : item)))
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
  }

  const filteredCatalog = useMemo(() => {
    const keywords = deferredSearchText.trim().toLowerCase().split(/\s+/).filter(Boolean)

    return catalog.filter((server) => {
      if (!matchesComponentFilter(server, componentFilter)) return false
      if (keywords.length === 0) return true

      const settingsEntry = registry.getSettingsPage(server.id)
      const pluginNs = [getPluginI18nNamespace(server.id), 'translation']
      const title = settingsEntry
        ? String(t(settingsEntry.contribution.titleKey, { ns: pluginNs, defaultValue: server.id }))
        : (server.display?.displayName ?? server.id)
      const description = settingsEntry?.contribution.descriptionKey
        ? String(t(settingsEntry.contribution.descriptionKey, { ns: pluginNs, defaultValue: '' }))
        : (server.display?.shortDescription ?? server.display?.longDescription ?? '')
      const haystack = `${title} ${server.id} ${description} ${server.display?.developerName ?? ''}`.toLowerCase()
      return keywords.every((keyword) => haystack.includes(keyword))
    })
  }, [catalog, componentFilter, deferredSearchText, registry, t])

  return (
    <SettingsContentBody
      width="wide"
      className="min-h-0 flex-1 overflow-hidden"
      innerClassName="flex min-h-0 flex-1 flex-col">
      <SettingsPageHeader
        title={t('settings.plugins.title')}
        className="mb-0"
        actionLayout="toolbar"
        action={
          <>
            <CollapsibleSearchBar
              onSearch={setSearchText}
              value={searchText}
              placeholder={t('common.search')}
              tooltip={t('common.search')}
              variant="settings"
            />
            <Button variant="default" size="sm" className="h-8" onClick={() => setInstallOpen(true)}>
              <Plus className="size-3.5" />
              <span>{t('settings.plugins.install')}</span>
            </Button>
          </>
        }
      />

      <Tabs
        variant="line"
        className="flex min-h-0 flex-1 flex-col gap-0"
        value={componentFilter}
        onValueChange={(value) => setComponentFilter(value as PluginComponentFilter)}>
        <TabsList aria-label={t('settings.plugins.title')} className="mx-4 shrink-0 flex-wrap gap-y-0">
          <TabsTrigger value="all">{t('common.all')}</TabsTrigger>
          <TabsTrigger value="plugins">{t('settings.plugins.title')}</TabsTrigger>
          <TabsTrigger value="skills">{t('settings.skills.title')}</TabsTrigger>
          <TabsTrigger value="mcp">{t('settings.plugins.filter.mcp')}</TabsTrigger>
        </TabsList>

        <div className="shrink-0 px-4">
          <SettingDivider className={cn(settingsFlatDividerClassName, 'my-0')} />
        </div>

        <TabsContent value={componentFilter} className="flex min-h-0 flex-1 flex-col">
          {/* The top padding keeps the first row's focus halo inside the scroll clip; the margin cancels it. */}
          <ScrollArea className="-mt-[3px] min-h-0 flex-1" contentProps={{ className: 'pt-[3px]' }}>
            <SettingGroup variant="plain" className={cn(settingsFlatGroupClassName, 'mt-0')}>
              {filteredCatalog.length === 0 ? (
                <EmptyState
                  compact
                  title={catalog.length === 0 ? t('settings.plugins.emptyTitle') : undefined}
                  description={catalog.length === 0 ? t('settings.plugins.emptyDescription') : t('common.no_results')}
                  className="py-16"
                />
              ) : (
                <div role="list" aria-label={t('settings.plugins.title')}>
                  {filteredCatalog.map((server) => {
                    const pluginId = server.id
                    const settingsEntry = registry.getSettingsPage(pluginId)
                    const pluginNs = [getPluginI18nNamespace(pluginId), 'translation']
                    const title = settingsEntry
                      ? String(t(settingsEntry.contribution.titleKey, { ns: pluginNs, defaultValue: pluginId }))
                      : (server.display?.displayName ?? pluginId)
                    const description = settingsEntry?.contribution.descriptionKey
                      ? String(t(settingsEntry.contribution.descriptionKey, { ns: pluginNs, defaultValue: '' }))
                      : (server.display?.shortDescription ?? server.display?.longDescription)
                    const enabled = server.installState === 'installed-enabled'
                    const logoDataUrl = server.display?.logoDataUrl
                    const skillsCount = server.skills?.length ?? 0
                    const mcpCount = server.mcpServers?.length ?? 0
                    const pendingGrantsCount = server.builtin ? 0 : getPendingGrantsCount(server.grants)
                    const hasSettingsPage = Boolean(
                      settingsEntry &&
                      ((settingsEntry.contribution.schema?.length ?? 0) > 0 || settingsEntry.contribution.component)
                    )
                    const buttonLabel =
                      hasSettingsPage || server.builtin
                        ? t('settings.plugins.configure')
                        : t('settings.plugins.details')
                    const openPluginDetail = () =>
                      void navigate({ to: '/settings/plugins/$pluginId', params: { pluginId } })

                    return (
                      <div key={pluginId} role="listitem">
                        <div
                          role="button"
                          tabIndex={0}
                          aria-label={title}
                          onClick={openPluginDetail}
                          onKeyDown={(event) => activateRowOnKeyDown(event, openPluginDetail)}
                          className="cursor-pointer bg-transparent py-1">
                          <SettingRow className="flex-nowrap gap-4">
                            <div className="flex min-w-0 flex-1 items-center gap-3">
                              {logoDataUrl && (
                                <img src={logoDataUrl} alt={title} className="size-5 shrink-0 rounded object-contain" />
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <SettingRowTitle className="font-medium">{title}</SettingRowTitle>
                                  {!server.builtin && server.version && (
                                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                                      v{server.version}
                                    </span>
                                  )}
                                  {server.builtin && (
                                    <Badge
                                      variant="secondary"
                                      className="shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                                      {t('settings.plugins.builtinBadge')}
                                    </Badge>
                                  )}
                                  {skillsCount > 0 && (
                                    <Badge
                                      variant="secondary"
                                      className="shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                                      {t('settings.plugins.skillsCountBadge', { count: skillsCount })}
                                    </Badge>
                                  )}
                                  {mcpCount > 0 && (
                                    <Badge
                                      variant="secondary"
                                      className="shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                                      {t('settings.plugins.mcpCountBadge', { count: mcpCount })}
                                    </Badge>
                                  )}
                                  {pendingGrantsCount > 0 && (
                                    <Badge
                                      variant="secondary"
                                      className="shrink-0 border border-warning-border bg-warning-subtle px-1.5 py-px text-xs font-normal text-warning-subtle-foreground">
                                      {t('settings.plugins.grants.pendingCountBadge', { count: pendingGrantsCount })}
                                    </Badge>
                                  )}
                                </div>
                                {description && (
                                  <p className="mt-0.5 truncate text-xs leading-4 text-muted-foreground">
                                    {description}
                                  </p>
                                )}
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-2" onClick={(e) => e.stopPropagation()}>
                              <Switch
                                size="sm"
                                aria-label={title}
                                checked={enabled}
                                disabled={pendingIds.has(pluginId)}
                                onCheckedChange={(checked) => void togglePlugin(pluginId, title, checked)}
                              />
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-8 gap-1 px-2 text-muted-foreground hover:text-foreground"
                                onClick={openPluginDetail}>
                                <span>{buttonLabel}</span>
                                <ChevronRight className="size-3.5" />
                              </Button>
                            </div>
                          </SettingRow>
                        </div>
                        <SettingDivider className={settingsFlatDividerClassName} />
                      </div>
                    )
                  })}
                </div>
              )}
            </SettingGroup>
          </ScrollArea>
        </TabsContent>
      </Tabs>

      <InstallPluginDialog
        open={installOpen}
        onOpenChange={setInstallOpen}
        onInstalled={(installed) => {
          setCatalog((prev) =>
            prev.some((item) => item.id === installed.id)
              ? prev.map((item) => (item.id === installed.id ? installed : item))
              : [...prev, installed]
          )
        }}
      />
    </SettingsContentBody>
  )
}
