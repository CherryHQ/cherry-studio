import { Icon } from '@iconify/react'
import { useNavigate } from '@tanstack/react-router'
import {
  ArrowBigUp,
  ChevronDown,
  Download,
  Ellipsis,
  ArrowUpRight,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Github,
  Globe,
  Loader2,
  Plus,
  RefreshCw,
  Settings2,
  Terminal,
  Trash2,
  TriangleAlert
} from 'lucide-react'
import type { FC, ReactNode } from 'react'
import { Fragment, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  Badge,
  Button,
  ConfirmDialog,
  DescriptionSwitch,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Field,
  FieldDescription,
  FieldLabel,
  HelpTooltip,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  Tooltip
} from '@cherrystudio/ui'
import { usePreference } from '@data/hooks/usePreference'
import { loggerService } from '@logger'
import babeldocIcon from '@renderer/assets/images/dependencies/babeldoc.png'
import {
  BinaryInstallErrorDialog,
  BinaryInstallFailureRow,
  BinaryInstallingHint,
  type BinaryOperationError
} from '@renderer/components/BinaryInstallErrorDialog'
import { ErrorDetailAction } from '@renderer/components/ErrorDetailAction'
import { ErrorNotice } from '@renderer/components/ErrorNotice'
import { OverflowTitle } from '@renderer/components/OverflowTitle'
import { settingsFlatDividerClassName, settingsFlatGroupClassName } from '@renderer/components/settingsLayoutStyles'
import { SettingDivider, SettingGroup, SettingRow, SettingsPageHeader } from '@renderer/components/SettingsPrimitives'
import { ipcApi, useIpcOn } from '@renderer/ipc'
import { toast } from '@renderer/services/toast'
import { openExternalWebsite } from '@renderer/services/website'
import { interpretBinarySnapshot } from '@renderer/utils/binarySnapshot'
import { formatFileSize } from '@renderer/utils/file'
import { cn } from '@renderer/utils/style'
import type { BinaryInstallSettings, CustomToolDefinition } from '@shared/data/preference/preferenceTypes'
import {
  BABELDOC_MINIMUM_VERSION,
  BABELDOC_TOOL_NAME,
  BINARY_INSTALL_PREFERENCE_KEY,
  type BinaryToolPreset,
  isRuntimeDependency,
  PRESETS_BINARY_TOOLS,
  validateBinaryToolDefinition
} from '@shared/data/presets/binaryTools'
import { CODE_CLI_TOOL_PRESETS } from '@shared/data/presets/codeCliTools'
import type {
  BinaryApplication,
  BinaryAvailability,
  BinaryOperation,
  BinaryRemoveResult,
  BinaryToolInstalledSizes,
  BinaryToolSnapshot
} from '@shared/types/binary'

import {
  GITHUB_MIRROR_PRESETS,
  type InstallSettingPreset,
  NPM_REGISTRY_PRESETS,
  PIP_INDEX_PRESETS
} from './binaryInstallPresets'

const logger = loggerService.withContext('EnvironmentDependencies')

type CleanupBlockedResult = Extract<BinaryRemoveResult, { status: 'cleanup_blocked' }>

// A first install asks for the exact version rather than letting main resolve
// `latest`: that resolves against whichever PyPI mirror answers, and a lagging
// one hands back a build Cherry's BabelDOC progress parser predates — which the
// next availability check flags as outdated, costing a second full download.
// Explicit updates still target latest.
const FRESH_INSTALL_VERSIONS: Record<string, string> = { [BABELDOC_TOOL_NAME]: BABELDOC_MINIMUM_VERSION }

// Tools whose brand mark isn't in an icon font (iconify) ship a bundled image instead, keyed by
// preset name. Lives here rather than on the shared preset, which must not import renderer assets.
const TOOL_IMAGE_ICONS: Record<string, string> = {
  'babeldoc-stream': babeldocIcon
}

type ToolSource = BinaryAvailability['source']
type DependencyLayout = 'list' | 'grid'

const ToolIcon: FC<{ layout: DependencyLayout; available: boolean; tool?: BinaryToolPreset }> = ({
  layout,
  available,
  tool
}) => {
  const listLayout = layout === 'list'
  const imageSrc = !listLayout && tool ? TOOL_IMAGE_ICONS[tool.name] : undefined
  let icon: ReactNode
  if (imageSrc) {
    icon = <img src={imageSrc} alt="" className="size-5 rounded-[5px]" />
  } else if (tool?.icon) {
    icon = <Icon icon={tool.icon} className="size-5" />
  } else {
    const FallbackIcon = tool?.name === BABELDOC_TOOL_NAME ? FileText : Terminal
    icon = <FallbackIcon className="size-5" />
  }

  return (
    <div
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center justify-center',
        listLayout ? 'size-8 rounded-lg' : 'size-10 rounded-xl',
        !listLayout && available ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground'
      )}>
      {icon}
    </div>
  )
}

// Code CLIs are installed through BinaryManager too, but have their own
// management surface (the Code CLI page) — keep them out of this inventory.
const CODE_CLI_BINARIES = new Set(CODE_CLI_TOOL_PRESETS.map((preset) => preset.executable))

interface EnvironmentDependenciesProps {
  mini?: boolean
  layout?: DependencyLayout
  headerMode?: 'page' | 'toolbar-only'
}

