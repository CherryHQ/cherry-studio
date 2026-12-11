import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import {
  getPluginI18nNamespace,
  PluginScopeProvider,
  type SettingsFieldSchema,
  type UiPluginRegistry,
  usePersistCache,
  useUiPluginRegistrySnapshot
} from '@cherrystudio/plugin-sdk/ui'
import { Button, Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, Switch } from '@cherrystudio/ui'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import {
  SettingDescription,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader
} from '@renderer/components/SettingsPrimitives'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  clearPluginUiPersistCache,
  uiPluginRegistry,
  usePluginNamespaceTranslation
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'

function PluginSchemaFieldRow({ pluginId, field }: { readonly pluginId: string; readonly field: SettingsFieldSchema }) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  const [value, setValue] = usePersistCache<unknown>(`settings.${field.key}`, field.defaultValue, pluginId)

  return (
    <SettingRow>
      <div className="min-w-0 flex-1">
        <SettingRowTitle>{t(field.labelKey)}</SettingRowTitle>
        {field.descriptionKey && <SettingDescription>{t(field.descriptionKey)}</SettingDescription>}
      </div>
      <div className="shrink-0">
        {field.type === 'boolean' && (
          <Switch checked={Boolean(value)} onCheckedChange={(checked) => setValue(checked)} />
        )}
        {field.type === 'string' && (
          <Input
            className="w-60"
            placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => setValue(event.target.value)}
          />
        )}
        {field.type === 'number' && (
          <Input
            type="number"
            className="w-32"
            value={typeof value === 'number' ? String(value) : ''}
            onChange={(event) => {
              const parsed = Number(event.target.value)
              if (!Number.isNaN(parsed)) setValue(parsed)
            }}
          />
        )}
        {field.type === 'select' && (
          <Select value={typeof value === 'string' ? value : ''} onValueChange={(next) => setValue(next)}>
            <SelectTrigger className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(field.options ?? []).map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {t(option.labelKey)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>
    </SettingRow>
  )
}

export function PluginSettingsDetail({
  pluginId,
  registry = uiPluginRegistry
}: {
  readonly pluginId: string
  readonly registry?: UiPluginRegistry
}) {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const snapshot = useUiPluginRegistrySnapshot(registry)
  void snapshot.version
  const [clearing, setClearing] = useState(false)
  const [serverPlugin, setServerPlugin] = useState<PluginDescriptorSummary | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let active = true
    setLoading(true)
    setServerPlugin(null)
    void ipcApi
      .request('plugin.list')
      .then((list) => {
        if (!active) return
        const match = Array.isArray(list) ? (list.find((item) => item.id === pluginId) ?? null) : null
        setServerPlugin(match)
      })
      .catch(() => {
        if (active) setServerPlugin(null)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [pluginId])

  useIpcOn('plugin.state_changed', (summary) => {
    if (summary.id !== pluginId) return
    setServerPlugin(summary)
    setLoading(false)
  })

  const entry = registry.getSettingsPage(pluginId)
  const pluginNs = [getPluginI18nNamespace(pluginId), 'translation']
  const title = entry
    ? String(
        t(entry.contribution.titleKey, {
          ns: pluginNs,
          defaultValue: pluginId
        })
      )
    : pluginId
  const description = entry?.contribution.descriptionKey
    ? String(
        t(entry.contribution.descriptionKey, {
          ns: pluginNs,
          defaultValue: ''
        })
      )
    : undefined
  const CustomComponent = entry?.contribution.component
  const notFound = !loading && !serverPlugin && !entry
  const hasSchema = Boolean(entry?.contribution.schema && entry.contribution.schema.length > 0)

  const handleClearCache = async () => {
    setClearing(true)
    try {
      await ipcApi.request('plugin.clear_cache', { pluginId })
      clearPluginUiPersistCache(pluginId)
      toast.success({ title: t('settings.plugins.clearCacheSuccess', { name: title }) })
    } catch {
      toast.error({ title: t('settings.plugins.clearCacheFailed', { name: title }) })
    } finally {
      setClearing(false)
    }
  }

  return (
    <SettingsContentColumn>
      <SettingsPageHeader
        title={title}
        action={
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={clearing || (!serverPlugin && !entry)}
              onClick={() => void handleClearCache()}>
              {t('settings.plugins.clearCache')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void navigate({ to: '/settings/plugins' })}>
              <ArrowLeft className="size-4" />
              <span>{t('settings.plugins.back')}</span>
            </Button>
          </div>
        }
      />

      {notFound ? (
        <SettingGroup>
          <div className="py-8 text-center text-sm text-muted-foreground">{t('settings.plugins.notFound')}</div>
        </SettingGroup>
      ) : (
        <div className="flex flex-col gap-4">
          {hasSchema && entry?.contribution.schema && (
            <SettingGroup>
              {entry.contribution.schema.map((field) => (
                <PluginSchemaFieldRow key={field.key} pluginId={pluginId} field={field} />
              ))}
            </SettingGroup>
          )}
          {CustomComponent && (
            <ErrorBoundary>
              <PluginScopeProvider pluginId={pluginId}>
                <CustomComponent pluginId={pluginId} />
              </PluginScopeProvider>
            </ErrorBoundary>
          )}
          {!hasSchema && !CustomComponent && description && (
            <SettingGroup>
              <SettingRow>
                <SettingDescription>{description}</SettingDescription>
              </SettingRow>
            </SettingGroup>
          )}
        </div>
      )}
    </SettingsContentColumn>
  )
}
