import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft, Blocks, ExternalLink, Server, Sparkles, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { isValidPluginSettingKey } from '@cherrystudio/plugin-sdk'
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
import { openExternalWebsite } from '@renderer/services/website'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

const INITIAL_VISIBLE_SKILLS = 6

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

function getTransportLabel(type: 'stdio' | 'sse' | 'streamableHttp'): string {
  if (type === 'streamableHttp') return 'Streamable HTTP'
  if (type === 'sse') return 'SSE'
  return 'stdio'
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
  const [catalogItem, setCatalogItem] = useState<PluginCatalogItem | null>(null)
  const [loading, setLoading] = useState(true)
  const [clearingCache, setClearingCache] = useState(false)
  const [clearingData, setClearingData] = useState(false)
  const [uninstalling, setUninstalling] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [confirmClearDataOpen, setConfirmClearDataOpen] = useState(false)
  const [confirmUninstallOpen, setConfirmUninstallOpen] = useState(false)
  const [showAllSkills, setShowAllSkills] = useState(false)
  const [settingsValues, setSettingsValues] = useState<Record<string, unknown>>({})

  const entry = registry.getSettingsPage(pluginId)
  const pluginNs = [getPluginI18nNamespace(pluginId), 'translation']
  const title = entry
    ? String(
        t(entry.contribution.titleKey, {
          ns: pluginNs,
          defaultValue: pluginId
        })
      )
    : (catalogItem?.display?.displayName ?? pluginId)
  const description = entry?.contribution.descriptionKey
    ? String(
        t(entry.contribution.descriptionKey, {
          ns: pluginNs,
          defaultValue: ''
        })
      )
    : undefined
  const CustomComponent = entry?.contribution.component
  const hasContent = Boolean(entry || catalogItem)
  const notFound = !loading && !hasContent
  const hasSchema = Boolean(entry?.contribution.schema && entry.contribution.schema.length > 0)

  const reloadCatalogItem = useCallback(async () => {
    try {
      const list = await ipcApi.request('plugin.catalog')
      if (Array.isArray(list)) {
        setCatalogItem(list.find((item) => item.id === pluginId) ?? null)
      }
    } catch {
      // Preserve current catalog item on transient read failure.
    }
  }, [pluginId])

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
    setLoading(true)
    setCatalogItem(null)
    setSettingsValues({})
    setShowAllSkills(false)
    void ipcApi
      .request('plugin.settings.get', { pluginId })
      .then((loaded) => {
        if (active && loaded) setSettingsValues(loaded)
      })
      .catch(() => {})
    void ipcApi
      .request('plugin.catalog')
      .then((list) => {
        if (!active) return
        const match = Array.isArray(list) ? (list.find((item) => item.id === pluginId) ?? null) : null
        setCatalogItem(match)
      })
      .catch(() => {
        if (active) setCatalogItem(null)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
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

  useIpcOn('plugin.state_changed', (summary) => {
    if (summary.id !== pluginId) return
    setLoading(false)
    if (summary.installState === 'uninstalled') {
      setCatalogItem(null)
      return
    }
    setCatalogItem((prev) => (prev ? { ...prev, ...summary } : prev))
    void reloadCatalogItem()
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

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    setToggling(true)
    try {
      const updated = await ipcApi.request('plugin.set_enabled', { pluginId, enabled: nextEnabled })
      setCatalogItem((prev) => (prev ? { ...prev, ...updated } : prev))
      if (nextEnabled) registry.enablePlugin(pluginId)
      else registry.disablePlugin(pluginId)
    } catch {
      toast.error({ title: t('settings.plugins.toggleFailed', { name: title }) })
    } finally {
      setToggling(false)
    }
  }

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

  const handleConfirmUninstall = async () => {
    setUninstalling(true)
    try {
      await ipcApi.request('plugin.uninstall', { pluginId })
      clearPluginUiPersistCache(pluginId)
      setConfirmUninstallOpen(false)
      toast.success({ title: t('settings.plugins.uninstallSuccess', { name: title }) })
      void navigate({ to: '/settings/plugins' })
    } catch {
      toast.error({ title: t('settings.plugins.uninstallFailed', { name: title }) })
    } finally {
      setUninstalling(false)
    }
  }

  const display = catalogItem?.display
  const skills = catalogItem?.skills ?? []
  const visibleSkills = showAllSkills ? skills : skills.slice(0, INITIAL_VISIBLE_SKILLS)
  const mcpServers = catalogItem?.mcpServers ?? []
  const isExternalPackage = Boolean(catalogItem && !catalogItem.builtin)
  const isBusy = clearingCache || clearingData || uninstalling
  const isEnabled = catalogItem ? catalogItem.installState === 'installed-enabled' : registry.isEnabled(pluginId)

  const infoRows: Array<{ readonly label: string; readonly value?: string; readonly href?: string }> = []
  if (isExternalPackage && catalogItem && display) {
    if (display.capabilities && display.capabilities.length > 0) {
      infoRows.push({ label: t('settings.plugins.infoCapabilities'), value: display.capabilities.join(', ') })
    }
    if (display.developerName) {
      infoRows.push({ label: t('settings.plugins.infoDeveloper'), value: display.developerName })
    }
    if (display.category) {
      infoRows.push({ label: t('settings.plugins.infoCategory'), value: display.category })
    }
    if (catalogItem.version) {
      infoRows.push({ label: t('settings.plugins.infoVersion'), value: catalogItem.version })
    }
    if (display.license) {
      infoRows.push({ label: t('settings.plugins.infoLicense'), value: display.license })
    }
    if (display.websiteUrl) {
      infoRows.push({ label: t('settings.plugins.infoWebsite'), href: display.websiteUrl })
    }
    if (display.privacyPolicyUrl) {
      infoRows.push({ label: t('settings.plugins.infoPrivacyPolicy'), href: display.privacyPolicyUrl })
    }
    if (display.termsOfServiceUrl) {
      infoRows.push({ label: t('settings.plugins.infoTermsOfService'), href: display.termsOfServiceUrl })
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
              disabled={isBusy || !hasContent}
              onClick={() => void handleClearCache()}>
              {t('settings.plugins.clearCache')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={isBusy || !hasContent}
              onClick={() => setConfirmClearDataOpen(true)}>
              {t('settings.plugins.clearData')}
            </Button>
            {isExternalPackage && (
              <Button
                variant="outline"
                size="sm"
                disabled={isBusy}
                className="text-destructive hover:text-destructive"
                onClick={() => setConfirmUninstallOpen(true)}>
                <Trash2 className="size-3.5" />
                <span>{t('settings.plugins.uninstall')}</span>
              </Button>
            )}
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
          {isExternalPackage && display && (
            <SettingGroup>
              <div className="flex flex-col gap-4 p-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="flex min-w-0 items-center gap-3">
                    {display.logoDataUrl ? (
                      <img
                        src={display.logoDataUrl}
                        alt={display.displayName}
                        className="size-10 shrink-0 rounded-lg border border-border object-contain p-1"
                      />
                    ) : (
                      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border bg-background-subtle">
                        <Blocks className="size-5 text-muted-foreground" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="truncate text-base font-medium text-foreground">{display.displayName}</h2>
                        {catalogItem?.version && <Badge variant="secondary">v{catalogItem.version}</Badge>}
                      </div>
                      {display.developerName && (
                        <div className="text-xs text-muted-foreground">{display.developerName}</div>
                      )}
                    </div>
                  </div>
                  <Switch
                    checked={isEnabled}
                    disabled={toggling || isBusy}
                    onCheckedChange={(checked) => void handleToggleEnabled(checked)}
                  />
                </div>

                {(display.longDescription || display.shortDescription) && (
                  <p className="text-sm leading-relaxed text-foreground">
                    {display.longDescription ?? display.shortDescription}
                  </p>
                )}

                {display.starterPrompts && display.starterPrompts.length > 0 && (
                  <div className="flex flex-col gap-2">
                    <div className="text-xs font-medium text-muted-foreground">
                      {t('settings.plugins.starterPrompts')}
                    </div>
                    <div className="grid gap-2">
                      {display.starterPrompts.map((prompt, index) => (
                        <div
                          key={index}
                          className="rounded-lg border border-border bg-background-subtle px-3 py-2 text-xs text-foreground">
                          {prompt}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </SettingGroup>
          )}

          {skills.length > 0 && (
            <SettingGroup title={t('settings.plugins.skillsSection', { count: skills.length })}>
              {visibleSkills.map((skill) => (
                <SettingRow key={skill.id}>
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <Sparkles className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <SettingRowTitle className="truncate">{skill.name}</SettingRowTitle>
                      {skill.description && (
                        <SettingDescription className="line-clamp-2">{skill.description}</SettingDescription>
                      )}
                    </div>
                  </div>
                </SettingRow>
              ))}
              {skills.length > INITIAL_VISIBLE_SKILLS && (
                <div className="px-4 py-2">
                  <Button variant="ghost" size="sm" onClick={() => setShowAllSkills((prev) => !prev)}>
                    {showAllSkills
                      ? t('settings.plugins.showLess')
                      : t('settings.plugins.showMore', { count: skills.length - INITIAL_VISIBLE_SKILLS })}
                  </Button>
                </div>
              )}
            </SettingGroup>
          )}

          {mcpServers.length > 0 && (
            <SettingGroup title={t('settings.plugins.mcpServersSection', { count: mcpServers.length })}>
              {mcpServers.map((server) => (
                <SettingRow key={server.key}>
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <Server className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <SettingRowTitle className="flex items-center gap-2">
                        <span className="truncate">{server.name}</span>
                        <Badge variant="outline" className="text-[10px]">
                          {getTransportLabel(server.type)}
                        </Badge>
                      </SettingRowTitle>
                      <SettingDescription className="truncate font-mono text-xs">
                        {server.baseUrl ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')}
                      </SettingDescription>
                    </div>
                  </div>
                </SettingRow>
              ))}
            </SettingGroup>
          )}

          {infoRows.length > 0 && (
            <SettingGroup title={t('settings.plugins.informationSection')}>
              <div className="flex flex-col divide-y divide-border-subtle px-4">
                {infoRows.map((row) => (
                  <div key={row.label} className="flex items-center justify-between gap-4 py-2.5 text-sm">
                    <span className="w-36 shrink-0 text-muted-foreground">{row.label}</span>
                    {row.href ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-auto px-1.5 py-0.5 text-link"
                        onClick={() => void openExternalWebsite(row.href!)}>
                        <span className="max-w-xs truncate">{row.href}</span>
                        <ExternalLink className="size-3.5 shrink-0" />
                      </Button>
                    ) : (
                      <span className="min-w-0 flex-1 text-right text-foreground">{row.value}</span>
                    )}
                  </div>
                ))}
              </div>
            </SettingGroup>
          )}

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
        confirmLoading={clearingData}
        onConfirm={() => void handleConfirmClearData()}
      />

      <ConfirmDialog
        open={confirmUninstallOpen}
        onOpenChange={(open) => {
          if (!open && !uninstalling) setConfirmUninstallOpen(false)
        }}
        destructive
        title={t('settings.plugins.uninstallConfirmTitle', { name: title })}
        description={t('settings.plugins.uninstallConfirmDescription', { name: title })}
        confirmText={t('settings.plugins.uninstall')}
        confirmLoading={uninstalling}
        onConfirm={() => void handleConfirmUninstall()}
      />
    </SettingsContentColumn>
  )
}