const EnvironmentDependencies: FC<EnvironmentDependenciesProps> = ({
  mini = false,
  layout = 'list',
  headerMode = 'page'
}) => {
  const [snapshots, setSnapshots] = useState<Record<string, BinaryToolSnapshot>>({})
  const [installedSizes, setInstalledSizes] = useState<BinaryToolInstalledSizes>({})
  const [sizeSnapshotGeneration, setSizeSnapshotGeneration] = useState(-1)
  const [resolutionsReady, setResolutionsReady] = useState(false)
  const [latestVersions, setLatestVersions] = useState<Record<string, string> | null>(null)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [showAddDialog, setShowAddDialog] = useState(false)
  const [showInstallSettings, setShowInstallSettings] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<{ name: string; runtime: boolean; custom: boolean } | null>(null)
  const [installError, setInstallError] = useState<BinaryOperationError | null>(null)
  // A custom tool whose backend cleanup was blocked: preserve the typed result so
  // the second confirmation can explain why cleanup stopped before offering the
  // explicitly destructive definition-only escape hatch.
  const [definitionFallback, setDefinitionFallback] = useState<{
    name: string
    result: CleanupBlockedResult
  } | null>(null)
  // Retain the last target so the confirm dialog keeps its message during the close animation.
  const deleteTargetRef = useRef<{ name: string; runtime: boolean; custom: boolean }>({
    name: '',
    runtime: false,
    custom: false
  })
  if (deleteTarget) deleteTargetRef.current = deleteTarget
  const { t } = useTranslation()
  const navigate = useNavigate()
  const mountedRef = useRef(true)
  const resolutionRequestIdRef = useRef(0)
  const latestRequestIdRef = useRef(0)
  const sizeGenerationRef = useRef(0)
  const listLayout = layout === 'list'

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refreshState = useCallback(async (propagateError = false): Promise<boolean> => {
    const requestId = ++resolutionRequestIdRef.current
    const sizeGeneration = ++sizeGenerationRef.current
    setInstalledSizes({})
    try {
      const nextSnapshots = await ipcApi.request(
        'binary.get_tool_snapshots',
        PRESETS_BINARY_TOOLS.map((tool) => tool.name)
      )
      if (!mountedRef.current || requestId !== resolutionRequestIdRef.current) return false
      setSnapshots(nextSnapshots)
      setResolutionsReady(true)
      setSizeSnapshotGeneration(sizeGeneration)
      const queryFailure = Object.values(nextSnapshots).find(
        (snapshot) => snapshot.application?.status === 'unknown' && snapshot.application.reason === 'query_failed'
      )?.application
      if (propagateError && queryFailure?.status === 'unknown') {
        throw new Error(queryFailure.message ?? queryFailure.reason)
      }
      return true
    } catch (error) {
      logger.error('Failed to refresh binary state', error as Error)
      if (propagateError) throw error
      return false
    }
  }, [])

  const fetchLatestVersions = useCallback(
    async (force = false): Promise<Record<string, string> | null> => {
      const requestId = ++latestRequestIdRef.current
      setCheckingUpdates(true)
      let operation = 'binary.get_latest_versions'
      try {
        const [versionsResult, stateResult] = await Promise.allSettled([
          ipcApi.request('binary.get_latest_versions', force),
          force ? refreshState(true) : Promise.resolve(true)
        ])
        if (versionsResult.status === 'rejected') throw versionsResult.reason
        operation = 'binary.get_tool_snapshots'
        if (stateResult.status === 'rejected') throw stateResult.reason
        if (mountedRef.current && requestId === latestRequestIdRef.current) {
          setLatestVersions(versionsResult.value)
          // Only the manual refresh (force) gets a toast — the background check on
          // mount must stay silent.
          if (force && stateResult.value) toast.success(t('settings.dependencies.updateCheckSuccess'))
        }
        return versionsResult.value
      } catch (error) {
        logger.error('Failed to fetch latest versions', error as Error)
        if (force && mountedRef.current && requestId === latestRequestIdRef.current) {
          toast.error({
            title: t('settings.dependencies.updateCheckFailed'),
            cause: error,
            data: { source: 'settings.dependencies', operation }
          })
        }
        return null
      } finally {
        if (mountedRef.current && requestId === latestRequestIdRef.current) setCheckingUpdates(false)
      }
    },
    [refreshState, t]
  )

  useEffect(() => {
    void refreshState()
  }, [refreshState])

  useEffect(() => {
    // Update-version data is only rendered in the full view; mini mode (mounted
    // by McpServersList) skips the fetch to avoid hitting rate-limited registries.
    if (mini) return
    void fetchLatestVersions(false)
  }, [fetchLatestVersions, mini])

  useIpcOn('binary.availability_changed', () => {
    latestRequestIdRef.current++
    setLatestVersions(null)
    setCheckingUpdates(false)
    void refreshState()
  })

  // Custom tools are exactly the snapshots that carry a user-added definition.
  // Runtime dependencies mise auto-installs do not appear here unless the user
  // added them as a custom tool — availability alone never mints a card.
  const inventorySnapshots = useMemo(
    () => Object.values(snapshots).filter((snapshot) => !CODE_CLI_BINARIES.has(snapshot.name) && !!snapshot.definition),
    [snapshots]
  )
  // Operation status is part of each snapshot, so a window mounted mid-mutation
  // renders the same state as the window that initiated it. Install/update are
  // name-only: main resolves the fixed/custom recipe and never persists a recipe
  // the renderer supplied. Card-level failures surface through the operation
  // state (BinaryInstallFailureRow), not a dialog.
  const installTool = async (name: string, targetVersion?: string): Promise<void> => {
    try {
      await ipcApi.request('binary.install_tool', { name, ...(targetVersion ? { targetVersion } : {}) })
    } catch (error) {
      logger.error('Failed to install tool', error as Error)
    } finally {
      await refreshState()
    }
  }

  const handleAddCustomTool = async (tool: CustomToolDefinition): Promise<boolean> => {
    try {
      validateBinaryToolDefinition(tool)
    } catch {
      toast.error(t('settings.dependencies.invalidTool'))
      return false
    }

    const allNames = [
      ...PRESETS_BINARY_TOOLS.map((p) => p.name),
      ...inventorySnapshots.map((snapshot) => snapshot.name),
      ...CODE_CLI_BINARIES
    ]
    if (allNames.includes(tool.name)) {
      toast.error(t('settings.dependencies.duplicateName'))
      return false
    }

    try {
      // Custom Add is the only route that carries an arbitrary recipe. Main persists
      // the definition before any backend work and authoritatively rejects fixed-name
      // and recipe collisions, so the recipe is sent exactly as entered — no
      // discovered-runtime version pin is grafted on.
      await ipcApi.request('binary.add_custom_tool', tool)
      return true
    } catch (error) {
      // Install failures resolve onto the card; a rejection means nothing was added.
      logger.error('Failed to add custom tool', error as Error)
      throw error
    } finally {
      await refreshState()
    }
  }

  // BinaryManager cleans the physical binary from the backend and, for a custom
  // tool, drops its durable definition. A fail-closed cleanup_blocked removes
  // nothing: a custom tool can still drop just its definition after an explicit
  // second confirmation; a fixed tool has none, so its block is only an error.
  const handleRemoveTool = async (target: { name: string; custom: boolean }) => {
    try {
      const result = await ipcApi.request('binary.remove_tool', { name: target.name })
      if (result.status === 'cleanup_blocked') {
        if (target.custom) {
          setDefinitionFallback({ name: target.name, result })
        } else {
          setInstallError({
            name: target.name,
            message: result.message ?? t('common.delete_failed'),
            action: 'remove'
          })
        }
        return
      }
    } catch (error) {
      logger.error('Failed to remove tool', error as Error)
      toast.error({
        title: t('settings.dependencies.removeError'),
        cause: error,
        data: { source: 'settings.dependencies', operation: 'binary.remove_tool', recordId: target.name }
      })
    } finally {
      setDeleteTarget(null)
      await refreshState()
    }
  }

  // Second stage: drop only the custom definition (the backend stays as-is).
  const handleRemoveDefinition = async (name: string) => {
    try {
      await ipcApi.request('binary.remove_tool', { name, definitionOnly: true })
    } catch (error) {
      logger.error('Failed to remove tool definition', error as Error)
      toast.error({
        title: t('settings.dependencies.removeError'),
        cause: error,
        data: { source: 'settings.dependencies', operation: 'binary.remove_tool_definition', recordId: name }
      })
    } finally {
      setDefinitionFallback(null)
      await refreshState()
    }
  }

  const openToolDir = (binaryPath: string) => {
    const separator = Math.max(binaryPath.lastIndexOf('/'), binaryPath.lastIndexOf('\\'))
    void ipcApi.request('system.shell.open_path', separator > 0 ? binaryPath.slice(0, separator) : binaryPath)
  }

  // Code CLIs stay on their dedicated page.
  const extraTools = useMemo(
    () => inventorySnapshots.filter((snapshot) => !PRESETS_BINARY_TOOLS.some((tool) => tool.name === snapshot.name)),
    [inventorySnapshots]
  )
  useEffect(() => {
    if (mini || sizeSnapshotGeneration !== sizeGenerationRef.current) return
    let active = true
    const generation = sizeSnapshotGeneration
    const names = [
      ...new Set([...PRESETS_BINARY_TOOLS.map((tool) => tool.name), ...extraTools.map((tool) => tool.name)])
    ]
    void ipcApi.request('binary.get_tool_installed_sizes', names).then(
      (sizes) => {
        if (active && mountedRef.current && generation === sizeGenerationRef.current) setInstalledSizes(sizes)
      },
      () => undefined
    )
    return () => {
      active = false
    }
  }, [extraTools, mini, sizeSnapshotGeneration])

  if (mini) {
    if (!resolutionsReady) {
      return null
    }

    const uvAvailable = !!snapshots.uv && snapshots.uv.availability.source !== 'none'
    const bunAvailable = !!snapshots.bun && snapshots.bun.availability.source !== 'none'
    if (uvAvailable && bunAvailable) {
      return null
    }

    return (
      <Button
        className="nodrag h-8 rounded-lg px-2 text-destructive shadow-none hover:text-destructive"
        variant="ghost"
        aria-label={t('settings.dependencies.title')}
        title={t('settings.dependencies.title')}
        onClick={() => navigate({ to: '/settings/dependencies' })}>
        <TriangleAlert size={14} />
      </Button>
    )
  }

  const tools = [
    ...PRESETS_BINARY_TOOLS.map((tool) => ({ name: tool.name, tool, snapshot: snapshots[tool.name] })),
    ...extraTools.map((snapshot) => ({ name: snapshot.name, tool: undefined, snapshot }))
  ].map((entry) => {
    const latestVersion = latestVersions?.[entry.name]
    return { ...entry, latestVersion, view: interpretBinarySnapshot(entry.snapshot, { latest: latestVersion }) }
  })
  const orderedTools = listLayout
    ? tools.toSorted((left, right) => Number(right.view.installed) - Number(left.view.installed))
    : tools

  const headerActions = (
    <>
      <DependencyIconAction
        layout={layout}
        label={t('settings.dependencies.checkUpdates')}
        onClick={() => void fetchLatestVersions(true)}
        disabled={checkingUpdates}>
        {checkingUpdates ? <Loader2 className="size-3 motion-safe:animate-spin" /> : <RefreshCw className="size-3" />}
      </DependencyIconAction>
      <DependencyIconAction
        layout={layout}
        label={t('settings.dependencies.installSettings.title')}
        onClick={() => setShowInstallSettings(true)}>
        <Settings2 className="size-3" />
      </DependencyIconAction>
      <Button className={listLayout ? 'min-h-8' : undefined} onClick={() => setShowAddDialog(true)}>
        <Plus size={16} />
        {t('settings.dependencies.addTool')}
      </Button>
    </>
  )

  return (
    <div className="min-w-0">
      {headerMode === 'toolbar-only' ? (
        <div className="mb-3 flex flex-wrap items-center justify-end gap-1.5 px-4">{headerActions}</div>
      ) : (
        <SettingsPageHeader
          title={t('settings.dependencies.title')}
          description={listLayout ? undefined : t('settings.dependencies.description')}
          help={listLayout ? t('settings.dependencies.description') : undefined}
          actionLayout={listLayout ? 'toolbar' : undefined}
          action={headerActions}
        />
      )}
      <SettingGroup
        role="list"
        variant="plain"
        className={
          listLayout
            ? cn(settingsFlatGroupClassName, 'mt-0')
            : 'mt-0 grid grid-cols-1 gap-3 border-0 p-0 sm:grid-cols-2'
        }>
        {listLayout && <SettingDivider aria-hidden="true" className={cn(settingsFlatDividerClassName, 'my-0')} />}
        {orderedTools.map(({ tool, snapshot, latestVersion, view }) => {
          if (tool) {
            return (
              <BinaryToolPresetCard
                key={tool.name}
                layout={layout}
                tool={tool}
                source={view.source}
                applicationStatus={view.applicationStatus}
                systemPath={view.systemPath}
                installedVersion={view.installedVersion}
                latestVersion={view.hasUpdate ? latestVersion : undefined}
                sizeBytes={installedSizes[tool.name]}
                operation={snapshot?.operation}
                onShowError={(message) =>
                  setInstallError({
                    name: tool.name,
                    message,
                    action: snapshot?.operation?.status === 'failed' ? snapshot.operation.action : 'install'
                  })
                }
                // Retry carries the failed operation's target so it can reattempt an update.
                onInstall={() =>
                  installTool(
                    tool.name,
                    snapshot?.operation?.status === 'failed'
                      ? snapshot.operation.targetVersion
                      : FRESH_INSTALL_VERSIONS[tool.name]
                  )
                }
                onUpdate={() => installTool(tool.name, latestVersion ?? 'latest')}
                onOpenPath={() => view.resolvedPath && openToolDir(view.resolvedPath)}
                onRemove={() => setDeleteTarget({ name: tool.name, runtime: false, custom: false })}
              />
            )
          }

          // Every inventory card carries a custom definition, so its recipe is
          // authoritative — availability never supplies the displayed spec.
          const toolSpec = snapshot.definition?.tool ?? snapshot.name
          const runtime = isRuntimeDependency(toolSpec)
          return (
            <CustomToolCard
              key={snapshot.name}
              layout={layout}
              tool={snapshot}
              toolSpec={toolSpec}
              runtime={runtime}
              available={view.installed}
              systemPath={view.systemPath}
              installedVersion={view.installedVersion}
              latestVersion={view.hasUpdate ? latestVersion : undefined}
              sizeBytes={installedSizes[snapshot.name]}
              operation={snapshot.operation}
              onShowError={(message) =>
                setInstallError({
                  name: snapshot.name,
                  message,
                  action: snapshot.operation?.status === 'failed' ? snapshot.operation.action : 'install'
                })
              }
              onInstall={() =>
                installTool(
                  snapshot.name,
                  snapshot.operation?.status === 'failed' ? snapshot.operation.targetVersion : undefined
                )
              }
              onUpdate={() => installTool(snapshot.name, latestVersion ?? 'latest')}
              onOpenPath={() => view.resolvedPath && openToolDir(view.resolvedPath)}
              onRemove={() => setDeleteTarget({ name: snapshot.name, runtime, custom: true })}
            />
          )
        })}
      </SettingGroup>
      <AddToolDialog open={showAddDialog} onOpenChange={setShowAddDialog} onAdd={handleAddCustomTool} />
      <InstallSettingsDialog open={showInstallSettings} onOpenChange={setShowInstallSettings} />
      <BinaryInstallErrorDialog
        error={installError}
        onOpenChange={(open) => !open && setInstallError(null)}
        source="settings.dependencies"
      />
      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={t(
          deleteTargetRef.current.custom
            ? 'settings.dependencies.removeConfirmTitle'
            : 'settings.dependencies.uninstallConfirmTitle'
        )}
        description={t(
          deleteTargetRef.current.runtime
            ? 'settings.dependencies.removeRuntimeConfirmMessage'
            : deleteTargetRef.current.custom
              ? 'settings.dependencies.removeConfirmMessage'
              : 'settings.dependencies.uninstallConfirmMessage',
          { name: deleteTargetRef.current.name }
        )}
        confirmText={t(deleteTargetRef.current.custom ? 'common.delete' : 'settings.dependencies.uninstall')}
        cancelText={t('common.cancel')}
        destructive
        onConfirm={async () => {
          if (deleteTarget) await handleRemoveTool({ name: deleteTarget.name, custom: deleteTarget.custom })
        }}
      />
      <ConfirmDialog
        open={!!definitionFallback}
        onOpenChange={(open) => !open && setDefinitionFallback(null)}
        title={t('settings.dependencies.removeDefinitionOnlyConfirmTitle')}
        description={t('settings.dependencies.removeDefinitionOnlyConfirmMessage', {
          name: definitionFallback?.name,
          details:
            definitionFallback?.result.reason === 'dependency_blocked' && definitionFallback.result.dependents?.length
              ? t('settings.dependencies.removeDefinitionOnlyDependents', {
                  dependents: definitionFallback.result.dependents.join(', ')
                })
              : (definitionFallback?.result.message ?? definitionFallback?.result.reason)
        })}
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        destructive
        onConfirm={async () => {
          if (definitionFallback) await handleRemoveDefinition(definitionFallback.name)
        }}
      />
    </div>
  )
}

