import { useNavigate } from '@tanstack/react-router'
import { Blocks, ChevronRight } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import { getPluginI18nNamespace, type UiPluginRegistry, useUiPluginRegistrySnapshot } from '@cherrystudio/plugin-sdk/ui'
import { Badge, Button, EmptyState, Switch } from '@cherrystudio/ui'
import { SettingGroup, SettingsContentColumn, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { uiPluginRegistry } from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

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
      setServerPlugins(Array.isArray(list) ? list : [])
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
        if (updated) {
          setServerPlugins((prev) => prev.map((item) => (item.id === pluginId ? updated : item)))
        }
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
      <SettingsPageHeader title={t('settings.plugins.title')} description={t('settings.plugins.description')} />
      {allPluginIds.length === 0 ? (
        <SettingGroup>
          <EmptyState
            compact
            icon={Blocks}
            title={t('settings.plugins.emptyTitle')}
            description={t('settings.plugins.emptyDescription')}
            className="py-10"
          />
        </SettingGroup>
      ) : (
        <SettingGroup className="overflow-hidden p-0">
          <div className="divide-y divide-border-subtle">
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
              const isFaulted = server?.runtimeState === 'faulted'
              const Icon = settingsEntry?.contribution.icon ?? Blocks
              const hasConfigPage = Boolean(
                settingsEntry &&
                ((settingsEntry.contribution.schema?.length ?? 0) > 0 || settingsEntry.contribution.component)
              )
              const openDetail = () => void navigate({ to: '/settings/plugins/$pluginId', params: { pluginId } })

              const rowSummary = (
                <>
                  <div
                    className={cn(
                      'flex size-9 shrink-0 items-center justify-center rounded-lg border border-border-subtle transition-colors',
                      enabled ? 'bg-background-subtle text-foreground' : 'bg-muted/50 text-muted-foreground opacity-55'
                    )}>
                    <Icon className="size-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={cn(
                          'truncate text-sm font-medium',
                          enabled ? 'text-foreground' : 'text-muted-foreground'
                        )}>
                        {title}
                      </span>
                      {server?.builtin && (
                        <Badge
                          variant="secondary"
                          className="h-4.5 px-1.5 py-0 text-[11px] font-normal text-muted-foreground">
                          {t('settings.plugins.builtinBadge')}
                        </Badge>
                      )}
                      {server?.version && (
                        <span className="font-mono text-[11px] text-foreground-tertiary">v{server.version}</span>
                      )}
                      {isFaulted && (
                        <Badge className="h-4.5 border-error-border bg-error-subtle px-1.5 py-0 text-[11px] font-normal text-error-subtle-foreground">
                          {t('settings.plugins.faultedBadge')}
                        </Badge>
                      )}
                    </div>
                    {description && (
                      <p className="mt-0.5 line-clamp-2 text-xs leading-4.5 text-muted-foreground">{description}</p>
                    )}
                    {isFaulted && server?.lastError && (
                      <p className="mt-1 truncate text-xs text-error">{server.lastError}</p>
                    )}
                  </div>
                </>
              )

              return (
                <div
                  key={pluginId}
                  className="group flex items-center gap-3.5 px-4 py-3.5 transition-colors hover:bg-muted/40">
                  {hasConfigPage ? (
                    <button
                      type="button"
                      onClick={openDetail}
                      className="flex min-w-0 flex-1 items-center gap-3.5 rounded-md text-left outline-none focus-visible:bg-muted/40">
                      {rowSummary}
                    </button>
                  ) : (
                    <div className="flex min-w-0 flex-1 items-center gap-3.5">{rowSummary}</div>
                  )}
                  <div className="flex shrink-0 items-center gap-2.5">
                    <Switch
                      checked={enabled}
                      disabled={pendingIds.has(pluginId)}
                      aria-label={title}
                      onCheckedChange={(checked) => void togglePlugin(pluginId, title, checked)}
                    />
                    {hasConfigPage && (
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="text-muted-foreground group-hover:text-foreground"
                        aria-label={t('settings.plugins.configure')}
                        onClick={openDetail}>
                        <ChevronRight className="size-4" />
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </SettingGroup>
      )}
    </SettingsContentColumn>
  )
}
