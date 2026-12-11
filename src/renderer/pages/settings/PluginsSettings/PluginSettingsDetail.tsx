import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { isValidPluginSettingKey, type PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import {
  getPluginI18nNamespace,
  PluginScopeProvider,
  type SettingsFieldSchema,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@cherrystudio/plugin-sdk/ui'
import {
  Button,
  ConfirmDialog,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch
} from '@cherrystudio/ui'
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

interface PluginSchemaFieldRowProps {
  readonly pluginId: string
  readonly field: SettingsFieldSchema
  readonly value: unknown
  readonly onChange: (nextValue: unknown) => void
}

function PluginSchemaFieldRow({ pluginId, field, value, onChange }: PluginSchemaFieldRowProps) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  const resolvedValue = value !== undefined ? value : field.defaultValue
  const [draft, setDraft] = useState<string>(() =>
    field.type === 'number'
      ? typeof resolvedValue === 'number'
        ? String(resolvedValue)
        : ''
      : typeof resolvedValue === 'string'
        ? resolvedValue
        : ''
  )
  const pendingTimerRef = useRef<number | null>(null)
  const latestOnChangeRef = useRef(onChange)
  latestOnChangeRef.current = onChange

  useEffect(() => {
    setDraft(
      field.type === 'number'
        ? typeof resolvedValue === 'number'
          ? String(resolvedValue)
          : ''
        : typeof resolvedValue === 'string'
          ? resolvedValue
          : ''
    )
  }, [field.type, resolvedValue])

  useEffect(
    () => () => {
      if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
    },
    []
  )

  const commitText = (raw: string) => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    if (field.type === 'number') {
      const trimmed = raw.trim()
      if (!trimmed) return
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed) && parsed !== resolvedValue) latestOnChangeRef.current(parsed)
    } else if (raw !== resolvedValue) {
      latestOnChangeRef.current(raw)
    }
  }

  const scheduleCommitText = (raw: string) => {
    setDraft(raw)
    if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
    pendingTimerRef.current = window.setTimeout(() => {
      pendingTimerRef.current = null
      commitText(raw)
    }, 250)
  }

  return (
    <SettingRow>
      <div className="min-w-0 flex-1">
        <SettingRowTitle>{t(field.labelKey)}</SettingRowTitle>
        {field.descriptionKey && <SettingDescription>{t(field.descriptionKey)}</SettingDescription>}
      </div>
      <div className="shrink-0">
        {field.type === 'boolean' && (
          <Switch checked={Boolean(resolvedValue)} onCheckedChange={(checked) => onChange(checked)} />
        )}
        {field.type === 'string' && (
          <Input
            className="w-60"
            placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
            value={draft}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'number' && (
          <Input
            type="number"
            className="w-32"
            value={draft}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'select' && (
          <Select value={typeof resolvedValue === 'string' ? resolvedValue : ''} onValueChange={onChange}>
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
  const [clearingCache, setClearingCache] = useState(false)
  const [clearingData, setClearingData] = useState(false)
  const [confirmClearDataOpen, setConfirmClearDataOpen] = useState(false)
  const [serverPlugin, setServerPlugin] = useState<PluginDescriptorSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [settingsValues, setSettingsValues] = useState<Record<string, unknown>>({})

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

  const reloadSettings = useCallback(async () => {
    try {
      const loaded = await ipcApi.request('plugin.settings.get', { pluginId })
      setSettingsValues(loaded ?? {})
    } catch {
      // Preserve current values on transient read failure.
    }
  }, [pluginId])

  useEffect(() => {
    let active = true
    setSettingsValues({})
    void ipcApi
      .request('plugin.settings.get', { pluginId })
      .then((loaded) => {
        if (active && loaded) setSettingsValues(loaded)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [pluginId])

  useIpcOn('plugin.storage_cleared', ({ pluginId: clearedPluginId, scope }) => {
    if (clearedPluginId === pluginId && scope === 'data') {
      clearPluginUiPersistCache(pluginId)
      void reloadSettings()
    }
  })

  const handleSettingChange = useCallback(
    async (key: string, nextValue: unknown) => {
      if (!isValidPluginSettingKey(key)) {
        toast.error({ title: t('common.save_failed') })
        return
      }
      let previousValue: unknown
      setSettingsValues((prev) => {
        previousValue = Object.hasOwn(prev, key) ? prev[key] : undefined
        const next = { ...prev }
        Object.defineProperty(next, key, {
          value: nextValue,
          enumerable: true,
          writable: true,
          configurable: true
        })
        return next
      })
      try {
        await ipcApi.request('plugin.settings.set', { pluginId, key, value: nextValue })
      } catch {
        setSettingsValues((prev) => {
          const restored = { ...prev }
          if (previousValue === undefined) {
            delete restored[key]
          } else {
            Object.defineProperty(restored, key, {
              value: previousValue,
              enumerable: true,
              writable: true,
              configurable: true
            })
          }
          return restored
        })
        toast.error({ title: t('common.save_failed') })
      }
    },
    [pluginId, t]
  )

  const handleClearCache = async () => {
    setClearingCache(true)
    try {
      await ipcApi.request('plugin.clear_cache', { pluginId })
      clearPluginUiPersistCache(pluginId)
      toast.success({ title: t('settings.plugins.clearCacheSuccess', { name: title }) })
    } catch {
      toast.error({ title: t('settings.plugins.clearCacheFailed', { name: title }) })
    } finally {
      setClearingCache(false)
    }
  }

  const handleConfirmClearData = async () => {
    setClearingData(true)
    try {
      await ipcApi.request('plugin.clear_data', { pluginId })
      clearPluginUiPersistCache(pluginId)
      await reloadSettings()
      setConfirmClearDataOpen(false)
      toast.success({ title: t('settings.plugins.clearDataSuccess', { name: title }) })
    } catch {
      await reloadSettings()
      toast.error({ title: t('settings.plugins.clearDataFailed', { name: title }) })
    } finally {
      setClearingData(false)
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
              disabled={clearingCache || clearingData || (!serverPlugin && !entry)}
              onClick={() => void handleClearCache()}>
              {t('settings.plugins.clearCache')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={clearingCache || clearingData || (!serverPlugin && !entry)}
              onClick={() => setConfirmClearDataOpen(true)}>
              {t('settings.plugins.clearData')}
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
                <PluginSchemaFieldRow
                  key={field.key}
                  pluginId={pluginId}
                  field={field}
                  value={Object.hasOwn(settingsValues, field.key) ? settingsValues[field.key] : undefined}
                  onChange={(nextValue) => void handleSettingChange(field.key, nextValue)}
                />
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
      <ConfirmDialog
        open={confirmClearDataOpen}
        onOpenChange={(open) => {
          if (!open && !clearingData) setConfirmClearDataOpen(false)
        }}
        destructive
        title={t('settings.plugins.clearDataConfirmTitle', { name: title })}
        description={t('settings.plugins.clearDataConfirmDescription', { name: title })}
        confirmText={t('settings.plugins.clearData')}
        cancelText={t('common.cancel')}
        confirmLoading={clearingData}
        onConfirm={() => void handleConfirmClearData()}
      />
    </SettingsContentColumn>
  )
}