const toolDescriptionKeys = new Map([
  ['babeldoc-stream', 'settings.dependencies.tools.babeldoc-stream'],
  ['bun', 'settings.dependencies.tools.bun'],
  ['claude', 'settings.dependencies.tools.claude'],
  ['codex', 'settings.dependencies.tools.codex'],
  ['fd', 'settings.dependencies.tools.fd'],
  ['gh', 'settings.dependencies.tools.gh'],
  ['hermes', 'settings.dependencies.tools.hermes'],
  ['lark-cli', 'settings.dependencies.tools.lark-cli'],
  ['ntn', 'settings.dependencies.tools.ntn'],
  ['openclaw', 'settings.dependencies.tools.openclaw'],
  ['opencode', 'settings.dependencies.tools.opencode'],
  ['pi', 'settings.dependencies.tools.pi'],
  ['rg', 'settings.dependencies.tools.rg'],
  ['uv', 'settings.dependencies.tools.uv']
])

interface DependencyActionProps {
  layout: DependencyLayout
  label: string
  children: ReactNode
  onClick: () => void
  disabled?: boolean
  destructive?: boolean
}

function DependencyIconAction({
  layout,
  label,
  children,
  onClick,
  disabled,
  destructive = false
}: DependencyActionProps) {
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      className={cn(
        'text-muted-foreground',
        destructive ? 'hover:text-destructive' : 'hover:text-foreground',
        layout === 'list' && 'size-8 [&_svg]:size-4'
      )}
      aria-label={label}
      title={layout === 'grid' ? label : undefined}
      disabled={disabled}
      onClick={onClick}>
      {children}
    </Button>
  )
  return layout === 'list' ? (
    <Tooltip content={label} asChild>
      {button}
    </Tooltip>
  ) : (
    button
  )
}

