import { useNavigate } from '@tanstack/react-router'
import { AlertCircle, ArrowLeft, ChevronRight, ExternalLink, MoreHorizontal, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { getPluginI18nNamespace, localStorageSettingsSlot } from '@cherrystudio/plugin-sdk/ui'
import {
  Badge,
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Switch
} from '@cherrystudio/ui'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { PluginSchemaFieldRow } from '@renderer/components/plugins/PluginSchemaFieldRow'
import { usePluginSchemaSettings } from '@renderer/components/plugins/usePluginSchemaSettings'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import {
  SettingDivider,
  SettingGroup,
  SettingRow,
  SettingRowTitle,
  SettingsContentColumn,
  SettingTitle
} from '@renderer/components/SettingsPrimitives'
import { usePluginAccess } from '@renderer/hooks/usePluginAccess'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { openRoute } from '@renderer/services/mainWindowNavigation'
import {
  clearPluginUiPersistCache,
  uiPluginRegistry,
  usePluginNamespaceTranslation,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { cn } from '@renderer/utils/style'
import { builtinToolLabelKey } from '@shared/ai/tools/cherryToolIdentity'
import type { ComponentChange } from '@shared/data/types/mcpServer'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'

import McpPermissionTable from '../mcp/McpPermissionTable'
import { getPluginDisplayName, usePluginCatalogCacheActions } from './usePluginCatalog'

const detailGroupClassName = cn(settingsFlatGroupClassName, 'first:mt-6')

type PluginTransport = PluginCatalogItem['mcpServers'][number]['type']

function getTransportLabel(type: Exclude<PluginTransport, 'inMemory'>): string {
  if (type === 'streamableHttp') return 'Streamable HTTP'
  if (type === 'sse') return 'SSE'
  return 'stdio'
}

function getTransportBadgeClass(type: PluginTransport): string {
  if (type === 'sse') return 'border border-success-border bg-success-subtle text-success-subtle-foreground'
  if (type === 'streamableHttp') return 'border border-info-border bg-info-subtle text-info-subtle-foreground'
  return 'border-0 bg-muted text-muted-foreground'
}

interface PluginSettingsDetailProps {
  readonly pluginId: string
  readonly registry?: UiPluginRegistry
}

export function PluginSettingsDetail(props: PluginSettingsDetailProps) {
  return <PluginSettingsDetailContent key={props.pluginId} {...props} />
}

function PluginSettingsDetailContent({ pluginId, registry = uiPluginRegistry }: PluginSettingsDetailProps) {
  const { t } = useTranslation()
  const { t: tPlugin } = usePluginNamespaceTranslation(pluginId)
  const navigate = useNavigate()
  const snapshot = useUiPluginRegistrySnapshot(registry)
  snapshot.version
  const { getCachedPlugin, syncCachedPlugin, patchCachedPlugin } = usePluginCatalogCacheActions()
  const getCachedPluginRef = useRef(getCachedPlugin)
  getCachedPluginRef.current = getCachedPlugin
  const initialCachedItem = getCachedPlugin(pluginId)
  const [catalogItem, setCatalogItem] = useState<PluginCatalogItem | null>(initialCachedItem)
  const [loading, setLoading] = useState(() => initialCachedItem === null)
  const catalogItemRef = useRef<PluginCatalogItem | null>(catalogItem)
  catalogItemRef.current = catalogItem
  const [clearingCache, setClearingCache] = useState(false)
  const [clearingData, setClearingData] = useState(false)
  const [uninstalling, setUninstalling] = useState(false)
  const [toggling, setToggling] = useState(false)
  const [confirmClearDataOpen, setConfirmClearDataOpen] = useState(false)
  const [uninstallDialog, setUninstallDialog] = useState<'confirm' | 'cleanup' | null>(null)
  const [settingsRevision, setSettingsRevision] = useState(0)

  const entry = registry.getSettingsPage(pluginId)
  const localStorageEntries = registry
    .getExtensions(localStorageSettingsSlot)
    .filter((ext) => ext.pluginId === pluginId)
  const pluginNs = [getPluginI18nNamespace(pluginId), 'translation']
  const displayName = catalogItem ? getPluginDisplayName(catalogItem, t) : pluginId
  const title = entry
    ? String(
        t(entry.contribution.titleKey, {
          ns: pluginNs,
          defaultValue: displayName
        })
      )
    : displayName
  const description = entry?.contribution.descriptionKey
    ? String(
        t(entry.contribution.descriptionKey, {
          ns: pluginNs,
          defaultValue: ''
        })
      )
    : undefined
  const CustomComponent = entry?.contribution.component
  const componentPlacement = entry?.contribution.componentPlacement ?? 'bottom'
  const { settings, settingsReady, schemaSections, reloadSettings, handleSettingEdit, handleSettingChange } =
    usePluginSchemaSettings({
      pluginId,
      schema: entry?.contribution.schema,
      onSettingSaved: () => setSettingsRevision((rev) => rev + 1)
    })
  const hasContent = Boolean(entry || catalogItem)
  const notFound = !loading && !hasContent

  const reloadCatalogItem = useCallback(async () => {
    try {
      const item = await ipcApi.request('plugin.get', { pluginId })
      const nextItem = item ?? null
      setCatalogItem(nextItem)
      syncCachedPlugin(pluginId, nextItem)
      return nextItem
    } catch {
      // Preserve current catalog item on transient read failure.
      return undefined
    }
  }, [pluginId, syncCachedPlugin])

  useEffect(() => {
    let active = true
    const cachedMatch = getCachedPluginRef.current(pluginId)
    setCatalogItem(cachedMatch)
    setLoading(cachedMatch === null)
    void ipcApi
      .request('plugin.get', { pluginId })
      .then((item) => {
        if (!active) return
        const match = item ?? null
        setCatalogItem(match)
        syncCachedPlugin(pluginId, match)
      })
      .catch(() => {
        if (active && !cachedMatch) setCatalogItem(null)
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [pluginId, syncCachedPlugin])

  useIpcOn('plugin.state_changed', (summary) => {
    if (summary.id !== pluginId) return
    setLoading(false)
    if (summary.installState === 'uninstalled') {
      setCatalogItem(null)
      syncCachedPlugin(pluginId, null)
      return
    }
    const current = catalogItemRef.current
    if (!current) setUninstallDialog(null)
    setCatalogItem((prev) => (prev ? { ...prev, ...summary } : prev))
    patchCachedPlugin(pluginId, summary)
    if (!current || summary.version !== current.version) {
      void reloadCatalogItem()
    }
  })

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    setToggling(true)
    try {
      const updated = await ipcApi.request('plugin.set_enabled', { pluginId, enabled: nextEnabled })
      setCatalogItem((prev) => (prev ? { ...prev, ...updated } : prev))
      patchCachedPlugin(pluginId, updated)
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
      clearPluginUiPersistCache(pluginId, 'data')
      await reloadSettings()
      setSettingsRevision((rev) => rev + 1)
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
      await ipcApi.request(
        'plugin.uninstall',
        uninstallDialog === 'cleanup' ? { pluginId, cleanupOnly: true } : { pluginId }
      )
      clearPluginUiPersistCache(pluginId)
      syncCachedPlugin(pluginId, null)
      setUninstallDialog(null)
      toast.success({ title: t('settings.plugins.uninstallSuccess', { name: title }) })
      void navigate({ to: '/app/marketplace/plugins' })
      return true
    } catch {
      toast.error({ title: t('settings.plugins.uninstallFailed', { name: title }) })
      const installed = await reloadCatalogItem()
      setUninstallDialog(installed ? null : 'cleanup')
      return Boolean(installed)
    } finally {
      setUninstalling(false)
    }
  }

  const hasBuiltinComponents = Boolean(
    catalogItem?.builtin && (catalogItem.skills.length || catalogItem.mcpServers.length)
  )
  const {
    data: access,
    isLoading: loadingAccess,
    mutate: mutateAccess
  } = usePluginAccess(pluginId, hasBuiltinComponents)
  const [savingComponent, setSavingComponent] = useState(false)
  const toggleComponent = async (body: ComponentChange) => {
    setSavingComponent(true)
    try {
      await mutateAccess(await ipcApi.request('plugin.access.patch', { pluginId, change: body }), false)
    } catch {
      toast.error({ title: t('common.save_failed') })
    } finally {
      setSavingComponent(false)
    }
  }

  const display = catalogItem?.display
  const skills = catalogItem?.skills ?? []
  const mcpServers = catalogItem?.mcpServers ?? []
  const isExternalPackage = Boolean(catalogItem && !catalogItem.builtin)
  const isBusy = clearingCache || clearingData || uninstalling
  const isEnabled = catalogItem ? catalogItem.installState === 'installed-enabled' : registry.isEnabled(pluginId)
  const componentLocked = !access || !isEnabled || savingComponent || isBusy || toggling
  const subtitleText = display?.longDescription ?? display?.shortDescription ?? description
  const customCard = CustomComponent ? (
    <section className={detailGroupClassName}>
      {entry?.contribution.componentTitleKey && (
        <div className="mb-2.5">
          <SettingTitle>{tPlugin(entry.contribution.componentTitleKey)}</SettingTitle>
        </div>
      )}
      <ErrorBoundary>
        <PluginScopeProvider pluginId={pluginId}>
          <CustomComponent pluginId={pluginId} enabled={isEnabled} settingsRevision={settingsRevision} />
        </PluginScopeProvider>
      </ErrorBoundary>
    </section>
  ) : null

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
    if (catalogItem.version && catalogItem.version !== '0.0.0') {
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
    <SettingsContentColumn
      width="wide"
      contentProps={{ className: '@lg/settings:px-2 @lg/settings:py-4 @2xl/settings:px-2 @2xl/settings:py-4' }}>
      <div className="px-4">
        <div className="mb-3 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <Button
              variant="ghost"
              size="icon-sm"
              className="-ml-1.5 size-8 shrink-0 text-muted-foreground hover:text-foreground"
              aria-label={t('settings.plugins.back')}
              title={t('settings.plugins.back')}
              onClick={() => void navigate({ to: '/app/marketplace/plugins' })}>
              <ArrowLeft className="size-4" />
            </Button>
            <div className="min-w-0 flex-1">
              <div className="flex min-h-8 min-w-0 flex-wrap items-center gap-2">
                <h1 className="wrap-anywhere text-xl leading-7 font-semibold tracking-tight text-foreground">
                  {title}
                </h1>
                {catalogItem?.version && catalogItem.version !== '0.0.0' && (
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
                  <span className="wrap-anywhere text-xs text-muted-foreground">
                    <span aria-hidden="true">· </span>
                    <span>{display.developerName}</span>
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-2">
            {hasContent && (
              <Switch
                size="sm"
                aria-label={title}
                checked={isEnabled}
                disabled={toggling || isBusy}
                onCheckedChange={(checked) => void handleToggleEnabled(checked)}
              />
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="size-8 text-muted-foreground hover:text-foreground"
                  aria-label={t('common.more')}>
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={isBusy || !hasContent} onSelect={() => void handleClearCache()}>
                  {t('settings.plugins.clearCache')}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={isBusy || !hasContent} onSelect={() => setConfirmClearDataOpen(true)}>
                  {t('settings.plugins.clearData')}
                </DropdownMenuItem>
                {isExternalPackage && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      disabled={isBusy}
                      className="text-destructive focus:text-destructive"
                      onSelect={() => setUninstallDialog('confirm')}>
                      <Trash2 className="lucide-custom size-3.5" />
                      <span>{t('settings.plugins.uninstall')}</span>
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        <SettingDivider className={cn(settingsFlatDividerClassName, 'my-0')} />
        {subtitleText && (
          <p className="mt-4 text-[13px] leading-5 wrap-anywhere whitespace-pre-wrap text-muted-foreground select-text">
            {subtitleText}
          </p>
        )}
      </div>

      {notFound ? (
        <EmptyState compact title={t('settings.plugins.notFound')} className="py-16" />
      ) : (
        <div>
          {catalogItem?.runtimeState === 'faulted' && catalogItem.lastError && (
            <div className="mt-6 flex items-start gap-2.5 px-4 text-xs text-error">
              <AlertCircle className="mt-0.5 size-4 shrink-0" />
              <div className="min-w-0 break-all">{catalogItem.lastError}</div>
            </div>
          )}

          {componentPlacement === 'top' && customCard}

          {display?.starterPrompts && display.starterPrompts.length > 0 && (
            <SettingGroup variant="plain" className={detailGroupClassName}>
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
            <SettingGroup variant="plain" className={detailGroupClassName}>
              <SettingTitle>{t('settings.plugins.skillsSection', { count: skills.length })}</SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
              {skills.map((skill) => {
                const targetSkillId = skill.installedSkillId
                return (
                  <div key={skill.id}>
                    <div className="flex items-center gap-3">
                      <SettingRow
                        role={targetSkillId ? 'button' : undefined}
                        tabIndex={targetSkillId ? 0 : undefined}
                        onClick={
                          targetSkillId
                            ? () =>
                                void navigate({
                                  to: '/app/marketplace/skills/$skillId',
                                  params: { skillId: targetSkillId }
                                })
                            : undefined
                        }
                        onKeyDown={
                          targetSkillId
                            ? (event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                  event.preventDefault()
                                  void navigate({
                                    to: '/app/marketplace/skills/$skillId',
                                    params: { skillId: targetSkillId }
                                  })
                                }
                              }
                            : undefined
                        }
                        className={cn(
                          'min-w-0 flex-1 py-1.5',
                          catalogItem?.builtin && componentLocked && 'opacity-50',
                          targetSkillId && 'cursor-pointer'
                        )}>
                        <div className="min-w-0 flex-1">
                          <SettingRowTitle className="wrap-anywhere font-medium">{skill.name}</SettingRowTitle>
                          {skill.description && (
                            <p className="mt-0.5 wrap-anywhere text-xs leading-4 text-muted-foreground">
                              {skill.description}
                            </p>
                          )}
                        </div>
                        {targetSkillId && (
                          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        )}
                      </SettingRow>
                      {catalogItem?.builtin && (
                        <Switch
                          size="sm"
                          aria-label={skill.name}
                          checked={!access?.disabledSkills.includes(skill.id)}
                          disabled={componentLocked}
                          onCheckedChange={(next) =>
                            void toggleComponent({ kind: 'skill', name: skill.id, enabled: next })
                          }
                        />
                      )}
                    </div>
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </div>
                )
              })}
            </SettingGroup>
          )}

          {mcpServers.length > 0 && (
            <SettingGroup variant="plain" className={detailGroupClassName}>
              <SettingTitle>{t('settings.plugins.mcpServersSection', { count: mcpServers.length })}</SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
              {mcpServers.map((server) => {
                if (catalogItem?.builtin && server.tools) {
                  const settings = access?.servers[server.name]
                  if (!settings) {
                    return (
                      <div key={server.name} role="status" className="text-sm text-muted-foreground">
                        {loadingAccess ? t('common.loading') : t('settings.mcp.runtimeStatus.unavailable')}
                      </div>
                    )
                  }
                  const locked = componentLocked || !settings.enabled
                  const changeTool = (name: string, field: 'enabled' | 'autoApprove', value: boolean | null) =>
                    void toggleComponent({ kind: 'tool', server: server.name, name, field, value })
                  return (
                    <div key={server.name} className="space-y-2">
                      <SettingRow>
                        <SettingRowTitle className={cn(componentLocked && 'opacity-50')}>{title}</SettingRowTitle>
                        <Switch
                          size="sm"
                          aria-label={title + ' · ' + server.name}
                          checked={settings.enabled}
                          disabled={componentLocked}
                          onCheckedChange={(next) =>
                            void toggleComponent({ kind: 'server', server: server.name, enabled: next })
                          }
                        />
                      </SettingRow>
                      <McpPermissionTable
                        hideResetTooltip
                        data={server.tools.map((name) => ({
                          id: name,
                          name,
                          title: t(builtinToolLabelKey(name), { defaultValue: name })
                        }))}
                        nameLabel={t('settings.mcp.tools.availableTools')}
                        enableLabel={t('settings.mcp.tools.enable')}
                        getSettings={({ name }) => ({
                          enabled: settings.toolSettings[name]?.enabled !== false,
                          autoApprove: settings.toolSettings[name]?.autoApprove !== false
                        })}
                        disabled={locked}
                        onChange={(tool, field, value) => changeTool(tool.name, field, value)}
                        onReset={(tool, field) => changeTool(tool.name, field, null)}
                      />
                    </div>
                  )
                }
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
                                to: '/app/marketplace/mcp/$serverId',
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
                                  to: '/app/marketplace/mcp/$serverId',
                                  params: { serverId: targetServerId }
                                })
                              }
                            }
                          : undefined
                      }
                      className={cn('flex-nowrap py-1.5', targetServerId && 'cursor-pointer')}>
                      <div className="min-w-0 flex-1">
                        <SettingRowTitle className="wrap-anywhere font-medium">{server.name}</SettingRowTitle>
                        <p className="mt-0.5 wrap-anywhere font-mono text-xs leading-4 text-muted-foreground">
                          {server.baseUrl ?? [server.command, ...(server.args ?? [])].filter(Boolean).join(' ')}
                        </p>
                      </div>
                      <Badge
                        variant="secondary"
                        className={cn(
                          'shrink-0 px-1.5 py-px text-xs font-normal',
                          getTransportBadgeClass(server.type)
                        )}>
                        {server.type === 'inMemory'
                          ? t('settings.plugins.builtinBadge')
                          : getTransportLabel(server.type)}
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
            <SettingGroup variant="plain" className={detailGroupClassName}>
              <SettingTitle>{t('settings.plugins.informationSection')}</SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
              {infoRows.map((row) => (
                <div key={row.label}>
                  <SettingRow className="py-1 text-[13px]">
                    <span className="w-36 shrink-0 text-muted-foreground">{row.label}</span>
                    {row.href ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="ml-auto h-auto min-h-8 max-w-full px-1.5 text-right whitespace-normal text-link hover:text-link"
                        onClick={() => void openExternalWebsite(row.href!)}>
                        <span className="min-w-0 wrap-anywhere">{row.href}</span>
                        <ExternalLink className="lucide-custom size-3.5 shrink-0" />
                      </Button>
                    ) : (
                      <span className="min-w-0 flex-1 text-right wrap-anywhere text-foreground">{row.value}</span>
                    )}
                  </SettingRow>
                  <SettingDivider className={settingsFlatDividerClassName} />
                </div>
              ))}
            </SettingGroup>
          )}

          {settings &&
            schemaSections.map((section) => (
              <SettingGroup key={section.sectionKey || '__default'} variant="plain" className={detailGroupClassName}>
                {section.sectionKey && (
                  <>
                    <SettingTitle>{tPlugin(section.sectionKey)}</SettingTitle>
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </>
                )}
                {section.fields.map((field) => (
                  <div key={field.key}>
                    <PluginSchemaFieldRow
                      pluginId={pluginId}
                      field={field}
                      value={Object.hasOwn(settings.values, field.key) ? settings.values[field.key] : undefined}
                      generation={settings.generation}
                      disabled={!settingsReady}
                      onEdit={handleSettingEdit}
                      onChange={(nextValue) => void handleSettingChange(field.key, nextValue, settings.generation)}
                    />
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </div>
                ))}
              </SettingGroup>
            ))}

          {localStorageEntries.length > 0 && (
            <SettingGroup variant="plain" className={detailGroupClassName}>
              <SettingTitle>
                {localStorageEntries[0].contribution.titleKey
                  ? tPlugin(localStorageEntries[0].contribution.titleKey)
                  : t('settings.data.local_storage.title')}
              </SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
              <SettingRow>
                <SettingRowTitle>{t('settings.data.local_storage.title')}</SettingRowTitle>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1"
                  onClick={() => openRoute('/settings/data', { panel: 'local_storage', view: 'worktrees' })}>
                  <span>{t('settings.data.local_storage.action.manage')}</span>
                  <ChevronRight className="size-3.5" />
                </Button>
              </SettingRow>
              <SettingDivider className={settingsFlatDividerClassName} />
            </SettingGroup>
          )}

          {componentPlacement === 'bottom' && customCard}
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
        open={uninstallDialog !== null}
        onOpenChange={(open) => {
          if (!open && !uninstalling) setUninstallDialog(null)
        }}
        destructive
        title={t('settings.plugins.uninstallConfirmTitle', { name: title })}
        description={t('settings.plugins.uninstallConfirmDescription', { name: title })}
        confirmText={uninstallDialog === 'cleanup' ? t('common.retry') : t('settings.plugins.uninstall')}
        confirmLoading={uninstalling}
        onConfirm={handleConfirmUninstall}
      />
    </SettingsContentColumn>
  )
}
