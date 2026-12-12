import { useNavigate } from '@tanstack/react-router'
import { ArrowLeft, ChevronRight, ExternalLink, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
  EmptyState,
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
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsSelectContentClassName
} from '@renderer/pages/settings/settingsStyles'
import {
  clearPluginUiPersistCache,
  uiPluginRegistry,
  usePluginNamespaceTranslation
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'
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
  const resolvedText =
    field.type === 'number'
      ? typeof resolvedValue === 'number'
        ? String(resolvedValue)
        : ''
      : typeof resolvedValue === 'string'
        ? resolvedValue
        : ''
  const [draft, setDraft] = useState<string | null>(null)
  const pendingTimerRef = useRef<number | null>(null)
  const editedRef = useRef(false)
  const deferredValueRef = useRef(false)
  const submittedValueRef = useRef<string | number | undefined>(undefined)
  const latestSettingRef = useRef({ resolvedValue, onChange })

  useLayoutEffect(() => {
    const changed = !Object.is(latestSettingRef.current.resolvedValue, resolvedValue)
    latestSettingRef.current = { resolvedValue, onChange }
    if (changed) {
      const submittedValue = submittedValueRef.current
      submittedValueRef.current = undefined
      if (!editedRef.current) setDraft(null)
      else if (submittedValue === undefined || !Object.is(submittedValue, resolvedValue)) {
        deferredValueRef.current = true
      }
    }
  }, [resolvedValue, onChange])

  useLayoutEffect(
    () => () => {
      if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
    },
    []
  )

  const commitPendingText = (raw: string) => {
    if (pendingTimerRef.current === null) return
    window.clearTimeout(pendingTimerRef.current)
    pendingTimerRef.current = null
    const { resolvedValue, onChange } = latestSettingRef.current
    let nextValue: string | number = raw
    if (field.type === 'number') {
      const trimmed = raw.trim()
      if (!trimmed) return
      const parsed = Number(trimmed)
      if (!Number.isFinite(parsed)) return
      nextValue = parsed
    }
    if (nextValue === resolvedValue) return
    submittedValueRef.current = nextValue
    onChange(nextValue)
  }

  const scheduleCommitText = (raw: string) => {
    editedRef.current = true
    setDraft(raw)
    if (pendingTimerRef.current !== null) window.clearTimeout(pendingTimerRef.current)
    pendingTimerRef.current = window.setTimeout(() => commitPendingText(raw), 250)
  }

  const handleTextBlur = () => {
    if (!editedRef.current || draft === null) return
    commitPendingText(draft)
    editedRef.current = false
    if (field.type !== 'number' || draft.trim() || deferredValueRef.current) setDraft(null)
    deferredValueRef.current = false
  }

  return (
    <SettingRow>
      <div className="min-w-0 flex-1">
        <SettingRowTitle>{t(field.labelKey)}</SettingRowTitle>
        {field.descriptionKey && (
          <p className="mt-0.5 text-xs leading-4 text-muted-foreground">{t(field.descriptionKey)}</p>
        )}
      </div>
      <div className="shrink-0">
        {field.type === 'boolean' && (
          <Switch size="sm" checked={Boolean(resolvedValue)} onCheckedChange={(checked) => onChange(checked)} />
        )}
        {field.type === 'string' && (
          <Input
            className={cn('h-8 text-sm', settingsControlClasses.field)}
            placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
            value={draft ?? resolvedText}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={handleTextBlur}
          />
        )}
        {field.type === 'number' && (
          <Input
            type="number"
            className={cn('h-8 text-right text-sm tabular-nums', settingsControlClasses.compact)}
            value={draft ?? resolvedText}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={handleTextBlur}
          />
        )}
        {field.type === 'select' && (
          <Select value={typeof resolvedValue === 'string' ? resolvedValue : ''} onValueChange={onChange}>
            <SelectTrigger size="sm" className={cn('h-8', settingsControlClasses.field)}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent className={settingsSelectContentClassName}>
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

function getTransportBadgeClass(type: 'stdio' | 'sse' | 'streamableHttp'): string {
  if (type === 'sse') return 'border border-success-border bg-success-subtle text-success-subtle-foreground'
  if (type === 'streamableHttp') return 'border border-info-border bg-info-subtle text-info-subtle-foreground'
  return 'border-0 bg-muted text-muted-foreground'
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
  const settingsDetail = useMemo(() => ({ pluginId, active: false }), [pluginId])
  const settingsReadSequence = useRef(0)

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

  useLayoutEffect(() => {
    settingsDetail.active = true
    setSettingsValues({})
    return () => {
      settingsDetail.active = false
      settingsReadSequence.current += 1
    }
  }, [settingsDetail])

  const reloadSettings = useCallback(async () => {
    if (!settingsDetail.active) return
    const sequence = ++settingsReadSequence.current
    try {
      const loaded = await ipcApi.request('plugin.settings.get', { pluginId: settingsDetail.pluginId })
      if (settingsDetail.active && sequence === settingsReadSequence.current) {
        setSettingsValues(loaded ?? {})
      }
    } catch {
      // Preserve current values on transient read failure.
    }
  }, [settingsDetail])

  useIpcOn('plugin.settings_changed', ({ pluginId: changedPluginId }) => {
    if (changedPluginId === pluginId) void reloadSettings()
  })

  useEffect(() => {
    let active = true
    setLoading(true)
    setCatalogItem(null)
    setShowAllSkills(false)
    void reloadSettings()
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
  }, [pluginId, reloadSettings])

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
      const hadPreviousValue = Object.hasOwn(settingsValues, key)
      const previousValue = settingsValues[key]
      setSettingsValues((prev) => ({ ...prev, [key]: nextValue }))
      try {
        await ipcApi.request('plugin.settings.set', { pluginId, key, value: nextValue })
      } catch {
        toast.error({ title: t('common.save_failed') })
        if (!settingsDetail.active) return
        setSettingsValues((prev) => {
          if (!Object.hasOwn(prev, key) || !Object.is(prev[key], nextValue)) return prev
          const restored = { ...prev }
          if (hadPreviousValue) restored[key] = previousValue
          else delete restored[key]
          return restored
        })
        void reloadSettings()
      }
    },
    [pluginId, reloadSettings, settingsDetail, settingsValues, t]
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
  const subtitleText = display?.longDescription ?? display?.shortDescription ?? description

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
    <SettingsContentColumn width="wide">
      <div className="px-4">
        <div className="mb-5 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Button
              variant="ghost"
              size="icon-sm"
              className="-ml-1.5 mt-0.5 size-8 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={t('settings.plugins.back')}
              title={t('settings.plugins.back')}
              onClick={() => void navigate({ to: '/settings/plugins' })}>
              <ArrowLeft className="size-4" />
            </Button>
            {display?.logoDataUrl && (
              <img
                src={display.logoDataUrl}
                alt={display.displayName}
                className="size-9 shrink-0 rounded-lg border border-border-subtle object-contain p-1"
              />
            )}
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h1 className="truncate text-[22px] leading-7 font-semibold tracking-tight text-foreground">{title}</h1>
                {catalogItem?.version && (
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">v{catalogItem.version}</span>
                )}
                {catalogItem?.builtin && (
                  <Badge
                    variant="secondary"
                    className="shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                    {t('settings.plugins.builtinBadge')}
                  </Badge>
                )}
                {isExternalPackage && display?.developerName && (
                  <span className="truncate text-xs text-muted-foreground">
                    <span aria-hidden="true">· </span>
                    <span>{display.developerName}</span>
                  </span>
                )}
              </div>
              {subtitleText && <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{subtitleText}</p>}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {hasContent && (
              <Switch
                size="sm"
                aria-label={title}
                checked={isEnabled}
                disabled={toggling || isBusy}
                onCheckedChange={(checked) => void handleToggleEnabled(checked)}
              />
            )}
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={isBusy || !hasContent}
              onClick={() => void handleClearCache()}>
              {t('settings.plugins.clearCache')}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={isBusy || !hasContent}
              onClick={() => setConfirmClearDataOpen(true)}>
              {t('settings.plugins.clearData')}
            </Button>
            {isExternalPackage && (
              <Button
                variant="ghost"
                size="sm"
                disabled={isBusy}
                className="h-8 text-destructive hover:bg-error-subtle hover:text-destructive"
                onClick={() => setConfirmUninstallOpen(true)}>
                <Trash2 className="lucide-custom size-3.5" />
                <span>{t('settings.plugins.uninstall')}</span>
              </Button>
            )}
          </div>
        </div>

        <SettingDivider className={cn(settingsFlatDividerClassName, 'my-0')} />
      </div>

      {notFound ? (
        <EmptyState compact title={t('settings.plugins.notFound')} className="py-16" />
      ) : (
        <div>
          {display?.starterPrompts && display.starterPrompts.length > 0 && (
            <SettingGroup variant="plain" className="mt-6 border-t-0 px-4 pt-0">
              <SettingTitle>{t('settings.plugins.starterPrompts')}</SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
              <div className="flex flex-col gap-2 py-2">
                {display.starterPrompts.map((prompt, index) => (
                  <div
                    key={index}
                    className="rounded-lg border border-border-subtle bg-background-subtle px-3 py-2 text-xs text-foreground">
                    {prompt}
                  </div>
                ))}
              </div>
              <SettingDivider className={settingsFlatDividerClassName} />
            </SettingGroup>
          )}

          {skills.length > 0 && (
            <SettingGroup variant="plain" className="mt-8 border-t-0 px-4 pt-0 first:mt-6">
              <SettingTitle>{t('settings.plugins.skillsSection', { count: skills.length })}</SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
              {visibleSkills.map((skill) => {
                const targetSkillId = skill.installedSkillId
                return (
                  <div key={skill.id}>
                    <SettingRow
                      role={targetSkillId ? 'button' : undefined}
                      tabIndex={targetSkillId ? 0 : undefined}
                      onClick={
                        targetSkillId
                          ? () => void navigate({ to: '/settings/skills/$skillId', params: { skillId: targetSkillId } })
                          : undefined
                      }
                      onKeyDown={
                        targetSkillId
                          ? (event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                void navigate({ to: '/settings/skills/$skillId', params: { skillId: targetSkillId } })
                              }
                            }
                          : undefined
                      }
                      className={cn('py-1.5', targetSkillId && 'cursor-pointer rounded-md hover:bg-muted/40')}>
                      <div className="min-w-0 flex-1">
                        <SettingRowTitle className="truncate font-medium">{skill.name}</SettingRowTitle>
                        {skill.description && (
                          <p className="mt-0.5 line-clamp-2 text-xs leading-4 text-muted-foreground">
                            {skill.description}
                          </p>
                        )}
                      </div>
                      {targetSkillId && <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
                    </SettingRow>
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </div>
                )
              })}
              {skills.length > INITIAL_VISIBLE_SKILLS && (
                <div className="pt-1">
                  <Button
                    variant="ghost"
                    size="sm"
                    className="h-8 px-2 text-muted-foreground hover:text-foreground"
                    onClick={() => setShowAllSkills((prev) => !prev)}>
                    {showAllSkills
                      ? t('settings.plugins.showLess')
                      : t('settings.plugins.showMore', { count: skills.length - INITIAL_VISIBLE_SKILLS })}
                  </Button>
                </div>
              )}
            </SettingGroup>
          )}

          {mcpServers.length > 0 && (
            <SettingGroup variant="plain" className="mt-8 border-t-0 px-4 pt-0 first:mt-6">
              <SettingTitle>{t('settings.plugins.mcpServersSection', { count: mcpServers.length })}</SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
              {mcpServers.map((server) => {
                const targetServerId = server.installedServerId
                return (
                  <div key={server.key}>
                    <SettingRow
                      role={targetServerId ? 'button' : undefined}
                      tabIndex={targetServerId ? 0 : undefined}
                      onClick={
                        targetServerId
                          ? () =>
                              void navigate({
                                to: '/settings/mcp/settings/$serverId',
                                params: { serverId: targetServerId }
                              })
                          : undefined
                      }
                      onKeyDown={
                        targetServerId
                          ? (event) => {
                              if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                void navigate({
                                  to: '/settings/mcp/settings/$serverId',
                                  params: { serverId: targetServerId }
                                })
                              }
                            }
                          : undefined
                      }
                      className={cn(
                        'flex-nowrap py-1.5',
                        targetServerId && 'cursor-pointer rounded-md hover:bg-muted/40'
                      )}>
                      <div className="min-w-0 flex-1">
                        <SettingRowTitle className="truncate font-medium">{server.name}</SettingRowTitle>
                        <p className="mt-0.5 truncate font-mono text-xs leading-4 text-muted-foreground">
                          {server.baseUrl ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')}
                        </p>
                      </div>
                      <Badge
                        variant="secondary"
                        className={cn(
                          'shrink-0 px-1.5 py-px text-[11px] font-normal',
                          getTransportBadgeClass(server.type)
                        )}>
                        {getTransportLabel(server.type)}
                      </Badge>
                      {targetServerId && <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
                    </SettingRow>
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </div>
                )
              })}
            </SettingGroup>
          )}

          {infoRows.length > 0 && (
            <SettingGroup variant="plain" className="mt-8 border-t-0 px-4 pt-0 first:mt-6">
              <SettingTitle>{t('settings.plugins.informationSection')}</SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
              {infoRows.map((row) => (
                <div key={row.label}>
                  <SettingRow className="flex-nowrap py-1 text-[13.5px]">
                    <span className="w-36 shrink-0 text-muted-foreground">{row.label}</span>
                    {row.href ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 px-1.5 text-link hover:text-link"
                        onClick={() => void openExternalWebsite(row.href!)}>
                        <span className="max-w-xs truncate">{row.href}</span>
                        <ExternalLink className="lucide-custom size-3.5 shrink-0" />
                      </Button>
                    ) : (
                      <span className="min-w-0 flex-1 text-right text-foreground">{row.value}</span>
                    )}
                  </SettingRow>
                  <SettingDivider className={settingsFlatDividerClassName} />
                </div>
              ))}
            </SettingGroup>
          )}

          {hasSchema && entry?.contribution.schema && (
            <SettingGroup variant="plain" className="mt-8 border-t-0 px-4 pt-0 first:mt-6">
              {entry.contribution.schema.map((field) => (
                <div key={`${pluginId}:${field.key}`}>
                  <PluginSchemaFieldRow
                    pluginId={pluginId}
                    field={field}
                    value={Object.hasOwn(settingsValues, field.key) ? settingsValues[field.key] : undefined}
                    onChange={(nextValue) => void handleSettingChange(field.key, nextValue)}
                  />
                  <SettingDivider className={settingsFlatDividerClassName} />
                </div>
              ))}
            </SettingGroup>
          )}

          {CustomComponent && (
            <div className="mt-8 px-4 first:mt-6">
              <ErrorBoundary>
                <PluginScopeProvider pluginId={pluginId}>
                  <CustomComponent pluginId={pluginId} />
                </PluginScopeProvider>
              </ErrorBoundary>
            </div>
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
