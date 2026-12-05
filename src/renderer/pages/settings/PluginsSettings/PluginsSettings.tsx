import { useNavigate } from '@tanstack/react-router'
import { Blocks, ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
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

interface PluginsSettingsProps {
  readonly registry?: UiPluginRegistry
}

export function PluginsSettings({ registry = uiPluginRegistry }: PluginsSettingsProps) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const uiSnapshot = useUiPluginRegistrySnapshot(registry)
  const [serverPlugins, setServerPlugins] = useState<readonly PluginDescriptorSummary[]>([])
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(() => new Set())

  const refresh = useCallback(async () => {
    try {
      const list = await ipcApi.request('plugin.list')
      setServerPlugins(list)
    } catch {
      setServerPlugins([])
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh, uiSnapshot.version])

  useIpcOn('plugin.state_changed', (summary) => {
    setServerPlugins((prev) =>
      prev.some((item) => item.id === summary.id)
        ? prev.map((item) => (item.id === summary.id ? summary : item))
        : [...prev, summary]
    )
  })

  const allPluginIds = [
    ...new Set([...serverPlugins.map((item) => item.id), ...uiSnapshot.plugins.map((item) => item.id)])
  ]

  const togglePlugin = async (pluginId: string, displayName: string, nextEnabled: boolean) => {
    setPendingIds((prev) => new Set(prev).add(pluginId))
    try {
      const hasServerPlugin = serverPlugins.some((item) => item.id === pluginId)
      if (hasServerPlugin) {
        const updated = await ipcApi.request('plugin.set_enabled', { pluginId, enabled: nextEnabled })
        setServerPlugins((prev) => prev.map((item) => (item.id === pluginId ? updated : item)))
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
      <SettingsPageHeader title={t('settings.plugins.title')} />
      {allPluginIds.length === 0 ? (
        <SettingGroup>
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <Blocks className="text-muted-foreground size-6" />
            <div className="text-sm font-medium text-foreground">{t('settings.plugins.emptyTitle')}</div>
            <div className="text-xs text-muted-foreground">{t('settings.plugins.emptyDescription')}</div>
          </div>
        </SettingGroup>
      ) : (
        <SettingGroup>
          {allPluginIds.map((pluginId) => {
            const server = serverPlugins.find((item) => item.id === pluginId)
            const settingsEntry = registry.getSettingsPage(pluginId)
            const pluginNs = [getPluginI18nNamespace(pluginId), 'translation']
            const title = settingsEntry
              ? String(t(settingsEntry.contribution.titleKey, { ns: pluginNs, defaultValue: pluginId }))
              : pluginId
            const description = settingsEntry?.contribution.descriptionKey
              ? String(t(settingsEntry.contribution.descriptionKey, { ns: pluginNs, defaultValue: '' }))
              : undefined
            const enabled = server ? server.installState === 'installed-enabled' : registry.isEnabled(pluginId)
            const Icon = settingsEntry?.contribution.icon ?? Blocks
            const hasConfigPage = Boolean(
              settingsEntry &&
              ((settingsEntry.contribution.schema?.length ?? 0) > 0 || settingsEntry.contribution.component)
            )

            return (
              <SettingRow key={pluginId}>
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <Icon className="text-muted-foreground size-4 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <SettingRowTitle className="flex items-center gap-2">
                      <span className="truncate">{title}</span>
                      {server?.builtin && <Badge variant="secondary">{t('settings.plugins.builtinBadge')}</Badge>}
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
                  {hasConfigPage && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void navigate({ to: '/settings/plugins/$pluginId', params: { pluginId } })}>
                      <span>{t('settings.plugins.configure')}</span>
                      <ChevronRight className="size-4" />
                    </Button>
                  )}
                </div>
              </SettingRow>
            )
          })}
        </SettingGroup>
      )}
    </SettingsContentColumn>
  )
}
