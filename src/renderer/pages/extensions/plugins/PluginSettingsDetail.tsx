import { useNavigate } from '@tanstack/react-router'
import {
  AlertCircle,
  FolderOpen,
  RotateCcw,
  ArrowLeft,
  ChevronRight,
  ExternalLink,
  MoreHorizontal,
  Trash2
} from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { isValidPluginSettingKey } from '@cherrystudio/plugin-sdk'
import { PluginScopeProvider } from '@cherrystudio/plugin-sdk/host'
import { getPluginI18nNamespace, type SettingsFieldSchema } from '@cherrystudio/plugin-sdk/ui'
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
import { useDataChange, useQuery, useMutation } from '@data/hooks/useDataApi'
import { ErrorBoundary } from '@renderer/components/ErrorBoundary'
import { PluginIcon } from '@renderer/components/plugins/PluginIcon'
import {
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsSelectContentClassName
} from '@renderer/components/settingsLayoutStyles'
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
import type { ComponentChange } from '@shared/data/api/schemas/mcpServers'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import type { OutputFor } from '@shared/ipc/types'
import { AbsoluteFilePathSchema } from '@shared/types/file'

import McpPermissionTable, { permissionEntryLabel } from '../mcp/McpPermissionTable'
import { usePluginCatalogCacheActions } from './usePluginCatalog'

const INITIAL_VISIBLE_SKILLS = 6
const SUBTITLE_OVERFLOW_TOLERANCE_PX = 1

function isSubtitleTruncated(
  element: Pick<HTMLElement, 'scrollHeight' | 'clientHeight' | 'scrollWidth' | 'clientWidth'>
): boolean {
  return (
    element.scrollHeight - element.clientHeight > SUBTITLE_OVERFLOW_TOLERANCE_PX ||
    element.scrollWidth - element.clientWidth > SUBTITLE_OVERFLOW_TOLERANCE_PX
  )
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
  readonly generation: number
  readonly disabled?: boolean
  readonly onEdit: (key: string, generation: number, editing: boolean) => void
  readonly onChange: (nextValue: unknown) => void
}

