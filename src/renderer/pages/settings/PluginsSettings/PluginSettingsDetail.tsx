import { useNavigate } from '@tanstack/react-router'
import { AlertCircle, ArrowLeft, Blocks, FolderOpen, RotateCcw } from 'lucide-react'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import type { PluginDescriptorSummary } from '@cherrystudio/plugin-sdk'
import {
  getPluginI18nNamespace,
  PluginScopeProvider,
  type SettingsFieldSchema,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@cherrystudio/plugin-sdk/ui'
import {
  Badge,
  Button,
  ConfirmDialog,
  EmptyState,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Tooltip
} from '@cherrystudio/ui'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingsPageHeader,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { settingsControlClasses } from '@renderer/pages/settings/settingsStyles'
import {
  clearPluginUiPersistCache,
  uiPluginRegistry,
  usePluginNamespaceTranslation
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { cn } from '@renderer/utils/style'

function isAbsolutePath(value: string): boolean {
  return /^(\/|[A-Za-z]:[\\/])/.test(value)
}

interface SchemaSection {
  readonly sectionKey: string
  readonly fields: readonly SettingsFieldSchema[]
}

function groupSchemaFields(schema: readonly SettingsFieldSchema[]): readonly SchemaSection[] {
  const sections: { sectionKey: string; fields: SettingsFieldSchema[] }[] = []
  const byKey = new Map<string, { sectionKey: string; fields: SettingsFieldSchema[] }>()
  for (const field of schema) {
    const key = field.sectionKey ?? ''
    let section = byKey.get(key)
    if (!section) {
      section = { sectionKey: key, fields: [] }
      byKey.set(key, section)
      sections.push(section)
    }
    section.fields.push(field)
  }
  return sections
}

interface PluginSchemaFieldRowProps {
  readonly pluginId: string
  readonly field: SettingsFieldSchema
  readonly value: unknown
  readonly disabled?: boolean
  readonly onChange: (nextValue: unknown) => void
}

function PluginSchemaFieldRow({ pluginId, field, value, disabled = false, onChange }: PluginSchemaFieldRowProps) {
  const { t: tApp } = useTranslation()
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
      const parsed = Number(raw)
      if (!Number.isNaN(parsed) && parsed !== resolvedValue) latestOnChangeRef.current(parsed)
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

  const handleReset = () => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    if (field.type === 'number') {
      setDraft(typeof field.defaultValue === 'number' ? String(field.defaultValue) : '')
    } else if (field.type === 'string') {
      setDraft(typeof field.defaultValue === 'string' ? field.defaultValue : '')
    }
    latestOnChangeRef.current(field.defaultValue)
  }

  const handlePickDirectory = async () => {
    try {
      const trimmed = draft.trim()
      const selected = await ipcApi.request(
        'file.select_folder',
        isAbsolutePath(trimmed) ? { defaultPath: trimmed } : {}
      )
      if (selected) {
        if (pendingTimerRef.current !== null) {
          window.clearTimeout(pendingTimerRef.current)
          pendingTimerRef.current = null
        }
        setDraft(selected)
        if (selected !== resolvedValue) latestOnChangeRef.current(selected)
      }
    } catch {
      // Ignore native folder dialog errors or cancellations.
    }
  }

  const isDefault =
    field.type === 'number'
      ? Number(resolvedValue) === Number(field.defaultValue)
      : field.type === 'string'
        ? (typeof resolvedValue === 'string' ? resolvedValue : '') ===
          (typeof field.defaultValue === 'string' ? field.defaultValue : '')
        : resolvedValue === field.defaultValue
  const canReset = field.type !== 'boolean' && !isDefault
  const isMono = field.inputKind === 'code' || field.inputKind === 'path'

  return (
    <SettingRow className="flex-wrap items-center gap-x-6 gap-y-2 @md/settings:flex-nowrap">
      <div className="min-w-0 flex-1">
        <SettingRowTitle>{t(field.labelKey)}</SettingRowTitle>
        {field.descriptionKey && (
          <p className="mt-0.5 text-xs leading-4.5 text-muted-foreground">{t(field.descriptionKey)}</p>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-end gap-1.5">
        {canReset && (
          <Tooltip title={tApp('settings.plugins.resetField')} asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              className="size-7 text-muted-foreground hover:text-foreground"
              aria-label={tApp('settings.plugins.resetField')}
              disabled={disabled}
              onClick={handleReset}>
              <RotateCcw className="size-3.5" />
            </Button>
          </Tooltip>
        )}
        {field.type === 'boolean' && (
          <Switch
            checked={Boolean(resolvedValue)}
            disabled={disabled}
            onCheckedChange={(checked) => onChange(checked)}
          />
        )}
        {field.type === 'string' && field.inputKind === 'directory' && (
          <InputGroup className="h-8 w-64 bg-transparent @xl/settings:w-72 dark:bg-input/30">
            <InputGroupInput
              className="font-mono text-xs"
              placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
              value={draft}
              disabled={disabled}
              onChange={(event) => scheduleCommitText(event.target.value)}
              onBlur={() => commitText(draft)}
            />
            <InputGroupAddon align="inline-end">
              <Tooltip title={tApp('settings.plugins.chooseDirectory')} asChild>
                <InputGroupButton
                  size="icon-xs"
                  aria-label={tApp('settings.plugins.chooseDirectory')}
                  disabled={disabled}
                  onClick={() => void handlePickDirectory()}>
                  <FolderOpen className="size-3.5" />
                </InputGroupButton>
              </Tooltip>
            </InputGroupAddon>
          </InputGroup>
        )}
        {field.type === 'string' && field.inputKind !== 'directory' && (
          <Input
            className={cn('h-8 w-64 @xl/settings:w-72', isMono ? 'font-mono text-xs' : 'text-sm')}
            placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
            value={draft}
            disabled={disabled}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'number' && (
          <Input
            type="number"
            className={cn('h-8 text-sm', settingsControlClasses.compact)}
            value={draft}
            disabled={disabled}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'select' && (
          <Select
            value={typeof resolvedValue === 'string' ? resolvedValue : ''}
            disabled={disabled}
            onValueChange={onChange}>
            <SelectTrigger size="sm" className={cn(settingsControlClasses.select, 'min-w-44')}>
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
  const { t: tPlugin } = usePluginNamespaceTranslation(pluginId)
  const navigate = useNavigate()
  const snapshot = useUiPluginRegistrySnapshot(registry)
  void snapshot.version
  const [serverPlugin, setServerPlugin] = useState<PluginDescriptorSummary | null>(null)
  const [toggling, setToggling] = useState(false)
  const [clearingCache, setClearingCache] = useState(false)
  const [clearingData, setClearingData] = useState(false)
  const [confirmClearDataOpen, setConfirmClearDataOpen] = useState(false)
  const [settingsValues, setSettingsValues] = useState<Record<string, unknown>>({})
  const [settingsRevision, setSettingsRevision] = useState(0)

  const entry = registry.getSettingsPage(pluginId)
  const pluginNs = [getPluginI18nNamespace(pluginId), 'translation']
  const title = entry ? String(t(entry.contribution.titleKey, { ns: pluginNs, defaultValue: pluginId })) : pluginId
  const description = entry?.contribution.descriptionKey
    ? String(t(entry.contribution.descriptionKey, { ns: pluginNs, defaultValue: '' }))
    : undefined
  const Icon = entry?.contribution.icon ?? Blocks
  const CustomComponent = entry?.contribution.component
  const componentPlacement = entry?.contribution.componentPlacement ?? 'top'
  const enabled = serverPlugin ? serverPlugin.installState === 'installed-enabled' : registry.isEnabled(pluginId)

  const schemaSections = useMemo(
    () => (entry?.contribution.schema ? groupSchemaFields(entry.contribution.schema) : []),
    [entry?.contribution.schema]
  )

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
    setServerPlugin(null)
    void ipcApi
      .request('plugin.list')
      .then((list) => {
        if (!active || !Array.isArray(list)) return
        setServerPlugin(list.find((item) => item.id === pluginId) ?? null)
      })
      .catch(() => {})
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

  useIpcOn('plugin.state_changed', (summary) => {
    if (summary.id === pluginId) {
      setServerPlugin(summary)
    }
  })

  useIpcOn('plugin.storage_cleared', ({ pluginId: clearedPluginId, scope }) => {
    if (clearedPluginId === pluginId && scope === 'data') {
      void reloadSettings()
      setSettingsRevision((rev) => rev + 1)
    }
  })

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    setToggling(true)
    try {
      if (serverPlugin) {
        const updated = await ipcApi.request('plugin.set_enabled', { pluginId, enabled: nextEnabled })
        if (updated) setServerPlugin(updated)
      }
      if (nextEnabled) registry.enablePlugin(pluginId)
      else registry.disablePlugin(pluginId)
    } catch {
      toast.error({ title: t('settings.plugins.toggleFailed', { name: title }) })
    } finally {
      setToggling(false)
    }
  }

  const handleSettingChange = useCallback(
    async (key: string, nextValue: unknown) => {
      let previousValue: unknown
      setSettingsValues((prev) => {
        previousValue = prev[key]
        return { ...prev, [key]: nextValue }
      })
      try {
        await ipcApi.request('plugin.settings.set', { pluginId, key, value: nextValue })
        setSettingsRevision((rev) => rev + 1)
      } catch {
        setSettingsValues((prev) => {
          const restored = { ...prev }
          if (previousValue === undefined) delete restored[key]
          else restored[key] = previousValue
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
      setSettingsRevision((rev) => rev + 1)
      setConfirmClearDataOpen(false)
      toast.success({ title: t('settings.plugins.clearDataSuccess', { name: title }) })
    } catch {
      toast.error({ title: t('settings.plugins.clearDataFailed', { name: title }) })
    } finally {
      setClearingData(false)
    }
  }

  const customCard = CustomComponent ? (
    <section className="mt-7 first:mt-0">
      {entry?.contribution.componentTitleKey && (
        <div className="mb-2.5 px-4">
          <SettingTitle>{tPlugin(entry.contribution.componentTitleKey)}</SettingTitle>
        </div>
      )}
      <ErrorBoundary>
        <PluginScopeProvider pluginId={pluginId}>
          <CustomComponent pluginId={pluginId} enabled={enabled} settingsRevision={settingsRevision} />
        </PluginScopeProvider>
      </ErrorBoundary>
    </section>
  ) : null

  return (
    <SettingsContentColumn>
      <div className="mb-2 px-4">
        <Button
          variant="ghost"
          size="sm"
          className="-ml-2 h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground"
          onClick={() => void navigate({ to: '/settings/plugins' })}>
          <ArrowLeft className="size-3.5" />
          <span>{t('settings.plugins.back')}</span>
        </Button>
      </div>

      <SettingsPageHeader
        title={
          <>
            <div className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-border-subtle bg-background-subtle text-foreground">
              <Icon className="size-5" />
            </div>
            <span className="truncate">{title}</span>
            {serverPlugin?.builtin && (
              <Badge variant="secondary" className="h-5 px-1.5 py-0 text-[11px] font-normal text-muted-foreground">
                {t('settings.plugins.builtinBadge')}
              </Badge>
            )}
          </>
        }
        description={description}
        action={
          entry ? (
            <div className="flex items-center gap-2.5">
              <span className="text-xs text-muted-foreground">
                {enabled ? t('settings.plugins.enabled') : t('settings.plugins.disabled')}
              </span>
              <Switch
                checked={enabled}
                disabled={toggling}
                aria-label={title}
                onCheckedChange={(checked) => void handleToggleEnabled(checked)}
              />
            </div>
          ) : undefined
        }
      />

      {!entry ? (
        <SettingGroup>
          <EmptyState compact icon={Blocks} title={t('settings.plugins.notFound')} className="py-10" />
        </SettingGroup>
      ) : (
        <div className="flex flex-col">
          {serverPlugin?.runtimeState === 'faulted' && serverPlugin.lastError && (
            <div className="mb-5 flex items-start gap-2.5 rounded-xl border border-error-border bg-error-subtle px-4 py-3 text-xs text-error-subtle-foreground">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <div className="min-w-0 break-all">{serverPlugin.lastError}</div>
            </div>
          )}

          {componentPlacement === 'top' && customCard}

          {schemaSections.map((section) => (
            <SettingGroup key={section.sectionKey || '__default'}>
              {section.sectionKey && <SettingTitle>{tPlugin(section.sectionKey)}</SettingTitle>}
              {section.fields.map((field, index) => (
                <Fragment key={field.key}>
                  {index > 0 && <SettingDivider />}
                  <PluginSchemaFieldRow
                    pluginId={pluginId}
                    field={field}
                    value={settingsValues[field.key]}
                    disabled={!enabled}
                    onChange={(nextValue) => void handleSettingChange(field.key, nextValue)}
                  />
                </Fragment>
              ))}
            </SettingGroup>
          ))}

          {componentPlacement === 'bottom' && customCard}

          <SettingGroup>
            <SettingTitle>{t('settings.plugins.storageSectionTitle')}</SettingTitle>
            <SettingRow>
              <div className="min-w-0 flex-1">
                <SettingRowTitle>{t('settings.plugins.clearCache')}</SettingRowTitle>
                <p className="mt-0.5 text-xs leading-4.5 text-muted-foreground">
                  {t('settings.plugins.clearCacheDescription')}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                loading={clearingCache}
                disabled={clearingCache || clearingData}
                onClick={() => void handleClearCache()}>
                {t('settings.plugins.clearCache')}
              </Button>
            </SettingRow>
            <SettingDivider />
            <SettingRow>
              <div className="min-w-0 flex-1">
                <SettingRowTitle>{t('settings.plugins.clearData')}</SettingRowTitle>
                <p className="mt-0.5 text-xs leading-4.5 text-muted-foreground">
                  {t('settings.plugins.clearDataDescription')}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                className="hover:border-destructive/40 hover:text-destructive"
                disabled={clearingCache || clearingData}
                onClick={() => setConfirmClearDataOpen(true)}>
                {t('settings.plugins.clearData')}
              </Button>
            </SettingRow>
          </SettingGroup>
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