function DependencyToolAction(props: DependencyActionProps) {
  if (props.layout === 'grid') return <DependencyIconAction {...props} />

  return (
    <DropdownMenuItem
      aria-label={props.label}
      variant={props.destructive ? 'destructive' : 'default'}
      disabled={props.disabled}
      onSelect={props.onClick}>
      {props.children}
      {props.label}
    </DropdownMenuItem>
  )
}

function DependencyInstallAction({
  layout,
  busy,
  installing,
  retry,
  onInstall
}: {
  layout: DependencyLayout
  busy: boolean
  installing: boolean
  retry: boolean
  onInstall: () => void
}) {
  const { t } = useTranslation()
  return (
    <Button
      variant="outline"
      size="sm"
      className={layout === 'list' ? 'min-h-8 gap-1' : 'h-7 w-full gap-1 text-xs'}
      onClick={onInstall}
      disabled={busy}
      loading={installing}>
      {!installing && <Download className="size-3.5" />}
      {installing ? t('settings.dependencies.installing') : retry ? t('common.retry') : t('settings.mcp.install')}
    </Button>
  )
}

function DependencyToolItem({
  layout,
  name,
  identity,
  actions,
  links,
  description,
  failure,
  installAction,
  installing,
  removing
}: {
  layout: DependencyLayout
  name: string
  identity: ReactNode
  actions: ReactNode
  links?: ReactNode
  description?: string
  failure: ReactNode
  installAction: ReactNode
  installing: boolean
  removing: boolean
}) {
  const { t } = useTranslation()
  if (layout === 'list') {
    return (
      <div role="listitem" className="min-w-0 border-b border-border/70 py-3">
        <SettingRow className="min-h-10 flex-nowrap gap-x-4">
          {identity}
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {installAction}
            {removing && (
              <span
                className="grid size-8 place-items-center text-muted-foreground"
                role="status"
                aria-label={t('common.loading')}>
                <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
              </span>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  className="size-8 text-muted-foreground hover:text-foreground"
                  aria-label={`${name} · ${t('common.more')}`}>
                  <Ellipsis className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {links}
                {actions}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </SettingRow>
        {failure}
        {installAction && installing && <BinaryInstallingHint />}
      </div>
    )
  }

  return (
    <div
      role="listitem"
      className="flex flex-col rounded-xl border border-border p-4 transition-colors duration-200 ease-in-out hover:border-border-strong"
      style={{ backgroundColor: 'var(--settings-group-background, var(--card))' }}>
      <div className="flex items-start justify-between gap-3">
        {identity}
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
      </div>
      {description && (
        <OverflowTitle title={description}>
          <p className="mt-2.5 line-clamp-2 text-xs leading-4 text-muted-foreground">{description}</p>
        </OverflowTitle>
      )}
      {links}
      {failure}
      {installAction && (
        <div className="mt-3 pt-3">
          {installAction}
          {installing && <BinaryInstallingHint />}
        </div>
      )}
    </div>
  )
}

const binaryMetadataBadgeClassName = 'gap-1 px-1.5 py-0 text-[11px] leading-4'

function ToolHelp({ description, sizeBytes }: { description?: string; sizeBytes?: number | null }) {
  const { t } = useTranslation()
  if (sizeBytes == null) {
    return description ? <HelpTooltip content={description} placement="right" /> : null
  }

  const sizeLabel = t('files.size')
  const size = formatFileSize(sizeBytes)
  return (
    <HelpTooltip
      ariaLabel={description ?? `${sizeLabel} ${size}`}
      placement="right"
      content={
        <div className="space-y-1">
          {description && <p>{description}</p>}
          <div className="flex items-baseline gap-2">
            <span>{sizeLabel}</span>
            <span>{size}</span>
          </div>
        </div>
      }
    />
  )
}

function ToolListMetadata({
  source,
  systemPath,
  installedVersion,
  latestVersion,
  runtime,
  toolSpec
}: {
  source: ToolSource
  systemPath?: string
  installedVersion?: string
  latestVersion?: string
  runtime?: boolean
  toolSpec?: string
}) {
  const { t } = useTranslation()
  const sourceLabel =
    source === 'bundled'
      ? t('settings.dependencies.source.bundled')
      : source === 'system'
        ? t('settings.dependencies.source.system')
        : undefined
  const details = [
    { key: 'spec', label: toolSpec, title: toolSpec },
    { key: 'source', label: sourceLabel, title: systemPath },
    {
      key: 'runtime',
      label: runtime ? t('settings.dependencies.runtimeDependency') : undefined,
      title: runtime ? t('settings.dependencies.runtimeDependencyHint') : undefined
    },
    { key: 'version', label: installedVersion && `v${installedVersion}` },
    { key: 'latest', label: latestVersion && `v${latestVersion}` }
  ].filter(({ label }) => label)

  if (!details.length) return null

  return (
    <div className="min-w-0 truncate text-xs leading-4 text-muted-foreground">
      {details.map(({ key, label, title }, index) => (
        <Fragment key={key}>
          {index > 0 && <span aria-hidden="true"> {key === 'latest' && installedVersion ? '→' : '·'} </span>}
          <span title={title}>{label}</span>
        </Fragment>
      ))}
    </div>
  )
}

const BinaryToolPresetCard: FC<{
  layout: DependencyLayout
  tool: BinaryToolPreset
  source: ToolSource
  applicationStatus?: BinaryApplication['status']
  systemPath?: string
  installedVersion?: string
  latestVersion?: string
  sizeBytes?: number | null
  operation?: BinaryOperation
  onShowError: (message: string) => void
  onInstall: () => void
  onUpdate: () => void
  onOpenPath: () => void
  onRemove: () => void
}> = ({
  layout,
  tool,
  source,
  applicationStatus,
  systemPath,
  installedVersion,
  latestVersion,
  sizeBytes,
  operation,
  onShowError,
  onInstall,
  onUpdate,
  onOpenPath,
  onRemove
}) => {
  const { t } = useTranslation()
  const descriptionKey = toolDescriptionKeys.get(tool.name)
  const description = descriptionKey ? t(descriptionKey) : `settings.dependencies.tools.${tool.name}`
  const present = source !== 'none'
  const isBundled = source === 'bundled'
  const isSystem = source === 'system'
  const installing = operation?.status === 'installing'
  const removing = operation?.status === 'removing'
  const failedInstall = operation?.status === 'failed' && operation.action === 'install'
  const failedRemove = operation?.status === 'failed' && operation.action === 'remove'
  const busy = installing || removing
  // Backend control authority is the live application fact — a fixed tool carries
  // no custom definition. `applied` exposes Update + Uninstall; `broken` exposes
  // Retry + Uninstall; an `absent`+`none` tool offers Install; an externally
  // satisfied (bundled/system) absent tool stays read-only.
  const applied = applicationStatus === 'applied'
  const broken = applicationStatus === 'broken'
  const backendControllable = applied || broken
  const canInstall =
    (applicationStatus === 'absent' && source === 'none') || applicationStatus === 'unknown' || broken || failedInstall
  const listLayout = layout === 'list'

  const identity = (
    <div className={cn('flex items-center gap-3', listLayout && 'min-w-0 flex-1')}>
      <ToolIcon layout={layout} available={present} tool={tool} />
      <div className={cn('min-w-0', listLayout && 'flex items-center gap-3')}>
        <div className={cn('flex items-center gap-2', listLayout && 'max-w-full min-w-0 shrink-0')}>
          <span className={cn('text-sm leading-5 text-foreground', listLayout && 'truncate font-medium')}>
            {tool.displayName}
          </span>
          {!listLayout && tool.displayName !== tool.name && (
            <span className="text-xs text-foreground-tertiary">({tool.name})</span>
          )}
          {listLayout && <ToolHelp description={description} sizeBytes={present ? sizeBytes : undefined} />}
        </div>
        {listLayout ? (
          <ToolListMetadata
            source={source}
            systemPath={systemPath}
            installedVersion={installedVersion}
            latestVersion={latestVersion}
          />
        ) : (
          present && (
            <div className="mt-0.5 flex flex-wrap items-center gap-1">
              {installedVersion && (
                <Badge variant="secondary" className={binaryMetadataBadgeClassName}>
                  v{installedVersion}
                </Badge>
              )}
              {latestVersion && (
                <Badge
                  variant="outline"
                  className={cn(
                    binaryMetadataBadgeClassName,
                    'border-success-border bg-success-subtle text-success-subtle-foreground'
                  )}>
                  <ArrowBigUp className="size-2.5" />v{latestVersion}
                </Badge>
              )}
              {isBundled && (
                <Badge variant="outline" className={binaryMetadataBadgeClassName}>
                  {t('settings.dependencies.source.bundled')}
                </Badge>
              )}
              {isSystem && (
                <Badge variant="outline" className={binaryMetadataBadgeClassName} title={systemPath}>
                  {t('settings.dependencies.source.system')}
                </Badge>
              )}
              {sizeBytes != null && (
                <Badge variant="secondary" className={binaryMetadataBadgeClassName}>
                  {formatFileSize(sizeBytes)}
                </Badge>
              )}
            </div>
          )
        )}
      </div>
    </div>
  )
  const actions = backendControllable && (
    <>
      {applied && (
        <DependencyToolAction
          layout={layout}
          label={t('settings.dependencies.update')}
          onClick={onUpdate}
          disabled={busy}>
          <RefreshCw className="size-3.5" />
        </DependencyToolAction>
      )}
      <DependencyToolAction
        layout={layout}
        label={t('settings.dependencies.uninstall')}
        onClick={onRemove}
        disabled={busy}
        destructive>
        {removing ? <Loader2 className="size-3.5 motion-safe:animate-spin" /> : <Trash2 className="size-3.5" />}
      </DependencyToolAction>
    </>
  )
  const links = listLayout ? (
    <>
      {present && (
        <DependencyToolAction layout={layout} label={t('settings.dependencies.openBinariesDir')} onClick={onOpenPath}>
          <FolderOpen />
        </DependencyToolAction>
      )}
      <DependencyToolAction
        layout={layout}
        label={t('settings.about.repository')}
        onClick={() => void openExternalWebsite(tool.repoUrl)}>
        <Github />
      </DependencyToolAction>
      {tool.homepage && (
        <DependencyToolAction
          layout={layout}
          label={t('settings.about.website.title')}
          onClick={() => void openExternalWebsite(tool.homepage!)}>
          <Globe />
        </DependencyToolAction>
      )}
    </>
  ) : (
    <div className="mt-3 flex min-w-0 items-center gap-3">
      <button
        type="button"
        className="inline-flex min-w-0 items-center gap-1 overflow-hidden text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        onClick={() => void openExternalWebsite(tool.repoUrl)}>
        <ArrowUpRight className="size-3 shrink-0" />
        <span className="truncate">{tool.repoUrl.replace('https://github.com/', '')}</span>
      </button>
      {tool.homepage && (
        <button
          type="button"
          className="inline-flex min-w-0 items-center gap-1 overflow-hidden text-[11px] text-muted-foreground transition-colors hover:text-foreground"
          onClick={() => void openExternalWebsite(tool.homepage!)}>
          <ArrowUpRight className="size-3 shrink-0" />
          <span className="truncate">{tool.homepage.replace(/^https?:\/\//, '')}</span>
        </button>
      )}
      {present && (
        <button
          type="button"
          onClick={onOpenPath}
          aria-label={t('settings.dependencies.openBinariesDir')}
          title={t('settings.dependencies.openBinariesDir')}
          className="inline-flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground transition-colors hover:text-foreground">
          <FolderOpen className="size-3" />
        </button>
      )}
    </div>
  )

  return (
    <DependencyToolItem
      layout={layout}
      name={tool.displayName}
      identity={identity}
      description={description}
      links={links}
      actions={actions}
      failure={
        (failedInstall || failedRemove) &&
        !busy && (
          <BinaryInstallFailureRow
            action={failedRemove ? 'remove' : 'install'}
            onShowError={() => onShowError(operation.error)}
          />
        )
      }
      installAction={
        canInstall &&
        !failedRemove && (
          <DependencyInstallAction
            layout={layout}
            busy={busy}
            installing={installing}
            retry={failedInstall || broken || applicationStatus === 'unknown'}
            onInstall={onInstall}
          />
        )
      }
      installing={installing}
      removing={removing}
    />
  )
}

const CustomToolCard: FC<{
  layout: DependencyLayout
  tool: BinaryToolSnapshot
  toolSpec: string
  available: boolean
  runtime?: boolean
  systemPath?: string
  installedVersion?: string
  latestVersion?: string
  sizeBytes?: number | null
  operation?: BinaryOperation
  onShowError: (message: string) => void
  onInstall: () => void
  onUpdate: () => void
  onOpenPath: () => void
  onRemove: () => void
}> = ({
  layout,
  tool,
  toolSpec,
  available,
  runtime = false,
  systemPath,
  installedVersion,
  latestVersion,
  sizeBytes,
  operation,
  onShowError,
  onInstall,
  onUpdate,
  onOpenPath,
  onRemove
}) => {
  const { t } = useTranslation()
  const installed = available
  const installing = operation?.status === 'installing'
  const removing = operation?.status === 'removing'
  const failedInstall = operation?.status === 'failed' && operation.action === 'install'
  const failedRemove = operation?.status === 'failed' && operation.action === 'remove'
  const busy = installing || removing
  const applicationStatus = tool.application?.status
  // A custom card always carries a definition, so Remove is always available.
  // Update needs the exact recipe applied; Install/Retry covers a broken recipe,
  // an absent recipe with no external copy, and a prior failed install. An
  // externally satisfied (bundled/system) tool exposes neither — Remove only.
  const canUpdate = applicationStatus === 'applied'
  const canInstall =
    applicationStatus === 'broken' ||
    applicationStatus === 'unknown' ||
    (applicationStatus === 'absent' && tool.availability.source === 'none') ||
    failedInstall
  const listLayout = layout === 'list'

  const identity = (
    <div className={cn('flex items-center gap-3', listLayout && 'min-w-0 flex-1')}>
      <ToolIcon layout={layout} available={installed} />
      <div className={cn('min-w-0', listLayout && 'flex items-center gap-3')}>
        <div className={cn(listLayout && 'flex max-w-full min-w-0 shrink-0 items-center gap-2')}>
          <span
            className={cn('text-sm leading-5 text-foreground', listLayout && 'truncate font-medium')}
            title={listLayout ? tool.name : undefined}>
            {tool.name}
          </span>
          {listLayout ? (
            <ToolHelp sizeBytes={installed ? sizeBytes : undefined} />
          ) : (
            <div className="mt-0.5 text-xs text-muted-foreground">{toolSpec}</div>
          )}
        </div>
        {listLayout ? (
          <ToolListMetadata
            source={tool.availability.source}
            systemPath={systemPath}
            installedVersion={installedVersion}
            latestVersion={latestVersion}
            runtime={installed && runtime}
            toolSpec={toolSpec}
          />
        ) : (
          installed && (
            <div className="mt-0.5 flex flex-wrap items-center gap-1">
              {installedVersion && (
                <Badge variant="secondary" className={binaryMetadataBadgeClassName}>
                  v{installedVersion}
                </Badge>
              )}
              {systemPath && (
                <Badge variant="outline" className={binaryMetadataBadgeClassName} title={systemPath}>
                  {t('settings.dependencies.source.system')}
                </Badge>
              )}
              {runtime && (
                <Badge
                  variant="outline"
                  className={binaryMetadataBadgeClassName}
                  title={t('settings.dependencies.runtimeDependencyHint')}>
                  {t('settings.dependencies.runtimeDependency')}
                </Badge>
              )}
              {latestVersion && (
                <Badge
                  variant="outline"
                  className={cn(
                    binaryMetadataBadgeClassName,
                    'border-success-border bg-success-subtle text-success-subtle-foreground'
                  )}>
                  <ArrowBigUp className="size-2.5" />v{latestVersion}
                </Badge>
              )}
              {sizeBytes != null && (
                <Badge variant="secondary" className={binaryMetadataBadgeClassName}>
                  {formatFileSize(sizeBytes)}
                </Badge>
              )}
            </div>
          )
        )}
      </div>
    </div>
  )
  return (
    <DependencyToolItem
      layout={layout}
      name={tool.name}
      identity={identity}
      actions={
        <>
          {canUpdate && (
            <DependencyToolAction
              layout={layout}
              label={t('settings.dependencies.update')}
              onClick={onUpdate}
              disabled={busy}>
              <RefreshCw className="size-3.5" />
            </DependencyToolAction>
          )}
          {installed && (
            <DependencyToolAction
              layout={layout}
              label={t('settings.dependencies.openBinariesDir')}
              onClick={onOpenPath}>
              <FolderOpen className="size-3.5" />
            </DependencyToolAction>
          )}
          <DependencyToolAction
            layout={layout}
            label={t('settings.dependencies.remove')}
            onClick={onRemove}
            disabled={busy}
            destructive>
            {removing ? <Loader2 className="size-3.5 motion-safe:animate-spin" /> : <Trash2 className="size-3.5" />}
          </DependencyToolAction>
        </>
      }
      failure={
        (failedInstall || failedRemove) &&
        !busy && (
          <BinaryInstallFailureRow
            action={failedRemove ? 'remove' : 'install'}
            onShowError={() => onShowError(operation.error)}
          />
        )
      }
      installAction={
        canInstall &&
        !failedRemove && (
          <DependencyInstallAction
            layout={layout}
            busy={busy}
            installing={installing}
            retry={failedInstall || applicationStatus === 'broken' || applicationStatus === 'unknown'}
            onInstall={onInstall}
          />
        )
      }
      installing={installing}
      removing={removing}
    />
  )
}

function AddToolDialog({
  open,
  onOpenChange,
  onAdd
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onAdd: (tool: CustomToolDefinition) => Promise<boolean>
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Array<{ name: string; tool: string }>>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState<unknown>(null)
  const [selectedName, setSelectedName] = useState('')
  const [selectedTool, setSelectedTool] = useState('')
  const [version, setVersion] = useState('')
  const [adding, setAdding] = useState(false)
  // The name travels with the cause: the user may pick another result while the add is pending.
  const [addError, setAddError] = useState<{ cause: unknown; name: string } | null>(null)
  const searchIdRef = useRef(0)
  // Bumped on close so an add that settles after dismissal cannot touch the next session.
  const sessionRef = useRef(0)

  useEffect(() => {
    if (open) return
    sessionRef.current++
    setAddError(null)
    setAdding(false)
  }, [open])

  const reset = () => {
    // Invalidate any in-flight search so its late response cannot repopulate
    // results after the dialog closes and expose them on the next open.
    searchIdRef.current++
    setQuery('')
    setResults([])
    setSearching(false)
    setSelectedName('')
    setSelectedTool('')
    setVersion('')
    setAdding(false)
  }

  useEffect(() => {
    if (!query.trim()) {
      // Also invalidate here: clearing the query (or selecting a result) must
      // drop an in-flight search, not just the visible results.
      searchIdRef.current++
      setResults([])
      setSearching(false)
      setSearchError(null)
      return
    }

    const id = ++searchIdRef.current
    const timer = setTimeout(async () => {
      setSearching(true)
      setSearchError(null)
      try {
        const res = await ipcApi.request('binary.search_registry', query.trim())
        if (id === searchIdRef.current) setResults(res)
      } catch (cause) {
        if (id === searchIdRef.current) {
          setResults([])
          setSearchError(cause)
        }
      } finally {
        if (id === searchIdRef.current) setSearching(false)
      }
    }, 300)

    return () => clearTimeout(timer)
  }, [query])

  const selectResult = (r: { name: string; tool: string }) => {
    setSelectedName(r.name)
    setSelectedTool(r.tool)
    setAddError(null)
    setQuery('')
    setResults([])
  }

  const handleSubmit = async () => {
    if (!selectedName.trim() || !selectedTool.trim()) return
    const session = sessionRef.current
    const name = selectedName.trim()
    setAdding(true)
    setAddError(null)
    try {
      const added = await onAdd({
        name,
        tool: selectedTool.trim(),
        requestedVersion: version.trim() || undefined
      })
      if (!added || session !== sessionRef.current) return
      reset()
      onOpenChange(false)
    } catch (error) {
      if (session === sessionRef.current) {
        setAddError({ cause: error, name })
      } else {
        // Cancel does not abort the write; the dialog is gone, so the page-level toast reports it.
        toast.error({
          title: t('settings.dependencies.addFailed'),
          cause: error,
          data: { source: 'settings.dependencies', operation: 'binary.add_custom_tool', recordId: name }
        })
      }
    } finally {
      if (session === sessionRef.current) setAdding(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) reset()
        onOpenChange(v)
      }}>
      <DialogContent closeOnOverlayClick={false}>
        <DialogHeader>
          <DialogTitle>{t('settings.dependencies.addTool')}</DialogTitle>
          <DialogDescription>{t('settings.dependencies.addToolDescription')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 py-2">
          <div className="relative">
            <Input
              autoFocus
              placeholder={t('settings.dependencies.searchRegistry')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {searching && (
              <Loader2 className="absolute top-1/2 right-3 size-3.5 -translate-y-1/2 text-muted-foreground motion-safe:animate-spin" />
            )}
            {results.length > 0 && (
              <div className="absolute top-full right-0 left-0 z-10 mt-1 max-h-48 overflow-y-auto rounded-lg border border-border bg-popover shadow-md">
                {results.map((r) => (
                  <button
                    type="button"
                    key={r.name}
                    className="flex w-full items-center justify-between px-3 py-2 text-left text-sm transition-colors hover:bg-accent"
                    onClick={() => selectResult(r)}>
                    <span className="font-medium">{r.name}</span>
                    <span className="text-xs text-muted-foreground">{r.tool}</span>
                  </button>
                ))}
              </div>
            )}
            {searchError != null && (
              <ErrorNotice
                variant="inline"
                className="mt-1"
                title={t('settings.dependencies.searchFailed')}
                detail={
                  <ErrorDetailAction
                    error={searchError}
                    message={t('settings.dependencies.searchFailed')}
                    operation="binary.search_registry"
                    source="settings.dependencies"
                  />
                }
              />
            )}
          </div>
          {selectedName && (
            <div className="flex items-center gap-2 rounded-lg bg-muted px-3 py-2">
              <Terminal className="size-4 text-muted-foreground" />
              <span className="text-sm">{selectedName}</span>
              <span className="text-xs text-muted-foreground">{selectedTool}</span>
            </div>
          )}

          <Input
            placeholder={t('settings.dependencies.fieldVersion')}
            value={version}
            onChange={(e) => setVersion(e.target.value)}
          />
          {addError && (
            <ErrorNotice
              variant="inline"
              title={t('settings.dependencies.addFailed')}
              detail={
                <ErrorDetailAction
                  error={addError.cause}
                  message={t('settings.dependencies.addFailed')}
                  operation="binary.add_custom_tool"
                  recordId={addError.name}
                  source="settings.dependencies"
                />
              }
            />
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.cancel')}
          </Button>
          <Button onClick={handleSubmit} disabled={!selectedName.trim() || !selectedTool.trim() || adding}>
            {adding && <Loader2 className="size-3.5 motion-safe:animate-spin" />}
            {t('common.add')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

const isValidUrl = (value: string): boolean => {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
  } catch {
    return false
  }
}

const UrlPresetField: FC<{
  label: string
  description: string
  invalidHint: string
  placeholder: string
  presetLabel: string
  value: string
  presets: readonly InstallSettingPreset[]
  autoFocus?: boolean
  onChange: (value: string) => void
  onCommit: (value: string) => void
}> = ({ label, description, invalidHint, placeholder, presetLabel, value, presets, autoFocus, onChange, onCommit }) => {
  const { t } = useTranslation()
  const inputId = useId()
  const descriptionId = useId()
  const invalid = value.trim() !== '' && !isValidUrl(value.trim())
  const items = presets.map((preset) => ({
    id: preset.labelKey,
    url: preset.url,
    label: t(preset.labelKey)
  }))

  return (
    <Field>
      <FieldLabel htmlFor={inputId}>{label}</FieldLabel>
      <div className="flex items-center gap-2">
        <Input
          autoFocus={autoFocus}
          id={inputId}
          value={value}
          placeholder={placeholder}
          aria-invalid={invalid}
          aria-describedby={descriptionId}
          onChange={(event) => onChange(event.target.value)}
          onBlur={(event) => onCommit(event.target.value)}
          className={cn('min-w-0 flex-1', invalid && 'border-destructive')}
        />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button type="button" variant="outline" className="w-44 shrink-0 justify-between font-normal">
              <span className="truncate text-muted-foreground">{presetLabel}</span>
              <ChevronDown className="size-3 shrink-0 text-muted-foreground" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="max-w-80 min-w-(--radix-dropdown-menu-trigger-width)">
            {items.map((item) => (
              <DropdownMenuItem
                key={item.id}
                onSelect={() => {
                  const next = item.url
                  onChange(next)
                  onCommit(next)
                }}>
                <div className="flex min-w-0 flex-col">
                  <span className="truncate text-sm text-foreground">{item.label}</span>
                  {item.url && <span className="text-xs break-all text-muted-foreground">{item.url}</span>}
                </div>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <FieldDescription id={descriptionId} className={cn(invalid && 'text-destructive')}>
        {invalid ? invalidHint : description}
      </FieldDescription>
    </Field>
  )
}

const InstallSettingsDialog: FC<{ open: boolean; onOpenChange: (open: boolean) => void }> = ({
  open,
  onOpenChange
}) => {
  const { t } = useTranslation()
  // Pessimistic updates: these carry a credential (githubToken) and a security
  // toggle (signature verification), so persisted state must reflect a write only
  // after it confirms — never an optimistic value a failed write would roll back.
  // Auto-save (no save/cancel buttons): each field commits itself — URLs and the
  // token on blur, the toggle on change — and commit() surfaces write failures.
  const [settings, setSettings] = usePreference(BINARY_INSTALL_PREFERENCE_KEY, { optimistic: false })
  // Local editing buffer for the text fields so pessimistic round-trips don't lag
  // typing. Seeded from settings only on open (warm from preloadAll), never
  // resynced mid-session, so one field's commit can't clobber another field's
  // in-progress edit. // ceiling: a cold cache would show defaults until reopen.
  const [draft, setDraft] = useState(settings)
  const [showToken, setShowToken] = useState(false)
  // The open dialog traps focus, so a failed write is shown inside it; the window toast is unreachable.
  const [saveError, setSaveError] = useState<unknown>(null)
  // A fresh token per open session; a write that settles once it is gone reports through the toast.
  const sessionRef = useRef<object | null>(null)
  const tokenId = useId()
  const tokenDescriptionId = useId()
  const settingsRef = useRef(settings)
  const draftRef = useRef(settings)
  const commitQueueRef = useRef(Promise.resolve())
  settingsRef.current = settings

  const updateDraft = <K extends keyof BinaryInstallSettings>(key: K, value: BinaryInstallSettings[K]) => {
    setDraft((current) => {
      const next = { ...current, [key]: value }
      draftRef.current = next
      return next
    })
  }

  useEffect(() => {
    if (open) {
      draftRef.current = settingsRef.current
      setDraft(settingsRef.current)
      setShowToken(false)
      setSaveError(null)
      sessionRef.current = {}
    }
    return () => {
      sessionRef.current = null
    }
  }, [open])

  const requestClose = (nextOpen: boolean) => {
    if (!nextOpen) setShowToken(false)
    onOpenChange(nextOpen)
  }
  const commit = (updates: Partial<BinaryInstallSettings>) => {
    const next = { ...draftRef.current, ...updates }
    draftRef.current = next
    setDraft(next)
    const session = sessionRef.current
    commitQueueRef.current = commitQueueRef.current
      .then(() => setSettings(next))
      .then(
        () => {
          if (session && session === sessionRef.current) setSaveError(null)
        },
        (error) => {
          if (session && session === sessionRef.current) {
            setSaveError(error)
            return
          }
          toast.error({
            title: t('common.save_failed'),
            cause: error,
            data: { source: 'settings.dependencies', operation: 'binary.save_install_settings' }
          })
        }
      )
  }
  const commitUrl = (key: 'githubMirror' | 'npmRegistry' | 'pipIndexUrl', value: string) => {
    const trimmed = value.trim()
    if (trimmed && !isValidUrl(trimmed)) return // invalid stays in the draft, never persisted
    updateDraft(key, trimmed)
    if (trimmed !== settingsRef.current[key]) commit({ [key]: trimmed })
  }

  return (
    <Dialog open={open} onOpenChange={requestClose}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{t('settings.dependencies.installSettings.title')}</DialogTitle>
          <DialogDescription>{t('settings.dependencies.installSettings.description')}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-4 py-2">
          <UrlPresetField
            autoFocus
            label={t('settings.dependencies.installSettings.githubMirror.label')}
            description={t('settings.dependencies.installSettings.githubMirror.help')}
            invalidHint={t('settings.dependencies.installSettings.invalidUrl')}
            placeholder={t('settings.dependencies.installSettings.githubMirror.placeholder')}
            presetLabel={t('settings.dependencies.installSettings.presets')}
            value={draft.githubMirror}
            presets={GITHUB_MIRROR_PRESETS}
            onChange={(githubMirror) => updateDraft('githubMirror', githubMirror)}
            onCommit={(value) => commitUrl('githubMirror', value)}
          />
          <UrlPresetField
            label={t('settings.dependencies.installSettings.npmRegistry.label')}
            description={t('settings.dependencies.installSettings.npmRegistry.help')}
            invalidHint={t('settings.dependencies.installSettings.invalidUrl')}
            placeholder={t('settings.dependencies.installSettings.npmRegistry.placeholder')}
            presetLabel={t('settings.dependencies.installSettings.presets')}
            value={draft.npmRegistry}
            presets={NPM_REGISTRY_PRESETS}
            onChange={(npmRegistry) => updateDraft('npmRegistry', npmRegistry)}
            onCommit={(value) => commitUrl('npmRegistry', value)}
          />
          <UrlPresetField
            label={t('settings.dependencies.installSettings.pipIndexUrl.label')}
            description={t('settings.dependencies.installSettings.pipIndexUrl.help')}
            invalidHint={t('settings.dependencies.installSettings.invalidUrl')}
            placeholder={t('settings.dependencies.installSettings.pipIndexUrl.placeholder')}
            presetLabel={t('settings.dependencies.installSettings.presets')}
            value={draft.pipIndexUrl}
            presets={PIP_INDEX_PRESETS}
            onChange={(pipIndexUrl) => updateDraft('pipIndexUrl', pipIndexUrl)}
            onCommit={(value) => commitUrl('pipIndexUrl', value)}
          />
          <Field>
            <FieldLabel htmlFor={tokenId}>{t('settings.dependencies.installSettings.githubToken.label')}</FieldLabel>
            <InputGroup>
              <InputGroupInput
                id={tokenId}
                type={showToken ? 'text' : 'password'}
                autoComplete="off"
                placeholder={t('settings.dependencies.installSettings.githubToken.placeholder')}
                aria-describedby={tokenDescriptionId}
                value={draft.githubToken}
                onChange={(event) => updateDraft('githubToken', event.target.value)}
                onBlur={() => {
                  if (draftRef.current.githubToken !== settingsRef.current.githubToken) {
                    commit({ githubToken: draftRef.current.githubToken })
                  }
                }}
              />
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="icon-xs"
                  onClick={() => setShowToken((current) => !current)}
                  aria-label={t(
                    showToken
                      ? 'settings.dependencies.installSettings.githubToken.hide'
                      : 'settings.dependencies.installSettings.githubToken.show'
                  )}>
                  {showToken ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </InputGroupButton>
              </InputGroupAddon>
            </InputGroup>
            <FieldDescription id={tokenDescriptionId}>
              {t('settings.dependencies.installSettings.githubToken.help')}
            </FieldDescription>
          </Field>
          <DescriptionSwitch
            descriptionDisplay="tooltip"
            size="sm"
            label={t('settings.dependencies.installSettings.verifySignatures.label')}
            description={t('settings.dependencies.installSettings.verifySignatures.help')}
            checked={draft.verifySignatures}
            onCheckedChange={(verifySignatures) => commit({ verifySignatures })}
          />
          {saveError ? (
            <ErrorNotice
              variant="inline"
              title={t('common.save_failed')}
              detail={
                <ErrorDetailAction
                  error={saveError}
                  message={t('common.save_failed')}
                  operation="binary.save_install_settings"
                  source="settings.dependencies"
                />
              }
            />
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  )
}

export default EnvironmentDependencies
