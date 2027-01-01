import { useNavigate } from '@tanstack/react-router'
import { FolderOpen, RotateCcw, ArrowLeft, ChevronRight, ExternalLink, MoreHorizontal, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { type SettingsFieldSchema, type SettingsHostEntry, isValidPluginSettingKey } from '@cherrystudio/plugin-sdk'
import {
  Alert,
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
  SegmentedControl,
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
  settingsControlClasses,
  settingsFlatDividerClassName,
  settingsFlatGroupClassName,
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
import { PluginScopeProvider } from '@renderer/hooks/plugins/pluginScope'
import { usePluginAccess } from '@renderer/hooks/usePluginAccess'
import { getBuiltinToolLabelKey } from '@renderer/i18n/label'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import {
  clearPluginUiCaches,
  uiPluginRegistry,
  usePluginNamespaceTranslation,
  type UiPluginRegistry,
  useUiPluginRegistrySnapshot
} from '@renderer/services/plugins/uiPluginRegistry'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import {
  getPluginDescription,
  getPluginDisplayName,
  getPluginMcpDisplayName,
  getPluginSettingsIcon,
  isSwitchedOnFirst
} from '@renderer/utils/pluginDisplay'
import { getPluginI18nNamespace } from '@renderer/utils/pluginUi'
import { cn } from '@renderer/utils/style'
import type { ComponentChange } from '@shared/data/types/mcpServer'
import type { PluginCatalogItem } from '@shared/ipc/schemas/plugin'
import type { OutputFor } from '@shared/ipc/types'
import { AbsoluteFilePathSchema } from '@shared/types/file'
import { permissionsTopic } from '@shared/utils/pluginSurfaces'

import McpPermissionTable from '../mcp/McpPermissionTable'
import {
  OfficialPluginPermissionsSection,
  OfficialPluginUpdateButton,
  OfficialPluginUpdateNotice
} from './OfficialPluginSettings'
import { PluginOffNotice } from './PluginOffNotice'
import { PluginHostRow, PluginSettingLabel, PluginSlider } from './PluginSettingControls'
import { PluginTopicRows } from './PluginTopicRows'
import { usePluginCatalogCacheActions } from './usePluginCatalog'
import { usePluginTopicUpdates } from './usePluginTopicValues'

const detailGroupClassName = cn(settingsFlatGroupClassName, 'first:mt-6')

type SettingsEntry = SettingsFieldSchema | SettingsHostEntry

interface SchemaSection {
  readonly sectionKey: string
  readonly fields: readonly SettingsEntry[]
}

function groupSchemaFields(schema: readonly SettingsEntry[]): readonly SchemaSection[] {
  const sections: { sectionKey: string; fields: SettingsEntry[] }[] = []
  const byKey = new Map<string, { sectionKey: string; fields: SettingsEntry[] }>()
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
      <PluginSettingLabel pluginId={pluginId} entry={field} />
      <div className="ml-auto flex max-w-full items-center justify-end gap-2">
        {canReset && (
          <Tooltip content={tApp('settings.plugins.resetField')} asChild>
            <Button
              disabled={disabled}
              variant="ghost"
              size="icon-sm"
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
        {field.control?.kind === 'slider' && (
          <PluginSlider
            control={field.control}
            label={t(field.labelKey)}
            value={typeof resolvedValue === 'number' ? resolvedValue : Number(field.defaultValue)}
            disabled={disabled}
            onChange={onChange}
          />
        )}
        {field.type === 'number' && !field.control && (
          <Input
            disabled={disabled}
            type="number"
            className={cn('h-8 text-right text-sm tabular-nums', settingsControlClasses.compact)}
            value={draft}
            onChange={(event) => scheduleCommitText(event.target.value)}
            onBlur={() => commitText(draft)}
          />
        )}
        {field.control?.kind === 'segmented' && (
          <SegmentedControl
            size="sm"
            aria-label={t(field.labelKey)}
            disabled={disabled}
            value={stringValue}
            onValueChange={onChange}
            options={(field.options ?? []).map((option) => ({ value: option.value, label: t(option.labelKey) }))}
          />
        )}
        {field.type === 'select' && !field.control && (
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
  /** The open page of a plugin with topics. Omit it for the plugin's own page. */
  readonly topicId?: string
  readonly registry?: UiPluginRegistry
}

export function PluginSettingsDetail(props: PluginSettingsDetailProps) {
  return <PluginSettingsDetailContent key={props.pluginId} {...props} />
}

function PluginSettingsDetailContent({ pluginId, topicId, registry = uiPluginRegistry }: PluginSettingsDetailProps) {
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

  const isEnabled = catalogItem ? catalogItem.installState === 'installed-enabled' : registry.isEnabled(pluginId)
  const switchOnFirst = isSwitchedOnFirst(pluginId)
  const entry = switchOnFirst && !isEnabled ? undefined : registry.getSettingsPage(pluginId)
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
  const topics = entry?.contribution.topics
  const topic = topics?.find(({ id }) => id === topicId)
  // Local packages have no server, so there is no start to wait for.
  const hasServer = Boolean(catalogItem?.builtin || catalogItem?.official)
  const isStarting =
    !registry.isEnabled(pluginId) &&
    (loading ||
      (isEnabled &&
        hasServer &&
        !registry.lacksUi(pluginId) &&
        catalogItem?.runtimeState !== 'faulted' &&
        catalogItem?.runtimeState !== 'disposed'))
  // An update or a changed permission restarts the plugin. Its dialog and focus must outlive that.
  const onPermissions =
    topicId === permissionsTopic &&
    (topics ? entry?.contribution.permissionsPage !== false : Boolean(isStarting && catalogItem))
  const onTopicPage = topic !== undefined || onPermissions
  const onPluginPage = topicId === undefined
  // Without topics, the plugin's page also shows its package.
  const showsPackage = !topics || onPermissions
  const schemaSections = groupSchemaFields(
    onPermissions ? [] : (entry?.contribution.schema?.filter((field) => field.topic === topic?.id) ?? [])
  )
  const hasContent = Boolean(entry || catalogItem)
  const notFound = !loading && !hasContent

  const catalogRequest = useRef<symbol | undefined>(undefined)
  const reloadCatalogItem = useCallback(async () => {
    const request = Symbol()
    catalogRequest.current = request
    try {
      const item = await ipcApi.request('plugin.get', { pluginId })
      if (request !== catalogRequest.current) return undefined
      const nextItem = item ?? null
      setCatalogItem(nextItem)
      syncCachedPlugin(pluginId, nextItem)
      return nextItem
    } catch {
      // Preserve current catalog item on transient read failure.
      return undefined
    } finally {
      if (request === catalogRequest.current) setLoading(false)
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
    const cachedMatch = getCachedPluginRef.current(pluginId)
    setCatalogItem(cachedMatch)
    setLoading(cachedMatch === null)
    void reloadCatalogItem()
    return () => {
      catalogRequest.current = undefined
    }
  }, [pluginId, reloadCatalogItem])

  useIpcOn('plugin.storage_cleared', (event) => {
    if (event.pluginId !== pluginId || event.scope !== 'data') return
    if (currentSettings.current && event.generation <= currentSettings.current.generation) return
    clearPluginUiCaches(pluginId, 'data', registry, event.cacheEpoch, {
      broadcast: false,
      clearToken:
        event.bootId !== undefined || event.cacheEpoch !== undefined
          ? { bootId: event.bootId, cacheEpoch: event.cacheEpoch }
          : undefined
    })
    updateSettings({ generation: event.generation, values: {} })
    markSettingsReady()
    void reloadSettings()
  })

  useEffect(() => {
    void reloadSettings()
  }, [reloadSettings])

  useIpcOn('plugin.state_changed', (summary) => {
    if (summary.id !== pluginId) return
    if (summary.installState === 'uninstalled') {
      setLoading(false)
      catalogRequest.current = undefined
      setCatalogItem(null)
      syncCachedPlugin(pluginId, null)
      return
    }
    const current = catalogItemRef.current
    if (!current) setUninstallDialog(null)
    setCatalogItem((prev) => (prev ? { ...prev, ...summary } : prev))
    patchCachedPlugin(pluginId, summary)
    if (current?.official && summary.version !== current.version) void reloadSettings()
    if (!current || current.official || summary.version !== current.version) {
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
      const clearToken = await ipcApi.request('plugin.clear_cache', { pluginId })
      clearPluginUiCaches(pluginId, 'cache', registry, clearToken?.cacheEpoch, {
        broadcast: false,
        clearToken: clearToken ? { bootId: clearToken.bootId, cacheEpoch: clearToken.cacheEpoch } : undefined
      })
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
      const clearToken = await ipcApi.request('plugin.clear_data', { pluginId })
      clearPluginUiCaches(pluginId, 'data', registry, clearToken?.cacheEpoch, {
        broadcast: false,
        clearToken: clearToken ? { bootId: clearToken.bootId, cacheEpoch: clearToken.cacheEpoch } : undefined
      })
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
      const clearToken = await ipcApi.request(
        'plugin.uninstall',
        uninstallDialog === 'cleanup' ? { pluginId, cleanupOnly: true } : { pluginId }
      )
      clearPluginUiCaches(pluginId, 'cache', registry, clearToken?.cacheEpoch, {
        broadcast: false,
        clearToken: clearToken ? { bootId: clearToken.bootId, cacheEpoch: clearToken.cacheEpoch } : undefined
      })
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

  usePluginTopicUpdates(pluginId, settingsRevision)

  const headingRef = useRef<HTMLHeadingElement>(null)
  const shownTopic = useRef(topicId)
  useEffect(() => {
    if (shownTopic.current === topicId) return
    shownTopic.current = topicId
    // The row or menu item that opened this page may be gone and would leave the keyboard without a position.
    if (document.activeElement === document.body) headingRef.current?.focus()
  }, [topicId])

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
  const topicUnavailable = !onPluginPage && !onTopicPage
  const leaveTopic = topicUnavailable && !isStarting
  useEffect(() => {
    if (leaveTopic) void navigate({ to: '/app/marketplace/plugins/$pluginId', params: { pluginId }, replace: true })
  }, [leaveTopic, navigate, pluginId])
  const componentLocked = !access || !isEnabled || savingComponent || isBusy || toggling
  const pluginIcon = catalogItem ? getPluginSettingsIcon(catalogItem).icon : undefined
  const catalogDescription = catalogItem ? getPluginDescription(catalogItem, t) : undefined
  const subtitleText = switchOnFirst ? undefined : (display?.longDescription ?? (description || catalogDescription))
  const TopicPanel = topic?.component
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

  const hostAccess = catalogItem?.official && (
    <OfficialPluginPermissionsSection
      key={`permissions-${pluginId}`}
      pluginId={pluginId}
      version={catalogItem.version}
      official={catalogItem.official}
      reload={reloadCatalogItem}
      defaultOpen={onPermissions}
      className={detailGroupClassName}
    />
  )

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

  if (topicUnavailable) {
    return (
      <SettingsContentColumn width="wide">
        <p role="status" className="px-4 text-sm text-muted-foreground">
          {t('common.loading')}
        </p>
      </SettingsContentColumn>
    )
  }

  return (
    <SettingsContentColumn
      key={topicId}
      width="wide"
      contentProps={{ className: '@lg/settings:px-2 @lg/settings:py-4 @2xl/settings:px-2 @2xl/settings:py-4' }}>
      {onTopicPage ? (
        <div className="px-4">
          <h1
            ref={headingRef}
            tabIndex={-1}
            className="mb-3 flex min-h-8 items-center text-xl leading-7 font-semibold tracking-tight wrap-anywhere text-foreground focus:outline-hidden">
            {topic ? tPlugin(topic.titleKey) : t('settings.plugins.permissions')}
          </h1>
          <SettingDivider className={cn(settingsFlatDividerClassName, 'my-0')} />
        </div>
      ) : (
        <div className="px-4">
          <div className="mb-3 flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
            <div className="flex min-w-56 flex-1 items-start gap-2.5">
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
                  <h1
                    ref={headingRef}
                    tabIndex={-1}
                    className="text-xl leading-7 font-semibold tracking-tight wrap-anywhere text-foreground focus:outline-hidden">
                    {title}
                  </h1>
                  {isExternalPackage && catalogItem?.version && catalogItem.version !== '0.0.0' && (
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">v{catalogItem.version}</span>
                  )}
                  {catalogItem?.builtin && (
                    <Badge
                      variant="secondary"
                      className="shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                      {t('settings.plugins.builtinBadge')}
                    </Badge>
                  )}
                  {topics && catalogItem?.official && (
                    <Badge
                      variant="secondary"
                      className="shrink-0 border-0 bg-secondary px-1.5 py-px text-xs font-normal text-muted-foreground">
                      {t('extensions.install.official.title')}
                    </Badge>
                  )}
                  {isExternalPackage && !topics && display?.developerName && (
                    <span className="text-xs wrap-anywhere text-muted-foreground">
                      <span aria-hidden="true">· </span>
                      <span>{display.developerName}</span>
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-2">
              {catalogItem?.official && (
                <OfficialPluginUpdateButton
                  key={pluginId}
                  pluginId={pluginId}
                  displayName={title}
                  official={catalogItem.official}
                  disabled={isBusy}
                  reload={reloadCatalogItem}
                />
              )}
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
      )}

      {notFound ? (
        <EmptyState compact title={t('settings.plugins.notFound')} className="py-16" />
      ) : (
        <div>
          {onPluginPage && catalogItem?.official ? (
            <OfficialPluginUpdateNotice
              key={`update-${pluginId}`}
              pluginId={pluginId}
              version={catalogItem.version}
              official={catalogItem.official}
              faulted={catalogItem.runtimeState === 'faulted'}
              lastError={catalogItem.lastError}
              reload={reloadCatalogItem}
            />
          ) : (
            onPluginPage &&
            catalogItem?.runtimeState === 'faulted' &&
            catalogItem.lastError && (
              <div className="mt-4 px-4">
                <Alert type="error" showIcon description={<span className="break-all">{catalogItem.lastError}</span>} />
              </div>
            )
          )}

          {onPermissions && hostAccess}

          {switchOnFirst && catalogItem && !isEnabled && (
            <PluginOffNotice
              icon={pluginIcon}
              name={title}
              description={catalogDescription}
              disabled={toggling}
              onTurnOn={() => void handleToggleEnabled(true)}
            />
          )}

          {onPluginPage && componentPlacement === 'top' && customCard}

          {TopicPanel && (
            <div className="px-4 pt-6">
              <ErrorBoundary>
                <PluginScopeProvider pluginId={pluginId}>
                  <TopicPanel pluginId={pluginId} enabled={isEnabled} settingsRevision={settingsRevision} />
                </PluginScopeProvider>
              </ErrorBoundary>
            </div>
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
                {section.fields.map((field, index) => (
                  <div key={'key' in field ? `field:${field.key}` : `host:${index}`}>
                    {'key' in field ? (
                      <PluginSchemaFieldRow
                        pluginId={pluginId}
                        field={field}
                        value={Object.hasOwn(settings.values, field.key) ? settings.values[field.key] : undefined}
                        generation={settings.generation}
                        disabled={!settingsReady}
                        onEdit={handleSettingEdit}
                        onChange={(nextValue) => void handleSettingChange(field.key, nextValue, settings.generation)}
                      />
                    ) : (
                      <PluginHostRow pluginId={pluginId} entry={field} />
                    )}
                    <SettingDivider className={settingsFlatDividerClassName} />
                  </div>
                ))}
              </SettingGroup>
            ))}

          {onPluginPage && componentPlacement === 'bottom' && customCard}

          {onPluginPage && display?.starterPrompts && display.starterPrompts.length > 0 && (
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

          {showsPackage && skills.length > 0 && (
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
                          <SettingRowTitle className="font-medium wrap-anywhere">{skill.name}</SettingRowTitle>
                          {skill.description && (
                            <p className="mt-0.5 text-xs leading-4 wrap-anywhere text-muted-foreground">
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

          {catalogItem && showsPackage && mcpServers.length > 0 && (
            <SettingGroup variant="plain" className={detailGroupClassName}>
              <SettingTitle>{t('settings.plugins.mcpServersSection', { count: mcpServers.length })}</SettingTitle>
              <SettingDivider className={settingsFlatDividerClassName} />
              {mcpServers.map((server) => {
                if (catalogItem.builtin && server.tools) {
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
                        data={server.tools.map((name) => {
                          const labelKey = getBuiltinToolLabelKey(name)
                          return { id: name, name, title: labelKey ? t(labelKey, { defaultValue: name }) : name }
                        })}
                        nameLabel={t('settings.mcp.tools.availableTools')}
                        enableLabel={t('settings.mcp.tools.enable')}
                        getSettings={({ name }) => ({
                          enabled: settings.toolSettings[name]?.enabled !== false,
                          alwaysAsk: settings.toolSettings[name]?.alwaysAsk,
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
                        <SettingRowTitle className="font-medium wrap-anywhere">
                          {getPluginMcpDisplayName(catalogItem, server, t)}
                        </SettingRowTitle>
                        <p className="mt-0.5 font-mono text-xs leading-4 wrap-anywhere text-muted-foreground">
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

          {!topics && !onPermissions && hostAccess}

          {showsPackage && infoRows.length > 0 && (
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

          {entry && topics && onPluginPage && (
            <PluginTopicRows
              pluginId={pluginId}
              generation={registry.getBarrier(pluginId).generation}
              settings={entry.contribution}
              official={catalogItem?.official}
            />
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
