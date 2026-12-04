import { useNavigate } from '@tanstack/react-router'
import { Blocks, ChevronRight, Plus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { getPluginI18nNamespace, type UiPluginRegistry, useUiPluginRegistrySnapshot } from '@cherrystudio/plugin-sdk/ui'
import { Badge, Button, Switch } from '@cherrystudio/ui'
import {
  SettingDescription,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

import { InstallPluginDialog } from './InstallPluginDialog'

interface PluginsSettingsProps {
  readonly registry?: UiPluginRegistry
}

export function PluginsSettings({ registry = uiPluginRegistry }: PluginsSettingsProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const uiSnapshot = useUiPluginRegistrySnapshot(registry)
  const [catalog, setCatalog] = useState<readonly PluginCatalogItem[]>([])
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [installOpen, setInstallOpen] = useState(false)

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
  }, [refresh, uiSnapshot.version])

  useIpcOn('plugin.state_changed', (summary) => {
    if (summary.installState === 'uninstalled') {
      setCatalog((prev) => prev.filter((item) => item.id !== summary.id))
      return
    }
    let found = false
    setCatalog((prev) => {
      const next = prev.map((item) => {
        if (item.id !== summary.id) return item
        found = true
        return { ...item, ...summary }
      })
      return next
    })
    if (!found) {
      void refresh()
    }
  })

  const allPluginIds = [...new Set([...catalog.map((item) => item.id), ...uiSnapshot.plugins.map((item) => item.id)])]

  const togglePlugin = async (pluginId: string, displayName: string, nextEnabled: boolean) => {
    setPendingIds((prev) => new Set(prev).add(pluginId))
    try {
      const hasServerPlugin = catalog.some((item) => item.id === pluginId)
      if (hasServerPlugin) {
        const updated = await ipcApi.request('plugin.set_enabled', { pluginId, enabled: nextEnabled })
        setCatalog((prev) => prev.map((item) => (item.id === pluginId ? { ...item, ...updated } : item)))
      }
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

  return (
    <SettingsContentColumn>
      <SettingsPageHeader
        title={t('settings.plugins.title')}
        action={
          <Button size="sm" onClick={() => setInstallOpen(true)}>
            <Plus className="size-4" />
            <span>{t('settings.plugins.install')}</span>
          </Button>
        }
      />

      {allPluginIds.length === 0 ? (
        <SettingGroup>
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <Blocks className="size-6 text-muted-foreground" />
            <div className="text-sm font-medium text-foreground">{t('settings.plugins.emptyTitle')}</div>
            <div className="text-xs text-muted-foreground">{t('settings.plugins.emptyDescription')}</div>
          </div>
        </SettingGroup>
      ) : (
        <SettingGroup>
          {allPluginIds.map((pluginId) => {
            const server = catalog.find((item) => item.id === pluginId)
            const settingsEntry = registry.getSettingsPage(pluginId)
            const pluginNs = [getPluginI18nNamespace(pluginId), 'translation']
            const title = settingsEntry
              ? String(t(settingsEntry.contribution.titleKey, { ns: pluginNs, defaultValue: pluginId }))
              : (server?.display?.displayName ?? pluginId)
            const description = settingsEntry?.contribution.descriptionKey
              ? String(t(settingsEntry.contribution.descriptionKey, { ns: pluginNs, defaultValue: '' }))
              : (server?.display?.shortDescription ?? server?.display?.longDescription)
            const enabled = server ? server.installState === 'installed-enabled' : registry.isEnabled(pluginId)
            const Icon = settingsEntry?.contribution.icon ?? Blocks
            const logoDataUrl = server?.display?.logoDataUrl
            const skillsCount = server?.skills?.length ?? 0
            const mcpCount = server?.mcpServers?.length ?? 0
            const hasSettingsPage = Boolean(
              settingsEntry &&
              ((settingsEntry.contribution.schema?.length ?? 0) > 0 || settingsEntry.contribution.component)
            )
            const canOpenDetail = hasSettingsPage || Boolean(server && !server.builtin)

            return (
              <SettingRow key={pluginId}>
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  {logoDataUrl ? (
                    <img
                      src={logoDataUrl}
                      alt={title}
                      className="size-6 shrink-0 rounded-md border border-border object-contain p-0.5"
                    />
                  ) : (
                    <Icon className="size-4 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1">
                    <SettingRowTitle className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate">{title}</span>
                      {server?.builtin && <Badge variant="secondary">{t('settings.plugins.builtinBadge')}</Badge>}
                      {skillsCount > 0 && (
                        <Badge variant="outline">
                          {t('settings.plugins.skillsCountBadge', { count: skillsCount })}
                        </Badge>
                      )}
                      {mcpCount > 0 && (
                        <Badge variant="outline">{t('settings.plugins.mcpCountBadge', { count: mcpCount })}</Badge>
                      )}
                    </SettingRowTitle>
                    {description && <SettingDescription>{description}</SettingDescription>}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Switch
                    checked={enabled}
                    disabled={pendingIds.has(pluginId)}
                    onCheckedChange={(checked) => void togglePlugin(pluginId, title, checked)}
                  />
                  {canOpenDetail && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void navigate({ to: '/settings/plugins/$pluginId', params: { pluginId } })}>
                      <span>{hasSettingsPage ? t('settings.plugins.configure') : t('settings.plugins.details')}</span>
                      <ChevronRight className="size-4" />
                    </Button>
                  )}
                </div>
              </SettingRow>
            )
          })}
        </SettingGroup>
      )}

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
    </SettingsContentColumn>
  )
}