function PluginSchemaFieldRow({
  pluginId,
  field,
  value,
  generation,
  disabled,
  onEdit,
  onChange
}: PluginSchemaFieldRowProps) {
  const { t } = usePluginNamespaceTranslation(pluginId)
  const { t: tApp } = useTranslation()
  const resolvedValue = value !== undefined ? value : field.defaultValue
  const stringValue = typeof resolvedValue === 'string' ? resolvedValue : ''
  const textValue =
    field.type === 'number' ? (typeof resolvedValue === 'number' ? String(resolvedValue) : '') : stringValue
  const [draft, setDraft] = useState(textValue)
  const pendingTimerRef = useRef<number | null>(null)
  useLayoutEffect(() => {
    setDraft(textValue)
  }, [textValue, generation])

  useLayoutEffect(
    () => () => {
      if (pendingTimerRef.current !== null) {
        window.clearTimeout(pendingTimerRef.current)
        pendingTimerRef.current = null
        onEdit(field.key, generation, false)
      }
    },
    [field.key, generation, onEdit]
  )

  const commitText = (raw: string) => {
    if (pendingTimerRef.current !== null) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    onEdit(field.key, generation, false)
    if (field.type === 'number') {
      const trimmed = raw.trim()
      if (!trimmed) return
      const parsed = Number(trimmed)
      if (Number.isFinite(parsed) && parsed !== resolvedValue) onChange(parsed)
    } else if (raw !== stringValue) {
      onChange(raw)
    }
  }

  const scheduleCommitText = (raw: string) => {
    onEdit(field.key, generation, true)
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
    onEdit(field.key, generation, false)
    onChange(field.defaultValue)
  }

  const handlePickDirectory = async () => {
    try {
      const parsedPath = AbsoluteFilePathSchema.safeParse(draft.trim())
      const selected = await ipcApi.request(
        'file.select_folder',
        parsedPath.success ? { defaultPath: parsedPath.data } : {}
      )
      if (selected) {
        if (pendingTimerRef.current !== null) {
          window.clearTimeout(pendingTimerRef.current)
          pendingTimerRef.current = null
        }
        setDraft(selected)
        onEdit(field.key, generation, false)
        if (selected !== resolvedValue) onChange(selected)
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
    <SettingRow>
      <div className="min-w-0 flex-1">
        <SettingRowTitle>{t(field.labelKey)}</SettingRowTitle>
        {field.descriptionKey && (
          <p className="mt-0.5 text-xs leading-4 text-muted-foreground">{t(field.descriptionKey)}</p>
        )}
      </div>
      <div className="shrink-0">
        {canReset && (
          <Tooltip content={tApp('settings.plugins.resetField')} asChild>
            <Button
              disabled={disabled}
              variant="ghost"
              size="sm"
              aria-label={tApp('settings.plugins.resetField')}
              onClick={handleReset}>
              <RotateCcw className="size-3.5" />
            </Button>
          </Tooltip>
        )}
        {field.type === 'boolean' && (
          <Switch
            size="sm"
            checked={Boolean(resolvedValue)}
            disabled={disabled}
            onCheckedChange={(checked) => onChange(checked)}
          />
        )}
        {field.type === 'string' && field.inputKind === 'directory' && (
          <InputGroup className={cn('h-8 bg-transparent dark:bg-input/30', settingsControlClasses.field)}>
            <InputGroupInput
              className="font-mono text-xs"
              placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
              value={draft}
              disabled={disabled}
              onChange={(event) => scheduleCommitText(event.target.value)}
              onBlur={() => commitText(draft)}
            />
            <InputGroupAddon align="inline-end">
              <Tooltip content={tApp('settings.plugins.chooseDirectory')} asChild>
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
            disabled={disabled}
            className={cn('h-8 text-sm', isMono && 'font-mono', settingsControlClasses.field)}
            placeholder={field.placeholderKey ? t(field.placeholderKey) : undefined}
            value={draft}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'number' && (
          <Input
            disabled={disabled}
            type="number"
            className={cn('h-8 text-right text-sm tabular-nums', settingsControlClasses.compact)}
            value={draft}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.type === 'select' && (
          <Select
            disabled={disabled}
            value={typeof resolvedValue === 'string' ? resolvedValue : ''}
            onValueChange={onChange}>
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
  void snapshot.version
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
  const [showAllSkills, setShowAllSkills] = useState(false)
  const subtitleRef = useRef<HTMLParagraphElement>(null)
  const [subtitleOverflowing, setSubtitleOverflowing] = useState(false)
  const [subtitleExpanded, setSubtitleExpanded] = useState(false)
  const [settingsRevision, setSettingsRevision] = useState(0)
  const [settings, setSettings] = useState<OutputFor<'plugin.settings.get'> | null>(null)
  const currentSettings = useRef(settings)
  const [settingsReady, setSettingsReady] = useState(false)
  const settingsReadyRef = useRef(false)
  const activeSessionRef = useRef(0)
  const localEdits = useRef({ drafts: new Set<string>(), saves: 0, revision: 0 })

  // Activity retains the form but disconnects clear notifications while hidden.
  useLayoutEffect(() => {
    const session = activeSessionRef.current + 1
    activeSessionRef.current = session
    settingsReadyRef.current = false
    setSettingsReady(false)
    localEdits.current.drafts.clear()
    return () => {
      activeSessionRef.current = session + 1
      settingsReadyRef.current = false
    }
  }, [])

  const markSettingsReady = useCallback(() => {
    settingsReadyRef.current = true
    setSettingsReady(true)
  }, [])

  const updateSettings = useCallback((next: OutputFor<'plugin.settings.get'>) => {
    if (currentSettings.current?.generation !== next.generation) {
      localEdits.current = { drafts: new Set<string>(), saves: 0, revision: 0 }
    }
    currentSettings.current = next
    setSettings(next)
  }, [])

  const entry = registry.getSettingsPage(pluginId)
  const pluginIcon = registry.getPluginIcon(pluginId)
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
  const componentPlacement = entry?.contribution.componentPlacement ?? 'bottom'
  const schemaSections = entry?.contribution.schema ? groupSchemaFields(entry.contribution.schema) : []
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

  const reloadSettings = useCallback(async () => {
    const session = activeSessionRef.current
    const edits = localEdits.current
    const { revision } = edits
    const startedDuringEdit = edits.drafts.size > 0 || edits.saves > 0
    try {
      const loaded = await ipcApi.request('plugin.settings.get', { pluginId })
      if (activeSessionRef.current !== session) return
      const current = currentSettings.current
      if (!loaded || (current && loaded.generation < current.generation)) return
      const latestEdits = localEdits.current
      // A read overlapping an edit can return the pre-edit snapshot after the save settles.
      const overlapsEdit =
        edits === latestEdits ? startedDuringEdit || latestEdits.revision !== revision : latestEdits.revision > 0
      if (loaded.generation !== current?.generation || !overlapsEdit) updateSettings(loaded)
      markSettingsReady()
    } catch {
      // Preserve current values on transient read failure.
    }
  }, [pluginId, updateSettings, markSettingsReady])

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

  useIpcOn('plugin.storage_cleared', (event) => {
    if (event.pluginId !== pluginId || event.scope !== 'data') return
    if (currentSettings.current && event.generation <= currentSettings.current.generation) return
    clearPluginUiPersistCache(pluginId, 'data')
    updateSettings({ generation: event.generation, values: {} })
    markSettingsReady()
    void reloadSettings()
  })

  useEffect(() => {
    void reloadSettings()
  }, [reloadSettings])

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

  const handleSettingEdit = useCallback((key: string, generation: number, editing: boolean) => {
    if (!settingsReadyRef.current) return
    if (currentSettings.current?.generation !== generation) return
    const edits = localEdits.current
    if (editing) {
      edits.drafts.add(key)
      edits.revision++
    } else {
      edits.drafts.delete(key)
    }
  }, [])

  const handleSettingChange = async (key: string, nextValue: unknown, generation: number) => {
    if (!settingsReadyRef.current) return
    if (!isValidPluginSettingKey(key)) {
      toast.error({ title: t('common.save_failed') })
      return
    }
    const current = currentSettings.current
    if (!current || current.generation !== generation) return
    const edits = localEdits.current
    edits.saves++
    edits.revision++
    const previousValue = Object.hasOwn(current.values, key) ? current.values[key] : undefined
    updateSettings({ generation, values: { ...current.values, [key]: nextValue } })
    try {
      await ipcApi.request('plugin.settings.set', { pluginId, key, value: nextValue, generation })
      setSettingsRevision((rev) => rev + 1)
    } catch {
      const latest = currentSettings.current
      if (latest?.generation !== generation) return
      if (Object.is(latest.values[key], nextValue)) {
        const restored = { ...latest.values, [key]: previousValue }
        if (previousValue === undefined) delete restored[key]
        updateSettings({ generation, values: restored })
      }
      toast.error({ title: t('common.save_failed') })
    } finally {
      edits.saves--
    }
  }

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

  const accessPath = '/mcp-access/:source/:id' as const
  const accessParams = { source: 'builtin', id: pluginId }
  const hasBuiltinComponents = Boolean(
    catalogItem?.builtin && (catalogItem.skills.length || catalogItem.mcpServers.length)
  )
  const {
    data: access,
    refetch: refetchAccess,
    mutate: mutateAccess
  } = useQuery(accessPath, { params: accessParams, enabled: hasBuiltinComponents })
  useDataChange(hasBuiltinComponents ? accessPath : [], () => void refetchAccess())
  const { trigger: saveComponents } = useMutation('PATCH', accessPath)
  const [savingComponent, setSavingComponent] = useState(false)
  const toggleComponent = async (body: ComponentChange) => {
    setSavingComponent(true)
    try {
      await mutateAccess(await saveComponents({ params: accessParams, body }), false)
    } catch {
      toast.error({ title: t('common.save_failed') })
    } finally {
      setSavingComponent(false)
    }
  }

  const display = catalogItem?.display
  const skills = catalogItem?.skills ?? []
  const visibleSkills = showAllSkills ? skills : skills.slice(0, INITIAL_VISIBLE_SKILLS)
  const mcpServers = catalogItem?.mcpServers ?? []
  const isExternalPackage = Boolean(catalogItem && !catalogItem.builtin)
  const isBusy = clearingCache || clearingData || uninstalling
  const isEnabled = catalogItem ? catalogItem.installState === 'installed-enabled' : registry.isEnabled(pluginId)
  const componentLocked = !access || !isEnabled || savingComponent || isBusy || toggling
  const subtitleText = display?.longDescription ?? display?.shortDescription ?? description
  const customCard = CustomComponent ? (
    <section className="mt-8 px-4 first:mt-6">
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

  const lastSubtitleTextRef = useRef(subtitleText)

  useLayoutEffect(() => {
    if (!subtitleText || lastSubtitleTextRef.current === subtitleText) return
    lastSubtitleTextRef.current = subtitleText
    setSubtitleExpanded(false)
  }, [subtitleText])

  useLayoutEffect(() => {
    const element = subtitleRef.current
    if (!subtitleText || !element) {
      setSubtitleOverflowing(false)
      return
    }
    // Measure the collapsed preview because it can clip text vertically or horizontally.
    if (subtitleExpanded) return

    let cancelled = false
    const measure = () => {
      if (!cancelled) setSubtitleOverflowing(isSubtitleTruncated(element))
    }
    measure()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined
    observer?.observe(element)

    // A font change can rewrap the text without resizing the three-line box.
    const { documentElement, fonts } = element.ownerDocument
    const themeObserver = new MutationObserver(measure)
    themeObserver.observe(documentElement, { attributes: true, attributeFilter: ['style', 'class', 'lang'] })
    fonts?.addEventListener?.('loadingdone', measure)
    void fonts?.ready?.then(measure)

    return () => {
      cancelled = true
      observer?.disconnect()
      themeObserver.disconnect()
      fonts?.removeEventListener?.('loadingdone', measure)
    }
  }, [subtitleText, subtitleExpanded])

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
              onClick={() => void navigate({ to: '/app/marketplace/plugins' })}>
              <ArrowLeft className="size-4" />
            </Button>
            {display?.logoDataUrl ? (
              <img
                src={display.logoDataUrl}
                alt={display.displayName}
                className="size-9 shrink-0 rounded-lg border border-border-subtle object-contain p-1"
              />
            ) : pluginIcon ? (
              <span className="flex size-9 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border-subtle p-1">
                <PluginIcon
                  icon={pluginIcon.icon}
                  svgIcon={pluginIcon.svgIcon}
                  prefer="svgIcon"
                  size={22}
                  className="size-full object-contain"
                />
              </span>
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <h1 className="truncate text-[22px] leading-7 font-semibold tracking-tight text-foreground">{title}</h1>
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
                  <span className="truncate text-xs text-muted-foreground">
                    <span aria-hidden="true">· </span>
                    <span>{display.developerName}</span>
                  </span>
                )}
              </div>
              {subtitleText && (
                <div className="mt-1">
                  <p
                    ref={subtitleRef}
                    className={cn(
                      'text-[13px] leading-5 wrap-anywhere text-muted-foreground select-text',
                      !subtitleExpanded && 'line-clamp-3'
                    )}>
                    {subtitleText}
                  </p>
                  {(subtitleExpanded || subtitleOverflowing) && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="mt-0.5 h-6 px-0 text-xs font-normal text-muted-foreground hover:bg-transparent hover:text-foreground"
                      aria-expanded={subtitleExpanded}
                      onClick={() => setSubtitleExpanded((prev) => !prev)}>
                      {subtitleExpanded ? t('common.collapse') : t('common.expand')}
                    </Button>
                  )}
                </div>
              )}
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
                          targetSkillId && 'cursor-pointer rounded-md hover:bg-muted/40'
                        )}>
                        <div className="min-w-0 flex-1">
                          <SettingRowTitle className="truncate font-medium">{skill.name}</SettingRowTitle>
                          {skill.description && (
                            <p className="mt-0.5 line-clamp-2 text-xs leading-4 text-muted-foreground">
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
                          size="xs"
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
                if (catalogItem?.builtin && server.tools) {
                  const settings = access?.servers[server.name]
                  const locked = componentLocked || !settings?.enabled
                  return (
                    <div key={server.name} className="pb-3">
                      <SettingRow>
                        <SettingRowTitle>
                          {title} <span className="ml-2 font-mono text-xs text-muted-foreground">{server.name}</span>
                        </SettingRowTitle>
                        <Switch
                          size="sm"
                          aria-label={title + ' · ' + server.name}
                          checked={settings?.enabled ?? false}
                          disabled={componentLocked}
                          onCheckedChange={(next) =>
                            void toggleComponent({ kind: 'server', server: server.name, enabled: next })
                          }
                        />
                      </SettingRow>
                      <McpPermissionTable
                        data={server.tools.map((name) => ({
                          id: name,
                          name,
                          title: t(builtinToolLabelKey(name), { defaultValue: name })
                        }))}
                        nameLabel={t('settings.mcp.tools.availableTools')}
                        enableLabel={t('settings.mcp.tools.enable')}
                        isEnabled={(tool) => settings?.toolSettings[tool.id]?.enabled !== false}
                        disabled={locked}
                        onToggleEnabled={(tool, next) =>
                          void toggleComponent({
                            kind: 'tool',
                            server: server.name,
                            name: tool.id,
                            field: 'enabled',
                            value: next
                          })
                        }
                        renderAutoApprove={(entry) => {
                          const { id, name } = entry
                          return (
                            <Switch
                              size="xs"
                              aria-label={
                                t('settings.mcp.tools.autoApprove.label') + ': ' + permissionEntryLabel(entry)
                              }
                              checked={settings?.toolSettings[name]?.autoApprove === true}
                              disabled={locked || settings?.toolSettings[id]?.enabled === false}
                              onCheckedChange={(next) =>
                                void toggleComponent({
                                  kind: 'tool',
                                  server: server.name,
                                  name,
                                  field: 'autoApprove',
                                  value: next
                                })
                              }
                            />
                          )
                        }}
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

          {settings &&
            schemaSections.map((section) => (
              <SettingGroup
                key={section.sectionKey || '__default'}
                variant="plain"
                className="mt-8 border-t-0 px-4 pt-0 first:mt-6">
                {section.sectionKey && <SettingTitle>{tPlugin(section.sectionKey)}</SettingTitle>}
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
