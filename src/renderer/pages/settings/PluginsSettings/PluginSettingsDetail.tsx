import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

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
import { ipcApi } from '@renderer/ipc'
import { uiPluginRegistry, usePluginNamespaceTranslation } from '@renderer/services/plugins/uiPluginRegistry'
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

  const entry = registry.getSettingsPage(pluginId)
  const title = entry
    ? String(
        t(entry.contribution.titleKey, {
          ns: [getPluginI18nNamespace(pluginId), 'translation'],
          defaultValue: pluginId
        })
      )
    : pluginId
  const CustomComponent = entry?.contribution.component

  const handleClearCache = async () => {
    setClearing(true)
    try {
      await ipcApi.request('plugin.clear_cache', { pluginId })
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
            <Button variant="outline" size="sm" disabled={clearing} onClick={() => void handleClearCache()}>
              {t('settings.plugins.clearCache')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => void navigate({ to: '/settings/plugins' })}>
              <ArrowLeft className="size-4" />
              <span>{t('settings.plugins.back')}</span>
            </Button>
          </div>
        }
      />

      {!entry ? (
        <SettingGroup>
          <div className="py-8 text-center text-sm text-muted-foreground">{t('settings.plugins.notFound')}</div>
        </SettingGroup>
      ) : (
        <div className="flex flex-col gap-4">
          {entry.contribution.schema && entry.contribution.schema.length > 0 && (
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
        </div>
      )}
    </SettingsContentColumn>
  )
}
